import type {} from "@ajour/plugin-sdk/globals";
import { repositoryInScope, type GitHubConfig } from "./config.ts";
import type {
  CodeHostApproval,
  CodeHostCommentFact,
  CodeHostPullRequestFacts,
  CodeHostPullRequestRef,
  CodeHostRepositoryIdentity,
  CodeHostReviewFact,
  CodeHostReviewRequest,
  CodeHostReviewVerdict,
  CodeHostSyncResult,
  CodeHostUser,
} from "./contract.ts";

const SEARCH_PAGE_SIZE = 25;
const MAX_SEARCH_RESULTS = 1000;
const MAX_SEARCH_PAGES = MAX_SEARCH_RESULTS / SEARCH_PAGE_SIZE;
const TRACKED_BATCH_SIZE = 20;

/** One of the `errors` of a GraphQL answer. */
export interface GraphQLError {
  message: string;
  type?: string;
  /** The aliases and fields down to the one that failed. */
  path?: (string | number)[];
}

interface GraphQLResponse<T> {
  data?: T;
  errors?: GraphQLError[];
}

/** The headers every request names. The manifest lists each, and the broker adds the bearer credential. */
const API_VERSION = "2022-11-28";
const USER_AGENT = "ajour-github-plugin";

/** What a response gives back that the client reads: `ajour.http`'s answer. */
type GitHubResponse = Awaited<ReturnType<typeof ajour.http>>;

/**
 * Sends GitHub requests through `ajour.http`. The broker builds the URL from
 * the GitHub URL the user saved and attaches the token as a bearer credential:
 * `rest` and `graphql` name the manifest's derived hosts, which are
 * `api.github.com` on GitHub.com and `/api/v3` and `/api/graphql` on GitHub
 * Enterprise Server. The plugin sets no URL and no credential.
 */
/**
 * A write GitHub may have made though no answer confirmed it: the request
 * failed on its way, the connection dropped, or GitHub answered with a 5xx
 * or an answer the plugin can't read. `mayHaveStarted` is Ajour's hint for
 * such an outcome (ajour#857, ajour#1091): Ajour then tells whoever asked to
 * look before writing again, rather than saying nothing happened.
 */
export class UnconfirmedWriteError extends Error {
  readonly mayHaveStarted = true;
}

export class GitHubClient {
  private readonly connectionId: string;

  constructor(connectionId: string) {
    this.connectionId = connectionId;
  }

  private async send(
    host: "rest" | "graphql",
    request: {
      method: "GET" | "POST" | "PATCH" | "PUT";
      path: string;
      query?: Record<string, string | number>;
      body?: unknown;
      /** GitHub's media type. JSON unless the call reads a raw file. */
      accept?: string;
      /** An ETag from an earlier answer: GitHub answers 304 when nothing changed. */
      ifNoneMatch?: string;
      /**
       * `manual` hands a redirect back as it is: the broker doesn't follow
       * it, since what a followed redirect answers isn't a write's answer
       * (ajour#1092). The vendored SDK's type doesn't name it yet, so it
       * goes in a spread, as Azure DevOps' create sends it.
       */
      redirect?: "manual";
    },
  ): Promise<GitHubResponse> {
    const hasBody = request.body !== undefined;
    try {
      return await ajour.http({
        connectionId: this.connectionId,
        host,
        method: request.method,
        path: request.path,
        ...(request.query ? { query: request.query } : {}),
        headers: {
          Accept: request.accept ?? "application/vnd.github+json",
          "User-Agent": USER_AGENT,
          ...(host === "rest" ? { "X-GitHub-Api-Version": API_VERSION } : {}),
          ...(hasBody ? { "Content-Type": "application/json" } : {}),
          ...(request.ifNoneMatch ? { "If-None-Match": request.ifNoneMatch } : {}),
        },
        ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
        ...(request.redirect ? { redirect: request.redirect } : {}),
      });
    } catch (error) {
      throw new Error(`GitHub request failed: ${error instanceof Error ? error.message : "Network error"}`, { cause: error });
    }
  }

  async latestPush(repository: string, ref: string, headSha: string): Promise<{ at: number; actor: CodeHostUser } | undefined> {
    try {
      const response = await this.send("rest", {
        method: "GET",
        path: `/repos/${pathSegments(repository)}/activity`,
        query: { ref: `refs/heads/${ref}`, per_page: 100, direction: "desc" },
      });
      if (!response.ok) return undefined;
      const activities: unknown = await response.json();
      if (!Array.isArray(activities)) return undefined;
      for (const activity of activities) {
        if (!activity || typeof activity !== "object" || activity.after !== headSha ||
          activity.ref !== `refs/heads/${ref}` || !["push", "force_push"].includes(activity.activity_type)) continue;
        const at = typeof activity.timestamp === "string" ? Date.parse(activity.timestamp) : NaN;
        if (!Number.isFinite(at) || at < 0 || !activity.actor || typeof activity.actor.login !== "string") return undefined;
        return { at, actor: { login: activity.actor.login, isBot: activity.actor.type === "Bot" || activity.actor.login.endsWith("[bot]") } };
      }
    } catch {
      // Missing Contents permission and older Enterprise versions leave the actor unknown.
    }
    return undefined;
  }

