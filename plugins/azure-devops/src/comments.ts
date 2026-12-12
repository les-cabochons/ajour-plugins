import {
  assigneeOf,
  emailOf,
  failureOf,
  getProjectName,
  parseAzureWorkItemId,
  requestAzureDevOps,
  sendAzureDevOps,
  type AzureDevOpsConnectionInput,
  type AzureQuery,
  type AzureRequestInit,
  type AzureWorkItem,
} from "./azure-devops.ts";
import type {
  BacklogComment,
  BacklogCommentFact,
  BacklogDeleteItemCommentRequest,
  BacklogEditItemCommentRequest,
  BacklogItemCommentFacts,
  BacklogListItemCommentsRequest,
  BacklogListItemCommentsResult,
  BacklogPerson,
  BacklogPostItemCommentRequest,
  BacklogPostItemCommentResult,
  BacklogReaction,
  BacklogSearchAssigneesRequest,
  BacklogSearchAssigneesResult,
  BacklogSearchItemPeopleRequest,
  BacklogSearchItemPeopleResult,
  BacklogSetItemCommentReactionRequest,
  BacklogSetItemCommentReactionResult,
  ConnectorSyncWorkItem,
} from "./contract.ts";
import { decodeHtmlEntities, htmlToMarkdown } from "./html-markdown.ts";
import { replaceOutsideCode } from "./markdown-code.ts";

/**
 * An item's comments for Ajour's item page (Ajour's ADR 0008). Ajour asks for
 * the newest page and then earlier ones; Azure DevOps pages newest first, so
 * each page is reversed to read oldest first.
 */

const COMMENTS_API_VERSION = "7.1-preview.4";

/** Azure DevOps reaction types, in Ajour's names. */
const REACTIONS: Record<string, BacklogReaction> = {
  like: "like",
  dislike: "dislike",
  heart: "heart",
  hooray: "hooray",
  smile: "laugh",
  confused: "confused",
};

interface AzureIdentity {
  id?: string;
  displayName?: string;
  uniqueName?: string;
}

interface AzureComment {
  id: number;
  text?: string;
  renderedText?: string;
  /** "markdown" or "html"; some responses send 0 for Markdown and 1 for HTML. */
  format?: string | number;
  createdBy?: AzureIdentity;
  createdDate?: string;
  modifiedDate?: string;
  isDeleted?: boolean;
  reactions?: {
    type?: string;
    count?: number;
    isCurrentUserEngaged?: boolean;
  }[];
}

interface AzureCommentList {
  totalCount?: number;
  count?: number;
  continuationToken?: string;
  comments?: AzureComment[];
}

interface AzureConnectionData {
  authenticatedUser?: {
    id?: string;
    providerDisplayName?: string;
    customDisplayName?: string;
    /** `Account` is the account's uniqueName, as `System.AssignedTo` has it. */
    properties?: { Account?: { $value?: unknown } };
  };
}

// An HTML mention: <a href="#" data-vss-mention="version:2.0,{id}">@Name</a>
const HTML_MENTION =
  /<a\b[^>]*\bdata-vss-mention="version:[\d.]+,([0-9a-fA-F-]{36})"[^>]*>([\s\S]*?)<\/a>/g;
// A Markdown comment mentions as @<id>.
const MARKDOWN_MENTION = /@<([0-9a-fA-F-]{36})>/g;

function isMarkdown(format: AzureComment["format"]) {
  return format === "markdown" || format === 0 || format === "0";
}

function mentionLink(name: string, id: string) {
  const label =
    name.replace(/^@/, "").replace(/[[\]]/g, "").trim() || "someone";
  return `[@${label}](mention:${id.toLowerCase()})`;
}

/** The people an HTML text mentions, by identity id. */
export function mentionNames(html: string | undefined) {
  const names = new Map<string, string>();
  for (const match of (html ?? "").matchAll(HTML_MENTION)) {
    const text = decodeHtmlEntities(match[2]!.replace(/<[^>]*>/g, "")).trim();
    names.set(match[1]!.toLowerCase(), text);
  }
  return names;
}

/**
 * A comment's text as Markdown. HTML goes through the description converter,
 * Markdown stays as written, and mentions become `[@Name](mention:<id>)`.
 */
