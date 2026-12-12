import {
  errorMessageOf,
  failureOf,
  isRejectedToken,
  sendAzureDevOps,
  TOKEN_REJECTED,
  type AzureResponse,
} from "./azure-devops.ts";
import { repositoryInScope, type PullRequestConfig } from "./pull-request-config.ts";
import type {
  CodeHostApproval,
  CodeHostCommentFact,
  CodeHostPullRequestFacts,
  CodeHostPullRequestRef,
  CodeHostRepositoryIdentity,
  CodeHostReviewFact,
  CodeHostReviewRequest,
  CodeHostReviewRequestEvent,
  CodeHostReviewVerdict,
  CodeHostSyncResult,
  CodeHostUser,
} from "./contract.ts";

export const API_VERSION = "7.1";
const TEAMS_API_VERSION = "7.1-preview.3";
export const POLICY_API_VERSION = "7.1-preview.1";
const PAGE_SIZE = 100;
const MAX_PULL_REQUESTS = 1000;
const DETAIL_CONCURRENCY = 4;
export const BUILD_POLICY_TYPE = "0609b952-1397-4640-95ec-e00a01b2c241";
const STATUS_POLICY_TYPE = "cbdc66da-9728-4af8-aada-9a5a32e4a226";

/** Thrown for 404 and 403, so a pull request out of reach can be skipped. */
export class AzureReposNotFoundError extends Error {
  readonly status: 403 | 404;

  constructor(message: string, status: 403 | 404) {
    super(message);
    this.status = status;
  }
}

/**
 * Reads pull requests through `ajour.http`. Ajour's broker builds each address
 * from the Organization URL and attaches the token; the client names a path
 * under the organization or collection, and its query.
 */
export class AzureReposClient {
  private readonly connectionId: string;
  private readonly organizationUrl?: string;

  /** `connectionId` is the connection `ajour.http` sends through. */
  constructor(connectionId: string, organizationUrl?: string) {
    this.connectionId = connectionId;
    this.organizationUrl = organizationUrl;
  }

  async get<T>(path: string, params: Record<string, string | number | boolean | undefined> = {}): Promise<T> {
    return await this.request<T>("GET", path, params);
  }

