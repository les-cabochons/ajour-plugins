import { repositoryInScope, type GitHubConfig } from "./config.ts";
import type {
  ConnectorPerson,
  ConnectorContextItem,
  ConnectorImportCandidateInput,
  ConnectorPluginConnection,
  ConnectorPluginSyncResult,
  ConnectorSettleState,
  ConnectorSettleWriteRequest,
  ConnectorSettleWriteResult,
  ConnectorSyncWorkItem,
} from "./contract.ts";
import { blockerWriteError, planBlockers, writeBlockers } from "./blockers.ts";
import { describeIssueBody } from "./description.ts";
import {
  GitHubClient,
  nextCursor,
  splitRepository,
  toLabels,
  UnconfirmedWriteError,
  type GraphQLError,
  type PageInfo,
} from "./github.ts";
import { anySpecRule, isSpec, rulesFor, specLabels, specTypes, type SpecFacts, type SpecTrees } from "./spec-trees.ts";

const SEARCH_PAGE_SIZE = 50;
const CHANGED_PAGE_SIZE = 100;
/**
 * How many pages of changed issues a check lists before it gives up: GitHub
 * still having more fails the check rather than report part of the list, and
 * the next full sync reads them.
 */
const MAX_CHANGED_PAGES = 100;
const MAX_SEARCH_RESULTS = 1000;
const MAX_SEARCH_PAGES = MAX_SEARCH_RESULTS / SEARCH_PAGE_SIZE;
const TRACKED_BATCH_SIZE = 20;
/**
 * About how many sub-issues one query of a spec tree reads, with their
 * bodies: parents go together while their sub-issues add up to this, and a
 * parent with more goes alone. GitHub allows 100 sub-issues per issue.
 */
const TREE_BATCH_ISSUES = 100;
/** At most how many issues one query of a spec tree reads the sub-issues of. */
const TREE_BATCH_IDS = 40;
/**
 * How many nodes one query of a spec tree may ask for. GitHub refuses a
 * query that could ask for more than 500,000, counted from its `first:`
 * values; this leaves a margin.
 */
const TREE_QUERY_NODES = 400_000;
/**
 * How many labels a read of an issue takes, whichever read it is, so an
 * item and a spec rule see the same labels however the issue came. Pull
 * requests take as many. A label past them is left out, as GitHub's own
 * lists cut long label lists short.
 */
const ISSUE_LABELS = 20;
/** GitHub assigns an issue to ten people at most, so this reads them all. */
const ISSUE_ASSIGNEES = 10;
/**
 * How many blockers a sync's read of an issue takes (les-cabochons/ajour#1080).
 * An issue with more gets the rest in one batched read after; GitHub allows
 * 50 blockers per issue.
 */
const BLOCKERS_PAGE = 20;
/** The most blockers the read of the rest takes, GitHub's page limit. */
const MAX_BLOCKERS = 100;
/**
 * How many issues of the spec trees one sync may return: the open ones and
 * the closed ones Ajour tracks. Past it the sync fails rather than return
 * part of a tree, which Ajour would read as items that left the tree and
 * archive.
 */
const MAX_TREE_ISSUES = 2000;
/**
 * How many issues of the spec trees one sync may read, closed ones
 * included. Closed sub-issues are read to find their open ones, so specs
 * whose finished work runs to thousands of issues still sync. Five times
 * the issues returned keeps the reads to about a hundred queries, well
 * inside GitHub's hourly rate limit, and a tree past it is not one a person
 * works through.
 */
const MAX_TREE_READS = 10_000;
/** Scope qualifiers per search for the user's specs; more scopes split over several searches. */
const SCOPES_PER_SEARCH = 20;
/** GitHub nests sub-issues 8 levels deep; a walk up to a spec stops past this. */
const MAX_ANCESTOR_DEPTH = 10;
const MAX_NOTE_LENGTH = 4000;

/**
 * Ajour measures a sync result with v8's serializer and refuses one over
 * 8 MiB (`MAX_PLUGIN_RESULT_BYTES`), failing the whole sync. Context items
 * fill at most a quarter of that, and never take the result past three
 * quarters, so a sync never fails because of them.
 */
const RESULT_LIMIT_BYTES = 8 * 1024 * 1024;
const CONTEXT_BUDGET_BYTES = RESULT_LIMIT_BYTES / 4;
const RESULT_BUDGET_BYTES = (RESULT_LIMIT_BYTES * 3) / 4;

const OPEN = "Open";
const CLOSED = "Closed";
const CLOSED_NOT_PLANNED = "Closed as not planned";

/** The states a settle can move an issue to. GitHub issues have no priority. */
export const ISSUE_SETTLE_STATES: ConnectorSettleState[] = [
  { name: OPEN, category: "Open", done: false },
  { name: CLOSED, category: "Closed", done: true },
  { name: CLOSED_NOT_PLANNED, category: "Closed", done: true },
];

/**
 * The assignees to remove and add (ajour#1082), looked up before anything
 * is written. The settle replaces only the assignee Ajour shows, the first
 * of `assigneesOf`, and keeps the others: null removes that one alone.
 * Undefined when it already shows that user, or no one for null.
 */
async function resolveAssignees(
  client: GitHubClient,
  issue: GitHubIssue,
  login: string | null,
  viewerLogin: string | undefined,
) {
  const [shown, ...others] = assigneesOf(issue, viewerLogin);
  if (login === null ? shown === undefined : shown !== undefined && sameLogin(shown.login, login)) return undefined;
  const remove = shown?.id ? [shown.id] : [];
  if (login === null || others.some((other) => sameLogin(other.login, login))) return { remove, add: [] };
  const user = (await client.query<{ user: { id: string } | null }>(USER_QUERY, { login })).user;
  if (!user) throw new Error(`GitHub has no user "${login}".`);
  return { remove, add: [user.id] };
}

/**
 * Removes then adds assignees in one GraphQL document: GitHub runs its
 * mutations in order, and an issue holds at most ten assignees.
 */
async function writeAssignees(client: GitHubClient, issue: GitHubIssue, { remove, add }: { remove: string[]; add: string[] }) {
  await settleMutation(
    { refused: "GitHub could not assign the issue", unconfirmed: "GitHub may have changed the issue's assignees" },
    async () =>
      answered(
        await client.mutation<Record<string, unknown>>(
          changesMutation([
            remove.length ? "remove: removeAssigneesFromAssignable(input: { assignableId: $id, assigneeIds: $remove })" : "",
            add.length ? "add: addAssigneesToAssignable(input: { assignableId: $id, assigneeIds: $add })" : "",
          ]),
          { id: issue.id, ...(remove.length ? { remove } : {}), ...(add.length ? { add } : {}) },
        ),
        [...(remove.length ? ["remove"] : []), ...(add.length ? ["add"] : [])],
      ),
  );
}

/**
 * Runs one of a settle's mutations, by the rule `GitHubClient.mutation`
 * writes down. GitHub's own refusal changed nothing: its error keeps
 * `refused` and the token hint. Any other failure may follow a change
 * GitHub made: it stays an `UnconfirmedWriteError`, with `unconfirmed`, so
 * Ajour never reads it as nothing changed (ajour#1093).
 */
async function settleMutation<T>(words: { refused: string; unconfirmed: string }, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Unknown error";
    if (error instanceof UnconfirmedWriteError) {
      throw new UnconfirmedWriteError(`${words.unconfirmed}. ${detail}`, { cause: error });
    }
    throw new Error(`${words.refused}. The token needs write access to issues. ${detail}`);
  }
}

/**
 * The fields a mutation's answer names, each one a field the mutation set:
 * an answer without one confirms nothing.
 */
function answered<T extends Record<string, unknown>>(data: T, fields: readonly string[]): T {
  for (const field of fields) {
    const value = data[field];
    if (typeof value !== "object" || value === null) {
      throw new UnconfirmedWriteError("GitHub's answer doesn't name the issue.");
    }
  }
  return data;
}

/** The issue a rename, reopen or close answered with, or an `UnconfirmedWriteError`. */
function answeredIssue(issue: GitHubIssue | null | undefined): GitHubIssue {
  if (!issue || typeof issue.id !== "string") {
    throw new UnconfirmedWriteError("GitHub's answer doesn't name the issue.");
  }
  return issue;
}