  /** A REST call. A refusal throws with GitHub's status and message. */
  async rest<T>(
    path: string,
    init: { method?: "GET" | "POST" | "PATCH" | "PUT"; body?: unknown; query?: Record<string, string | number> } = {},
  ): Promise<T> {
    const response = await this.send("rest", {
      method: init.method ?? "GET",
      path,
      ...(init.query ? { query: init.query } : {}),
      ...(init.body === undefined ? {} : { body: init.body }),
    });
    await refuseUnlessOk(response);
    return (await response.json()) as T;
  }

  /**
   * A REST read that may name an earlier answer's ETag: `unchanged` when
   * GitHub answers 304, which costs no rate limit, or the JSON and the new
   * ETag. A refusal throws with GitHub's status and message.
   */
  async restIfChanged<T>(
    path: string,
    query: Record<string, string | number>,
    etag?: string,
  ): Promise<{ unchanged: true } | { unchanged: false; value: T; etag?: string }> {
    const response = await this.send("rest", {
      method: "GET",
      path,
      query,
      ...(etag ? { ifNoneMatch: etag } : {}),
    });
    if (response.status === 304) return { unchanged: true };
    await refuseUnlessOk(response);
    return { unchanged: false, value: (await response.json()) as T, etag: response.headers.etag };
  }

  /**
   * A file's raw bytes at a commit, as text; `missing` when the file is not
   * there, and `too large` when the broker refused an answer over its size
   * limit (8 MB). GitHub serves files up to 100 MB raw.
   */
  async rawFile(
    path: string,
    ref: string,
  ): Promise<{ kind: "text"; text: string } | { kind: "missing" } | { kind: "too large" }> {
    let response: GitHubResponse;
    try {
      response = await this.send("rest", {
        method: "GET",
        path,
        query: { ref },
        accept: "application/vnd.github.raw+json",
      });
    } catch (error) {
      const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
      if (cause?.code === "limit") return { kind: "too large" };
      throw error;
    }
    if (response.status === 404) return { kind: "missing" };
    await refuseUnlessOk(response);
    return { kind: "text", text: await response.text() };
  }

