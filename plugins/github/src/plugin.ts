import type {} from "@ajour/plugin-sdk/globals";
import type { PluginConnection, PluginModule } from "@ajour/plugin-sdk";
import { listIssueActivity } from "./activity.ts";
import { searchIssueAssignees } from "./assignees.ts";
import { listIssueComments, postIssueComment } from "./comments.ts";
import { buildGitHubConfig } from "./config.ts";
import type {
  BacklogCreateItemRequest,
  BacklogCreateItemResult,
  BacklogItemActivityRequest,
  BacklogItemActivityResult,
} from "./contract.ts";
import { createIssue } from "./create.ts";
import { readIssueDescription, writeIssueDescription } from "./description-source.ts";
import { fetchViewer, GitHubClient, syncPullRequests as syncGitHubPullRequests } from "./github.ts";
import { listIssueSettleStates, syncIssues, writeIssueSettle } from "./issues.ts";
import { readSpecTrees } from "./spec-trees.ts";
import { readFileAtCommit, readFilesAtCommits, readPullRequestFiles } from "./pull-request-content.ts";
import { readChecks, readConversation, readLinkedTickets } from "./pull-request-review.ts";
import { readVersions } from "./pull-request-versions.ts";
import { mergeGitHubPullRequest, updateGitHubPullRequest } from "./pull-request-author.ts";
import {
  postPullRequestComment,
  replyToPullRequestThread,
  setPullRequestFileViewed,
  setPullRequestThreadResolved,
  submitPullRequestReview,
} from "./pull-request-writes.ts";

/*
 * The plugin's entrypoint, loaded as an ES module in Ajour's sandboxed worker
 * (plugin API 4). Each export is one operation. The connection an operation
 * receives holds no token: it stays with Ajour's broker, which attaches it as a
 * bearer credential to every `ajour.http` request.
 */

/** Both issues and pull requests need only a token GitHub accepts. */
export const validateConnection: NonNullable<PluginModule["validateConnection"]> = async (connection) => {
  const config = buildGitHubConfig(connection);
  const viewer = await fetchViewer(new GitHubClient(config.connectionId));

  return {
    normalizedConfig: {
      ...connection.config,
      hostUrl: config.hostUrl,
      include: config.include
        .map((scope) => (scope.repository ? `${scope.owner}/${scope.repository}` : scope.owner))
        .join(", "),
      exclude: config.exclude
        .map((scope) => (scope.repository ? `${scope.owner}/${scope.repository}` : scope.owner))
        .join(", "),
      hideDrafts: config.hideDrafts,
      includeTeamRequests: config.includeTeamRequests,
    },
    connectionSummary: {
      account: viewer.login,
      host: new URL(config.hostUrl).host,
    },
  };
};

export const syncPullRequests: NonNullable<PluginModule["syncPullRequests"]> = async (connection, request) =>
  await syncGitHubPullRequests(buildGitHubConfig(connection), request.tracked);

/** A pull request's changed files and their statuses, for Deck to build its diff. */
export const getPullRequestContent: NonNullable<PluginModule["getPullRequestContent"]> = async (connection, request) =>
  await readPullRequestFiles(new GitHubClient(connection.id), request);

/** One file's text at a commit, for Deck to build a pull request's diff. */
export const getFileContent: NonNullable<PluginModule["getFileContent"]> = async (connection, request) =>
  await readFileAtCommit(new GitHubClient(connection.id), request);

/** Up to 50 files' text at their commits, in a few GraphQL queries, for Deck to open a pull request at once. */
export const getFileContents: NonNullable<PluginModule["getFileContents"]> = async (connection, request) =>
  await readFilesAtCommits(new GitHubClient(connection.id), request);

/** The description, timeline, review threads and viewed files, for Deck's review page. */
export const getPullRequestConversation: NonNullable<PluginModule["getPullRequestConversation"]> = async (
  connection,
  request,
) => await readConversation(new GitHubClient(connection.id), request);

/** The checks on the pull request's head, for Deck's status line. */
export const getChecks: NonNullable<PluginModule["getChecks"]> = async (connection, request) =>
  await readChecks(new GitHubClient(connection.id), request);

/** The issues the pull request closes or is linked to, for the summary Deck shows above its guide. */
export const getLinkedTickets: NonNullable<PluginModule["getLinkedTickets"]> = async (connection, request) =>
  await readLinkedTickets(new GitHubClient(connection.id), request);

/** A review with its verdict and line comments, sent at once from Deck's Finish review. */
export const submitReview: NonNullable<PluginModule["submitReview"]> = async (connection, request) =>
  await submitPullRequestReview(new GitHubClient(connection.id), request);

/** One comment, on lines or on the conversation, sent at once from Deck's Comment now. */
export const postComment: NonNullable<PluginModule["postComment"]> = async (connection, request) =>
  await postPullRequestComment(new GitHubClient(connection.id), request);

/**
 * The access choice the author's actions need. Ajour refuses them while it's
 * off. The draft state goes through GraphQL, which no access choice can hold
 * back at the broker, so the plugin checks it too, as a second gate.
 */