/**
 * The ids of the labels to add and remove by name (ajour#1082), looked up
 * before anything is written. The issue's own labels answer first: one it
 * already has isn't added, one it doesn't have isn't removed, and one to
 * remove comes with its id. Only the labels left to add are looked up in
 * the repository: one it doesn't have refuses the whole settle. Undefined
 * when nothing is left to write.
 */
async function resolveLabels(
  client: GitHubClient,
  ref: IssueRef,
  issue: GitHubIssue,
  add: readonly string[],
  remove: readonly string[],
) {
  const own = issue.labels?.nodes ?? [];
  // Past the labels the read takes, the issue may have more than it shows.
  const whole = own.length < ISSUE_LABELS;
  const ownLabel = (name: string) => own.find((label) => sameLabel(label.name, name));
  const toAdd = add.filter((name) => !ownLabel(name));
  const removeIds = remove.flatMap((name) => ownLabel(name)?.id ?? []);
  const toLookUp = [...toAdd, ...(whole ? [] : remove.filter((name) => !ownLabel(name)))];
  if (toLookUp.length === 0 && removeIds.length === 0) return undefined;
  if (toLookUp.length === 0) return { addIds: [], removeIds };
  const [owner, name] = splitRepository(ref.repository);
  const variables: Record<string, unknown> = { owner, name };
  toLookUp.forEach((label, index) => (variables[`l${index}`] = label));
  const found = (
    await client.query<{ repository: Record<string, { id: string; name: string } | null> | null }>(
      labelsQuery(toLookUp.length),
      variables,
    )
  ).repository;
  const idOf = (label: string) => found?.[`l${toLookUp.indexOf(label)}`]?.id;
  const missing = toAdd.find((label) => !idOf(label));
  if (missing) {
    throw new Error(
      `${ref.repository} has no label "${missing}". Create it in GitHub, or turn off Hand back to the agent.`,
    );
  }
  return {
    addIds: toAdd.map((label) => idOf(label)!),
    removeIds: [...removeIds, ...toLookUp.slice(toAdd.length).flatMap((label) => idOf(label) ?? [])],
  };
}

/** Adds and removes labels in one GraphQL document. */
async function writeLabels(
  client: GitHubClient,
  issue: GitHubIssue,
  { addIds, removeIds }: { addIds: string[]; removeIds: string[] },
) {
  if (!addIds.length && !removeIds.length) return;
  await settleMutation(
    { refused: "GitHub could not change the issue's labels", unconfirmed: "GitHub may have changed the issue's labels" },
    async () =>
      answered(
        await client.mutation<Record<string, unknown>>(
          changesMutation([
            addIds.length ? "add: addLabelsToLabelable(input: { labelableId: $id, labelIds: $add })" : "",
            removeIds.length ? "remove: removeLabelsFromLabelable(input: { labelableId: $id, labelIds: $remove })" : "",
          ]),
          { id: issue.id, ...(addIds.length ? { add: addIds } : {}), ...(removeIds.length ? { remove: removeIds } : {}) },
        ),
        [...(addIds.length ? ["add"] : []), ...(removeIds.length ? ["remove"] : [])],
      ),
  );
}

/** A mutation of an issue by `$id`, with an `$add` and a `$remove` list for the fields that use them. */
function changesMutation(fields: string[]) {
  const used = fields.filter(Boolean);
  const lists = (["add", "remove"] as const).filter((list) => used.some((field) => field.includes(`$${list}`)));
  return `mutation($id: ID!${lists.map((list) => `, $${list}: [ID!]!`).join("")}) {
  ${used.map((field) => `${field} { clientMutationId }`).join("\n  ")}
}`;
}

/** GitHub logins and label names compare without case. */
function sameLogin(left: string, right: string) {
  return left.toLowerCase() === right.toLowerCase();
}
const sameLabel = sameLogin;

interface GitHubUser {
  id?: string;
  login: string;
  name?: string | null;
}

interface GitHubIssue {
  id: string;
  number: number;
  url: string;
  title: string;
  body: string;
  state: "OPEN" | "CLOSED";
  stateReason: "COMPLETED" | "NOT_PLANNED" | "REOPENED" | "DUPLICATE" | null;
  repository: { nameWithOwner: string };
  /** At most `ISSUE_ASSIGNEES`; the id only where a write needs it. */
  assignees: { nodes: GitHubUser[] };
  labels?: { nodes: { id?: string; name: string; color: string }[] };
  /** Null when the repository has no issue types. */
  issueType?: { name: string } | null;
  parent?: RelatedIssue | null;
  /** How many sub-issues it has, closed ones included. */
  subIssuesSummary?: { total: number } | null;
  /** The issues that block it: read only while a process profile is on. */
  blockedBy?: BlockerPage;
  /** How many of them are open, those the token can't see included. */
  issueDependenciesSummary?: { blockedBy: number } | null;
}

/**
 * A page of an issue's blockers. A blocker the token can't see comes back
 * as null, though `totalCount` counts it.
 */
interface BlockerPage {
  totalCount: number;
  nodes: (BlockerIssue | null)[];
}

/** A blocker as a sync reads it: what a context item needs, no nested list. */
type BlockerIssue = Pick<GitHubIssue, "number" | "url" | "title" | "state" | "stateReason" | "repository" | "issueType">;

/** A parent or sub-issue of a synced issue: what a context item needs. */
interface RelatedIssue
  extends Pick<
    GitHubIssue,
    "number" | "url" | "title" | "state" | "stateReason" | "repository" | "assignees" | "issueType"
  > {
  /** Only read on a parent. */
  parent?: { url: string } | null;
}

const ISSUE_FIELDS = `
  id number url title body state stateReason
  repository { nameWithOwner }
  assignees(first: ${ISSUE_ASSIGNEES}) { nodes { id login name } }
  labels(first: ${ISSUE_LABELS}) { nodes { id name color } }
`;

const RELATED_FIELDS = `
  number url title state stateReason
  repository { nameWithOwner }
  assignees(first: 1) { nodes { login name } }
`;

/**
 * A blocker's fields hold no list of their own, so a query's node count stays
 * the sum of its `first:` values (see `nodesPerSubIssue`).
 */
function blockerFields(features: IssueFeatures) {
  return `number url title state stateReason repository { nameWithOwner } ${typeField(features)}`;
}

/**
 * What the connection's GitHub knows of issues. GitHub Enterprise Server
 * gained issue types and sub-issues in later versions, each on its own: a
 * server without types types every issue "Issue", and one without
 * sub-issues syncs flat.
 */
interface IssueFeatures {
  types: boolean;
  subIssues: boolean;
  /** Issue dependencies: `blockedBy` (les-cabochons/ajour#1080). */
  dependencies: boolean;
  /** `issueDependenciesSummary`, which counts the open blockers. */
  dependencySummary: boolean;
}

/** What one read asks for: the server's features, and whether it reads blockers. */
interface IssueRead extends IssueFeatures {
  /** Set only while a process profile is on and the server has dependencies. */
  blockers?: boolean;
}

/** A read of the connection's issues, with their blockers when `blockers` asks. */
function readOf(features: IssueFeatures, blockers: boolean): IssueRead {
  return { ...features, blockers: blockers && features.dependencies };
}

/**
 * What each connection's server turned out to lack, found out on its first
 * sync after the plugin starts.
 */
const featuresByConnection = new Map<string, IssueFeatures>();

const ALL_FEATURES: IssueFeatures = { types: true, subIssues: true, dependencies: true, dependencySummary: true };

function typeField(features: IssueFeatures) {
  return features.types ? "issueType { name }" : "";
}

/**
 * An issue as a sync reads it: with its type, its parent and how many
 * sub-issues it has, where the server has them.
 */
function syncFields(features: IssueRead) {
  return `${ISSUE_FIELDS}
  ${typeField(features)}
  ${features.subIssues ? `parent { ${relatedFields(features)} parent { url } } subIssuesSummary { total }` : ""}
  ${features.blockers ? `blockedBy(first: ${BLOCKERS_PAGE}) { totalCount nodes { ${blockerFields(features)} } }` : ""}
  ${features.blockers && features.dependencySummary ? "issueDependenciesSummary { blockedBy }" : ""}
`;
}

