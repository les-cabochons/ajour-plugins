import { afterEach, describe, expect, it, vi } from "vitest";
import type { AzureDevOpsConnectionInput } from "../src/azure-devops.ts";
import { listAzureItemActivity } from "../src/activity.ts";
import {
  DEFAULT_PRIORITY_LEVEL_VALUES,
  parsePriorityLevelRanges,
} from "../src/priority-levels.ts";
import { ALL_ACCESS, stubAzureFetch } from "./support/azure-ajour.ts";

/*
 * A work item's activity for Ajour's backlog peek (les-cabochons/ajour#1086):
 * its creation and its state and assignee changes, newest first, from
 * `workItems/{id}/updates` answers in the shape Azure DevOps gives.
 */

const ORG = "https://dev.azure.com/contoso";
const ANA = "0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d";
const ME = "11111111-2222-3333-4444-555555555555";
const SOURCE_ID = `${ORG}/Contoso%20Portal/_workitems/edit/4821`;

function config(): AzureDevOpsConnectionInput {
  return {
    id: "connection-1",
    label: "Main connection",
    tenantLabel: "Contoso",
    organizationUrl: ORG,
    access: ALL_ACCESS,
    queryScope: "assigned_to_me",
    priorityLevels: parsePriorityLevelRanges(DEFAULT_PRIORITY_LEVEL_VALUES),
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const ana = {
  id: ANA,
  displayName: "Ana Silva",
  uniqueName: "ana@contoso.com",
};
const me = {
  id: ME.toUpperCase(),
  displayName: "Alex",
  uniqueName: "alex@contoso.com",
};

/** Update `rev` as Azure DevOps answers it: who made it, when, and the fields it changed. */
function update(
  rev: number,
  by: object,
  at: string,
  fields: Record<string, unknown> = {},
) {
  return {
    id: rev,
    rev,
    workItemId: 4821,
    revisedBy: by,
    revisedDate: "9999-01-01T00:00:00Z",
    fields: { "System.ChangedDate": { newValue: at }, ...fields },
  };
}

const updates = [
  update(1, ana, "2026-12-01T09:00:00Z", {
    "System.State": { newValue: "New" },
    "System.CreatedDate": { newValue: "2026-12-01T09:00:00Z" },
  }),
  update(2, ana, "2026-12-02T09:00:00Z", {
    "System.AssignedTo": { newValue: me },
  }),
  // A description edit: not an activity change.
  update(3, me, "2026-12-03T09:00:00Z", {
    "System.Description": { newValue: "<p>More</p>" },
  }),
  update(4, me, "2026-12-04T09:00:00Z", {
    "System.State": { oldValue: "New", newValue: "Active" },
    "System.AssignedTo": { oldValue: me, newValue: ana },
  }),
];

/** Answers the work item's revision and its updates past `$skip`, at most `$top`. */
function fakeUpdates(all: unknown[], rev = all.length) {
  const requests: string[] = [];
  stubAzureFetch(
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requests.push(`${url.pathname}${url.search}`);
      if (url.pathname.endsWith("/_apis/connectionData")) {
        return json({
          authenticatedUser: {
            id: ME.toUpperCase(),
            providerDisplayName: "Alex",
          },
        });
      }
      if (url.pathname.endsWith("/_apis/wit/workitems/4821")) {
        return json({ id: 4821, rev, fields: { "System.Rev": rev } });
      }
      if (url.pathname.endsWith("/_apis/wit/workItems/4821/updates")) {
        const skip = Number(url.searchParams.get("$skip") ?? 0);
        const top = Number(url.searchParams.get("$top") ?? 200);
        const value = all.slice(skip, skip + top);
        return json({ count: value.length, value });
      }
      throw new Error(`Unexpected request: ${url}`);
    }),
  );
  return { requests };
}