function requireReviewAccess(connection: { access: readonly string[] }) {
  if (!connection.access.includes("reviewPullRequests")) {
    throw new Error("Turn on Review pull requests (reviewPullRequests) for this connection to change its pull requests.");
  }
}

/** The title, or draft and ready, from Deck's author actions. */
export const updatePullRequest: NonNullable<PluginModule["updatePullRequest"]> = async (connection, request) => {
  requireReviewAccess(connection);
  return await updateGitHubPullRequest(new GitHubClient(connection.id), request);
};

/** A merge at the head the user saw, after Deck's confirmation. */
export const mergePullRequest: NonNullable<PluginModule["mergePullRequest"]> = async (connection, request) => {
  requireReviewAccess(connection);
  return await mergeGitHubPullRequest(new GitHubClient(connection.id), request);
};
/** A reply at the end of a review thread, sent at once from Deck. */
export const replyToThread: NonNullable<PluginModule["replyToThread"]> = async (connection, request) =>
  await replyToPullRequestThread(new GitHubClient(connection.id), request);

/** Resolves or unresolves a review thread from Deck. */
export const setThreadResolved: NonNullable<PluginModule["setThreadResolved"]> = async (connection, request) =>
  await setPullRequestThreadResolved(new GitHubClient(connection.id), request);

/** Marks a file viewed, or not, on GitHub, as the user marks it in Deck. */
export const setFileViewed: NonNullable<PluginModule["setFileViewed"]> = async (connection, request) =>
  await setPullRequestFileViewed(new GitHubClient(connection.id), request);

/** Each push with its commits, from the timeline, for Deck's versions bar. */
export const getPullRequestVersions: NonNullable<PluginModule["getPullRequestVersions"]> = async (connection, request) =>
  await readVersions(new GitHubClient(connection.id), request);

/**
 * Issues assigned to you, as backlog items. With `sourceIds`, only those
 * issues, as a refresh or an upload of one item asks. With `changedSince`,
 * only those that changed after it (les-cabochons/ajour#1073). With
 * `specTrees`, a full sync also brings the whole tree of each spec in scope
 * (les-cabochons/ajour#1076).
 */
export const syncConnection: NonNullable<PluginModule["syncConnection"]> = async (
  connection,
  workItems = [],
  options?: { sourceIds?: string[]; changedSince?: string; specTrees?: unknown },
) => {
  const specTrees = readSpecTrees(options?.specTrees);
  return await syncIssues(buildGitHubConfig(connection), connection, workItems, {
    ...(options?.sourceIds?.length ? { sourceIds: options.sourceIds } : {}),
    changedSince: options?.changedSince,
    ...(specTrees ? { specTrees } : {}),
  });
};

export const listSettleStates: NonNullable<PluginModule["listSettleStates"]> = async (connection, request) =>
  await listIssueSettleStates(buildGitHubConfig(connection), request.sourceId);

export const writeSettle: NonNullable<PluginModule["writeSettle"]> = async (connection, request) =>
  await writeIssueSettle(buildGitHubConfig(connection), request);

/** The people who can be assigned in the issue's repository, by login (ajour#1082). */
export const searchAssignees: NonNullable<PluginModule["searchAssignees"]> = async (connection, request) =>
  await searchIssueAssignees(buildGitHubConfig(connection), request);

/** The issue's current body, read when the user edits its description in Ajour. */
export const readDescription: NonNullable<PluginModule["readDescription"]> = async (connection, request) =>
  await readIssueDescription(buildGitHubConfig(connection), request);

/** A page of the issue's comments, for Ajour's item page. */
export const listItemComments: NonNullable<PluginModule["listItemComments"]> = async (connection, request) =>
  await listIssueComments(buildGitHubConfig(connection), request);

/**
 * The issue's creation, closes, reopens and assignee changes, newest first,
 * for Ajour's backlog peek. The SDK's module type doesn't name it yet.
 */
export const listItemActivity = async (
  connection: PluginConnection,
  request: BacklogItemActivityRequest,
): Promise<BacklogItemActivityResult> => await listIssueActivity(buildGitHubConfig(connection), request);

/** Posts a comment on the issue at once, as Markdown. */
export const postItemComment: NonNullable<PluginModule["postItemComment"]> = async (connection, request) =>
  await postIssueComment(buildGitHubConfig(connection), request);

/** Writes the user's edit, unless the issue's body changed since it was read. */
export const writeDescription: NonNullable<PluginModule["writeDescription"]> = async (connection, request) =>
  await writeIssueDescription(buildGitHubConfig(connection), request);

/**
 * An issue an agent creates through Ajour's MCP server (ajour#1091), only
 * while the connection's Create work items choice is on. Ajour's broker
 * can't tell a GraphQL mutation from a query, so the plugin checks the
 * choice too, as Deck's author actions check Review pull requests.
 */
export const createItem = async (
  connection: PluginConnection,
  request: BacklogCreateItemRequest,
): Promise<BacklogCreateItemResult> => {
  if (!connection.access.includes("createWorkItems")) {
    throw new Error("Turn on Create work items (createWorkItems) for this connection to let agents create issues.");
  }
  return await createIssue(buildGitHubConfig(connection), request);
};