function relatedFields(features: IssueFeatures) {
  return `${RELATED_FIELDS} ${typeField(features)}`;
}

function searchQuery(features: IssueRead) {
  return `query($q: String!, $after: String) {
  viewer { login name }
  search(type: ISSUE, query: $q, first: ${SEARCH_PAGE_SIZE}, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on Issue { ${syncFields(features)} } }
  }
}`;
}

/**
 * The features a GraphQL error says the server lacks, or null when the
 * error is about something else. It reads GitHub's validation message,
 * "Field 'issueType' doesn't exist on type 'Issue'", the same on GitHub.com
 * and Enterprise Server: a server that words it otherwise fails the sync
 * with its message rather than syncing flat.
 */
function featuresWithout(features: IssueFeatures, error: unknown): IssueFeatures | null {
  const message = error instanceof Error ? error.message : "";
  const missing = new Set(
    [...message.matchAll(/Field '(\w+)' doesn't exist on type 'Issue'/g)].map((match) => match[1]),
  );
  const next: IssueFeatures = {
    types: features.types && !missing.has("issueType"),
    subIssues:
      features.subIssues && !["parent", "subIssues", "subIssuesSummary"].some((field) => missing.has(field)),
    dependencies: features.dependencies && !missing.has("blockedBy"),
    dependencySummary: features.dependencySummary && !missing.has("issueDependenciesSummary"),
  };
  return next.types === features.types &&
    next.subIssues === features.subIssues &&
    next.dependencies === features.dependencies &&
    next.dependencySummary === features.dependencySummary
    ? null
    : next;
}

/**
 * The sub-issues of the issues that have some, read apart so a sync without
 * them pays nothing. GitHub allows 100 sub-issues per issue, so one page
 * holds them all.
 */
function subIssuesQuery(features: IssueFeatures) {
  return `query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Issue { id subIssues(first: 100) { nodes { ${relatedFields(features)} } } } }
}`;
}

const ISSUE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) { issue(number: $number) { ${ISSUE_FIELDS} } }
}`;

const CLOSE_MUTATION = `mutation($id: ID!, $reason: IssueClosedStateReason!) {
  closeIssue(input: { issueId: $id, stateReason: $reason }) { issue { ${ISSUE_FIELDS} } }
}`;

const RENAME_MUTATION = `mutation($id: ID!, $title: String!) {
  updateIssue(input: { id: $id, title: $title }) { issue { ${ISSUE_FIELDS} } }
}`;

const USER_QUERY = `query($login: String!) { user(login: $login) { id } }`;

/** Each label's id in a repository, by name, one alias per label. */
function labelsQuery(count: number) {
  const declared = Array.from({ length: count }, (_, index) => `, $l${index}: String!`).join("");
  const selected = Array.from({ length: count }, (_, index) => `l${index}: label(name: $l${index}) { id name }`).join(" ");
  return `query($owner: String!, $name: String!${declared}) { repository(owner: $owner, name: $name) { ${selected} } }`;
}

const REOPEN_MUTATION = `mutation($id: ID!) {
  reopenIssue(input: { issueId: $id }) { issue { ${ISSUE_FIELDS} } }
}`;

export interface IssueRef {
  repository: string;
  number: number;
}

/** Reads an issue URL of the connection's GitHub instance. */
export function parseIssueUrl(config: GitHubConfig, sourceId: string): IssueRef | null {
  let url: URL;
  try {
    url = new URL(sourceId);
  } catch {
    return null;
  }
  if (url.origin !== config.hostUrl) return null;
  const match = /^\/([^/]+)\/([^/]+)\/issues\/(\d+)\/?$/.exec(url.pathname);
  if (!match) return null;
  return { repository: `${match[1]}/${match[2]}`, number: Number(match[3]) };
}

function stateOf(issue: Pick<GitHubIssue, "state" | "stateReason">) {
  if (issue.state === "OPEN") return { state: OPEN, stateCategory: "Open", stateDone: false };
  return {
    state: issue.stateReason === "NOT_PLANNED" ? CLOSED_NOT_PLANNED : CLOSED,
    stateCategory: "Closed",
    stateDone: true,
  };
}

/** The issue's type, or "Issue" when its repository has none. */
function typeOf(issue: Pick<GitHubIssue, "issueType">) {
  return clamp(issue.issueType?.name ?? "", 120) || "Issue";
}

/**
 * The issue's assignees, the user first when they are one of them: Ajour
 * shows the first as the item's assignee, and a settle replaces that one
 * (ajour#1082). Without the user's login, GitHub's order.
 */
function assigneesOf(issue: Pick<GitHubIssue, "assignees">, viewerLogin: string | undefined): GitHubUser[] {
  const nodes = issue.assignees.nodes;
  const index = viewerLogin ? nodes.findIndex((node) => sameLogin(node.login, viewerLogin)) : -1;
  return index > 0 ? [nodes[index]!, ...nodes.slice(0, index), ...nodes.slice(index + 1)] : nodes;
}

/** The users a sync read answered with, by the client that read them. */
const viewerByClient = new WeakMap<GitHubClient, string>();

function rememberViewer(client: GitHubClient, viewer: { login: string } | null | undefined) {
  if (viewer?.login) viewerByClient.set(client, viewer.login);
}

/** A GitHub user as Ajour's person: the login, and the name GitHub shows. */
export function personOf(user: { login: string; name?: string | null }): ConnectorPerson {
  return { id: user.login, displayName: user.name?.trim() || user.login };
}

/** The first assignee's display name, or their login when they have none. */
function ownerOf(issue: Partial<Pick<GitHubIssue, "assignees">>, viewerLogin?: string) {
  const first = issue.assignees ? assigneesOf({ assignees: issue.assignees }, viewerLogin)[0] : undefined;
  if (!first) return undefined;
  return clamp(first.name?.trim() || first.login, 240) || undefined;
}

/**
 * The most an issue's `owner/repo#n` or its repository's name takes, as
 * Ajour's sync schemas allow (ajour#1091). GitHub's longest name, 140
 * characters, fits whole: a cut one names no issue and no repository.
 */
const MAX_REFERENCE_LENGTH = 400;

function clamp(value: string, max: number) {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 3).trimEnd()}...`;
}

export function toCandidate(
  connection: Pick<ConnectorPluginConnection, "id" | "label" | "tenantLabel">,
  issue: GitHubIssue,
  viewerLogin?: string,
): ConnectorImportCandidateInput {
  const repository = issue.repository.nameWithOwner;
  const note = clamp(issue.body ?? "", MAX_NOTE_LENGTH);
  const owner = ownerOf(issue, viewerLogin);
  const [assignee, ...otherAssignees] = assigneesOf(issue, viewerLogin).map(personOf);
  const { state, stateCategory, stateDone } = stateOf(issue);
  return {
    source: "github",
    connectionId: connection.id,
    connectionLabel: connection.label,
    tenantLabel: connection.tenantLabel,
    sourceId: issue.url,
    externalId: clamp(`${repository}#${issue.number}`, MAX_REFERENCE_LENGTH),
    sourceUrl: issue.url,
    title: clamp(issue.title, 240) || `#${issue.number}`,
    ...(note ? { note } : {}),
    description: describeIssueBody(issue.body),
    projectName: clamp(repository, MAX_REFERENCE_LENGTH),
    workItemType: typeOf(issue),
    state,
    stateCategory,
    stateDone,
    ...(owner ? { assignedTo: owner } : {}),
    assignee: assignee ?? null,
    otherAssignees,
    ...(issue.parent ? { parentSourceId: issue.parent.url } : {}),
    labels: toLabels(issue.labels?.nodes ?? []),
    // Only a read that asked for blockers sends them: without, Ajour keeps
    // the links it has.
    ...(issue.blockedBy
      ? { blockedBy: blockerIds(issue.url, issue.blockedBy, issue.issueDependenciesSummary?.blockedBy) }
      : {}),
    // Flat values for an Ajour that still reads them. A closed issue stays
    // selectable: Ajour archives done items and never stages them, and one
    // with source items reads a not-selectable candidate as a context item.
    depth: 0,
    selectable: true,
    selected: !stateDone,
    childCount: 0,
  };
}

