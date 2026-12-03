// The mapping from ChronOps' snapshot to Ajour's generic project source
// snapshot. Everything ChronOps-specific that Ajour shows comes from here:
// the source label, the project links and the note on missing hours.
import type {
  ChronopsBudget,
  ChronopsBudgetStatus,
  ChronopsProject,
  ChronopsSnapshot,
  ChronopsTask,
} from "./chronops.ts";
import type {
  ProjectSourceBudget,
  ProjectSourceProject,
  ProjectSourceSnapshot,
  ProjectSourceTask,
} from "@ajour/plugin-sdk";
import { PROJECT_SOURCE_BOUNDS } from "./contract.ts";

export const SOURCE_LABEL = "ChronOps";

/** The ChronOps Grafana app, where "Open in ChronOps" leads. */
export const CHRONOPS_HOME_URL = "https://minehunter.az.nventive.com/a/wepoint-chronops-app";

/** Shown by Ajour when ChronOps cannot give the user's hours. */
export const HOURS_NOTE = "Link your Workday name in ChronOps to compare your hours";

/**
 * The project's page in ChronOps, or undefined when the link is longer than
 * Ajour takes. Ajour refuses the whole snapshot for one bad link, and a cut
 * link would lead nowhere, so the project goes without one.
 */
export function projectUrl(code: string) {
  const url = `${CHRONOPS_HOME_URL}/timetracking/projects/${encodeURIComponent(code)}`;
  return url.length <= PROJECT_SOURCE_BOUNDS.url ? url : undefined;
}

/** ChronOps' health colours in Ajour's words. */
const BUDGET_STATUS: Record<Exclude<ChronopsBudgetStatus, "Unconfigured">, NonNullable<ProjectSourceBudget["status"]>> = {
  Green: "ok",
  Yellow: "warning",
  Red: "over",
};

/** Ajour refuses an empty text where it expects none, so blank becomes absent. */
function nonBlank(text: string | null): string | undefined {
  const trimmed = text?.trim();
  return trimmed ? trimmed : undefined;
}

/** A text Ajour would refuse for its length is cut, with an ellipsis to say so. */
function cut(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
}

/**
 * An id is never cut, since a cut one would name something else next time.
 * The contract puts no bound on ChronOps ids, so this is the one place the
 * two sides can disagree. Ajour trims it and links by it, so a blank one
 * stops the sync with the reason.
 */
function remoteId(rawId: string, what: string) {
  const id = rawId.trim();
  if (!id) {
    throw new Error(`ChronOps sent a blank ${what}. Ajour links projects and tasks by it, so the sync stops here.`);
  }
  if (id.length > PROJECT_SOURCE_BOUNDS.remoteId) {
    throw new Error(`ChronOps ${what} "${id.slice(0, 20)}\u2026" is longer than ${PROJECT_SOURCE_BOUNDS.remoteId} characters, the most Ajour accepts.`);
  }
  return id;
}

/**
 * The first day of the report's month, YYYY-MM-DD, from the report's own
 * date rather than UTC's, as ChronOps counts its month where it runs.
 */
function monthStart(reportAt: string) {
  return `${reportAt.slice(0, 7)}-01`;
}

/**
 * Ajour's budget with its format. The vendored SDK 0.3.0 predates `format`
 * (ajour#1007); Ajour reads it, and an older Ajour drops it.
 */
type BudgetWithFormat = ProjectSourceBudget & { format?: "perTask" | "monthly" | "fixed" };

/** ChronOps' tracking modes in Ajour's words. */
const BUDGET_FORMAT: Record<ChronopsBudget["mode"], NonNullable<BudgetWithFormat["format"]>> = {
  monthly: "monthly",
  perTask: "perTask",
  contract: "fixed",
};

/**
 * A budget in hours, in its format: a monthly cap, a per-task project's
 * forecast of the month, or a contract's hours. Its figures count from
 * `periodStart`; before version 4, a monthly budget's from the report's
 * month and a contract's from no given day. A project without a cap has no
 * budget to show. ChronOps' dollars never reach Ajour (its ADR-0049).
 */
function mapBudget(budget: ChronopsBudget, reportMonth: string): BudgetWithFormat | undefined {
  if (budget.capHours === null) return undefined;
  const since = budget.periodStart ?? (budget.mode === "contract" ? undefined : reportMonth);
  return {
    format: BUDGET_FORMAT[budget.mode],
    unit: "hours",
    total: budget.capHours,
    consumed: budget.consumedHours,
    ...(budget.remainingHours !== null ? { remaining: budget.remainingHours } : {}),
    status: budget.status === "Unconfigured" ? "unknown" : BUDGET_STATUS[budget.status],
    ...(since ? { since } : {}),
  };
}

