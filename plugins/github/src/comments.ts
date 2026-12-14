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
import { ACTOR_FIELDS, GitHubClient, splitRepository, toUser, UnconfirmedWriteError, type GitHubActor } from "./github.ts";
import { requireIssueRef, type IssueRef } from "./issues.ts";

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

/**
 * The most comments one request asks for. The broker refuses an answer over
 * 8 MB, and a comment holds up to 65,536 characters (GitHub's limit), which
 * JSON can spend 4 to 6 bytes each on: 20 of the longest stay under it.
 */
const MAX_PAGE_SIZE = 20;

/** A person's id is their login, which comment authors and the viewer share. */
export function person(actor: GitHubActor | null): BacklogPerson {
  const user = toUser(actor);
  return { id: user.login, displayName: user.displayName?.trim() || user.login };
}

/**
 * GitHub answers an issue that's gone, a pull request's number or a
 * repository the token can't see with a NOT_FOUND error, which the queries
 * allow so the user reads which issue it was.
 */
function noSuchIssue(ref: IssueRef) {
  return new Error(`GitHub has no issue ${ref.repository}#${ref.number}, or the token can't see it.`);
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

interface CommentsAnswer {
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
}

/** The broker refused an answer over its size limit (8 MB). */
function isOverBrokerLimit(error: unknown): boolean {
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  return cause?.code === "limit";
}

/** A page of the issue's comments: the newest `limit` before the cursor, oldest first. */
export async function listIssueComments(
  config: GitHubConfig,
  request: BacklogListItemCommentsRequest,
): Promise<BacklogListItemCommentsResult> {
  const ref = requireIssueRef(config, request.sourceId);
  const [owner, name] = splitRepository(ref.repository);
  const client = new GitHubClient(config.connectionId);
  let last = Math.max(1, Math.min(request.limit, MAX_PAGE_SIZE));
  let data: CommentsAnswer;
  for (;;) {
    try {
      data = await client.queryAllowingMissing<CommentsAnswer>(COMMENTS_QUERY, {
        owner,
        name,
        number: ref.number,
        last,
        before: request.cursor ?? null,
      });
      break;
    } catch (error) {
      if (!isOverBrokerLimit(error)) throw error;
      // A smaller page ends where the larger one would have, so the earlier cursor still follows it.
      if (last === 1) {
        throw new Error("GitHub's answer is too large to read: a comment on this issue is bigger than Ajour can load.");
      }
      last = Math.ceil(last / 2);
    }
  }
  const comments = data.repository?.issue?.comments;
  if (!comments) throw noSuchIssue(ref);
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
  // Leading spaces make a Markdown code block: the text goes as written, and only a blank one is refused.
  const body = request.body;
  if (!body.trim()) {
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
  const found = await client.queryAllowingMissing<{ repository: { issue: { id: string } | null } | null }>(ISSUE_ID_QUERY, {
    owner,
    name,
    number: ref.number,
  });
  const issueId = found.repository?.issue?.id;
  if (!issueId) throw noSuchIssue(ref);

  let node: IssueCommentNode;
  try {
    const added = await client.mutation<{ addComment?: { commentEdge?: { node?: IssueCommentNode | null } | null } | null }>(
      ADD_COMMENT_MUTATION,
      { subjectId: issueId, body },
    );
    const posted = added.addComment?.commentEdge?.node;
    if (!posted || typeof posted.id !== "string") {
      throw new UnconfirmedWriteError("GitHub's answer doesn't name the comment.");
    }
    node = posted;
  } catch (error) {
    // Anything but GitHub's own refusal may follow a comment it posted
    // (ajour#1093): posting again could post it twice, so the user looks.
    if (error instanceof UnconfirmedWriteError) {
      throw new UnconfirmedWriteError(
        `GitHub may have posted the comment. ${error.message} Check the issue on GitHub before you post it again.`,
        { cause: error },
      );
    }
    // A token without write access is refused as "not accessible".
    if (error instanceof Error && /not accessible/i.test(error.message)) {
      const said = error.message.replace(/[.\s]*$/, ".");
      throw new Error(`${said} Posting a comment needs the token's Issues permission set to Read and write.`);
    }
    throw error;
  }
  return { comment: toBacklogComment(node) };
}