/**
 * An issue's blockers as source ids: the URLs of those the token can see,
 * then one id per blocker it can't, which GitHub counts in `totalCount` but
 * leaves out, such as an issue in a private repository. Ajour finds no item
 * for those and counts them as open, so the issue still waits. With `open`,
 * GitHub's count of the open blockers, and every blocker the token can see
 * read, only the open ones it can't see are named: a closed one would hold
 * the issue forever.
 */
function blockerIds(issueUrl: string, page: BlockerPage, open?: number) {
  const seen = [...new Set(page.nodes.flatMap((blocker) => (blocker ? [blocker.url] : [])))];
  const gap = Math.max(0, Math.min(page.totalCount, MAX_BLOCKERS) - seen.length);
  const openSeen = new Set(page.nodes.flatMap((blocker) => (blocker?.state === "OPEN" ? [blocker.url] : []))).size;
  const hidden =
    open !== undefined && page.totalCount <= MAX_BLOCKERS ? Math.min(gap, Math.max(0, open - openSeen)) : gap;
  const unseen = Array.from({ length: hidden }, (_, index) => `${issueUrl}#hidden-blocker-${index + 1}`);
  return [...seen, ...unseen].slice(0, MAX_BLOCKERS);
}

function toContextItem(
  issue: BlockerIssue & Partial<Pick<RelatedIssue, "assignees" | "parent">>,
  parentSourceId?: string,
): ConnectorContextItem {
  const { state, stateDone } = stateOf(issue);
  const owner = ownerOf(issue);
  const parent = parentSourceId ?? issue.parent?.url;
  return {
    sourceId: issue.url,
    externalId: clamp(`${issue.repository.nameWithOwner}#${issue.number}`, MAX_REFERENCE_LENGTH),
    sourceUrl: issue.url,
    title: clamp(issue.title, 240) || `#${issue.number}`,
    workItemType: typeOf(issue),
    state,
    stateDone,
    ...(owner ? { assignedTo: owner } : {}),
    ...(parent ? { parentSourceId: parent } : {}),
  };
}

/**
 * The sub-issues of each issue that has some, by issue id. Only a server
 * that answered `subIssuesSummary` gets here, and GitHub added it with
 * `subIssues`, so this query needs no fallback of its own.
 */
async function fetchSubIssues(client: GitHubClient, issues: GitHubIssue[], features: IssueFeatures) {
  const ids = issues.filter((issue) => (issue.subIssuesSummary?.total ?? 0) > 0).map((issue) => issue.id);
  const subIssues = new Map<string, RelatedIssue[]>();
  for (let start = 0; start < ids.length; start += TRACKED_BATCH_SIZE) {
    const data = await client.query<{
      nodes: ({ id: string; subIssues: { nodes: (RelatedIssue | null)[] } } | null)[];
    }>(subIssuesQuery(features), { ids: ids.slice(start, start + TRACKED_BATCH_SIZE) });
    for (const node of data.nodes) {
      // A sub-issue the token cannot see comes back as null.
      if (node?.subIssues) subIssues.set(node.id, node.subIssues.nodes.filter((child) => child !== null));
    }
  }
  return subIssues;
}

/**
 * About what v8's serializer writes for a plain value: its JSON, plus a byte
 * per character of each string with a character past Latin-1, which v8
 * writes at two bytes per character.
 */
function serializedBytes(value: unknown) {
  let wide = 0;
  const json = JSON.stringify(value, (_key, field: unknown) => {
    if (typeof field === "string" && /[^\u0000-\u00ff]/.test(field)) wide += field.length;
    return field;
  });
  return (json?.length ?? 0) + wide;
}

/**
 * Each candidate's parent and sub-issues that are not candidates themselves,
 * once each, up to `budget` bytes: the parents first, then the sub-issues.
 * A sub-issue left out still opens from its parent in GitHub.
 */
function contextItemsOf(issues: GitHubIssue[], subIssues: Map<string, RelatedIssue[]>, budget: number) {
  const seen = new Set(issues.map((issue) => issue.url));
  const items: ConnectorContextItem[] = [];
  const left = { parents: 0, subIssues: 0, blockers: 0 };
  let bytes = 0;
  const add = (item: ConnectorContextItem, kind: keyof typeof left) => {
    if (seen.has(item.sourceId)) return;
    seen.add(item.sourceId);
    const size = serializedBytes(item);
    if (bytes + size > budget) {
      left[kind] += 1;
      return;
    }
    bytes += size;
    items.push(item);
  };
  for (const issue of issues) {
    if (issue.parent) add(toContextItem(issue.parent), "parents");
  }
  for (const issue of issues) {
    for (const child of subIssues.get(issue.id) ?? []) add(toContextItem(child, issue.url), "subIssues");
  }
  // Last, the blockers: Ajour reads whether one outside the sync is done.
  for (const issue of issues) {
    for (const blocker of issue.blockedBy?.nodes ?? []) if (blocker) add(toContextItem(blocker), "blockers");
  }
  const leftOut = [
    left.subIssues ? `${left.subIssues} sub-issues` : "",
    left.parents ? `${left.parents} parent issues` : "",
    left.blockers ? `${left.blockers} blocking issues` : "",
  ].filter(Boolean);
  if (leftOut.length) {
    // A sync result has no place for a notice, so the plugin's log says it.
    console.warn(
      `The GitHub sync left out ${leftOut.join(" and ")} to stay within Ajour's result limit. ` +
        "They still open from their issues in GitHub.",
    );
  }
  return items;
}

interface SearchPage {
  /** The user, whose login is the assignee id (ajour#1082). */
  viewer?: { login: string; name?: string | null } | null;
  search: {
    issueCount: number;
    pageInfo: PageInfo;
    nodes: (GitHubIssue | Record<string, never>)[];
  };
}

/**
 * A search page, asking for the fields the connection's server has. The
 * first sync finds out which ones it lacks from GraphQL's refusal, and
 * remembers it for the connection.
 */
async function searchPage(client: GitHubClient, connectionId: string, after: string | null, blockers: boolean) {
  for (;;) {
    const features = readOf(featuresOf(connectionId), blockers);
    try {
      const page = await client.query<SearchPage>(searchQuery(features), {
        q: "is:issue is:open assignee:@me archived:false",
        after,
      });
      return { page, features };
    } catch (error) {
      const fewer = featuresWithout(features, error);
      if (!fewer) throw error;
      featuresByConnection.set(connectionId, fewer);
    }
  }
}

async function searchAssignedIssues(client: GitHubClient, connectionId: string, blockers: boolean) {
  const issues: GitHubIssue[] = [];
  let after: string | null = null;
  let viewer: SearchPage["viewer"];
  for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
    const { page: data, features } = await searchPage(client, connectionId, after, blockers);
    viewer ??= data.viewer;
    if (data.search.issueCount > MAX_SEARCH_RESULTS) {
      throw new Error(
        "More than 1,000 open issues are assigned to you, GitHub search's limit. The sync was not applied.",
      );
    }
    issues.push(...data.search.nodes.filter((node): node is GitHubIssue => "id" in node));
    after = nextCursor(data.search.pageInfo, after);
    if (!after) return { issues, features, viewer };
  }
  throw new Error("GitHub search still has more results at its 1,000-result limit. The sync was not applied.");
}

/**
 * How a read of issues treats one it can't read:
 * - `any`: a full sync's lookup of closed tracked issues skips it, whatever
 *   failed.
 * - `deleted`: a check skips only an issue that no longer exists in a
 *   repository it still reads (see `deletedIssue`), and any other failure
 *   fails it, so the check never counts a part of its list as the whole.
 * - `unseen`: a spec tree's read skips an issue, or a repository, the token
 *   can't see (null, NOT_FOUND, or FORBIDDEN, as when an organization turns
 *   on SAML or an IP allow list), and any other failure fails the sync, so a
 *   tree never drops out because GitHub failed to answer once.
 */
type SkipUnread = "any" | "deleted" | "unseen";

