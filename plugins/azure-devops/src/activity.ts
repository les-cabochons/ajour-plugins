import {
  requestAzureDevOps,
  type AzureDevOpsConnectionInput,
} from "./azure-devops.ts";
import { fetchViewer, person, requireWorkItemId } from "./comments.ts";
import type {
  BacklogActivityChange,
  BacklogItemActivityRequest,
  BacklogItemActivityResult,
} from "./contract.ts";

/*
 * A work item's activity for Ajour's backlog peek
 * (les-cabochons/ajour#1086): its creation and its state and assignee
 * changes, read from `workItems/{id}/updates`. Ajour reads it when the peek
 * opens and never stores it. Azure DevOps lists updates oldest first: one
 * per revision, plus one for each link change made on its own, which keeps
 * the item's revision. So the item's revision only says where the updates
 * end at the earliest: the plugin reads forward from just before it until a
 * short page ends the list, then goes back a page at a time only until it
 * has enough changes. When the forward pages run out first, it finds the
 * end with one-update reads before it reads back from there, so old changes
 * never pass for the newest. A read that can't find the end, or reaches no
 * change, fails rather than answer a partial list as the item's activity.
 */

/** The most updates Azure DevOps answers in one page. */
const PAGE_SIZE = 200;
/** How many pages one read asks for at most: about the newest 1,000 updates. */
const MAX_PAGES = 5;
/**
 * How many one-update reads finding the end may take: doubling from the
 * last full page, then halving, it finds an end about 800,000 updates on.
 */
const MAX_PROBES = 24;

const TOO_MANY_UPDATES =
  "This work item has more updates than Ajour reads for its activity.";

interface AzureIdentityRef {
  id?: string;
  displayName?: string;
  uniqueName?: string;
}

interface FieldChange<T> {
  oldValue?: T;
  newValue?: T;
}

interface AzureUpdate {
  id: number;
  rev?: number;
  revisedBy?: AzureIdentityRef;
  fields?: {
    "System.State"?: FieldChange<string>;
    "System.AssignedTo"?: FieldChange<AzureIdentityRef | string>;
    "System.ChangedDate"?: FieldChange<string>;
    "System.CreatedDate"?: FieldChange<string>;
  };
}

/** An assignee by display name. Older servers send "Name <name@acme.com>". */
function assigneeName(value: AzureIdentityRef | string | undefined) {
  if (!value) return undefined;
  if (typeof value === "string") {
    return value.replace(/\s*<[^>]*>\s*$/, "").trim() || undefined;
  }
  return value.displayName?.trim() || value.uniqueName?.trim() || undefined;
}

/** The update's changes, newest last, as Ajour reads them. */
function changesOf(update: AzureUpdate): BacklogActivityChange[] {
  const fields = update.fields ?? {};
  const rev = update.rev ?? update.id;
  const at = fields["System.ChangedDate"]?.newValue;
  if (!at) return [];
  const base = {
    at,
    ...(update.revisedBy ? { actor: person(update.revisedBy) } : {}),
    // The revision a settle write answers, so Ajour can tell its own writes.
    revision: String(rev),
  };
  // The first update creates the item; a link change on revision 1 doesn't.
  if (update.id === 1) {
    return [
      {
        ...base,
        id: `${rev}:created`,
        kind: "created",
        at: fields["System.CreatedDate"]?.newValue ?? at,
      },
    ];
  }
  const changes: BacklogActivityChange[] = [];
  const state = fields["System.State"];
  if (state && state.newValue !== state.oldValue) {
    changes.push({
      ...base,
      id: `${rev}:state`,
      kind: "state",
      ...(state.oldValue ? { from: state.oldValue } : {}),
      ...(state.newValue ? { to: state.newValue } : {}),
    });
  }
  const assignee = fields["System.AssignedTo"];
  if (assignee) {
    const from = assigneeName(assignee.oldValue);
    const to = assigneeName(assignee.newValue);
    if (from !== to) {
      changes.push({
        ...base,
        id: `${rev}:assignee`,
        kind: "assignee",
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
      });
    }
  }
  return changes;
}

