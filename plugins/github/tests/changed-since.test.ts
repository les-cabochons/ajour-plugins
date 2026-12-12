import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGitHubConfig } from "../src/config.ts";
import { forgetChangedIssues, syncIssues } from "../src/issues.ts";
import {
  json,
  PartialAnswer,
  pluginConnection,
  StatusAnswer,
  stubGitHub,
  type GraphQLCall,
  type SeenRequest,
} from "./support/github-ajour.ts";

/*
 * Changed since (les-cabochons/ajour#1073): REST `GET /issues?since=` lists
 * the issues assigned to the viewer that changed after a time, with the first
 * page's ETag so an unchanged answer is a 304 that costs no rate limit. The
 * changed issues are then read with the full sync's fields, parents and types
 * included.
 */

const config = buildGitHubConfig(pluginConnection({ exclude: "acme/legacy" }));
const connection = { id: "connection-1", label: "Work", tenantLabel: "Acme" };
const SINCE = "2026-12-12T09:55:00.000Z";

/** An issue as GitHub's REST list answers it, trimmed to what a check reads. */
function restIssue(number: number, overrides: Record<string, unknown> = {}) {
  return {
    number,
    html_url: `https://github.com/acme/api/issues/${number}`,
    repository: { full_name: "acme/api", archived: false },
    updated_at: "2026-12-12T10:01:00Z",
    ...overrides,
  };
}

/** An issue as the GraphQL sync fields read it. */
function issue(number: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `I_${number}`,
    number,
    url: `https://github.com/acme/api/issues/${number}`,
    title: `Issue ${number}`,
    body: "Steps",
    state: "OPEN",
    stateReason: null,
    repository: { nameWithOwner: "acme/api" },
    assignees: { nodes: [{ login: "octocat" }] },
    labels: { nodes: [{ name: "ready-for-agent", color: "0E8A16" }] },
    issueType: null,
    parent: null,
    subIssuesSummary: { total: 0 },
    ...overrides,
  };
}

/** Answers the batched issue reads from `issues` by number, and sub-issue reads with none. */
function graphqlIssues(issues: Record<number, unknown>) {
  return (call: GraphQLCall) => {
    if (call.query.includes("subIssues(first")) return { nodes: [] };
    return Object.fromEntries(
      Object.entries(call.variables)
        .filter(([key]) => key.startsWith("n"))
        .map(([key, number]) => [`i${key.slice(1)}`, { issue: issues[number as number] ?? null }]),
    );
  };
}

/** The issue numbers each batched read asked for. */
const numbersRead = (calls: GraphQLCall[]) =>
  calls
    .filter((call) => call.query.includes("issue(number:"))
    .map((call) =>
      Object.entries(call.variables)
        .filter(([key]) => key.startsWith("n"))
        .map(([, number]) => number),
    );

afterEach(() => {
  forgetChangedIssues();
  vi.unstubAllGlobals();
});