/** The issues `refs` name, read with the sync fields, skipping what `skip` allows. */
async function fetchIssues(
  client: GitHubClient,
  refs: IssueRef[],
  features: IssueRead,
  { skip = "any" }: { skip?: SkipUnread } = {},
) {
  const strict = skip !== "any";
  const issues: GitHubIssue[] = [];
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
      return `i${index}: repository(owner: $o${index}, name: $r${index}) { issue(number: $n${index}) { ${syncFields(features)} } }`;
    });
    const query = `query(${declarations.join(", ")}) { viewer { login } ${selections.join("\n")} }`;
    let data: Record<string, { issue: GitHubIssue | null } | null> & { viewer?: { login: string } | null };
    try {
      data = strict
        ? await client.queryAllowing<typeof data>(query, variables, (error, answer) =>
            skip === "deleted" ? deletedIssue(error, answer, batch.length) : unseenIssue(error, answer, batch.length),
          )
        : await client.query(query, variables);
    } catch (error) {
      if (strict) throw error;
      // A repository the token can no longer see fails the whole batch.
      // Retry one at a time so the others still report.
      if (batch.length > 1) {
        for (const ref of batch) issues.push(...(await fetchIssues(client, [ref], features)));
      }
      continue;
    }
    // A repository that answers null is gone, or the token lost access.
    if (skip === "deleted" && batch.some((_, index) => !data[`i${index}`]))
      throw new Error("GitHub no longer shows a repository of the changed issues.");
    rememberViewer(client, data.viewer);
    for (const [alias, entry] of Object.entries(data)) {
      if (alias !== "viewer" && entry && "issue" in entry && entry.issue) issues.push(entry.issue);
    }
  }
  return issues;
}

/**
 * Whether a batched read's error says only that one of its issues no longer
 * exists: NOT_FOUND on `i<n>.issue` for an alias of the batch, whose
 * repository answered and whose issue is null. An error on a repository,
 * inside an issue, or with no path is something else.
 */
function deletedIssue(
  error: GraphQLError,
  data: Record<string, { issue: GitHubIssue | null } | null>,
  batchSize: number,
) {
  const [alias, field, ...rest] = error.path ?? [];
  if (error.type !== "NOT_FOUND" || field !== "issue" || rest.length > 0) return false;
  const index = typeof alias === "string" ? /^i(\d+)$/.exec(alias)?.[1] : undefined;
  if (index === undefined || Number(index) >= batchSize) return false;
  const entry = data[alias as string];
  return entry !== null && entry !== undefined && entry.issue === null;
}

/**
 * Whether a batched read's error says only that the token can't see one of
 * its issues: NOT_FOUND or FORBIDDEN on `i<n>` (the repository) or
 * `i<n>.issue`, for an alias of the batch that answered null there.
 */
function unseenIssue(
  error: GraphQLError,
  data: Record<string, { issue: GitHubIssue | null } | null>,
  batchSize: number,
) {
  const [alias, field, ...rest] = error.path ?? [];
  if (error.type !== "NOT_FOUND" && error.type !== "FORBIDDEN") return false;
  if (rest.length > 0 || (field !== undefined && field !== "issue")) return false;
  const index = typeof alias === "string" ? /^i(\d+)$/.exec(alias)?.[1] : undefined;
  if (index === undefined || Number(index) >= batchSize) return false;
  const entry = data[alias as string];
  return field === undefined ? !entry : entry !== null && entry !== undefined && entry.issue === null;
}

/**
 * Open issues assigned to the viewer that pass the connection's filters, plus
 * every issue Ajour tracks that closed, so Ajour archives it; or, with
 * `changedSince`, only those that changed. GitHub issues have no estimates,
 * so there are no work item updates.
 */
export async function syncIssues(
  config: GitHubConfig,
  connection: Pick<ConnectorPluginConnection, "id" | "label" | "tenantLabel">,
  workItems: ConnectorSyncWorkItem[],
  options: { sourceIds?: string[]; changedSince?: string; specTrees?: SpecTrees } = {},
): Promise<ConnectorPluginSyncResult> {
  const client = new GitHubClient(config.connectionId);
  // A sync of named issues, such as a refresh or an upload of one item,
  // reads just them, and a check lists only the user's changed issues:
  // neither walks the spec trees, and Ajour archives nothing after either.
  // Blocking links matter only while a process profile is on, which is when
  // Ajour asks for spec trees; a check reads none, and Ajour keeps them.
  const blockers = options.specTrees !== undefined && !options.changedSince;
  const {
    candidates,
    subIssues: treeSubIssues,
    viewer,
  }: { candidates: GitHubIssue[]; subIssues: Map<string, RelatedIssue[]>; viewer?: SearchPage["viewer"] } =
    options.sourceIds
      ? { candidates: await fetchNamedIssues(client, config, options.sourceIds, blockers), subIssues: new Map() }
      : options.changedSince
        ? { candidates: await fetchChangedIssues(client, config, options.changedSince), subIssues: new Map() }
        : await fetchAssignedAndClosed(client, config, workItems, options.specTrees);
  const features = featuresOf(config.connectionId);
  await fetchRestOfBlockers(client, candidates, features);
  const viewerLogin = viewer?.login ?? viewerByClient.get(client);
  const items = candidates.map((issue) => toCandidate(connection, issue, viewerLogin));
  const itemBytes = serializedBytes(items);
  if (treeSubIssues.size > 0 && itemBytes > RESULT_BUDGET_BYTES) {
    throw new Error(
      "The spec trees hold more than Ajour can take in one sync. Turn off the process profile, or split the spec. The sync was not applied.",
    );
  }
  const budget = Math.max(0, Math.min(CONTEXT_BUDGET_BYTES, RESULT_BUDGET_BYTES - itemBytes));
  const subIssues = new Map([
    ...treeSubIssues,
    ...(await fetchSubIssues(
      client,
      candidates.filter((issue) => !treeSubIssues.has(issue.id)),
      features,
    )),
  ]);
  return {
    items,
    contextItems: contextItemsOf(candidates, subIssues, budget),
    workItemUpdates: [],
    // Only a full sync names the user, as its search reads it.
    ...(viewer ? { viewerAssignee: personOf(viewer) } : {}),
  };
}

/** Reads the rest of the blockers of each issue whose first page came full. */
function blockersQuery(features: IssueFeatures) {
  return `query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Issue { id blockedBy(first: ${MAX_BLOCKERS}) { totalCount nodes { ${blockerFields(features)} } } } }
}`;
}

/**
 * The rest of the blockers of the issues whose first page came full and
 * counts more, read in batches, and put in place of their first page. Most
 * issues have a few blockers or none, so this rarely makes a request.
 */
async function fetchRestOfBlockers(client: GitHubClient, issues: GitHubIssue[], features: IssueFeatures) {
  const more = issues.filter(
    // Past the first page, whatever the page held: GitHub leaves out the
    // blockers the token can't see, so a page can hold fewer than it asked.
    (issue) => issue.blockedBy && issue.blockedBy.totalCount > BLOCKERS_PAGE,
  );
  const byId = new Map(more.map((issue) => [issue.id, issue]));
  const ids = [...byId.keys()];
  for (let start = 0; start < ids.length; start += TRACKED_BATCH_SIZE) {
    const data = await client.query<{ nodes: ({ id: string; blockedBy: BlockerPage } | null)[] }>(
      blockersQuery(features),
      { ids: ids.slice(start, start + TRACKED_BATCH_SIZE) },
    );
    for (const node of data.nodes) {
      const issue = node && byId.get(node.id);
      if (issue && node.blockedBy) issue.blockedBy = node.blockedBy;
    }
  }
}

/** The features the connection's server turned out to have, as far as known. */
function featuresOf(connectionId: string) {
  return featuresByConnection.get(connectionId) ?? ALL_FEATURES;
}

/**
 * A full sync's issues: the open ones assigned to the viewer, the issues of
 * the spec trees in scope, and the tracked ones that closed. `subIssues`
 * holds the sub-issues the spec trees already read, by issue id.
 */
