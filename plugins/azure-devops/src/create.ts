import {
  buildSourceUrl,
  parseAzureWorkItemId,
  requestAzureDevOps,
  sendAzureDevOps,
  type AzureDevOpsConnectionInput,
  type AzureResponse,
  type AzureWorkItem,
} from "./azure-devops.ts";
import { toAzureMarkdown } from "./comments.ts";
import { checkBlockers, UnconfirmedWriteError, writeBlockers } from "./blockers.ts";
import type { BacklogCreateItemRequest, BacklogCreateItemResult } from "./contract.ts";
import { markdownToHtml } from "./markdown-html.ts";
import { organizationRootUrl } from "./pull-request-config.ts";
import { requireTagName } from "./settle.ts";

/*
 * Creates a work item for an agent (les-cabochons/ajour#1092). A child goes
 * in its parent's project, area path and iteration, read from the parent
 * first; a spec or another item at the top goes in the project's root area
 * and root iteration, which is no iteration. `area` and `iteration` replace
 * either. One request creates the item with all its fields and its parent
 * link, so Azure DevOps makes all of it or none of it: a refused link
 * refuses the create.
 *
 * A failed create says whether Azure DevOps may have made the item, by the
 * one rule `failedCreate` writes down.
 *
 * Blockers (`blockedBy`, ajour#1093) are checked before the create, so one
 * from another organization creates nothing, and linked after it with
 * `writeBlockers`, as a settle links them. A link Azure DevOps refuses, or
 * one it doesn't confirm, keeps the item and is named in `missing`, each in
 * its own words, apart from `parentLinked`, which says whether the answer
 * shows the parent link.
 */

/** The link type that makes the new item the parent's child. */
const PARENT_LINK = "System.LinkTypes.Hierarchy-Reverse";
const MISSING_MAX = 500;
/** The longest `sourceId` a create may answer, as Ajour's create contract takes it. */
const SOURCE_ID_MAX = 400;

/** A create Azure DevOps may have made, though nothing confirmed it. */
export class UnconfirmedCreateError extends Error {
  readonly mayHaveStarted = true;
}

const errorText = (error: unknown) => (error instanceof Error && error.message ? error.message : "Unknown error");

const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

/**
 * A classification path in the project, as Azure DevOps names it: the
 * project's root followed by its nodes, split by backslashes. `path` may
 * start with the project or not, and may use slashes, which a node's name
 * can't hold.
 */
export function pathInProject(project: string, path: string) {
  const nodes = path
    .split(/[\\/]+/)
    .map((node) => node.trim())
    .filter(Boolean);
  if (nodes.length > 0 && sameName(nodes[0]!, project)) nodes.shift();
  return [project, ...nodes].join("\\");
}

/** Tags once each, without case, as System.Tags holds them. */
function tagsOf(labels: readonly string[]) {
  const tags: string[] = [];
  for (const label of labels) {
    const name = requireTagName(label.trim());
    if (name && !tags.some((tag) => sameName(tag, name))) tags.push(name);
  }
  return tags.join("; ");
}