/** The updates from position `skip`, oldest first, at most `top`. */
async function readUpdates(
  config: AzureDevOpsConnectionInput,
  id: number,
  skip: number,
  top: number,
) {
  const answer = await requestAzureDevOps<{ value?: AzureUpdate[] }>(
    config,
    `/_apis/wit/workItems/${id}/updates`,
    { query: { $top: top, $skip: skip, "api-version": "7.1" } },
  );
  return answer.value ?? [];
}

/** Whether an update sits at position `index`. */
async function hasUpdateAt(
  config: AzureDevOpsConnectionInput,
  id: number,
  index: number,
) {
  return (await readUpdates(config, id, index, 1)).length > 0;
}

/**
 * Where the updates end, past position `last`, which holds one: reads one
 * update a step further, doubling the step, until one is missing, then
 * halves the gap. Fails when that takes more than `MAX_PROBES` reads.
 */
async function findEnd(
  config: AzureDevOpsConnectionInput,
  id: number,
  last: number,
) {
  let probes = 0;
  const probe = async (index: number) => {
    if (probes++ >= MAX_PROBES) throw new Error(TOO_MANY_UPDATES);
    return await hasUpdateAt(config, id, index);
  };
  let step = PAGE_SIZE;
  let missing = last + step;
  while (await probe(missing)) {
    last = missing;
    step *= 2;
    missing = last + step;
  }
  while (missing - last > 1) {
    const middle = Math.floor((last + missing) / 2);
    if (await probe(middle)) last = middle;
    else missing = middle;
  }
  return last + 1;
}

/** The item's newest changes, newest first, with its creation once the read reaches it. */
export async function listAzureItemActivity(
  config: AzureDevOpsConnectionInput,
  request: BacklogItemActivityRequest,
): Promise<BacklogItemActivityResult> {
  const id = requireWorkItemId(config, request.sourceId);
  const [viewer, workItem] = await Promise.all([
    fetchViewer(config),
    requestAzureDevOps<{ rev?: number }>(config, `/_apis/wit/workitems/${id}`, {
      query: { fields: "System.Rev", "api-version": "7.1" },
    }),
  ]);
  const revisions = Math.max(1, workItem.rev ?? 1);
  // A page that reaches one past the newest revision's position comes back
  // short when no link-only update follows it: one request in the usual case.
  const start = Math.max(0, revisions - (PAGE_SIZE - 1));
  let pages = 0;
  let newest: AzureUpdate[] = [];
  let ended = false;
  for (let skip = start; pages < MAX_PAGES; skip += PAGE_SIZE) {
    const page = await readUpdates(config, id, skip, PAGE_SIZE);
    pages++;
    newest.push(...page);
    if (page.length < PAGE_SIZE) {
      ended = true;
      break;
    }
  }
  // Where the backward read starts: before the updates already read.
  let end = start;
  if (!ended) {
    // Every page came back full, so the newest updates lie further on.
    end = await findEnd(config, id, start + pages * PAGE_SIZE - 1);
    newest = [];
    pages = 0;
  }
  // Newest first.
  const changes = newest.flatMap(changesOf).reverse();
  for (
    ;
    pages < MAX_PAGES && end > 0 && changes.length < request.limit;
    pages++
  ) {
    const skip = Math.max(0, end - PAGE_SIZE);
    const page = await readUpdates(config, id, skip, end - skip);
    changes.push(...page.flatMap(changesOf).reverse());
    end = skip;
  }
  // Updates are left to read and none of those read changed a field
  // Activity shows: answering none would say the item has no changes.
  if (changes.length === 0 && end > 0) throw new Error(TOO_MANY_UPDATES);
  return { viewer, changes: changes.slice(0, request.limit) };
}
