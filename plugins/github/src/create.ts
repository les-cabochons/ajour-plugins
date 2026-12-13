import { repositoryInScope, type GitHubConfig } from "./config.ts";
import type { BacklogCreateItemRequest, BacklogCreateItemResult } from "./contract.ts";
import { GitHubClient, splitRepository, UnconfirmedWriteError } from "./github.ts";
import { missingBlockers, planBlockers, writeBlockers, type BlockerPlan } from "./blockers.ts";
import { parseIssueUrl, requireIssueRef } from "./issues.ts";

/*
 * Creates an issue for an agent (ajour#1091). Every lookup comes first, in
 * one query: the repository, its labels by name, its issue type, the
 * assignee and the parent issue. Anything GitHub doesn't have refuses the
 * create with nothing created. `createIssue` then sets the title, body,
 * labels, assignee and type at once. Linking the parent is a second
 * mutation: when it fails, the issue stays, and the result names the link
 * as missing, so the agent doesn't create the issue again. Its blockers
 * (ajour#1093) are looked up before the create and linked after it the
 * same way, as a settle links them. Every call is a
 * GraphQL mutation or query, on the endpoint the plugin already uses.
 *
 * A failed create says whether GitHub may have made the issue, by the rule
 * `GitHubClient.mutation` writes down, as Azure DevOps' create has it
 * (ajour#1092). A plain error means it surely didn't: a refusal before the
 * broker is called, a lookup that failed before the create was sent, or
 * GitHub refusing the create itself, with a 4xx other than 408 and its own
 * JSON error, or GraphQL errors and no data. Anything else has
 * `mayHaveStarted`, since no answer confirmed it either way, so Ajour has
 * the agent look before creating again.
 */

const OPEN = "Open";
/** "Issue" stands for an issue with no type, as the sync reads one. */
const NO_TYPE = "Issue";
const ISSUE_TYPES = 50;
const MISSING_MAX = 500;
const REPOSITORY = /^[^/\s]+\/[^/\s]+$/;

const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

const errorText = (error: unknown) => (error instanceof Error && error.message ? error.message : "Unknown error");

/** What the create needs from GitHub, by the lookups it asks for. */
interface Lookups {
  repository: ({ id: string; issueTypes?: { nodes: { id: string; name: string }[] } | null } & Record<
    string,
    unknown
  >) | null;
  assignee?: { id: string } | null;
  parent?: { issue: { id: string } | null } | null;
}

function lookupQuery({ labels, types, assignee, parent }: { labels: number; types: boolean; assignee: boolean; parent: boolean }) {
  const declared = [
    "$owner: String!",
    "$name: String!",
    ...Array.from({ length: labels }, (_, index) => `$l${index}: String!`),
    ...(assignee ? ["$login: String!"] : []),
    ...(parent ? ["$parentOwner: String!", "$parentName: String!", "$parentNumber: Int!"] : []),
  ].join(", ");
  const repositoryFields = [
    "id",
    ...Array.from({ length: labels }, (_, index) => `l${index}: label(name: $l${index}) { id name }`),
    ...(types ? [`issueTypes(first: ${ISSUE_TYPES}) { nodes { id name } }`] : []),
  ].join(" ");
  return `query(${declared}) {
  repository(owner: $owner, name: $name) { ${repositoryFields} }${assignee ? "\n  assignee: user(login: $login) { id }" : ""}${
    parent ? "\n  parent: repository(owner: $parentOwner, name: $parentName) { issue(number: $parentNumber) { id } }" : ""
  }
}`;
}

const CREATE_MUTATION = `mutation($input: CreateIssueInput!) {
  createIssue(input: $input) { issue { id number url repository { nameWithOwner } } }
}`;

const ADD_SUB_ISSUE_MUTATION = `mutation($issueId: ID!, $subIssueId: ID!) {
  addSubIssue(input: { issueId: $issueId, subIssueId: $subIssueId }) { subIssue { id } }
}`;

interface CreatedIssue {
  id: string;
  number: number;
  url: string;
  repository: { nameWithOwner: string };
}

/**
 * The issue a create's answer names. An answer without errors that doesn't
 * name it whole confirms nothing: GitHub may have created the issue.
 */
function confirmedIssue(answer: { createIssue?: { issue?: Partial<CreatedIssue> | null } | null }): CreatedIssue {
  const issue = answer.createIssue?.issue;
  if (
    !issue ||
    typeof issue.id !== "string" ||
    typeof issue.number !== "number" ||
    typeof issue.url !== "string" ||
    typeof issue.repository?.nameWithOwner !== "string"
  ) {
    throw new UnconfirmedWriteError("GitHub's answer doesn't name the issue.");
  }
  return issue as CreatedIssue;
}

/** Refuses what GitHub can't take before anything is asked of it. */
function requireCreatable(config: GitHubConfig, request: BacklogCreateItemRequest) {
  const repository = request.sourceProject.trim();
  if (!REPOSITORY.test(repository)) {
    throw new Error(`"${repository}" is not a GitHub repository: name it as owner/repo.`);
  }
  if (!repositoryInScope(config, repository)) {
    throw new Error(
      `${repository} is outside the repositories this connection syncs, so Ajour wouldn't show the issue. Create it in one the connection covers, or change the connection's repositories in Ajour's Settings.`,
    );
  }
  if (request.state !== undefined && request.state !== OPEN) {
    throw new Error(`GitHub creates issues open, so it can't create one as "${request.state}".`);
  }
  return repository;
}