  async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    return await this.answer<T>(query, variables, () => false);
  }

  /**
   * A query whose aliased fields may name things that don't exist: GitHub
   * answers those with null and a NOT_FOUND error, and they stay null here.
   * Any other error still fails the query.
   */
  async queryAllowingMissing<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    return await this.answer<T>(query, variables, (error) => error.type === "NOT_FOUND");
  }

  /**
   * A GraphQL mutation, failed by one rule, as Azure DevOps' create has it
   * (ajour#1092). A plain error, which says GitHub made no change, comes
   * only from GitHub refusing the mutation itself: a 4xx other than 408
   * whose body is GitHub's own JSON error (`isGitHubError`), or GraphQL
   * errors with no data. Anything else may follow a change GitHub made, so
   * it throws `UnconfirmedWriteError`: any broker error, a redirect, a 408 or
   * a 5xx, a 4xx without GitHub's JSON error, such as a proxy's page, an
   * answer that can't be read or isn't GitHub's envelope, errors beside data,
   * and data without errors that the caller finds doesn't name its change.
   */
  async mutation<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    return await this.answer<T>(query, variables, () => false, { write: true });
  }

  /**
   * A query that answers despite the errors `allow` accepts, given the
   * answer's data. Any other error, or an answer with no data, fails it.
   */
  async queryAllowing<T>(
    query: string,
    variables: Record<string, unknown>,
    allow: (error: GraphQLError, data: T) => boolean,
  ): Promise<T> {
    return await this.answer<T>(query, variables, allow);
  }

  private async answer<T>(
    query: string,
    variables: Record<string, unknown>,
    allow: (error: GraphQLError, data: T) => boolean,
    { write = false }: { write?: boolean } = {},
  ): Promise<T> {
    const Unconfirmed = write ? UnconfirmedWriteError : Error;
    let response: GitHubResponse;
    try {
      response = await this.send("graphql", {
        method: "POST",
        path: "/graphql",
        body: { query, variables },
        // A write asks for a redirect as it is, which confirms nothing.
        ...(write ? { redirect: "manual" as const } : {}),
      });
    } catch (error) {
      // A read's error stays as it is: callers read its cause, such as the broker's size limit.
      if (!write) throw error;
      throw new UnconfirmedWriteError(error instanceof Error ? error.message : "GitHub request failed.", { cause: error });
    }

    if (write && !response.ok) throw await failedWrite(response);
    if (response.status === 401) {
      throw new Error("GitHub rejected the token. Check that it is valid and not expired.");
    }
    if (!response.ok) {
      const Failure = response.status >= 500 ? Unconfirmed : Error;
      throw new Failure(`GitHub request failed with status ${response.status}.`);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw new Unconfirmed("GitHub's answer couldn't be read.", { cause: error });
    }
    // An answer that isn't GitHub's envelope, such as one an intermediary
    // answered for it, says nothing about what GitHub did.
    if (!isEnvelope<T>(payload)) throw new Unconfirmed("GitHub's answer isn't one GitHub gives.");
    const data = payload.data;
    const errors = (payload.errors ?? []).filter((error) => !(data && allow(error, data)));
    if (errors.length) {
      // Errors beside data a mutation answered may follow a change it made.
      const Failure = write && hasAnswer(data) ? Unconfirmed : Error;
      throw new Failure(`GitHub: ${errors.map((error) => error.message).join(" ")}`);
    }
    if (!data) {
      // A mutation's answer with no data and no errors confirms nothing.
      throw new Unconfirmed("GitHub returned no data.");
    }
    return data;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether a GraphQL answer has GitHub's shape: an object whose `data` is an
 * object or null, and whose `errors`, when present, list objects with a message.
 */
function isEnvelope<T>(payload: unknown): payload is GraphQLResponse<T> {
  if (!isObject(payload)) return false;
  const { data, errors } = payload;
  if (data !== undefined && data !== null && !isObject(data)) return false;
  return (
    errors === undefined ||
    (Array.isArray(errors) && errors.every((error) => isObject(error) && typeof error.message === "string"))
  );
}

/** Whether any field of a GraphQL answer's data holds something. */
const hasAnswer = (data: unknown) =>
  isObject(data) && Object.values(data).some((value) => value !== null && value !== undefined);

/**
 * Whether a refused answer's body is GitHub's own JSON error: a `message`
 * and the `documentation_url` GitHub's API names with it, or GraphQL
 * `errors` with no data. A plain JSON `message` isn't enough, since a proxy
 * in front of GitHub can answer one after GitHub made the change.
 */
function isGitHubError(payload: unknown) {
  if (!isObject(payload)) return false;
  if (typeof payload.message === "string" && typeof payload.documentation_url === "string") return true;
  return isEnvelope(payload) && Array.isArray(payload.errors) && payload.errors.length > 0 && !hasAnswer(payload.data);
}

/**
 * The error for a mutation GitHub didn't answer with success, by the rule
 * `mutation` writes down: plain only for a 4xx other than 408 with GitHub's
 * own JSON error.
 */
async function failedWrite(response: GitHubResponse): Promise<Error> {
  const { status } = response;
  if (status >= 400 && status < 500 && status !== 408) {
    const payload: unknown = await response.json().catch(() => null);
    if (isGitHubError(payload)) {
      if (status === 401) return new Error("GitHub rejected the token. Check that it is valid and not expired.");
      const message = isObject(payload) && typeof payload.message === "string" ? payload.message.trim() : "";
      return new Error(`GitHub refused the request (${status})${message ? `: ${message}` : "."}`);
    }
  }
  return new UnconfirmedWriteError(
    status >= 300 && status < 400
      ? `GitHub answered with a redirect (${status}), so nothing confirms what it did.`
      : `GitHub answered with ${status}, so nothing confirms what it did.`,
  );
}

/** Throws for a refusal, with GitHub's status and message. */
async function refuseUnlessOk(response: GitHubResponse) {
  if (response.status === 401) {
    throw new Error("GitHub rejected the token. Check that it is valid and not expired.");
  }
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { message?: unknown } | null;
    const message = typeof payload?.message === "string" ? `: ${payload.message}` : "";
    throw new Error(`GitHub request failed (${response.status})${message}.`);
  }
}

export interface GitHubActor {
  __typename: string;
  login: string;
  avatarUrl?: string;
  name?: string | null;
}

interface GitHubComment {
  id: string;
  createdAt: string;
  body: string;
  author: GitHubActor | null;
}

/** A repository's name and where it is cloned from. */
interface GitHubRepositoryAddresses {
  nameWithOwner: string;
  /** Its web address, such as `https://github.com/acme/api`. */
  url?: string;
  /** Its SSH clone address, such as `git@github.com:acme/api.git`. */
  sshUrl?: string;
}