/** The parent a child is created under: its project, area, iteration and link address. */
async function readParent(config: AzureDevOpsConnectionInput, sourceId: string) {
  const id = parseAzureWorkItemId(sourceId, config.organizationUrl);
  if (id === null) throw new Error(`"${sourceId}" is not a work item on this Azure DevOps connection.`);
  let parent: AzureWorkItem & { url?: unknown };
  try {
    parent = await requestAzureDevOps<AzureWorkItem & { url?: unknown }>(config, `/_apis/wit/workitems/${id}`, {
      query: { fields: "System.TeamProject,System.AreaPath,System.IterationPath", "api-version": "7.1" },
    });
  } catch (error) {
    throw new Error(`Azure DevOps couldn't read the parent #${id}, so it created nothing. ${errorText(error)}`);
  }
  const field = (name: string) => {
    const value = parent?.fields?.[name];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  const project = field("System.TeamProject");
  const area = field("System.AreaPath");
  const iteration = field("System.IterationPath");
  if (!project || !area || !iteration) {
    throw new Error(`Azure DevOps didn't name the parent #${id}'s project, area and iteration, so Ajour created nothing.`);
  }
  const url =
    typeof parent.url === "string" && parent.url
      ? parent.url
      : `${organizationRootUrl(config.organizationUrl)}/_apis/wit/workItems/${id}`;
  return { id, project, area, iteration, url };
}

/** The required fields a refused create names, by reference name, from Azure DevOps's rule errors. */
function requiredFieldsOf(payload: unknown) {
  const properties = (payload as { customProperties?: Record<string, unknown> } | null)?.customProperties;
  const nested = properties?.RuleValidationErrors;
  const errors = [properties, ...(Array.isArray(nested) ? nested : [])] as (Record<string, unknown> | null | undefined)[];
  const fields: string[] = [];
  for (const error of errors) {
    const flags = error?.FieldStatusFlags ?? error?.fieldStatusFlags;
    const name = error?.ReferenceName ?? error?.fieldReferenceName;
    if (typeof flags !== "string" || !/\brequired\b/i.test(flags) || typeof name !== "string") continue;
    if (!fields.includes(name)) fields.push(name);
  }
  return fields;
}

/** Azure DevOps's own JSON error, as its REST API answers a refused request. */
interface AzureErrorBody {
  $id?: unknown;
  typeKey?: unknown;
  message?: unknown;
  customProperties?: { RuleValidationErrors?: unknown } | null;
}

/**
 * Whether a failed answer's body is Azure DevOps's own JSON error: it names
 * a `typeKey`, a `$id` with a `message`, or `customProperties.RuleValidationErrors`.
 * A plain JSON `message`, or a numeric `errorCode`, isn't enough, since a
 * proxy in front of Azure DevOps can answer one after Azure DevOps made the item.
 */
function isAzureError(payload: unknown): payload is AzureErrorBody {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const body = payload as AzureErrorBody;
  return (
    (typeof body.typeKey === "string" && body.typeKey.trim() !== "") ||
    (typeof body.$id === "string" && body.$id !== "" && typeof body.message === "string" && body.message.trim() !== "") ||
    Array.isArray(body.customProperties?.RuleValidationErrors)
  );
}

/**
 * The error for a failed create, by one rule. A plain error, which says
 * Azure DevOps made nothing, comes only from Azure DevOps refusing the create
 * itself: a 4xx other than 408 whose body is its own JSON error
 * (`isAzureError`). The plugin's refusals before it calls the broker are
 * plain errors too. Any other failure may follow a create Azure DevOps made,
 * so it is an `UnconfirmedCreateError`, and Ajour has the agent look before
 * creating the item again: any broker error whatever its code, since the
 * broker can refuse or drop an answer after it sent the request; a 203
 * sign-in page or a redirect, which the create asks the broker to hand back
 * rather than follow; a 408 or a 5xx; a network failure or a timeout; a 4xx
 * body that isn't Azure DevOps's own JSON error, such as a proxy's message;
 * and a success that doesn't name the new item. Once a success names the
 * new item, nothing after it fails the create (`createAzureWorkItem`).
 */
async function failedCreate(failure: { response: AzureResponse } | { thrown: unknown }, type: string, project: string) {
  if ("thrown" in failure) {
    return new UnconfirmedCreateError(
      `Ajour couldn't confirm whether Azure DevOps made the ${type}, so it may have created it. ${errorText(failure.thrown)}`,
    );
  }
  const { status } = failure.response;
  if (status === 203 || (status >= 300 && status < 400)) {
    return new UnconfirmedCreateError(
      `Azure DevOps answered the create with a sign-in page or a redirect (${status}). It may have turned the token away, but nothing confirms it, so it may have created the ${type}.`,
    );
  }
  if (status >= 400 && status < 500 && status !== 408) {
    const payload: unknown = await failure.response.json().catch(() => null);
    if (isAzureError(payload)) {
      const message =
        typeof payload.message === "string" && payload.message.trim() ? payload.message.trim() : undefined;
      const required = requiredFieldsOf(payload);
      if (required.length > 0) {
        return new Error(
          `Azure DevOps requires ${required.join(", ")} on a new ${type} in ${project}, which Ajour doesn't set.${message ? ` ${message}` : ""}`,
        );
      }
      return new Error(`Azure DevOps refused to create the ${type} in ${project} (${status})${message ? `: ${message}` : "."}`);
    }
  }
  return new UnconfirmedCreateError(`Azure DevOps answered the create with ${status}, so it may have created the ${type}.`);
}

/** Whether the work item answers the parent link to `parentId`. */
function linksParent(item: AzureWorkItem, parentId: number) {
  if (!Array.isArray(item.relations)) return false;
  return item.relations.some((relation) => {
    if (relation?.rel !== PARENT_LINK || typeof relation.url !== "string") return false;
    const match = /\/workItems\/(\d+)(?:$|[/?#])/i.exec(relation.url);
    return match !== null && Number(match[1]) === parentId;
  });
}

/**
 * Whether the connection is on Azure DevOps Services, whose work items take
 * the Markdown field format. Azure DevOps Server keeps descriptions as HTML.
 */
function takesMarkdown(organizationUrl: string) {
  const host = new URL(organizationUrl).hostname.toLowerCase();
  return host === "dev.azure.com" || host.endsWith(".visualstudio.com");
}

/** The description's operations: Markdown on Azure DevOps Services, HTML on Azure DevOps Server. */
function descriptionOperations(organizationUrl: string, description: string) {
  if (!takesMarkdown(organizationUrl)) {
    return [{ op: "add", path: "/fields/System.Description", value: markdownToHtml(description) }];
  }
  return [
    { op: "add", path: "/fields/System.Description", value: toAzureMarkdown(description) },
    { op: "add", path: "/multilineFieldsFormat/System.Description", value: "Markdown" },
  ];
}

const clamp = (text: string) => (text.length <= MISSING_MAX ? text : `${text.slice(0, MISSING_MAX - 3).trimEnd()}...`);

export async function createAzureWorkItem(
  config: AzureDevOpsConnectionInput,
  request: BacklogCreateItemRequest,
): Promise<BacklogCreateItemResult> {
  const type = request.itemType?.trim();
  if (!type) throw new Error("Azure DevOps needs a work item type to create an item, such as Feature.");
  // The new item has no id yet: 0 matches no work item.
  if (request.blockedBy?.length) checkBlockers(config, 0, { add: request.blockedBy });
  const parent = request.parentSourceId ? await readParent(config, request.parentSourceId) : undefined;
  // A child takes its parent's project, whatever Ajour last read of it.
  const project = parent?.project ?? request.sourceProject.trim();
  const area = request.area ? pathInProject(project, request.area) : (parent?.area ?? project);
  const iteration = request.iteration ? pathInProject(project, request.iteration) : (parent?.iteration ?? project);
  const tags = tagsOf(request.labels ?? []);

  const addField = (name: string, value: string) => ({ op: "add", path: `/fields/${name}`, value });
  const operations = [
    addField("System.Title", request.title),
    addField("System.AreaPath", area),
    addField("System.IterationPath", iteration),
    ...(request.description ? descriptionOperations(config.organizationUrl, request.description) : []),
    ...(tags ? [addField("System.Tags", tags)] : []),
    ...(request.assignee ? [addField("System.AssignedTo", request.assignee)] : []),
    ...(request.state ? [addField("System.State", request.state)] : []),
    ...(parent ? [{ op: "add", path: "/relations/-", value: { rel: PARENT_LINK, url: parent.url } }] : []),
  ];

  // Built before the send, so a name that can't go in an address refuses the
  // create before anything is sent, and an answer that can't be read still
  // leaves the new item an address: this one, up to its id.
  const path = `/${encodeURIComponent(project)}/_apis/wit/workitems/$${encodeURIComponent(type)}`;
  const addressUpToId = buildSourceUrl(config, { id: 0, fields: { "System.TeamProject": project } }).replace(/0$/, "");

  let response: AzureResponse;
  try {
    response = await sendAzureDevOps(config, path, {
      method: "POST",
      query: { $expand: "relations", "api-version": "7.1" },
      contentType: "application/json-patch+json",
      body: JSON.stringify(operations),
      // What a followed redirect answers isn't the create's answer.
      redirect: "manual",
    });
  } catch (thrown) {
    throw await failedCreate({ thrown }, type, project);
  }
  if (response.status === 203 || !response.ok) throw await failedCreate({ response }, type, project);

  let created: AzureWorkItem | null;
  try {
    created = JSON.parse(await response.text()) as AzureWorkItem | null;
  } catch {
    created = null;
  }
  if (!created || typeof created !== "object" || !Number.isSafeInteger(created.id) || created.id <= 0) {
    throw new UnconfirmedCreateError(`Azure DevOps's answer doesn't name the new ${type}, so it may have created it.`);
  }
  // Azure DevOps made the item: from here on, whatever fails, the create
  // answers its id, and names what Ajour couldn't build in `missing`.
  const id = created.id;
  const answer = describeCreated(config, created, project, addressUpToId, parent);
  const unlinked = request.blockedBy?.length ? await linkBlockers(config, id, request.blockedBy) : undefined;
  return unlinked ? { ...answer, missing: [...(answer.missing ?? []), unlinked] } : answer;
}

/**
 * Links the new item's blockers, and never throws: the item is made. The
 * sentence `missing` takes when Azure DevOps refused the links or didn't
 * confirm them, else undefined. Links already there need no update and
 * count as made.
 */
async function linkBlockers(config: AzureDevOpsConnectionInput, id: number, blockedBy: readonly string[]) {
  try {
    await writeBlockers(config, id, { add: blockedBy });
    return undefined;
  } catch (error) {
    const names = blockedBy.map((sourceId) => {
      const blocker = parseAzureWorkItemId(sourceId, config.organizationUrl);
      return blocker === null ? sourceId : `#${blocker}`;
    });
    const plural = names.length > 1;
    const what =
      error instanceof UnconfirmedWriteError
        ? `It may not be blocked by ${names.join(", ")}: Azure DevOps didn't confirm the link${plural ? "s" : ""}.`
        : `It isn't blocked by ${names.join(", ")}: Azure DevOps couldn't link ${plural ? "them" : "it"}.`;
    return clamp(`${what} ${errorText(error)} Check #${id} in Azure DevOps.`);
  }
}

/**
 * The made item's address and id, with what its answer leaves unconfirmed
 * in `missing`, and, with a parent, whether the answer shows its link.
 */
function describeCreated(
  config: AzureDevOpsConnectionInput,
  created: AzureWorkItem,
  project: string,
  addressUpToId: string,
  parent: { id: number } | undefined,
): BacklogCreateItemResult {
  const id = created.id;
  try {
    const answeredProject = created.fields?.["System.TeamProject"];
    const answeredAddress = buildSourceUrl(config, {
      ...created,
      fields: { ...created.fields, "System.TeamProject": typeof answeredProject === "string" ? answeredProject : project },
    });
    const missing: string[] = [];
    // Ajour refuses a longer sourceId, and would lose the item.
    let address = answeredAddress;
    if (answeredAddress.length > SOURCE_ID_MAX) {
      address = `${addressUpToId}${id}`;
      missing.push(
        clamp(
          `Azure DevOps's address for #${id} is longer than the ${SOURCE_ID_MAX} characters Ajour keeps, so its address uses ${project}. Check #${id} in Azure DevOps.`,
        ),
      );
    }
    const parentLinked = parent ? linksParent(created, parent.id) : undefined;
    if (parent && !parentLinked) {
      missing.push(
        clamp(
          `It may not be a child of #${parent.id}: Azure DevOps's answer doesn't show the parent link. Check #${id} in Azure DevOps.`,
        ),
      );
    }
    return {
      sourceId: address,
      externalId: String(id),
      url: address,
      ...(missing.length > 0 ? { missing } : {}),
      ...(parentLinked !== undefined ? { parentLinked } : {}),
    };
  } catch (error) {
    const address = `${addressUpToId}${id}`;
    return {
      sourceId: address,
      externalId: String(id),
      url: address,
      ...(parent ? { parentLinked: false } : {}),
      missing: [
        clamp(
          `Ajour couldn't read all of Azure DevOps's answer for #${id}, so its address uses ${project}. ${errorText(error)}${parent ? ` It may not be a child of #${parent.id}.` : ""} Check #${id} in Azure DevOps.`,
        ),
      ],
    };
  }
}
