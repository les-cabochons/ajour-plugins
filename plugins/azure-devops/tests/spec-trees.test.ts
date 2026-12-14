import { afterEach, describe, expect, it, vi } from "vitest";
import type { RecordedHttpRequest } from "@ajour/plugin-sdk/testing";
import * as plugin from "../src/plugin.ts";
import { label, ORGANIZATION_URL, pluginConnection, serveFixture } from "./support/azure-ajour.ts";
import { ALBA, createAzureFixture, PROJECT, VIEWER, type FixtureWorkItem } from "./support/azure-fixture.ts";

/*
 * Spec trees (les-cabochons/ajour#1077, Ajour's ADR 0036): with a process
 * profile on, Ajour sends the spec rules as `syncOptions.specTrees`, and a
 * full sync also returns the whole tree of each open spec in scope, whoever
 * has its items, read through the URL-routed fixture. The fixture answers
 * as the real service does: at most 200 ids a batch read, null for an item
 * the token can't read, and WIQL by the query's own clauses.
 */

const viewer = { id: VIEWER, displayName: "Ada Lovelace", uniqueName: "ada@contoso.com" };
const alba = { id: ALBA, displayName: "Alba Reyes", uniqueName: "alba@contoso.com" };
const mine = { "System.AssignedTo": viewer };
const albas = { "System.AssignedTo": alba };

const sourceId = (id: number) => `${ORGANIZATION_URL}/${PROJECT}/_workitems/edit/${id}`;

function workItem(
  id: number,
  type: string,
  fields: Record<string, unknown> = {},
  more: Partial<FixtureWorkItem> = {},
): FixtureWorkItem {
  return {
    id,
    rev: 1,
    fields: {
      "System.Title": `${type} ${id}`,
      "System.State": "Active",
      "System.TeamProject": PROJECT,
      "System.WorkItemType": type,
      "System.CreatedBy": alba,
      "System.ChangedDate": "2026-12-01T10:00:00Z",
      ...fields,
    },
    ...more,
  };
}

/** A fixture with only these work items. */
function fixtureWith(...items: FixtureWorkItem[]) {
  const fixture = createAzureFixture(ORGANIZATION_URL);
  fixture.items.clear();
  for (const item of items) fixture.items.set(item.id, item);
  return fixture;
}

/**
 * A Feature with `pbis` Product Backlog Items under it, each with `tasks`
 * Tasks: ids from `first`, nobody's but the Feature's `featureFields` say.
 */
function featureTree(first: number, pbis: number, tasks: number, featureFields: Record<string, unknown> = mine) {
  const items = [workItem(first, "Feature", featureFields)];
  let next = first + 1;
  for (let pbi = 0; pbi < pbis; pbi += 1) {
    const pbiId = next++;
    items.push(workItem(pbiId, "Product Backlog Item", {}, { parent: first }));
    for (let task = 0; task < tasks; task += 1) items.push(workItem(next++, "Task", {}, { parent: pbiId }));
  }
  return items;
}

const FEATURES = { rules: [{ itemTypes: ["Feature"] }] };
const connection = () => pluginConnection();

const batches = (requests: RecordedHttpRequest[]) =>
  requests
    .filter((request) => label(request) === "POST /_apis/wit/workitemsbatch")
    .map((request) => JSON.parse(request.bodyText!) as { ids: number[]; $expand?: string });