interface GitHubPullRequest {
  id: string;
  number: number;
  url: string;
  title: string;
  isDraft: boolean;
  state: "OPEN" | "CLOSED" | "MERGED";
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  headRefOid: string;
  headRefName: string;
  /** Absent in answers from before it was asked. */
  baseRefName?: string;
  /** The base branch's commit the pull request is based on. Absent in answers from before it was asked. */
  baseRefOid?: string;
  /** Null when the fork the pull request comes from was deleted. */
  headRepository: GitHubRepositoryAddresses | null;
  isCrossRepository?: boolean;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** Absent in answers from before they were asked. */
  labels?: { nodes: { name: string; color: string }[] };
  additions?: number;
  deletions?: number;
  /** Set while auto-merge is on; absent in answers from before it was asked. */
  autoMergeRequest?: { enabledAt: string | null } | null;
  /** Set while the pull request waits in the merge queue. */
  mergeQueueEntry?: { id: string } | null;
  repository: GitHubRepositoryAddresses;
  author: GitHubActor | null;
  commits: {
    nodes: { commit: { statusCheckRollup: { state: string } | null } }[];
  };
  timelineItems: {
    nodes: (
      | { __typename: "PullRequestCommit"; commit: { committedDate: string } }
      | { __typename: "HeadRefForcePushedEvent"; createdAt: string }
    )[];
  };
  reviewRequests: {
    nodes: {
      requestedReviewer:
        | { __typename: "User" | "Bot" | "Mannequin"; login: string }
        | { __typename: "Team"; slug: string; organization: { login: string } }
        | null;
    }[];
  };
  reviewRequestTimeline?: {
    nodes: { id: string; createdAt: string; actor: GitHubActor | null;
      requestedReviewer: { __typename: "User" | "Bot" | "Mannequin"; login: string } |
        { __typename: "Team"; slug: string; organization: { login: string } } | null;
    }[];
  };
  reviews: {
    nodes: {
      id: string;
      state: string;
      submittedAt: string | null;
      body?: string;
      author: GitHubActor | null;
    }[];
  };
  /** Each reviewer's latest approval or change request. Absent in answers from before it was asked. */
  latestOpinionatedReviews?: {
    nodes: { state: string; author: GitHubActor | null }[];
  };
  comments: { nodes: GitHubComment[] };
  reviewThreads: {
    nodes: { id: string; comments: { nodes: GitHubComment[] } }[];
  };
}

/** The fields `toUser` reads from an actor. */
export const ACTOR_FIELDS = `__typename login avatarUrl ... on User { name }`;

const PULL_REQUEST_FIELDS = `
  id number url title isDraft state createdAt updatedAt closedAt headRefOid headRefName baseRefName baseRefOid mergeable isCrossRepository additions deletions
  labels(first: 20) { nodes { name color } }
  autoMergeRequest { enabledAt }
  mergeQueueEntry { id }
  headRepository { nameWithOwner url sshUrl }
  repository { nameWithOwner url sshUrl }
  author { ${ACTOR_FIELDS} }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  timelineItems(last: 1, itemTypes: [PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT]) {
    nodes {
      __typename
      ... on PullRequestCommit { commit { committedDate } }
      ... on HeadRefForcePushedEvent { createdAt }
    }
  }
  reviewRequests(first: 50) {
    nodes {
      requestedReviewer {
        __typename
        ... on User { login }
        ... on Bot { login }
        ... on Mannequin { login }
        ... on Team { slug organization { login } }
      }
    }
  }
  reviewRequestTimeline: timelineItems(last: 100, itemTypes: [REVIEW_REQUESTED_EVENT]) {
    nodes {
      ... on ReviewRequestedEvent {
        id createdAt actor { ${ACTOR_FIELDS} }
        requestedReviewer {
          __typename
          ... on User { login }
          ... on Bot { login }
          ... on Mannequin { login }
          ... on Team { slug organization { login } }
        }
      }
    }
  }
  reviews(last: 100) { nodes { id state submittedAt body author { ${ACTOR_FIELDS} } } }
  latestOpinionatedReviews(first: 100) { nodes { state author { ${ACTOR_FIELDS} } } }
  comments(last: 100) { nodes { id createdAt body author { ${ACTOR_FIELDS} } } }
  reviewThreads(last: 50) {
    nodes { id comments(last: 30) { nodes { id createdAt body author { ${ACTOR_FIELDS} } } } }
  }
`;

const VIEWER_QUERY = `query { viewer { ${ACTOR_FIELDS} } }`;

