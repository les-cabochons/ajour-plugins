import { afterEach, describe, expect, it, vi } from "vitest";
import { listItemComments, postItemComment } from "../src/plugin.ts";
import { HttpAnswer, json, PartialAnswer, pluginConnection, StatusAnswer, stubGitHub } from "./support/github-ajour.ts";

/*
 * An issue's comments for Ajour's item page (Ajour's ADR 0008), from GitHub
 * GraphQL answers in the shape github.com gives, holding the fields the
 * plugin asks for.
 */

const ISSUE_URL = "https://github.com/acme/api/issues/7";

const connection = pluginConnection();

const VIEWER = { __typename: "User", login: "octocat", avatarUrl: "https://avatars.githubusercontent.com/u/583231", name: "The Octocat" };

/** A comment as GitHub's GraphQL `IssueComment` answers it. */
function issueComment(fields: Record<string, unknown>) {
  return {
    id: "IC_kwDOAbc123",
    body: "Looks good.",
    createdAt: "2026-12-01T14:03:11Z",
    lastEditedAt: null,
    author: VIEWER,
    reactionGroups: [
      { content: "THUMBS_UP", viewerHasReacted: false, reactors: { totalCount: 0 } },
      { content: "THUMBS_DOWN", viewerHasReacted: false, reactors: { totalCount: 0 } },
      { content: "LAUGH", viewerHasReacted: false, reactors: { totalCount: 0 } },
      { content: "HOORAY", viewerHasReacted: false, reactors: { totalCount: 0 } },
      { content: "CONFUSED", viewerHasReacted: false, reactors: { totalCount: 0 } },
      { content: "HEART", viewerHasReacted: false, reactors: { totalCount: 0 } },
      { content: "ROCKET", viewerHasReacted: false, reactors: { totalCount: 0 } },
      { content: "EYES", viewerHasReacted: false, reactors: { totalCount: 0 } },
    ],
    ...fields,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("listItemComments", () => {
  it("reads the newest page of the issue's comments, oldest first, with the viewer and the count", async () => {
    const { calls } = stubGitHub(() => ({
      viewer: VIEWER,
      repository: {
        issue: {
          comments: {
            totalCount: 12,
            pageInfo: { hasPreviousPage: true, startCursor: "Y3Vyc29yOnYyOpHOAAAB" },
            nodes: [
              issueComment({
                id: "IC_1",
                body: "Needs you: which limit should a free plan get?\n\n```ts\nconst limit = 100;\n```",
                createdAt: "2026-12-01T14:03:11Z",
                author: { __typename: "User", login: "hubot-dev", avatarUrl: "https://avatars.githubusercontent.com/u/1", name: null },
                reactionGroups: [
                  { content: "THUMBS_UP", viewerHasReacted: true, reactors: { totalCount: 2 } },
                  { content: "LAUGH", viewerHasReacted: false, reactors: { totalCount: 0 } },
                  { content: "EYES", viewerHasReacted: false, reactors: { totalCount: 1 } },
                ],
              }),
              issueComment({
                id: "IC_2",
                body: "100 a minute. @hubot-dev go ahead.",
                createdAt: "2026-12-02T09:00:00Z",
                lastEditedAt: "2026-12-02T09:05:42Z",
              }),
              issueComment({ id: "IC_3", body: "Done in #12.", createdAt: "2026-12-03T10:00:00Z", author: null }),
            ],
          },
        },
      },
    }));

    const result = await listItemComments(connection, { sourceId: ISSUE_URL, limit: 3 });

    expect(result).toEqual({
      viewer: { id: "octocat", displayName: "The Octocat" },
      total: 12,
      earlierCursor: "Y3Vyc29yOnYyOpHOAAAB",
      comments: [
        {
          id: "IC_1",
          author: { id: "hubot-dev", displayName: "hubot-dev" },
          body: "Needs you: which limit should a free plan get?\n\n```ts\nconst limit = 100;\n```",
          createdAt: "2026-12-01T14:03:11Z",
          reactions: [
            { reaction: "like", count: 2, viewerReacted: true },
            { reaction: "eyes", count: 1, viewerReacted: false },
          ],
        },
        {
          id: "IC_2",
          author: { id: "octocat", displayName: "The Octocat" },
          body: "100 a minute. @hubot-dev go ahead.",
          createdAt: "2026-12-02T09:00:00Z",
          updatedAt: "2026-12-02T09:05:42Z",
        },
        {
          id: "IC_3",
          // GitHub shows a deleted account as "ghost".
          author: { id: "ghost", displayName: "ghost" },
          body: "Done in #12.",
          createdAt: "2026-12-03T10:00:00Z",
        },
      ],
    });
    // The newest `limit` comments of the issue, read in one query.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.variables).toEqual({ owner: "acme", name: "api", number: 7, last: 3, before: null });
  });

  it("loads the page before a cursor, and says no earlier page is left at the first comment", async () => {
    const { calls } = stubGitHub(() => ({
      viewer: VIEWER,
      repository: {
        issue: {
          comments: {
            totalCount: 6,
            pageInfo: { hasPreviousPage: false, startCursor: "Y3Vyc29yOnYyOpHOAAAA" },
            nodes: [issueComment({ id: "IC_0", body: "First." })],
          },
        },
      },
    }));

    const result = await listItemComments(connection, { sourceId: ISSUE_URL, limit: 20, cursor: "Y3Vyc29yOnYyOpHOAAAB" });

    expect(result.comments.map((comment) => comment.id)).toEqual(["IC_0"]);
    expect(result).not.toHaveProperty("earlierCursor");
    expect(calls[0]!.variables).toMatchObject({ last: 20, before: "Y3Vyc29yOnYyOpHOAAAB" });
  });

  it("refuses an item that is not an issue of the connection's GitHub instance", async () => {
    const { calls } = stubGitHub(() => ({}));

    await expect(
      listItemComments(connection, { sourceId: "https://github.acme.com/acme/api/issues/7", limit: 5 }),
    ).rejects.toThrow("This item is not an issue of the connection's GitHub instance.");
    await expect(
      listItemComments(connection, { sourceId: "https://github.com/acme/api/pull/7", limit: 5 }),
    ).rejects.toThrow("not an issue");
    expect(calls).toEqual([]);
  });

  it.each([
    ["the issue is gone", ISSUE_URL],
    // GitHub numbers issues and pull requests together: a pull request's number is no issue.
    ["the number is a pull request's", "https://github.com/acme/api/issues/8"],
  ])("says GitHub has no such issue when %s, on a list and on a post", async (_label, sourceId) => {
    const number = sourceId.split("/").at(-1);
    stubGitHub(
      () =>
        new PartialAnswer({ viewer: VIEWER, repository: { issue: null } }, [
          {
            type: "NOT_FOUND",
            path: ["repository", "issue"],
            message: `Could not resolve to an Issue with the number of ${number}.`,
          },
        ]),
    );
    const message = `GitHub has no issue acme/api#${number}, or the token can't see it.`;

    await expect(listItemComments(connection, { sourceId, limit: 5 })).rejects.toThrow(message);
    await expect(postItemComment(connection, { sourceId, body: "Thanks." })).rejects.toThrow(message);
  });

  it("asks for no more comments in a page than the broker's answer limit can hold", async () => {
    const { calls } = stubGitHub(() => ({
      viewer: VIEWER,
      repository: { issue: { comments: { totalCount: 0, pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] } } },
    }));

    await listItemComments(connection, { sourceId: ISSUE_URL, limit: 50 });

    // 20 comments of GitHub's longest text, 65,536 characters, stay under 8 MB.
    expect(calls[0]!.variables).toMatchObject({ last: 20 });
  });

  it("asks again for fewer comments when the broker refuses an answer over its size limit, and pages on from there", async () => {
    const tooLarge = () =>
      Object.assign(new Error("The answer is larger than 8 MB."), { name: "AjourRequestError", code: "limit" });
    const { calls } = stubGitHub((call) => {
      if ((call.variables.last as number) > 5) throw tooLarge();
      return {
        viewer: VIEWER,
        repository: {
          issue: {
            comments: {
              totalCount: 40,
              pageInfo: { hasPreviousPage: true, startCursor: "Y3Vyc29yOnYyOpHOAAAF" },
              nodes: [issueComment({ id: "IC_36" }), issueComment({ id: "IC_37" })],
            },
          },
        },
      };
    });

    const result = await listItemComments(connection, { sourceId: ISSUE_URL, limit: 50 });

    expect(calls.map((call) => call.variables.last)).toEqual([20, 10, 5]);
    expect(calls.every((call) => call.variables.before === null)).toBe(true);
    // The earlier page starts where this smaller one did.
    expect(result.earlierCursor).toBe("Y3Vyc29yOnYyOpHOAAAF");
    expect(result.total).toBe(40);
    expect(result.comments.map((comment) => comment.id)).toEqual(["IC_36", "IC_37"]);
  });

  it("keeps the cursor when it asks again for fewer comments", async () => {
    const { calls } = stubGitHub((call) => {
      if ((call.variables.last as number) > 10) {
        throw Object.assign(new Error("The answer is larger than 8 MB."), { name: "AjourRequestError", code: "limit" });
      }
      return {
        viewer: VIEWER,
        repository: {
          issue: {
            comments: { totalCount: 9, pageInfo: { hasPreviousPage: false, startCursor: "c0" }, nodes: [issueComment({})] },
          },
        },
      };
    });

    await listItemComments(connection, { sourceId: ISSUE_URL, limit: 20, cursor: "Y3Vyc29yOnYyOpHOAAAB" });

    expect(calls.map((call) => [call.variables.last, call.variables.before])).toEqual([
      [20, "Y3Vyc29yOnYyOpHOAAAB"],
      [10, "Y3Vyc29yOnYyOpHOAAAB"],
    ]);
  });

  it("says one comment is too large to load when even a single one is over the limit", async () => {
    const { calls } = stubGitHub(() => {
      throw Object.assign(new Error("The answer is larger than 8 MB."), { name: "AjourRequestError", code: "limit" });
    });

    await expect(listItemComments(connection, { sourceId: ISSUE_URL, limit: 3 })).rejects.toThrow(
      "GitHub's answer is too large to read: a comment on this issue is bigger than Ajour can load.",
    );
    expect(calls.map((call) => call.variables.last)).toEqual([3, 2, 1]);
  });

  it("keeps GitHub's words for any other refusal", async () => {
    stubGitHub(() => new Error("API rate limit exceeded for user ID 1."));

    await expect(listItemComments(connection, { sourceId: ISSUE_URL, limit: 5 })).rejects.toThrow(
      "GitHub: API rate limit exceeded for user ID 1.",
    );
  });
});

describe("postItemComment", () => {
  it("posts the comment on the issue at once and returns it as GitHub stored it", async () => {
    const body = "Needs you: should a free plan get 100 requests a minute?";
    const { calls, requests } = stubGitHub((call) =>
      call.query.includes("addComment")
        ? {
            addComment: {
              commentEdge: {
                node: issueComment({ id: "IC_9", body, createdAt: "2026-12-12T08:30:00Z", reactionGroups: [] }),
              },
            },
          }
        : { repository: { issue: { id: "I_kwDOAbc7" } } },
    );

    const result = await postItemComment(connection, { sourceId: ISSUE_URL, body });

    expect(result).toEqual({
      comment: {
        id: "IC_9",
        author: { id: "octocat", displayName: "The Octocat" },
        body,
        createdAt: "2026-12-12T08:30:00Z",
      },
    });
    expect(calls.map((call) => call.variables)).toEqual([
      { owner: "acme", name: "api", number: 7 },
      { subjectId: "I_kwDOAbc7", body },
    ]);
    // Issue writes need no access choice: the connection has none turned on.
    expect(requests.map((request) => request.label)).toEqual(["POST graphql /graphql", "POST graphql /graphql"]);
  });

  it("posts the comment as written, keeping the indentation Markdown reads as a code block", async () => {
    const body = "    const limit = 100;\n    run(limit);\n\nThat is the change.\n";
    const { calls } = stubGitHub((call) =>
      call.query.includes("addComment")
        ? { addComment: { commentEdge: { node: issueComment({ id: "IC_9", body }) } } }
        : { repository: { issue: { id: "I_kwDOAbc7" } } },
    );

    await postItemComment(connection, { sourceId: ISSUE_URL, body });

    expect(calls[1]!.variables).toEqual({ subjectId: "I_kwDOAbc7", body });
  });

  it.each(["", "   ", " \n\t \n"])("refuses a blank comment (%j), and sends nothing", async (body) => {
    const { calls } = stubGitHub(() => ({}));

    await expect(postItemComment(connection, { sourceId: ISSUE_URL, body })).rejects.toThrow("A comment needs some text.");
    expect(calls).toEqual([]);
  });

  it("refuses a comment GitHub would refuse as too long, and sends nothing", async () => {
    const { calls } = stubGitHub(() => ({}));

    // GitHub counts characters: 65,536 emoji are 131,072 UTF-16 code units.
    await expect(postItemComment(connection, { sourceId: ISSUE_URL, body: "🙂".repeat(65_537) })).rejects.toThrow(
      "This comment is too long for GitHub: 65,537 of 65,536 characters.",
    );
    expect(calls).toEqual([]);
  });

  it("names the token permission a refused post needs", async () => {
    stubGitHub((call) =>
      call.query.includes("addComment")
        ? new Error("Resource not accessible by personal access token")
        : { repository: { issue: { id: "I_kwDOAbc7" } } },
    );

    await expect(postItemComment(connection, { sourceId: ISSUE_URL, body: "Thanks." })).rejects.toThrow(
      "GitHub: Resource not accessible by personal access token. Posting a comment needs the token's Issues permission set to Read and write.",
    );
  });

  /*
   * The outcome rule GitHub's writes share (ajour#1092, ajour#1093): only
   * GitHub's own refusal says nothing was posted. Anything else may follow
   * a comment GitHub posted, so the error says so, and the user checks the
   * issue before posting it again: posting again could post it twice.
   */
  it.each<[string, () => unknown]>([
    ["a 401 with no body", () => new HttpAnswer({ status: 401, body: "" })],
    ["a redirect", () => new HttpAnswer({ status: 302, headers: { location: "https://sso.example.com/login" }, body: "" })],
    ["a 502", () => new StatusAnswer(502)],
    [
      "a dropped connection",
      () => {
        throw new Error("socket hang up");
      },
    ],
    ["GraphQL errors beside a posted comment", () => new PartialAnswer({ addComment: { commentEdge: { node: issueComment({}) } } }, [{ message: "Something went wrong" }])],
    ["an answer that doesn't name the comment", () => ({ addComment: null })],
  ])("says GitHub may have posted the comment after %s, so the user checks before posting it again", async (_, answer) => {
    stubGitHub((call) => (call.query.includes("addComment") ? answer() : { repository: { issue: { id: "I_kwDOAbc7" } } }));

    const failure = await postItemComment(connection, { sourceId: ISSUE_URL, body: "Thanks." }).catch(
      (error: unknown) => error,
    );

    expect((failure as Error).message).toMatch(
      /^GitHub may have posted the comment\. .+ Check the issue on GitHub before you post it again\.$/,
    );
    expect(failure).toHaveProperty("mayHaveStarted", true);
  });

  it("asks the broker not to follow a redirect on the post, and only there", async () => {
    stubGitHub((call) =>
      call.query.includes("addComment")
        ? { addComment: { commentEdge: { node: issueComment({ id: "IC_9" }) } } }
        : { repository: { issue: { id: "I_kwDOAbc7" } } },
    );
    const http = vi.spyOn(ajour, "http");

    await postItemComment(connection, { sourceId: ISSUE_URL, body: "Thanks." });

    expect(http.mock.calls.map(([request]) => ("redirect" in request ? request.redirect : "follow"))).toEqual([
      "follow",
      "manual",
    ]);
  });

  it("says GitHub refused a post it answered with its own error, which posted nothing", async () => {
    stubGitHub((call) =>
      call.query.includes("addComment")
        ? new HttpAnswer(json({ message: "Bad credentials", documentation_url: "https://docs.github.com/graphql" }, 401))
        : { repository: { issue: { id: "I_kwDOAbc7" } } },
    );

    const failure = await postItemComment(connection, { sourceId: ISSUE_URL, body: "Thanks." }).catch(
      (error: unknown) => error,
    );

    expect((failure as Error).message).toBe("GitHub rejected the token. Check that it is valid and not expired.");
    expect(failure).not.toHaveProperty("mayHaveStarted");
  });
});
