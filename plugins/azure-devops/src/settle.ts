import {
  AzureRequestError,
  getProjectName,
  normalizeDisplayValue,
  parseAzureWorkItemId,
  parsePriorityValue,
  requestAzureDevOps,
  resolveAzureFieldMetadata,
  updateAzureWorkItemFields,
  type AzureDevOpsConnectionInput,
  type AzureWorkItem,
} from "./azure-devops.ts";
import {
  blockerOperations,
  changesBlockers,
  checkBlockers,
  readWithRelations,
} from "./blockers.ts";
import type {
  ConnectorSettleStatesResult,
  ConnectorSettleWriteRequest,
  ConnectorSettleWriteResult,
} from "./contract.ts";
import {
  priorityLevelForValue,
  priorityLevelLabel,
  priorityValueForLevel,
} from "./priority-levels.ts";
import {
  createStateCategoryResolver,
  formatStateCategory,
  isDoneStateCategory,
  sortStatesByCategory,
} from "./state-categories.ts";

/**
 * Settling a backlog item from Ajour: the states its work item type can move
 * to, and the write of a new state, priority, assignee, title or several of
 * them, with tags and blockers.
 * See Ajour's ADR 0001.
 */

function requireWorkItemId(config: AzureDevOpsConnectionInput, sourceId: string) {
  const id = parseAzureWorkItemId(sourceId, config.organizationUrl);
  if (id === null) {
    throw new Error(`"${sourceId}" is not an Azure DevOps work item.`);
  }
  return id;
}

async function fetchWorkItemState(config: AzureDevOpsConnectionInput, id: number) {
  return await requestAzureDevOps<AzureWorkItem>(
    config,
    `/_apis/wit/workitems/${id}`,
    { query: { fields: "System.State,System.WorkItemType,System.TeamProject", "api-version": "7.1" } },
  );
}

/** The states of the item's work item type, grouped by category in workflow order. */
export async function listAzureSettleStates(
  config: AzureDevOpsConnectionInput,
  sourceId: string,
): Promise<ConnectorSettleStatesResult> {
  const workItem = await fetchWorkItemState(config, requireWorkItemId(config, sourceId));
  const projectName = getProjectName(workItem);
  const workItemType = normalizeDisplayValue(workItem.fields?.["System.WorkItemType"]);
  if (!projectName || !workItemType) {
    throw new Error("Azure DevOps did not return the work item's project and type.");
  }

  const states = await createStateCategoryResolver(config, requestAzureDevOps).loadStates(
    projectName,
    workItemType,
  );
  return {
    states: sortStatesByCategory(states).map((state) => ({
      name: state.name,
      category: formatStateCategory(state.category),
      done: isDoneStateCategory(state.category),
    })),
  };
}

/** A tag name System.Tags can hold: a semicolon would split it in two. */
export function requireTagName(name: string) {
  if (name.includes(";")) {
    throw new Error(`"${name}" can't be an Azure DevOps tag: tags can't hold a semicolon.`);
  }
  return name;
}

/** Every tag in System.Tags, "a; b", once each without case, none cut off. */
function tagsIn(value: unknown) {
  const tags: string[] = [];
  for (const tag of typeof value === "string" ? value.split(";") : []) {
    const name = tag.trim();
    if (name && !tags.some((kept) => kept.toLowerCase() === name.toLowerCase())) tags.push(name);
  }
  return tags;
}

/**
 * System.Tags after adding and removing tags (ajour#1082), matched without
 * case as Azure DevOps matches them: the item's other tags stay as they
 * are, and added ones go last. Undefined when the tags are already right.
 */
function tagsAfter(current: readonly string[], add: readonly string[], remove: readonly string[]) {
  const removed = new Set(remove.map((name) => name.toLowerCase()));
  const kept = current.filter((tag) => !removed.has(tag.toLowerCase()));
  const added = add.filter(
    (name, index) =>
      !kept.some((tag) => tag.toLowerCase() === name.toLowerCase()) &&
      add.findIndex((other) => other.toLowerCase() === name.toLowerCase()) === index,
  );
  const next = [...kept, ...added];
  const unchanged =
    next.length === current.length && next.every((tag, index) => tag === current[index]);
  return unchanged ? undefined : next.join("; ");
}

/**
 * Writes the settle's changed fields in one update: a title goes to
 * System.Title (ajour#1094). Tags to add and remove are applied to the
 * item's System.Tags as read just before, and the update only applies at
 * that revision (ajour#1082), as are blockers to link and unlink, read
 * with the item's links (ajour#1093). Priority goes to the
 * connection's priority field, which must be set to write a priority. The
 * field gets the lowest value of the level's range. An assignee is a
 * uniqueName, and null unassigns.
 */