const TEAMS_QUERY = `query($login: String!, $after: String) {
  viewer {
    organizations(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { login teams(first: 100, userLogins: [$login]) {
        pageInfo { hasNextPage endCursor }
        nodes { slug }
      } }
    }
  }
}`;

const ORGANIZATION_TEAMS_QUERY = `query($organization: String!, $login: String!, $after: String) {
  organization(login: $organization) {
    teams(first: 100, userLogins: [$login], after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { slug }
    }
  }
}`;

const SEARCH_QUERY = `query($q: String!, $after: String) {
  search(type: ISSUE, query: $q, first: ${SEARCH_PAGE_SIZE}, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { ${PULL_REQUEST_FIELDS} } }
  }
}`;

function time(value: string) {
  return Date.parse(value);
}

export function toUser(actor: GitHubActor | null): CodeHostUser {
  if (!actor) {
    // GitHub shows deleted accounts as "ghost".
    return { login: "ghost", isBot: false };
  }
  return {
    login: actor.login,
    ...(actor.name ? { displayName: actor.name } : {}),
    isBot: actor.__typename === "Bot" || actor.login.endsWith("[bot]"),
    ...(actor.avatarUrl ? { avatarUrl: actor.avatarUrl } : {}),
  };
}

/**
 * A path as REST path segments, each encoded. `*` is encoded too: the broker
 * reads a bare `*` as a wildcard and refuses it.
 */
export function pathSegments(path: string) {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment).replaceAll("*", "%2A"))
    .join("/");
}

/** "owner/name" as its two parts, empty when missing. */
export function splitRepository(repository: string): [owner: string, name: string] {
  const [owner = "", name = ""] = repository.split("/");
  return [owner, name];
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function mentions(body: string, login: string) {
  return new RegExp(`(^|[^\\w/-])@${escapeRegExp(login)}(?![\\w-])`, "i").test(body);
}

const VERDICTS: Record<string, CodeHostReviewVerdict> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
};

function checkState(state: string | undefined): CodeHostPullRequestFacts["checks"] {
  switch (state) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "none";
  }
}

interface MappingContext {
  viewer: CodeHostUser;
  /** Complete "org/team" membership snapshot, or empty when team requests are off. */
  viewerTeams: Set<string>;
  includeTeamRequests: boolean;
}

/** A repository's HTTPS and SSH clone addresses. */
function cloneUrlsOf(repository: GitHubRepositoryAddresses): string[] {
  return [
    ...(repository.url ? [`${repository.url.replace(/\/+$/, "")}.git`] : []),
    ...(repository.sshUrl ? [repository.sshUrl] : []),
  ];
}

/**
 * Where the pull request's repository is cloned from, and the fork it comes
 * from when it isn't the repository itself, so Ajour finds the user's local
 * clone (les-cabochons/ajour#795). Undefined without an address.
 */
export function toRepositoryIdentity(
  pullRequest: GitHubPullRequest,
): CodeHostRepositoryIdentity | undefined {
  const cloneUrls = cloneUrlsOf(pullRequest.repository);
  if (!cloneUrls.length) return undefined;
  const fork = pullRequest.isCrossRepository ? pullRequest.headRepository : null;
  const forkUrls = fork ? cloneUrlsOf(fork) : [];
  return {
    cloneUrls,
    ...(fork && forkUrls.length
      ? { source: { repository: fork.nameWithOwner, cloneUrls: forkUrls } }
      : {}),
  };
}

const VOTES: Record<string, CodeHostApproval["vote"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
};

/**
 * Each reviewer's vote: their latest approval or change request, then each
 * person or team asked to review who hasn't given one. At most 100.
 */
function toApprovals(pullRequest: GitHubPullRequest): CodeHostApproval[] {
  const approvals: CodeHostApproval[] = [];
  const seen = new Set<string>();
  for (const review of pullRequest.latestOpinionatedReviews?.nodes ?? []) {
    const vote = VOTES[review.state];
    if (!vote) continue;
    const reviewer = toUser(review.author);
    seen.add(reviewer.login.toLowerCase());
    approvals.push({ reviewer, vote });
  }
  for (const { requestedReviewer: requested } of pullRequest.reviewRequests.nodes) {
    if (!requested) continue;
    const reviewer =
      requested.__typename === "Team"
        ? { login: `${requested.organization.login}/${requested.slug}`, isBot: false }
        : { login: requested.login, isBot: requested.__typename === "Bot" || requested.login.endsWith("[bot]") };
    if (seen.has(reviewer.login.toLowerCase())) continue;
    seen.add(reviewer.login.toLowerCase());
    approvals.push({ reviewer, vote: "none" });
  }
  return approvals.slice(0, 100);
}

