import type { GitHubConfig } from "./config.ts";
import type { BacklogActivityChange, BacklogItemActivityRequest, BacklogItemActivityResult } from "./contract.ts";
import { person } from "./comments.ts";
import { ACTOR_FIELDS, GitHubClient, splitRepository, type GitHubActor } from "./github.ts";
import { requireIssueRef } from "./issues.ts";

/*
 * An issue's activity for Ajour's backlog peek (les-cabochons/ajour#1086):
 * its creation, closes and reopens, and assignee changes, from the issue's
 * GraphQL timeline. Ajour reads it when the peek opens and never stores it.
 * State names are the ones the issues sync gives: Open, Closed and Closed as
 * not planned.
 */

const OPEN = "Open";
const CLOSED = "Closed";
const CLOSED_NOT_PLANNED = "Closed as not planned";

/** GitHub answers at most 100 timeline items a page. */
const MAX_PAGE_SIZE = 100;

const ASSIGNEE_FIELDS = `__typename ... on User { login name } ... on Bot { login } ... on Mannequin { login } ... on Organization { login name }`;

const ACTIVITY_QUERY = `query($owner: String!, $name: String!, $number: Int!, $last: Int!) {
  viewer { ${ACTOR_FIELDS} }
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      createdAt
      author { ${ACTOR_FIELDS} }
      timelineItems(last: $last, itemTypes: [ASSIGNED_EVENT, UNASSIGNED_EVENT, CLOSED_EVENT, REOPENED_EVENT]) {
        pageInfo { hasPreviousPage }
        nodes {
          __typename
          ... on AssignedEvent { id createdAt actor { ${ACTOR_FIELDS} } assignee { ${ASSIGNEE_FIELDS} } }
          ... on UnassignedEvent { id createdAt actor { ${ACTOR_FIELDS} } assignee { ${ASSIGNEE_FIELDS} } }
          ... on ClosedEvent { id createdAt actor { ${ACTOR_FIELDS} } stateReason }
          ... on ReopenedEvent { id createdAt actor { ${ACTOR_FIELDS} } }
        }
      }
    }
  }
}`;

interface Assignee {
  __typename: string;
  login?: string;
  name?: string | null;
}

type TimelineNode =
  | {
      __typename: "AssignedEvent" | "UnassignedEvent";
      id: string;
      createdAt: string;
      actor: GitHubActor | null;
      assignee: Assignee | null;
    }
  | { __typename: "ClosedEvent"; id: string; createdAt: string; actor: GitHubActor | null; stateReason: string | null }
  | { __typename: "ReopenedEvent"; id: string; createdAt: string; actor: GitHubActor | null };

interface ActivityAnswer {
  viewer: GitHubActor;
  repository: {
    issue: {
      createdAt: string;
      author: GitHubActor | null;
      timelineItems: { pageInfo: { hasPreviousPage: boolean }; nodes: (TimelineNode | null)[] };
    } | null;
  } | null;
}

/** An assignee by the name GitHub shows, else their login. */
function assigneeName(assignee: Assignee | null): string | undefined {
  return assignee?.name?.trim() || assignee?.login || undefined;
}

/** The issue's newest changes, newest first, with the issue's creation once every event fits. */
export async function listIssueActivity(
  config: GitHubConfig,
  request: BacklogItemActivityRequest,
): Promise<BacklogItemActivityResult> {
  const ref = requireIssueRef(config, request.sourceId);
  const [owner, name] = splitRepository(ref.repository);
  const limit = Math.max(1, Math.min(request.limit, MAX_PAGE_SIZE));
  const data = await new GitHubClient(config.connectionId).queryAllowingMissing<ActivityAnswer>(ACTIVITY_QUERY, {
    owner,
    name,
    number: ref.number,
    last: limit,
  });
  const issue = data.repository?.issue;
  if (!issue) {
    throw new Error(`GitHub has no issue ${ref.repository}#${ref.number}, or the token can't see it.`);
  }

  // Oldest first, following the state from event to event. Before the
  // page's first event it is unknown: a close is from Open, the only state a
  // close leaves, and a reopen names no previous state, since the close
  // before it may have been Closed or Closed as not planned.
  let state: string | undefined = issue.timelineItems.pageInfo.hasPreviousPage ? undefined : OPEN;
  const changes: BacklogActivityChange[] = [];
  for (const node of issue.timelineItems.nodes) {
    if (!node) continue;
    const base = { id: node.id, at: node.createdAt, actor: person(node.actor) };
    switch (node.__typename) {
      case "AssignedEvent":
      case "UnassignedEvent": {
        const who = assigneeName(node.assignee);
        const side = node.__typename === "AssignedEvent" ? "to" : "from";
        changes.push({ ...base, kind: "assignee", ...(who ? { [side]: who } : {}) });
        break;
      }
      case "ClosedEvent": {
        const to = node.stateReason === "NOT_PLANNED" ? CLOSED_NOT_PLANNED : CLOSED;
        changes.push({ ...base, kind: "state", from: state && state !== to ? state : OPEN, to });
        state = to;
        break;
      }
      case "ReopenedEvent":
        changes.push({ ...base, kind: "state", ...(state ? { from: state !== OPEN ? state : CLOSED } : {}), to: OPEN });
        state = OPEN;
        break;
    }
  }
  if (!issue.timelineItems.pageInfo.hasPreviousPage) {
    changes.unshift({ id: "created", kind: "created", at: issue.createdAt, actor: person(issue.author) });
  }
  return { viewer: person(data.viewer), changes: changes.reverse().slice(0, limit) };
}
