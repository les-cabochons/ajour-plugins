import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGitHubConfig } from "../src/config.ts";
import { PartialAnswer, pluginConnection, stubGitHub as stubGraphQL } from "./support/github-ajour.ts";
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

    expect(calls[0]?.query).toContain("labels(first: 100) { nodes { name color } }");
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