export function toPullRequestFacts(
  pullRequest: GitHubPullRequest,
  context: MappingContext,
): CodeHostPullRequestFacts {
  const viewerLogin = context.viewer.login.toLowerCase();
  const author = toUser(pullRequest.author);

  const reviewRequests: CodeHostReviewRequest[] = pullRequest.reviewRequests.nodes.flatMap(
    ({ requestedReviewer: reviewer }): CodeHostReviewRequest[] => {
      if (!reviewer) {
        return [];
      }
      if (reviewer.__typename !== "Team") {
        return [
          {
            kind: "user",
            name: reviewer.login,
            includesViewer: reviewer.login.toLowerCase() === viewerLogin,
          },
        ];
      }
      const name = `${reviewer.organization.login}/${reviewer.slug}`;
      const viewerIsMember = context.viewerTeams.has(name.toLowerCase());
      return [
        {
          kind: "team",
          name,
          includesViewer: context.includeTeamRequests && viewerIsMember,
        },
      ];
    },
  );

  const reviews: CodeHostReviewFact[] = pullRequest.reviews.nodes.flatMap((review) => {
    const verdict = VERDICTS[review.state];
    // Pending reviews are drafts nobody else can see.
    if (!verdict || !review.submittedAt) {
      return [];
    }
    return [{ id: review.id, author: toUser(review.author), verdict, submittedAt: time(review.submittedAt), mentionsViewer: mentions(review.body ?? "", context.viewer.login) }];
  });

  const toComment = (comment: GitHubComment, threadId?: string): CodeHostCommentFact => ({
    id: comment.id,
    author: toUser(comment.author),
    createdAt: time(comment.createdAt),
    ...(threadId ? { threadId } : {}),
    mentionsViewer: mentions(comment.body, context.viewer.login),
  });
  const comments = [
    ...pullRequest.comments.nodes.map((comment) => toComment(comment)),
    ...pullRequest.reviewThreads.nodes.flatMap((thread) =>
      thread.comments.nodes.map((comment) => toComment(comment, thread.id)),
    ),
  ].sort((left, right) => left.createdAt - right.createdAt);

  const repositoryIdentity = toRepositoryIdentity(pullRequest);
  // A fork Ajour can't name, such as a deleted one: its branch isn't the
  // repository's branch of that name, and Deck can neither stack on it nor
  // fetch it (les-cabochons/ajour#788).
  const headKnown = !pullRequest.isCrossRepository || !!repositoryIdentity?.source;
  const lastPush = pullRequest.timelineItems.nodes[0];
  const lastPushedAt = lastPush
    ? time(lastPush.__typename === "PullRequestCommit" ? lastPush.commit.committedDate : lastPush.createdAt)
    : time(pullRequest.createdAt);

  return {
    id: pullRequest.id,
    repository: pullRequest.repository.nameWithOwner,
    number: pullRequest.number,
    url: pullRequest.url,
    title: pullRequest.title,
    author,
    state: pullRequest.state === "OPEN" ? "open" : pullRequest.state === "MERGED" ? "merged" : "closed",
    draft: pullRequest.isDraft,
    createdAt: time(pullRequest.createdAt),
    updatedAt: time(pullRequest.updatedAt),
    ...(pullRequest.closedAt ? { closedAt: time(pullRequest.closedAt) } : {}),
    viewerIsAuthor: author.login.toLowerCase() === viewerLogin,
    headSha: pullRequest.headRefOid,
    ...(pullRequest.baseRefName ? { baseRef: pullRequest.baseRefName.slice(0, 400) } : {}),
    ...(pullRequest.headRefName && headKnown ? { headRef: pullRequest.headRefName.slice(0, 400) } : {}),
    // Deck compares it with the head of the layer below in a stack (les-cabochons/ajour#788).
    ...(pullRequest.baseRefOid ? { baseSha: pullRequest.baseRefOid } : {}),
    ...(repositoryIdentity ? { repositoryIdentity } : {}),
    lastPushedAt,
    reviewRequests,
    reviewRequestEvents: (pullRequest.reviewRequestTimeline?.nodes ?? []).flatMap((event) => {
      const reviewer = event.requestedReviewer;
      if (!reviewer) return [];
      const includesViewer = reviewer.__typename === "Team"
        ? context.includeTeamRequests && (context.viewerTeams?.has(`${reviewer.organization.login}/${reviewer.slug}`.toLowerCase()) ??
            reviewRequests.some((request) => request.kind === "team" && request.includesViewer && request.name.toLowerCase() === `${reviewer.organization.login}/${reviewer.slug}`.toLowerCase()))
        : reviewer.login.toLowerCase() === viewerLogin;
      return [{ id: event.id, createdAt: time(event.createdAt), author: toUser(event.actor), includesViewer }];
    }),
    reviews,
    comments,
    checks: checkState(pullRequest.commits.nodes[0]?.commit.statusCheckRollup?.state),
    mergeability:
      pullRequest.mergeable === "MERGEABLE"
        ? "mergeable"
        : pullRequest.mergeable === "CONFLICTING"
          ? "conflicting"
          : "unknown",
    approvals: toApprovals(pullRequest),
    // Deck lists, searches and filters by them.
    ...(pullRequest.labels ? { labels: toLabels(pullRequest.labels.nodes) } : {}),
    ...(pullRequest.additions !== undefined && pullRequest.deletions !== undefined
      ? { additions: pullRequest.additions, deletions: pullRequest.deletions }
      : {}),
    // Deck tells a pull request set to merge on its own: auto-merge or the merge queue.
    ...(pullRequest.autoMergeRequest !== undefined || pullRequest.mergeQueueEntry !== undefined
      ? { merging: Boolean(pullRequest.autoMergeRequest || pullRequest.mergeQueueEntry) }
      : {}),
  };
}

