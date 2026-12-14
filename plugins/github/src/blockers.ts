import { GitHubClient, splitRepository, UnconfirmedWriteError } from "./github.ts";

/** An issue by its repository and number. */
export interface IssueRef {
  repository: string;
  number: number;
}

/** Reads an issue URL of the connection's GitHub instance, as `parseIssueUrl` does. */
export type IssueUrlReader = (sourceId: string) => IssueRef | null;

/** Whether the connection syncs the repository, as `repositoryInScope` says. */
export type RepositoryScope = (repository: string) => boolean;

/*
 * Blocker writes (ajour#1093): an issue's "blocked by" dependencies, linked
 * and unlinked by the URLs Ajour's sync names them by. Every lookup comes
 * first, in one query, so a blocker GitHub doesn't have refuses the write
 * before anything changes: `planBlockers` looks them up, `writeBlockers`
 * links them. A settle write and a create both go through the two. Each
 * link is its own `addBlockedBy` or `removeBlockedBy` mutation, so a
 * create can name the links that failed without undoing the rest. Every
 * call is GraphQL, on the endpoint the plugin already uses.
 */

/** GitHub's page limit, as the sync reads blockers. */
const OWN_BLOCKERS = 100;

/** A blocker by its node id, and as the agent reads it. */
interface Blocker {
  id: string;
  name: string;
}

/** The links a write makes, by node id, once the lookups found them. */
export interface BlockerPlan {
  add: Blocker[];
  remove: Blocker[];
}

/** A link GitHub refused, or didn't confirm. */
export interface BlockerFailure {
  kind: "add" | "remove";
  name: string;
  detail: string;
  unconfirmed: boolean;
}

const errorText = (error: unknown) => (error instanceof Error && error.message ? error.message : "Unknown error");

/**
 * The issue a blocker's source id names. A blocker the token can't see,
 * which the sync names `<issue URL>#hidden-blocker-<n>`, has no issue
 * Ajour can name to GitHub.
 */
function blockerRef(readUrl: IssueUrlReader, sourceId: string): IssueRef {
  if (sourceId.includes("#")) {
    throw new Error("GitHub doesn't show this connection that blocker, so Ajour can't change its link.");
  }
  const ref = readUrl(sourceId);
  if (!ref) throw new Error(`${sourceId} is not an issue of the connection's GitHub instance.`);
  return ref;
}

const nameOf = (ref: IssueRef) => `${ref.repository}#${ref.number}`;

function lookupQuery(count: number, own: boolean) {
  const declared = [
    ...Array.from({ length: count }, (_, index) => `$o${index}: String!, $n${index}: String!, $k${index}: Int!`),
    ...(own ? ["$owner: String!, $name: String!, $number: Int!"] : []),
  ].join(", ");
  const fields = [
    ...Array.from(
      { length: count },
      (_, index) => `b${index}: repository(owner: $o${index}, name: $n${index}) { issue(number: $k${index}) { id } }`,
    ),
    ...(own
      ? [
          `own: repository(owner: $owner, name: $name) { issue(number: $number) { blockedBy(first: ${OWN_BLOCKERS}) { nodes { id } } } }`,
        ]
      : []),
  ];
  return `query(${declared}) {\n  ${fields.join("\n  ")}\n}`;
}

type Lookups = Record<string, { issue: { id: string; blockedBy?: { nodes: ({ id: string } | null)[] } } | null } | null>;

/**
 * Looks up the blockers to link and unlink, by their source ids. `issue`,
 * the blocked issue when it exists, is read too: a link it already has, or
 * lacks, is left out. A blocker to link that GitHub doesn't have refuses
 * the write; one to unlink that it doesn't have has no link to remove.
 */
export async function planBlockers(
  client: GitHubClient,
  readUrl: IssueUrlReader,
  inScope: RepositoryScope,
  { issue, add, remove }: { issue?: IssueRef; add: readonly string[]; remove: readonly string[] },
): Promise<BlockerPlan> {
  const refs = [...add, ...remove].map((sourceId) => blockerRef(readUrl, sourceId));
  if (refs.length === 0) return { add: [], remove: [] };
  // A link to an issue the connection doesn't sync would point at an item
  // Ajour never shows. An existing one can still go.
  const outside = refs.slice(0, add.length).find((ref) => !inScope(ref.repository));
  if (outside) {
    throw new Error(
      `${nameOf(outside)} is outside the repositories this connection syncs, so Ajour can't link it: Ajour wouldn't show it.`,
    );
  }
  const variables: Record<string, unknown> = {};
  refs.forEach((ref, index) => {
    const [owner, name] = splitRepository(ref.repository);
    Object.assign(variables, { [`o${index}`]: owner, [`n${index}`]: name, [`k${index}`]: ref.number });
  });
  if (issue) {
    const [owner, name] = splitRepository(issue.repository);
    Object.assign(variables, { owner, name, number: issue.number });
  }
  let found: Lookups;
  try {
    found = await client.queryAllowingMissing<Lookups>(lookupQuery(refs.length, Boolean(issue)), variables);
  } catch (error) {
    throw new Error(`GitHub couldn't look up the blockers, so Ajour changed nothing. ${errorText(error)}`);
  }
  const own = found.own?.issue?.blockedBy?.nodes;
  const ownIds = new Set((own ?? []).flatMap((node) => (node ? [node.id] : [])));
  // Past the page, the issue may have links it doesn't show.
  const whole = own !== undefined && own.length < OWN_BLOCKERS;
  const plan: BlockerPlan = { add: [], remove: [] };
  refs.forEach((ref, index) => {
    const id = found[`b${index}`]?.issue?.id;
    const adding = index < add.length;
    if (adding) {
      if (!id) throw new Error(`GitHub could not find issue ${nameOf(ref)}.`);
      if (!ownIds.has(id)) plan.add.push({ id, name: nameOf(ref) });
    } else if (id && (!whole || ownIds.has(id))) {
      plan.remove.push({ id, name: nameOf(ref) });
    }
  });
  return plan;
}

