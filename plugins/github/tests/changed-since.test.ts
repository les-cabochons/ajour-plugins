import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGitHubConfig } from "../src/config.ts";
import { forgetChangedIssues, syncIssues } from "../src/issues.ts";
import {
  json,
  pluginConnection,
  stubGitHub,
  type SeenRequest,
} from "./support/github-ajour.ts";

/*
 * Changed since (les-cabochons/ajour#1073): the issues assigned to the viewer
 * that changed after a time, from REST `GET /issues?since=`, with the first
 * page's ETag so an unchanged answer is a 304 that costs no rate limit.
 */

const config = buildGitHubConfig(pluginConnection({ exclude: "acme/legacy" }));
const connection = { id: "connection-1", label: "Work", tenantLabel: "Acme" };
const SINCE = "2026-12-12T09:55:00.000Z";

/** An issue as GitHub's REST API answers it, trimmed to what the plugin reads. */
function restIssue(number: number, overrides: Record<string, unknown> = {}) {
  return {
    node_id: `I_${number}`,
    number,
    html_url: `https://github.com/acme/api/issues/${number}`,
    title: `Issue ${number}`,
    body: "Steps",
    state: "open",
    state_reason: null,
    repository: { full_name: "acme/api" },
    assignees: [{ login: "octocat" }],
    labels: [{ name: "ready-for-agent", color: "0E8A16" }],
    updated_at: "2026-12-12T10:01:00Z",
    ...overrides,
  };
}

afterEach(() => {
  forgetChangedIssues();
  vi.unstubAllGlobals();
});

describe("a changed-since sync", () => {
  it("lists the viewer's issues changed since the time, closed ones included, and nothing else", async () => {
    const rest: SeenRequest[] = [];
    const { calls } = stubGitHub(
      () => {
        throw new Error("A check runs no GraphQL query.");
      },
      (request) => {
        rest.push(request);
        return {
          ...json([
            restIssue(1),
            restIssue(2, { state: "closed", state_reason: "not_planned" }),
            // A pull request the same list returns.
            restIssue(3, {
              pull_request: {
                url: "https://api.github.com/repos/acme/api/pulls/3",
              },
            }),
            restIssue(4, {
              repository: { full_name: "acme/legacy" },
              html_url: "https://github.com/acme/legacy/issues/4",
            }),
            // An archived repository, which the full sync's search leaves out.
            restIssue(5, {
              repository: { full_name: "acme/old", archived: true },
              html_url: "https://github.com/acme/old/issues/5",
            }),
          ]),
          headers: { etag: 'W/"first"' },
        };
      },
    );

    const result = await syncIssues(
      config,
      connection,
      [
        {
          localWorkItemId: "w9",
          sourceId: "https://github.com/acme/api/issues/9",
        },
      ],
      { changedSince: SINCE },
    );

    expect(calls).toEqual([]);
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
    expect(result.workItemUpdates).toEqual([]);
    expect(result.items).toEqual([
      expect.objectContaining({
        sourceId: "https://github.com/acme/api/issues/1",
        externalId: "acme/api#1",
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

  it("asks again with the ETag, and answers the same items when GitHub says nothing changed", async () => {
    const rest: SeenRequest[] = [];
    stubGitHub(
      () => ({}),
      (request) => {
        rest.push(request);
        return request.headers["if-none-match"] === 'W/"first"'
          ? { status: 304 }
          : { ...json([restIssue(1)]), headers: { etag: 'W/"first"' } };
      },
    );

    const first = await syncIssues(config, connection, [], {
      changedSince: SINCE,
    });
    const second = await syncIssues(config, connection, [], {
      changedSince: SINCE,
    });

    expect(rest.map((request) => request.headers["if-none-match"])).toEqual([
      undefined,
      'W/"first"',
    ]);
    expect(second.items).toEqual(first.items);
    expect(second.items.map((item) => item.sourceId)).toEqual([
      "https://github.com/acme/api/issues/1",
    ]);
  });

  it("sends no ETag for another time, as after a new full sync", async () => {
    const rest: SeenRequest[] = [];
    stubGitHub(
      () => ({}),
      (request) => {
        rest.push(request);
        return { ...json([]), headers: { etag: 'W/"first"' } };
      },
    );

    await syncIssues(config, connection, [], { changedSince: SINCE });
    await syncIssues(config, connection, [], {
      changedSince: "2026-12-12T10:10:00.000Z",
    });

    expect(rest.map((request) => request.headers["if-none-match"])).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("reads every page while a page is full", async () => {
    const pages: number[] = [];
    stubGitHub(
      () => ({}),
      (request) => {
        const page = Number(request.query?.page);
        pages.push(page);
        return json(
          page === 1
            ? Array.from({ length: 100 }, (_, index) => restIssue(index + 1))
            : [restIssue(101)],
        );
      },
    );

    const result = await syncIssues(config, connection, [], {
      changedSince: SINCE,
    });

    expect(pages).toEqual([1, 2]);
    expect(result.items).toHaveLength(101);
  });

  it("fails with GitHub's status when it refuses the list", async () => {
    stubGitHub(
      () => ({}),
      () => json({ message: "API rate limit exceeded" }, 403),
    );

    await expect(
      syncIssues(config, connection, [], { changedSince: SINCE }),
    ).rejects.toThrow("GitHub request failed (403): API rate limit exceeded.");
  });
});
