import { serialize } from "node:v8";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGitHubConfig } from "../src/config.ts";
import {
  HttpAnswer,
  PartialAnswer,
  pluginConnection,
  StatusAnswer,
  stubGitHub as stubGraphQL,
} from "./support/github-ajour.ts";
import { ISSUE_SETTLE_STATES, parseIssueUrl, syncIssues, writeIssueSettle } from "../src/issues.ts";

const config = buildGitHubConfig(pluginConnection({ exclude: "acme/legacy" }));
const connection = { id: "connection-1", label: "Work", tenantLabel: "Acme" };

function issue(number: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `I_${number}`,
    number,
    url: `https://github.com/acme/api/issues/${number}`,
    title: `Issue ${number}`,
    body: "  Steps to reproduce  ",
    state: "OPEN",
    stateReason: null,
    repository: { nameWithOwner: "acme/api" },
    assignees: { nodes: [{ login: "octocat" }] },
    labels: { nodes: [] },
    ...overrides,
  };
}

/** A parent or sub-issue as the sync reads it: no body or labels. */
function related(number: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `I_${number}`,
    number,
    url: `https://github.com/acme/api/issues/${number}`,
    title: `Issue ${number}`,
    state: "OPEN",
    stateReason: null,
    repository: { nameWithOwner: "acme/api" },
    assignees: { nodes: [{ login: "maya", name: "Maya Chen" }] },
    issueType: { name: "Feature" },
    ...overrides,
  };
}

function stubGitHub(handler: (call: { query: string; variables: Record<string, unknown> }) => unknown) {
  return stubGraphQL(handler).calls;
}

