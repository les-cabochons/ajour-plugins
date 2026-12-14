import { afterEach, describe, expect, it, vi } from "vitest";
import {
  syncAzureDevOpsConnection,
  type AzureDevOpsConnectionInput,
} from "../src/azure-devops.ts";
import { writeBlockers } from "../src/blockers.ts";
import { listAzureSettleStates, writeAzureSettle } from "../src/settle.ts";
import {
  DEFAULT_PRIORITY_LEVEL_VALUES,
  parsePriorityLevelRanges,
} from "../src/priority-levels.ts";
import { AGILE_TASK_STATES } from "./work-item-type-states.ts";
import { ALL_ACCESS, stubAzureFetch } from "./support/azure-ajour.ts";

const ORG = "https://dev.azure.com/contoso";

function sourceId(id: number) {
  return `${ORG}/Mercury/_workitems/edit/${id}`;
}

function buildConnection(
  overrides: Partial<AzureDevOpsConnectionInput> = {},
): AzureDevOpsConnectionInput {
  return {
    id: "connection-1",
    label: "Main connection",
    tenantLabel: "Contoso",
    organizationUrl: ORG,
    access: ALL_ACCESS,
    queryScope: "assigned_to_me",
    priorityLevels: parsePriorityLevelRanges(DEFAULT_PRIORITY_LEVEL_VALUES),
    ...overrides,
  };
}

/** A custom "MS Priority" field that runs from 1 to 100. */
const MS_PRIORITY_LEVELS = parsePriorityLevelRanges({
  urgent: "1-25",
  high: "26-50",
  medium: "51-75",
  low: "76-100",
});