export function commentBodyToMarkdown(comment: AzureComment) {
  if (isMarkdown(comment.format)) {
    // The rendered HTML names the people the Markdown mentions by id.
    const names = mentionNames(comment.renderedText);
    return (comment.text ?? "").replace(
      MARKDOWN_MENTION,
      (_match, id: string) =>
        mentionLink(names.get(id.toLowerCase()) ?? "someone", id),
    );
  }

  // Swap mentions for markers the converter keeps, then put links back.
  const mentions: string[] = [];
  const html = (comment.text ?? "").replace(
    HTML_MENTION,
    (_match, id: string, inner: string) => {
      const name = decodeHtmlEntities(inner.replace(/<[^>]*>/g, ""));
      mentions.push(mentionLink(name, id));
      return `AJOURMENTION${mentions.length - 1}X`;
    },
  );
  const markdown = htmlToMarkdown(html) ?? "";
  return markdown.replace(
    /AJOURMENTION(\d+)X/g,
    (_match, index: string) => mentions[Number(index)] ?? "",
  );
}

export function person(identity: AzureIdentity | undefined): BacklogPerson {
  return {
    id: identity?.id?.toLowerCase() ?? "unknown",
    displayName:
      identity?.displayName?.trim() ||
      identity?.uniqueName?.trim() ||
      "Someone",
  };
}

export function toBacklogComment(comment: AzureComment): BacklogComment {
  const reactions = (comment.reactions ?? []).flatMap((reaction) => {
    const name = reaction.type
      ? REACTIONS[reaction.type.toLowerCase()]
      : undefined;
    return name && (reaction.count ?? 0) > 0
      ? [
          {
            reaction: name,
            count: reaction.count ?? 0,
            viewerReacted: Boolean(reaction.isCurrentUserEngaged),
          },
        ]
      : [];
  });
  const createdAt = comment.createdDate ?? new Date(0).toISOString();
  return {
    id: String(comment.id),
    author: person(comment.createdBy),
    body: commentBodyToMarkdown(comment),
    createdAt,
    ...(comment.modifiedDate && comment.modifiedDate !== createdAt
      ? { updatedAt: comment.modifiedDate }
      : {}),
    ...(reactions.length > 0 ? { reactions } : {}),
  };
}

export async function fetchViewer(
  config: AzureDevOpsConnectionInput,
  init?: AzureRequestInit,
): Promise<BacklogPerson> {
  const data = await requestAzureDevOps<AzureConnectionData>(
    config,
    "/_apis/connectionData",
    init,
  );
  const viewer = viewerOf(data);
  if (!viewer) {
    throw new Error(
      "Azure DevOps did not name the token's account. Check the organization URL.",
    );
  }
  return viewer;
}

/** The token's account by identity id, the id comment authors carry. */
function viewerOf(data: AzureConnectionData): BacklogPerson | undefined {
  const user = data.authenticatedUser;
  if (!user?.id) return undefined;
  return {
    id: user.id.toLowerCase(),
    displayName: (
      user.customDisplayName ||
      user.providerDisplayName ||
      ""
    ).trim(),
  };
}

/**
 * The token's account, read once for a full sync: as a comment author
 * (`viewer`, for comment facts) and as an assignee (`viewerAssignee`), by the
 * uniqueName `System.AssignedTo` takes, for Ajour's process profiles
 * (les-cabochons/ajour#1079). Empty when Azure DevOps doesn't name it within
 * the comment facts' request timeout: a sync goes on without them.
 */
export async function fetchAzureViewers(
  config: AzureDevOpsConnectionInput,
): Promise<{ viewer?: BacklogPerson; viewerAssignee?: BacklogPerson }> {
  try {
    const data = await requestAzureDevOps<AzureConnectionData>(
      config,
      "/_apis/connectionData",
      { signal: AbortSignal.timeout(COMMENT_FACTS_LIMITS.requestTimeoutMs) },
    );
    const user = data.authenticatedUser;
    const viewer = viewerOf(data);
    const viewerAssignee = assigneeOf({
      uniqueName: user?.properties?.Account?.$value,
      displayName: user?.customDisplayName || user?.providerDisplayName,
    });
    return {
      ...(viewer ? { viewer } : {}),
      ...(viewerAssignee ? { viewerAssignee } : {}),
    };
  } catch {
    return {};
  }
}

async function fetchProjectName(
  config: AzureDevOpsConnectionInput,
  id: number,
) {
  const workItem = await requestAzureDevOps<AzureWorkItem>(
    config,
    `/_apis/wit/workitems/${id}`,
    { query: { fields: "System.TeamProject", "api-version": "7.1" } },
  );
  const project = getProjectName(workItem);
  if (!project) {
    throw new Error("Azure DevOps did not return the work item's project.");
  }
  return project;
}