const wiqlQueries = (requests: RecordedHttpRequest[]) =>
  requests
    .filter((request) => request.path.endsWith("/_apis/wit/wiql"))
    .map((request) => ({ query: (JSON.parse(request.bodyText!) as { query: string }).query, top: request.query?.$top }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Azure DevOps spec trees", () => {
  it("syncs a spec tree of more than 200 items whole, reading it 200 at a time", async () => {
    // 1 Feature, 30 PBIs and 300 Tasks: 331 items, the Tasks over two batches.
    const tree = featureTree(1000, 30, 10);
    const { requests } = serveFixture(fixtureWith(...tree));

    const result = await plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never);

    expect(result.items).toHaveLength(331);
    expect(new Set(result.items.map((item) => item.externalId))).toEqual(new Set(tree.map((item) => String(item.id))));
    const byId = new Map(result.items.map((item) => [Number(item.externalId), item]));
    for (const item of tree) {
      expect(byId.get(item.id)?.parentSourceId).toBe(item.parent === undefined ? undefined : sourceId(item.parent));
    }
    expect(result.items.every((item) => item.selectable && !item.stateDone)).toBe(true);
    // The fixture refuses a batch past 200, as the service does: the Tasks take two.
    const reads = batches(requests).filter((batch) => batch.$expand === "Relations");
    expect(reads.map((batch) => batch.ids.length)).toEqual([1, 30, 200, 100]);
    expect(new Set(reads.flatMap((batch) => batch.ids))).toEqual(new Set(tree.map((item) => item.id)));
  });

  it("returns only the user's own items without spec rules", async () => {
    serveFixture(fixtureWith(...featureTree(1000, 2, 2)));

    const result = await plugin.syncConnection!(connection(), []);

    expect(result.items.map((item) => item.externalId)).toEqual(["1000"]);
  });

  it("brings the tree of the nearest spec above the user's item, and keeps the spec's own parent as context", async () => {
    const { requests } = serveFixture(
      fixtureWith(
        workItem(1, "Epic"),
        workItem(10, "Feature", {}, { parent: 1 }),
        workItem(11, "Product Backlog Item", {}, { parent: 10 }),
        workItem(12, "Task", mine, { parent: 11 }),
        workItem(13, "Task", albas, { parent: 11 }),
        workItem(14, "Product Backlog Item", {}, { parent: 10 }),
      ),
    );

    const result = await plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never);

    expect(result.items.map((item) => [item.externalId, item.parentSourceId]).sort()).toEqual([
      ["10", sourceId(1)],
      ["11", sourceId(10)],
      ["12", sourceId(11)],
      ["13", sourceId(11)],
      ["14", sourceId(10)],
    ]);
    expect(result.contextItems?.map((item) => item.externalId)).toEqual(["1"]);
    expect(batches(requests).every((batch) => batch.ids.length <= 200)).toBe(true);
  });

  it("brings the tree of each item an agent created through Ajour, whatever the rules say, while its project's rules are on (ajour#1092)", async () => {
    const fixture = fixtureWith(
      // Filed at the top by an agent: no spec, nobody's, no parent.
      workItem(20, "Product Backlog Item"),
      workItem(21, "Task", {}, { parent: 20 }),
      workItem(30, "Product Backlog Item", { "System.State": "Done" }),
    );
    serveFixture(fixture);

    const result = await plugin.syncConnection!(connection(), [], {
      specTrees: { ...FEATURES, created: [sourceId(20), sourceId(30), "https://example.com/not-azure"] },
    } as never);

    expect(result.items.map((item) => [item.externalId, item.parentSourceId]).sort()).toEqual([
      ["20", undefined],
      ["21", sourceId(20)],
    ]);

    // Its project's rules off: the created item follows the usual rules,
    // and isn't read, as its address names the project.
    const { requests } = serveFixture(fixture);
    const off = await plugin.syncConnection!(connection(), [], {
      specTrees: { ...FEATURES, projects: { [PROJECT]: [] }, created: [sourceId(20)] },
    } as never);
    expect(off.items).toEqual([]);
    expect(batches(requests).flatMap((batch) => batch.ids)).not.toContain(20);
  });

  it("brings the tree of a spec the user created, found by a WIQL search narrowed to the spec rules", async () => {
    const { requests } = serveFixture(
      fixtureWith(
        workItem(20, "Feature", { "System.CreatedBy": viewer }),
        workItem(21, "Product Backlog Item", {}, { parent: 20 }),
        workItem(30, "Feature"),
        workItem(31, "Product Backlog Item", {}, { parent: 30 }),
        workItem(40, "Product Backlog Item", { "System.CreatedBy": viewer }),
      ),
    );

    const result = await plugin.syncConnection!(
      connection(),
      [],
      { specTrees: { rules: [{ itemTypes: ["Feature"] }, { labels: ["spec"] }] } } as never,
    );

    expect(result.items.map((item) => item.externalId).sort()).toEqual(["20", "21"]);
    const authored = wiqlQueries(requests).find(({ query }) => query.includes("[System.CreatedBy] = @Me"))!;
    expect(authored.query).toContain("([System.WorkItemType] IN ('Feature') OR [System.Tags] CONTAINS 'spec')");
    expect(authored.query).toContain("[System.WorkItemType] NOT IN GROUP 'Microsoft.HiddenCategory'");
    expect(authored.query).toContain("[System.State] NOT IN ('Closed', 'Done', 'Removed')");
    expect(authored.query).toContain("ORDER BY [System.Id]");
  });

  it("reads types as written for a type rule", async () => {
    serveFixture(
      fixtureWith(
        // Azure DevOps finds "Feature" for "feature", but Ajour reads types as written.
        workItem(20, "Feature", { "System.CreatedBy": viewer }),
        workItem(21, "Product Backlog Item", {}, { parent: 20 }),
      ),
    );

    const result = await plugin.syncConnection!(connection(), [], { specTrees: { rules: [{ itemTypes: ["feature"] }] } } as never);

    expect(result.items).toEqual([]);
  });

  it("reads tags as written for a label rule", async () => {
    serveFixture(
      fixtureWith(
        workItem(20, "Feature", { "System.CreatedBy": viewer, "System.Tags": "Map; spec" }),
        workItem(21, "Product Backlog Item", {}, { parent: 20 }),
        // Azure DevOps finds "Spec" for "spec", but Ajour reads labels as written.
        workItem(30, "Feature", { "System.CreatedBy": viewer, "System.Tags": "Spec" }),
        workItem(31, "Product Backlog Item", {}, { parent: 30 }),
      ),
    );

    const result = await plugin.syncConnection!(connection(), [], { specTrees: { rules: [{ labels: ["spec"] }] } } as never);

    expect(result.items.map((item) => item.externalId).sort()).toEqual(["20", "21"]);
  });

  it("searches every one of the user's open items for a tree-top rule, a page of 200 at a time by id", async () => {
    const items = [workItem(5000, "Feature", { "System.CreatedBy": viewer })];
    items.push(workItem(5001, "Product Backlog Item", {}, { parent: 5000 }));
    for (let id = 1; id <= 450; id += 1) items.push(workItem(id, "Task", { "System.CreatedBy": viewer }));
    const { requests } = serveFixture(fixtureWith(...items));

    const result = await plugin.syncConnection!(connection(), [], { specTrees: { rules: [{ treeTop: true }] } } as never);

    expect(result.items.map((item) => item.externalId).sort()).toEqual(["5000", "5001"]);
    const authored = wiqlQueries(requests).filter(({ query }) => query.includes("[System.CreatedBy] = @Me"));
    expect(authored.map(({ query }) => /\[System\.Id\] > (\d+)/.exec(query)?.[1])).toEqual(["0", "200", "400"]);
    expect(authored.every(({ query }) => !query.includes("[System.WorkItemType] IN") && !query.includes("CONTAINS"))).toBe(
      true,
    );
    expect(authored.every(({ top }) => Number(top) === 201)).toBe(true);
  });

  it("fails the sync when more than 1,000 open items the user created could be specs", async () => {
    const items = [];
    for (let id = 1; id <= 1001; id += 1) items.push(workItem(id, "Feature", { "System.CreatedBy": viewer }));
    serveFixture(fixtureWith(...items));

    await expect(plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never)).rejects.toThrow(
      /More than 1,000 open work items you created.*The sync was not applied/,
    );
  });

  it("brings no tree for a closed spec, whether the user's item is under it or the user created it", async () => {
    serveFixture(
      fixtureWith(
        workItem(10, "Feature", { "System.State": "Closed" }),
        workItem(11, "Task", mine, { parent: 10 }),
        workItem(12, "Task", {}, { parent: 10 }),
        workItem(20, "Feature", { "System.State": "Closed", "System.CreatedBy": viewer }),
        workItem(21, "Task", {}, { parent: 20 }),
      ),
    );

    const result = await plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never);

    expect(result.items.map((item) => item.externalId)).toEqual(["11"]);
  });

  it("brings a tree's closed items only when Ajour tracks them, and the open items under a closed one", async () => {
    serveFixture(
      fixtureWith(
        workItem(10, "Feature", mine),
        workItem(11, "Product Backlog Item", { "System.State": "Closed" }, { parent: 10 }),
        workItem(12, "Task", {}, { parent: 11 }),
        workItem(13, "Task", { "System.State": "Closed" }, { parent: 11 }),
        workItem(14, "Task", { "System.State": "Closed" }, { parent: 11 }),
      ),
    );

    const result = await plugin.syncConnection!(connection(), [{ localWorkItemId: "local-13", sourceId: sourceId(13) }], {
      specTrees: FEATURES,
    } as never);

    expect(result.items.map((item) => [item.externalId, item.stateDone]).sort()).toEqual([
      ["10", false],
      ["12", false],
      ["13", true],
    ]);
  });

  it("leaves out a hidden type with what is under it, and an item the token can't read", async () => {
    const fixture = fixtureWith(
      workItem(10, "Feature", mine),
      workItem(11, "Test Case", {}, { parent: 10 }),
      workItem(12, "Task", {}, { parent: 11 }),
      workItem(13, "Product Backlog Item", {}, { parent: 10 }),
      workItem(14, "Product Backlog Item", {}, { parent: 10 }),
    );
    serveFixture(fixture, {
      // The token can't read item 14: the service answers null for it.
      override: (request) => {
        if (label(request) !== "POST /_apis/wit/workitemsbatch") return undefined;
        const batch = JSON.parse(request.bodyText!) as { ids: number[] };
        if (!batch.ids.includes(14)) return undefined;
        const answer = fixture.answer({
          method: "POST",
          path: request.path,
          query: new URLSearchParams(),
          body: JSON.stringify({ ...JSON.parse(request.bodyText!), ids: batch.ids.filter((id) => id !== 14) }),
        });
        const value = (answer.json as { value: unknown[] }).value;
        return { status: 200, json: { value: batch.ids.map((id) => (id === 14 ? null : value.shift())) } };
      },
    });

    const result = await plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never);

    expect(result.items.map((item) => item.externalId).sort()).toEqual(["10", "13"]);
  });

  it("fails the sync, rather than return part of a tree, when a read of the tree fails", async () => {
    serveFixture(fixtureWith(...featureTree(1000, 3, 2)), {
      override: (request) =>
        // A batch of the Tasks, which only the tree reads.
        label(request) === "POST /_apis/wit/workitemsbatch" && request.bodyText!.includes("1002")
          ? { status: 500, json: { message: "The service is busy." } }
          : undefined,
    });

    await expect(plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never)).rejects.toThrow(
      /The service is busy/,
    );
  });

  it("fails the sync when the trees hold more than 2,000 items to return", async () => {
    serveFixture(fixtureWith(...featureTree(10_000, 20, 100)));

    await expect(plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never)).rejects.toThrow(
      /more than 2,000 work items to sync.*The sync was not applied/,
    );
  });

  it("reads closed items to find open ones, up to 10,000 read, then fails the sync", async () => {
    // 1 Feature, 10 closed PBIs and 1,000 closed Tasks under each: 10,011 items, none to return but the Feature.
    const tree = featureTree(20_000, 10, 1000).map((item) =>
      item.id === 20_000 ? item : { ...item, fields: { ...item.fields, "System.State": "Closed" } },
    );
    serveFixture(fixtureWith(...tree));

    await expect(plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never)).rejects.toThrow(
      /more than 10,000 work items, closed ones included.*The sync was not applied/,
    );
  });

  it("follows a source project's own rules, and none there when its list is empty", async () => {
    serveFixture(
      fixtureWith(
        workItem(10, "Feature", mine),
        workItem(11, "Task", {}, { parent: 10 }),
        workItem(20, "Epic", mine),
        workItem(21, "Task", {}, { parent: 20 }),
      ),
    );

    const own = await plugin.syncConnection!(
      connection(),
      [],
      { specTrees: { rules: [{ itemTypes: ["Feature"] }], projects: { [PROJECT]: [{ itemTypes: ["Epic"] }] } } } as never,
    );
    expect(own.items.map((item) => item.externalId).sort()).toEqual(["10", "20", "21"]);

    const none = await plugin.syncConnection!(
      connection(),
      [],
      { specTrees: { rules: [{ itemTypes: ["Feature"] }], projects: { [PROJECT]: [] } } } as never,
    );
    expect(none.items.map((item) => item.externalId).sort()).toEqual(["10", "20"]);
  });

  it("reads just the items a sync of source ids names, with no search and no tree", async () => {
    const { requests } = serveFixture(fixtureWith(...featureTree(1000, 3, 2)));

    const result = await plugin.syncConnection!(connection(), [{ localWorkItemId: "b", sourceId: sourceId(1002) }], {
      sourceIds: [sourceId(1002)],
      specTrees: FEATURES,
    } as never);

    expect(result.items.map((item) => item.externalId)).toEqual(["1002"]);
    expect(wiqlQueries(requests)).toEqual([]);
  });

  it("reads no tree on a changed-since check", async () => {
    const { requests } = serveFixture(fixtureWith(...featureTree(1000, 3, 2)));

    await plugin.syncConnection!(connection(), [], {
      changedSince: "2026-11-01T00:00:00.000Z",
      specTrees: FEATURES,
    } as never);

    expect(wiqlQueries(requests).some(({ query }) => query.includes("@Me") && query.includes("CreatedBy"))).toBe(false);
    // A Task is a grandchild of the user's Feature: only a tree would read it.
    expect(batches(requests).flatMap((batch) => batch.ids)).not.toContain(1002);
  });
});