export async function writeAzureSettle(
  config: AzureDevOpsConnectionInput,
  request: ConnectorSettleWriteRequest,
): Promise<ConnectorSettleWriteResult> {
  const id = requireWorkItemId(config, request.sourceId);
  const assignee = request.assignee?.trim();
  if (assignee === "") {
    throw new Error("An assignee needs a uniqueName. Send null to unassign.");
  }
  const fields: Record<string, number | string> = {};
  if (request.title !== undefined) {
    fields["System.Title"] = request.title;
  }
  if (request.state !== undefined) {
    fields["System.State"] = request.state;
  }

  const priorityField = await resolveAzureFieldMetadata(config, config.priorityFieldName);
  if (request.priority !== undefined) {
    if (!priorityField) {
      throw new Error(
        "Set a priority field on the Azure DevOps connection to write priority.",
      );
    }
    const value = priorityValueForLevel(config.priorityLevels, request.priority);
    if (value === undefined) {
      throw new Error(
        `Set the ${priorityLevelLabel(request.priority)} priority values on the Azure DevOps connection to write that priority.`,
      );
    }
    // Picklist and text fields take the number as text.
    fields[priorityField.resolvedReferenceName] = priorityField.type
      ?.toLowerCase()
      .includes("string")
      ? String(value)
      : value;
  }

  if (request.assignee !== undefined) {
    // An empty value clears an identity field, as Microsoft's "Reset an
    // identity field" sample for work item updates does.
    fields["System.AssignedTo"] = assignee ?? "";
  }

  const blockers = { add: request.addBlockedBy, remove: request.removeBlockedBy };
  checkBlockers(config, id, blockers);
  const writesTags = Boolean(request.addLabels?.length || request.removeLabels?.length);
  const addTags = (request.addLabels ?? []).map(requireTagName);
  const removeTags = (request.removeLabels ?? []).map(requireTagName);

  let read: AzureWorkItem | undefined;
  if (changesBlockers(blockers)) {
    read = await readWithRelations(config, id);
  } else if (writesTags) {
    read = await requestAzureDevOps<AzureWorkItem>(config, `/_apis/wit/workitems/${id}`, {
      query: {
        fields: "System.Tags,System.State,System.WorkItemType,System.TeamProject",
        "api-version": "7.1",
      },
    });
  }
  if (read && writesTags) {
    const tags = tagsAfter(tagsIn(read.fields?.["System.Tags"]), addTags, removeTags);
    // An empty value clears the tags.
    if (tags !== undefined) fields["System.Tags"] = tags;
  }
  const relations = read && changesBlockers(blockers) ? blockerOperations(config, id, read, blockers) : [];

  // Tags and links are built from what was read, so the update only applies at that revision.
  const readTags = fields["System.Tags"] !== undefined;
  const readLinks = relations.length > 0;
  const atRevision = readTags || readLinks ? read?.rev : undefined;
  let updated: AzureWorkItem | undefined;
  try {
    updated =
      (await updateAzureWorkItemFields(config, String(id), fields, { atRevision, relations })) ?? read;
  } catch (error) {
    if (atRevision !== undefined && isRevisionConflict(error)) {
      throw new Error(changedSinceRead(readTags, readLinks));
    }
    throw error;
  }
  if (!updated) {
    throw new Error("A settle write needs a state, a priority, an assignee, a title, tags or blockers.");
  }

  const state = normalizeDisplayValue(updated.fields?.["System.State"]);
  const info = await createStateCategoryResolver(config, requestAzureDevOps).describeState(
    getProjectName(updated),
    normalizeDisplayValue(updated.fields?.["System.WorkItemType"]),
    state,
  );
  return {
    state,
    stateCategory: info.category,
    stateDone: info.done,
    // The revision the write made, which the item's activity names too.
    ...(updated.rev !== undefined ? { revision: String(updated.rev) } : {}),
    priority: priorityField
      ? priorityLevelForValue(
          config.priorityLevels,
          parsePriorityValue(updated.fields?.[priorityField.resolvedReferenceName]),
        )
      : undefined,
  };
}

/**
 * Why an update at the revision read was refused, naming what was read.
 * Tags come from a settle's hand-back, so that message says how to settle
 * without it; links alone come from an agent, who sets them again.
 */
function changedSinceRead(tags: boolean, links: boolean) {
  if (!tags) {
    return "The work item changed after Ajour read its links, so Ajour changed nothing. Set the blockers again.";
  }
  const read = links ? "tags and links" : "tags";
  return `The work item changed after Ajour read its ${read}. Settle again, or turn off Hand back to the agent.`;
}

/**
 * Whether Azure DevOps refused an update because its `test /rev` failed:
 * someone changed the item after the tags were read. It answers 409 or 412,
 * or names the failed test operation.
 */
function isRevisionConflict(error: unknown) {
  if (!(error instanceof AzureRequestError)) return false;
  return (
    error.status === 409 ||
    error.status === 412 ||
    /TestOperationFailed/i.test(error.typeKey ?? "") ||
    /TF26071|test operation failed/i.test(error.message)
  );
}