function task(title: string, state: string, extra: Record<string, unknown> = {}) {
  return {
    "System.Title": title,
    "System.State": state,
    "System.TeamProject": "Mercury",
    "System.WorkItemType": "Task",
    ...extra,
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * A small Azure DevOps: the WIQL query returns `queryIds`, work items come
 * from `items`, and PATCH applies its operations unless `rejectPatch` is set.
 */
function fakeAzureDevOps({
  items,
  queryIds = Object.keys(items).map(Number),
  states = AGILE_TASK_STATES,
  fields = [],
  rejectPatch,
  workflowFields,
  revAfterPatch,
  rev,
  conflict,
  relations = {},
}: {
  items: Record<number, Record<string, unknown>>;
  queryIds?: number[];
  states?: unknown[] | "fail";
  fields?: unknown[];
  rejectPatch?: string;
  workflowFields?: Record<string, unknown>;
  /** The item's revision a PATCH answers. */
  revAfterPatch?: number;
  /** The item's revision a GET answers. */
  rev?: number;
  /** How a PATCH whose `test /rev` fails is refused: someone changed the item since. */
  conflict?: { status: number; message: string };
  /** Each item's links, which a GET answers and a PATCH's `/relations` operations change. */
  relations?: Record<number, Array<{ rel: string; url: string }>>;
}) {
  const patches: Array<{ id: number; body: unknown }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/workitemtypes/")) {
      return states === "fail" ? json({ message: "Not found" }, 404) : json({ value: states });
    }
    if (url.includes("/_apis/wit/wiql")) {
      return json({ workItems: queryIds.map((id) => ({ id })) });
    }
    if (url.includes("/_apis/wit/fields")) {
      return json({ value: fields });
    }
    if (url.includes("/_apis/wit/workitemsbatch")) {
      const body = JSON.parse(String(init?.body)) as { ids: number[] };
      return json({
        value: body.ids
          .filter((id) => items[id])
          .map((id) => ({ id, fields: items[id], relations: [] })),
      });
    }
    const single = /\/_apis\/wit\/workitems\/(\d+)/.exec(url);
    if (single) {
      const id = Number(single[1]);
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Array<{ path: string; value: unknown }>;
        patches.push({ id, body });
        if (rejectPatch) {
          return json({ message: rejectPatch }, 400);
        }
        if (conflict && body.some((operation) => operation.path === "/rev")) {
          return json({ message: conflict.message, typeKey: "TestOperationFailedException" }, conflict.status);
        }
        for (const operation of body) {
          if (operation.path === "/relations/-") {
            relations[id] = [...(relations[id] ?? []), operation.value as { rel: string; url: string }];
            continue;
          }
          const removed = /^\/relations\/(\d+)$/.exec(operation.path);
          if (removed) {
            relations[id] = (relations[id] ?? []).filter((_, index) => index !== Number(removed[1]));
            continue;
          }
          if (!operation.path.startsWith("/fields/")) continue;
          items[id] = { ...items[id], [operation.path.replace("/fields/", "")]: operation.value };
        }
        items[id] = { ...items[id], ...workflowFields };
        if (revAfterPatch !== undefined) {
          return json({ id, rev: revAfterPatch, fields: items[id] });
        }
      }
      return json({
        id,
        ...(rev !== undefined ? { rev } : {}),
        fields: items[id],
        ...(relations[id] ? { relations: relations[id] } : {}),
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const { requests } = stubAzureFetch(fetchMock);
  return { patches, requests };
}

describe("Azure DevOps state categories in sync", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("imports Resolved items and reports each item's category", async () => {
    fakeAzureDevOps({
      items: {
        1: task("Build the form", "Active"),
        2: task("Waiting on QA", "Resolved"),
        3: task("Shipped", "Closed"),
      },
    });

    const result = await syncAzureDevOpsConnection(buildConnection());

    expect(
      result.items.map((item) => [item.title, item.stateCategory, item.stateDone]),
    ).toEqual([
      ["Build the form", "In Progress", false],
      ["Waiting on QA", "Resolved", false],
    ]);
  });

  it("reports Ajour's items that reached a done category, fetching those the query no longer returns", async () => {
    fakeAzureDevOps({
      items: {
        1: task("Still open", "Active"),
        2: task("Closed in the query", "Closed"),
        3: task("Removed outside the query", "Removed"),
        4: task("Closed but never imported", "Closed"),
      },
      queryIds: [1, 2, 4],
    });

    const result = await syncAzureDevOpsConnection(buildConnection(), [
      { localWorkItemId: "a", sourceId: sourceId(1) },
      { localWorkItemId: "b", sourceId: sourceId(2) },
      { localWorkItemId: "c", sourceId: sourceId(3) },
    ]);

    expect(
      result.items
        .filter((item) => item.stateDone)
        .map((item) => [item.sourceId, item.state, item.stateCategory]),
    ).toEqual([
      [sourceId(2), "Closed", "Completed"],
      [sourceId(3), "Removed", "Removed"],
    ]);
  });

  it("sends a done item's tags, since a triage tag can outlive Done", async () => {
    fakeAzureDevOps({
      items: {
        2: task("Closed in the query", "Closed", { "System.Tags": "ready-for-agent" }),
        3: task("Removed outside the query", "Removed", { "System.Tags": "Flow-X; ready-for-human" }),
      },
      queryIds: [2],
    });

    const result = await syncAzureDevOpsConnection(buildConnection(), [
      { localWorkItemId: "b", sourceId: sourceId(2) },
      { localWorkItemId: "c", sourceId: sourceId(3) },
    ]);

    expect(
      result.items
        .filter((item) => item.stateDone)
        .map((item) => [item.sourceId, item.labels]),
    ).toEqual([
      [sourceId(2), [{ name: "ready-for-agent" }]],
      [sourceId(3), [{ name: "Flow-X" }, { name: "ready-for-human" }]],
    ]);
  });

  it("falls back to state names when the work item type's states can't be loaded", async () => {
    fakeAzureDevOps({
      items: {
        1: task("Open", "Active"),
        2: task("Waiting on QA", "Resolved"),
        3: task("Done", "Closed"),
      },
      states: "fail",
    });

    const result = await syncAzureDevOpsConnection(buildConnection());

    expect(result.items.map((item) => [item.title, item.stateCategory])).toEqual([
      ["Open", undefined],
      ["Waiting on QA", undefined],
    ]);
  });
});

describe("Azure DevOps settle", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("lists the work item type's states by category, with the done ones marked", async () => {
    fakeAzureDevOps({
      items: { 7: task("Fix login", "Active") },
      states: [
        { name: "Closed", category: "Completed" },
        { name: "Active", category: "InProgress" },
        { name: "Waiting for client", category: "InProgress" },
        { name: "New", category: "Proposed" },
        { name: "Removed", category: "Removed" },
      ],
    });

    await expect(listAzureSettleStates(buildConnection(), sourceId(7))).resolves.toEqual({
      states: [
        { name: "New", category: "Proposed", done: false },
        { name: "Active", category: "In Progress", done: false },
        { name: "Waiting for client", category: "In Progress", done: false },
        { name: "Closed", category: "Completed", done: true },
        { name: "Removed", category: "Removed", done: true },
      ],
    });
  });

  it("writes the state and the lowest value of the priority level's range in one update", async () => {
    const azure = fakeAzureDevOps({
      items: { 7: task("Fix login", "Active", { "Custom.MSPriority": "50" }) },
      fields: [{ name: "MS Priority", referenceName: "Custom.MSPriority", type: "string" }],
    });

    const result = await writeAzureSettle(
      buildConnection({ priorityFieldName: "MS Priority", priorityLevels: MS_PRIORITY_LEVELS }),
      { sourceId: sourceId(7), state: "Closed", priority: "medium" },
    );

    expect(azure.patches).toEqual([
      {
        id: 7,
        body: [
          { op: "add", path: "/fields/System.State", value: "Closed" },
          { op: "add", path: "/fields/Custom.MSPriority", value: "51" },
        ],
      },
    ]);
    expect(result).toEqual({
      state: "Closed",
      stateCategory: "Completed",
      stateDone: true,
      priority: "medium",
    });
  });

  it("answers the revision the write made, which the item's activity names too", async () => {
    fakeAzureDevOps({ items: { 7: task("Fix login", "Active") }, revAfterPatch: 12 });

    const result = await writeAzureSettle(buildConnection(), {
      sourceId: sourceId(7),
      state: "Closed",
    });

    expect(result).toMatchObject({ state: "Closed", revision: "12" });
  });

  it("writes a number to a numeric priority field, and only the state when asked", async () => {
    const azure = fakeAzureDevOps({
      items: { 7: task("Fix login", "Active", { "Microsoft.VSTS.Common.Priority": 2 }) },
      fields: [
        { name: "Priority", referenceName: "Microsoft.VSTS.Common.Priority", type: "integer" },
      ],
    });
    const connection = buildConnection({ priorityFieldName: "Priority" });

    await writeAzureSettle(connection, { sourceId: sourceId(7), priority: "high" });
    await writeAzureSettle(connection, { sourceId: sourceId(7), state: "Resolved" });

    expect(azure.patches.map((patch) => patch.body)).toEqual([
      [{ op: "add", path: "/fields/Microsoft.VSTS.Common.Priority", value: 2 }],
      [{ op: "add", path: "/fields/System.State", value: "Resolved" }],
    ]);
  });

  it("writes the assignee's uniqueName with the state and priority in one update", async () => {
    const azure = fakeAzureDevOps({
      items: { 7: task("Fix login", "Active", { "Microsoft.VSTS.Common.Priority": 2 }) },
      fields: [
        { name: "Priority", referenceName: "Microsoft.VSTS.Common.Priority", type: "integer" },
      ],
    });

    const result = await writeAzureSettle(buildConnection({ priorityFieldName: "Priority" }), {
      sourceId: sourceId(7),
      state: "Resolved",
      priority: "low",
      assignee: "ana@contoso.com",
    });

    expect(azure.patches).toEqual([
      {
        id: 7,
        body: [
          { op: "add", path: "/fields/System.State", value: "Resolved" },
          { op: "add", path: "/fields/Microsoft.VSTS.Common.Priority", value: 4 },
          { op: "add", path: "/fields/System.AssignedTo", value: "ana@contoso.com" },
        ],
      },
    ]);
    expect(result).toEqual({
      state: "Resolved",
      stateCategory: "Resolved",
      stateDone: false,
      priority: "low",
    });
  });

  it("writes an assignee alone, and unassigns with the empty value that resets an identity field", async () => {
    const azure = fakeAzureDevOps({ items: { 7: task("Fix login", "Active") } });
    const connection = buildConnection();

    await writeAzureSettle(connection, { sourceId: sourceId(7), assignee: "ana@contoso.com" });
    await writeAzureSettle(connection, { sourceId: sourceId(7), assignee: null });

    expect(azure.patches.map((patch) => patch.body)).toEqual([
      [{ op: "add", path: "/fields/System.AssignedTo", value: "ana@contoso.com" }],
      [{ op: "add", path: "/fields/System.AssignedTo", value: "" }],
    ]);
  });

  it("refuses a write with nothing to change and a blank assignee, before writing", async () => {
    const azure = fakeAzureDevOps({ items: { 7: task("Fix login", "Active") } });

    await expect(writeAzureSettle(buildConnection(), { sourceId: sourceId(7) })).rejects.toThrow(
      "A settle write needs a state, a priority, an assignee, a title, tags or blockers.",
    );
    await expect(
      writeAzureSettle(buildConnection(), { sourceId: sourceId(7), assignee: "  " }),
    ).rejects.toThrow("An assignee needs a uniqueName");
    expect(azure.patches).toEqual([]);
  });

  it("returns the priority level after a state-only write applies a workflow rule", async () => {
    const azure = fakeAzureDevOps({
      items: { 7: task("Fix login", "Active", { "Custom.MSPriority": "50" }) },
      fields: [{ name: "MS Priority", referenceName: "Custom.MSPriority", type: "string" }],
      workflowFields: { "Custom.MSPriority": "80" },
    });

    const result = await writeAzureSettle(
      buildConnection({ priorityFieldName: "MS Priority", priorityLevels: MS_PRIORITY_LEVELS }),
      { sourceId: sourceId(7), state: "Resolved" },
    );

    expect(azure.patches[0]?.body).toEqual([
      { op: "add", path: "/fields/System.State", value: "Resolved" },
    ]);
    expect(result.priority).toBe("low");
  });

  it("refuses a priority level without values and returns no level for a value outside every range", async () => {
    const azure = fakeAzureDevOps({
      items: { 7: task("Fix login", "Active", { "Custom.MSPriority": "500" }) },
      fields: [{ name: "MS Priority", referenceName: "Custom.MSPriority", type: "string" }],
    });
    const connection = buildConnection({
      priorityFieldName: "MS Priority",
      priorityLevels: parsePriorityLevelRanges({ high: "1-10" }),
    });

    await expect(
      writeAzureSettle(connection, { sourceId: sourceId(7), priority: "urgent" }),
    ).rejects.toThrow("Set the Urgent priority values on the Azure DevOps connection");
    expect(azure.patches).toEqual([]);

    const result = await writeAzureSettle(connection, { sourceId: sourceId(7), state: "Resolved" });
    expect(result.priority).toBeUndefined();
  });

  it.each([
    "ticket-123",
    "https://dev.azure.com/contoso/Mercury/tickets/123",
    "https://dev.azure.com/another-org/Mercury/_workitems/edit/123",
    "https://dev.azure.com/contoso-other/Mercury/_workitems/edit/123",
    "https://example.com/contoso/Mercury/_workitems/edit/123",
    "https://dev.azure.com/contoso/Mercury/_workitems/edit/0",
    "https://dev.azure.com/contoso/Mercury/_workitems/edit/9007199254740992",
  ])("refuses to read or write an unrelated work item: %s", async (invalidSourceId) => {
    const fetchMock = vi.fn();
    stubAzureFetch(fetchMock);

    await expect(listAzureSettleStates(buildConnection(), invalidSourceId)).rejects.toThrow(
      "is not an Azure DevOps work item",
    );
    await expect(
      writeAzureSettle(buildConnection(), { sourceId: invalidSourceId, state: "Closed" }),
    ).rejects.toThrow("is not an Azure DevOps work item");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not fetch a tracked item from another organization during done sync", async () => {
    const { requests } = fakeAzureDevOps({ items: { 7: task("Done", "Closed") }, queryIds: [] });

    const result = await syncAzureDevOpsConnection(buildConnection(), [
      {
        localWorkItemId: "other-organization",
        sourceId: "https://dev.azure.com/another-org/Mercury/_workitems/edit/7",
      },
    ]);

    expect(result.items).toEqual([]);
    expect(requests.some((request) => request.path.includes("workitemsbatch"))).toBe(false);
  });

  it("refuses a priority without a priority field and passes on Azure DevOps' refusal", async () => {
    fakeAzureDevOps({
      items: { 7: task("Fix login", "Active") },
      rejectPatch: "The field 'State' contains the value 'Done' that is not in the list of supported values",
    });

    await expect(
      writeAzureSettle(buildConnection(), { sourceId: sourceId(7), priority: "urgent" }),
    ).rejects.toThrow("Set a priority field on the Azure DevOps connection");
    await expect(
      writeAzureSettle(buildConnection(), { sourceId: sourceId(7), state: "Done" }),
    ).rejects.toThrow("not in the list of supported values");
    await expect(
      writeAzureSettle(buildConnection(), { sourceId: "not-a-work-item", state: "Closed" }),
    ).rejects.toThrow("is not an Azure DevOps work item");
  });
});

describe("tag writes (ajour#1082)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("adds and removes tags in System.Tags, keeping the others, in one update the revision guards", async () => {
    const azure = fakeAzureDevOps({
      items: { 7: task("Fix login", "Active", { "System.Tags": "triage; ready-for-human; Backend" }) },
      rev: 12,
    });

    const result = await writeAzureSettle(buildConnection(), {
      sourceId: sourceId(7),
      addLabels: ["ready-for-agent"],
      removeLabels: ["ready-for-human"],
    });

    // The tags and revision are read first, so the update keeps the others.
    const read = azure.requests.find(
      (request) => request.method.toUpperCase() === "GET" && JSON.stringify(request).includes("workitems/7"),
    );
    expect(JSON.stringify(read)).toContain("System.Tags");
    expect(azure.patches).toEqual([
      {
        id: 7,
        body: [
          { op: "test", path: "/rev", value: 12 },
          { op: "add", path: "/fields/System.Tags", value: "triage; Backend; ready-for-agent" },
        ],
      },
    ]);
    expect(result).toMatchObject({ state: "Active", stateDone: false });
  });

  it("matches tags without case, as Azure DevOps does, and writes them with a state in the same update", async () => {
    const azure = fakeAzureDevOps({
      items: { 7: task("Fix login", "Active", { "System.Tags": "Ready-For-Human; Backend" }) },
      rev: 3,
    });

    await writeAzureSettle(buildConnection(), {
      sourceId: sourceId(7),
      state: "Resolved",
      addLabels: ["backend", "ready-for-agent"],
      removeLabels: ["ready-for-human"],
    });

    expect(azure.patches.map((patch) => patch.body)).toEqual([
      [
        { op: "test", path: "/rev", value: 3 },
        { op: "add", path: "/fields/System.State", value: "Resolved" },
        { op: "add", path: "/fields/System.Tags", value: "Backend; ready-for-agent" },
      ],
    ]);
  });

  it("clears the field when the last tag goes, and writes nothing when the tags are already right", async () => {
    const azure = fakeAzureDevOps({
      items: { 7: task("Fix login", "Active", { "System.Tags": "ready-for-human" }) },
      rev: 5,
    });

    await writeAzureSettle(buildConnection(), { sourceId: sourceId(7), removeLabels: ["ready-for-human"] });
    expect(azure.patches.map((patch) => patch.body)).toEqual([
      [
        { op: "test", path: "/rev", value: 5 },
        { op: "add", path: "/fields/System.Tags", value: "" },
      ],
    ]);

    azure.patches.length = 0;
    await expect(
      writeAzureSettle(buildConnection(), { sourceId: sourceId(7), removeLabels: ["needs-info"] }),
    ).resolves.toMatchObject({ state: "Active" });
    expect(azure.patches).toEqual([]);
  });

  it("says the item changed when its revision moved on before the tags were written", async () => {
    const changed =
      "The work item changed after Ajour read its tags. Settle again, or turn off Hand back to the agent.";
    for (const conflict of [
      { status: 409, message: "TF26071: This work item has been changed by someone else since you opened it." },
      { status: 412, message: "Precondition failed." },
      { status: 400, message: "Test operation failed. The value of /rev is 13, not 12." },
    ]) {
      fakeAzureDevOps({
        items: { 7: task("Fix login", "Active", { "System.Tags": "ready-for-human" }) },
        rev: 12,
        conflict,
      });
      await expect(
        writeAzureSettle(buildConnection(), { sourceId: sourceId(7), addLabels: ["ready-for-agent"] }),
      ).rejects.toThrow(changed);
    }
    // A refusal of anything else keeps Azure DevOps' own words.
    fakeAzureDevOps({
      items: { 7: task("Fix login", "Active") },
      rejectPatch: "The field 'State' contains the value 'Done' that is not in the list of supported values",
    });
    await expect(
      writeAzureSettle(buildConnection(), { sourceId: sourceId(7), state: "Done", addLabels: ["ready-for-agent"] }),
    ).rejects.toThrow("not in the list of supported values");
  });

  it("refuses a tag with a semicolon, which would split it in two, before writing", async () => {
    const azure = fakeAzureDevOps({ items: { 7: task("Fix login", "Active") }, rev: 1 });
    await expect(
      writeAzureSettle(buildConnection(), { sourceId: sourceId(7), addLabels: ["a;b"] }),
    ).rejects.toThrow('"a;b" can\'t be an Azure DevOps tag: tags can\'t hold a semicolon.');
    expect(azure.patches).toEqual([]);
  });
});