describe("Azure DevOps spec trees under Open tasks across organization", () => {
  const organization = () => pluginConnection({ queryScope: "project_open_tasks" });
  /** 200 of Alba's Tasks changed after everything else: the base query comes back full. */
  const recentTasks = () =>
    Array.from({ length: 200 }, (_, index) =>
      workItem(9000 + index, "Task", { ...albas, "System.ChangedDate": "2026-12-10T10:00:00Z" }),
    );

  it("walks up only from the user's own items: someone else's item in scope pulls in no spec", async () => {
    // The fixture's base query finds only assigned items, so the unassigned ones are past the scope's 200.
    const { requests } = serveFixture(
      fixtureWith(
        workItem(10, "Feature"),
        workItem(11, "Task", albas, { parent: 10 }),
        workItem(12, "Product Backlog Item", {}, { parent: 10 }),
        workItem(20, "Feature", albas),
        workItem(21, "Product Backlog Item", {}, { parent: 20 }),
        workItem(30, "Feature"),
        workItem(31, "Task", mine, { parent: 30 }),
        workItem(32, "Product Backlog Item", {}, { parent: 30 }),
      ),
    );

    const result = await plugin.syncConnection!(organization(), [], { specTrees: FEATURES } as never);

    expect(result.items.map((item) => item.externalId).sort()).toEqual(["11", "20", "30", "31", "32"]);
    // Which of the scope's items are the user's: one WIQL over their ids.
    const assigned = wiqlQueries(requests).filter(
      ({ query }) => query.includes("[System.AssignedTo] = @Me") && query.includes("[System.Id] IN"),
    );
    expect(assigned).toHaveLength(1);
  });

  it("keeps the tracked items through the scope's own query, and brings no new tree item, with or without spec rules", async () => {
    const fixture = fixtureWith(
      ...recentTasks(),
      workItem(10, "Feature", albas),
      workItem(11, "Product Backlog Item", albas, { parent: 10 }),
      // New in the tree since the last sync: not tracked, and past the scope's 200.
      workItem(12, "Product Backlog Item", albas, { parent: 10 }),
    );
    const tracked = [10, 11].map((id) => ({ localWorkItemId: `local-${id}`, sourceId: sourceId(id) }));
    serveFixture(fixture);

    for (const options of [{ specTrees: FEATURES }, undefined]) {
      const result = await plugin.syncConnection!(organization(), tracked, options as never);
      const ids = new Set(result.items.map((item) => item.externalId));
      expect(ids.size).toBe(202);
      expect(ids.has("10") && ids.has("11")).toBe(true);
      expect(ids.has("12")).toBe(false);
    }
  });
});