export async function createIssue(
  config: GitHubConfig,
  request: BacklogCreateItemRequest,
): Promise<BacklogCreateItemResult> {
  const repository = requireCreatable(config, request);
  const parentRef = request.parentSourceId ? requireIssueRef(config, request.parentSourceId) : undefined;
  // Label names compare without case: the first spelling of each is looked up.
  const labels = (request.labels ?? []).filter(
    (label, index, all) => all.findIndex((other) => sameName(other, label)) === index,
  );
  const type = request.itemType && !sameName(request.itemType, NO_TYPE) ? request.itemType : undefined;
  const client = new GitHubClient(config.connectionId);

  const [owner, name] = splitRepository(repository);
  const variables: Record<string, unknown> = { owner, name };
  labels.forEach((label, index) => (variables[`l${index}`] = label));
  if (request.assignee) variables.login = request.assignee;
  if (parentRef) {
    const [parentOwner, parentName] = splitRepository(parentRef.repository);
    Object.assign(variables, { parentOwner, parentName, parentNumber: parentRef.number });
  }
  let found: Lookups;
  try {
    found = await client.queryAllowingMissing<Lookups>(
      lookupQuery({ labels: labels.length, types: Boolean(type), assignee: Boolean(request.assignee), parent: Boolean(parentRef) }),
      variables,
    );
  } catch (error) {
    throw new Error(`GitHub couldn't look up what the issue needs, so it created nothing. ${errorText(error)}`);
  }
  const repo = found.repository;
  if (!repo) throw new Error(`GitHub has no repository ${repository}, or the token can't see it.`);
  const labelIds = labels.map((label, index) => {
    const id = (repo[`l${index}`] as { id: string } | null | undefined)?.id;
    if (!id) throw new Error(`${repository} has no label "${label}". Create it in GitHub, then try again.`);
    return id;
  });
  let issueTypeId: string | undefined;
  if (type) {
    const types = repo.issueTypes?.nodes ?? [];
    issueTypeId = types.find((candidate) => sameName(candidate.name, type))?.id;
    if (!issueTypeId) {
      throw new Error(
        types.length > 0
          ? `${repository} has no issue type "${type}". Name one of: ${types.map((candidate) => candidate.name).join(", ")}.`
          : `${repository} has no issue types, so GitHub can't create a ${type}. Leave out the type.`,
      );
    }
  }
  if (request.assignee && !found.assignee) throw new Error(`GitHub has no user "${request.assignee}".`);
  const parentId = found.parent?.issue?.id;
  if (parentRef && !parentId) {
    throw new Error(`GitHub could not find issue ${parentRef.repository}#${parentRef.number}.`);
  }
  const blockers: BlockerPlan | undefined = request.blockedBy?.length
    ? await planBlockers(
        client,
        (id) => parseIssueUrl(config, id),
        (repository) => repositoryInScope(config, repository),
        { add: request.blockedBy, remove: [] },
      )
    : undefined;

  let issue: CreatedIssue;
  try {
    issue = confirmedIssue(
      await client.mutation<{ createIssue?: { issue?: Partial<CreatedIssue> | null } | null }>(CREATE_MUTATION, {
        input: {
          repositoryId: repo.id,
          title: request.title,
          ...(request.description ? { body: request.description } : {}),
          ...(labelIds.length ? { labelIds } : {}),
          ...(found.assignee ? { assigneeIds: [found.assignee.id] } : {}),
          ...(issueTypeId ? { issueTypeId } : {}),
        },
      }),
    );
  } catch (error) {
    if (error instanceof UnconfirmedWriteError) {
      throw new UnconfirmedWriteError(
        `GitHub didn't confirm the create, so it may have created the issue. ${errorText(error)}`,
      );
    }
    throw new Error(`GitHub could not create the issue. The token needs write access to issues. ${errorText(error)}`);
  }

  const missing: string[] = [];
  let parentLinked: boolean | undefined;
  if (parentRef && parentId) {
    parentLinked = false;
    try {
      const linked = await client.mutation<{ addSubIssue?: { subIssue?: { id?: unknown } | null } | null }>(
        ADD_SUB_ISSUE_MUTATION,
        { issueId: parentId, subIssueId: issue.id },
      );
      // An answer without errors that doesn't name the issue just created as
      // the sub-issue confirms nothing.
      if (linked.addSubIssue?.subIssue?.id !== issue.id) {
        throw new UnconfirmedWriteError("GitHub's answer doesn't name the new issue as the sub-issue.");
      }
      parentLinked = true;
    } catch (error) {
      const parent = `${parentRef.repository}#${parentRef.number}`;
      const reason =
        error instanceof UnconfirmedWriteError
          ? `It may not be a sub-issue of ${parent}: GitHub didn't confirm the link. ${errorText(error)}`
          : `It isn't a sub-issue of ${parent}: GitHub refused the link. ${errorText(error)}`;
      missing.push(reason.length <= MISSING_MAX ? reason : `${reason.slice(0, MISSING_MAX - 3).trimEnd()}...`);
    }
  }
  if (blockers) missing.push(...missingBlockers(await writeBlockers(client, issue.id, blockers), MISSING_MAX));
  return {
    sourceId: issue.url,
    externalId: `${issue.repository.nameWithOwner}#${issue.number}`,
    url: issue.url,
    ...(missing.length ? { missing } : {}),
    // Apart from the blocking links' steps in `missing`, so Ajour keeps the
    // issue as a tree top only when the sub-issue link is what failed.
    ...(parentLinked !== undefined ? { parentLinked } : {}),
  };
}
