/**
 * Spec trees (les-cabochons/ajour#1077, Ajour's ADR 0036): which work items
 * are specs, under the spec rules of the process profiles the user turned
 * on. Ajour sends the rules as `syncOptions.specTrees` on a full sync; the
 * rules are compared as written, as Ajour compares them.
 */

/** One spec rule: a work item type, a tag, or the top of a tree with children. */
export type SpecRule = { itemTypes: string[] } | { labels: string[] } | { treeTop: true };

export interface SpecTrees {
  rules: SpecRule[];
  /** A project's own rules; an empty list turns spec trees off there. */
  projects?: Record<string, SpecRule[]>;
  /**
   * The source ids of the items an agent created through Ajour's MCP server
   * (les-cabochons/ajour#1091, #1092): each is in scope with its tree,
   * whatever the rules say, while its project's rules are on.
   */
  created?: string[];
}

/** What a rule reads of a work item. */
export interface SpecFacts {
  project: string;
  type: string;
  /** Its tags. */
  labels: readonly string[];
  hasParent: boolean;
  childCount: number;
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

/** The rules a project follows: its own, else the connection's. */
export function rulesFor(scope: SpecTrees, project: string): SpecRule[] {
  return scope.projects && Object.hasOwn(scope.projects, project) ? scope.projects[project]! : scope.rules;
}

/** Whether any rule of its project makes the work item a spec. */
export function isSpec(scope: SpecTrees, item: SpecFacts): boolean {
  return rulesFor(scope, item.project).some((rule) => {
    if ("itemTypes" in rule) return rule.itemTypes.includes(item.type);
    if ("labels" in rule) return item.labels.some((label) => rule.labels.includes(label));
    return !item.hasParent && item.childCount > 0;
  });
}

/** Whether some project's rules could make a work item a spec at all. */
export function anySpecRule(scope: SpecTrees): boolean {
  return scope.rules.length > 0 || Object.values(scope.projects ?? {}).some((rules) => rules.length > 0);
}

/**
 * The WIQL condition a search for the user's specs can narrow to: the
 * types and tags of every project's rules, joined with OR. Empty when a
 * tree-top rule needs every work item read, since WIQL can't ask for a work
 * item without a parent; null when no rule names a type or a tag. Azure
 * DevOps compares types and tags ignoring case, so the search may find more
 * than the rules match; `isSpec` decides.
 */
export function specCondition(scope: SpecTrees): string | null {
  const rules = [scope.rules, ...Object.values(scope.projects ?? {})].flat();
  if (rules.some((rule) => "treeTop" in rule)) return "";
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const types = [...new Set(rules.flatMap((rule) => ("itemTypes" in rule ? rule.itemTypes : [])))];
  const labels = [...new Set(rules.flatMap((rule) => ("labels" in rule ? rule.labels : [])))];
  const conditions = [
    ...(types.length > 0 ? [`[System.WorkItemType] IN (${types.map(quote).join(", ")})`] : []),
    ...labels.map((label) => `[System.Tags] CONTAINS ${quote(label)}`),
  ];
  return conditions.length > 0 ? `(${conditions.join(" OR ")})` : null;
}
