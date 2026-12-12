import { serialize } from "node:v8";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as plugin from "../src/plugin.ts";
import {
  label,
  ORGANIZATION_URL,
  pluginConnection,
  serveFixture,
} from "./support/azure-ajour.ts";
import {
  ALBA,
  createAzureFixture,
  OTHER_PROJECT,
  PROJECT,
  REMAINING_WORK,
  VIEWER,
  type FixtureWorkItem,
} from "./support/azure-fixture.ts";

/*
 * The sync of every work item type, each candidate's parent and children
 * as context items, through the URL-routed fixture: it answers WIQL by the
 * query's type clauses, as categories, and gives each item's parent and
 * children as hierarchy links.
 */

const viewer = {
  id: VIEWER,
  displayName: "Ada Lovelace",
  uniqueName: "ada@contoso.com",
};
const alba = {
  id: ALBA,
  displayName: "Alba Reyes",
  uniqueName: "alba@contoso.com",
};

const sourceId = (id: number, project = PROJECT) =>
  `${ORGANIZATION_URL}/${project}/_workitems/edit/${id}`;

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

const connection = pluginConnection({
  remainingEstimateFieldName: "Remaining Work",
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the Azure DevOps sync of every type", () => {
  it("syncs a Feature, an Epic and a custom type assigned to the user, and no test case or other hidden type", async () => {
    const mine = { "System.AssignedTo": viewer };
    const { requests } = serveFixture(
      fixtureWith(
        workItem(60, "Feature", mine),
        workItem(61, "Epic", mine),
        workItem(62, "Risk", mine),
        workItem(63, "Test Case", mine),
        workItem(64, "Test Plan", mine),
        workItem(65, "Shared Steps", mine),
        workItem(66, "Code Review Request", mine),
      ),
    );

    const result = await plugin.syncConnection!(connection, []);

    expect(
      result.items.map((item) => [item.externalId, item.workItemType]),
    ).toEqual([
      ["61", "Epic"],
      ["60", "Feature"],
      ["62", "Risk"],
    ]);
    const wiql = requests.find(
      (request) => label(request) === "POST /_apis/wit/wiql",
    );
    expect(JSON.parse(wiql!.bodyText!).query).toContain(
      "[System.WorkItemType] NOT IN GROUP 'Microsoft.HiddenCategory'",
    );
  });

  it("leaves out test types by name on a server whose categories don't hold them", async () => {
    const mine = { "System.AssignedTo": viewer };
    const fixture = fixtureWith(
      workItem(60, "Feature", mine),
      workItem(63, "Test Case", mine),
    );
    serveFixture(fixture, {
      // A server where WIQL matches no type to the categories: every group clause passes.
      override: (request) => {
        if (label(request) !== "POST /_apis/wit/wiql") return undefined;
        const { query } = JSON.parse(request.bodyText!) as { query: string };
        const withoutGroups = query.replace(
          /\s*AND \[System\.WorkItemType\] NOT IN GROUP '[^']+'/g,
          "",
        );
        const answer = fixture.answer({
          method: "POST",
          path: "/_apis/wit/wiql",
          query: new URLSearchParams(),
          body: JSON.stringify({ query: withoutGroups }),
        });
        return { status: answer.status, body: JSON.stringify(answer.json) };
      },
    });

    const result = await plugin.syncConnection!(connection, []);

    expect(result.items.map((item) => item.workItemType)).toEqual(["Feature"]);
  });

  it("sends a User Story's Feature as a context item, and all its Tasks: done, someone else's or unassigned", async () => {
    serveFixture(
      fixtureWith(
        workItem(71, "Feature", {
          "System.AssignedTo": alba,
          [REMAINING_WORK]: 30,
        }),
        workItem(
          70,
          "User Story",
          { "System.AssignedTo": viewer },
          { parent: 71, related: [79] },
        ),
        workItem(72, "Task", { "System.AssignedTo": viewer }, { parent: 70 }),
        workItem(
          73,
          "Task",
          { "System.State": "Closed", "System.AssignedTo": viewer },
          { parent: 70 },
        ),
        workItem(
          74,
          "Task",
          {
            "System.AssignedTo": alba,
            "System.Description": "<p>Long notes</p>",
            [REMAINING_WORK]: 3.5,
          },
          { parent: 70 },
        ),
        workItem(75, "Bug", { "System.State": "New" }, { parent: 70 }),
        workItem(79, "Task", { "System.AssignedTo": alba }),
      ),
    );

    const result = await plugin.syncConnection!(connection, []);

    expect(
      result.items.map((item) => [item.externalId, item.parentSourceId]),
    ).toEqual([
      ["72", sourceId(70)],
      ["70", sourceId(71)],
    ]);
    expect(result.contextItems).toEqual([
      {
        sourceId: sourceId(71),
        externalId: "71",
        sourceUrl: sourceId(71),
        title: "Feature 71",
        workItemType: "Feature",
        state: "Active",
        stateDone: false,
        assignedTo: "Alba Reyes",
        remainingEstimateHours: 30,
      },
      {
        sourceId: sourceId(73),
        externalId: "73",
        sourceUrl: sourceId(73),
        title: "Task 73",
        workItemType: "Task",
        state: "Closed",
        stateDone: true,
        assignedTo: "Ada Lovelace",
        parentSourceId: sourceId(70),
      },
      {
        sourceId: sourceId(74),
        externalId: "74",
        sourceUrl: sourceId(74),
        title: "Task 74",
        workItemType: "Task",
        state: "Active",
        stateDone: false,
        assignedTo: "Alba Reyes",
        parentSourceId: sourceId(70),
        remainingEstimateHours: 3.5,
      },
      {
        sourceId: sourceId(75),
        externalId: "75",
        sourceUrl: sourceId(75),
        title: "Bug 75",
        workItemType: "Bug",
        state: "New",
        stateDone: false,
        parentSourceId: sourceId(70),
      },
    ]);
  });

  it("gives a Task directly under a Feature the Feature as its parent, by the Feature's own project", async () => {
    serveFixture(
      fixtureWith(
        workItem(
          81,
          "Feature",
          { "System.TeamProject": OTHER_PROJECT },
          { parent: 82 },
        ),
        workItem(82, "Epic", { "System.TeamProject": OTHER_PROJECT }),
        workItem(80, "Task", { "System.AssignedTo": viewer }, { parent: 81 }),
      ),
    );

    const result = await plugin.syncConnection!(connection, []);

    expect(result.items).toEqual([
      expect.objectContaining({
        externalId: "80",
        parentSourceId: sourceId(81, OTHER_PROJECT),
      }),
    ]);
    expect(result.contextItems).toEqual([
      expect.objectContaining({
        sourceId: sourceId(81, OTHER_PROJECT),
        sourceUrl: sourceId(81, OTHER_PROJECT),
        workItemType: "Feature",
      }),
    ]);
    // The Feature's own parent is not read: an item shows its direct parent only.
    expect(result.contextItems![0]).not.toHaveProperty("parentSourceId");
  });

  it("links a context item to its parent when that parent came too", async () => {
    // Epic 90 (mine) → Feature 91 (Alba's) → Story 92 (mine).
    serveFixture(
      fixtureWith(
        workItem(90, "Epic", { "System.AssignedTo": viewer }),
        workItem(91, "Feature", { "System.AssignedTo": alba }, { parent: 90 }),
        workItem(
          92,
          "User Story",
          { "System.AssignedTo": viewer },
          { parent: 91 },
        ),
      ),
    );

    const result = await plugin.syncConnection!(connection, []);

    expect(result.contextItems).toEqual([
      expect.objectContaining({
        externalId: "91",
        parentSourceId: sourceId(90),
      }),
    ]);
  });

  it("leaves a context item's parent link out when the result doesn't hold that parent", async () => {
    // Epic 95, which the query finds but can't sync without a title → Feature 96 (Alba's) → Story 97 (mine).
    serveFixture(
      fixtureWith(
        workItem(95, "Epic", {
          "System.Title": " ",
          "System.AssignedTo": viewer,
        }),
        workItem(96, "Feature", { "System.AssignedTo": alba }, { parent: 95 }),
        workItem(
          97,
          "User Story",
          { "System.AssignedTo": viewer },
          { parent: 96 },
        ),
      ),
    );

    const result = await plugin.syncConnection!(connection, []);

    expect(result.items.map((item) => item.externalId)).toEqual(["97"]);
    expect(result.contextItems).toEqual([
      expect.objectContaining({ externalId: "96" }),
    ]);
    expect(result.contextItems![0]).not.toHaveProperty("parentSourceId");
  });

  it("keeps an older Ajour's fields flat, and sends a done item once, as a selectable candidate", async () => {
    const fixture = fixtureWith(
      workItem(70, "User Story", { "System.AssignedTo": viewer }),
      workItem(72, "Task", { "System.AssignedTo": viewer }, { parent: 70 }),
      workItem(
        73,
        "Task",
        {
          "System.Title": "y".repeat(255),
          "System.State": "Closed",
          "System.AssignedTo": viewer,
        },
        { parent: 70 },
      ),
      workItem(
        76,
        "Task",
        { "System.Title": "x".repeat(300), "System.AssignedTo": viewer },
        { parent: 70 },
      ),
    );
    serveFixture(fixture);

    const result = await plugin.syncConnection!(connection, [
      { localWorkItemId: "local-73", sourceId: sourceId(73) },
    ]);

    expect(
      result.items.map((item) => [
        item.externalId,
        item.depth,
        item.selectable,
        item.childCount,
        item.stateDone,
        item.selected,
      ]),
    ).toEqual([
      ["70", 0, true, 0, false, true],
      ["72", 0, true, 0, false, true],
      ["76", 0, true, 0, false, true],
      // Selectable, or an Ajour with source items would read it as a context item and never archive it.
      ["73", 0, true, 0, true, false],
    ]);
    expect(
      result.items.find((item) => item.externalId === "76")!.title,
    ).toHaveLength(240);
    // Azure DevOps allows 255 characters: a done item's title is cut too, or Ajour refuses the result.
    expect(result.items.find((item) => item.externalId === "73")).toMatchObject(
      { title: `${"y".repeat(237)}...`, parentSourceId: sourceId(70) },
    );
    expect(result.items.some((item) => "parentTitle" in item)).toBe(false);
    expect(result.contextItems).toEqual([]);
  });

  it("caps the candidates at 200, not their context", async () => {
    const stories = Array.from({ length: 3 }, (_, index) =>
      workItem(200 + index, "User Story", { "System.AssignedTo": viewer }),
    );
    const tasks = stories.flatMap((story) =>
      Array.from({ length: 150 }, (_, index) =>
        workItem(
          1_000 + (story.id - 200) * 150 + index,
          "Task",
          { "System.AssignedTo": alba },
          { parent: story.id },
        ),
      ),
    );
    const { requests } = serveFixture(fixtureWith(...stories, ...tasks));

    const result = await plugin.syncConnection!(connection, []);

    const wiql = requests.find(
      (request) => label(request) === "POST /_apis/wit/wiql",
    );
    expect(String(wiql!.query?.["$top"])).toBe("200");
    expect(result.items).toHaveLength(3);
    expect(result.contextItems).toHaveLength(450);
  });

  it("asks only for open items, so 200 recently closed Features don't push out an older tracked Task", async () => {
    const mine = { "System.AssignedTo": viewer };
    const features = Array.from({ length: 200 }, (_, index) =>
      workItem(500 + index, "Feature", {
        ...mine,
        "System.State": "Closed",
        "System.ChangedDate": "2026-12-10T10:00:00Z",
      }),
    );
    const task = workItem(900, "Task", {
      ...mine,
      "System.ChangedDate": "2026-11-01T10:00:00Z",
    });
    const { requests } = serveFixture(fixtureWith(...features, task));

    const result = await plugin.syncConnection!(connection, [
      { localWorkItemId: "local-900", sourceId: sourceId(900) },
    ]);

    expect(
      result.items.map((item) => [item.externalId, item.stateDone]),
    ).toEqual([["900", false]]);
    const wiql = requests.find(
      (request) => label(request) === "POST /_apis/wit/wiql",
    );
    expect(JSON.parse(wiql!.bodyText!).query).toContain(
      "[System.State] NOT IN ('Closed', 'Done', 'Removed')",
    );
  });

  it("reads tracked open items by id when the query comes back full, and keeps those still in scope", async () => {
    const mine = { "System.AssignedTo": viewer };
    const features = Array.from({ length: 200 }, (_, index) =>
      workItem(500 + index, "Feature", {
        ...mine,
        "System.ChangedDate": "2026-12-10T10:00:00Z",
      }),
    );
    const older = { "System.ChangedDate": "2026-11-01T10:00:00Z" };
    serveFixture(
      fixtureWith(
        ...features,
        workItem(900, "Task", { ...mine, ...older }),
        // Reassigned: out of the connection's scope.
        workItem(901, "Task", { "System.AssignedTo": alba, ...older }),
        workItem(902, "Task", { ...mine, ...older, "System.State": "Closed" }),
      ),
    );

    const result = await plugin.syncConnection!(connection, [
      { localWorkItemId: "local-900", sourceId: sourceId(900) },
      { localWorkItemId: "local-901", sourceId: sourceId(901) },
      { localWorkItemId: "local-902", sourceId: sourceId(902) },
    ]);

    const byId = new Map(result.items.map((item) => [item.externalId, item]));
    expect(result.items).toHaveLength(202);
    expect(byId.get("900")).toMatchObject({ stateDone: false, selected: true });
    expect(byId.has("901")).toBe(false);
    expect(byId.get("902")).toMatchObject({ stateDone: true });
  });

  it("trims context to a budget so a sync with many children stays under Ajour's result limit", async () => {
    // Ajour's host measures a result with v8's serializer and refuses one
    // over 8 MiB (MAX_PLUGIN_RESULT_BYTES).
    const resultLimit = 8 * 1024 * 1024;
    const longTitle = (id: number) =>
      id % 2
        ? `Reconcile the ledger entries that the nightly settlement job leaves unmatched ${id}`.padEnd(
            200,
            ".",
          )
        : `夜間の決済ジョブが照合できなかった元帳の項目を調整する ${id}`.padEnd(
            200,
            "。",
          );
    const features = Array.from({ length: 200 }, (_, index) =>
      workItem(50_000 + index, "Feature", {
        "System.Title": longTitle(50_000 + index),
        "System.AssignedTo": alba,
      }),
    );
    const stories = features.map((feature, index) =>
      workItem(
        index + 1,
        "User Story",
        { "System.AssignedTo": viewer },
        { parent: feature.id },
      ),
    );
    const tasks = stories.flatMap((story) =>
      Array.from({ length: 60 }, (_, index) => {
        const id = 100_000 + story.id * 100 + index;
        return workItem(
          id,
          "Engineering Task",
          {
            "System.Title": longTitle(id),
            "System.AssignedTo": alba,
            [REMAINING_WORK]: 2,
          },
          { parent: story.id },
        );
      }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { requests } = serveFixture(
      fixtureWith(...features, ...stories, ...tasks),
    );

    const result = await plugin.syncConnection!(connection, []);

    expect(result.items).toHaveLength(200);
    expect(serialize(result).byteLength).toBeLessThan(resultLimit);
    const contextBytes = serialize(result.contextItems).byteLength;
    expect(contextBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
    // The budget is filled, not left mostly empty.
    expect(contextBytes).toBeGreaterThan(1.5 * 1024 * 1024);
    const contextIds = (result.contextItems ?? []).map(
      (item) => item.externalId,
    );
    // Parents come first, then as many children as fit.
    expect(contextIds.slice(0, 200).sort()).toEqual(
      features.map((feature) => String(feature.id)).sort(),
    );
    expect(contextIds.length).toBeGreaterThan(200);
    expect(contextIds.length).toBeLessThan(200 + tasks.length);
    // Once a child doesn't fit, no further batch of children is read.
    const childBatches = requests.filter(
      (request) =>
        label(request) === "POST /_apis/wit/workitemsbatch" &&
        (JSON.parse(request.bodyText!) as { ids: number[] }).ids[0]! >= 100_000,
    );
    expect(childBatches.length).toBe(
      Math.floor((contextIds.length - 200) / 200) + 1,
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/left out \d+ child work items/),
    );
  });
});