describe("blocker writes (ajour#1093)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const PREDECESSOR = "System.LinkTypes.Dependency-Reverse";
  const link = (id: number) => `${ORG}/_apis/wit/workItems/${id}`;

  it("links and unlinks predecessors in the same update as the tags, which the revision guards", async () => {
    const relations = {
      7: [
        { rel: "System.LinkTypes.Hierarchy-Reverse", url: link(1) },
        { rel: PREDECESSOR, url: link(8) },
        { rel: PREDECESSOR, url: link(9) },
      ],
    };
    const azure = fakeAzureDevOps({
      items: { 7: task("Fix login", "Active", { "System.Tags": "triage" }), 10: task("Ship API", "Active") },
      rev: 4,
      relations,
    });

    await writeAzureSettle(buildConnection(), {
      sourceId: sourceId(7),
      addLabels: ["ready-for-agent"],
      addBlockedBy: [sourceId(10)],
      removeBlockedBy: [sourceId(8), sourceId(9)],
    });

    // The links are read with the item, one read for the tags and links.
    const reads = azure.requests.filter(
      (request) => request.method.toUpperCase() === "GET" && JSON.stringify(request).includes("workitems/7"),
    );
    expect(reads).toHaveLength(1);
    expect(JSON.stringify(reads[0])).toContain("relations");
    expect(azure.patches.map((patch) => patch.body)).toEqual([
      [
        { op: "test", path: "/rev", value: 4 },
        { op: "add", path: "/fields/System.Tags", value: "triage; ready-for-agent" },
        // Removed from the last index down, so each index still names its link.
        { op: "remove", path: "/relations/2" },
        { op: "remove", path: "/relations/1" },
        { op: "add", path: "/relations/-", value: { rel: PREDECESSOR, url: link(10) } },
      ],
    ]);
    expect(relations[7]).toEqual([
      { rel: "System.LinkTypes.Hierarchy-Reverse", url: link(1) },
      { rel: PREDECESSOR, url: link(10) },
    ]);
  });

  it("writes nothing for a blocker already linked or one not linked to remove, and leaves a successor link alone", async () => {
    const azure = fakeAzureDevOps({
      items: { 7: task("Fix login", "Active") },
      rev: 2,
      relations: { 7: [{ rel: PREDECESSOR, url: link(8) }, { rel: "System.LinkTypes.Dependency-Forward", url: link(9) }] },
    });

    await expect(
      writeAzureSettle(buildConnection(), {
        sourceId: sourceId(7),
        addBlockedBy: [sourceId(8)],
        removeBlockedBy: [sourceId(9)],
      }),
    ).resolves.toMatchObject({ state: "Active" });
    expect(azure.patches).toEqual([]);
  });

  it("refuses a blocker from another organization, and the item itself, before writing", async () => {
    const azure = fakeAzureDevOps({ items: { 7: task("Fix login", "Active") }, rev: 1 });
    await expect(
      writeAzureSettle(buildConnection(), {
        sourceId: sourceId(7),
        addBlockedBy: ["https://dev.azure.com/fabrikam/Mercury/_workitems/edit/8"],
      }),
    ).rejects.toThrow('"https://dev.azure.com/fabrikam/Mercury/_workitems/edit/8" is not an Azure DevOps work item.');
    await expect(
      writeAzureSettle(buildConnection(), { sourceId: sourceId(7), addBlockedBy: [sourceId(7)] }),
    ).rejects.toThrow("A work item can't block itself.");
    expect(azure.patches).toEqual([]);
  });

  it("says the links changed when the revision moved on before they were written", async () => {
    fakeAzureDevOps({
      items: { 7: task("Fix login", "Active") },
      rev: 12,
      conflict: { status: 409, message: "TF26071: This work item has been changed by someone else since you opened it." },
    });
    await expect(
      writeAzureSettle(buildConnection(), { sourceId: sourceId(7), addBlockedBy: [sourceId(8)] }),
    ).rejects.toThrow(
      "The work item changed after Ajour read its links, so Ajour changed nothing. Set the blockers again.",
    );
  });

  it("links the blockers of an item on its own, as a create does after it makes the item", async () => {
    const relations: Record<number, Array<{ rel: string; url: string }>> = {};
    const azure = fakeAzureDevOps({ items: { 7: task("Fix login", "New") }, rev: 1, relations });

    await writeBlockers(buildConnection(), 7, { add: [sourceId(8), sourceId(9)] });

    expect(azure.patches.map((patch) => patch.body)).toEqual([
      [
        { op: "test", path: "/rev", value: 1 },
        { op: "add", path: "/relations/-", value: { rel: PREDECESSOR, url: link(8) } },
        { op: "add", path: "/relations/-", value: { rel: PREDECESSOR, url: link(9) } },
      ],
    ]);
    expect(relations[7]).toHaveLength(2);
  });
  it("links to the organization root when the connection was saved with a project path", async () => {
    const azure = fakeAzureDevOps({ items: { 7: task("Fix login", "Active") }, rev: 3 });

    await writeAzureSettle(buildConnection({ organizationUrl: `${ORG}/Mercury` }), {
      sourceId: sourceId(7),
      addBlockedBy: [sourceId(8)],
    });

    expect(azure.patches.map((patch) => patch.body)).toEqual([
      [
        { op: "test", path: "/rev", value: 3 },
        { op: "add", path: "/relations/-", value: { rel: PREDECESSOR, url: link(8) } },
      ],
    ]);
  });
});