export function requireWorkItemId(
  config: AzureDevOpsConnectionInput,
  sourceId: string,
) {
  const id = parseAzureWorkItemId(sourceId, config.organizationUrl);
  if (id === null) {
    throw new Error(`"${sourceId}" is not an Azure DevOps work item.`);
  }
  return id;
}

// Ajour writes a mention as [@Name](mention:<id>); a Markdown comment takes @<id>.
const AJOUR_MENTION = /\[@[^\]]*\]\(mention:([0-9a-fA-F-]{36})\)/g;

/** Ajour's Markdown as an Azure DevOps Markdown comment. */
export function toAzureMarkdown(body: string) {
  return replaceOutsideCode(
    body,
    AJOUR_MENTION,
    (_match, id: string) => `@<${id}>`,
  );
}

/** A page of the item's comments: the newest `limit` before the cursor, oldest first. */
export async function listAzureItemComments(
  config: AzureDevOpsConnectionInput,
  request: BacklogListItemCommentsRequest,
): Promise<BacklogListItemCommentsResult> {
  const id = requireWorkItemId(config, request.sourceId);
  const [viewer, project] = await Promise.all([
    fetchViewer(config),
    fetchProjectName(config, id),
  ]);
  const query: AzureQuery = {
    $top: request.limit,
    order: "desc",
    $expand: "renderedText,reactions",
    "api-version": COMMENTS_API_VERSION,
  };
  if (request.cursor) query.continuationToken = request.cursor;
  const page = await requestAzureDevOps<AzureCommentList>(
    config,
    `/${encodeURIComponent(project)}/_apis/wit/workItems/${id}/comments`,
    { query },
  );
  const comments = (page.comments ?? [])
    .filter((comment) => !comment.isDeleted)
    .map(toBacklogComment)
    .reverse();
  return {
    viewer,
    comments,
    ...(typeof page.totalCount === "number" ? { total: page.totalCount } : {}),
    ...(page.continuationToken
      ? { earlierCursor: page.continuationToken }
      : {}),
  };
}

/**
 * A comment goes to Azure DevOps as written, because leading spaces make a
 * Markdown code block. Trimming only decides whether it has any text.
 */
function requireCommentText(body: string) {
  if (!body.trim()) {
    throw new Error("A comment needs some text.");
  }
}

/**
 * Posts a Markdown comment at once (Ajour's ADR 0008). Markdown keeps Ajour's
 * text as written; mentions go as Azure DevOps @<id> mentions, which notify.
 */
export async function postAzureItemComment(
  config: AzureDevOpsConnectionInput,
  request: BacklogPostItemCommentRequest,
): Promise<BacklogPostItemCommentResult> {
  const id = requireWorkItemId(config, request.sourceId);
  const { body } = request;
  requireCommentText(body);
  const project = await fetchProjectName(config, id);
  const created = await requestAzureDevOps<AzureComment>(
    config,
    `/${encodeURIComponent(project)}/_apis/wit/workItems/${id}/comments`,
    {
      method: "POST",
      query: { format: "markdown", "api-version": COMMENTS_API_VERSION },
      body: JSON.stringify({ text: toAzureMarkdown(body) }),
    },
  );
  // The comment reads back as Ajour wrote it, with its mentions named.
  return { comment: { ...toBacklogComment(created), body } };
}

/** Ajour's reaction names, as Azure DevOps reaction types. */
const AZURE_REACTIONS = Object.fromEntries(
  Object.entries(REACTIONS).map(([azure, ajour]) => [ajour, azure]),
) as Partial<Record<BacklogReaction, string>>;

function requireCommentId(commentId: string) {
  if (!/^\d+$/.test(commentId)) {
    throw new Error(`"${commentId}" is not an Azure DevOps comment.`);
  }
  return commentId;
}

async function commentPath(
  config: AzureDevOpsConnectionInput,
  request: { sourceId: string; commentId: string },
) {
  const id = requireWorkItemId(config, request.sourceId);
  const project = await fetchProjectName(config, id);
  return `/${encodeURIComponent(project)}/_apis/wit/workItems/${id}/comments/${requireCommentId(request.commentId)}`;
}