/**
 * The task's budget hours as ChronOps shows them (its ADR-0047): the budget a
 * lead set, otherwise Workday's estimate when it is over 0, otherwise none.
 */
function budgetHours(task: ChronopsTask): number | undefined {
  return task.budgetHours ?? (task.estimateHours > 0 ? task.estimateHours : undefined);
}

/**
 * The task's worked hours as ChronOps shows them: Workday's plus the lead's
 * adjustment, rounded to the hundredth so float noise never changes the
 * snapshot. Ajour takes no negative hours, so a larger negative adjustment
 * reads as none used. Undefined from a version 2 snapshot.
 */
function workedHours(task: ChronopsTask): number | undefined {
  if (task.workedHours === null) return undefined;
  return Math.max(0, Math.round((task.workedHours + task.workedHoursAdjustment) * 100) / 100);
}

function mapTask(task: ChronopsTask): ProjectSourceTask {
  const id = remoteId(task.id, "task id");
  const budget = budgetHours(task);
  const worked = workedHours(task);
  return {
    remoteId: id,
    // Ajour refuses a blank name, so a task ChronOps left unnamed goes by its id.
    name: cut(nonBlank(task.name) ?? id, PROJECT_SOURCE_BOUNDS.name),
    closed: task.closed,
    billable: task.billable,
    ...(budget !== undefined ? { estimateHours: budget } : {}),
    assigned: task.assignedToMe,
    ...(task.myHours !== null ? { myHours: task.myHours } : {}),
    ...(worked !== undefined ? { workedHours: worked } : {}),
  };
}

function mapProject(project: ChronopsProject, reportMonth: string): ProjectSourceProject {
  const budget = mapBudget(project.budget, reportMonth);
  const client = nonBlank(project.client);
  // The code is the remote id, so the remote id's bound, the tighter of the two, applies.
  const code = remoteId(project.code, "project code");
  const url = projectUrl(code);
  return {
    remoteId: code,
    code,
    // Ajour refuses a blank name, so a project ChronOps left unnamed goes by its code.
    name: cut(nonBlank(project.name) ?? code, PROJECT_SOURCE_BOUNDS.name),
    ...(client !== undefined ? { client: cut(client, PROJECT_SOURCE_BOUNDS.client) } : {}),
    ...(url !== undefined ? { url } : {}),
    // ChronOps may not know. Ajour archives a complete project, so unknown stays open.
    complete: project.complete ?? false,
    ...(project.contractStart !== null ? { startsOn: project.contractStart } : {}),
    ...(project.contractEnd !== null ? { endsOn: project.contractEnd } : {}),
    ...(budget ? { budget } : {}),
    tasks: project.tasks.map(mapTask),
  };
}

/** Ajour refuses a snapshot past its counts, so the sync fails with the reason rather than silently. */
function checkCounts(snapshot: ChronopsSnapshot) {
  const tasks = snapshot.projects.reduce((count, project) => count + project.tasks.length, 0);
  if (snapshot.projects.length > PROJECT_SOURCE_BOUNDS.projects) {
    throw new Error(`ChronOps lists ${snapshot.projects.length} projects, and Ajour accepts at most ${PROJECT_SOURCE_BOUNDS.projects} in one snapshot.`);
  }
  if (tasks > PROJECT_SOURCE_BOUNDS.tasks) {
    throw new Error(`ChronOps lists ${tasks} tasks, and Ajour accepts at most ${PROJECT_SOURCE_BOUNDS.tasks} in one snapshot.`);
  }
}

export function mapChronopsSnapshot(snapshot: ChronopsSnapshot): ProjectSourceSnapshot {
  checkCounts(snapshot);
  const reportMonth = monthStart(snapshot.reportAt);
  return {
    source: { label: SOURCE_LABEL, url: CHRONOPS_HOME_URL },
    asOf: snapshot.reportAt,
    // myHours is the current month's only.
    me: { hoursAvailable: snapshot.me.workerLinked, hoursNote: HOURS_NOTE, hoursSince: reportMonth },
    projects: snapshot.projects.map((project) => mapProject(project, reportMonth)),
  };
}