/**
 * GitHub's labels on a pull request or an issue, trimmed to what Ajour
 * accepts: 100 names of 200 characters, six-digit colors.
 */
export function toLabels(nodes: { name: string; color: string }[]) {
  return nodes.flatMap((label) => {
    const name = label.name.trim().slice(0, 200);
    if (!name) return [];
    return [{ name, ...(/^[0-9a-f]{6}$/i.test(label.color) ? { color: label.color.toLowerCase() } : {}) }];
  }).slice(0, 100);
}

export async function fetchViewer(client: GitHubClient) {
  const data = await client.query<{ viewer: GitHubActor }>(VIEWER_QUERY);
  return toUser(data.viewer);
}

export interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}
interface TeamsPage {
  nodes: { slug: string }[];
  pageInfo: PageInfo;
}

export function nextCursor(page: PageInfo, previous: string | null) {
  if (!page.hasNextPage) return null;
  if (!page.endCursor || page.endCursor === previous)
    throw new Error("GitHub returned an incomplete pagination cursor.");
  return page.endCursor;
}

async function fetchViewerTeams(client: GitHubClient, login: string): Promise<Set<string>> {
  const memberships = new Set<string>();
  try {
    let after: string | null = null;
    do {
      const data: {
        viewer: { organizations: { nodes: { login: string; teams: TeamsPage }[]; pageInfo: PageInfo } };
      } = await client.query(TEAMS_QUERY, { login, after });
      for (const organization of data.viewer.organizations.nodes) {
        let teams = organization.teams;
        let teamAfter: string | null = null;
        while (true) {
          for (const team of teams.nodes) memberships.add(`${organization.login}/${team.slug}`.toLowerCase());
          teamAfter = nextCursor(teams.pageInfo, teamAfter);
          if (!teamAfter) break;
          const next = await client.query<{ organization: { teams: TeamsPage } | null }>(
            ORGANIZATION_TEAMS_QUERY,
            { organization: organization.login, login, after: teamAfter },
          );
          if (!next.organization) throw new Error("GitHub could not read an organization.");
          teams = next.organization.teams;
        }
      }
      after = nextCursor(data.viewer.organizations.pageInfo, after);
    } while (after);
    return memberships;
  } catch {
    throw new Error(
      "GitHub could not verify team membership. Grant organization members read access (read:org for classic tokens), or turn off Include team review requests.",
    );
  }
}

async function search(client: GitHubClient, query: string) {
  const pullRequests: GitHubPullRequest[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
    const data: {
      search: {
        issueCount: number;
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: (GitHubPullRequest | Record<string, never>)[];
      };
    } = await client.query(SEARCH_QUERY, { q: query, after });
    if (data.search.issueCount > MAX_SEARCH_RESULTS)
      throw new Error(
        "GitHub search exceeds its 1,000-result limit. The sync was not applied; reduce the number of matching open pull requests.",
      );
    pullRequests.push(...data.search.nodes.filter((node): node is GitHubPullRequest => "id" in node));
    after = nextCursor(data.search.pageInfo, after);
    if (!after) return pullRequests;
  }
  throw new Error(
    "GitHub search still has more results at its 1,000-result limit. The sync was not applied.",
  );
}

