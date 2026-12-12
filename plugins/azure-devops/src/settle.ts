import {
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
 * them.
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

/**
 * Writes the settle's changed fields in one update: a title goes to
 * System.Title (ajour#1094). Priority goes to the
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

  const updated = await updateAzureWorkItemFields(config, String(id), fields);
  if (!updated) {
    throw new Error("A settle write needs a state, a priority, an assignee or a title.");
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