/** Edits one of the user's comments at once, as Markdown. */
export async function editAzureItemComment(
  config: AzureDevOpsConnectionInput,
  request: BacklogEditItemCommentRequest,
): Promise<BacklogPostItemCommentResult> {
  const { body } = request;
  requireCommentText(body);
  const updated = await requestAzureDevOps<AzureComment>(
    config,
    await commentPath(config, request),
    {
      method: "PATCH",
      query: { format: "markdown", "api-version": COMMENTS_API_VERSION },
      body: JSON.stringify({ text: toAzureMarkdown(body) }),
    },
  );
  return { comment: { ...toBacklogComment(updated), body } };
}

/** Deletes one of the user's comments. Ajour sends it after its Undo window. */
export async function deleteAzureItemComment(
  config: AzureDevOpsConnectionInput,
  request: BacklogDeleteItemCommentRequest,
): Promise<Record<string, never>> {
  await requestAzureDevOps<unknown>(
    config,
    await commentPath(config, request),
    { method: "DELETE", query: { "api-version": COMMENTS_API_VERSION } },
  );
  return {};
}

/** Adds or removes the user's reaction, then returns the comment's reactions. */
export async function setAzureItemCommentReaction(
  config: AzureDevOpsConnectionInput,
  request: BacklogSetItemCommentReactionRequest,
): Promise<BacklogSetItemCommentReactionResult> {
  const type = AZURE_REACTIONS[request.reaction];
  if (!type) {
    throw new Error(`Azure DevOps has no "${request.reaction}" reaction.`);
  }
  const path = await commentPath(config, request);
  await requestAzureDevOps<unknown>(config, `${path}/reactions/${type}`, {
    method: request.reacted ? "PUT" : "DELETE",
    query: { "api-version": "7.1-preview.1" },
  });
  const comment = await requestAzureDevOps<AzureComment>(config, path, {
    query: { $expand: "reactions", "api-version": COMMENTS_API_VERSION },
  });
  return { reactions: toBacklogComment(comment).reactions ?? [] };
}

interface AzureIdentity2 {
  id?: string;
  providerDisplayName?: string;
  customDisplayName?: string;
  isActive?: boolean;
  isContainer?: boolean;
  properties?: Record<string, { $value?: unknown } | undefined>;
}

/**
 * Someone a people search found, by identity id, the id mentions take. The
 * uniqueName is the one `System.AssignedTo` takes.
 */
interface FoundPerson extends BacklogPerson {
  uniqueName?: string;
}

/** Someone on the item or in its project, with their email when there is one. */
function suggestion(identity: AzureIdentity): FoundPerson {
  const email = emailOf(identity.uniqueName);
  const uniqueName = identity.uniqueName?.trim();
  return {
    ...person(identity),
    ...(email ? { email } : {}),
    ...(uniqueName ? { uniqueName } : {}),
  };
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The uniqueName work item fields give someone the identities service found.
 * An Entra ID or Microsoft account's is its account, an email. A Windows
 * account's on Azure DevOps Server is `DOMAIN\account`.
 */
function uniqueNameOf(identity: AzureIdentity2) {
  const text = (name: string) => {
    const value = identity.properties?.[name]?.$value;
    return typeof value === "string" ? value.trim() : "";
  };
  const account = text("Account");
  const domain = text("Domain");
  if (!account) return undefined;
  // Entra ID names the tenant by its id as the domain.
  return domain && !account.includes("@") && !GUID.test(domain)
    ? `${domain}\\${account}`
    : account;
}

/**
 * The manifest's derived host where identities live, which Ajour's broker
 * builds from the Organization URL: vssps.dev.azure.com/{org} for
 * dev.azure.com, {org}.vssps.visualstudio.com for the older hosts, and the
 * collection itself for Azure DevOps Server.
 */
export const IDENTITIES_HOST = "identities";

/** The access choice that lets a connection search the organisation's people. */
export const PEOPLE_SEARCH_ACCESS = "peopleSearch";

/** The item's fields that name a person. */
const PEOPLE_FIELDS = [
  "System.AssignedTo",
  "System.CreatedBy",
  "System.ChangedBy",
];
/** How many of the item's newest comments name their authors as suggestions. */
const PEOPLE_COMMENT_PAGE = 100;
/** How long each request of a people search may take, so one stuck request
 * doesn't hold back what the others found. */
const PEOPLE_REQUEST_TIMEOUT_MS = 4_000;

/** Lowercase words without accents, so "Zoé" matches "zoe". */
function nameWords(text: string) {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[\s.,;:()[\]<>@\/_-]+/)
    .filter(Boolean);
}