describe("Azure DevOps spec tree reads that fail or stop", () => {
  const busy = { status: 500, json: { message: "The service is busy." } };
  const throttled = { status: 429, json: { message: "Too many requests." } };
  const batchIds = (request: RecordedHttpRequest) =>
    label(request) === "POST /_apis/wit/workitemsbatch" ? (JSON.parse(request.bodyText!) as { ids: number[] }).ids : [];

  for (const failure of [busy, throttled]) {
    it(`fails the sync when a read up the parents answers ${failure.status}`, async () => {
      serveFixture(
        fixtureWith(
          workItem(1, "Epic"),
          workItem(10, "Feature", {}, { parent: 1 }),
          workItem(11, "Product Backlog Item", {}, { parent: 10 }),
          workItem(12, "Task", mine, { parent: 11 }),
        ),
        // Item 10 is read first on the walk up: the base read's parents stop at 11.
        { override: (request) => (batchIds(request).includes(10) ? failure : undefined) },
      );

      await expect(plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never)).rejects.toThrow(
        new RegExp(failure.json.message),
      );
    });

    it(`fails the sync when the read of the specs the user created answers ${failure.status}`, async () => {
      serveFixture(
        fixtureWith(
          workItem(20, "Feature", { "System.CreatedBy": viewer }),
          workItem(21, "Product Backlog Item", {}, { parent: 20 }),
        ),
        { override: (request) => (batchIds(request).includes(20) ? failure : undefined) },
      );

      await expect(plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never)).rejects.toThrow(
        new RegExp(failure.json.message),
      );
    });
  }

  it("stops the walk up at a parent the service answers null for", async () => {
    const fixture = fixtureWith(
      workItem(10, "Feature"),
      workItem(11, "Product Backlog Item", {}, { parent: 10 }),
      workItem(12, "Task", mine, { parent: 11 }),
    );
    serveFixture(fixture, {
      // The token can't read item 10, the spec above the user's item.
      override: (request) => {
        const ids = batchIds(request);
        if (!ids.includes(10)) return undefined;
        const body = JSON.parse(request.bodyText!) as { ids: number[] };
        const answer = fixture.answer({
          method: "POST",
          path: request.path,
          query: new URLSearchParams(),
          body: JSON.stringify({ ...body, ids: ids.filter((id) => id !== 10) }),
        });
        const value = (answer.json as { value: unknown[] }).value;
        return { status: 200, json: { value: ids.map((id) => (id === 10 ? null : value.shift())) } };
      },
    });

    const result = await plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never);

    expect(result.items.map((item) => item.externalId)).toEqual(["12"]);
  });

  it("walks at most 20 parents up from the user's item", async () => {
    /** The user's Task under a chain of `levels` PBIs, with a Feature on top. */
    const chain = (levels: number) => {
      const items = [workItem(100, "Feature")];
      for (let level = 1; level <= levels; level += 1)
        items.push(workItem(100 + level, "Product Backlog Item", {}, { parent: 100 + level - 1 }));
      items.push(workItem(500, "Task", mine, { parent: 100 + levels }));
      return items;
    };

    // The Feature 20 parents up joins with its tree, 21 up it doesn't.
    serveFixture(fixtureWith(...chain(19)));
    const near = await plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never);
    expect(near.items.map((item) => item.externalId)).toContain("100");
    expect(near.items).toHaveLength(21);

    vi.unstubAllGlobals();
    serveFixture(fixtureWith(...chain(20)));
    const far = await plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never);
    expect(far.items.map((item) => item.externalId)).toEqual(["500"]);
  });

  it("fails the sync when the trees take the result past 6 MiB", async () => {
    // 110 items with a description of 64,000 characters, the most a candidate carries: about 7 MB.
    const long = { "System.Description": "x".repeat(64_000) };
    const items = [workItem(1000, "Feature", { ...mine, ...long })];
    for (let id = 1001; id < 1110; id += 1) items.push(workItem(id, "Product Backlog Item", long, { parent: 1000 }));
    serveFixture(fixtureWith(...items));

    await expect(plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never)).rejects.toThrow(
      /The spec trees hold more than Ajour can take in one sync.*The sync was not applied/,
    );
  });
});