async function fetchTracked(client: GitHubClient, refs: CodeHostPullRequestRef[]) {
  const pullRequests: GitHubPullRequest[] = [];
  for (let start = 0; start < refs.length; start += TRACKED_BATCH_SIZE) {
    const batch = refs.slice(start, start + TRACKED_BATCH_SIZE);
    const variables: Record<string, unknown> = {};
    const declarations: string[] = [];
    const selections = batch.map((ref, index) => {
      const [owner, name] = splitRepository(ref.repository);
      variables[`o${index}`] = owner;
      variables[`r${index}`] = name;
      variables[`n${index}`] = ref.number;
      declarations.push(`$o${index}: String!`, `$r${index}: String!`, `$n${index}: Int!`);
      return `p${index}: repository(owner: $o${index}, name: $r${index}) {
        pullRequest(number: $n${index}) { ${PULL_REQUEST_FIELDS} }
      }`;
    });
    let data: Record<string, { pullRequest: GitHubPullRequest | null } | null>;
    try {
      data = await client.query(`query(${declarations.join(", ")}) { ${selections.join("\n")} }`, variables);
    } catch {
      // A repository the token can no longer see fails the whole batch.
      // Retry one at a time so the others still report.
      if (batch.length === 1) {
        continue;
      }
      pullRequests.push(...(await fetchTrackedOneByOne(client, batch)));
      continue;
    }
    for (const entry of Object.values(data)) {
      if (entry?.pullRequest) {
        pullRequests.push(entry.pullRequest);
      }
    }
  }
  return pullRequests;
}

async function fetchTrackedOneByOne(client: GitHubClient, refs: CodeHostPullRequestRef[]) {
  const pullRequests: GitHubPullRequest[] = [];
  for (const ref of refs) {
    pullRequests.push(...(await fetchTracked(client, [ref])));
  }
  return pullRequests;
}

function refKey(repository: string, number: number) {
  return `${repository.toLowerCase()}#${number}`;
}

/**
 * Open pull requests that pass the connection's filters, plus every tracked
 * pull request that closed, so Ajour sees it close. A tracked pull request
 * missing from the result is out of the filters or out of reach.
 */
export async function syncPullRequests(
  config: GitHubConfig,
  tracked: CodeHostPullRequestRef[],
): Promise<CodeHostSyncResult> {
  const client = new GitHubClient(config.connectionId);
  const viewer = await fetchViewer(client);
  const viewerTeams = config.includeTeamRequests
    ? await fetchViewerTeams(client, viewer.login)
    : new Set<string>();

  const base = "is:pr is:open archived:false";
  const requestedQuery = config.includeTeamRequests ? "review-requested:@me" : "user-review-requested:@me";
  const [authored, requested, reviewed] = await Promise.all([
    search(client, `${base} author:@me`),
    search(client, `${base} ${requestedQuery}`),
    search(client, `${base} reviewed-by:@me -author:@me`),
  ]);

  const found = new Map<string, GitHubPullRequest>();
  for (const pullRequest of [...authored, ...requested, ...reviewed]) {
    found.set(refKey(pullRequest.repository.nameWithOwner, pullRequest.number), pullRequest);
  }
  const missing = tracked.filter((ref) => !found.has(refKey(ref.repository, ref.number)));
  for (const pullRequest of await fetchTracked(client, missing)) {
    found.set(refKey(pullRequest.repository.nameWithOwner, pullRequest.number), pullRequest);
  }

  const context: MappingContext = {
    viewer,
    viewerTeams,
    includeTeamRequests: config.includeTeamRequests,
  };
  const selected = Array.from(found.values())
    .filter(
      (pullRequest) =>
        pullRequest.state !== "OPEN" ||
        (repositoryInScope(config, pullRequest.repository.nameWithOwner) &&
          !(config.hideDrafts && pullRequest.isDraft)),
    );
  const pullRequests: CodeHostPullRequestFacts[] = [];
  // Only reviewer items with outstanding changes need push attribution. Bound concurrency.
  for (let start = 0; start < selected.length; start += 4) {
    pullRequests.push(...await Promise.all(selected.slice(start, start + 4).map(async (pullRequest) => {
      const facts = toPullRequestFacts(pullRequest, context);
      const latestReview = facts.reviews.filter((review) => review.author.login.toLowerCase() === viewer.login.toLowerCase() && review.verdict !== "dismissed")
        .sort((a, b) => b.submittedAt - a.submittedAt)[0];
      if (facts.state === "open" && !facts.viewerIsAuthor && latestReview?.verdict === "changes_requested" && pullRequest.headRepository) {
        const push = await client.latestPush(pullRequest.headRepository.nameWithOwner, pullRequest.headRefName, facts.headSha);
        if (push) return { ...facts, lastPushedAt: push.at, lastPushActor: push.actor };
      }
      return facts;
    })));
  }

  if (pullRequests.length > MAX_SEARCH_RESULTS)
    throw new Error(
      "The combined pull request list exceeds Ajour's 1,000-item limit. Narrow the connection's repository scope.",
    );
  return { viewer, instanceUrl: config.hostUrl, pullRequests };
}