function searchResult(nodes: unknown[]) {
  return { search: { issueCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("parseIssueUrl", () => {
  it("reads issues of the connection's instance only", () => {
    expect(parseIssueUrl(config, "https://github.com/acme/api/issues/12")).toEqual({
      repository: "acme/api",
      number: 12,
    });
    expect(parseIssueUrl(config, "https://github.acme.com/acme/api/issues/12")).toBeNull();
    expect(parseIssueUrl(config, "https://github.com/acme/api/pull/12")).toBeNull();
    expect(parseIssueUrl(config, "not a url")).toBeNull();
  });
});

describe("syncIssues", () => {
  it("returns assigned open issues in scope and tracked issues that closed", async () => {
    const calls = stubGitHub((call) => {
      if (call.query.includes("search(")) {
        return searchResult([issue(1), issue(2, { repository: { nameWithOwner: "acme/legacy" }, url: "https://github.com/acme/legacy/issues/2" })]);
      }
      return {
        i0: { issue: issue(3, { state: "CLOSED", stateReason: "NOT_PLANNED" }) },
        i1: { issue: issue(4) },
      };
    });

    const result = await syncIssues(config, connection, [
      { localWorkItemId: "w1", sourceId: "https://github.com/acme/api/issues/1" },
      { localWorkItemId: "w3", sourceId: "https://github.com/acme/api/issues/3" },
      { localWorkItemId: "w4", sourceId: "https://github.com/acme/api/issues/4" },
      { localWorkItemId: "w5", sourceId: "https://dev.azure.com/contoso/_workitems/edit/5" },
    ]);

    expect(calls[0]?.variables.q).toBe("is:issue is:open assignee:@me archived:false");
    expect(calls[1]?.variables).toMatchObject({ o0: "acme", r0: "api", n0: 3, n1: 4 });
    expect(result.workItemUpdates).toEqual([]);
    expect(result.items).toEqual([
      {
        source: "github",
        connectionId: "connection-1",
        connectionLabel: "Work",
        tenantLabel: "Acme",
        sourceId: "https://github.com/acme/api/issues/1",
        externalId: "acme/api#1",
        sourceUrl: "https://github.com/acme/api/issues/1",
        title: "Issue 1",
        note: "Steps to reproduce",
        description: { text: "  Steps to reproduce" },
        projectName: "acme/api",
        workItemType: "Issue",
        state: "Open",
        stateCategory: "Open",
        stateDone: false,
        assignedTo: "octocat",
        assignee: { id: "octocat", displayName: "octocat" },
        otherAssignees: [],
        labels: [],
        depth: 0,
        selectable: true,
        selected: true,
        childCount: 0,
      },
      expect.objectContaining({
        sourceId: "https://github.com/acme/api/issues/3",
        state: "Closed as not planned",
        stateCategory: "Closed",
        stateDone: true,
        depth: 0,
        selectable: true,
        childCount: 0,
      }),
    ]);
  });

  it("sends each issue's labels with their colors, closed issues included", async () => {
    const calls = stubGitHub((call) => {
      if (call.query.includes("search(")) {
        return searchResult([
          issue(1, {
            labels: {
              nodes: [
                { name: "ready-for-agent", color: "0E8A16" },
                { name: " needs-triage ", color: "not-a-color" },
                { name: "  ", color: "ffffff" },
              ],
            },
          }),
        ]);
      }
      return { i0: { issue: issue(3, { state: "CLOSED", stateReason: "COMPLETED", labels: { nodes: [{ name: "bug", color: "d73a4a" }] } }) } };
    });

    const result = await syncIssues(config, connection, [
      { localWorkItemId: "w3", sourceId: "https://github.com/acme/api/issues/3" },
    ]);

    expect(calls[0]?.query).toContain("labels(first: 20) { nodes { id name color } }");
    expect(result.items.map((item) => [item.sourceId, item.labels])).toEqual([
      [
        "https://github.com/acme/api/issues/1",
        [{ name: "ready-for-agent", color: "0e8a16" }, { name: "needs-triage" }],
      ],
      ["https://github.com/acme/api/issues/3", [{ name: "bug", color: "d73a4a" }]],
    ]);
  });

  it("posts each query to the graphql host as JSON, with the headers the manifest lists and no credential", async () => {
    const { requests } = stubGraphQL(() => searchResult([issue(1)]));

    await syncIssues(config, connection, []);

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      host: "graphql",
      method: "POST",
      path: "/graphql",
      contentType: "application/json",
      headers: { accept: "application/vnd.github+json", "user-agent": "ajour-github-plugin" },
      body: { variables: { q: "is:issue is:open assignee:@me archived:false" } },
    });
    expect(requests[0]!.query).toBeUndefined();
    expect(Object.keys(requests[0]!.headers).sort()).toEqual(["accept", "content-type", "user-agent"]);
  });

  it("types each issue with its issue type, or Issue when the repository has none", async () => {
    const calls = stubGitHub(() =>
      searchResult([issue(1, { issueType: { name: "Bug" } }), issue(2, { issueType: null })]),
    );

    const result = await syncIssues(config, connection, []);

    expect(calls[0]?.query).toContain("issueType { name }");
    expect(result.items.map((item) => [item.externalId, item.workItemType])).toEqual([
      ["acme/api#1", "Bug"],
      ["acme/api#2", "Issue"],
    ]);
  });

  it("names the first assignee as the owner, by display name or else login", async () => {
    stubGitHub(() =>
      searchResult([
        issue(1, { assignees: { nodes: [{ login: "mona", name: "Mona Lisa" }, { login: "hubot", name: "Hubot" }] } }),
        issue(2, { assignees: { nodes: [{ login: "hubot", name: " " }] } }),
        issue(3, { assignees: { nodes: [] } }),
      ]),
    );

    const result = await syncIssues(config, connection, []);

    expect(result.items.map((item) => [item.externalId, item.assignedTo])).toEqual([
      ["acme/api#1", "Mona Lisa"],
      ["acme/api#2", "hubot"],
      ["acme/api#3", undefined],
    ]);
  });

  it("links each issue to its parent, which comes as a context item unless it is a candidate", async () => {
    stubGitHub(() =>
      searchResult([
        issue(5, { parent: related(4, { parent: { url: "https://github.com/acme/api/issues/2" } }) }),
        issue(6, { parent: related(4, { parent: { url: "https://github.com/acme/api/issues/2" } }) }),
        issue(7, { parent: related(5) }),
        issue(8, { parent: null }),
      ]),
    );

    const result = await syncIssues(config, connection, []);

    expect(result.items.map((item) => [item.externalId, item.parentSourceId, item.depth])).toEqual([
      ["acme/api#5", "https://github.com/acme/api/issues/4", 0],
      ["acme/api#6", "https://github.com/acme/api/issues/4", 0],
      ["acme/api#7", "https://github.com/acme/api/issues/5", 0],
      ["acme/api#8", undefined, 0],
    ]);
    expect(result.contextItems).toEqual([
      {
        sourceId: "https://github.com/acme/api/issues/4",
        externalId: "acme/api#4",
        sourceUrl: "https://github.com/acme/api/issues/4",
        title: "Issue 4",
        workItemType: "Feature",
        state: "Open",
        stateDone: false,
        assignedTo: "Maya Chen",
        parentSourceId: "https://github.com/acme/api/issues/2",
      },
    ]);
  });

  it("sends every sub-issue of an issue, closed ones included, that is not a candidate itself", async () => {
    const calls = stubGitHub((call) => {
      if (call.query.includes("search(")) {
        return searchResult([
          issue(10, { subIssuesSummary: { total: 3 } }),
          issue(13, { parent: related(10), subIssuesSummary: { total: 0 } }),
        ]);
      }
      return {
        nodes: [
          {
            id: "I_10",
            subIssues: {
              nodes: [
                related(11, { issueType: null, assignees: { nodes: [] } }),
                related(12, { state: "CLOSED", stateReason: "COMPLETED" }),
                related(13),
              ],
            },
          },
        ],
      };
    });

    const result = await syncIssues(config, connection, []);

    expect(calls).toHaveLength(2);
    expect(calls[1]?.variables).toEqual({ ids: ["I_10"] });
    expect(calls[1]?.query).toContain("subIssues(first: 100)");
    expect(result.contextItems).toEqual([
      {
        sourceId: "https://github.com/acme/api/issues/11",
        externalId: "acme/api#11",
        sourceUrl: "https://github.com/acme/api/issues/11",
        title: "Issue 11",
        workItemType: "Issue",
        state: "Open",
        stateDone: false,
        parentSourceId: "https://github.com/acme/api/issues/10",
      },
      expect.objectContaining({
        sourceId: "https://github.com/acme/api/issues/12",
        state: "Closed",
        stateDone: true,
        assignedTo: "Maya Chen",
        parentSourceId: "https://github.com/acme/api/issues/10",
      }),
    ]);
  });

  it("trims context to a budget so a sync with many sub-issues stays under Ajour's result limit", async () => {
    // Ajour's host measures a result with v8's serializer and refuses one
    // over 8 MiB (MAX_PLUGIN_RESULT_BYTES).
    const resultLimit = 8 * 1024 * 1024;
    const repository = "acme-corporation-platform/payments-reconciliation-service";
    const url = (number: number) => `https://github.com/${repository}/issues/${number}`;
    const longTitle = (number: number) =>
      number % 2
        ? `Reconcile the ledger entries that the nightly settlement job leaves unmatched ${number}`.padEnd(120, ".")
        : `夜間の決済ジョブが照合できなかった元帳の項目を調整する ${number}`.padEnd(120, "。");
    const subIssueOf = (parent: number, index: number) => {
      const number = 100_000 + parent * 100 + index;
      return related(number, {
        url: url(number),
        title: longTitle(number),
        repository: { nameWithOwner: repository },
        assignees: { nodes: [{ login: "someone-else", name: "Someone Else From Another Team" }] },
        issueType: { name: "Engineering Task" },
      });
    };
    const assigned = Array.from({ length: 300 }, (_, index) =>
      issue(index + 1, {
        url: url(index + 1),
        repository: { nameWithOwner: repository },
        parent: related(50_000 + index, {
          url: url(50_000 + index),
          title: longTitle(50_000 + index),
          repository: { nameWithOwner: repository },
        }),
        subIssuesSummary: { total: 100 },
      }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    stubGitHub((call) => {
      if (call.query.includes("search(")) {
        const start = Number(call.variables.after ?? 0);
        const nodes = assigned.slice(start, start + 50);
        const end = start + nodes.length;
        return {
          search: {
            issueCount: assigned.length,
            pageInfo: { hasNextPage: end < assigned.length, endCursor: String(end) },
            nodes,
          },
        };
      }
      return {
        nodes: (call.variables.ids as string[]).map((id) => {
          const parent = Number(id.slice(2));
          return { id, subIssues: { nodes: Array.from({ length: 100 }, (_, index) => subIssueOf(parent, index)) } };
        }),
      };
    });

    const result = await syncIssues(buildGitHubConfig(pluginConnection()), connection, []);

    expect(result.items).toHaveLength(300);
    expect(serialize(result).byteLength).toBeLessThan(resultLimit);
    const contextBytes = serialize(result.contextItems).byteLength;
    expect(contextBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
    // The budget is filled, not left mostly empty.
    expect(contextBytes).toBeGreaterThan(1.5 * 1024 * 1024);
    const contextIds = (result.contextItems ?? []).map((item) => item.sourceId);
    for (const candidate of assigned) expect(contextIds).toContain(candidate.parent.url);
    // Parents come first, then as many sub-issues as fit.
    expect(contextIds.slice(0, 300)).toEqual(assigned.map((candidate) => candidate.parent.url));
    expect(contextIds.length).toBeGreaterThan(300);
    expect(contextIds.length).toBeLessThan(300 + 30_000);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/left out \d+ sub-issues/));
  });

  it("leaves context out when the candidates alone fill three quarters of the result limit", async () => {
    const body = "Steps to reproduce. ".repeat(3_400);
    const assigned = Array.from({ length: 50 }, (_, index) =>
      issue(index + 1, { body, parent: related(1_000 + index), subIssuesSummary: { total: 0 } }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    stubGitHub(() => searchResult(assigned));
    const few = await syncIssues(config, connection, []);
    expect(few.contextItems).toHaveLength(50);
    expect(warn).not.toHaveBeenCalled();

    const more = Array.from({ length: 50 }, (_, index) =>
      issue(index + 51, { body, parent: related(1_050 + index), subIssuesSummary: { total: 0 } }),
    );
    stubGitHub(() => searchResult([...assigned, ...more]));
    const full = await syncIssues(config, connection, []);

    expect(serialize(full.items).byteLength).toBeGreaterThan(6 * 1024 * 1024);
    expect(serialize(full).byteLength).toBeLessThan(8 * 1024 * 1024);
    expect(full.items).toHaveLength(100);
    expect(full.contextItems).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/left out 100 parent issues to stay/));
  });

  it("syncs flat on a server without issue types or sub-issues, and finds out once per connection", async () => {
    const enterprise = buildGitHubConfig(pluginConnection({}, { id: "enterprise-3-14" }));
    const calls = stubGitHub((call) => {
      const missing = ["issueType", "parent", "subIssuesSummary"].filter((field) => call.query.includes(`${field} {`));
      if (missing.length) {
        return new PartialAnswer(
          null,
          missing.map((field) => ({ message: `Field '${field}' doesn't exist on type 'Issue'` })),
        );
      }
      if (call.query.includes("search(")) return searchResult([issue(1)]);
      return { i0: { issue: issue(3, { state: "CLOSED", stateReason: "COMPLETED" }) } };
    });
    const tracked = [{ localWorkItemId: "w3", sourceId: "https://github.com/acme/api/issues/3" }];

    const first = await syncIssues(enterprise, connection, tracked);
    const second = await syncIssues(enterprise, connection, tracked);

    for (const result of [first, second]) {
      expect(result.items.map((item) => [item.externalId, item.workItemType, item.parentSourceId])).toEqual([
        ["acme/api#1", "Issue", undefined],
        ["acme/api#3", "Issue", undefined],
      ]);
      expect(result.contextItems).toEqual([]);
    }
    expect(calls).toHaveLength(5);
    expect(calls.slice(3).every((call) => !call.query.includes("issueType"))).toBe(true);
  });

  it("keeps issue types on a server that has them without sub-issues", async () => {
    const enterprise = buildGitHubConfig(pluginConnection({}, { id: "enterprise-3-16" }));
    const calls = stubGitHub((call) => {
      const missing = ["parent", "subIssuesSummary"].filter((field) => call.query.includes(`${field} {`));
      if (missing.length) {
        return new PartialAnswer(
          null,
          missing.map((field) => ({ message: `Field '${field}' doesn't exist on type 'Issue'` })),
        );
      }
      return searchResult([issue(1, { issueType: { name: "Task" } })]);
    });

    const result = await syncIssues(enterprise, connection, []);

    expect(result.items.map((item) => item.workItemType)).toEqual(["Task"]);
    expect(calls.at(-1)?.query).toContain("issueType { name }");
  });

  it("still fails the sync on any other GraphQL error", async () => {
    stubGitHub(() => new Error("Something went wrong while executing your query."));

    await expect(syncIssues(config, connection, [])).rejects.toThrow(/Something went wrong/);
  });

  it("refuses a search over GitHub's result limit", async () => {
    stubGitHub(() => ({ search: { ...searchResult([]).search, issueCount: 1001 } }));

    await expect(syncIssues(config, connection, [])).rejects.toThrow(/1,000/);
  });
});

describe("writeIssueSettle", () => {
  it("closes an open issue as not planned", async () => {
    const calls = stubGitHub((call) => {
      if (call.query.includes("closeIssue")) {
        return { closeIssue: { issue: issue(7, { state: "CLOSED", stateReason: "NOT_PLANNED" }) } };
      }
      return { repository: { issue: issue(7) } };
    });

    await expect(
      writeIssueSettle(config, { sourceId: "https://github.com/acme/api/issues/7", state: "Closed as not planned" }),
    ).resolves.toEqual({ state: "Closed as not planned", stateCategory: "Closed", stateDone: true });
    expect(calls[1]?.variables).toEqual({ id: "I_7", reason: "NOT_PLANNED" });
  });

  it("reopens a closed issue", async () => {
    const calls = stubGitHub((call) =>
      call.query.includes("reopenIssue")
        ? { reopenIssue: { issue: issue(7) } }
        : { repository: { issue: issue(7, { state: "CLOSED", stateReason: "COMPLETED" }) } },
    );

    await expect(
      writeIssueSettle(config, { sourceId: "https://github.com/acme/api/issues/7", state: "Open" }),
    ).resolves.toEqual({ state: "Open", stateCategory: "Open", stateDone: false });
    expect(calls).toHaveLength(2);
  });

  it("renames an issue with updateIssue, a GraphQL mutation (ajour#1094)", async () => {
    const calls = stubGitHub((call) =>
      call.query.includes("updateIssue")
        ? { updateIssue: { issue: issue(7, { title: "New title" }) } }
        : { repository: { issue: issue(7) } },
    );

    await expect(
      writeIssueSettle(config, { sourceId: "https://github.com/acme/api/issues/7", title: "New title" }),
    ).resolves.toEqual({ state: "Open", stateCategory: "Open", stateDone: false });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.query).toContain("updateIssue(input: { id: $id, title: $title })");
    expect(calls[1]?.variables).toEqual({ id: "I_7", title: "New title" });
  });

  it("renames and closes an issue in one write, and leaves a title it already has", async () => {
    const calls = stubGitHub((call) => {
      if (call.query.includes("updateIssue")) return { updateIssue: { issue: issue(7, { title: "New title" }) } };
      if (call.query.includes("closeIssue")) {
        return { closeIssue: { issue: issue(7, { title: "New title", state: "CLOSED", stateReason: "COMPLETED" }) } };
      }
      return { repository: { issue: issue(7) } };
    });

    await writeIssueSettle(config, {
      sourceId: "https://github.com/acme/api/issues/7",
      state: "Closed",
      title: "New title",
    });
    expect(calls.map((call) => /updateIssue|closeIssue/.exec(call.query)?.[0] ?? "read")).toEqual([
      "read",
      "updateIssue",
      "closeIssue",
    ]);

    const unchanged = stubGitHub(() => ({ repository: { issue: issue(7) } }));
    await writeIssueSettle(config, { sourceId: "https://github.com/acme/api/issues/7", title: "Issue 7" });
    expect(unchanged.every((call) => !call.query.includes("mutation"))).toBe(true);
  });

  it("writes nothing for a priority alone, or a state the issue already has", async () => {
    const calls = stubGitHub(() => ({ repository: { issue: issue(7) } }));

    await writeIssueSettle(config, { sourceId: "https://github.com/acme/api/issues/7", priority: "high" });
    await writeIssueSettle(config, { sourceId: "https://github.com/acme/api/issues/7", state: "Open" });

    expect(calls.every((call) => !call.query.includes("mutation"))).toBe(true);
  });

  it("rejects unknown states and foreign items", async () => {
    await expect(
      writeIssueSettle(config, { sourceId: "https://github.com/acme/api/issues/7", state: "Done" }),
    ).rejects.toThrow(/not a GitHub issue state/);
    await expect(
      writeIssueSettle(config, { sourceId: "https://github.acme.com/acme/api/issues/7", state: "Open" }),
    ).rejects.toThrow(/not an issue/);
  });

  it("offers open and both closed states", () => {
    expect(ISSUE_SETTLE_STATES.map((state) => [state.name, state.done])).toEqual([
      ["Open", false],
      ["Closed", true],
      ["Closed as not planned", true],
    ]);
  });
});

describe("the outcome of each settle write (ajour#1093)", () => {
  const sourceId = "https://github.com/acme/api/issues/7";
  const label = (id: string, name: string) => ({ id, name, color: "0e8a16" });
  /** Each settle write, the request that sends it alone, and the words its error starts with. */
  const writes: [string, string, Record<string, unknown>, string, string][] = [
    ["rename", "updateIssue", { title: "New title" }, "GitHub could not rename the issue", "GitHub may have renamed the issue"],
    [
      "assignee",
      "AssigneesFromAssignable",
      { assignee: null },
      "GitHub could not assign the issue",
      "GitHub may have changed the issue's assignees",
    ],
    [
      "labels",
      "LabelsFromLabelable",
      { removeLabels: ["needs-info"] },
      "GitHub could not change the issue's labels",
      "GitHub may have changed the issue's labels",
    ],
    ["state", "closeIssue", { state: "Closed" }, "GitHub could not update the issue", "GitHub may have changed the issue's state"],
  ];
  const stubFailing = (mutation: string, answer: () => unknown) =>
    stubGitHub((call) =>
      call.query.includes(mutation)
        ? answer()
        : {
            viewer: { login: "octocat" },
            repository: {
              issue: issue(7, {
                assignees: { nodes: [{ id: "U_octocat", login: "octocat" }] },
                labels: { nodes: [label("LA_info", "needs-info")] },
              }),
            },
          },
    );

  it.each(writes)(
    "says GitHub may have made the %s write after an answer that confirms nothing",
    async (_, mutation, request, _refused, unconfirmed) => {
      for (const answer of [
        () => new StatusAnswer(502),
        () => new HttpAnswer({ status: 401, body: "" }),
        () => new HttpAnswer({ status: 307, headers: { location: "https://api.github.com/graphql" }, body: "" }),
        () => new PartialAnswer(null, []),
      ]) {
        stubFailing(mutation, answer);

        const failure = await writeIssueSettle(config, { sourceId, ...request }).catch((error: unknown) => error);

        expect((failure as Error).message.startsWith(`${unconfirmed}. `)).toBe(true);
        expect(failure).toHaveProperty("mayHaveStarted", true);
      }
    },
  );

  it.each(writes)("keeps the token hint when GitHub refuses the %s write itself", async (_, mutation, request, refused) => {
    stubFailing(mutation, () => new Error("Resource not accessible by personal access token"));

    const failure = await writeIssueSettle(config, { sourceId, ...request }).catch((error: unknown) => error);

    expect((failure as Error).message).toBe(
      `${refused}. The token needs write access to issues. GitHub: Resource not accessible by personal access token`,
    );
    expect(failure).not.toHaveProperty("mayHaveStarted");
  });

  it("asks the broker not to follow a redirect on each write, and only there", async () => {
    const calls = stubGitHub((call) => {
      if (call.query.includes("updateIssue")) return { updateIssue: { issue: issue(7, { title: "New title" }) } };
      if (call.query.includes("closeIssue")) {
        return { closeIssue: { issue: issue(7, { title: "New title", state: "CLOSED", stateReason: "COMPLETED" }) } };
      }
      return { repository: { issue: issue(7) } };
    });
    const http = vi.spyOn(ajour, "http");

    await writeIssueSettle(config, { sourceId, title: "New title", state: "Closed" });

    expect(calls.map((call) => (call.query.trimStart().startsWith("mutation") ? "mutation" : "query"))).toEqual([
      "query",
      "mutation",
      "mutation",
    ]);
    expect(http.mock.calls.map(([request]) => ("redirect" in request ? request.redirect : "follow"))).toEqual([
      "follow",
      "manual",
      "manual",
    ]);
  });

  it("says GitHub may have renamed the issue when its answer doesn't name the issue", async () => {
    stubFailing("updateIssue", () => ({ updateIssue: null }));

    const failure = await writeIssueSettle(config, { sourceId, title: "New title" }).catch((error: unknown) => error);

    expect((failure as Error).message).toBe(
      "GitHub may have renamed the issue. GitHub's answer doesn't name the issue.",
    );
    expect(failure).toHaveProperty("mayHaveStarted", true);
  });
});

describe("label and assignee writes (ajour#1082)", () => {
  const sourceId = "https://github.com/acme/api/issues/7";
  const label = (id: string, name: string) => ({ id, name, color: "0e8a16" });
  const person = (id: string, login: string) => ({ id, login, name: null });
  const what = (call: { query: string }) =>
    /addAssigneesToAssignable|removeAssigneesFromAssignable|addLabelsToLabelable|removeLabelsFromLabelable|label\(name:|user\(login:|updateIssue/
      .exec(call.query)?.[0] ?? "read";

  it("looks up only the labels to add, then adds and removes them in one mutation", async () => {
    const calls = stubGitHub((call) => {
      if (call.query.includes("mutation")) {
        return { add: { clientMutationId: null }, remove: { clientMutationId: null } };
      }
      if (call.query.includes("label(name:")) return { repository: { l0: label("LA_agent", "ready-for-agent") } };
      return { repository: { issue: issue(7, { labels: { nodes: [label("LA_human", "ready-for-human")] } }) } };
    });

    await expect(
      writeIssueSettle(config, { sourceId, addLabels: ["ready-for-agent"], removeLabels: ["ready-for-human"] }),
    ).resolves.toEqual({ state: "Open", stateCategory: "Open", stateDone: false });
    expect(calls.map(what)).toEqual(["read", "label(name:", "addLabelsToLabelable"]);
    expect(calls[1]?.variables).toEqual({ owner: "acme", name: "api", l0: "ready-for-agent" });
    expect(calls[2]?.query).toContain("add: addLabelsToLabelable(input: { labelableId: $id, labelIds: $add })");
    expect(calls[2]?.query).toContain("remove: removeLabelsFromLabelable(input: { labelableId: $id, labelIds: $remove })");
    expect(calls[2]?.variables).toEqual({ id: "I_7", add: ["LA_agent"], remove: ["LA_human"] });
  });

  it("sends nothing past the read when the issue's labels are already right", async () => {
    const calls = stubGitHub(() => ({
      repository: { issue: issue(7, { labels: { nodes: [label("LA_agent", "Ready-for-agent")] } }) },
    }));
    await writeIssueSettle(config, { sourceId, addLabels: ["ready-for-agent"], removeLabels: ["ready-for-human"] });
    expect(calls.map(what)).toEqual(["read"]);
  });

  it("removes a label without looking it up, and refuses to add one the repository doesn't have", async () => {
    const calls = stubGitHub((call) => {
      if (call.query.includes("mutation")) return { remove: { clientMutationId: null } };
      if (call.query.includes("label(name:")) return { repository: { l0: null } };
      return { repository: { issue: issue(7, { labels: { nodes: [label("LA_info", "needs-info")] } }) } };
    });
    await writeIssueSettle(config, { sourceId, removeLabels: ["needs-info"] });
    expect(calls.map(what)).toEqual(["read", "removeLabelsFromLabelable"]);
    expect(calls[1]?.query).not.toContain("addLabelsToLabelable");
    expect(calls[1]?.variables).toEqual({ id: "I_7", remove: ["LA_info"] });

    await expect(writeIssueSettle(config, { sourceId, addLabels: ["ready-for-agent"] })).rejects.toThrow(
      'acme/api has no label "ready-for-agent". Create it in GitHub, or turn off Hand back to the agent.',
    );
  });

  it("writes nothing, not the title, the assignee or the state, when a label to add is missing", async () => {
    const calls = stubGitHub((call) => {
      if (call.query.includes("label(name:")) return { repository: { l0: null } };
      if (call.query.includes("user(login:")) return { user: { id: "U_bot" } };
      return { repository: { issue: issue(7) } };
    });
    await expect(
      writeIssueSettle(config, {
        sourceId,
        title: "New title",
        assignee: "build-bot",
        addLabels: ["ready-for-agent"],
        state: "Closed",
      }),
    ).rejects.toThrow('acme/api has no label "ready-for-agent".');
    expect(calls.filter((call) => call.query.includes("mutation"))).toEqual([]);
  });

  it("replaces only the assignee Ajour shows, the user when they are one, and keeps the others", async () => {
    const calls = stubGitHub((call) => {
      if (call.query.includes("mutation")) {
        return { remove: { clientMutationId: null }, add: { clientMutationId: null } };
      }
      if (call.query.includes("user(login:")) return { user: { id: "U_bot" } };
      return {
        viewer: { login: "alex" },
        repository: { issue: issue(7, { assignees: { nodes: [person("U_bob", "bob"), person("U_alex", "alex")] } }) },
      };
    });

    await writeIssueSettle(config, { sourceId, assignee: "build-bot" });
    expect(calls[0]?.query).toContain("viewer { login }");
    expect(calls.map(what)).toEqual(["read", "user(login:", "removeAssigneesFromAssignable"]);
    expect(calls[1]?.variables).toEqual({ login: "build-bot" });
    expect(calls[2]?.query).toContain(
      "remove: removeAssigneesFromAssignable(input: { assignableId: $id, assigneeIds: $remove })",
    );
    expect(calls[2]?.query).toContain("add: addAssigneesToAssignable(input: { assignableId: $id, assigneeIds: $add })");
    expect(calls[2]?.variables).toEqual({ id: "I_7", remove: ["U_alex"], add: ["U_bot"] });
    expect(calls.some((call) => call.query.includes("updateIssue"))).toBe(false);

    // Unassigned: the user goes, Bob stays.
    calls.length = 0;
    await writeIssueSettle(config, { sourceId, assignee: null });
    expect(calls.map(what)).toEqual(["read", "removeAssigneesFromAssignable"]);
    expect(calls[1]?.query).not.toContain("addAssigneesToAssignable");
    expect(calls[1]?.variables).toEqual({ id: "I_7", remove: ["U_alex"] });
  });

  it("replaces the first assignee when the user isn't one, and only removes it when the new one is already assigned", async () => {
    const calls = stubGitHub((call) => {
      if (call.query.includes("mutation")) return { remove: { clientMutationId: null } };
      return {
        viewer: { login: "alex" },
        repository: {
          issue: issue(7, { assignees: { nodes: [person("U_bob", "bob"), person("U_bot", "build-bot")] } }),
        },
      };
    });
    await writeIssueSettle(config, { sourceId, assignee: "build-bot" });
    expect(calls.map(what)).toEqual(["read", "removeAssigneesFromAssignable"]);
    expect(calls[1]?.variables).toEqual({ id: "I_7", remove: ["U_bob"] });
  });

  it("writes no assignee the issue already shows, and refuses a login GitHub doesn't know", async () => {
    const calls = stubGitHub((call) =>
      call.query.includes("user(login:") ? { user: null } : { repository: { issue: issue(7) } },
    );
    await writeIssueSettle(config, { sourceId, assignee: "octocat" });
    expect(calls).toHaveLength(1);

    await expect(writeIssueSettle(config, { sourceId, assignee: "nobody-here" })).rejects.toThrow(
      'GitHub has no user "nobody-here".',
    );
  });

  it("sends every assignee, the user first when they are one of them, and null when no one has the issue", async () => {
    const calls = stubGitHub(() => ({
      ...searchResult([
        issue(1, { assignees: { nodes: [{ login: "octocat", name: "Mona" }] } }),
        issue(2, { assignees: { nodes: [] } }),
        issue(3, {
          assignees: { nodes: [{ login: "bob", name: "Bob" }, { login: "alex", name: "Alex" }, { login: "carol" }] },
        }),
      ]),
      viewer: { login: "alex", name: "Alex" },
    }));
    const result = await syncIssues(config, connection, []);
    expect(calls[0]?.query).toContain("assignees(first: 10)");
    expect(result.items.map((item) => [item.assignee, item.otherAssignees, item.assignedTo])).toEqual([
      [{ id: "octocat", displayName: "Mona" }, [], "Mona"],
      [null, [], undefined],
      [
        { id: "alex", displayName: "Alex" },
        [
          { id: "bob", displayName: "Bob" },
          { id: "carol", displayName: "carol" },
        ],
        "Alex",
      ],
    ]);
  });

  it("puts the user first on a sync of named issues too, from the read's viewer", async () => {
    stubGitHub(() => ({
      viewer: { login: "alex" },
      i0: { issue: issue(3, { assignees: { nodes: [{ login: "bob" }, { login: "alex" }] } }) },
    }));
    const result = await syncIssues(config, connection, [], { sourceIds: ["https://github.com/acme/api/issues/3"] });
    expect(result.items.map((item) => [item.assignee?.id, item.otherAssignees?.map((other) => other.id)])).toEqual([
      ["alex", ["bob"]],
    ]);
  });

  it("names the user as an assignee on a full sync, from the search", async () => {
    stubGitHub(() => ({ ...searchResult([issue(1)]), viewer: { login: "octocat", name: null } }));
    await expect(syncIssues(config, connection, [])).resolves.toMatchObject({
      viewerAssignee: { id: "octocat", displayName: "octocat" },
    });
  });
});