describe("a changed-since sync", () => {
  it("reads the viewer's issues changed since the time with the full sync's fields, closed ones included, and nothing else", async () => {
    const rest: SeenRequest[] = [];
    const { calls } = stubGitHub(
      graphqlIssues({
        1: issue(1, {
          issueType: { name: "Bug" },
          parent: {
            number: 7,
            url: "https://github.com/acme/api/issues/7",
            title: "Spec",
            state: "OPEN",
            stateReason: null,
            repository: { nameWithOwner: "acme/api" },
            assignees: { nodes: [] },
            parent: null,
          },
        }),
        2: issue(2, { state: "CLOSED", stateReason: "NOT_PLANNED" }),
      }),
      (request) => {
        rest.push(request);
        return {
          ...json([
            restIssue(1),
            restIssue(2),
            // A pull request the same list returns.
            restIssue(3, { pull_request: { url: "https://api.github.com/repos/acme/api/pulls/3" } }),
            // A repository the connection leaves out.
            restIssue(4, { repository: { full_name: "acme/legacy" } }),
            // An archived repository, which the full sync's search leaves out.
            restIssue(5, { repository: { full_name: "acme/old", archived: true } }),
          ]),
          headers: { etag: 'W/"first"' },
        };
      },
    );

    const result = await syncIssues(
      config,
      connection,
      [{ localWorkItemId: "w9", sourceId: "https://github.com/acme/api/issues/9" }],
      { changedSince: SINCE },
    );

    expect(rest).toEqual([
      expect.objectContaining({
        host: "rest",
        method: "GET",
        path: "/issues",
        query: {
          filter: "assigned",
          state: "all",
          since: SINCE,
          sort: "updated",
          direction: "desc",
          per_page: 100,
          page: 1,
        },
      }),
    ]);
    expect(rest[0]!.headers["if-none-match"]).toBeUndefined();
    // No search, and no read of the tracked issue that didn't change.
    expect(calls.some((call) => call.query.includes("search("))).toBe(false);
    expect(numbersRead(calls)).toEqual([[1, 2]]);
    expect(result.workItemUpdates).toEqual([]);
    expect(result.items).toEqual([
      expect.objectContaining({
        sourceId: "https://github.com/acme/api/issues/1",
        externalId: "acme/api#1",
        workItemType: "Bug",
        parentSourceId: "https://github.com/acme/api/issues/7",
        state: "Open",
        stateDone: false,
        assignedTo: "octocat",
        labels: [{ name: "ready-for-agent", color: "0e8a16" }],
        description: { text: "Steps" },
      }),
      expect.objectContaining({
        sourceId: "https://github.com/acme/api/issues/2",
        state: "Closed as not planned",
        stateDone: true,
      }),
    ]);
  });

  it("asks again with the ETag, and reads the same issues when GitHub says nothing changed", async () => {
    const rest: SeenRequest[] = [];
    const { calls } = stubGitHub(graphqlIssues({ 1: issue(1) }), (request) => {
      rest.push(request);
      return request.headers["if-none-match"] === 'W/"first"'
        ? { status: 304 }
        : { ...json([restIssue(1)]), headers: { etag: 'W/"first"' } };
    });

    const first = await syncIssues(config, connection, [], { changedSince: SINCE });
    const second = await syncIssues(config, connection, [], { changedSince: SINCE });

    expect(rest.map((request) => request.headers["if-none-match"])).toEqual([undefined, 'W/"first"']);
    expect(numbersRead(calls)).toEqual([[1], [1]]);
    expect(second.items).toEqual(first.items);
    expect(second.items.map((item) => item.sourceId)).toEqual(["https://github.com/acme/api/issues/1"]);
  });

  it("sends no ETag for another time, as after a new full sync", async () => {
    const rest: SeenRequest[] = [];
    stubGitHub(graphqlIssues({}), (request) => {
      rest.push(request);
      return { ...json([]), headers: { etag: 'W/"first"' } };
    });

    await syncIssues(config, connection, [], { changedSince: SINCE });
    await syncIssues(config, connection, [], { changedSince: "2026-12-12T10:10:00.000Z" });

    expect(rest.map((request) => request.headers["if-none-match"])).toEqual([undefined, undefined]);
  });

  it("lists every page while a page is full", async () => {
    const pages: number[] = [];
    const issues = Object.fromEntries(Array.from({ length: 101 }, (_, index) => [index + 1, issue(index + 1)]));
    const { calls } = stubGitHub(graphqlIssues(issues), (request) => {
      const page = Number(request.query?.page);
      pages.push(page);
      return json(page === 1 ? Array.from({ length: 100 }, (_, index) => restIssue(index + 1)) : [restIssue(101)]);
    });

    const result = await syncIssues(config, connection, [], { changedSince: SINCE });

    expect(pages).toEqual([1, 2]);
    expect(numbersRead(calls).flat()).toHaveLength(101);
    expect(result.items).toHaveLength(101);
  });

  it("lists to the last page, past GitHub search's 1,000 results", async () => {
    const pages: number[] = [];
    const total = 1_050;
    const issues = Object.fromEntries(Array.from({ length: total }, (_, index) => [index + 1, issue(index + 1)]));
    stubGitHub(graphqlIssues(issues), (request) => {
      const page = Number(request.query?.page);
      pages.push(page);
      const first = (page - 1) * 100 + 1;
      return json(
        Array.from({ length: Math.max(0, Math.min(100, total - first + 1)) }, (_, index) => restIssue(first + index)),
      );
    });

    const result = await syncIssues(config, connection, [], { changedSince: SINCE });

    expect(pages).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(result.items).toHaveLength(total);
  });

  it("fails rather than report part of the list when GitHub still has pages at the plugin's ceiling", async () => {
    stubGitHub(graphqlIssues({}), (request) =>
      json(Array.from({ length: 100 }, (_, index) => restIssue(Number(request.query?.page) * 100 + index))),
    );

    await expect(syncIssues(config, connection, [], { changedSince: SINCE })).rejects.toThrow(
      "Too many issues changed since the last full sync to list them all. The next full sync reads them.",
    );
  });

  it.each([
    ["GitHub is unavailable", () => new StatusAnswer(503)],
    ["GitHub refuses the token's access", () => new StatusAnswer(403)],
    ["GitHub's answer has an error", () => new Error("Something went wrong while executing your query.")],
  ])("fails when %s for the changed issues, so freshness stays", async (_case, failure) => {
    stubGitHub(
      (call) => (call.query.includes("issue(number:") ? failure() : { nodes: [] }),
      () => json([restIssue(1), restIssue(2)]),
    );

    await expect(syncIssues(config, connection, [], { changedSince: SINCE })).rejects.toThrow();
  });

  it("leaves out an issue deleted between the list and the read", async () => {
    stubGitHub(
      (call) =>
        call.query.includes("issue(number:")
          ? new PartialAnswer({ i0: { issue: issue(1) }, i1: { issue: null } }, [
              {
                type: "NOT_FOUND",
                path: ["i1", "issue"],
                message: "Could not resolve to an Issue with the number of 2.",
              },
            ])
          : { nodes: [] },
      () => json([restIssue(1), restIssue(2)]),
    );

    const result = await syncIssues(config, connection, [], { changedSince: SINCE });

    expect(result.items.map((item) => item.sourceId)).toEqual(["https://github.com/acme/api/issues/1"]);
  });

  it.each([
    [
      "the repository is gone or the token lost access to it",
      { i0: { issue: issue(1) }, i1: null },
      [{ type: "NOT_FOUND", path: ["i1"], message: "Could not resolve to a Repository with the name 'acme/api'." }],
    ],
    [
      "a field inside an issue is missing",
      { i0: { issue: issue(1) }, i1: { issue: issue(2, { parent: null }) } },
      [{ type: "NOT_FOUND", path: ["i1", "issue", "parent"], message: "Could not resolve to a node." }],
    ],
    [
      "the missing issue is not one the check asked for",
      { i0: { issue: issue(1) }, i1: { issue: issue(2) } },
      [{ type: "NOT_FOUND", path: ["i7", "issue"], message: "Could not resolve to an Issue with the number of 9." }],
    ],
    [
      "an error names no path",
      { i0: { issue: issue(1) }, i1: { issue: null } },
      [{ type: "NOT_FOUND", message: "Could not resolve to an Issue with the number of 2." }],
    ],
    [
      "an issue's error says it was found",
      { i0: { issue: issue(1) }, i1: { issue: issue(2) } },
      [{ type: "NOT_FOUND", path: ["i1", "issue"], message: "Could not resolve to an Issue with the number of 2." }],
    ],
    ["a repository answers null with no error", { i0: { issue: issue(1) }, i1: null }, []],
  ])("fails when %s, rather than leave issues out of the check", async (_case, data, errors) => {
    stubGitHub(
      (call) => (call.query.includes("issue(number:") ? new PartialAnswer(data, errors) : { nodes: [] }),
      () => json([restIssue(1), restIssue(2)]),
    );

    await expect(syncIssues(config, connection, [], { changedSince: SINCE })).rejects.toThrow();
  });

  it("fails with GitHub's status when it refuses the list", async () => {
    stubGitHub(graphqlIssues({}), () => json({ message: "API rate limit exceeded" }, 403));

    await expect(syncIssues(config, connection, [], { changedSince: SINCE })).rejects.toThrow(
      "GitHub request failed (403): API rate limit exceeded.",
    );
  });
});
