/*
 * The work item types nobody plans work with: those Azure DevOps hides in
 * every process, and those of test management. A sync leaves them out, and
 * the connection form's Add a type doesn't offer them.
 */

/** Their categories. Each process puts them in the hidden types category; older servers put the test types only in their own. */
export const HIDDEN_TYPE_CATEGORIES = [
  "Microsoft.HiddenCategory",
  "Microsoft.TestCaseCategory",
  "Microsoft.TestPlanCategory",
  "Microsoft.TestSuiteCategory",
  "Microsoft.SharedStepCategory",
  "Microsoft.SharedParameterCategory",
  "Microsoft.CodeReviewRequestCategory",
  "Microsoft.CodeReviewResponseCategory",
  "Microsoft.FeedbackRequestCategory",
  "Microsoft.FeedbackResponseCategory",
] as const;

/**
 * Their names, for a server whose categories don't hold them. WIQL matches
 * an unknown category to no type without an error, so names back the
 * categories up.
 */
export const HIDDEN_TYPE_NAMES = [
  "Code Review Request",
  "Code Review Response",
  "Feedback Request",
  "Feedback Response",
  "Shared Parameter",
  "Shared Steps",
  "Test Case",
  "Test Plan",
  "Test Suite",
] as const;

const HIDDEN_TYPE_KEYS = new Set(
  HIDDEN_TYPE_NAMES.map((name) => name.toLowerCase()),
);

/** Whether a type is one of them by name, trimmed and in any case. */
export function isHiddenTypeName(name: string) {
  return HIDDEN_TYPE_KEYS.has(name.trim().toLowerCase());
}

/** The WIQL clauses that leave them out, joined with AND. */
export function hiddenTypeClauses() {
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  return [
    ...HIDDEN_TYPE_CATEGORIES.map(
      (category) => `[System.WorkItemType] NOT IN GROUP ${quote(category)}`,
    ),
    `[System.WorkItemType] NOT IN (${HIDDEN_TYPE_NAMES.map(quote).join(", ")})`,
  ];
}