const ADD_MUTATION = `mutation($issueId: ID!, $blockingIssueId: ID!) {
  addBlockedBy(input: { issueId: $issueId, blockingIssueId: $blockingIssueId }) { issue { id } }
}`;

const REMOVE_MUTATION = `mutation($issueId: ID!, $blockingIssueId: ID!) {
  removeBlockedBy(input: { issueId: $issueId, blockingIssueId: $blockingIssueId }) { issue { id } }
}`;

/**
 * Unlinks, then links, the planned blockers of the issue `issueId`, one at
 * a time, and returns those that failed. An answer without errors that
 * doesn't name the issue confirms nothing.
 */
export async function writeBlockers(
  client: GitHubClient,
  issueId: string,
  plan: BlockerPlan,
): Promise<BlockerFailure[]> {
  const failures: BlockerFailure[] = [];
  // Removals go first: an issue at GitHub's dependency limit that swaps one
  // blocker for another frees the slot before the new link needs it.
  const steps = [
    ...plan.remove.map((blocker) => ({ kind: "remove" as const, blocker })),
    ...plan.add.map((blocker) => ({ kind: "add" as const, blocker })),
  ];
  for (const { kind, blocker } of steps) {
    try {
      const answer = await client.mutation<Record<string, { issue?: { id?: unknown } | null } | null>>(
        kind === "add" ? ADD_MUTATION : REMOVE_MUTATION,
        { issueId, blockingIssueId: blocker.id },
      );
      const field = kind === "add" ? "addBlockedBy" : "removeBlockedBy";
      if (answer?.[field]?.issue?.id !== issueId) {
        throw new UnconfirmedWriteError("GitHub's answer doesn't name the issue.");
      }
    } catch (error) {
      failures.push({
        kind,
        name: blocker.name,
        detail: errorText(error),
        unconfirmed: error instanceof UnconfirmedWriteError,
      });
    }
  }
  return failures;
}

/**
 * What a settle's failed links say, as one error: the links GitHub refused
 * and those it didn't confirm, the planned links that went through, and
 * whether the settle's other changes, its title, state, assignees or
 * labels, went through, as they do before any link.
 */
export function blockerWriteError(plan: BlockerPlan, failures: readonly BlockerFailure[], othersLanded: boolean) {
  const refused = failures.filter((failure) => !failure.unconfirmed);
  const unconfirmed = failures.filter((failure) => failure.unconfirmed);
  const names = (list: readonly BlockerFailure[]) => list.map((failure) => failure.name).join(", ");
  const landed = (kind: BlockerFailure["kind"]) =>
    plan[kind]
      .filter((blocker) => !failures.some((failure) => failure.kind === kind && failure.name === blocker.name))
      .map((blocker) => blocker.name);
  const linked = landed("add");
  const unlinked = landed("remove");
  const links = [
    linked.length > 0 ? `blocked by ${linked.join(", ")}` : "",
    unlinked.length > 0 ? `no longer blocked by ${unlinked.join(", ")}` : "",
  ].filter(Boolean);
  const sentences = [
    refused.length > 0
      ? `GitHub refused to change what blocks the issue (${names(refused)}): ${refused[0]!.detail}`
      : "",
    unconfirmed.length > 0
      ? `GitHub didn't confirm the change to what blocks the issue (${names(unconfirmed)}), so it may have made it: ${unconfirmed[0]!.detail}`
      : "",
    links.length > 0 ? `The other links went through: the issue is now ${links.join(", and ")}` : "",
    othersLanded ? "The settle's other changes went through; the next sync shows them." : "",
  ];
  return new Error(sentences.filter(Boolean).map((sentence) => sentence.replace(/[.\s]*$/, ".")).join(" "));
}

/**
 * What a create's failed links say, as the sentences of its `missing`:
 * one for the links GitHub refused, one for those it didn't confirm.
 */
export function missingBlockers(failures: readonly BlockerFailure[], max: number): string[] {
  const sentences: string[] = [];
  const refused = failures.filter((failure) => !failure.unconfirmed);
  const unconfirmed = failures.filter((failure) => failure.unconfirmed);
  if (refused.length > 0) {
    const names = refused.map((failure) => failure.name).join(", ");
    sentences.push(
      `It isn't blocked by ${names}: GitHub refused the link${refused.length > 1 ? "s" : ""}. ${refused[0]!.detail}`,
    );
  }
  if (unconfirmed.length > 0) {
    const names = unconfirmed.map((failure) => failure.name).join(", ");
    sentences.push(
      `It may not be blocked by ${names}: GitHub didn't confirm the link${unconfirmed.length > 1 ? "s" : ""}. ${unconfirmed[0]!.detail}`,
    );
  }
  return sentences.map((sentence) =>
    sentence.length <= max ? sentence : `${sentence.slice(0, max - 3).trimEnd()}...`,
  );
}