  /** A write: `body` sent as JSON, the answer read as JSON. */
  async send<T>(
    method: "POST" | "PUT" | "PATCH",
    path: string,
    params: Record<string, string | number | boolean | undefined>,
    body: unknown,
  ): Promise<T> {
    return await this.request<T>(method, path, params, body);
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "PATCH",
    path: string,
    params: Record<string, string | number | boolean | undefined>,
    body?: unknown,
  ): Promise<T> {
    const query: Record<string, string | number | boolean> = {};
    for (const [name, value] of Object.entries(params)) {
      if (value !== undefined) query[name] = value;
    }

    const response = await sendAzureDevOps(
      { id: this.connectionId, organizationUrl: this.organizationUrl },
      path,
      {
        ...(method === "GET" ? {} : { method }),
        ...(Object.keys(query).length > 0 ? { query } : {}),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );

    // A rejected token gets 401, or a 203 or a redirect to the sign-in page.
    // The broker follows a redirect only within the organization and to an
    // endpoint the manifest declares, so one to sign in comes back as it is.
    const isJson = (response.headers["content-type"] ?? "").includes("application/json");
    if (isRejectedToken(response)) {
      throw new Error(TOKEN_REJECTED);
    }
    if (response.status === 403 || response.status === 404) {
      throw new AzureReposNotFoundError(await errorDetail(response, isJson), response.status);
    }
    if (!response.ok) {
      throw await failureOf(response);
    }
    if (!isJson) {
      throw new Error("Azure DevOps returned an unexpected response. Check the organization URL.");
    }
    return (await response.json()) as T;
  }

  /**
   * A file's raw bytes, as text: `missing` when Azure DevOps has no such item
   * at that version, and `too large` when the broker refused an answer over
   * its size limit (8 MB). Any other 404, such as a repository the token
   * can't see, throws with Azure DevOps's message.
   */
  async rawFile(
    path: string,
    params: Record<string, string>,
  ): Promise<{ kind: "text"; text: string } | { kind: "missing" } | { kind: "too large" }> {
    let response: AzureResponse;
    try {
      response = await sendAzureDevOps(
        { id: this.connectionId, organizationUrl: this.organizationUrl },
        path,
        { query: params, accept: "application/octet-stream" },
      );
    } catch (error) {
      const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
      if (cause?.code === "limit") return { kind: "too large" };
      throw error;
    }
    const isJson = (response.headers["content-type"] ?? "").includes("application/json");
    if (isRejectedToken(response)) throw new Error(TOKEN_REJECTED);
    if (response.status === 404) {
      const payload = isJson ? ((await response.json().catch(() => null)) as AzureErrorPayload | null) : null;
      // Only Azure DevOps's own "item not found" means the file isn't at that
      // commit; any other 404, typed or not, keeps its message.
      if (isItemNotFound(payload)) return { kind: "missing" };
      throw new Error(`Azure DevOps request failed (404): ${payload?.message?.trim() || "Request failed"}`);
    }
    if (!response.ok) {
      throw await failureOf(response);
    }
    const text = await response.text();
    // Asked for the bytes, Azure DevOps could still describe the item in
    // JSON. A JSON file's own text comes back as it is.
    if (isJson && isItemDescription(text, params.path)) {
      throw new Error("Azure DevOps answered with the file's description instead of its content.");
    }
    return { kind: "text", text };
  }

  /** The repositories the token can read, across the organization. Needs Code (Read). */
  async listRepositories() {
    try {
      return (
        await this.get<{ value: { id: string; project: { id: string } }[] }>("/_apis/git/repositories", {
          "api-version": API_VERSION,
        })
      ).value;
    } catch (error) {
      throw codeAccessError(error);
    }
  }

  async checkCodeAccess() {
    await this.listRepositories();
  }
}

function codeAccessError(error: unknown) {
  return error instanceof AzureReposNotFoundError
    ? new Error("Azure DevOps refused to list pull requests. Give the token the Code (Read) scope.")
    : error;
}

/** Whether `text` is Azure DevOps's JSON description of the item at `path`, not the item's content. */
function isItemDescription(text: string, path: string | undefined) {
  try {
    const item = JSON.parse(text) as { objectId?: unknown; gitObjectType?: unknown; path?: unknown } | null;
    return typeof item?.objectId === "string" && typeof item.gitObjectType === "string" && item.path === path;
  } catch {
    return false;
  }
}

/** Azure DevOps's error answer: a message, and the server exception's short name, such as `GitItemNotFoundException`. */
interface AzureErrorPayload {
  message?: string;
  typeKey?: string;
}

async function errorDetail(response: AzureResponse, isJson: boolean) {
  return errorMessageOf(isJson ? ((await response.json().catch(() => null)) as { message?: unknown } | null) : null);
}

interface AzureIdentity {
  id: string;
  displayName?: string;
  uniqueName?: string;
  descriptor?: string;
  isContainer?: boolean;
}

interface AzureReviewer extends AzureIdentity {
  vote?: number;
  hasDeclined?: boolean;
  isRequired?: boolean;
}

export interface AzurePullRequest {
  pullRequestId: number;
  status: "active" | "completed" | "abandoned" | "notSet" | "all";
  title: string;
  /** Markdown, at most 4,000 characters. */
  description?: string;
  isDraft?: boolean;
  creationDate: string;
  closedDate?: string;
  createdBy: AzureIdentity;
  reviewers?: AzureReviewer[];
  mergeStatus?: string;
  /**
   * When Azure DevOps last took a completion of the pull request. It can stay
   * after that completion failed, so only a newer one proves a new try.
   */
  completionQueueTime?: string;
  /** Who set auto-complete, while it is set: the pull request completes once its policies pass. */
  autoCompleteSetBy?: AzureIdentity;
  lastMergeSourceCommit?: { commitId: string };
  /** The merge commit, once the pull request completed. */
  lastMergeCommit?: { commitId: string };
  /** The branch the pull request comes from, such as `refs/heads/feature/login`. */
  sourceRefName?: string;
  /** The branch it merges into, such as `refs/heads/main`. */
  targetRefName?: string;
  repository: AzureRepository;
  /** The fork the pull request comes from, when it isn't the repository itself. */
  forkSource?: { name?: string; repository?: AzureRepository };
}

/** A repository as a pull request names it, with its clone addresses when the response has them. */
interface AzureRepository {
  id: string;
  name: string;
  project: { id: string; name: string };
  remoteUrl?: string;
  sshUrl?: string;
}

interface AzureProperty {
  $value?: unknown;
}

export interface AzureThread {
  id: number;
  publishedDate?: string;
  lastUpdatedDate?: string;
  isDeleted?: boolean;
  /** active, pending, fixed, wontFix, closed, byDesign or unknown. */
  status?: string;
  /** The file and lines a code thread is on; absent on a thread about the whole pull request. */
  threadContext?: {
    filePath?: string;
    leftFileStart?: { line?: number };
    leftFileEnd?: { line?: number };
    rightFileStart?: { line?: number };
    rightFileEnd?: { line?: number };
  } | null;
  properties?: Record<string, AzureProperty | undefined>;
  identities?: Record<string, AzureIdentity | undefined>;
  comments: {
    id: number;
    author?: AzureIdentity;
    content?: string;
    publishedDate?: string;
    lastUpdatedDate?: string;
    commentType?: string;
    isDeleted?: boolean;
  }[];
}

export interface AzureIteration {
  id: number;
  createdDate?: string;
  updatedDate?: string;
  author?: AzureIdentity;
  sourceRefCommit?: { commitId: string };
  /** The commit the iteration is compared with: where its head and the target branch met when it was pushed. */
  commonRefCommit?: { commitId: string };
  push?: { date?: string; pushedBy?: AzureIdentity };
  /** Why the iteration was made: create, push, forcePush, rebase… */
  reason?: string;
  /** Listed only with `includeCommits=true`, newest first. */
  commits?: {
    commitId?: string;
    comment?: string;
    author?: { name?: string; date?: string };
    committer?: { date?: string };
  }[];
}

export interface AzurePolicyEvaluation {
  evaluationId?: string;
  status?: string;
  configuration?: {
    isEnabled?: boolean;
    type?: { id?: string; displayName?: string };
    settings?: { displayName?: string | null };
  };
  /** A build policy's last build, `buildId`. */
  context?: { buildId?: number } | null;
}

export interface PullRequestDetails {
  threads: AzureThread[];
  iterations: AzureIteration[];
  /** Absent when the policy evaluations could not be read. */
  evaluations?: AzurePolicyEvaluation[];
  /** The pull request's tags. Absent when they could not be read. */
  labels?: { name: string; active?: boolean }[];
}

export interface Viewer {
  id: string;
  user: CodeHostUser;
}

interface MappingContext {
  organizationUrl: string;
  viewer: Viewer;
  /** Lowercased ids of the viewer's teams, or empty when team requests are off. */
  viewerTeams: Set<string>;
}

/** The branch a pull request merges into, without `refs/heads/`. */
function baseRefOf(pullRequest: AzurePullRequest): { baseRef?: string } {
  const name = pullRequest.targetRefName?.replace(/^refs\/heads\//, "").trim();
  return name ? { baseRef: name.slice(0, 400) } : {};
}

export function time(value: string | undefined) {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

const sameId = (left: string | undefined, right: string | undefined) =>
  left !== undefined && right !== undefined && left.toLowerCase() === right.toLowerCase();

const SERVICE_DESCRIPTOR = /^(svc|aadsp|s2s|acs)\./i;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Build services, service principals and other non-human accounts. */
export function isServiceIdentity(identity: AzureIdentity) {
  const uniqueName = identity.uniqueName ?? "";
  return (
    SERVICE_DESCRIPTOR.test(identity.descriptor ?? "") ||
    /^Build\\/i.test(uniqueName) ||
    GUID.test(uniqueName)
  );
}

/**
 * The login is the identity's unique name, such as an email. The viewer's own
 * identity always maps to the viewer's login, so Ajour recognizes own activity.
 */
export function toUser(identity: AzureIdentity | undefined, viewer: Viewer): CodeHostUser {
  if (!identity?.id) return { login: "unknown", isBot: false };
  if (sameId(identity.id, viewer.id)) return viewer.user;
  return {
    login: identity.uniqueName?.trim() || identity.id,
    ...(identity.displayName?.trim() ? { displayName: identity.displayName.trim() } : {}),
    isBot: isServiceIdentity(identity),
  };
}

interface ConnectionData {
  authenticatedUser?: {
    id?: string;
    providerDisplayName?: string;
    customDisplayName?: string;
    properties?: { Account?: AzureProperty };
  };
}

export async function fetchViewer(client: AzureReposClient): Promise<Viewer> {
  const data = await client.get<ConnectionData>("/_apis/connectionData");
  const user = data.authenticatedUser;
  if (!user?.id || !GUID.test(user.id)) {
    throw new Error("Azure DevOps did not name the token's account. Check the organization URL.");
  }
  const account = user.properties?.Account?.$value;
  const displayName = (user.customDisplayName || user.providerDisplayName)?.trim();
  return {
    id: user.id,
    user: {
      login: typeof account === "string" && account.trim() ? account.trim() : user.id,
      ...(displayName ? { displayName } : {}),
      isBot: false,
    },
  };
}

function propertyValue(thread: AzureThread, name: string) {
  return thread.properties?.[name]?.$value;
}

/** Resolves an identity property, whose value is a key into `thread.identities`. */
function threadIdentity(thread: AzureThread, name: string) {
  const key = propertyValue(thread, name);
  return key === undefined ? undefined : thread.identities?.[String(key)];
}

function voteVerdict(vote: number): CodeHostReviewVerdict | undefined {
  if (vote > 0) return "approved";
  if (vote < 0) return "changes_requested";
  if (vote === 0) return "dismissed";
  return undefined;
}

const MENTION = /@<([0-9a-f-]{36})>|data-vss-mention="version:[\d.]+,([0-9a-f-]{36})"/gi;

/** Whether the comment mentions the identity, as `@<id>` in Markdown or a mention link in HTML. */
export function mentions(content: string, identityId: string) {
  for (const match of content.matchAll(MENTION)) {
    if (sameId(match[1] ?? match[2], identityId)) return true;
  }
  return false;
}

export function threadType(thread: AzureThread) {
  const value = propertyValue(thread, "CodeReviewThreadType");
  return typeof value === "string" ? value : undefined;
}

export function threadTime(thread: AzureThread) {
  return time(thread.publishedDate) ?? time(thread.comments[0]?.publishedDate);
}

export function toReviews(threads: AzureThread[], viewer: Viewer): CodeHostReviewFact[] {
  return threads.flatMap((thread): CodeHostReviewFact[] => {
    if (threadType(thread) !== "VoteUpdate") return [];
    const vote = Number(propertyValue(thread, "CodeReviewVoteResult"));
    const verdict = Number.isInteger(vote) ? voteVerdict(vote) : undefined;
    const submittedAt = threadTime(thread);
    const voter =
      threadIdentity(thread, "CodeReviewVotedByIdentity") ??
      legacyIdentity(thread, "CodeReviewVotedByTfId", "CodeReviewVotedByDisplayName");
    if (!verdict || submittedAt === undefined || !voter) return [];
    return [{ id: `vote-${thread.id}`, author: toUser(voter, viewer), verdict, submittedAt, mentionsViewer: false }];
  });
}

function legacyIdentity(thread: AzureThread, idName: string, displayNameName: string): AzureIdentity | undefined {
  const id = propertyValue(thread, idName);
  if (typeof id !== "string" || !id) return undefined;
  const displayName = propertyValue(thread, displayNameName);
  return { id, ...(typeof displayName === "string" ? { displayName } : {}) };
}

function toReviewRequestEvents(threads: AzureThread[], context: MappingContext): CodeHostReviewRequestEvent[] {
  return threads.flatMap((thread): CodeHostReviewRequestEvent[] => {
    if (threadType(thread) !== "ReviewersUpdate") return [];
    const createdAt = threadTime(thread);
    // Several additions in one update number their keys: AddedIdentity, AddedIdentity1, …
    const added = Object.keys(thread.properties ?? {})
      .filter((name) => name.startsWith("CodeReviewReviewersUpdatedAddedIdentity"))
      .flatMap((name) => threadIdentity(thread, name) ?? []);
    if (createdAt === undefined || added.length === 0) return [];
    const actor = threadIdentity(thread, "CodeReviewReviewersUpdatedByIdentity") ?? thread.comments[0]?.author;
    return [
      {
        id: `reviewers-${thread.id}`,
        author: toUser(actor, context.viewer),
        createdAt,
        includesViewer: added.some(
          (identity) => sameId(identity.id, context.viewer.id) || context.viewerTeams.has(identity.id.toLowerCase()),
        ),
      },
    ];
  });
}

function toComments(threads: AzureThread[], viewer: Viewer): CodeHostCommentFact[] {
  return threads
    .filter((thread) => !thread.isDeleted)
    .flatMap((thread) =>
      thread.comments.flatMap((comment): CodeHostCommentFact[] => {
        const createdAt = time(comment.publishedDate);
        if (comment.isDeleted || comment.commentType === "system" || createdAt === undefined) return [];
        return [
          {
            id: `${thread.id}-${comment.id}`,
            author: toUser(comment.author, viewer),
            createdAt,
            threadId: String(thread.id),
            mentionsViewer: mentions(comment.content ?? "", viewer.id),
          },
        ];
      }),
    )
    .sort((left, right) => left.createdAt - right.createdAt);
}

/** A reviewer who has not voted nor declined is still asked to review. */
function toReviewRequests(pullRequest: AzurePullRequest, context: MappingContext): CodeHostReviewRequest[] {
  return (pullRequest.reviewers ?? [])
    .filter((reviewer) => (reviewer.vote ?? 0) === 0 && !reviewer.hasDeclined)
    .map((reviewer) =>
      reviewer.isContainer
        ? {
            kind: "team" as const,
            name: reviewer.displayName?.trim() || reviewer.id,
            includesViewer: context.viewerTeams.has(reviewer.id.toLowerCase()),
          }
        : {
            kind: "user" as const,
            name: toUser(reviewer, context.viewer).login,
            includesViewer: sameId(reviewer.id, context.viewer.id),
          },
    );
}

/** Azure DevOps's votes: 10 approved, 5 approved with suggestions, -5 waiting for the author, -10 rejected. */
function approvalVote(vote: number | undefined): CodeHostApproval["vote"] {
  if (vote === undefined || vote === 0) return "none";
  if (vote > 0) return "approved";
  return vote <= -10 ? "rejected" : "changes_requested";
}

/** Each reviewer's vote, people and groups, except those who declined. At most 100. */
function toApprovals(pullRequest: AzurePullRequest, context: MappingContext): CodeHostApproval[] {
  return (pullRequest.reviewers ?? [])
    .filter((reviewer) => !reviewer.hasDeclined)
    .slice(0, 100)
    .map((reviewer) => ({
      reviewer: reviewer.isContainer
        ? { login: reviewer.displayName?.trim() || reviewer.id, isBot: false }
        : toUser(reviewer, context.viewer),
      vote: approvalVote(reviewer.vote),
      ...(reviewer.isRequired ? { required: true } : {}),
    }));
}

export function checkState(evaluations: AzurePolicyEvaluation[] | undefined): CodeHostPullRequestFacts["checks"] {
  const statuses = (evaluations ?? [])
    .filter((evaluation) => {
      const type = evaluation.configuration?.type?.id?.toLowerCase();
      return (
        evaluation.configuration?.isEnabled !== false &&
        (type === BUILD_POLICY_TYPE || type === STATUS_POLICY_TYPE) &&
        evaluation.status !== "notApplicable"
      );
    })
    .map((evaluation) => evaluation.status);
  if (statuses.some((status) => status === "rejected" || status === "broken")) return "failure";
  if (statuses.some((status) => status === "queued" || status === "running")) return "pending";
  if (statuses.some((status) => status === "approved")) return "success";
  return "none";
}

function mergeability(status: string | undefined): CodeHostPullRequestFacts["mergeability"] {
  if (status === "succeeded") return "mergeable";
  if (status === "conflicts") return "conflicting";
  return "unknown";
}

export function webUrl(organizationUrl: string, pullRequest: AzurePullRequest) {
  const { repository } = pullRequest;
  return `${organizationUrl}/${encodeURIComponent(repository.project.name)}/_git/${encodeURIComponent(repository.name)}/pullrequest/${pullRequest.pullRequestId}`;
}

/**
 * A repository's clone addresses: the ones the response gives, or else the
 * HTTPS address under the organization and, on Azure DevOps Services, the
 * SSH one. A server's SSH address depends on its setup, so it isn't guessed.
 */
function cloneUrlsOf(organizationUrl: string, repository: AzureRepository): string[] {
  const https =
    repository.remoteUrl ??
    `${organizationUrl.replace(/\/+$/, "")}/${encodeURIComponent(repository.project.name)}/_git/${encodeURIComponent(repository.name)}`;
  let ssh = repository.sshUrl;
  // An address that doesn't parse gives no SSH address, and no failed sync.
  const url = URL.canParse(organizationUrl) ? new URL(organizationUrl) : undefined;
  if (!ssh && url) {
    const path = `${encodeURIComponent(repository.project.name)}/${encodeURIComponent(repository.name)}`;
    const organization = url.pathname.split("/").filter(Boolean)[0];
    const services = /^([a-z0-9-]+)\.visualstudio\.com$/i.exec(url.hostname);
    if (url.hostname.toLowerCase() === "dev.azure.com" && organization) {
      ssh = `git@ssh.dev.azure.com:v3/${organization}/${path}`;
    } else if (services) {
      ssh = `${services[1]}@vs-ssh.visualstudio.com:v3/${services[1]}/${path}`;
    }
  }
  return [https, ...(ssh ? [ssh] : [])];
}

/**
 * Where the pull request's repository is cloned from, and the fork it comes
 * from, so Ajour finds the user's local clone (les-cabochons/ajour#795).
 */
export function toRepositoryIdentity(
  pullRequest: AzurePullRequest,
  organizationUrl: string,
): CodeHostRepositoryIdentity {
  const fork = pullRequest.forkSource?.repository;
  return {
    cloneUrls: cloneUrlsOf(organizationUrl, pullRequest.repository),
    ...(fork && fork.id !== pullRequest.repository.id
      ? {
          source: {
            repository: `${fork.project.name}/${fork.name}`,
            cloneUrls: cloneUrlsOf(organizationUrl, fork),
          },
        }
      : {}),
  };
}

const lastN = <T>(items: T[], count: number) => items.slice(Math.max(0, items.length - count));

export function toPullRequestFacts(
  pullRequest: AzurePullRequest,
  details: PullRequestDetails,
  context: MappingContext,
): CodeHostPullRequestFacts {
  const createdAt = time(pullRequest.creationDate) ?? 0;
  const closedAt = pullRequest.status === "active" ? undefined : time(pullRequest.closedDate);
  const iterations = [...details.iterations].sort((left, right) => left.id - right.id);
  const lastIteration = iterations.at(-1);
  const pusher = lastIteration?.push?.pushedBy ?? lastIteration?.author;
  const lastPushedAt =
    time(lastIteration?.push?.date) ?? time(lastIteration?.createdDate) ?? createdAt;
  const reviews = lastN(toReviews(details.threads, context.viewer), 500);
  const comments = lastN(toComments(details.threads, context.viewer), 2000);
  const updatedAt = Math.max(
    createdAt,
    closedAt ?? 0,
    lastPushedAt,
    ...details.threads.map((thread) => time(thread.lastUpdatedDate) ?? 0),
    ...iterations.map((iteration) => time(iteration.updatedDate) ?? 0),
  );
  const repository = pullRequest.repository;

  return {
    id: String(pullRequest.pullRequestId),
    repository: `${repository.project.name}/${repository.name}`,
    number: pullRequest.pullRequestId,
    url: webUrl(context.organizationUrl, pullRequest),
    title: pullRequest.title.trim() || `Pull request ${pullRequest.pullRequestId}`,
    author: toUser(pullRequest.createdBy, context.viewer),
    state: pullRequest.status === "active" ? "open" : pullRequest.status === "completed" ? "merged" : "closed",
    draft: pullRequest.isDraft === true,
    createdAt,
    updatedAt,
    ...(closedAt !== undefined ? { closedAt } : {}),
    viewerIsAuthor: sameId(pullRequest.createdBy.id, context.viewer.id),
    headSha:
      pullRequest.lastMergeSourceCommit?.commitId ?? lastIteration?.sourceRefCommit?.commitId ?? "unknown",
    // A fork it can't name: its branch isn't the repository's branch of that
    // name, and Deck can neither stack on it nor fetch it (les-cabochons/ajour#788).
    ...(pullRequest.sourceRefName?.startsWith("refs/heads/") && (!pullRequest.forkSource || pullRequest.forkSource.repository)
      ? { headRef: pullRequest.sourceRefName.slice("refs/heads/".length, "refs/heads/".length + 400) }
      : {}),
    ...baseRefOf(pullRequest),
    // Where the latest iteration met the target: Deck compares it with the
    // head of the layer below in a stack (les-cabochons/ajour#788).
    ...(lastIteration?.commonRefCommit?.commitId ? { baseSha: lastIteration.commonRefCommit.commitId } : {}),
    repositoryIdentity: toRepositoryIdentity(pullRequest, context.organizationUrl),
    lastPushedAt,
    ...(pusher?.id ? { lastPushActor: toUser(pusher, context.viewer) } : {}),
    reviewRequests: lastN(toReviewRequests(pullRequest, context), 100),
    reviewRequestEvents: lastN(toReviewRequestEvents(details.threads, context), 500),
    reviews,
    comments,
    checks: checkState(details.evaluations),
    mergeability: mergeability(pullRequest.mergeStatus),
    approvals: toApprovals(pullRequest, context),
    ...(details.labels ? { labels: toLabels(details.labels) } : {}),
    // Deck tells a pull request set to complete on its own.
    merging: pullRequest.status === "active" && pullRequest.autoCompleteSetBy != null,
  };
}

/** Azure DevOps tags, the active ones, as Ajour takes labels: no color, 100 names of 200 characters. */
export function toLabels(tags: { name: string; active?: boolean }[]) {
  return tags
    .flatMap((tag) => {
      const name = tag.name.trim().slice(0, 200);
      return tag.active === false || !name ? [] : [{ name }];
    })
    .slice(0, 100);
}

async function fetchViewerTeams(client: AzureReposClient): Promise<Set<string>> {
  const teams = new Set<string>();
  try {
    for (let skip = 0; ; skip += PAGE_SIZE) {
      const page = await client.get<{ value: { id: string }[] }>("/_apis/teams", {
        $mine: true,
        $top: PAGE_SIZE,
        $skip: skip,
        "api-version": TEAMS_API_VERSION,
      });
      for (const team of page.value) teams.add(team.id.toLowerCase());
      if (page.value.length < PAGE_SIZE) return teams;
    }
  } catch {
    throw new Error(
      "Azure DevOps could not list your teams. Give the token the Project and Team (Read) scope, or turn off Include team review requests.",
    );
  }
}

const TOO_MANY_PULL_REQUESTS = `More than ${MAX_PULL_REQUESTS} open pull requests match. The sync was not applied; narrow the connection with Only these projects or repositories.`;

/** Every active pull request under `scope` ("" for the organization, or "/{projectId}") that matches. */
async function listActive(client: AzureReposClient, scope: string, criteria: Record<string, string>) {
  const pullRequests: AzurePullRequest[] = [];
  for (let skip = 0; skip <= MAX_PULL_REQUESTS; skip += PAGE_SIZE) {
    const page = await client
      .get<{ value: AzurePullRequest[] }>(`${scope}/_apis/git/pullrequests`, {
        "searchCriteria.status": "active",
        ...criteria,
        $top: PAGE_SIZE,
        $skip: skip,
        "api-version": API_VERSION,
      })
      .catch((error: unknown) => {
        throw codeAccessError(error);
      });
    pullRequests.push(...page.value);
    if (page.value.length < PAGE_SIZE) return pullRequests;
  }
  throw new Error(TOO_MANY_PULL_REQUESTS);
}

/**
 * Searches pull requests across the organization. Microsoft documents the
 * pull request list per project only, though its own tools list them for the
 * whole organization. A 404 from the organization-wide list, whether it is
 * not routed or not visible to the token, makes the search run once per
 * project among the repositories the token can read.
 */
export class PullRequestSearch {
  /** Undefined when the organization-wide list works. */
  private projectIds?: Promise<string[] | undefined>;
  private readonly client: AzureReposClient;

  constructor(client: AzureReposClient) {
    this.client = client;
  }

  async run(criteria: Record<string, string>) {
    const projectIds = await this.resolveProjects();
    if (!projectIds) return await listActive(this.client, "", criteria);
    const pullRequests: AzurePullRequest[] = [];
    for (const projectId of projectIds) {
      pullRequests.push(...(await listActive(this.client, `/${encodeURIComponent(projectId)}`, criteria)));
      if (pullRequests.length > MAX_PULL_REQUESTS) throw new Error(TOO_MANY_PULL_REQUESTS);
    }
    return pullRequests;
  }

  private resolveProjects() {
    this.projectIds ??= (async () => {
      try {
        await this.client.get("/_apis/git/pullrequests", { $top: 1, "api-version": API_VERSION });
        return undefined;
      } catch (error) {
        if (!(error instanceof AzureReposNotFoundError && error.status === 404)) throw codeAccessError(error);
      }
      const repositories = await this.client.listRepositories();
      return Array.from(new Set(repositories.map((repository) => repository.project.id)));
    })();
    return this.projectIds;
  }
}

export async function fetchTracked(client: AzureReposClient, ref: CodeHostPullRequestRef) {
  try {
    return await client.get<AzurePullRequest>(`/_apis/git/pullrequests/${ref.number}`, {
      "api-version": API_VERSION,
    });
  } catch (error) {
    // A pull request the token can no longer see drops out of the result.
    if (error instanceof AzureReposNotFoundError) return undefined;
    throw error;
  }
}

/**
 * The threads, iterations and checks of a pull request. A merged one gets its
 * checks only, one request instead of three: Ajour reads reviews, comments
 * and pushes only while a pull request is open, and a merged one never opens
 * again. Its last update is then its merge date, even when someone commented
 * after the merge. An abandoned one keeps everything: Azure DevOps can
 * reactivate it, and Ajour compares its activity then with what it had, so
 * an empty history would bring old comments back as new.
 */
async function fetchDetails(client: AzureReposClient, pullRequest: AzurePullRequest): Promise<PullRequestDetails> {
  const { project, id: repositoryId } = pullRequest.repository;
  const base = `/${encodeURIComponent(project.id)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}/pullRequests/${pullRequest.pullRequestId}`;
  const artifactId = `vstfs:///CodeReview/CodeReviewId/${project.id}/${pullRequest.pullRequestId}`;
  const merged = pullRequest.status === "completed";
  const [threads, iterations, evaluations, labels] = await Promise.all([
    merged ? { value: [] } : client.get<{ value: AzureThread[] }>(`${base}/threads`, { "api-version": API_VERSION }),
    merged ? { value: [] } : client.get<{ value: AzureIteration[] }>(`${base}/iterations`, { "api-version": API_VERSION }),
    // Checks are optional facts: without policy access they read as none.
    client
      .get<{ value: AzurePolicyEvaluation[] }>(`/${encodeURIComponent(project.id)}/_apis/policy/evaluations`, {
        artifactId,
        "api-version": POLICY_API_VERSION,
      })
      .then((page) => page.value)
      .catch(() => undefined),
    // Tags are optional facts too: Deck lists and filters by them, merged
    // pull requests included, as GitHub's keep their labels.
    client
      .get<{ value: { name: string; active?: boolean }[] }>(`${base}/labels`, { "api-version": API_VERSION })
      .then((page) => page.value)
      .catch(() => undefined),
  ]);
  return {
    threads: threads.value,
    iterations: iterations.value,
    ...(evaluations ? { evaluations } : {}),
    ...(labels ? { labels } : {}),
  };
}

async function mapConcurrently<T, R>(items: T[], limit: number, map: (item: T) => Promise<R>) {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += limit) {
    results.push(...(await Promise.all(items.slice(start, start + limit).map(map))));
  }
  return results;
}

/**
 * Open pull requests the viewer wrote or reviews, directly or through a team,
 * that pass the connection's filters, plus every tracked pull request that
 * closed, so Ajour sees it close. A tracked pull request missing from the
 * result is out of the filters or out of reach.
 */
export async function syncPullRequests(
  config: PullRequestConfig,
  tracked: CodeHostPullRequestRef[],
): Promise<CodeHostSyncResult> {
  const client = new AzureReposClient(config.connectionId, config.savedOrganizationUrl);
  const viewer = await fetchViewer(client);
  const viewerTeams = config.includeTeamRequests ? await fetchViewerTeams(client) : new Set<string>();

  const search = new PullRequestSearch(client);
  const results = await Promise.all([
    search.run({ "searchCriteria.creatorId": viewer.id }),
    search.run({ "searchCriteria.reviewerId": viewer.id }),
    ...Array.from(viewerTeams, (teamId) => search.run({ "searchCriteria.reviewerId": teamId })),
  ]);

  const found = new Map<number, AzurePullRequest>();
  for (const pullRequest of results.flat()) found.set(pullRequest.pullRequestId, pullRequest);
  const missing = tracked.filter((ref) => !found.has(ref.number));
  for (const pullRequest of await mapConcurrently(missing, DETAIL_CONCURRENCY, (ref) => fetchTracked(client, ref))) {
    if (pullRequest) found.set(pullRequest.pullRequestId, pullRequest);
  }

  const selected = Array.from(found.values()).filter(
    (pullRequest) =>
      pullRequest.status !== "active" ||
      (repositoryInScope(config, pullRequest.repository.project.name, pullRequest.repository.name) &&
        !(config.hideDrafts && pullRequest.isDraft)),
  );
  if (selected.length > MAX_PULL_REQUESTS) {
    throw new Error(
      `The combined pull request list exceeds Ajour's ${MAX_PULL_REQUESTS}-item limit. Narrow the connection with Only these projects or repositories.`,
    );
  }

  const context: MappingContext = { organizationUrl: config.organizationUrl, viewer, viewerTeams };
  const pullRequests = await mapConcurrently(selected, DETAIL_CONCURRENCY, async (pullRequest) =>
    toPullRequestFacts(pullRequest, await fetchDetails(client, pullRequest), context),
  );
  return { viewer: viewer.user, instanceUrl: config.organizationUrl, pullRequests };
}

/** Azure DevOps's answer when an item isn't at the version asked for (TF401174). */
function isItemNotFound(payload: AzureErrorPayload | null): boolean {
  if (!payload) return false;
  if (payload.typeKey) return payload.typeKey === "GitItemNotFoundException";
  return /^TF401174:/.test(payload.message?.trim() ?? "");
}