/** Whether every word of the query starts a word of the person's name or account. */
function matchesQuery(identity: AzureIdentity, query: string[]) {
  const words = nameWords(
    `${identity.displayName ?? ""} ${identity.uniqueName ?? ""}`,
  );
  return query.every((part) => words.some((word) => word.startsWith(part)));
}

/**
 * The people on the item: who it is assigned to, who created and last changed
 * it, and who commented on it lately. They match any part of their name, so a
 * last name finds them too.
 */
async function fetchItemPeople(
  config: AzureDevOpsConnectionInput,
  id: number,
  knownProject: string | undefined,
  timeoutMs: number,
): Promise<{ project: string | undefined; people: AzureIdentity[] }> {
  // The fields' people still count when the comments fail.
  const comments = (project: string) =>
    requestAzureDevOps<AzureCommentList>(
      config,
      `/${encodeURIComponent(project)}/_apis/wit/workItems/${id}/comments`,
      {
        query: {
          $top: PEOPLE_COMMENT_PAGE,
          order: "desc",
          "api-version": COMMENTS_API_VERSION,
        },
        signal: AbortSignal.timeout(timeoutMs),
      },
    ).catch((): AzureCommentList => ({}));
  const early = knownProject ? comments(knownProject) : undefined;
  const workItem = await requestAzureDevOps<AzureWorkItem>(
    config,
    `/_apis/wit/workitems/${id}`,
    {
      query: {
        fields: ["System.TeamProject", ...PEOPLE_FIELDS].join(","),
        "api-version": "7.1",
      },
      signal: AbortSignal.timeout(timeoutMs),
    },
  );
  const project = getProjectName(workItem) ?? knownProject;
  const people: unknown[] = PEOPLE_FIELDS.map(
    (field) => workItem.fields?.[field],
  );
  // An item moved to another project keeps the old one in its source id.
  const page =
    early && sameProject(project, knownProject)
      ? early
      : project
        ? comments(project)
        : undefined;
  if (page)
    people.push(
      ...((await page).comments ?? []).map((comment) => comment.createdBy),
    );
  return { project, people: people.filter(isIdentity) };
}

function sameProject(one: string | undefined, other: string | undefined) {
  return (
    one !== undefined &&
    other !== undefined &&
    one.toLowerCase() === other.toLowerCase()
  );
}

/**
 * The project a source id names, as Ajour stores work items:
 * `{organization}/{project}/_workitems/edit/{id}`.
 */
function projectOfSourceId(
  config: AzureDevOpsConnectionInput,
  sourceId: string,
) {
  try {
    const organizationPath = new URL(config.organizationUrl).pathname.replace(
      /\/+$/,
      "",
    );
    const path = new URL(sourceId).pathname.slice(organizationPath.length);
    const match = /^\/([^/]+)\/_workitems\/edit\/\d+\/?$/.exec(path);
    return match ? decodeURIComponent(match[1]!) : undefined;
  } catch {
    return undefined;
  }
}

function isIdentity(value: unknown): value is AzureIdentity {
  return (
    typeof value === "object" &&
    value !== null &&
    Boolean((value as AzureIdentity).id)
  );
}

/** How far back, and over how many work items, the project's people come from. */
const PROJECT_PEOPLE_DAYS = 180;
const PROJECT_PEOPLE_ITEMS = 200;
/**
 * The people active in a project: who the work items changed in the last
 * 180 days are assigned to, and who created and last changed them. It needs
 * only Work Items (Read), so it reaches past the item when the token can't
 * search the organization's identities. Ajour runs each call in a fresh
 * worker, so this is asked for on every search, at the same time as the
 * item when the source id names the project.
 */