async function fetchAssignedAndClosed(
  client: GitHubClient,
  config: GitHubConfig,
  workItems: ConnectorSyncWorkItem[],
  specTrees: SpecTrees | undefined,
) {
  const { issues, features, viewer } = await searchAssignedIssues(client, config.connectionId, specTrees !== undefined);
  const assigned = issues.filter((issue) => repositoryInScope(config, issue.repository.nameWithOwner));
  const tracked = new Set(workItems.map((workItem) => workItem.sourceId));
  const trees = specTrees
    ? await fetchSpecTrees(client, config, assigned, specTrees, features, tracked)
    : { issues: [], subIssues: new Map<string, RelatedIssue[]>(), named: [], askedByName: new Set<string>() };
  const assignedUrls = new Set(assigned.map((issue) => issue.url));
  // A closed issue of a tree comes along only when Ajour tracks it, so Ajour
  // archives it as done; the others stay out, as closed issues do.
  const inTrees = trees.issues.filter(
    (issue) => !assignedUrls.has(issue.url) && (issue.state === "OPEN" || tracked.has(issue.url)),
  );
  const returned = new Set([...assignedUrls, ...inTrees.map((issue) => issue.url)]);
  // A tracked issue the spec trees already read by name, closed, comes from
  // that read. One they asked for and couldn't see isn't asked for again:
  // a second read would fail the same way, one request per issue.
  const closedNamed = trees.named.filter(
    (issue) => issue.state === "CLOSED" && tracked.has(issue.url) && !returned.has(issue.url),
  );
  const found = new Set([...assignedUrls, ...trees.issues.map((issue) => issue.url)]);
  const missing = workItems.flatMap((workItem) => {
    const ref = found.has(workItem.sourceId) ? null : parseIssueUrl(config, workItem.sourceId);
    return ref && !trees.askedByName.has(refKey(ref.repository, ref.number)) ? [ref] : [];
  });
  const closed = (await fetchIssues(client, missing, features)).filter((issue) => issue.state === "CLOSED");
  return { candidates: [...assigned, ...inTrees, ...closedNamed, ...closed], subIssues: trees.subIssues, viewer };
}

/** An issue's reference as a key: repository names compare without case. */
const refKey = (repository: string, number: number) => `${repository.toLowerCase()}#${number}`;

/** An issue as the search for the viewer's specs reads it: what a spec rule needs. */
type SpecCandidate = Pick<GitHubIssue, "id" | "url" | "state" | "repository" | "labels" | "issueType" | "subIssuesSummary"> & {
  parent?: { url: string } | null;
};

/** What a spec rule reads of an issue. */
function specFacts(issue: SpecCandidate): SpecFacts {
  return {
    repository: issue.repository.nameWithOwner,
    type: typeOf(issue),
    labels: (issue.labels?.nodes ?? []).map((label) => label.name),
    hasParent: Boolean(issue.parent),
    subIssueCount: issue.subIssuesSummary?.total ?? 0,
  };
}

/**
 * The sub-issues of each issue, read with the sync fields, so each can be a
 * candidate. `first` is at least the most sub-issues an issue of the batch
 * has, so one page holds them all and no tree is cut short. GitHub charges a
 * query as if each list came full, so asking for no more than that keeps a
 * tree of small parents cheap.
 */
function treeQuery(features: IssueRead, first: number) {
  return `query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Issue { id subIssues(first: ${first}) { nodes { ${syncFields(features)} } } } }
}`;
}

/**
 * The nodes GitHub counts for each sub-issue a tree query asks for: the
 * sub-issue, plus the `first:` of each list its fields read. None of those
 * lists sits inside another, so their `first:` values add up.
 */
function nodesPerSubIssue(features: IssueRead) {
  return 1 + [...syncFields(features).matchAll(/first:\s*(\d+)/g)].reduce((sum, match) => sum + Number(match[1]), 0);
}

/**
 * The spec trees in scope (les-cabochons/ajour#1076, Ajour's ADR 0036): every
 * issue under each open spec of a repository in scope, at any depth, the
 * specs included. A spec is in scope when it is assigned to the viewer, is
 * the spec of an assigned issue (its nearest issue up the parents that is
 * one), or was created by the viewer. An issue Ajour created through its
 * MCP server (`scope.created`, ajour#1091) is in scope too, read by name,
 * whatever the rules say: a spec just created has no sub-issue yet, so it
 * is no tree top, and nobody has it. A sub-issue in a repository the
 * connection leaves out stays out, with its own sub-issues. The spec's own
 * parent is not in its tree: it comes as context. Besides the tree, it
 * answers the issues it read by name (`named`) and the references of every
 * issue it asked for by name, read or not (`askedByName`), so the lookup of
 * closed tracked issues reads none of them again.
 */
async function fetchSpecTrees(
  client: GitHubClient,
  config: GitHubConfig,
  assigned: GitHubIssue[],
  scope: SpecTrees,
  features: IssueRead,
  tracked: ReadonlySet<string>,
) {
  const subIssues = new Map<string, RelatedIssue[]>();
  const named: GitHubIssue[] = [];
  const askedByName = new Set<string>();
  /** The issues `refs` name, each asked for by name once a sync: one GitHub didn't show stays unread. */
  const readByName = async (refs: IssueRef[]) => {
    const fresh = refs.filter((ref) => {
      const key = refKey(ref.repository, ref.number);
      if (askedByName.has(key)) return false;
      askedByName.add(key);
      return true;
    });
    const issues = await fetchIssues(client, fresh, features, { skip: "unseen" });
    named.push(...issues);
    return issues;
  };
  if (!anySpecRule(scope)) return { issues: [], subIssues, named, askedByName };
  const specs = new Map<string, GitHubIssue>();
  const addSpec = (issue: GitHubIssue) => {
    if (issue.state === "OPEN" && repositoryInScope(config, issue.repository.nameWithOwner)) specs.set(issue.url, issue);
  };

  // The issues Ajour created, in the repositories whose rules are on. An
  // assigned one came with the search; the rest are read by name, once: a
  // closed one goes back as read, so the lookup of closed tracked issues
  // doesn't read it again.
  const assignedByRef = new Map(assigned.map((issue) => [refKey(issue.repository.nameWithOwner, issue.number), issue]));
  const createdRefs = new Map<string, IssueRef>();
  const created: GitHubIssue[] = [];
  for (const sourceId of scope.created ?? []) {
    const ref = parseIssueUrl(config, sourceId) ?? parseIssueKey(sourceId);
    if (!ref || !repositoryInScope(config, ref.repository) || rulesFor(scope, ref.repository).length === 0) continue;
    const key = refKey(ref.repository, ref.number);
    const fromSearch = assignedByRef.get(key);
    if (fromSearch) created.push(fromSearch);
    else createdRefs.set(key, ref);
  }
  created.push(...(await readByName([...createdRefs.values()])));
  const closedCreated = new Map<string, GitHubIssue>();
  for (const issue of created) {
    if (rulesFor(scope, issue.repository.nameWithOwner).length === 0) continue;
    if (issue.state === "OPEN") addSpec(issue);
    else closedCreated.set(issue.url, issue);
  }
  // A server without sub-issues has no trees to walk: the created issues stand alone.
  if (!features.subIssues) {
    return { issues: [...new Map([...specs, ...closedCreated]).values()], subIssues, named, askedByName };
  }

  // Up the parents of each assigned issue to its nearest spec. The issues
  // already read count as known, and one already asked for isn't asked again.
  const known = new Map([...assigned, ...named].map((issue) => [issue.url, issue]));
  let frontier = new Set<string>();
  for (const issue of assigned) {
    if (isSpec(scope, specFacts(issue))) addSpec(issue);
    else if (issue.parent) frontier.add(issue.parent.url);
  }
  const walked = new Set<string>();
  for (let depth = 0; frontier.size > 0 && depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    const refs = [...frontier].flatMap((url) => (known.has(url) ? [] : (parseIssueUrl(config, url) ?? [])));
    for (const issue of await readByName(refs)) known.set(issue.url, issue);
    const next = new Set<string>();
    for (const url of frontier) {
      walked.add(url);
      const ancestor = known.get(url);
      if (!ancestor) continue;
      if (isSpec(scope, specFacts(ancestor))) addSpec(ancestor);
      else if (ancestor.parent && !walked.has(ancestor.parent.url)) next.add(ancestor.parent.url);
    }
    frontier = next;
  }

  // The viewer's own specs, read whole only once they turn out to be specs.
  const authored = (await searchAuthoredIssues(client, config, scope, features)).filter(
    (issue) =>
      !specs.has(issue.url) &&
      repositoryInScope(config, issue.repository.nameWithOwner) &&
      isSpec(scope, specFacts(issue)),
  );
  const authoredRefs = authored.flatMap((issue) => parseIssueUrl(config, issue.url) ?? []);
  for (const issue of await readByName(authoredRefs)) {
    if (isSpec(scope, specFacts(issue))) addSpec(issue);
  }

  // Down each tree, a level at a time. Only the open issues and the closed
  // ones Ajour tracks are returned, so only they count against
  // MAX_TREE_ISSUES; every issue read counts against MAX_TREE_READS.
  const members = new Map(specs);
  const returned = (issue: GitHubIssue) => issue.state === "OPEN" || tracked.has(issue.url);
  let returnedCount = [...specs.values()].filter(returned).length;
  let level = [...specs.values()];
  while (level.length > 0) {
    const next: GitHubIssue[] = [];
    for (const batch of treeBatches(level, nodesPerSubIssue(features))) {
      const data = await client.query<{
        nodes: ({ id: string; subIssues: { nodes: (GitHubIssue | null)[] } } | null)[];
      }>(treeQuery(features, batch.first), { ids: batch.ids });
      for (const node of data.nodes) {
        // A sub-issue the token cannot see comes back as null.
        if (!node?.subIssues) continue;
        const children = node.subIssues.nodes.filter((child) => child !== null);
        subIssues.set(node.id, children);
        for (const child of children) {
          if (members.has(child.url) || !repositoryInScope(config, child.repository.nameWithOwner)) continue;
          members.set(child.url, child);
          if (returned(child)) returnedCount += 1;
          next.push(child);
        }
      }
      if (returnedCount > MAX_TREE_ISSUES) {
        throw new Error(
          `The spec trees hold more than ${MAX_TREE_ISSUES.toLocaleString("en-US")} issues to sync, more than Ajour takes in one sync. The sync was not applied.`,
        );
      }
      if (members.size > MAX_TREE_READS) {
        throw new Error(
          `The spec trees hold more than ${MAX_TREE_READS.toLocaleString("en-US")} issues, closed ones included, more than the plugin reads in one sync. The sync was not applied.`,
        );
      }
    }
    level = next;
  }
  return { issues: [...new Map([...members, ...closedCreated]).values()], subIssues, named, askedByName };
}

