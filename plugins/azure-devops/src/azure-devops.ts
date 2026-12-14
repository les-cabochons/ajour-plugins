import { organizationRootUrl } from "./pull-request-config.ts";
import type {} from "@ajour/plugin-sdk/globals";
import type {
  AzureDevOpsQueryScope,
  BacklogPerson,
  ConnectorContextItem,
  ConnectorImportCandidateInput,
  ConnectorPluginSyncResult,
  ConnectorSyncFieldUpdate,
  ConnectorSyncWorkItem,
  ConnectorSyncWorkItemUpdate,
} from "./contract.ts";
import { resolveEstimateSyncAction } from "./estimate-sync.ts";
import { htmlToMarkdown } from "./html-markdown.ts";
import { describeWorkItem } from "./description.ts";
import { hiddenTypeClauses, isHiddenTypeName } from "./hidden-types.ts";
import {
  anySpecRule,
  isSpec,
  rulesFor,
  specCondition,
  type SpecFacts,
  type SpecTrees,
} from "./spec-trees.ts";
import type { TypeOverrides } from "./type-overrides.ts";
import {
  priorityLevelForValue,
  type PriorityLevelRanges,
} from "./priority-levels.ts";
import {
  createStateCategoryResolver,
  type AzureStateInfo,
} from "./state-categories.ts";

export interface AzureDevOpsConnectionInput {
  /** The connection `ajour.http` sends through. */
  id: string;
  label: string;
  tenantLabel: string;
  /**
   * The Organization URL the user saved, which Ajour's broker builds every
   * request's address from. API 3 project URLs remain valid and retain their
   * source-ID prefix; cloud requests can use a derived organization root.
   */
  organizationUrl: string;
  project?: string;
  /** The connection's access choices that are on, such as `editWorkItems`. */
  access: readonly string[];
  queryScope: AzureDevOpsQueryScope;
  priorityFieldName?: string;
  /** Which values of the priority field map to each Ajour level. */
  priorityLevels: PriorityLevelRanges;
  originalEstimateFieldName?: string;
  remainingEstimateFieldName?: string;
  completedEstimateFieldName?: string;
  /**
   * The estimate fields a work item type uses instead of the three above, by
   * type name, then by the id of the field it replaces, such as
   * `{ "Task": { "originalEstimateFieldName": "Original Estimate" } }`.
   */
  estimateFieldsByType?: TypeOverrides;
  autoSync?: boolean;
  autoSyncIntervalMinutes?: number;
}

const MAX_CANDIDATE_NOTE_LENGTH = 4000;
/** The most work items one `workitemsbatch` request takes. */
const BATCH_SIZE = 200;
/** The most work items the sync's query returns, the most recently changed first. */
const WIQL_TOP = 200;

/** Ajour's limits for an item's texts. */
const MAX_TITLE_LENGTH = 240;
const MAX_NAME_LENGTH = 120;
const MAX_OWNER_LENGTH = 240;

/**
 * Ajour measures a sync result with v8's serializer and refuses one over
 * 8 MiB (`MAX_PLUGIN_RESULT_BYTES`), failing the whole sync. Context items
 * fill at most a quarter of that, and never take the result past three
 * quarters, so a sync never fails because of them.
 */
const RESULT_LIMIT_BYTES = 8 * 1024 * 1024;
const CONTEXT_BUDGET_BYTES = RESULT_LIMIT_BYTES / 4;
const RESULT_BUDGET_BYTES = (RESULT_LIMIT_BYTES * 3) / 4;

/**
 * How many work items of the spec trees one sync may return: the open ones
 * and the done ones Ajour tracks. Past it the sync fails rather than return
 * part of a tree, which Ajour would read as items that left the tree and
 * archive.
 */
const MAX_TREE_ITEMS = 2000;
/**
 * How many work items of the spec trees one sync may read, done ones
 * included. Done items are read to find the open ones under them, so specs
 * whose finished work runs to thousands of items still sync. At 200 a
 * batch, that is at most 100 reads per full sync.
 */
const MAX_TREE_READS = 10_000;
/**
 * How many of the user's own open work items the search for their specs
 * may find. Past it the sync fails: leaving the older ones out would drop
 * their trees, which Ajour would archive.
 */
const MAX_AUTHORED_SPECS = 1000;
/** How far up the parents of the user's items the walk to their spec goes. */
const MAX_ANCESTOR_DEPTH = 20;

interface AzureWiqlResponse {
  workItems?: Array<{
    id: number;
  }>;
}

export interface AzureWorkItemRelation {
  rel?: string;
  url?: string;
}

export interface AzureWorkItem {
  id: number;
  /** The item's revision, which a write can test. */
  rev?: number;
  fields?: Record<string, unknown>;
  relations?: AzureWorkItemRelation[];
  /** The format of each multiline field, such as "Markdown" or "Html". */
  multilineFieldsFormat?: Record<string, unknown>;
}

interface AzureWorkItemBatchResponse {
  value?: (AzureWorkItem | null)[];
}

interface AzureFieldDefinition {
  name?: string;
  referenceName?: string;
  type?: string;
  isQueryable?: boolean;
}

interface AzureFieldListResponse {
  value?: AzureFieldDefinition[];
}

interface AzureDevOpsImportFetchResult {
  items: ConnectorImportCandidateInput[];
}

interface AzureDevOpsSyncContext {
  /** The candidates: the open work items the query found, or the ones asked for. */
  items: ConnectorImportCandidateInput[];
  itemsBySourceId: Map<string, ConnectorImportCandidateInput>;
  /** The candidates' work items, in the order of `items`. */
  candidateItems: AzureWorkItem[];
  /** Whether the candidates include spec trees. */
  hasSpecTrees: boolean;
  /** Every fetched work item, open or not, with its state category: the query's and the candidates' parents. */
  allItems: Map<number, AzureWorkItem>;
  /**
   * The items the query or the asked source ids found, without the parents
   * fetched only for context.
   */
  baseIds: Set<number>;
  stateInfo: Map<number, AzureStateInfo>;
  resolver: ReturnType<typeof createStateCategoryResolver>;
  fields: AzureMappedFields;
}

/** The three estimate fields, resolved against the organization's field list. */
interface AzureEstimateFields {
  originalEstimateField?: AzureResolvedFieldMetadata;
  remainingEstimateField?: AzureResolvedFieldMetadata;
  completedEstimateField?: AzureResolvedFieldMetadata;
}

/** The connection's priority and estimate fields, and the estimate fields of each type that has its own. */
interface AzureMappedFields extends AzureEstimateFields {
  priorityField?: AzureResolvedFieldMetadata;
  /**
   * By work item type name, trimmed and lower case. Each entry holds all
   * three fields: the type's own, or the connection's where it has none.
   */
  estimateFieldsByType: ReadonlyMap<string, AzureEstimateFields>;
}

export interface AzureResolvedFieldMetadata {
  configuredName: string;
  resolvedName: string;
  resolvedReferenceName: string;
  type?: string;
  isQueryable?: boolean;
}

export interface AzureDevOpsConnectionValidationResult {
  priorityField?: AzureResolvedFieldMetadata;
  originalEstimateField?: AzureResolvedFieldMetadata;
  remainingEstimateField?: AzureResolvedFieldMetadata;
  completedEstimateField?: AzureResolvedFieldMetadata;
}

const BASE_REQUESTED_WORK_ITEM_FIELDS = [
  "System.Id",
  "System.Title",
  "System.Description",
  "System.State",
  "System.AssignedTo",
  "System.Tags",
  "System.IterationPath",
  "System.TeamProject",
  "System.WorkItemType",
] as const;

/**
 * What a context item needs of a work item, with the tags a done item
 * reports: no description.
 */
const CONTEXT_WORK_ITEM_FIELDS = [
  "System.Id",
  "System.Title",
  "System.State",
  "System.AssignedTo",
  "System.Tags",
  "System.TeamProject",
  "System.WorkItemType",
] as const;

function normalizeOrganizationUrl(value: string) {
  return value.replace(/\/+$/, "");
}

export function normalizeDisplayValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  if (value && typeof value === "object") {
    const displayName =
      "displayName" in value
        ? normalizeDisplayValue(value.displayName)
        : undefined;
    const uniqueName =
      "uniqueName" in value
        ? normalizeDisplayValue(value.uniqueName)
        : undefined;
    return displayName ?? uniqueName;
  }

  return undefined;
}

/** An account name that is an email, as Azure DevOps names most users. */
export function emailOf(...candidates: unknown[]) {
  for (const candidate of candidates) {
    if (
      typeof candidate === "string" &&
      /^[^\s@]+@[^\s@]+$/.test(candidate.trim())
    ) {
      return candidate.trim();
    }
  }
  return undefined;
}

/** The longest id, name or email Ajour takes for an assignee. */
const MAX_ASSIGNEE_TEXT = 400;

/**
 * An identity as an assignee, by its uniqueName, the id `System.AssignedTo`
 * takes on write. None without a uniqueName, or with one too long for Ajour.
 */
export function assigneeOf(
  identity: unknown,
  email?: string,
): BacklogPerson | undefined {
  if (!identity || typeof identity !== "object") return undefined;
  const { uniqueName, displayName } = identity as {
    uniqueName?: unknown;
    displayName?: unknown;
  };
  const id = typeof uniqueName === "string" ? uniqueName.trim() : "";
  if (!id || id.length > MAX_ASSIGNEE_TEXT) return undefined;
  const name = (typeof displayName === "string" && displayName.trim()) || id;
  const mail = email ?? emailOf(id);
  return {
    id,
    displayName: name.slice(0, MAX_ASSIGNEE_TEXT),
    ...(mail && mail.length <= MAX_ASSIGNEE_TEXT ? { email: mail } : {}),
  };
}

function normalizeDescriptionValue(
  value: unknown,
  format: unknown,
): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  // Since 2025 a work item can store its description as Markdown instead of
  // HTML; the format is the last editor's choice, per field.
  if (typeof format === "string" && format.toLowerCase() === "markdown") {
    const markdown = value.replace(/\r\n?/g, "\n").trim();
    return markdown.length > 0 ? markdown : undefined;
  }

  return htmlToMarkdown(value);
}

function normalizeConfiguredFieldName(
  value: string | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function normalizeLookupValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed.toLowerCase() : undefined;
}

/**
 * The priority field's value when it is a whole number. Picklist fields hold
 * it as text. A fractional value falls outside every range, so it has no level.
 */
export function parsePriorityValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }

    const parsed = Number(trimmed);
    if (Number.isInteger(parsed)) {
      return parsed;
    }
  }

  return undefined;
}

function parseEstimateValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.round(value * 10_000) / 10_000);
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }

    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      return Math.max(0, Math.round(parsed * 10_000) / 10_000);
    }
  }

  return undefined;
}

/** The text cut to `max` characters, ending in "...", as Ajour takes it. */
function clampText(value: string, max: number) {
  const trimmed = value.trim();
  return trimmed.length <= max
    ? trimmed
    : `${trimmed.slice(0, max - 3).trimEnd()}...`;
}

function clampNote(value: string) {
  return clampText(value, MAX_CANDIDATE_NOTE_LENGTH);
}

export function getProjectName(workItem: AzureWorkItem) {
  return normalizeDisplayValue(workItem.fields?.["System.TeamProject"]);
}

export function parseRelatedWorkItemId(
  relation: AzureWorkItemRelation | undefined,
): number | null {
  const url = relation?.url;
  if (!url) {
    return null;
  }

  const match = url.match(/\/workItems\/(\d+)(?:$|[/?#])/i);
  if (!match) {
    return null;
  }

  return Number(match[1]);
}

/**
 * The done states of Azure DevOps' Agile, Scrum, CMMI and Basic processes:
 * their Completed and Removed categories. WIQL has no documented way to ask
 * by state category on both Azure DevOps Services and Server, so the query
 * names them. A done item comes from its tracked id instead.
 */
const DONE_STATE_NAMES = ["Closed", "Done", "Removed"] as const;

/** The WIQL clause that leaves out the done states. */
const OPEN_STATE_CLAUSE = `[System.State] NOT IN (${DONE_STATE_NAMES.map((name) => `'${name}'`).join(", ")})`;

/**
 * The open items of every work item type but the hidden and test ones, in
 * the connection's scope, or only those of `ids`.
 */
function buildBaseWiqlQuery(
  queryScope: AzureDevOpsConnectionInput["queryScope"],
  ids?: readonly number[],
  /**
   * A changed-since sync (les-cabochons/ajour#1073): only the items changed
   * at or after it, done ones included, so Ajour archives the ones that
   * closed.
   */
  changedSince?: string,
) {
  const clauses = [
    ...hiddenTypeClauses(),
    ...(changedSince
      ? [`[System.ChangedDate] >= '${wiqlTime(changedSince)}'`]
      : [OPEN_STATE_CLAUSE]),
    ...(queryScope === "assigned_to_me" ? ["[System.AssignedTo] = @Me"] : []),
    ...(ids ? [`[System.Id] IN (${ids.join(", ")})`] : []),
  ];

  return `SELECT [System.Id]
FROM WorkItems
WHERE ${clauses.join("\n  AND ")}
ORDER BY [System.ChangedDate] DESC`;
}

/**
 * The user's open work items, of every type but the hidden ones, that a
 * spec rule could match (`condition`, empty for any), after the id `after`:
 * a page of the search for the specs they created, by id.
 */
function buildAuthoredSpecsQuery(condition: string, after: number) {
  const clauses = [
    ...hiddenTypeClauses(),
    OPEN_STATE_CLAUSE,
    "[System.CreatedBy] = @Me",
    ...(condition ? [condition] : []),
    `[System.Id] > ${after}`,
  ];
  return `SELECT [System.Id]
FROM WorkItems
WHERE ${clauses.join("\n  AND ")}
ORDER BY [System.Id]`;
}

/**
 * The time a changed-since sync asks from, as WIQL reads it: an ISO time,
 * rebuilt so nothing else reaches the query.
 */
function wiqlTime(changedSince: string) {
  const time = new Date(changedSince);
  if (Number.isNaN(time.getTime()))
    throw new Error(`"${changedSince}" is not a time Azure DevOps can query.`);
  return time.toISOString();
}

/** What `ajour.http` answers. */
export type AzureResponse = Awaited<ReturnType<typeof ajour.http>>;

export type AzureQuery = Record<string, string | number | boolean>;

export interface AzureRequestInit {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** A derived host the manifest declares, such as `identities`. Absent: the Organization URL. */
  host?: string;
  /** The query string, such as `api-version`. The path holds none. */
  query?: AzureQuery;
  /** A JSON body, as text. */
  body?: string;
  /** The body's type: `application/json` unless set, such as `application/json-patch+json`. */
  contentType?: string;
  /** The answer's type: `application/json` unless set, such as `image/svg+xml`. */
  accept?: string;
  /**
   * `manual` hands a redirect back as it is: the broker doesn't follow it,
   * as it otherwise follows one on the same address. A create asks for it,
   * since what a followed redirect answers isn't the create's answer.
   */
  redirect?: "manual";
  signal?: AbortSignal;
}

export const TOKEN_REJECTED =
  "Azure DevOps rejected the token. Check that it is valid, not expired, and allowed in this organization.";

/**
 * Whether the answer is how Azure DevOps turns a token away: 401, or a 203
 * with its sign-in page, or a redirect to sign in. Ajour's broker hands a
 * redirect to another host back as it is, without following it.
 */
export function isRejectedToken(response: Pick<AzureResponse, "status">) {
  return (
    response.status === 401 ||
    response.status === 203 ||
    (response.status >= 300 && response.status < 400)
  );
}

/**
 * Sends one request through `ajour.http`. Ajour's broker builds the address
 * from the Organization URL the user saved, or from a derived host, and
 * attaches the personal access token as Basic credentials: the plugin names
 * neither. `Accept` goes on every request, and `Content-Type` only with a
 * body.
 */
export async function sendAzureDevOps(
  config: Pick<AzureDevOpsConnectionInput, "id"> & { organizationUrl?: string },
  path: string,
  init: AzureRequestInit = {},
): Promise<AzureResponse> {
  const hasBody = init.body !== undefined;
  let host = init.host;
  if (config.organizationUrl) {
    const saved = new URL(config.organizationUrl);
    const root = new URL(organizationRootUrl(config.organizationUrl));
    if (
      saved.pathname.replace(/\/+$/, "") !== root.pathname.replace(/\/+$/, "")
    ) {
      // These manifest forms start at the cloud host root. The saved URL
      // remains the source-ID prefix, so existing tracked items still match.
      if (host === undefined) {
        host = "organization";
        path = root.pathname.replace(/\/+$/, "") + path;
      } else if (host === "identities" && saved.hostname === "dev.azure.com") {
        host = "organizationIdentities";
        path = root.pathname.replace(/\/+$/, "") + path;
      }
    }
  }
  try {
    return await ajour.http({
      connectionId: config.id,
      ...(host !== undefined ? { host } : {}),
      method: init.method ?? "GET",
      path,
      ...(init.query !== undefined ? { query: init.query } : {}),
      headers: {
        Accept: init.accept ?? "application/json",
        ...(hasBody
          ? { "Content-Type": init.contentType ?? "application/json" }
          : {}),
      },
      ...(hasBody ? { body: init.body } : {}),
      ...(init.redirect !== undefined ? { redirect: init.redirect } : {}),
      ...(init.signal !== undefined ? { signal: init.signal } : {}),
    });
  } catch (error) {
    throw new Error(
      `Azure DevOps request failed: ${error instanceof Error ? error.message : "Network error"}`,
      { cause: error },
    );
  }
}

/**
 * The oldest server the plugin works with. It sends REST api-version 7.1,
 * which Azure DevOps Server has since 2022.1 (Microsoft's "API and TFS
 * version mapping"); 2022.0 has 7.0, and the plugin doesn't step down.
 */
const MINIMUM_SERVER = "Azure DevOps Server 2022.1";

export const SERVER_TOO_OLD = `This Azure DevOps Server is older than Ajour supports. Ajour needs ${MINIMUM_SERVER} or later.`;

/**
 * Whether a failed answer says the server doesn't have the api-version
 * asked for. The plugin's preview versions are all 7.1 ones, which 2022.1
 * has too, so the same answer to one still means an older server.
 */
function isVersionOutOfRange(payload: { typeKey?: unknown; message?: unknown } | null) {
  return (
    payload?.typeKey === "VssVersionOutOfRangeException" ||
    (typeof payload?.message === "string" && /REST API version .* is out of range/i.test(payload.message))
  );
}

/** Azure DevOps's message in a failed answer, or a plain one. */
export function errorMessageOf(payload: { message?: unknown } | null) {
  return typeof payload?.message === "string" && payload.message.trim() ? payload.message.trim() : "Request failed";
}

/** A request Azure DevOps refused, with its HTTP status and error type. */
export class AzureRequestError extends Error {
  readonly status: number;
  readonly typeKey: string | undefined;

  constructor(message: string, status: number, typeKey?: string) {
    super(message);
    this.status = status;
    this.typeKey = typeKey;
  }
}

/**
 * A failed answer's error: that the server is older than the plugin needs,
 * or Azure DevOps's status and `detail`, by default its message. An answer
 * that isn't JSON has no message.
 */
export async function failureOf(response: AzureResponse, detail?: string) {
  const payload = (await response.json().catch(() => null)) as { message?: unknown; typeKey?: unknown } | null;
  if (isVersionOutOfRange(payload)) return new Error(SERVER_TOO_OLD);
  return new AzureRequestError(
    `Azure DevOps request failed (${response.status}): ${detail ?? errorMessageOf(payload)}`,
    response.status,
    typeof payload?.typeKey === "string" ? payload.typeKey : undefined,
  );
}

export async function requestAzureDevOps<T>(
  config: Pick<AzureDevOpsConnectionInput, "id"> & { organizationUrl?: string },
  path: string,
  init?: AzureRequestInit,
): Promise<T> {
  const response = await sendAzureDevOps(config, path, init);

  // A 203 sign-in page or a redirect to sign in is not the answer asked for.
  if (
    response.status === 203 ||
    (response.status >= 300 && response.status < 400)
  ) {
    throw new Error(TOKEN_REJECTED);
  }

  if (!response.ok) throw await failureOf(response);

  // A delete answers 204 with no body.
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** Preserve a saved project's query scope while other endpoints name their own project. */
function projectQueryPath(organizationUrl: string) {
  const saved = new URL(organizationUrl);
  const root = new URL(organizationRootUrl(organizationUrl));
  const suffix = saved.pathname
    .slice(root.pathname.replace(/\/+$/, "").length)
    .split("/")
    .filter(Boolean);
  if (
    saved.hostname.endsWith(".visualstudio.com") &&
    suffix[0]?.toLowerCase() === "defaultcollection"
  )
    suffix.shift();
  return suffix[0] ? `/${suffix[0]}/_apis/wit/wiql` : "/_apis/wit/wiql";
}

async function executeWiqlQuery(
  config: AzureDevOpsConnectionInput,
  query: string,
  {
    changedSince = false,
    top,
  }: {
    /**
     * A changed-since sync (les-cabochons/ajour#1073): compare dates to the
     * second, not the day, and fail rather than answer part of the list when
     * more items changed than the query reads. It asks for one item more
     * than it reads to tell.
     */
    changedSince?: boolean;
    /** How many ids the query may answer, when not `WIQL_TOP`. */
    top?: number;
  } = {},
): Promise<number[]> {
  const response = await requestAzureDevOps<AzureWiqlResponse>(
    config,
    projectQueryPath(config.organizationUrl),
    {
      method: "POST",
      query: {
        $top: top ?? (changedSince ? WIQL_TOP + 1 : WIQL_TOP),
        ...(changedSince ? { timePrecision: true } : {}),
        "api-version": "7.1",
      },
      body: JSON.stringify({ query }),
    },
  );

  const ids = (response.workItems ?? []).map((item) => item.id);
  if (changedSince && ids.length > WIQL_TOP)
    throw new Error(
      `More than ${WIQL_TOP} work items changed since the last full sync. A full sync reads them.`,
    );
  return ids;
}

function chunkValues(values: number[], chunkSize: number) {
  const chunks: number[][] = [];
  for (let index = 0; index < values.length; index += chunkSize) {
    chunks.push(values.slice(index, index + chunkSize));
  }
  return chunks;
}

function requireSingleFieldMatch(
  configuredFieldName: string,
  matches: AzureFieldDefinition[],
  matchKind: "display name" | "reference name",
) {
  if (matches.length === 1) {
    return matches[0];
  }

  if (matches.length > 1) {
    const references = matches
      .map((field) => field.referenceName)
      .filter((value): value is string => Boolean(value))
      .sort((left, right) => left.localeCompare(right));
    throw new Error(
      `Azure DevOps field "${configuredFieldName}" matched multiple fields by ${matchKind}. Use the exact reference name instead${references.length > 0 ? `: ${references.join(", ")}` : "."}`,
    );
  }

  return undefined;
}

/** The organization's field list, read on first use and shared by later lookups. */
export type AzureFieldList = () => Promise<AzureFieldDefinition[]>;

/**
 * Reads the organization's field list at most once, however many fields are
 * resolved against it. The list can be large, so a sync reads it once.
 */
export function azureFieldList(config: AzureDevOpsConnectionInput): AzureFieldList {
  let fields: Promise<AzureFieldDefinition[]> | undefined;
  return () =>
    (fields ??= requestAzureDevOps<AzureFieldListResponse>(
      config,
      "/_apis/wit/fields",
      { query: { "api-version": "7.1" } },
    ).then((response) => response.value ?? []));
}

/**
 * Finds a configured field by reference name, then by display name. Pass the
 * same `fieldList` to resolve several fields with one read of the list.
 */
export async function resolveAzureFieldMetadata(
  config: AzureDevOpsConnectionInput,
  configuredFieldName: string | undefined,
  fieldList: AzureFieldList = azureFieldList(config),
): Promise<AzureResolvedFieldMetadata | undefined> {
  const normalizedConfiguredFieldName =
    normalizeConfiguredFieldName(configuredFieldName);
  if (!normalizedConfiguredFieldName) {
    return undefined;
  }

  const normalizedLookupValue = normalizeLookupValue(
    normalizedConfiguredFieldName,
  );
  const fields = await fieldList();

  const referenceNameMatch = requireSingleFieldMatch(
    normalizedConfiguredFieldName,
    fields.filter(
      (field) =>
        normalizeLookupValue(field.referenceName) === normalizedLookupValue,
    ),
    "reference name",
  );
  if (referenceNameMatch?.referenceName) {
    return {
      configuredName: normalizedConfiguredFieldName,
      resolvedName:
        referenceNameMatch.name?.trim() || normalizedConfiguredFieldName,
      resolvedReferenceName: referenceNameMatch.referenceName,
      type: referenceNameMatch.type?.trim() || undefined,
      isQueryable: referenceNameMatch.isQueryable,
    };
  }

  const displayNameMatch = requireSingleFieldMatch(
    normalizedConfiguredFieldName,
    fields.filter(
      (field) => normalizeLookupValue(field.name) === normalizedLookupValue,
    ),
    "display name",
  );
  if (displayNameMatch?.referenceName) {
    return {
      configuredName: normalizedConfiguredFieldName,
      resolvedName:
        displayNameMatch.name?.trim() || normalizedConfiguredFieldName,
      resolvedReferenceName: displayNameMatch.referenceName,
      type: displayNameMatch.type?.trim() || undefined,
      isQueryable: displayNameMatch.isQueryable,
    };
  }

  throw new Error(
    `Azure DevOps field "${normalizedConfiguredFieldName}" was not found. Enter the display name shown in Azure DevOps or the exact reference name.`,
  );
}

/** Each estimate field, and the id of the connection field that names it. */
const ESTIMATE_FIELD_IDS = [
  ["originalEstimateField", "originalEstimateFieldName"],
  ["remainingEstimateField", "remainingEstimateFieldName"],
  ["completedEstimateField", "completedEstimateFieldName"],
] as const;

/** The key a work item type's fields are kept under: `System.WorkItemType` matches trimmed, in any case. */
function workItemTypeKey(workItemType: string) {
  return workItemType.trim().toLowerCase();
}

/**
 * The connection's priority and estimate fields, then each type's own
 * estimate fields, resolved against one read of the field list. A field the
 * organization lacks throws; for a type's field, the message starts with the
 * type's name.
 */
async function resolveMappedFields(
  config: AzureDevOpsConnectionInput,
): Promise<AzureMappedFields> {
  const fieldList = azureFieldList(config);
  const resolve = (name: string | undefined) =>
    resolveAzureFieldMetadata(config, name, fieldList);
  const priorityField = await resolve(config.priorityFieldName);
  const connectionFields: AzureEstimateFields = {
    originalEstimateField: await resolve(config.originalEstimateFieldName),
    remainingEstimateField: await resolve(config.remainingEstimateFieldName),
    completedEstimateField: await resolve(config.completedEstimateFieldName),
  };
  const estimateFieldsByType = new Map<string, AzureEstimateFields>();
  for (const [typeName, names] of Object.entries(
    config.estimateFieldsByType ?? {},
  )) {
    const typeFields = { ...connectionFields };
    for (const [key, fieldId] of ESTIMATE_FIELD_IDS) {
      if (!names[fieldId]) continue;
      try {
        typeFields[key] = await resolve(names[fieldId]);
      } catch (error) {
        throw new Error(
          `${typeName.trim()}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    estimateFieldsByType.set(workItemTypeKey(typeName), typeFields);
  }
  return { priorityField, ...connectionFields, estimateFieldsByType };
}

/** The estimate fields an item of this type uses: its type's own, or the connection's. */
function estimateFieldsFor(
  fields: AzureMappedFields,
  workItemType: string | undefined,
): AzureEstimateFields {
  return (
    (workItemType &&
      fields.estimateFieldsByType.get(workItemTypeKey(workItemType))) ||
    fields
  );
}

/**
 * Each id's work item from the two batch answers. With `errorPolicy: "omit"`
 * the service answers null in place of an item that is gone or that the
 * token can't read, and the item is left out.
 */
function mergeWorkItemBatchResponses(
  ids: number[],
  fieldItems: (AzureWorkItem | null)[],
  relationItems: (AzureWorkItem | null)[],
): AzureWorkItem[] {
  const byId = (list: (AzureWorkItem | null)[]) =>
    new Map(
      list.flatMap((item) => (item ? [[item.id, item] as const] : [])),
    );
  const fieldItemsById = byId(fieldItems);
  const relationItemsById = byId(relationItems);

  return ids.flatMap((id) => {
    const fieldItem = fieldItemsById.get(id);
    const relationItem = relationItemsById.get(id);
    if (!fieldItem && !relationItem) {
      return [];
    }

    return [
      {
        ...relationItem,
        ...fieldItem,
        id,
        fields: fieldItem?.fields ?? relationItem?.fields,
        relations: relationItem?.relations ?? fieldItem?.relations,
        // Either response may carry the formats, so keep both.
        multilineFieldsFormat: {
          ...relationItem?.multilineFieldsFormat,
          ...fieldItem?.multilineFieldsFormat,
        },
      },
    ];
  });
}

/**
 * The work items, 200 to a batch, with `baseFields` and `additionalFields`,
 * and their links unless `relations` is false. Ids the token can't read are
 * left out.
 */
async function fetchWorkItems(
  config: AzureDevOpsConnectionInput,
  ids: number[],
  additionalFields: string[] = [],
  {
    baseFields = BASE_REQUESTED_WORK_ITEM_FIELDS,
    relations = true,
  }: { baseFields?: readonly string[]; relations?: boolean } = {},
): Promise<AzureWorkItem[]> {
  if (ids.length === 0) {
    return [];
  }

  const requestedFields = Array.from(
    new Set([...baseFields, ...additionalFields]),
  );

  const results = await Promise.all(
    chunkValues(ids, BATCH_SIZE).map(async (chunk) => {
      // Azure DevOps rejects combining `fields` with `$expand: "Relations"` for workitemsbatch.
      const [fieldResponse, relationResponse] = await Promise.all([
        requestAzureDevOps<AzureWorkItemBatchResponse>(
          config,
          "/_apis/wit/workitemsbatch",
          {
            method: "POST",
            query: { "api-version": "7.1" },
            body: JSON.stringify({
              ids: chunk,
              fields: requestedFields,
              errorPolicy: "omit",
            }),
          },
        ),
        relations
          ? requestAzureDevOps<AzureWorkItemBatchResponse>(
              config,
              "/_apis/wit/workitemsbatch",
              {
                method: "POST",
                query: { "api-version": "7.1" },
                body: JSON.stringify({
                  ids: chunk,
                  errorPolicy: "omit",
                  $expand: "Relations",
                }),
              },
            )
          : undefined,
      ]);

      return mergeWorkItemBatchResponses(
        chunk,
        fieldResponse.value ?? [],
        relationResponse?.value ?? [],
      );
    }),
  );

  return results.flat();
}

/**
 * The work items with `fetchWorkItems`' fields and links, one batch of 200
 * after another rather than all at once, so a large read never bursts.
 */
async function fetchWorkItemsInTurn(
  config: AzureDevOpsConnectionInput,
  ids: number[],
  additionalFields: string[],
  options: { baseFields?: readonly string[] } = {},
) {
  const items: AzureWorkItem[] = [];
  for (const chunk of chunkValues(ids, BATCH_SIZE)) {
    items.push(
      ...(await fetchWorkItems(config, chunk, additionalFields, options)),
    );
  }
  return items;
}

/** A JSON patch operation on a work item's links: add one at the end, or remove one by index. */
export type AzureRelationOperation =
  | { op: "add"; path: "/relations/-"; value: { rel: string; url: string } }
  | { op: "remove"; path: `/relations/${number}` };

/** Returns the updated work item, or undefined when there was nothing to write. */
export async function updateAzureWorkItemFields(
  config: AzureDevOpsConnectionInput,
  workItemId: string,
  // `null` clears the field.
  fields: Record<string, number | string | null>,
  /**
   * The revision the fields were read at: the update then applies only while
   * the item is still at it, so a value built from what was read, such as
   * System.Tags, never overwrites a change made since.
   */
  {
    atRevision,
    relations = [],
  }: {
    atRevision?: number;
    /** Links to add and remove after the fields, such as blockers (ajour#1093). */
    relations?: readonly AzureRelationOperation[];
  } = {},
): Promise<AzureWorkItem | undefined> {
  const operations: Array<{ op: string; path: string; value?: unknown }> = [
    ...Object.entries(fields).map(([fieldName, value]) =>
      value === null
        ? { op: "remove", path: `/fields/${fieldName}` }
        : { op: "add", path: `/fields/${fieldName}`, value },
    ),
    ...relations,
  ];
  if (operations.length === 0) {
    return undefined;
  }
  if (atRevision !== undefined) {
    operations.unshift({ op: "test", path: "/rev", value: atRevision });
  }

  return await requestAzureDevOps<AzureWorkItem>(
    config,
    `/_apis/wit/workitems/${encodeURIComponent(workItemId)}`,
    {
      method: "PATCH",
      query: { "api-version": "7.1" },
      contentType: "application/json-patch+json",
      body: JSON.stringify(operations),
    },
  );
}

async function fetchWorkItemTypeFieldReferences(
  config: AzureDevOpsConnectionInput,
  projectName: string,
  workItemType: string,
) {
  const response = await requestAzureDevOps<AzureFieldListResponse>(
    config,
    `/${encodeURIComponent(projectName)}/_apis/wit/workitemtypes/${encodeURIComponent(workItemType)}/fields`,
    { query: { "api-version": "7.1" } },
  );

  if (!Array.isArray(response.value)) {
    throw new Error(
      "Azure DevOps returned invalid work item type field metadata.",
    );
  }

  const fields = response.value;
  return new Set(
    fields.flatMap((field) => {
      if (!field || typeof field.referenceName !== "string") {
        return [];
      }

      const normalizedReferenceName = normalizeLookupValue(field.referenceName);
      return normalizedReferenceName ? [normalizedReferenceName] : [];
    }),
  );
}

function workItemTypeFieldCacheKey(projectName: string, workItemType: string) {
  return `${normalizeLookupValue(projectName)}\u0000${normalizeLookupValue(workItemType)}`;
}

export function buildSourceUrl(
  config: AzureDevOpsConnectionInput,
  workItem: AzureWorkItem,
) {
  const organizationUrl = normalizeOrganizationUrl(config.organizationUrl);
  const projectName = getProjectName(workItem) ?? config.project;
  const projectSegment = projectName
    ? `/${encodeURIComponent(projectName)}`
    : "";
  return `${organizationUrl}${projectSegment}/_workitems/edit/${workItem.id}`;
}

/**
 * The id Ajour already has for this work item, else the address of the work
 * item. Ajour keys synced items by source id, and a connection saved under an
 * older Ajour could name a project in its organization address, which put the
 * project twice in the id. Correcting the address must not make every item new.
 */
function resolveSourceId(
  config: AzureDevOpsConnectionInput,
  workItem: AzureWorkItem,
  localSourceIds: ReadonlyMap<number, string>,
) {
  return localSourceIds.get(workItem.id) ?? buildSourceUrl(config, workItem);
}

/** The ids Ajour already has for this connection's work items, by work item number. */
function indexLocalSourceIds(
  config: AzureDevOpsConnectionInput,
  workItems: readonly ConnectorSyncWorkItem[],
) {
  const localSourceIds = new Map<number, string>();
  for (const workItem of workItems) {
    const id = parseAzureWorkItemId(workItem.sourceId, config.organizationUrl);
    if (id !== null && !localSourceIds.has(id)) {
      localSourceIds.set(id, workItem.sourceId);
    }
  }
  return localSourceIds;
}

function buildCandidateNote(workItem: AzureWorkItem) {
  const description = normalizeDescriptionValue(
    workItem.fields?.["System.Description"],
    workItem.multilineFieldsFormat?.["System.Description"],
  );
  return description ? clampNote(description) : undefined;
}

function getParentId(workItem: AzureWorkItem): number | null {
  const relation = workItem.relations?.find(
    (candidate) => candidate.rel === "System.LinkTypes.Hierarchy-Reverse",
  );
  return parseRelatedWorkItemId(relation);
}

/**
 * The work items that block this one: its predecessors, the far ends of its
 * `System.LinkTypes.Dependency-Reverse` links (les-cabochons/ajour#1080).
 */
function getPredecessorIds(workItem: AzureWorkItem): number[] {
  return (workItem.relations ?? [])
    .filter(
      (candidate) => candidate.rel === "System.LinkTypes.Dependency-Reverse",
    )
    .map((candidate) => parseRelatedWorkItemId(candidate))
    .filter((candidate): candidate is number => candidate !== null);
}

/** The most blockers an item sends, as Ajour takes them. */
const MAX_BLOCKERS = 100;

/** The predecessors a sync read that it doesn't return, for context items. */
interface AzureBlockers {
  ids: number[];
  workItems: Map<number, AzureWorkItem>;
  stateInfo: Map<number, AzureStateInfo>;
}

/**
 * Puts each candidate's predecessors on it as `blockedBy`, by source id,
 * `[]` for none, its first 100 only, as Ajour keeps them. The candidates
 * came with their links; a predecessor the sync didn't read is read in
 * batches, fields only, so its source id names its project and Ajour learns
 * whether it is done. Those reads count against `MAX_TREE_READS` with the
 * rest of the sync's: past it, and for one the token can't read, the
 * predecessor is still named, by its address in the organization (or the
 * connection's project), so Ajour counts it as open. Returns those read,
 * for the context items.
 */
async function attachBlockers(
  config: AzureDevOpsConnectionInput,
  syncContext: AzureDevOpsSyncContext,
  localSourceIds: ReadonlyMap<number, string>,
): Promise<AzureBlockers> {
  const known = new Map(syncContext.allItems);
  for (const workItem of syncContext.candidateItems) known.set(workItem.id, workItem);
  const predecessorsOf = new Map(
    syncContext.candidateItems.map((workItem) => [
      String(workItem.id),
      [...new Set(getPredecessorIds(workItem))].slice(0, MAX_BLOCKERS),
    ]),
  );
  const wanted = new Set([...predecessorsOf.values()].flat());
  const readsLeft = Math.max(0, MAX_TREE_READS - syncContext.allItems.size);
  const missing = [...wanted].filter((id) => !known.has(id)).slice(0, readsLeft);
  // A batch at a time, so many predecessors never burst.
  const fetched: AzureWorkItem[] = [];
  for (const chunk of chunkValues(missing, BATCH_SIZE)) {
    fetched.push(
      ...(await fetchWorkItems(
        config,
        chunk,
        contextEstimateFields(syncContext.fields),
        { baseFields: CONTEXT_WORK_ITEM_FIELDS, relations: false },
      )),
    );
  }
  const workItems = new Map(fetched.map((workItem) => [workItem.id, workItem]));
  for (const workItem of fetched) known.set(workItem.id, workItem);
  const stateInfo = new Map(
    await describeWorkItemStates(syncContext.resolver, fetched),
  );
  for (const item of syncContext.items) {
    const predecessors = predecessorsOf.get(item.externalId);
    if (!predecessors) continue;
    item.blockedBy = [
      ...new Set(
        predecessors.map((id) => {
          const blocker = known.get(id);
          return blocker
            ? resolveSourceId(config, blocker, localSourceIds)
            : (localSourceIds.get(id) ?? buildSourceUrl(config, { id }));
        }),
      ),
    ];
  }
  return { ids: [...wanted], workItems, stateInfo };
}

function getChildIds(workItem: AzureWorkItem): number[] {
  return (workItem.relations ?? [])
    .filter(
      (candidate) => candidate.rel === "System.LinkTypes.Hierarchy-Forward",
    )
    .map((candidate) => parseRelatedWorkItemId(candidate))
    .filter((candidate): candidate is number => candidate !== null);
}

/**
 * A work item's `System.Tags`, "a; b", as labels: trimmed, at most 100, each
 * once. Azure DevOps compares tags ignoring case, and tags have no color.
 */
export function tagsOf(value: unknown): { name: string }[] {
  if (typeof value !== "string") return [];
  const seen = new Set<string>();
  const labels: { name: string }[] = [];
  for (const tag of value.split(";")) {
    const name = tag.trim().slice(0, 400);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    labels.push({ name });
  }
  return labels.slice(0, 100);
}

/** The texts every item carries, clamped to Ajour's limits; null without a title or a type. */
function itemTexts(workItem: AzureWorkItem) {
  const title = normalizeDisplayValue(workItem.fields?.["System.Title"]);
  const workItemType = normalizeDisplayValue(
    workItem.fields?.["System.WorkItemType"],
  );
  if (!title || !workItemType) return null;
  const state = normalizeDisplayValue(workItem.fields?.["System.State"]);
  const assignedTo = normalizeDisplayValue(
    workItem.fields?.["System.AssignedTo"],
  );
  return {
    title: clampText(title, MAX_TITLE_LENGTH),
    workItemType: clampText(workItemType, MAX_NAME_LENGTH),
    ...(state ? { state: clampText(state, MAX_NAME_LENGTH) } : {}),
    ...(assignedTo
      ? { assignedTo: clampText(assignedTo, MAX_OWNER_LENGTH) }
      : {}),
  };
}

/**
 * A candidate: an open work item of the query, of any type. Its parent link
 * is the parent's own source id, when the sync could read the parent. The
 * flat values are for an older Ajour, which still reads them: depth 0,
 * selectable, no children.
 */
function mapWorkItemToCandidate(
  config: AzureDevOpsConnectionInput,
  workItem: AzureWorkItem,
  allItems: Map<number, AzureWorkItem>,
  stateInfo: Map<number, AzureStateInfo>,
  localSourceIds: ReadonlyMap<number, string>,
  fieldReferences?: {
    priorityFieldReferenceName?: string;
    originalEstimateFieldReferenceName?: string;
    remainingEstimateFieldReferenceName?: string;
    completedEstimateFieldReferenceName?: string;
  },
): ConnectorImportCandidateInput | null {
  const texts = itemTexts(workItem);
  if (!texts || stateInfo.get(workItem.id)?.done) {
    return null;
  }
  const assignee = assigneeOf(workItem.fields?.["System.AssignedTo"]);
  const labels = tagsOf(workItem.fields?.["System.Tags"]);
  const projectName = getProjectName(workItem);
  const priority = fieldReferences?.priorityFieldReferenceName
    ? priorityLevelForValue(
        config.priorityLevels,
        parsePriorityValue(
          workItem.fields?.[fieldReferences.priorityFieldReferenceName],
        ),
      )
    : undefined;
  const estimate = (referenceName: string | undefined) =>
    referenceName
      ? parseEstimateValue(workItem.fields?.[referenceName])
      : undefined;
  const parentId = getParentId(workItem);
  const parent = parentId === null ? undefined : allItems.get(parentId);

  return {
    source: "azure_devops",
    connectionId: config.id,
    connectionLabel: config.label,
    tenantLabel: config.tenantLabel,
    sourceId: resolveSourceId(config, workItem, localSourceIds),
    externalId: String(workItem.id),
    sourceUrl: buildSourceUrl(config, workItem),
    title: texts.title,
    note: buildCandidateNote(workItem),
    description: describeWorkItem(workItem),
    projectName,
    workItemType: texts.workItemType,
    state: texts.state,
    stateCategory: stateInfo.get(workItem.id)?.category,
    stateDone: false,
    assignedTo: texts.assignedTo,
    ...(assignee ? { assignee } : {}),
    labels,
    priority,
    originalEstimateHours: estimate(
      fieldReferences?.originalEstimateFieldReferenceName,
    ),
    remainingEstimateHours: estimate(
      fieldReferences?.remainingEstimateFieldReferenceName,
    ),
    completedEstimateHours: estimate(
      fieldReferences?.completedEstimateFieldReferenceName,
    ),
    parentSourceId: parent
      ? resolveSourceId(config, parent, localSourceIds)
      : undefined,
    depth: 0,
    selectable: true,
    selected: true,
    childCount: 0,
  };
}

/** The state category of each work item, loading each type's states once. */
async function describeWorkItemStates(
  resolver: ReturnType<typeof createStateCategoryResolver>,
  workItems: Iterable<AzureWorkItem>,
) {
  const entries = await Promise.all(
    Array.from(workItems, async (workItem) => {
      const info = await resolver.describeState(
        getProjectName(workItem),
        normalizeDisplayValue(workItem.fields?.["System.WorkItemType"]),
        normalizeDisplayValue(workItem.fields?.["System.State"]),
      );
      return [workItem.id, info] as const;
    }),
  );
  return new Map(entries);
}

/**
 * The open work items in the connection's scope. A query that comes back
 * full may have left out older ones, so Ajour's own items it didn't return
 * are asked for by id, and those still in scope and open are kept: a cut
 * never reads as a removal.
 */
async function queryOpenWorkItems(
  config: AzureDevOpsConnectionInput,
  localSourceIds: ReadonlyMap<number, string>,
) {
  const ids = await executeWiqlQuery(
    config,
    buildBaseWiqlQuery(config.queryScope),
  );
  if (ids.length < WIQL_TOP) return ids;
  const found = new Set(ids);
  const missing = [...localSourceIds.keys()].filter((id) => !found.has(id));
  const kept = await Promise.all(
    chunkValues(missing, WIQL_TOP).map((chunk) =>
      executeWiqlQuery(config, buildBaseWiqlQuery(config.queryScope, chunk)),
    ),
  );
  return [...ids, ...kept.flat()];
}

/**
 * The ids of the user's open work items that a spec rule could match: the
 * search for the specs they created, a page of 200 at a time by id. Past
 * `MAX_AUTHORED_SPECS` the sync fails.
 */
async function queryAuthoredSpecIds(
  config: AzureDevOpsConnectionInput,
  scope: SpecTrees,
) {
  const condition = specCondition(scope);
  if (condition === null) return [];
  const ids: number[] = [];
  let after = 0;
  for (let page = 0; page < MAX_AUTHORED_SPECS / WIQL_TOP; page += 1) {
    // One id more than a page tells whether another follows.
    const found = await executeWiqlQuery(
      config,
      buildAuthoredSpecsQuery(condition, after),
      { top: WIQL_TOP + 1 },
    );
    ids.push(...found.slice(0, WIQL_TOP));
    if (found.length <= WIQL_TOP) return ids;
    after = found[WIQL_TOP - 1]!;
  }
  throw new Error(
    `More than ${MAX_AUTHORED_SPECS.toLocaleString("en-US")} open work items you created could be specs. Turn off the process profile, or give its spec rule a type or a tag. The sync was not applied.`,
  );
}

/** What the read of the spec trees starts from, and adds to. */
interface SpecTreeRead {
  /** The user's items: the query's, read whole. */
  baseItems: readonly AzureWorkItem[];
  /** Every work item read so far, by id. The tree's reads join it. */
  allItems: Map<number, AzureWorkItem>;
  /** The state category of each, by id. The tree's reads join it. */
  stateInfo: Map<number, AzureStateInfo>;
  resolver: ReturnType<typeof createStateCategoryResolver>;
  fields: AzureMappedFields;
  /** The fields a candidate reads beyond the base ones. */
  additionalFields: string[];
  localSourceIds: ReadonlyMap<number, string>;
}

/** A work item's type, trimmed; empty without one. */
function workItemTypeOf(item: AzureWorkItem) {
  return normalizeDisplayValue(item.fields?.["System.WorkItemType"]) ?? "";
}

/** What a spec rule reads of a work item. */
function specFactsOf(item: AzureWorkItem): SpecFacts {
  return {
    project: getProjectName(item) ?? "",
    type: workItemTypeOf(item),
    labels: tagsOf(item.fields?.["System.Tags"]).map((tag) => tag.name),
    hasParent: getParentId(item) !== null,
    childCount: getChildIds(item).length,
  };
}

/**
 * The reads of the spec trees: each adds the work items and their state
 * categories to `allItems` and `stateInfo`, and remembers which were read
 * whole, with every field a candidate takes, rather than a context item's.
 */
function specTreeReader(
  config: AzureDevOpsConnectionInput,
  read: SpecTreeRead,
) {
  const whole = new Set(read.baseItems.map((item) => item.id));
  return {
    isWhole: (id: number) => whole.has(id),
    isOpen: (item: AzureWorkItem) => !read.stateInfo.get(item.id)?.done,
    async read(ids: number[], asCandidates: boolean) {
      const fetched = asCandidates
        ? await fetchWorkItemsInTurn(config, ids, read.additionalFields)
        : await fetchWorkItemsInTurn(
            config,
            ids,
            contextEstimateFields(read.fields),
            { baseFields: CONTEXT_WORK_ITEM_FIELDS },
          );
      for (const [id, info] of await describeWorkItemStates(
        read.resolver,
        fetched,
      )) {
        read.stateInfo.set(id, info);
      }
      for (const item of fetched) {
        read.allItems.set(item.id, item);
        if (asCandidates) whole.add(item.id);
      }
    },
  };
}

type SpecTreeReader = ReturnType<typeof specTreeReader>;

/**
 * The items of the query that pull in a spec: under "Work items assigned to
 * me", all of them; under "Open tasks across organization", whose query
 * finds anyone's, only those assigned to the user, found by the scope's own
 * search narrowed to them and to the query's ids, 200 at a time. Someone
 * else's item never pulls in a spec, or the most recently changed items of
 * the whole organization would bring their trees, and keep them.
 */
async function itemsThatPullInSpecs(
  config: AzureDevOpsConnectionInput,
  baseItems: readonly AzureWorkItem[],
) {
  if (config.queryScope === "assigned_to_me") return baseItems;
  // One search after another, as the tree reads go, so a large tracked set
  // doesn't send many at once.
  const assigned = new Set<number>();
  for (const chunk of chunkValues(
    baseItems.map((item) => item.id),
    WIQL_TOP,
  )) {
    for (const id of await executeWiqlQuery(
      config,
      buildBaseWiqlQuery("assigned_to_me", chunk),
    )) {
      assigned.add(id);
    }
  }
  return baseItems.filter((item) => assigned.has(item.id));
}

/**
 * The open specs in scope, by id: each of the user's items that is a spec,
 * the nearest spec up the parents of the others (see
 * `itemsThatPullInSpecs`), and the specs the user created. A hidden type is
 * never a spec.
 */
async function findSpecs(
  config: AzureDevOpsConnectionInput,
  scope: SpecTrees,
  read: SpecTreeRead,
  reader: SpecTreeReader,
) {
  const { allItems } = read;
  const specIds = new Set<number>();
  const addSpec = (item: AzureWorkItem) => {
    if (reader.isOpen(item) && !isHiddenTypeName(workItemTypeOf(item)))
      specIds.add(item.id);
  };

  // Up the parents of each of the user's items to its nearest spec.
  let frontier = new Set<number>();
  for (const item of await itemsThatPullInSpecs(config, read.baseItems)) {
    const parentId = getParentId(item);
    if (isSpec(scope, specFactsOf(item))) addSpec(item);
    else if (parentId !== null) frontier.add(parentId);
  }
  const walked = new Set<number>();
  for (
    let depth = 0;
    frontier.size > 0 && depth < MAX_ANCESTOR_DEPTH;
    depth += 1
  ) {
    await reader.read([...frontier].filter((id) => !allItems.has(id)), false);
    const next = new Set<number>();
    for (const id of frontier) {
      walked.add(id);
      const ancestor = allItems.get(id);
      if (!ancestor) continue;
      const parentId = getParentId(ancestor);
      if (isSpec(scope, specFactsOf(ancestor))) addSpec(ancestor);
      else if (parentId !== null && !walked.has(parentId)) next.add(parentId);
    }
    frontier = next;
  }

  // The specs the user created.
  const authored = await queryAuthoredSpecIds(config, scope);
  await reader.read(authored.filter((id) => !allItems.has(id)), false);
  for (const id of authored) {
    const item = allItems.get(id);
    if (item && isSpec(scope, specFactsOf(item))) addSpec(item);
  }

  // The items an agent created through Ajour, each a tree top whatever the
  // rules say, while its project's rules are on: a backlog item filed at the
  // top that nobody has yet stays.
  // Its address names its project, so one whose rules are off isn't read.
  const created = [
    ...new Set(
      (scope.created ?? []).flatMap((sourceId) => {
        const project = projectOfSourceId(config, sourceId);
        if (project === undefined || rulesFor(scope, project).length === 0) return [];
        return parseAzureWorkItemId(sourceId, config.organizationUrl) ?? [];
      }),
    ),
  ];
  await reader.read(created.filter((id) => !allItems.has(id)), false);
  for (const id of created) {
    const item = allItems.get(id);
    if (item && rulesFor(scope, getProjectName(item) ?? "").length > 0) addSpec(item);
  }
  return specIds;
}

/**
 * Every work item under the specs, at any depth, the specs included, read
 * whole a level at a time from each item's hierarchy links: the children of
 * a level, 200 to a batch read. A hidden type stays out, with what is under
 * it, as the sync query leaves it out; so does an item that is gone or that
 * the token can't read. Only the open items and the done ones Ajour tracks
 * are returned, so only they count against `MAX_TREE_ITEMS`; every item
 * read counts against `MAX_TREE_READS`. Past either, the sync fails.
 */
async function readTreesDown(
  specIds: ReadonlySet<number>,
  read: SpecTreeRead,
  reader: SpecTreeReader,
) {
  const { allItems } = read;
  const members = new Map<number, AzureWorkItem>();
  let returnedCount = 0;
  const join = (item: AzureWorkItem) => {
    members.set(item.id, item);
    if (reader.isOpen(item) || read.localSourceIds.has(item.id))
      returnedCount += 1;
  };
  const checkLimits = () => {
    if (returnedCount > MAX_TREE_ITEMS)
      throw new Error(
        `The spec trees hold more than ${MAX_TREE_ITEMS.toLocaleString("en-US")} work items to sync, more than Ajour takes in one sync. The sync was not applied.`,
      );
    if (members.size > MAX_TREE_READS)
      throw new Error(
        `The spec trees hold more than ${MAX_TREE_READS.toLocaleString("en-US")} work items, closed ones included, more than the plugin reads in one sync. The sync was not applied.`,
      );
  };

  let level: AzureWorkItem[] = [];
  for (const id of specIds) {
    const spec = allItems.get(id);
    if (!spec || !reader.isWhole(id)) continue;
    join(spec);
    level.push(spec);
  }
  checkLimits();
  while (level.length > 0) {
    const next: AzureWorkItem[] = [];
    const childIds = [...new Set(level.flatMap(getChildIds))].filter(
      (id) => !members.has(id),
    );
    for (const chunk of chunkValues(childIds, BATCH_SIZE)) {
      await reader.read(chunk.filter((id) => !reader.isWhole(id)), true);
      for (const id of chunk) {
        const child = allItems.get(id);
        // Gone, unreadable, or a hidden type: out, with what is under it.
        if (
          !child ||
          !reader.isWhole(id) ||
          members.has(id) ||
          isHiddenTypeName(workItemTypeOf(child))
        )
          continue;
        join(child);
        next.push(child);
      }
      checkLimits();
    }
    level = next;
  }
  return [...members.values()];
}

/**
 * The spec trees in scope (les-cabochons/ajour#1077, Ajour's ADR 0036): every
 * work item under each open spec, at any depth, the specs included, read
 * whole (see `findSpecs` and `readTreesDown`). Any read that fails for
 * another reason than an item Azure DevOps answers as missing fails the
 * sync. The spec's own parent is read for context, never as part of its
 * tree.
 */
async function fetchSpecTrees(
  config: AzureDevOpsConnectionInput,
  scope: SpecTrees,
  read: SpecTreeRead,
): Promise<AzureWorkItem[]> {
  if (!anySpecRule(scope)) return [];
  const reader = specTreeReader(config, read);
  const specIds = await findSpecs(config, scope, read, reader);

  // Each spec whole, and its own parent for context.
  await reader.read([...specIds].filter((id) => !reader.isWhole(id)), true);
  const parentIds = new Set<number>();
  for (const id of specIds) {
    const spec = read.allItems.get(id);
    const parentId = spec ? getParentId(spec) : null;
    if (parentId !== null && !read.allItems.has(parentId))
      parentIds.add(parentId);
  }
  await reader.read([...parentIds], false);

  return await readTreesDown(specIds, read, reader);
}

async function fetchAzureDevOpsSyncContext(
  config: AzureDevOpsConnectionInput,
  localSourceIds: ReadonlyMap<number, string> = new Map(),
  sourceIds?: string[],
  changedSince?: string,
  /**
   * The spec rules Ajour sent: a full sync also reads the spec trees in
   * scope. A sync of source ids or a changed-since check reads none.
   */
  specTrees?: SpecTrees,
): Promise<AzureDevOpsSyncContext> {
  const resolver = createStateCategoryResolver(config, requestAzureDevOps);
  const fields = await resolveMappedFields(config);
  const baseIds = sourceIds
    ? sourceIds.map((sourceId) => {
        const id = parseAzureWorkItemId(sourceId, config.organizationUrl);
        if (id === null)
          throw new Error(
            "The item does not belong to this Azure DevOps connection.",
          );
        return id;
      })
    : changedSince !== undefined
      ? await executeWiqlQuery(
          config,
          buildBaseWiqlQuery(config.queryScope, undefined, changedSince),
          { changedSince: true },
        )
      : await queryOpenWorkItems(config, localSourceIds);
  const treeScope =
    specTrees && !sourceIds && changedSince === undefined
      ? specTrees
      : undefined;
  // With spec rules, a spec the user created brings its tree even when none of their items does.
  if (baseIds.length === 0 && !treeScope) {
    return {
      items: [],
      itemsBySourceId: new Map(),
      candidateItems: [],
      hasSpecTrees: false,
      allItems: new Map(),
      baseIds: new Set(),
      stateInfo: new Map(),
      resolver,
      fields,
    };
  }

  // Every estimate field any type reads, so one batch request brings them all.
  const additionalFields = [
    ...new Set(
      [fields, ...fields.estimateFieldsByType.values()]
        .flatMap((estimateFields) =>
          ESTIMATE_FIELD_IDS.map(
            ([key]) => estimateFields[key]?.resolvedReferenceName,
          ),
        )
        .concat(fields.priorityField?.resolvedReferenceName),
    ),
  ].filter((value): value is string => Boolean(value));
  const baseItems = await fetchWorkItems(config, baseIds, additionalFields);
  const baseCandidateIds = new Set(baseItems.map((item) => item.id));

  // Each parent outside the query, so a candidate's parent link can name its project.
  const parentIds = new Set<number>();
  for (const workItem of baseItems) {
    const parentId = getParentId(workItem);
    if (parentId !== null && !baseCandidateIds.has(parentId)) {
      parentIds.add(parentId);
    }
  }

  const parentItems = await fetchWorkItems(
    config,
    Array.from(parentIds),
    contextEstimateFields(fields),
    { baseFields: CONTEXT_WORK_ITEM_FIELDS },
  );
  const allItems = new Map<number, AzureWorkItem>(
    [...baseItems, ...parentItems].map((item) => [item.id, item] as const),
  );

  const stateInfo = await describeWorkItemStates(resolver, allItems.values());
  const treeItems = treeScope
    ? await fetchSpecTrees(config, treeScope, {
        baseItems,
        allItems,
        stateInfo,
        resolver,
        fields,
        additionalFields,
        localSourceIds,
      })
    : [];
  const candidates: {
    item: ConnectorImportCandidateInput;
    workItem: AzureWorkItem;
  }[] = [];
  for (const workItem of [
    ...baseItems,
    ...treeItems.filter((item) => !baseCandidateIds.has(item.id)),
  ]) {
    const estimateFields = estimateFieldsFor(
      fields,
      normalizeDisplayValue(workItem.fields?.["System.WorkItemType"]),
    );
    const candidate = mapWorkItemToCandidate(
      config,
      workItem,
      allItems,
      stateInfo,
      localSourceIds,
      {
        priorityFieldReferenceName: fields.priorityField?.resolvedReferenceName,
        originalEstimateFieldReferenceName:
          estimateFields.originalEstimateField?.resolvedReferenceName,
        remainingEstimateFieldReferenceName:
          estimateFields.remainingEstimateField?.resolvedReferenceName,
        completedEstimateFieldReferenceName:
          estimateFields.completedEstimateField?.resolvedReferenceName,
      },
    );
    if (candidate) candidates.push({ item: candidate, workItem });
  }

  candidates.sort(({ item: left }, { item: right }) => {
    if (left.connectionId !== right.connectionId) {
      return left.connectionId.localeCompare(right.connectionId);
    }

    if ((left.parentSourceId ?? "") !== (right.parentSourceId ?? "")) {
      return (left.parentSourceId ?? "").localeCompare(
        right.parentSourceId ?? "",
      );
    }

    return left.title.localeCompare(right.title);
  });
  const items = candidates.map(({ item }) => item);

  return {
    items,
    itemsBySourceId: new Map(
      items.map((item) => [item.sourceId, item] as const),
    ),
    candidateItems: candidates.map(({ workItem }) => workItem),
    hasSpecTrees: treeItems.length > 0,
    allItems,
    baseIds: baseCandidateIds,
    stateInfo,
    resolver,
    fields,
  };
}

/** The remaining estimate field of each type, which a context item reports. */
function contextEstimateFields(fields: AzureMappedFields) {
  return [
    ...new Set(
      [fields, ...fields.estimateFieldsByType.values()].map(
        (estimateFields) =>
          estimateFields.remainingEstimateField?.resolvedReferenceName,
      ),
    ),
  ].filter((value): value is string => Boolean(value));
}

/**
 * About what v8's serializer writes for a plain value: its JSON, plus a byte
 * per character of each string with a character past Latin-1, which v8
 * writes at two bytes per character.
 */
function serializedBytes(value: unknown) {
  let wide = 0;
  const json = JSON.stringify(value, (_key, field: unknown) => {
    if (typeof field === "string" && /[^\u0000-\u00ff]/.test(field))
      wide += field.length;
    return field;
  });
  return (json?.length ?? 0) + wide;
}

/** A work item as a context item: a source item Ajour opens in Azure DevOps. */
function mapWorkItemToContextItem(
  config: AzureDevOpsConnectionInput,
  workItem: AzureWorkItem,
  info: AzureStateInfo | undefined,
  fields: AzureMappedFields,
  localSourceIds: ReadonlyMap<number, string>,
  parentSourceId: string | undefined,
): ConnectorContextItem | null {
  const texts = itemTexts(workItem);
  if (!texts) return null;
  const remainingField = estimateFieldsFor(fields, texts.workItemType)
    .remainingEstimateField?.resolvedReferenceName;
  const remainingEstimateHours = remainingField
    ? parseEstimateValue(workItem.fields?.[remainingField])
    : undefined;
  return {
    sourceId: resolveSourceId(config, workItem, localSourceIds),
    externalId: String(workItem.id),
    sourceUrl: buildSourceUrl(config, workItem),
    ...texts,
    stateDone: info?.done ?? false,
    ...(parentSourceId ? { parentSourceId } : {}),
    ...(remainingEstimateHours !== undefined ? { remainingEstimateHours } : {}),
  };
}

/**
 * Each candidate's direct parent and direct children that are not candidates
 * themselves, once each, whatever their type, state or owner, up to `budget`
 * bytes: the parents first, then the children. The parents came with the
 * candidates; the children are read a batch at a time, until the budget is
 * full. A parent links to its own parent only when the result holds that
 * one too, as a candidate or a context item. A child left out still opens
 * from its parent in Azure DevOps.
 */
async function fetchContextItems(
  config: AzureDevOpsConnectionInput,
  syncContext: AzureDevOpsSyncContext,
  localSourceIds: ReadonlyMap<number, string>,
  candidateIds: ReadonlySet<number>,
  budget: number,
  blockers?: AzureBlockers,
): Promise<ConnectorContextItem[]> {
  const fetchedItems = new Map([
    ...syncContext.allItems,
    ...(blockers?.workItems ?? []),
  ]);
  const stateInfo = new Map([
    ...syncContext.stateInfo,
    ...(blockers?.stateInfo ?? []),
  ]);
  const queued = new Set(candidateIds);
  const sent = new Set(candidateIds);
  const items: ConnectorContextItem[] = [];
  /** Each parent context item's own parent, linked once the result is known. */
  const grandparents = new Map<ConnectorContextItem, number>();
  const leftOut = { parents: 0, children: 0, blockers: 0 };
  let bytes = 0;
  /** Set once an item doesn't fit: nothing more is added or read. */
  let full = false;
  const sourceIdOf = (id: number) => {
    const workItem = fetchedItems.get(id);
    return workItem
      ? resolveSourceId(config, workItem, localSourceIds)
      : undefined;
  };
  /** Adds the item within the budget, counting its parent link even if it goes later. */
  const addWithinBudget = (
    workItem: AzureWorkItem,
    parentSourceId: string | undefined,
    kind: keyof typeof leftOut,
  ) => {
    const item = mapWorkItemToContextItem(
      config,
      workItem,
      stateInfo.get(workItem.id),
      syncContext.fields,
      localSourceIds,
      parentSourceId,
    );
    if (!item) return undefined;
    const size = serializedBytes(item);
    if (full || bytes + size > budget) {
      full = true;
      leftOut[kind] += 1;
      return undefined;
    }
    bytes += size;
    items.push(item);
    sent.add(workItem.id);
    return item;
  };

  for (const candidate of syncContext.candidateItems) {
    const parentId = getParentId(candidate);
    const parent = parentId === null ? undefined : fetchedItems.get(parentId);
    if (!parent || queued.has(parent.id)) continue;
    queued.add(parent.id);
    const grandparentId = getParentId(parent);
    const item = addWithinBudget(
      parent,
      grandparentId === null ? undefined : sourceIdOf(grandparentId),
      "parents",
    );
    if (item?.parentSourceId) grandparents.set(item, grandparentId!);
  }

  const children: { id: number; parentSourceId: string | undefined }[] = [];
  for (const candidate of syncContext.candidateItems) {
    for (const id of getChildIds(candidate)) {
      if (queued.has(id)) continue;
      queued.add(id);
      children.push({ id, parentSourceId: sourceIdOf(candidate.id) });
    }
  }
  const remainingFields = contextEstimateFields(syncContext.fields);
  for (let start = 0; start < children.length; start += BATCH_SIZE) {
    const batch = children.slice(start, start + BATCH_SIZE);
    if (full || bytes >= budget) {
      leftOut.children += batch.length;
      continue;
    }
    const fetched = await fetchWorkItems(
      config,
      batch.map(({ id }) => id).filter((id) => !fetchedItems.has(id)),
      remainingFields,
      { baseFields: CONTEXT_WORK_ITEM_FIELDS, relations: false },
    );
    for (const [id, info] of await describeWorkItemStates(
      syncContext.resolver,
      fetched,
    )) {
      stateInfo.set(id, info);
    }
    for (const workItem of fetched) fetchedItems.set(workItem.id, workItem);
    for (const { id, parentSourceId } of batch) {
      const workItem = fetchedItems.get(id);
      if (workItem) addWithinBudget(workItem, parentSourceId, "children");
    }
  }

  // Last, the predecessors outside the result: Ajour reads whether each is done.
  for (const id of blockers?.ids ?? []) {
    if (queued.has(id)) continue;
    queued.add(id);
    const workItem = fetchedItems.get(id);
    if (workItem) addWithinBudget(workItem, undefined, "blockers");
  }

  // A parent's own parent that the result doesn't hold would link to nothing.
  for (const [item, grandparentId] of grandparents) {
    if (!sent.has(grandparentId)) delete item.parentSourceId;
  }

  const notes = [
    leftOut.children ? `${leftOut.children} child work items` : "",
    leftOut.parents ? `${leftOut.parents} parent work items` : "",
    leftOut.blockers ? `${leftOut.blockers} predecessor work items` : "",
  ].filter(Boolean);
  if (notes.length) {
    // A sync result has no place for a notice, so the plugin's log says it.
    console.warn(
      `The Azure DevOps sync left out ${notes.join(" and ")} to stay within Ajour's result limit. ` +
        "They still open from their work items in Azure DevOps.",
    );
  }
  return items;
}

function buildAzureEstimateFieldUpdate(
  localWorkItem: ConnectorSyncWorkItem,
  remoteItem: ConnectorImportCandidateInput,
  fieldKey:
    | "originalEstimateHours"
    | "remainingEstimateHours"
    | "completedEstimateHours",
  allowMissingRemoteValue = false,
): ConnectorSyncFieldUpdate | null {
  const fieldSyncState = localWorkItem.estimateSync?.[fieldKey];
  if (
    !allowMissingRemoteValue &&
    remoteItem[fieldKey] === undefined &&
    fieldSyncState?.remoteValue === undefined &&
    fieldSyncState?.baselineValue === undefined
  ) {
    return null;
  }

  const action = resolveEstimateSyncAction({
    localValue: localWorkItem[fieldKey],
    remoteValue: remoteItem[fieldKey],
    baselineValue: fieldSyncState?.baselineValue,
    resolution: fieldSyncState?.resolution,
  });

  return {
    status:
      action.status === "push"
        ? "pushed"
        : action.status === "pull"
          ? "pulled"
          : action.status,
    localValue: action.localValue,
    remoteValue: action.remoteValue,
    baselineValue: action.baselineValue,
    nextBaselineValue:
      "nextBaselineValue" in action ? action.nextBaselineValue : undefined,
  };
}

function needsWorkItemTypeFieldSupportCheck(
  localWorkItem: ConnectorSyncWorkItem,
  remoteItem: ConnectorImportCandidateInput,
  fieldKey:
    | "originalEstimateHours"
    | "remainingEstimateHours"
    | "completedEstimateHours",
) {
  if (remoteItem[fieldKey] !== undefined) {
    return false;
  }

  const fieldSyncState = localWorkItem.estimateSync?.[fieldKey];
  return (
    typeof localWorkItem[fieldKey] === "number" ||
    fieldSyncState?.remoteValue !== undefined ||
    fieldSyncState?.baselineValue !== undefined ||
    fieldSyncState?.resolution !== undefined
  );
}

async function buildAzureWorkItemUpdates(
  config: AzureDevOpsConnectionInput,
  syncContext: AzureDevOpsSyncContext,
  workItems: ConnectorSyncWorkItem[],
): Promise<ConnectorSyncWorkItemUpdate[]> {
  const updates: ConnectorSyncWorkItemUpdate[] = [];
  /** The reference name of each estimate field, as the item's type maps it. */
  const mappedFieldNamesFor = (remoteItem: ConnectorImportCandidateInput) => {
    const fields = estimateFieldsFor(
      syncContext.fields,
      remoteItem.workItemType,
    );
    return {
      originalEstimateHours:
        fields.originalEstimateField?.resolvedReferenceName,
      remainingEstimateHours:
        fields.remainingEstimateField?.resolvedReferenceName,
      completedEstimateHours:
        fields.completedEstimateField?.resolvedReferenceName,
    } as const;
  };

  const fieldSupportRequests = new Map<
    string,
    { projectName: string; workItemType: string }
  >();
  for (const workItem of workItems) {
    const remoteItem = syncContext.itemsBySourceId.get(workItem.sourceId);
    if (!remoteItem) {
      continue;
    }
    const mappedFieldNames = mappedFieldNamesFor(remoteItem);

    for (const fieldKey of Object.keys(mappedFieldNames) as Array<
      keyof typeof mappedFieldNames
    >) {
      if (
        !mappedFieldNames[fieldKey] ||
        !needsWorkItemTypeFieldSupportCheck(workItem, remoteItem, fieldKey)
      ) {
        continue;
      }

      const projectName = remoteItem.projectName ?? config.project;
      const workItemType = remoteItem.workItemType;
      if (projectName && workItemType) {
        fieldSupportRequests.set(
          workItemTypeFieldCacheKey(projectName, workItemType),
          {
            projectName,
            workItemType,
          },
        );
      }
    }
  }

  const workItemTypeFieldResults = new Map<
    string,
    { fields?: Set<string>; error?: string }
  >();
  for (const [
    cacheKey,
    { projectName, workItemType },
  ] of fieldSupportRequests) {
    try {
      workItemTypeFieldResults.set(cacheKey, {
        fields: await fetchWorkItemTypeFieldReferences(
          config,
          projectName,
          workItemType,
        ),
      });
    } catch (error) {
      workItemTypeFieldResults.set(cacheKey, {
        error:
          error instanceof Error
            ? error.message
            : "Unable to inspect Azure DevOps work item type fields.",
      });
    }
  }

  for (const workItem of workItems) {
    const remoteItem = syncContext.itemsBySourceId.get(workItem.sourceId);
    if (!remoteItem) {
      continue;
    }
    const mappedFieldNames = mappedFieldNamesFor(remoteItem);

    const fieldUpdates: ConnectorSyncWorkItemUpdate["fields"] = {};

    for (const fieldKey of Object.keys(mappedFieldNames) as Array<
      keyof typeof mappedFieldNames
    >) {
      const mappedFieldName = mappedFieldNames[fieldKey];
      if (!mappedFieldName) {
        continue;
      }

      const needsFieldSupportCheck = needsWorkItemTypeFieldSupportCheck(
        workItem,
        remoteItem,
        fieldKey,
      );
      let allowMissingRemoteValue = false;
      let fieldSupportError: string | undefined;
      if (needsFieldSupportCheck) {
        const projectName = remoteItem.projectName ?? config.project;
        const workItemType = remoteItem.workItemType;
        if (projectName && workItemType) {
          const cacheKey = workItemTypeFieldCacheKey(projectName, workItemType);
          const fieldSupportResult = workItemTypeFieldResults.get(cacheKey);
          fieldSupportError = fieldSupportResult?.error;
          const normalizedMappedFieldName =
            normalizeLookupValue(mappedFieldName);
          if (normalizedMappedFieldName) {
            allowMissingRemoteValue =
              fieldSupportResult?.fields?.has(normalizedMappedFieldName) ??
              false;
          }
        }
      }
      if (fieldSupportError) {
        fieldUpdates[fieldKey] = {
          status: "error",
          localValue: workItem[fieldKey],
          remoteValue: remoteItem[fieldKey],
          baselineValue: workItem.estimateSync?.[fieldKey]?.baselineValue,
          message: fieldSupportError,
        };
        continue;
      }
      if (needsFieldSupportCheck && !allowMissingRemoteValue) {
        continue;
      }

      const fieldUpdate = buildAzureEstimateFieldUpdate(
        workItem,
        remoteItem,
        fieldKey,
        allowMissingRemoteValue,
      );
      if (!fieldUpdate) {
        continue;
      }
      fieldUpdates[fieldKey] = fieldUpdate;
    }

    if (Object.keys(fieldUpdates).length === 0) {
      continue;
    }

    for (const fieldKey of Object.keys(fieldUpdates) as Array<
      keyof typeof fieldUpdates
    >) {
      const mappedFieldName = mappedFieldNames[fieldKey];
      const fieldUpdate = fieldUpdates[fieldKey];
      const localValue = workItem[fieldKey];
      // A blank local value was cleared in Ajour: it clears the field too.
      if (
        !mappedFieldName ||
        fieldUpdate?.status !== "pushed" ||
        (localValue !== undefined && !Number.isFinite(localValue))
      ) {
        continue;
      }

      try {
        await updateAzureWorkItemFields(config, remoteItem.externalId, {
          [mappedFieldName]: localValue ?? null,
        });
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Unable to update Azure DevOps work item.";
        const failedFieldUpdate: ConnectorSyncFieldUpdate = {
          ...fieldUpdate,
          status: "error",
          message,
        };
        delete failedFieldUpdate.nextBaselineValue;
        fieldUpdates[fieldKey] = failedFieldUpdate;
      }
    }

    updates.push({
      localWorkItemId: workItem.localWorkItemId,
      sourceId: workItem.sourceId,
      fields: fieldUpdates,
    });
  }

  return updates;
}

export async function validateAzureDevOpsConnection(
  config: AzureDevOpsConnectionInput,
) {
  const {
    priorityField,
    originalEstimateField,
    remainingEstimateField,
    completedEstimateField,
  } = await resolveMappedFields(config);
  const ids = await executeWiqlQuery(
    config,
    buildBaseWiqlQuery(config.queryScope),
  );
  if (!Array.isArray(ids)) {
    throw new Error(
      `Azure DevOps query did not return a valid work item list for ${normalizeOrganizationUrl(config.organizationUrl)}.`,
    );
  }

  return {
    priorityField,
    originalEstimateField,
    remainingEstimateField,
    completedEstimateField,
  } satisfies AzureDevOpsConnectionValidationResult;
}

export async function fetchAzureDevOpsImportCandidates(
  config: AzureDevOpsConnectionInput,
): Promise<AzureDevOpsImportFetchResult> {
  const syncContext = await fetchAzureDevOpsSyncContext(config);
  return { items: syncContext.items };
}

/**
 * The project a source id names, as Ajour stores work items:
 * `{organization}/{project}/_workitems/edit/{id}`.
 */
export function projectOfSourceId(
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

/** The work item id at the end of a source URL, such as `.../_workitems/edit/42`. */
export function parseAzureWorkItemId(
  sourceId: string,
  organizationUrl?: string,
): number | null {
  try {
    const source = new URL(sourceId);
    if (source.protocol !== "https:" && source.protocol !== "http:")
      return null;
    if (source.username || source.password) return null;
    if (organizationUrl) {
      const organization = new URL(normalizeOrganizationUrl(organizationUrl));
      if (
        source.origin !== organization.origin ||
        !source.pathname
          .toLowerCase()
          .startsWith(
            organization.pathname.replace(/\/+$/, "").toLowerCase() + "/",
          )
      )
        return null;
    }
    const match = /\/_workitems\/edit\/([1-9]\d*)\/?$/.exec(source.pathname);
    const id = match ? Number(match[1]) : NaN;
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

/**
 * Ajour's items that reached a done category, so Ajour archives them. Items the
 * sync query no longer returns are fetched by id.
 */
async function findDoneWorkItems(
  config: AzureDevOpsConnectionInput,
  syncContext: AzureDevOpsSyncContext,
  workItems: ConnectorSyncWorkItem[],
): Promise<ConnectorImportCandidateInput[]> {
  const localSourceIds = indexLocalSourceIds(config, workItems);
  const localIds = new Map<number, string>();
  for (const [id, sourceId] of localSourceIds) {
    if (!syncContext.itemsBySourceId.has(sourceId)) {
      localIds.set(id, sourceId);
    }
  }
  if (localIds.size === 0) {
    return [];
  }

  const missingIds = Array.from(localIds.keys()).filter(
    (id) => !syncContext.allItems.has(id),
  );
  const fetched = await fetchWorkItems(config, missingIds);
  const stateInfo = new Map([
    ...syncContext.stateInfo,
    ...(await describeWorkItemStates(syncContext.resolver, fetched)),
  ]);
  const candidates = new Map(syncContext.allItems);
  for (const workItem of fetched) {
    candidates.set(workItem.id, workItem);
  }

  const doneItems: ConnectorImportCandidateInput[] = [];
  for (const [id, sourceId] of localIds) {
    const workItem = candidates.get(id);
    const info = stateInfo.get(id);
    if (!workItem || !info?.done) {
      continue;
    }

    const parentId = getParentId(workItem);
    const parent = parentId === null ? undefined : candidates.get(parentId);
    doneItems.push({
      source: "azure_devops",
      connectionId: config.id,
      connectionLabel: config.label,
      tenantLabel: config.tenantLabel,
      sourceId,
      externalId: String(id),
      sourceUrl: buildSourceUrl(config, workItem),
      ...(itemTexts(workItem) ?? {
        title: clampText(
          normalizeDisplayValue(workItem.fields?.["System.Title"]) ?? `#${id}`,
          MAX_TITLE_LENGTH,
        ),
        workItemType: clampText(
          normalizeDisplayValue(workItem.fields?.["System.WorkItemType"]) ??
            "Work item",
          MAX_NAME_LENGTH,
        ),
      }),
      projectName: getProjectName(workItem),
      stateCategory: info.category,
      stateDone: true,
      labels: tagsOf(workItem.fields?.["System.Tags"]),
      ...(parent
        ? { parentSourceId: resolveSourceId(config, parent, localSourceIds) }
        : {}),
      // Selectable: Ajour archives done items and never stages them, and
      // one with source items reads a not-selectable candidate as a
      // context item, which it never archives.
      depth: 0,
      selectable: true,
      selected: false,
      childCount: 0,
    });
  }
  return doneItems;
}

/**
 * A sync of the connection's items, or of `sourceIds` only. With
 * `changedSince` (les-cabochons/ajour#1073), only the items changed at or
 * after it, done ones included, and Ajour's items that didn't change are
 * left out of every later step: their estimates and done states wait for
 * the next full sync.
 */
export async function syncAzureDevOpsConnection(
  config: AzureDevOpsConnectionInput,
  allWorkItems: ConnectorSyncWorkItem[] = [],
  options?: {
    sourceIds?: string[];
    changedSince?: string;
    specTrees?: SpecTrees;
  },
): Promise<ConnectorPluginSyncResult> {
  const localSourceIds = indexLocalSourceIds(config, allWorkItems);
  const syncContext = await fetchAzureDevOpsSyncContext(
    config,
    localSourceIds,
    options?.sourceIds,
    options?.changedSince,
    options?.specTrees,
  );
  // Ajour's items the check found changed, open or done: the others, a
  // parent read only for context included, didn't change.
  const workItems = options?.changedSince
    ? allWorkItems.filter((workItem) => {
        const id = parseAzureWorkItemId(
          workItem.sourceId,
          config.organizationUrl,
        );
        return id !== null && syncContext.baseIds.has(id);
      })
    : allWorkItems;
  const workItemUpdates = await buildAzureWorkItemUpdates(
    config,
    syncContext,
    workItems,
  );
  // After the write-back, so the sync's earlier requests keep their order.
  const doneItems = await findDoneWorkItems(config, syncContext, workItems);
  // Blocking links matter only while a process profile is on, which is when
  // Ajour asks for spec trees; a check reads none, and Ajour keeps them.
  const blockers =
    options?.specTrees !== undefined && options.changedSince === undefined
      ? await attachBlockers(config, syncContext, localSourceIds)
      : undefined;
  const items = [...syncContext.items, ...doneItems];
  // Last: the context fills what the candidates leave of the budget, and a
  // done item that is also a parent or child comes once, as a candidate.
  const candidateIds = new Set(items.map((item) => Number(item.externalId)));
  const resultBytes = serializedBytes({ items, workItemUpdates });
  // A result Ajour refuses would fail the sync anyway; say why.
  if (syncContext.hasSpecTrees && resultBytes > RESULT_BUDGET_BYTES)
    throw new Error(
      "The spec trees hold more than Ajour can take in one sync. Turn off the process profile, or split the spec. The sync was not applied.",
    );
  const budget = Math.max(
    0,
    Math.min(CONTEXT_BUDGET_BYTES, RESULT_BUDGET_BYTES - resultBytes),
  );
  const contextItems = await fetchContextItems(
    config,
    syncContext,
    localSourceIds,
    candidateIds,
    budget,
    blockers,
  );
  return { items, contextItems, workItemUpdates };
}
