/**
 * Spec trees (les-cabochons/ajour#1076, Ajour's ADR 0036): which issues are
 * specs, under the spec rules of the process profiles the user turned on.
 * Ajour sends the rules as `syncOptions.specTrees` on a full sync; the
 * rules are compared as written, as Ajour compares them.
 */

/** One spec rule: an issue type, a label, or the top of a tree with children. */
export type SpecRule = { itemTypes: string[] } | { labels: string[] } | { treeTop: true };

export interface SpecTrees {
  rules: SpecRule[];
  /** A repository's own rules; an empty list turns spec trees off there. */
  projects?: Record<string, SpecRule[]>;
  /**
   * The issues Ajour created through its MCP server on this connection
   * (ajour#1091), as URLs or `owner/repo#n`: each is in scope with its tree,
   * whatever the rules say, in a repository whose rules are on.
   */
  created?: string[];
}

/** What a rule reads of an issue. */
export interface SpecFacts {
  repository: string;
  type: string;
  labels: readonly string[];
  hasParent: boolean;
  subIssueCount: number;
}

function readStrings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined;
}

function readRule(value: unknown): SpecRule | undefined {
  if (!value || typeof value !== "object") return undefined;
  const rule = value as Record<string, unknown>;
  const itemTypes = readStrings(rule.itemTypes);
  if (itemTypes) return { itemTypes };
  const labels = readStrings(rule.labels);
  if (labels) return { labels };
  return rule.treeTop === true ? { treeTop: true } : undefined;
}

function readRules(value: unknown): SpecRule[] {
  return Array.isArray(value) ? value.flatMap((entry) => readRule(entry) ?? []) : [];
}

/** The scope Ajour sent, or undefined when it sent none: then no spec brings a tree. */
export function readSpecTrees(value: unknown): SpecTrees | undefined {
  if (!value || typeof value !== "object") return undefined;
  const scope = value as Record<string, unknown>;
  const projects =
    scope.projects && typeof scope.projects === "object"
      ? Object.fromEntries(Object.entries(scope.projects).map(([name, rules]) => [name, readRules(rules)]))
      : undefined;
  const created = readStrings(scope.created);
  return {
    rules: readRules(scope.rules),
    ...(projects ? { projects } : {}),
    ...(created?.length ? { created } : {}),
  };
}

/** The rules a repository follows: its own, else the connection's. */
export function rulesFor(scope: SpecTrees, repository: string): SpecRule[] {
  return scope.projects && Object.hasOwn(scope.projects, repository) ? scope.projects[repository]! : scope.rules;
}

/** Whether any rule of its repository makes the issue a spec. */
export function isSpec(scope: SpecTrees, issue: SpecFacts): boolean {
  return rulesFor(scope, issue.repository).some((rule) => {
    if ("itemTypes" in rule) return rule.itemTypes.includes(issue.type);
    if ("labels" in rule) return issue.labels.some((label) => rule.labels.includes(label));
    return !issue.hasParent && issue.subIssueCount > 0;
  });
}

/** Whether some repository's rules could make an issue a spec at all. */
export function anySpecRule(scope: SpecTrees): boolean {
  return scope.rules.length > 0 || Object.values(scope.projects ?? {}).some((rules) => rules.length > 0);
}

/**
 * The labels a search for the user's specs can narrow to, when every rule
 * is a label rule; undefined when some rule needs every issue read.
 */
export function specLabels(scope: SpecTrees): string[] | undefined {
  const rules = [scope.rules, ...Object.values(scope.projects ?? {})].flat();
  if (rules.some((rule) => !("labels" in rule))) return undefined;
  return [...new Set(rules.flatMap((rule) => ("labels" in rule ? rule.labels : [])))];
}

/**
 * The issue types a search for the user's specs can narrow to, when every
 * rule is a type rule; undefined when some rule needs every issue read.
 */
export function specTypes(scope: SpecTrees): string[] | undefined {
  const rules = [scope.rules, ...Object.values(scope.projects ?? {})].flat();
  if (rules.some((rule) => !("itemTypes" in rule))) return undefined;
  return [...new Set(rules.flatMap((rule) => ("itemTypes" in rule ? rule.itemTypes : [])))];
}
