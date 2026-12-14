import {
  AzureRequestError,
  parseAzureWorkItemId,
  parseRelatedWorkItemId,
  requestAzureDevOps,
  updateAzureWorkItemFields,
  type AzureDevOpsConnectionInput,
  type AzureRelationOperation,
  type AzureWorkItem,
} from "./azure-devops.ts";
import { organizationRootUrl } from "./pull-request-config.ts";

/**
 * Blocker writes (ajour#1093): a blocker is a predecessor, the far end of a
 * `System.LinkTypes.Dependency-Reverse` link, as the sync reads it
 * (ajour#1080). A settle folds these links into its one update, and a create
 * links them after it makes the item with `writeBlockers`.
 */

const PREDECESSOR = "System.LinkTypes.Dependency-Reverse";

/** Blockers to link and unlink, by source id. */
export interface BlockerChange {
  add?: readonly string[];
  remove?: readonly string[];
}

/**
 * A link update Azure DevOps didn't answer as made or refused, so it may have
 * made it: an answer that doesn't name the item, or any failure after the
 * update was sent other than Azure DevOps's own refusal.
 */
export class UnconfirmedWriteError extends Error {}

/**
 * Whether the update's failure is Azure DevOps's own refusal: a 4xx other
 * than 408 carrying its error type. Anything else may follow an update it
 * made, as for a create (`failedCreate`).
 */
function refusedUpdate(error: unknown) {
  return (
    error instanceof AzureRequestError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.typeKey !== undefined
  );
}

export function changesBlockers(change: BlockerChange) {
  return Boolean(change.add?.length || change.remove?.length);
}

/** Each blocker's work item id, refusing one from another organization and the item itself. */
function blockerIds(
  config: AzureDevOpsConnectionInput,
  workItemId: number,
  sourceIds: readonly string[] = [],
) {
  return sourceIds.map((sourceId) => {
    const id = parseAzureWorkItemId(sourceId, config.organizationUrl);
    if (id === null) {
      throw new Error(`"${sourceId}" is not an Azure DevOps work item.`);
    }
    if (id === workItemId) throw new Error("A work item can't block itself.");
    return id;
  });
}

/** Refuses blockers that can't be linked, before anything is read or written. */
export function checkBlockers(
  config: AzureDevOpsConnectionInput,
  workItemId: number,
  change: BlockerChange,
) {
  blockerIds(config, workItemId, change.add);
  blockerIds(config, workItemId, change.remove);
}

/** The work item with its links and revision, which the link operations index into. */
export async function readWithRelations(config: AzureDevOpsConnectionInput, workItemId: number) {
  // Azure DevOps refuses `fields` with `$expand`, so this reads every field.
  return await requestAzureDevOps<AzureWorkItem>(config, `/_apis/wit/workitems/${workItemId}`, {
    query: { $expand: "relations", "api-version": "7.1" },
  });
}

/**
 * The operations that link and unlink the blockers on the item as read.
 * A blocker already linked, or one to remove that isn't, needs none.
 * Removals go from the last index down, so each index still names its link
 * when Azure DevOps applies it, and new links go after them.
 */
export function blockerOperations(
  config: AzureDevOpsConnectionInput,
  workItemId: number,
  workItem: AzureWorkItem,
  change: BlockerChange,
): AzureRelationOperation[] {
  const add = blockerIds(config, workItemId, change.add);
  const remove = new Set(blockerIds(config, workItemId, change.remove));
  const linked = new Map<number, number[]>();
  (workItem.relations ?? []).forEach((relation, index) => {
    if (relation.rel !== PREDECESSOR) return;
    const id = parseRelatedWorkItemId(relation);
    if (id !== null) linked.set(id, [...(linked.get(id) ?? []), index]);
  });

  const removals = [...linked]
    .filter(([id]) => remove.has(id))
    .flatMap(([, indexes]) => indexes)
    .sort((left, right) => right - left)
    .map((index): AzureRelationOperation => ({ op: "remove", path: `/relations/${index}` }));
  // A connection saved with a project path still links to the organization root.
  const organization = organizationRootUrl(config.organizationUrl);
  const additions = [...new Set(add)]
    .filter((id) => !linked.has(id) && !remove.has(id))
    .map(
      (id): AzureRelationOperation => ({
        op: "add",
        path: "/relations/-",
        value: { rel: PREDECESSOR, url: `${organization}/_apis/wit/workItems/${id}` },
      }),
    );
  return [...removals, ...additions];
}

/**
 * Links and unlinks the item's blockers on their own, in one update at the
 * revision its links were read at. Returns the updated item, or undefined
 * when the links were already right. An update Azure DevOps neither confirms
 * nor refuses throws `UnconfirmedWriteError`.
 */
export async function writeBlockers(
  config: AzureDevOpsConnectionInput,
  workItemId: number,
  change: BlockerChange,
): Promise<AzureWorkItem | undefined> {
  checkBlockers(config, workItemId, change);
  if (!changesBlockers(change)) return undefined;
  const read = await readWithRelations(config, workItemId);
  const relations = blockerOperations(config, workItemId, read, change);
  if (relations.length === 0) return undefined;
  let updated: AzureWorkItem | undefined;
  try {
    updated = await updateAzureWorkItemFields(config, String(workItemId), {}, {
      atRevision: read.rev,
      relations,
    });
  } catch (error) {
    if (refusedUpdate(error)) throw error;
    const reason = error instanceof Error && error.message ? ` ${error.message}` : "";
    throw new UnconfirmedWriteError(`Ajour couldn't confirm the update to #${workItemId}.${reason}`);
  }
  if (updated?.id !== workItemId) {
    throw new UnconfirmedWriteError(`Azure DevOps's answer doesn't name #${workItemId}.`);
  }
  return updated;
}