/**
 * The ids of a level's issues that have sub-issues, in batches whose
 * sub-issues add up to about `TREE_BATCH_ISSUES`, so no query reads many
 * more issues than a search page does. Each batch asks for as many
 * sub-issues per issue as its largest issue has (`first`, 1 to 100), and
 * holds at most `TREE_BATCH_IDS` issues and as many as keep the nodes its
 * `first` asks for within `TREE_QUERY_NODES`, so no query passes GitHub's
 * node limit.
 */
function treeBatches(level: GitHubIssue[], nodesPerSubIssue: number) {
  const batches: { ids: string[]; first: number }[] = [];
  let batch: { ids: string[]; first: number } = { ids: [], first: 1 };
  let size = 0;
  const nodes = (ids: number, first: number) => ids * (1 + first * nodesPerSubIssue);
  for (const issue of level) {
    const total = issue.subIssuesSummary?.total ?? 0;
    if (total === 0) continue;
    const first = Math.min(100, Math.max(batch.first, total));
    if (
      batch.ids.length > 0 &&
      (size + total > TREE_BATCH_ISSUES ||
        batch.ids.length === TREE_BATCH_IDS ||
        nodes(batch.ids.length + 1, first) > TREE_QUERY_NODES)
    ) {
      batches.push(batch);
      batch = { ids: [], first: 1 };
      size = 0;
    }
    batch.ids.push(issue.id);
    batch.first = Math.min(100, Math.max(batch.first, total));
    size += total;
  }
  if (batch.ids.length > 0) batches.push(batch);
  return batches;
}

const SPEC_SEARCH_PAGE_SIZE = 100;

/** The search for the viewer's specs: only what a spec rule reads, no body. */
function specSearchQuery(features: IssueFeatures) {
  return `query($q: String!, $after: String) {
  search(type: ISSUE, query: $q, first: ${SPEC_SEARCH_PAGE_SIZE}, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on Issue { id url state repository { nameWithOwner } labels(first: ${ISSUE_LABELS}) { nodes { name color } } ${typeField(features)} parent { url } subIssuesSummary { total } } }
  }
}`;
}

/**
 * The searches for the viewer's own open issues: narrowed to the specs'
 * labels when every rule is a label rule, or to their types when every rule
 * is a type rule, and to the repositories and owners of the connection's
 * "Only these" list. An owner is searched with `user:`, which GitHub reads
 * for an organization too. A long list splits over several searches, each
 * with up to `SCOPES_PER_SEARCH` scopes: GitHub.com takes far more, but
 * Enterprise Server documents tighter limits on a search's length. "Never
 * these" is applied to the results, as for assigned issues. Null when no
 * rule could match an issue the search finds.
 */
function authoredSearches(config: GitHubConfig, scope: SpecTrees, features: IssueFeatures) {
  const labels = specLabels(scope);
  const types = features.types ? specTypes(scope) : undefined;
  if (labels?.length === 0 || types?.length === 0) return null;
  const base = [
    "is:issue is:open author:@me archived:false sort:updated-desc",
    ...(labels ? [`label:${labels.map((label) => JSON.stringify(label)).join(",")}`] : []),
    ...(types ?? []).map((type) => `type:${JSON.stringify(type)}`),
  ].join(" ");
  const scopes = config.include.map((entry) =>
    entry.repository ? `repo:${entry.owner}/${entry.repository}` : `user:${entry.owner}`,
  );
  if (scopes.length === 0) return [base];
  const searches: string[] = [];
  for (let start = 0; start < scopes.length; start += SCOPES_PER_SEARCH) {
    searches.push([base, ...scopes.slice(start, start + SCOPES_PER_SEARCH)].join(" "));
  }
  return searches;
}

/**
 * The open issues the viewer created that a spec rule could match (see
 * `authoredSearches`). Past GitHub search's 1,000 results for one search
 * the sync fails, as the search for assigned issues does: leaving the older
 * ones out would drop their trees, which Ajour would archive.
 */
async function searchAuthoredIssues(
  client: GitHubClient,
  config: GitHubConfig,
  scope: SpecTrees,
  features: IssueFeatures,
) {
  const issues: SpecCandidate[] = [];
  const tooMany = () =>
    new Error(
      'More than 1,000 open issues you created match the specs, GitHub search\'s limit. Narrow the connection with "Only these organizations or repositories", or turn off the process profile. The sync was not applied.',
    );
  for (const q of authoredSearches(config, scope, features) ?? []) {
    let after: string | null = null;
    let done = false;
    for (let page = 0; page < MAX_SEARCH_RESULTS / SPEC_SEARCH_PAGE_SIZE && !done; page += 1) {
      const data = await client.query<{
        search: { issueCount: number; pageInfo: PageInfo; nodes: (SpecCandidate | Record<string, never>)[] };
      }>(specSearchQuery(features), { q, after });
      if (data.search.issueCount > MAX_SEARCH_RESULTS) throw tooMany();
      issues.push(...data.search.nodes.filter((node): node is SpecCandidate => "id" in node));
      after = nextCursor(data.search.pageInfo, after);
      done = !after;
    }
    if (!done) throw tooMany();
  }
  // Searches of an owner and of one of its repositories find the same issues.
  return [...new Map(issues.map((issue) => [issue.url, issue])).values()];
}

/**
 * A check's issues (les-cabochons/ajour#1073): those assigned to the viewer
 * that changed since the time, closed ones included so Ajour archives them,
 * read with the same fields as a full sync. Issues that left the list wait
 * for the next full sync. A check always follows a full sync, which found
 * out what the server lacks.
 */
async function fetchChangedIssues(client: GitHubClient, config: GitHubConfig, since: string) {
  const refs = (await listChangedIssues(client, config.connectionId, since)).filter((ref) =>
    repositoryInScope(config, ref.repository),
  );
  return fetchIssues(client, refs, featuresOf(config.connectionId), { skip: "deleted" });
}