describe("Azure DevOps item activity", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reads the creation and the state and assignee changes, newest first, with the viewer", async () => {
    const { requests } = fakeUpdates(updates);

    const result = await listAzureItemActivity(config(), {
      sourceId: SOURCE_ID,
      limit: 20,
    });

    const alex = { id: ME, displayName: "Alex" };
    const anaSilva = { id: ANA, displayName: "Ana Silva" };
    expect(result).toEqual({
      viewer: alex,
      changes: [
        {
          id: "4:assignee",
          revision: "4",
          kind: "assignee",
          at: "2026-12-04T09:00:00Z",
          actor: alex,
          from: "Alex",
          to: "Ana Silva",
        },
        {
          id: "4:state",
          revision: "4",
          kind: "state",
          at: "2026-12-04T09:00:00Z",
          actor: alex,
          from: "New",
          to: "Active",
        },
        {
          id: "2:assignee",
          revision: "2",
          kind: "assignee",
          at: "2026-12-02T09:00:00Z",
          actor: anaSilva,
          to: "Alex",
        },
        {
          id: "1:created",
          revision: "1",
          kind: "created",
          at: "2026-12-01T09:00:00Z",
          actor: anaSilva,
        },
      ],
    });
    expect(requests).toContainEqual(
      "/contoso/_apis/wit/workItems/4821/updates?%24top=200&%24skip=0&api-version=7.1",
    );
  });

  it("reads the newest updates of a long history, going back only until it has enough", async () => {
    const long = [
      ...updates,
      ...Array.from({ length: 300 }, (_, index) =>
        update(
          5 + index,
          me,
          `2026-12-05T09:${String(index % 60).padStart(2, "0")}:00Z`,
          {
            "System.Description": { newValue: `<p>${index}</p>` },
          },
        ),
      ),
      update(305, me, "2026-12-06T09:00:00Z", {
        "System.State": { oldValue: "Active", newValue: "Resolved" },
      }),
    ];
    const { requests } = fakeUpdates(long);

    const newest = await listAzureItemActivity(config(), {
      sourceId: SOURCE_ID,
      limit: 1,
    });
    expect(newest.changes.map((change) => change.id)).toEqual(["305:state"]);
    expect(requests.filter((request) => request.includes("/updates"))).toEqual([
      "/contoso/_apis/wit/workItems/4821/updates?%24top=200&%24skip=106&api-version=7.1",
    ]);

    requests.length = 0;
    const all = await listAzureItemActivity(config(), {
      sourceId: SOURCE_ID,
      limit: 20,
    });
    expect(all.changes.map((change) => change.id)).toEqual([
      "305:state",
      "4:assignee",
      "4:state",
      "2:assignee",
      "1:created",
    ]);
    expect(
      requests.filter((request) => request.includes("/updates")),
    ).toHaveLength(2);
  });

  it("reads past the item's revision when link changes made updates of their own", async () => {
    // Azure DevOps answers a link change made on its own as a separate
    // update that keeps the item's revision, so an item at revision 3 can
    // have six updates, and its newest change sits past the third.
    const linkOnly = (id: number, rev: number) => ({
      id,
      rev,
      workItemId: 4821,
      revisedBy: me,
      revisedDate: "9999-01-01T00:00:00Z",
      relations: {
        added: [
          {
            rel: "System.LinkTypes.Related",
            url: `${ORG}/_apis/wit/workItems/${id}`,
          },
        ],
      },
    });
    const linked = [
      updates[0],
      updates[1],
      linkOnly(3, 2),
      linkOnly(4, 2),
      linkOnly(5, 2),
      {
        ...update(3, me, "2026-12-03T09:00:00Z", {
          "System.State": { oldValue: "New", newValue: "Active" },
        }),
        id: 6,
      },
    ];
    const { requests } = fakeUpdates(linked, 3);

    const result = await listAzureItemActivity(config(), {
      sourceId: SOURCE_ID,
      limit: 20,
    });

    expect(result.changes.map((change) => change.id)).toEqual([
      "3:state",
      "2:assignee",
      "1:created",
    ]);
    expect(requests.filter((request) => request.includes("/updates"))).toEqual([
      "/contoso/_apis/wit/workItems/4821/updates?%24top=200&%24skip=0&api-version=7.1",
    ]);
  });

  it("reads forward past a full page until a short page ends the updates", async () => {
    // 260 updates on 60 revisions: the read starts near the revision and
    // keeps going while pages come back full.
    const many = [
      ...updates,
      ...Array.from({ length: 255 }, (_, index) => ({
        id: 5 + index,
        rev: 4,
        workItemId: 4821,
        revisedBy: me,
        revisedDate: "9999-01-01T00:00:00Z",
        relations: { added: [] },
      })),
      {
        ...update(5, ana, "2026-12-07T09:00:00Z", {
          "System.AssignedTo": { oldValue: ana, newValue: me },
        }),
        id: 260,
      },
    ];
    const { requests } = fakeUpdates(many, 5);

    const newest = await listAzureItemActivity(config(), {
      sourceId: SOURCE_ID,
      limit: 1,
    });

    expect(newest.changes.map((change) => change.id)).toEqual(["5:assignee"]);
    expect(requests.filter((request) => request.includes("/updates"))).toEqual([
      "/contoso/_apis/wit/workItems/4821/updates?%24top=200&%24skip=0&api-version=7.1",
      "/contoso/_apis/wit/workItems/4821/updates?%24top=200&%24skip=200&api-version=7.1",
    ]);
  });

  /** A link change made on its own: an update that keeps the item's revision. */
  const linkOnly = (id: number, rev: number) => ({
    id,
    rev,
    workItemId: 4821,
    revisedBy: me,
    revisedDate: "9999-01-01T00:00:00Z",
    relations: { added: [] },
  });

  it("finds where the updates end before it reads the newest, when the forward pages run out", async () => {
    // Revision 2 with 1,102 updates, 1,100 of them link changes: five full
    // forward pages don't reach the end, where the state change sits.
    const long = [
      updates[0],
      ...Array.from({ length: 1_100 }, (_, index) => linkOnly(2 + index, 1)),
      {
        ...update(2, me, "2026-12-08T09:00:00Z", {
          "System.State": { oldValue: "New", newValue: "Active" },
        }),
        id: 1_102,
      },
    ];
    fakeUpdates(long, 2);

    const result = await listAzureItemActivity(config(), {
      sourceId: SOURCE_ID,
      limit: 20,
    });

    expect(result.changes[0]).toMatchObject({
      id: "2:state",
      from: "New",
      to: "Active",
    });
  });

  it("fails rather than answer old changes as the newest when it can't find the end", async () => {
    const requests: string[] = [];
    stubAzureFetch(
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        requests.push(url.search);
        if (url.pathname.endsWith("/_apis/connectionData")) {
          return json({ authenticatedUser: { id: ME, providerDisplayName: "Alex" } });
        }
        if (url.pathname.endsWith("/_apis/wit/workitems/4821")) {
          return json({ id: 4821, rev: 1 });
        }
        // An update at every position: the list never ends.
        const skip = Number(url.searchParams.get("$skip") ?? 0);
        const top = Number(url.searchParams.get("$top") ?? 200);
        return json({
          value: Array.from({ length: top }, (_, index) =>
            linkOnly(skip + index + 1, 1),
          ),
        });
      }),
    );

    await expect(
      listAzureItemActivity(config(), { sourceId: SOURCE_ID, limit: 20 }),
    ).rejects.toThrow("more updates than Ajour reads");
    expect(requests.length).toBeLessThan(40);
  });

  it("fails rather than say there are no changes when none is among the newest updates it reads", async () => {
    // Only the creation changed a field Activity shows, 1,500 updates back.
    const linked = [
      updates[0],
      ...Array.from({ length: 1_500 }, (_, index) => linkOnly(2 + index, 1)),
    ];
    fakeUpdates(linked, 1);

    await expect(
      listAzureItemActivity(config(), { sourceId: SOURCE_ID, limit: 20 }),
    ).rejects.toThrow("more updates than Ajour reads");
  });

  it("leaves the author out when an update doesn't name one", async () => {
    const { revisedBy: _dropped, ...anonymous } = update(
      2,
      ana,
      "2026-12-02T09:00:00Z",
      { "System.State": { oldValue: "New", newValue: "Active" } },
    );
    fakeUpdates([updates[0], anonymous]);

    const result = await listAzureItemActivity(config(), {
      sourceId: SOURCE_ID,
      limit: 1,
    });

    expect(result.changes).toEqual([
      {
        id: "2:state",
        revision: "2",
        kind: "state",
        at: "2026-12-02T09:00:00Z",
        from: "New",
        to: "Active",
      },
    ]);
  });

  it("refuses a source id that isn't one of the organization's work items", async () => {
    fakeUpdates(updates);

    await expect(
      listAzureItemActivity(config(), {
        sourceId: "https://dev.azure.com/other/_workitems/edit/1",
        limit: 5,
      }),
    ).rejects.toThrow("is not an Azure DevOps work item");
  });
});
