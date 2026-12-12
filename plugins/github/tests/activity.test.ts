import { afterEach, describe, expect, it, vi } from "vitest";
import { listItemActivity } from "../src/plugin.ts";
import { pluginConnection, stubGitHub } from "./support/github-ajour.ts";

/*
 * An issue's activity for Ajour's backlog peek (les-cabochons/ajour#1086):
 * its creation and its state and assignee changes, newest first, from GitHub
 * GraphQL answers in the shape github.com gives, holding the fields the
 * plugin asks for.
 */

const ISSUE_URL = "https://github.com/acme/api/issues/7";

const connection = pluginConnection();

const VIEWER = {
  __typename: "User",
  login: "octocat",
  avatarUrl: "https://avatars.githubusercontent.com/u/583231",
  name: "The Octocat",
};
const HUBOT = {
  __typename: "User",
  login: "hubot-dev",
  avatarUrl: "https://avatars.githubusercontent.com/u/1",
  name: null,
};

/** An issue whose timeline holds `nodes`, oldest first, as GraphQL's `last` answers them. */
function issueAnswer(nodes: unknown[], hasPreviousPage = false) {
  return {
    viewer: VIEWER,
    repository: {
      issue: {
        createdAt: "2026-12-01T09:00:00Z",
        author: HUBOT,
        timelineItems: { pageInfo: { hasPreviousPage }, nodes },
      },
    },
  };
}

const assigned = {
  __typename: "AssignedEvent",
  id: "AE_1",
  createdAt: "2026-12-02T10:00:00Z",
  actor: HUBOT,
  assignee: { __typename: "User", login: "octocat", name: "The Octocat" },
};
const closed = {
  __typename: "ClosedEvent",
  id: "CE_1",
  createdAt: "2026-12-03T10:00:00Z",
  actor: VIEWER,
  stateReason: "NOT_PLANNED",
};
const reopened = {
  __typename: "ReopenedEvent",
  id: "RE_1",
  createdAt: "2026-12-04T10:00:00Z",
  actor: VIEWER,
};
const unassigned = {
  __typename: "UnassignedEvent",
  id: "UE_1",
  createdAt: "2026-12-05T10:00:00Z",
  actor: null,
  assignee: { __typename: "Bot", login: "renovate[bot]" },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("listItemActivity", () => {
  it("reads the issue's creation, closes, reopens and assignee changes, newest first, with the viewer", async () => {
    const { calls } = stubGitHub(() => issueAnswer([assigned, closed, reopened, unassigned]));

    const result = await listItemActivity(connection, { sourceId: ISSUE_URL, limit: 20 });

    const me = { id: "octocat", displayName: "The Octocat" };
    expect(result).toEqual({
      viewer: me,
      changes: [
        // GitHub shows a deleted account as ghost.
        {
          id: "UE_1",
          kind: "assignee",
          at: "2026-12-05T10:00:00Z",
          actor: { id: "ghost", displayName: "ghost" },
          from: "renovate[bot]",
        },
        { id: "RE_1", kind: "state", at: "2026-12-04T10:00:00Z", actor: me, from: "Closed as not planned", to: "Open" },
        { id: "CE_1", kind: "state", at: "2026-12-03T10:00:00Z", actor: me, from: "Open", to: "Closed as not planned" },
        {
          id: "AE_1",
          kind: "assignee",
          at: "2026-12-02T10:00:00Z",
          actor: { id: "hubot-dev", displayName: "hubot-dev" },
          to: "The Octocat",
        },
        {
          id: "created",
          kind: "created",
          at: "2026-12-01T09:00:00Z",
          actor: { id: "hubot-dev", displayName: "hubot-dev" },
        },
      ],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.variables).toEqual({ owner: "acme", name: "api", number: 7, last: 20 });
    expect(calls[0]!.query).toContain("itemTypes: [ASSIGNED_EVENT, UNASSIGNED_EVENT, CLOSED_EVENT, REOPENED_EVENT]");
  });

  it("answers at most the newest `limit`, and leaves the creation out when earlier events exist", async () => {
    stubGitHub(() => issueAnswer([reopened, unassigned], true));

    const result = await listItemActivity(connection, { sourceId: ISSUE_URL, limit: 2 });

    expect(result.changes.map((change) => change.id)).toEqual(["UE_1", "RE_1"]);
    // The close is past the page: it may have been Closed as not planned,
    // so the reopen names no previous state rather than guess one.
    expect(result.changes[1]).toMatchObject({ kind: "state", to: "Open" });
    expect(result.changes[1]).not.toHaveProperty("from");
  });

  it("reads a close past the page's earlier events from Open, the only state a close leaves", async () => {
    stubGitHub(() => issueAnswer([closed], true));

    const result = await listItemActivity(connection, { sourceId: ISSUE_URL, limit: 5 });

    expect(result.changes).toEqual([expect.objectContaining({ id: "CE_1", from: "Open", to: "Closed as not planned" })]);
  });

  it("keeps the creation within the limit", async () => {
    stubGitHub(() => issueAnswer([assigned]));

    const result = await listItemActivity(connection, { sourceId: ISSUE_URL, limit: 1 });

    expect(result.changes.map((change) => change.id)).toEqual(["AE_1"]);
  });

  it("says which issue GitHub doesn't have", async () => {
    stubGitHub(() => ({ viewer: VIEWER, repository: { issue: null } }));

    await expect(listItemActivity(connection, { sourceId: ISSUE_URL, limit: 5 })).rejects.toThrow(
      "GitHub has no issue acme/api#7, or the token can't see it.",
    );
  });
});
