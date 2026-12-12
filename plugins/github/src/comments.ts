import type { GitHubConfig } from "./config.ts";
import type {
  BacklogComment,
  BacklogListItemCommentsRequest,
  BacklogListItemCommentsResult,
  BacklogPerson,
  BacklogPostItemCommentRequest,
  BacklogPostItemCommentResult,
  BacklogReaction,
} from "./contract.ts";
import { bodyLength, GITHUB_BODY_MAX_LENGTH } from "./description.ts";
import { GitHubClient, splitRepository, type GitHubActor } from "./github.ts";
import { requireIssueRef } from "./issues.ts";

/*
 * An issue's comments for Ajour's item page (Ajour's ADR 0008). Ajour asks for
 * the newest page and then earlier ones; GraphQL's `last` and `before` page
 * backwards and answer each page oldest first, as Ajour reads it.
 */

/** GitHub's reaction contents, in Ajour's names. */
const REACTIONS: Record<string, BacklogReaction> = {
  THUMBS_UP: "like",
  THUMBS_DOWN: "dislike",
  HEART: "heart",
  HOORAY: "hooray",
  LAUGH: "laugh",
  CONFUSED: "confused",
  ROCKET: "rocket",
  EYES: "eyes",
};

interface IssueCommentNode {
  id: string;
  body: string;
  createdAt: string;
  lastEditedAt: string | null;
  author: GitHubActor | null;
  reactionGroups: { content: string; viewerHasReacted: boolean; reactors: { totalCount: number } }[] | null;
}

const ACTOR_FIELDS = `__typename login ... on User { name }`;

const COMMENT_FIELDS = `
  id body createdAt lastEditedAt
  author { ${ACTOR_FIELDS} }
  reactionGroups { content viewerHasReacted reactors { totalCount } }
`;

const COMMENTS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $last: Int!, $before: String) {
  viewer { ${ACTOR_FIELDS} }
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      comments(last: $last, before: $before) {
        totalCount
        pageInfo { hasPreviousPage startCursor }
        nodes { ${COMMENT_FIELDS} }
      }
    }
  }
}`;

const ISSUE_ID_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) { id } }
}`;

const ADD_COMMENT_MUTATION = `mutation($subjectId: ID!, $body: String!) {
  addComment(input: { subjectId: $subjectId, body: $body }) { commentEdge { node { ${COMMENT_FIELDS} } } }
}`;

function person(actor: GitHubActor | null): BacklogPerson {
  // GitHub shows a deleted account as "ghost".
  if (!actor) return { id: "ghost", displayName: "ghost" };
  return { id: actor.login, displayName: actor.name?.trim() || actor.login };
}

function toBacklogComment(node: IssueCommentNode): BacklogComment {
  const reactions = (node.reactionGroups ?? []).flatMap((group) => {
    const reaction = REACTIONS[group.content];
    const count = group.reactors.totalCount;
    return reaction && count > 0 ? [{ reaction, count, viewerReacted: group.viewerHasReacted }] : [];
  });
  return {
    id: node.id,
    author: person(node.author),
    body: node.body,
    createdAt: node.createdAt,
    ...(node.lastEditedAt ? { updatedAt: node.lastEditedAt } : {}),
    ...(reactions.length > 0 ? { reactions } : {}),
  };
}

/** A page of the issue's comments: the newest `limit` before the cursor, oldest first. */
export async function listIssueComments(
  config: GitHubConfig,
  request: BacklogListItemCommentsRequest,
): Promise<BacklogListItemCommentsResult> {
  const ref = requireIssueRef(config, request.sourceId);
  const [owner, name] = splitRepository(ref.repository);
  const data = await new GitHubClient(config.connectionId).query<{
    viewer: GitHubActor;
    repository: {
      issue: {
        comments: {
          totalCount: number;
          pageInfo: { hasPreviousPage: boolean; startCursor: string | null };
          nodes: IssueCommentNode[];
        };
      } | null;
    } | null;
  }>(COMMENTS_QUERY, { owner, name, number: ref.number, last: request.limit, before: request.cursor ?? null });
  const comments = data.repository?.issue?.comments;
  if (!comments) {
    throw new Error(`GitHub did not find issue ${ref.repository}#${ref.number}.`);
  }
  return {
    viewer: person(data.viewer),
    comments: comments.nodes.map(toBacklogComment),
    total: comments.totalCount,
    ...(comments.pageInfo.hasPreviousPage && comments.pageInfo.startCursor
      ? { earlierCursor: comments.pageInfo.startCursor }
      : {}),
  };
}

/**
 * Posts a comment on the issue at once (Ajour's ADR 0008). A comment is
 * Markdown already, so Ajour's text goes as written. It goes through GraphQL:
 * the REST endpoint is the one pull request conversations use, which the
 * manifest keeps behind Review pull requests, and issue writes need no access
 * choice.
 */
export async function postIssueComment(
  config: GitHubConfig,
  request: BacklogPostItemCommentRequest,
): Promise<BacklogPostItemCommentResult> {
  const ref = requireIssueRef(config, request.sourceId);
  const body = request.body.trim();
  if (!body) {
    throw new Error("A comment needs some text.");
  }
  const length = bodyLength(body);
  if (length > GITHUB_BODY_MAX_LENGTH) {
    throw new Error(
      `This comment is too long for GitHub: ${length.toLocaleString("en-US")} of ${GITHUB_BODY_MAX_LENGTH.toLocaleString("en-US")} characters.`,
    );
  }

  const client = new GitHubClient(config.connectionId);
  const [owner, name] = splitRepository(ref.repository);
  const found = await client.query<{ repository: { issue: { id: string } | null } | null }>(ISSUE_ID_QUERY, {
    owner,
    name,
    number: ref.number,
  });
  const issueId = found.repository?.issue?.id;
  if (!issueId) {
    throw new Error(`GitHub did not find issue ${ref.repository}#${ref.number}.`);
  }

  let added: { addComment: { commentEdge: { node: IssueCommentNode } } };
  try {
    added = await client.query(ADD_COMMENT_MUTATION, { subjectId: issueId, body });
  } catch (error) {
    // A token without write access is refused as "not accessible".
    if (error instanceof Error && /not accessible/i.test(error.message)) {
      throw new Error(`${error.message} Posting a comment needs the token's Issues permission set to Read and write.`);
    }
    throw error;
  }
  return { comment: toBacklogComment(added.addComment.commentEdge.node) };
}