async function fetchProjectPeople(
  config: AzureDevOpsConnectionInput,
  project: string,
  timeoutMs: number,
): Promise<AzureIdentity[]> {
  const found = await requestAzureDevOps<{ workItems?: { id: number }[] }>(
    config,
    `/${encodeURIComponent(project)}/_apis/wit/wiql`,
    {
      method: "POST",
      query: { $top: PROJECT_PEOPLE_ITEMS, "api-version": "7.1" },
      body: JSON.stringify({
        query: `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.ChangedDate] >= @today - ${PROJECT_PEOPLE_DAYS} ORDER BY [System.ChangedDate] DESC`,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    },
  );
  const ids = (found.workItems ?? [])
    .map((workItem) => workItem.id)
    .slice(0, PROJECT_PEOPLE_ITEMS);
  if (ids.length === 0) return [];
  const batch = await requestAzureDevOps<{ value?: AzureWorkItem[] }>(
    config,
    "/_apis/wit/workitemsbatch",
    {
      method: "POST",
      query: { "api-version": "7.1" },
      body: JSON.stringify({ ids, fields: PEOPLE_FIELDS }),
      signal: AbortSignal.timeout(timeoutMs),
    },
  );
  return (batch.value ?? []).flatMap((workItem) =>
    PEOPLE_FIELDS.map((field) => workItem.fields?.[field]).filter(isIdentity),
  );
}

/**
 * The organization's users whose name starts like the query, without groups
 * or inactive accounts. Azure DevOps decides how much of a name matches.
 */
async function searchOrganizationPeople(
  config: AzureDevOpsConnectionInput,
  query: string,
  timeoutMs: number,
) {
  const response = await sendAzureDevOps(config, "/_apis/identities", {
    host: IDENTITIES_HOST,
    query: {
      searchFilter: "General",
      filterValue: query,
      queryMembership: "None",
      "api-version": "7.1",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw await failureOf(response, "people search");
  const data = (await response.json()) as { value?: AzureIdentity2[] };
  return (data.value ?? [])
    .filter(
      (identity) =>
        identity.id && identity.isActive !== false && !identity.isContainer,
    )
    .map((identity): FoundPerson => {
      const email = emailOf(
        identity.properties?.Mail?.$value,
        identity.properties?.Account?.$value,
      );
      const uniqueName = uniqueNameOf(identity);
      return {
        id: identity.id!.toLowerCase(),
        displayName: (
          identity.customDisplayName ||
          identity.providerDisplayName ||
          ""
        ).trim(),
        ...(email ? { email } : {}),
        ...(uniqueName ? { uniqueName } : {}),
      };
    })
    .filter((person) => person.displayName);
}

/**
 * The people a search finds for a work item, in order, each maybe more than
 * once. Azure DevOps has no list of people allowed on one work item, so the
 * people on the item come first, then the people active in its project, both
 * matched by any part of their name, then the organization's users. An empty
 * query gets the item's and the project's people, without searching the
 * organization. A search may fail or run out of time, such as when the token
 * can't read identities; only all of them failing fails.
 */
async function findPeople(
  config: AzureDevOpsConnectionInput,
  request: { sourceId: string; query: string },
  timeoutMs: number,
): Promise<FoundPerson[]> {
  const id = requireWorkItemId(config, request.sourceId);
  const query = request.query.trim().replace(/\s+/g, " ");
  const queryWords = nameWords(query);
  if (query && queryWords.length === 0) return [];

  // Ajour asks with a query only while people search is on. The check keeps
  // a request the broker would refuse from being sent at all.
  const searchesOrganization =
    query !== "" && config.access.includes(PEOPLE_SEARCH_ACCESS);
  const knownProject = projectOfSourceId(config, request.sourceId);
  const item = fetchItemPeople(config, id, knownProject, timeoutMs);
  // The project's people are asked for at once, then again from the item's
  // own project if it moved since the source id was made.
  const projectPeople = async () => {
    const early = knownProject
      ? fetchProjectPeople(config, knownProject, timeoutMs)
      : undefined;
    early?.catch(() => undefined);
    const project = await item.then(
      (found) => found.project,
      () => knownProject,
    );
    if (!project) return [];
    return early && sameProject(project, knownProject)
      ? early
      : fetchProjectPeople(config, project, timeoutMs);
  };
  const [onItem, onProject, inOrganization] = await Promise.allSettled([
    item,
    projectPeople(),
    searchesOrganization
      ? searchOrganizationPeople(config, query, timeoutMs)
      : Promise.resolve([]),
  ]);
  const searches = searchesOrganization
    ? [onItem, onProject, inOrganization]
    : [onItem, onProject];
  const failed = searches.find((search) => search.status === "rejected");
  if (failed && searches.every((search) => search.status === "rejected")) {
    throw failed.reason;
  }
  const matching = (people: AzureIdentity[]) =>
    people
      .filter((identity) => matchesQuery(identity, queryWords))
      .map(suggestion);
  return [
    ...(onItem.status === "fulfilled" ? matching(onItem.value.people) : []),
    ...(onProject.status === "fulfilled" ? matching(onProject.value) : []),
    ...(inOrganization.status === "fulfilled" ? inOrganization.value : []),
  ];
}

/** Each person once, by id, in the order found, up to `limit`. */
function distinctPeople(people: BacklogPerson[], limit: number) {
  const seen = new Set<string>();
  return people
    .filter((candidate) => {
      const key = candidate.id.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
}

/**
 * People for the editor's @ suggestions, by identity id, the id mentions
 * take. A bare @ asks with no query. See `findPeople` for where they come
 * from.
 */
export async function searchAzureItemPeople(
  config: AzureDevOpsConnectionInput,
  request: BacklogSearchItemPeopleRequest,
  /** Tests pass a shorter one. */
  timeoutMs = PEOPLE_REQUEST_TIMEOUT_MS,
): Promise<BacklogSearchItemPeopleResult> {
  const found = await findPeople(config, request, timeoutMs);
  const mentions = found.map(({ id, displayName, email }): BacklogPerson => ({
    id,
    displayName,
    ...(email ? { email } : {}),
  }));
  return { people: distinctPeople(mentions, request.limit) };
}

/** The most people `searchAssignees` returns, whatever the limit. */
const MAX_ASSIGNEES = 20;

/**
 * People to assign the item to, for the settle dialog's Assignee field: the
 * same people as the @ suggestions, from the same searches, but by
 * uniqueName, the id `System.AssignedTo` takes. Anyone without a uniqueName
 * is skipped. An empty query needs only Work Items (Read); a typed one also
 * searches the organization, which needs Identity (Read).
 */
export async function searchAzureAssignees(
  config: AzureDevOpsConnectionInput,
  request: BacklogSearchAssigneesRequest,
  /** Tests pass a shorter one. */
  timeoutMs = PEOPLE_REQUEST_TIMEOUT_MS,
): Promise<BacklogSearchAssigneesResult> {
  const found = await findPeople(config, request, timeoutMs);
  const assignees = found.flatMap(
    (candidate) => assigneeOf(candidate, candidate.email) ?? [],
  );
  return {
    people: distinctPeople(assignees, Math.min(request.limit, MAX_ASSIGNEES)),
  };
}

/** How many of a settled item's newest comments a sync reads. */
const SETTLED_COMMENT_PAGE = 20;
/** Settled items whose comments are read at the same time. */
const SETTLED_COMMENT_CONCURRENCY = 5;

/**
 * How long a sync spends on comments. Ajour gives the whole sync 30 seconds,
 * and the rest of it has already run, so this stays well within it.
 */
export interface CommentFactsLimits {
  budgetMs: number;
  requestTimeoutMs: number;
  /** Picks where the older items start; tests pass a fixed one. */
  random?: () => number;
}
const COMMENT_FACTS_LIMITS: CommentFactsLimits = {
  budgetMs: 10_000,
  requestTimeoutMs: 4_000,
};

/**
 * The order a sync reads settled items in: most recently settled first, from
 * a random point each sync, so no item keeps losing the budget to the same
 * others. Within a batch, items changed since their settle still go first.
 */
export function commentFactsOrder<Entry extends { since: number }>(
  entries: readonly Entry[],
  random: () => number = Math.random,
): Entry[] {
  const byRecency = [...entries].sort(
    (left, right) => right.since - left.since,
  );
  const start = Math.floor(random() * byRecency.length);
  return [...byRecency.slice(start), ...byRecency.slice(0, start)];
}

/** The most work items one batch request names. */
const WORK_ITEM_BATCH_SIZE = 200;

/** The project of each work item, and when it last changed, in one request. */
async function fetchSettledDetails(
  config: AzureDevOpsConnectionInput,
  ids: number[],
  signal: AbortSignal,
) {
  const details = new Map<number, { project: string; changedAt?: number }>();
  const batch = await requestAzureDevOps<{ value?: (AzureWorkItem | null)[] }>(
    config,
    "/_apis/wit/workitemsbatch",
    {
      method: "POST",
      query: { "api-version": "7.1" },
      body: JSON.stringify({
        ids,
        fields: ["System.TeamProject", "System.ChangedDate"],
        errorPolicy: "omit",
      }),
      signal,
    },
  );
  for (const workItem of batch.value ?? []) {
    const project = workItem ? getProjectName(workItem) : undefined;
    if (!workItem || !project) continue;
    const changed = workItem.fields?.["System.ChangedDate"];
    const changedAt = typeof changed === "string" ? Date.parse(changed) : NaN;
    details.set(workItem.id, {
      project,
      ...(Number.isFinite(changedAt) ? { changedAt } : {}),
    });
  }
  return details;
}

/**
 * The comments posted on settled items since they were settled, without their
 * text, so Ajour can return an item someone else commented on (its ADR 0008).
 *
 * Best effort, within a time budget: an item whose comments fail or don't fit
 * is skipped, and the sync goes on with what was found. Ajour asks again at
 * the next sync. Items go 200 at a time in `commentFactsOrder`, each batch's
 * projects then its comments, so a large backlog still gets its comments
 * read. A comment changes its work item, so within a batch the items changed
 * since their settle are read first.
 */
export async function findAzureCommentFacts(
  config: AzureDevOpsConnectionInput,
  workItems: ConnectorSyncWorkItem[],
  limits: CommentFactsLimits = COMMENT_FACTS_LIMITS,
  /** The user as a comment author, when the sync has read it already. */
  knownViewer?: BacklogPerson,
): Promise<{
  viewer?: BacklogPerson;
  commentFacts: BacklogItemCommentFacts[];
}> {
  const settled = commentFactsOrder(
    workItems.flatMap((workItem) => {
      const since = workItem.commentsSince
        ? Date.parse(workItem.commentsSince)
        : NaN;
      const id = parseAzureWorkItemId(
        workItem.sourceId,
        config.organizationUrl,
      );
      return Number.isFinite(since) && id !== null
        ? [{ localWorkItemId: workItem.localWorkItemId, id, since }]
        : [];
    }),
    limits.random,
  );
  if (settled.length === 0) return { commentFacts: [] };

  const deadline = Date.now() + limits.budgetMs;
  const signal = () =>
    AbortSignal.timeout(
      Math.max(1, Math.min(limits.requestTimeoutMs, deadline - Date.now())),
    );

  let viewer: BacklogPerson;
  try {
    viewer = knownViewer ?? (await fetchViewer(config, { signal: signal() }));
  } catch {
    return { commentFacts: [] };
  }

  const readComments = async (
    entry: (typeof settled)[number],
    project: string,
  ): Promise<BacklogItemCommentFacts | null> => {
    try {
      const page = await requestAzureDevOps<AzureCommentList>(
        config,
        `/${encodeURIComponent(project)}/_apis/wit/workItems/${entry.id}/comments`,
        {
          query: {
            $top: SETTLED_COMMENT_PAGE,
            order: "desc",
            "api-version": COMMENTS_API_VERSION,
          },
          signal: signal(),
        },
      );
      const comments = (page.comments ?? []).flatMap(
        (comment): BacklogCommentFact[] =>
          !comment.isDeleted &&
          comment.createdDate &&
          Date.parse(comment.createdDate) > entry.since
            ? [
                {
                  id: String(comment.id),
                  author: person(comment.createdBy),
                  createdAt: comment.createdDate,
                  // Both formats name a mentioned person by identity id.
                  ...((comment.text ?? "").toLowerCase().includes(viewer.id)
                    ? { mentionsViewer: true }
                    : {}),
                },
              ]
            : [],
      );
      return comments.length > 0
        ? { localWorkItemId: entry.localWorkItemId, comments }
        : null;
    } catch {
      return null;
    }
  };

  const commentFacts: BacklogItemCommentFacts[] = [];
  for (let start = 0; start < settled.length; start += WORK_ITEM_BATCH_SIZE) {
    if (Date.now() >= deadline) break;
    const batch = settled.slice(start, start + WORK_ITEM_BATCH_SIZE);
    let details: Awaited<ReturnType<typeof fetchSettledDetails>>;
    try {
      details = await fetchSettledDetails(
        config,
        batch.map((entry) => entry.id),
        signal(),
      );
    } catch {
      continue;
    }
    const changedSinceSettle = (entry: (typeof settled)[number]) => {
      const changedAt = details.get(entry.id)?.changedAt;
      return changedAt === undefined || changedAt > entry.since;
    };
    const ordered = batch
      .filter((entry) => details.has(entry.id))
      .sort(
        (left, right) =>
          Number(changedSinceSettle(right)) - Number(changedSinceSettle(left)),
      );
    for (
      let group = 0;
      group < ordered.length;
      group += SETTLED_COMMENT_CONCURRENCY
    ) {
      if (Date.now() >= deadline) break;
      const found = await Promise.all(
        ordered
          .slice(group, group + SETTLED_COMMENT_CONCURRENCY)
          .map((entry) => readComments(entry, details.get(entry.id)!.project)),
      );
      for (const facts of found) {
        if (facts) commentFacts.push(facts);
      }
    }
  }
  return { viewer, commentFacts };
}