describe("Azure DevOps blocking links (les-cabochons/ajour#1080)", () => {
  it("sends each item's predecessors by source id, [] for none, with those outside the sync as context", async () => {
    const { requests } = serveFixture(
      fixtureWith(
        workItem(1000, "Feature", mine),
        workItem(1001, "Product Backlog Item", {}, { parent: 1000 }),
        workItem(1002, "Product Backlog Item", {}, { parent: 1000, predecessors: [1001, 5000, 5001, 5002] }),
        workItem(5000, "Product Backlog Item", { "System.State": "Closed" }),
        workItem(5001, "Bug"),
      ),
    );

    const result = await plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never);

    const blockedBy = Object.fromEntries(result.items.map((item) => [item.externalId, item.blockedBy]));
    expect(blockedBy).toEqual({
      "1000": [],
      "1001": [],
      // 5002 is one the token can't read: named, so Ajour counts it as open.
      "1002": [sourceId(1001), sourceId(5000), sourceId(5001), `${ORGANIZATION_URL}/_workitems/edit/5002`],
    });
    expect(result.contextItems.map((item) => [item.externalId, item.stateDone])).toEqual([
      ["5000", true],
      ["5001", false],
    ]);
    // The predecessors outside the sync come in one batch, fields only.
    const blockerReads = batches(requests).filter((batch) => batch.ids.includes(5000));
    expect(blockerReads).toEqual([expect.objectContaining({ ids: [5000, 5001, 5002] })]);
    expect(blockerReads[0]?.$expand).toBeUndefined();
  });

  it("reads only an item's first 100 predecessors, the ones Ajour keeps", async () => {
    const predecessors = Array.from({ length: 150 }, (_, index) => 5000 + index);
    const { requests } = serveFixture(
      fixtureWith(
        workItem(1000, "Feature", mine),
        workItem(1001, "Product Backlog Item", {}, { parent: 1000, predecessors }),
        ...predecessors.map((id) => workItem(id, "Bug")),
      ),
    );

    const result = await plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never);

    const item = result.items.find((candidate) => candidate.externalId === "1001");
    expect(item?.blockedBy).toEqual(predecessors.slice(0, 100).map(sourceId));
    const blockerReads = batches(requests).filter((batch) => batch.ids.some((id) => id >= 5000));
    expect(blockerReads.map((batch) => batch.ids)).toEqual([predecessors.slice(0, 100)]);
    expect(result.contextItems).toHaveLength(100);
  });

  it("stops reading predecessors once the sync has read 10,000 work items, and names the rest as open", async () => {
    // 101 PBIs with 100 predecessors each outside the sync: 10,100 to read, past what's left of 10,000.
    const tree = featureTree(1000, 101, 0);
    const pbis = tree.slice(1).map((item, pbi) => ({
      ...item,
      predecessors: Array.from({ length: 100 }, (_, index) => 100_000 + pbi * 100 + index),
    }));
    const blockers = pbis.flatMap((item) => item.predecessors.map((id) => workItem(id, "Bug")));
    const { requests } = serveFixture(fixtureWith(tree[0]!, ...pbis, ...blockers));

    const result = await plugin.syncConnection!(connection(), [], { specTrees: FEATURES } as never);

    const blockerIds = batches(requests)
      .flatMap((batch) => batch.ids)
      .filter((id) => id >= 100_000);
    const treeReads = batches(requests)
      .filter((batch) => batch.$expand === "Relations")
      .reduce((count, batch) => count + batch.ids.length, 0);
    expect(blockerIds.length + treeReads).toBeLessThanOrEqual(10_000);
    expect(blockerIds.length).toBeGreaterThan(9_000);
    expect(new Set(blockerIds).size).toBe(blockerIds.length);
    // The last PBI's predecessors weren't read: named by address, so Ajour counts them open.
    const last = result.items.find((item) => item.externalId === String(pbis.at(-1)!.id));
    expect(last?.blockedBy).toHaveLength(100);
    expect(last?.blockedBy?.at(-1)).toBe(`${ORGANIZATION_URL}/_workitems/edit/${pbis.at(-1)!.predecessors.at(-1)}`);
    // The first PBI's were: named in their project.
    const first = result.items.find((item) => item.externalId === String(pbis[0]!.id));
    expect(first?.blockedBy?.[0]).toBe(sourceId(100_000));
  });

  it("reads no blocking links while no profile is on, and leaves them out", async () => {
    const { requests } = serveFixture(
      fixtureWith(workItem(1, "Product Backlog Item", mine, { predecessors: [2] }), workItem(2, "Bug")),
    );

    const result = await plugin.syncConnection!(connection(), []);

    expect(result.items.map((item) => [item.externalId, item.blockedBy])).toEqual([["1", undefined]]);
    expect(batches(requests).some((batch) => batch.ids.includes(2))).toBe(false);
  });
});