/**
 * The issues a sync names by source id, whoever has them and whatever their
 * state, so a refresh or an upload of someone else's tree item finds it.
 * Only issues of repositories the connection keeps to (Only these and Never
 * these) are read; one it leaves out is left out as one that is gone is.
 * A source id is an issue's URL, or its external id (`owner/repo#12`), as an
 * agent's reference may give it. An issue that is gone, or that the token
 * can't see, is left out, and Ajour says the source didn't return it; any
 * other failure fails the sync. The first read after the plugin starts finds
 * out what the server lacks, as the search does.
 */
async function fetchNamedIssues(client: GitHubClient, config: GitHubConfig, sourceIds: string[], blockers: boolean) {
  const refs = new Map<string, IssueRef>();
  for (const sourceId of sourceIds) {
    const ref = parseIssueUrl(config, sourceId) ?? parseIssueKey(sourceId);
    if (ref && repositoryInScope(config, ref.repository)) refs.set(`${ref.repository.toLowerCase()}#${ref.number}`, ref);
  }
  if (refs.size === 0) return [];
  for (;;) {
    const features = readOf(featuresOf(config.connectionId), blockers);
    try {
      return await fetchIssues(client, [...refs.values()], features, { skip: "unseen" });
    } catch (error) {
      const fewer = featuresWithout(features, error);
      if (!fewer) throw error;
      featuresByConnection.set(config.connectionId, fewer);
    }
  }
}

/** Reads an issue's external id, `owner/repo#12`. */
function parseIssueKey(value: string): IssueRef | null {
  const match = /^([^/\s#]+)\/([^/\s#]+)#(\d+)$/.exec(value.trim());
  return match ? { repository: `${match[1]}/${match[2]}`, number: Number(match[3]) } : null;
}

/** An issue as GitHub's REST API lists it, trimmed to what a check reads. */
interface RestIssue {
  number: number;
  repository?: { full_name: string; archived?: boolean };
  pull_request?: unknown;
}

/**
 * The last changed-since answer per connection: the time it asked from,
 * the first page's ETag and the issues of every page. A check from the same
 * time sends the ETag, and a 304 answers these issues again. A worker that
 * restarts asks again in full.
 */
const changedIssues = new Map<string, { since: string; etag: string; refs: IssueRef[] }>();

/** Forgets the cached changed-since answers, as a restarted worker would. */
export function forgetChangedIssues() {
  changedIssues.clear();
}

/**
 * The issues assigned to the viewer that changed at or after `since`, open
 * or closed, pull requests left out (les-cabochons/ajour#1073).
 */
async function listChangedIssues(client: GitHubClient, connectionId: string, since: string): Promise<IssueRef[]> {
  const cached = changedIssues.get(connectionId);
  const known = cached?.since === since ? cached : undefined;
  const refs: IssueRef[] = [];
  let firstEtag: string | undefined;
  for (let page = 1; page <= MAX_CHANGED_PAGES; page += 1) {
    const answer = await client.restIfChanged<RestIssue[]>(
      "/issues",
      // Newest change first, so any change alters the first page and its ETag.
      { filter: "assigned", state: "all", since, sort: "updated", direction: "desc", per_page: CHANGED_PAGE_SIZE, page },
      page === 1 ? known?.etag : undefined,
    );
    if (answer.unchanged) return known?.refs ?? [];
    if (page === 1) firstEtag = answer.etag;
    // As the full sync's search, no pull request and no archived repository.
    for (const issue of answer.value) {
      if (!issue.pull_request && issue.repository && !issue.repository.archived)
        refs.push({ repository: issue.repository.full_name, number: issue.number });
    }
    if (answer.value.length < CHANGED_PAGE_SIZE) break;
    if (page === MAX_CHANGED_PAGES) {
      throw new Error(
        "Too many issues changed since the last full sync to list them all. The next full sync reads them.",
      );
    }
  }
  if (firstEtag) changedIssues.set(connectionId, { since, etag: firstEtag, refs });
  else changedIssues.delete(connectionId);
  return refs;
}

export function requireIssueRef(config: GitHubConfig, sourceId: string) {
  const ref = parseIssueUrl(config, sourceId);
  if (!ref) {
    throw new Error("This item is not an issue of the connection's GitHub instance.");
  }
  return ref;
}

async function fetchIssue(client: GitHubClient, ref: IssueRef) {
  const [owner, name] = splitRepository(ref.repository);
  const data = await client.query<{
    viewer?: { login: string } | null;
    repository: { issue: GitHubIssue | null } | null;
  }>(ISSUE_QUERY, {
    owner,
    name,
    number: ref.number,
  });
  const issue = data.repository?.issue;
  if (!issue) throw new Error(`GitHub could not find issue ${ref.repository}#${ref.number}.`);
  return { issue, viewerLogin: data.viewer?.login };
}

export async function listIssueSettleStates(config: GitHubConfig, sourceId: string) {
  requireIssueRef(config, sourceId);
  return { states: ISSUE_SETTLE_STATES };
}

/**
 * Renames the issue, assigns it, adds and removes labels, opens or closes
 * it, then links and unlinks blockers, one mutation each, so a link GitHub
 * refuses never holds back the rest. A priority alone writes nothing:
 * GitHub issues have none. All go through GraphQL mutations, so the write
 * needs no REST endpoint, and none that Review pull requests gates.
 */
export async function writeIssueSettle(
  config: GitHubConfig,
  request: ConnectorSettleWriteRequest,
): Promise<ConnectorSettleWriteResult> {
  const ref = requireIssueRef(config, request.sourceId);
  if (request.state !== undefined && !ISSUE_SETTLE_STATES.some((state) => state.name === request.state)) {
    throw new Error(`"${request.state}" is not a GitHub issue state.`);
  }

  const client = new GitHubClient(config.connectionId);
  const read = await fetchIssue(client, ref);
  let { issue } = read;
  // Every lookup comes before the first write, so a user or label GitHub
  // doesn't have refuses the settle with nothing changed.
  const assignees =
    request.assignee !== undefined ? await resolveAssignees(client, issue, request.assignee, read.viewerLogin) : undefined;
  const labels =
    request.addLabels?.length || request.removeLabels?.length
      ? await resolveLabels(client, ref, issue, request.addLabels ?? [], request.removeLabels ?? [])
      : undefined;
  const blockers =
    request.addBlockedBy?.length || request.removeBlockedBy?.length
      ? await planBlockers(
          client,
          (id) => parseIssueUrl(config, id),
          (repository) => repositoryInScope(config, repository),
          { issue: ref, add: request.addBlockedBy ?? [], remove: request.removeBlockedBy ?? [] },
        )
      : undefined;
  if (request.title !== undefined && request.title !== issue.title) {
    const { id } = issue;
    const title = request.title;
    issue = await settleMutation(
      { refused: "GitHub could not rename the issue", unconfirmed: "GitHub may have renamed the issue" },
      async () =>
        answeredIssue(
          (await client.mutation<{ updateIssue?: { issue?: GitHubIssue | null } | null }>(RENAME_MUTATION, { id, title }))
            .updateIssue?.issue,
        ),
    );
  }
  if (assignees) await writeAssignees(client, issue, assignees);
  if (labels) await writeLabels(client, issue, labels);
  const target = request.state;
  if (target !== undefined && target !== stateOf(issue).state) {
    const { id } = issue;
    issue = await settleMutation(
      { refused: "GitHub could not update the issue", unconfirmed: "GitHub may have changed the issue's state" },
      async () =>
        answeredIssue(
          target === OPEN
            ? (await client.mutation<{ reopenIssue?: { issue?: GitHubIssue | null } | null }>(REOPEN_MUTATION, { id }))
                .reopenIssue?.issue
            : (
                await client.mutation<{ closeIssue?: { issue?: GitHubIssue | null } | null }>(CLOSE_MUTATION, {
                  id,
                  reason: target === CLOSED_NOT_PLANNED ? "NOT_PLANNED" : "COMPLETED",
                })
              ).closeIssue?.issue,
        ),
    );
  }
  if (blockers) {
    const failed = await writeBlockers(client, issue.id, blockers);
    if (failed.length > 0) {
      const othersLanded =
        (request.title !== undefined && request.title !== read.issue.title) ||
        Boolean(assignees || labels) ||
        (target !== undefined && target !== stateOf(read.issue).state);
      throw blockerWriteError(blockers, failed, othersLanded);
    }
  }
  return stateOf(issue);
}
