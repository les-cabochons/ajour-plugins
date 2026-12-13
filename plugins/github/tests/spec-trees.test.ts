import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGitHubConfig } from "../src/config.ts";
import { syncIssues } from "../src/issues.ts";
import { PartialAnswer, StatusAnswer, pluginConnection, stubGitHub, type GraphQLCall } from "./support/github-ajour.ts";

/*
 * Spec trees (les-cabochons/ajour#1076, Ajour's ADR 0036): with a process
 * profile on, a full sync also returns the whole tree of each spec in scope
 * as candidates, whoever has its items. GitHub's GraphQL API is answered from
 * a small issue graph, the way GitHub would answer each query the sync makes.
 */

const config = buildGitHubConfig(pluginConnection({ exclude: "acme/legacy" }));
const connection = { id: "connection-1", label: "Work", tenantLabel: "Acme" };

interface FakeIssue {
  number: number;
  repository?: string;
  state?: "OPEN" | "CLOSED";
  /** The assignee's login; "me" is the viewer. */
  assignee?: string;
  /** The author's login; "me" is the viewer. */
  author?: string;
  labels?: string[];
  type?: string;
  parent?: number;
  /** The issues that block it, in GitHub's order (les-cabochons/ajour#1080). */
  blockedBy?: number[];
  /** How many of its blockers the token can't see are closed. */
  hiddenClosed?: number;
}

/** GitHub refuses a GraphQL query that could ask for more nodes than this. */
const MAX_NODES = 500_000;

/**
 * The nodes a query could ask for, as GitHub counts them: each connection's
 * `first:` (or a `nodes(ids:)` list's length) times those of the
 * connections around it, added up.
 */
function nodesAskedFor(call: GraphQLCall) {
  let total = 0;
  const factors = [1];
  let pending: number | undefined;
  for (const token of call.query.matchAll(/first:\s*(\d+)|nodes\(ids:\s*\$(\w+)\)|[{}]/g)) {
    if (token[1]) pending = Number(token[1]);
    else if (token[2]) pending = (call.variables[token[2]] as unknown[]).length;
    else if (token[0] === "{") {
      const factor = factors.at(-1)! * (pending ?? 1);
      if (pending !== undefined) total += factor;
      factors.push(factor);
      pending = undefined;
    } else factors.pop();
  }
  return total;
}

const urlOf = (issue: FakeIssue) => `https://github.com/${issue.repository ?? "acme/api"}/issues/${issue.number}`;

/**
 * Answers the sync's GraphQL queries from `issues`, as GitHub would, search
 * qualifiers included. `answer` may answer a query in its place, given
 * GitHub's own answer, to make it fail; `body` is every issue's body.
 */
function gitHubWith(
  issues: FakeIssue[],
  { answer, body = "" }: { answer?: (call: GraphQLCall, answered: () => unknown) => unknown; body?: string } = {},
) {
  const byNumber = new Map(issues.map((issue) => [issue.number, issue]));
  const children = new Map<number, FakeIssue[]>();
  for (const issue of issues) {
    if (issue.parent !== undefined) children.set(issue.parent, [...(children.get(issue.parent) ?? []), issue]);
  }
  const childrenOf = (issue: FakeIssue) => children.get(issue.number) ?? [];
  /** The `blockedBy(first:)` of the query being answered, or undefined when it asks for none. */
  let blockersAsked: number | undefined;
  /** Whether the query being answered asks for `issueDependenciesSummary`. */
  let summaryAsked = false;
  const blockers = (issue: FakeIssue) => {
    // A blocker the fake doesn't hold is one the token can't see: GitHub
    // counts it but leaves it out of the nodes.
    const all = (issue.blockedBy ?? []).map((number) => byNumber.get(number));
    return {
      totalCount: all.length,
      nodes: all.slice(0, blockersAsked).flatMap((blocker) => (blocker ? [blocker] : [])).map((blocker) => ({
        number: blocker.number,
        url: urlOf(blocker),
        title: `Issue ${blocker.number}`,
        state: blocker.state ?? "OPEN",
        stateReason: blocker.state === "CLOSED" ? "COMPLETED" : null,
        repository: { nameWithOwner: blocker.repository ?? "acme/api" },
        issueType: blocker.type ? { name: blocker.type } : null,
      })),
    };
  };
  /** GitHub's count of the open blockers, the ones the token can't see included. */
  const openBlockers = (issue: FakeIssue) => {
    const all = (issue.blockedBy ?? []).map((number) => byNumber.get(number));
    const openSeen = all.filter((blocker) => blocker && (blocker.state ?? "OPEN") === "OPEN").length;
    const hidden = all.filter((blocker) => !blocker).length;
    return openSeen + hidden - (issue.hiddenClosed ?? 0);
  };
  const related = (issue: FakeIssue) => ({
    number: issue.number,
    url: urlOf(issue),
    title: `Issue ${issue.number}`,
    state: issue.state ?? "OPEN",
    stateReason: issue.state === "CLOSED" ? "COMPLETED" : null,
    repository: { nameWithOwner: issue.repository ?? "acme/api" },
    assignees: { nodes: issue.assignee ? [{ login: issue.assignee }] : [] },
    issueType: issue.type ? { name: issue.type } : null,
    parent: issue.parent ? { url: urlOf(byNumber.get(issue.parent)!) } : null,
  });
  const full = (issue: FakeIssue) => ({
    ...related(issue),
    id: `I_${issue.number}`,
    body,
    labels: { nodes: (issue.labels ?? []).map((name) => ({ name, color: "ededed" })) },
    parent: issue.parent ? related(byNumber.get(issue.parent)!) : null,
    subIssuesSummary: { total: childrenOf(issue).length },
    ...(blockersAsked !== undefined ? { blockedBy: blockers(issue) } : {}),
    ...(summaryAsked ? { issueDependenciesSummary: { blockedBy: openBlockers(issue) } } : {}),
  });
  const search = (found: FakeIssue[]) => ({
    search: { issueCount: found.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: found.map(full) },
  });
  const respond = (call: GraphQLCall) => {
    const asked = /blockedBy\(first:\s*(\d+)\)/.exec(call.query)?.[1];
    blockersAsked = asked === undefined ? undefined : Number(asked);
    summaryAsked = call.query.includes("issueDependenciesSummary");
    const nodes = nodesAskedFor(call);
    if (nodes > MAX_NODES) {
      return new PartialAnswer(null, [
        {
          type: "MAX_NODE_LIMIT_EXCEEDED",
          message: `This query requests up to ${nodes.toLocaleString("en-US")} nodes which exceeds the maximum limit of 500,000.`,
        },
      ]);
    }
    if (call.query.includes("search(")) {
      const q = String(call.variables.q);
      const open = issues.filter((issue) => (issue.state ?? "OPEN") === "OPEN");
      if (q.includes("assignee:@me")) return search(open.filter((issue) => issue.assignee === "me"));
      if (q.includes("author:@me")) {
        const labels = /label:(\S+)/.exec(q)?.[1]?.split(",").map((name) => JSON.parse(name) as string);
        const types = [...q.matchAll(/type:("[^"]*")/g)].map((match) => JSON.parse(match[1]!) as string);
        const repos = [...q.matchAll(/repo:(\S+)/g)].map((match) => match[1]!);
        const owners = [...q.matchAll(/user:(\S+)/g)].map((match) => match[1]!);
        const inScope = (repository: string) =>
          (repos.length === 0 && owners.length === 0) ||
          repos.includes(repository) ||
          owners.includes(repository.split("/")[0]!);
        return search(
          open.filter(
            (issue) =>
              issue.author === "me" &&
              inScope(issue.repository ?? "acme/api") &&
              (!labels || issue.labels?.some((label) => labels.includes(label))) &&
              (types.length === 0 || types.includes(issue.type ?? "")),
          ),
        );
      }
      throw new Error(`Unexpected search: ${q}`);
    }
    if (call.query.includes("nodes(ids") && !call.query.includes("subIssues(")) {
      // The rest of the blockers of issues with more than the first page.
      const ids = call.variables.ids as string[];
      return {
        nodes: ids.map((id) => ({ id, blockedBy: blockers(byNumber.get(Number(id.slice(2)))!) })),
      };
    }
    if (call.query.includes("subIssues(")) {
      const ids = call.variables.ids as string[];
      return {
        nodes: ids.map((id) => {
          const issue = byNumber.get(Number(id.slice(2)))!;
          return { id, subIssues: { nodes: childrenOf(issue).map(full) } };
        }),
      };
    }
    // A batched read of issues by repository and number.
    const data: Record<string, unknown> = {};
    for (const key of Object.keys(call.variables).filter((name) => name.startsWith("n"))) {
      const index = key.slice(1);
      const repository = `${String(call.variables[`o${index}`])}/${String(call.variables[`r${index}`])}`;
      const issue = issues.find(
        (entry) => entry.number === call.variables[key] && (entry.repository ?? "acme/api") === repository,
      );
      data[`i${index}`] = { issue: issue ? full(issue) : null };
    }
    return data;
  };
  return stubGitHub((call: GraphQLCall) => answer?.(call, () => respond(call)) ?? respond(call)).calls;
}

const sourceIds = (items: { sourceId: string }[]) => items.map((item) => Number(item.sourceId.split("/").pop()));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("spec trees in a full sync", () => {
  it("brings the tree of a spec assigned to the user, items assigned to others included, at any depth", async () => {
    gitHubWith([
      { number: 1, assignee: "me" },
      { number: 2, assignee: "maya", parent: 1 },
      { number: 3, parent: 1 },
      { number: 4, assignee: "maya", parent: 3 },
    ]);

    const result = await syncIssues(config, connection, [], { specTrees: { rules: [{ treeTop: true }] } });

    expect(sourceIds(result.items)).toEqual([1, 2, 3, 4]);
    expect(result.items.map((item) => [item.externalId, item.parentSourceId, item.assignedTo])).toEqual([
      ["acme/api#1", undefined, "me"],
      ["acme/api#2", "https://github.com/acme/api/issues/1", "maya"],
      ["acme/api#3", "https://github.com/acme/api/issues/1", undefined],
      ["acme/api#4", "https://github.com/acme/api/issues/3", "maya"],
    ]);
    expect(result.contextItems).toEqual([]);
  });

  it("brings the whole tree of the spec an item of the user's sits in, and keeps the spec's own parent a source item", async () => {
    gitHubWith([
      { number: 10, assignee: "maya", type: "Epic" },
      { number: 11, parent: 10, labels: ["wayfinder:map"] },
      { number: 12, parent: 11, assignee: "me" },
      { number: 13, parent: 11, assignee: "agent-bot" },
      { number: 14, parent: 13 },
    ]);

    const result = await syncIssues(config, connection, [], {
      specTrees: { rules: [{ labels: ["wayfinder:map"] }] },
    });

    expect(sourceIds(result.items)).toEqual([12, 11, 13, 14]);
    expect(sourceIds(result.contextItems)).toEqual([10]);
  });

  it("keeps to the user's own items, with their parent as context, when no spec rule matches", async () => {
    gitHubWith([
      { number: 40, parent: 41, assignee: "me" },
      { number: 41, assignee: "maya" },
      { number: 42, parent: 41, assignee: "maya" },
    ]);

    const result = await syncIssues(config, connection, [], {
      specTrees: { rules: [{ labels: ["wayfinder:map"] }] },
    });

    expect(sourceIds(result.items)).toEqual([40]);
    expect(sourceIds(result.contextItems)).toEqual([41]);
  });

  it("finds a tree's top up any number of parents, and reads each issue's sub-issues once", async () => {
    const calls = gitHubWith([
      { number: 20, assignee: "maya" },
      { number: 21, parent: 20, assignee: "maya" },
      { number: 22, parent: 21, assignee: "me" },
      { number: 23, parent: 20 },
    ]);

    const result = await syncIssues(config, connection, [], { specTrees: { rules: [{ treeTop: true }] } });

    expect(sourceIds(result.items)).toEqual([22, 20, 21, 23]);
    expect(result.contextItems).toEqual([]);
    const subIssueReads = calls.filter((call) => call.query.includes("subIssues(")).flatMap((call) => call.variables.ids);
    expect(subIssueReads).toEqual(["I_20", "I_21"]);
  });

  it("brings the tree of a spec the user created, searching only for the specs' labels", async () => {
    const calls = gitHubWith([
      { number: 30, author: "me", labels: ["wayfinder:map"] },
      { number: 31, parent: 30, assignee: "maya" },
      { number: 32, author: "me" },
      { number: 33, parent: 32, assignee: "maya" },
    ]);

    const result = await syncIssues(config, connection, [], {
      specTrees: { rules: [{ labels: ["wayfinder:map"] }] },
    });

    expect(sourceIds(result.items)).toEqual([30, 31]);
    const authored = calls.find((call) => String(call.variables.q).includes("author:@me"));
    expect(authored?.variables.q).toBe(
      'is:issue is:open author:@me archived:false sort:updated-desc label:"wayfinder:map"',
    );
    // The search reads what a spec rule needs; only the specs are read whole.
    expect(authored?.query).not.toContain("body");
  });

  it("keeps the issues Ajour created through its MCP server, with their trees, whatever the rules say (ajour#1091)", async () => {
    const calls = gitHubWith([
      // A spec an agent just created: no sub-issue yet, so no tree top, and nobody has it.
      { number: 90, author: "me", labels: ["ready-for-agent"] },
      // One created earlier, named by its reference, with an item someone else has.
      { number: 91, labels: ["ready-for-agent"] },
      { number: 92, parent: 91, assignee: "maya" },
      // The user's own issue that no rule makes a spec, which Ajour didn't create.
      { number: 93, author: "me" },
      // Created in a repository whose own rules turn spec trees off.
      { number: 94, repository: "acme/web" },
      // Created, then closed, and no longer tracked.
      { number: 95, state: "CLOSED" },
    ]);

    const result = await syncIssues(config, connection, [], {
      specTrees: {
        rules: [{ treeTop: true }],
        projects: { "acme/web": [] },
        created: [
          "https://github.com/acme/api/issues/90",
          "acme/api#91",
          "https://github.com/acme/web/issues/94",
          "https://github.com/acme/api/issues/95",
        ],
      },
    });

    expect(sourceIds(result.items)).toEqual([90, 91, 92]);
    expect(result.items.map((item) => item.assignedTo)).toEqual([undefined, undefined, "maya"]);
    expect(result.contextItems).toEqual([]);
    // The created issues are read by name, in one batch, never searched for.
    const named = calls.filter((call) => Object.keys(call.variables).some((key) => /^n\d+$/.test(key)));
    expect(named.map((call) => Object.keys(call.variables).filter((key) => /^n\d+$/.test(key)).length)).toContain(3);
  });

  it("leaves out a created issue GitHub forbids the token to read, and syncs the rest (ajour#1091)", async () => {
    // An organization turned on SAML or an IP allow list: GitHub forbids that alias alone.
    gitHubWith([{ number: 90, labels: ["ready-for-agent"] }], {
      answer: (call, answered) => {
        if (!Object.values(call.variables).includes("locked")) return undefined;
        const data = answered() as Record<string, unknown>;
        const alias = Object.keys(call.variables).find((key) => call.variables[key] === "locked")!.replace("o", "i");
        return new PartialAnswer({ ...data, [alias]: null }, [
          {
            type: "FORBIDDEN",
            path: [alias],
            message: "Resource protected by organization SAML enforcement.",
          },
        ]);
      },
    });

    const result = await syncIssues(config, connection, [], {
      specTrees: {
        rules: [{ treeTop: true }],
        created: ["https://github.com/acme/api/issues/90", "https://github.com/locked/api/issues/5"],
      },
    });

    expect(sourceIds(result.items)).toEqual([90]);
  });

  it("reads a created issue GitHub forbids only once, though Ajour tracks it and it is an assigned issue's parent (ajour#1091)", async () => {
    // SAML turned on after Ajour imported locked/api#5: every read of it is forbidden.
    const calls = gitHubWith(
      [
        { number: 5, repository: "locked/api" },
        { number: 96, assignee: "me", parent: 5 },
      ],
      {
        answer: (call, answered) => {
          const aliases = Object.keys(call.variables).filter((key) => /^o\d+$/.test(key) && call.variables[key] === "locked");
          if (aliases.length === 0) return undefined;
          const data = answered() as Record<string, unknown>;
          return new PartialAnswer(
            { ...data, ...Object.fromEntries(aliases.map((key) => [key.replace("o", "i"), null])) },
            aliases.map((key) => ({
              type: "FORBIDDEN",
              path: [key.replace("o", "i")],
              message: "Resource protected by organization SAML enforcement.",
            })),
          );
        },
      },
    );
    const tracked = [{ localWorkItemId: "local-5", sourceId: "https://github.com/locked/api/issues/5" }];

    const result = await syncIssues(config, connection, tracked, {
      specTrees: { rules: [{ treeTop: true }], created: ["https://github.com/locked/api/issues/5"] },
    });

    expect(sourceIds(result.items)).toEqual([96]);
    const lockedReads = calls.filter((call) => Object.values(call.variables).includes("locked"));
    expect(lockedReads).toHaveLength(1);
  });

  it("reads each created issue once: an assigned one from the search, a closed tracked one only by name (ajour#1091)", async () => {
    const calls = gitHubWith([
      { number: 90, assignee: "me", labels: ["ready-for-agent"] },
      { number: 95, state: "CLOSED" },
    ]);
    const tracked = [{ localWorkItemId: "local-95", sourceId: "https://github.com/acme/api/issues/95" }];

    const result = await syncIssues(config, connection, tracked, {
      specTrees: {
        rules: [{ treeTop: true }],
        created: ["https://github.com/acme/api/issues/90", "https://github.com/acme/api/issues/95"],
      },
    });

    expect(sourceIds(result.items)).toEqual([90, 95]);
    const numbersRead = calls.flatMap((call) =>
      Object.entries(call.variables).flatMap(([key, value]) => (/^n\d+$/.test(key) ? [value] : [])),
    );
    expect(numbersRead).toEqual([95]);
  });

  it("keeps a long repository's whole name and references, on candidates and context items (ajour#1091)", async () => {
    // GitHub's longest: a 39-character owner and a 100-character name.
    const repository = `${"o".repeat(39)}/${"r".repeat(100)}`;
    gitHubWith([
      { number: 12000, repository },
      { number: 12345, repository, labels: ["ready-for-agent"], parent: 12000 },
      { number: 12346, repository, parent: 12345, assignee: "me" },
    ]);

    const result = await syncIssues(buildGitHubConfig(pluginConnection()), connection, [], {
      specTrees: { rules: [{ labels: ["ready-for-agent"] }], created: [`https://github.com/${repository}/issues/12345`] },
    });

    expect(result.items.map((item) => [item.externalId, item.projectName])).toEqual([
      [`${repository}#12346`, repository],
      [`${repository}#12345`, repository],
    ]);
    expect(result.contextItems?.map((item) => item.externalId)).toEqual([`${repository}#12000`]);
  });

  it("follows a repository's own rules, and leaves out sub-issues of repositories the connection leaves out", async () => {
    gitHubWith([
      { number: 50, assignee: "me", repository: "acme/web" },
      { number: 51, parent: 50, assignee: "maya", repository: "acme/web" },
      { number: 60, assignee: "me" },
      { number: 61, parent: 60, assignee: "maya" },
      { number: 62, parent: 60, assignee: "maya", repository: "acme/legacy" },
    ]);

    const result = await syncIssues(config, connection, [], {
      specTrees: { rules: [{ treeTop: true }], projects: { "acme/web": [] } },
    });

    expect(sourceIds(result.items)).toEqual([50, 60, 61]);
    expect(result.contextItems.map((item) => item.externalId)).toEqual(["acme/web#51", "acme/legacy#62"]);
  });

  it("brings no tree for a closed spec, and a tree's closed issue only when Ajour tracks it", async () => {
    gitHubWith([
      { number: 70, state: "CLOSED", labels: ["wayfinder:map"] },
      { number: 71, parent: 70, assignee: "me" },
      { number: 72, parent: 70, assignee: "maya" },
      { number: 80, assignee: "me", labels: ["wayfinder:map"] },
      { number: 81, parent: 80, state: "CLOSED" },
      { number: 82, parent: 80, state: "CLOSED" },
    ]);

    const result = await syncIssues(
      config,
      connection,
      [{ localWorkItemId: "w81", sourceId: "https://github.com/acme/api/issues/81" }],
      { specTrees: { rules: [{ labels: ["wayfinder:map"] }] } },
    );

    expect(result.items.map((item) => [item.externalId, item.stateDone])).toEqual([
      ["acme/api#71", false],
      ["acme/api#80", false],
      ["acme/api#81", true],
    ]);
  });

  it("reads no tree on a changed-since check, which archives nothing", async () => {
    const calls = gitHubWith([
      { number: 90, assignee: "me" },
      { number: 91, parent: 90, assignee: "maya" },
    ]);

    await syncIssues(config, connection, [], {
      changedSince: "2026-12-12T08:00:00.000Z",
      specTrees: { rules: [{ treeTop: true }] },
    });

    expect(calls.some((call) => String(call.variables.q ?? "").includes("author:@me"))).toBe(false);
    expect(calls.some((call) => call.query.includes("subIssues(") && call.query.includes("body"))).toBe(false);
  });

  it("fails the sync rather than return part of a tree too large to read", async () => {
    const issues: FakeIssue[] = [{ number: 1, assignee: "me" }];
    for (let parent = 2; parent <= 22; parent += 1) {
      issues.push({ number: parent, parent: 1 });
      for (let child = 0; child < 100; child += 1) issues.push({ number: parent * 1000 + child, parent });
    }
    gitHubWith(issues);

    await expect(
      syncIssues(config, connection, [], { specTrees: { rules: [{ treeTop: true }] } }),
    ).rejects.toThrow("The spec trees hold more than 2,000 issues to sync");
  });

  it("counts only the issues it returns against that limit, and reads a level's sub-issues about a hundred at a time", async () => {
    const issues: FakeIssue[] = [{ number: 1, assignee: "me" }];
    for (let parent = 2; parent <= 31; parent += 1) {
      issues.push({ number: parent, parent: 1 });
      for (let child = 0; child < 100; child += 1) {
        issues.push({ number: parent * 1000 + child, parent, state: "CLOSED" });
      }
    }
    const calls = gitHubWith(issues);

    const result = await syncIssues(config, connection, [], { specTrees: { rules: [{ treeTop: true }] } });

    expect(result.items).toHaveLength(31);
    const reads = calls.filter((call) => call.query.includes("subIssues(") && call.query.includes("body"));
    // The spec's 30 sub-issues, then each of them with its hundred closed ones.
    expect(reads.map((call) => (call.variables.ids as string[]).length)).toEqual([1, ...Array(30).fill(1)]);
  });

  it("reads a level of many issues with a sub-issue each in queries GitHub's node limit allows", async () => {
    const issues: FakeIssue[] = [{ number: 1, assignee: "me" }];
    for (let parent = 2; parent <= 61; parent += 1) {
      issues.push({ number: parent, parent: 1 });
      issues.push({ number: parent * 1000, parent });
    }
    const calls = gitHubWith(issues);

    const result = await syncIssues(config, connection, [], { specTrees: { rules: [{ treeTop: true }] } });

    expect(result.items).toHaveLength(121);
    const reads = calls.filter((call) => call.query.includes("subIssues(") && call.query.includes("body"));
    expect(reads.map((call) => (call.variables.ids as string[]).length)).toEqual([1, 40, 20]);
  });

  it("asks for as many sub-issues as a batch's largest parent has, so a tree of small parents costs little of the rate limit", async () => {
    const issues: FakeIssue[] = [{ number: 1, assignee: "me" }];
    for (let parent = 2; parent <= 4; parent += 1) {
      issues.push({ number: parent, parent: 1 });
      issues.push({ number: parent * 1000, parent }, { number: parent * 1000 + 1, parent });
    }
    issues.push({ number: 4002, parent: 4 });
    const calls = gitHubWith(issues);

    const result = await syncIssues(config, connection, [], { specTrees: { rules: [{ treeTop: true }] } });

    expect(result.items).toHaveLength(11);
    const reads = calls.filter((call) => call.query.includes("subIssues(") && call.query.includes("body"));
    expect(reads.map((call) => /subIssues\(first: (\d+)\)/.exec(call.query)?.[1])).toEqual(["3", "3"]);
    expect(reads.map((call) => (call.variables.ids as string[]).length)).toEqual([1, 3]);
    // A spec rule and an item read the same labels whichever read brings the issue.
    for (const read of reads) expect(read.query).toContain("labels(first: 20)");
  });

  it("fails the sync past the issues it reads, closed ones included", async () => {
    const issues: FakeIssue[] = [{ number: 1, assignee: "me" }];
    for (let parent = 2; parent <= 101; parent += 1) {
      issues.push({ number: parent, parent: 1, state: "CLOSED" });
      for (let child = 0; child < 100; child += 1) {
        issues.push({ number: parent * 1000 + child, parent, state: "CLOSED" });
      }
    }
    gitHubWith(issues);

    await expect(
      syncIssues(config, connection, [], { specTrees: { rules: [{ treeTop: true }] } }),
    ).rejects.toThrow("The spec trees hold more than 10,000 issues");
  });

  it("fails the sync rather than return trees too large for Ajour's result", async () => {
    const issues: FakeIssue[] = [{ number: 1, assignee: "me" }];
    for (let parent = 2; parent <= 11; parent += 1) {
      issues.push({ number: parent, parent: 1 });
      for (let child = 0; child < 90; child += 1) issues.push({ number: parent * 1000 + child, parent });
    }
    gitHubWith(issues, { body: "x".repeat(4000) });

    await expect(
      syncIssues(config, connection, [], { specTrees: { rules: [{ treeTop: true }] } }),
    ).rejects.toThrow("The spec trees hold more than Ajour can take in one sync");
  });
});

describe("reads of spec trees that fail", () => {
  const unavailable = () => new StatusAnswer(502);
  const rateLimited = () => new Error("You have exceeded a secondary rate limit.");
  /** The alias of issue `number` in a batched read, if the call is one that reads it. */
  const aliasOf = (call: GraphQLCall, number: number) => {
    const key = Object.keys(call.variables).find((name) => /^n\d+$/.test(name) && call.variables[name] === number);
    return key ? `i${key.slice(1)}` : undefined;
  };
  const isRead = (call: GraphQLCall, number: number) => aliasOf(call, number) !== undefined;

  it.each([
    ["GitHub is unavailable", unavailable],
    ["GitHub limits the rate", rateLimited],
  ])("fails the sync when a parent can't be read because %s, rather than leave its tree out", async (_, failure) => {
    gitHubWith(
      [
        { number: 11, labels: ["wayfinder:map"] },
        { number: 12, parent: 11, assignee: "me" },
        { number: 13, parent: 11 },
      ],
      { answer: (call) => (isRead(call, 11) ? failure() : undefined) },
    );

    await expect(
      syncIssues(config, connection, [], { specTrees: { rules: [{ labels: ["wayfinder:map"] }] } }),
    ).rejects.toThrow(/status 502|secondary rate limit/);
  });

  it.each([
    ["GitHub is unavailable", unavailable],
    ["GitHub limits the rate", rateLimited],
  ])("fails the sync when a spec the user created can't be read because %s", async (_, failure) => {
    gitHubWith(
      [
        { number: 30, author: "me" },
        { number: 31, parent: 30 },
      ],
      { answer: (call) => (isRead(call, 30) ? failure() : undefined) },
    );

    await expect(
      syncIssues(config, connection, [], { specTrees: { rules: [{ treeTop: true }] } }),
    ).rejects.toThrow(/status 502|secondary rate limit/);
  });

  it("skips a parent in a repository the token can't see, and a spec of the user's that is gone", async () => {
    gitHubWith(
      [
        { number: 40, parent: 41, assignee: "me" },
        { number: 41, repository: "secret/vault" },
        { number: 30, author: "me" },
        { number: 31, parent: 30 },
        { number: 32, author: "me" },
        { number: 33, parent: 32 },
      ],
      {
        answer: (call, answered) => {
          const hidden = aliasOf(call, 41);
          const gone = aliasOf(call, 32);
          if (!hidden && !gone) return undefined;
          const data = answered() as Record<string, unknown>;
          if (hidden) data[hidden] = null;
          if (gone) data[gone] = { issue: null };
          return new PartialAnswer(data, [
            ...(hidden ? [{ type: "NOT_FOUND", path: [hidden], message: "Could not resolve to a Repository." }] : []),
            ...(gone ? [{ type: "NOT_FOUND", path: [gone, "issue"], message: "Could not resolve to an Issue." }] : []),
          ]);
        },
      },
    );

    const result = await syncIssues(config, connection, [], { specTrees: { rules: [{ treeTop: true }] } });

    expect(sourceIds(result.items)).toEqual([40, 30, 31]);
  });
});

describe("the search for the user's own specs", () => {
  const authoredQueries = (calls: GraphQLCall[]) =>
    calls.flatMap((call) => {
      const q = String(call.variables.q ?? "");
      return q.includes("author:@me") ? [q] : [];
    });

  it("reads every issue the user created when a rule needs the tree's shape, and finds trees by it", async () => {
    const calls = gitHubWith([
      { number: 30, author: "me" },
      { number: 31, parent: 30, assignee: "maya" },
      { number: 32, author: "me" },
    ]);

    const result = await syncIssues(config, connection, [], { specTrees: { rules: [{ treeTop: true }] } });

    expect(sourceIds(result.items)).toEqual([30, 31]);
    expect(authoredQueries(calls)).toEqual(["is:issue is:open author:@me archived:false sort:updated-desc"]);
  });

  it("keeps to the connection's repositories and owners, and to the specs' types", async () => {
    const scoped = buildGitHubConfig(pluginConnection({ include: "acme/api, globex" }));
    const calls = gitHubWith([
      { number: 30, author: "me", type: "Epic" },
      { number: 31, parent: 30 },
      { number: 32, author: "me", type: "Epic", repository: "globex/site" },
      { number: 33, author: "me", type: "Epic", repository: "initech/tps" },
      { number: 34, parent: 33 },
      { number: 35, author: "me", type: "Bug" },
      { number: 36, parent: 35 },
    ]);

    const result = await syncIssues(scoped, connection, [], {
      specTrees: { rules: [{ itemTypes: ["Epic", "User Story"] }] },
    });

    expect(sourceIds(result.items)).toEqual([30, 32, 31]);
    expect(authoredQueries(calls)).toEqual([
      'is:issue is:open author:@me archived:false sort:updated-desc type:"Epic" type:"User Story" repo:acme/api user:globex',
    ]);
  });

  it("splits a long list of repositories over several searches", async () => {
    const include = Array.from({ length: 25 }, (_, index) => `acme/repo-${index}`).join(",");
    const calls = gitHubWith([]);

    await syncIssues(buildGitHubConfig(pluginConnection({ include })), connection, [], {
      specTrees: { rules: [{ treeTop: true }] },
    });

    const queries = authoredQueries(calls);
    expect(queries).toHaveLength(2);
    expect(queries.map((q) => q.match(/repo:/g)?.length)).toEqual([20, 5]);
  });

  it("reads a spec that two of the searches find only once", async () => {
    const include = ["acme", ...Array.from({ length: 19 }, (_, index) => `globex/repo-${index}`), "acme/api"].join(",");
    const calls = gitHubWith([
      { number: 30, author: "me" },
      { number: 31, parent: 30 },
    ]);

    const result = await syncIssues(buildGitHubConfig(pluginConnection({ include })), connection, [], {
      specTrees: { rules: [{ treeTop: true }] },
    });

    expect(sourceIds(result.items)).toEqual([30, 31]);
    expect(authoredQueries(calls)).toHaveLength(2);
    const reads = calls.flatMap((call) =>
      Object.keys(call.variables).filter((name) => /^n\d+$/.test(name) && call.variables[name] === 30),
    );
    expect(reads).toHaveLength(1);
  });

  it("fails the sync past GitHub search's 1,000 results, as the search for assigned issues does", async () => {
    gitHubWith([], {
      answer: (call) =>
        String(call.variables.q ?? "").includes("author:@me")
          ? { search: { issueCount: 1001, pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [] } }
          : undefined,
    });

    await expect(
      syncIssues(config, connection, [], { specTrees: { rules: [{ treeTop: true }] } }),
    ).rejects.toThrow("More than 1,000 open issues you created");
  });
});

describe("a sync of named issues, as a refresh or an upload of one item asks", () => {
  const named = (calls: GraphQLCall[]) => ({
    searches: calls.filter((call) => call.query.includes("search(")).length,
    treeReads: calls.filter((call) => call.query.includes("subIssues(") && call.query.includes("body")).length,
  });

  it("reads only the named issue, someone else's tree item, with its parent and sub-issues as context, and walks no tree", async () => {
    const calls = gitHubWith([
      { number: 1, assignee: "me" },
      { number: 2, parent: 1, assignee: "maya" },
      { number: 3, parent: 2 },
      { number: 4, parent: 1 },
    ]);

    const result = await syncIssues(
      config,
      connection,
      [{ localWorkItemId: "w2", sourceId: "https://github.com/acme/api/issues/2" }],
      { sourceIds: ["https://github.com/acme/api/issues/2"], specTrees: { rules: [{ treeTop: true }] } },
    );

    expect(sourceIds(result.items)).toEqual([2]);
    expect(result.items[0]).toMatchObject({ assignedTo: "maya", parentSourceId: "https://github.com/acme/api/issues/1" });
    expect(sourceIds(result.contextItems)).toEqual([1, 3]);
    expect(named(calls)).toEqual({ searches: 0, treeReads: 0 });
    // One read of the issue, and one of its sub-issues for context.
    expect(calls).toHaveLength(2);
  });

  it("takes an issue's external id in its source id's place, as an agent's reference may give it", async () => {
    gitHubWith([{ number: 7, assignee: "maya", state: "CLOSED" }]);

    const result = await syncIssues(config, connection, [], { sourceIds: ["acme/api#7"] });

    expect(result.items.map((item) => [item.sourceId, item.externalId, item.stateDone])).toEqual([
      ["https://github.com/acme/api/issues/7", "acme/api#7", true],
    ]);
  });

  it("returns nothing for an issue that is gone, so Ajour says the source didn't return it", async () => {
    gitHubWith([], {
      answer: (call, answered) => {
        const data = answered() as Record<string, unknown>;
        return new PartialAnswer(data, [{ type: "NOT_FOUND", path: ["i0", "issue"], message: "Could not resolve to an Issue." }]);
      },
    });

    const result = await syncIssues(config, connection, [], { sourceIds: ["https://github.com/acme/api/issues/9"] });

    expect(result.items).toEqual([]);
  });

  it("keeps to Only these and Never these, as a full sync does, and reads nothing for an issue they leave out", async () => {
    const calls = gitHubWith([
      { number: 4, repository: "acme/legacy", assignee: "maya" },
      { number: 5, repository: "acme/legacy" },
      { number: 7, assignee: "maya" },
    ]);

    const result = await syncIssues(config, connection, [], {
      sourceIds: ["acme/legacy#4", "https://github.com/acme/legacy/issues/5", "acme/api#7"],
    });

    expect(result.items.map((item) => item.externalId)).toEqual(["acme/api#7"]);
    expect(calls.flatMap((call) => Object.values(call.variables))).not.toContain("legacy");
  });

  it("reads nothing when every named issue is out of the connection's reach", async () => {
    const calls = gitHubWith([{ number: 4, repository: "acme/legacy" }]);

    const result = await syncIssues(config, connection, [], { sourceIds: ["acme/legacy#4"] });

    expect(result).toMatchObject({ items: [], contextItems: [] });
    expect(calls).toHaveLength(0);
  });

  it("fails rather than answer without the issue when GitHub fails to answer", async () => {
    gitHubWith([{ number: 9 }], { answer: () => new StatusAnswer(502) });

    await expect(
      syncIssues(config, connection, [], { sourceIds: ["https://github.com/acme/api/issues/9"] }),
    ).rejects.toThrow(/status 502/);
  });
});

describe("blocking links in a full sync (les-cabochons/ajour#1080)", () => {
  const specTrees = { rules: [{ treeTop: true as const }] };

  it("sends each issue's blockers by URL, [] for none, with the blockers outside the sync as context", async () => {
    gitHubWith([
      { number: 1, assignee: "me" },
      { number: 2, parent: 1, blockedBy: [3, 50] },
      { number: 3, parent: 1 },
      { number: 4, parent: 1, blockedBy: [51] },
      { number: 50, assignee: "maya" },
      { number: 51, state: "CLOSED" },
    ]);

    const result = await syncIssues(config, connection, [], { specTrees });

    expect(result.items.map((item) => [Number(item.externalId.split("#")[1]), item.blockedBy])).toEqual([
      [1, []],
      [2, ["https://github.com/acme/api/issues/3", "https://github.com/acme/api/issues/50"]],
      [3, []],
      [4, ["https://github.com/acme/api/issues/51"]],
    ]);
    expect(result.contextItems.map((item) => [Number(item.externalId.split("#")[1]), item.stateDone])).toEqual([
      [50, false],
      [51, true],
    ]);
  });

  it("reads the rest of an issue's blockers past the first page, in one batch", async () => {
    const many = Array.from({ length: 25 }, (_, index) => 100 + index);
    const calls = gitHubWith([
      { number: 1, assignee: "me" },
      { number: 2, parent: 1, blockedBy: many },
      ...many.map((number) => ({ number, state: "CLOSED" as const })),
    ]);

    const result = await syncIssues(config, connection, [], { specTrees });

    const blocked = result.items.find((item) => item.externalId === "acme/api#2");
    expect(blocked?.blockedBy).toEqual(many.map((number) => `https://github.com/acme/api/issues/${number}`));
    const restReads = calls.filter((call) => call.query.includes("nodes(ids") && !call.query.includes("subIssues("));
    expect(restReads.map((call) => call.variables.ids)).toEqual([["I_2"]]);
  });

  it("names each blocker the token can't see, so Ajour counts it as open", async () => {
    gitHubWith([
      { number: 1, assignee: "me" },
      // 900 and 901 sit in a repository the token can't read.
      { number: 2, parent: 1, blockedBy: [900, 3, 901] },
      { number: 3, parent: 1, state: "CLOSED" },
    ]);

    const result = await syncIssues(config, connection, [], { specTrees });

    const blocked = result.items.find((item) => item.externalId === "acme/api#2");
    expect(blocked?.blockedBy).toEqual([
      "https://github.com/acme/api/issues/3",
      "https://github.com/acme/api/issues/2#hidden-blocker-1",
      "https://github.com/acme/api/issues/2#hidden-blocker-2",
    ]);
  });

  it("names only as many blockers the token can't see as GitHub counts open", async () => {
    gitHubWith([
      { number: 1, assignee: "me" },
      // Of 900, 901 and 902, which the token can't read, one is closed.
      { number: 2, parent: 1, blockedBy: [900, 3, 901, 902], hiddenClosed: 1 },
      { number: 3, parent: 1 },
      // All of this one's hidden blockers are closed: it waits on nothing hidden.
      { number: 4, parent: 1, blockedBy: [903], hiddenClosed: 1 },
    ]);

    const result = await syncIssues(config, connection, [], { specTrees });

    const blockedBy = Object.fromEntries(result.items.map((item) => [item.externalId, item.blockedBy]));
    expect(blockedBy["acme/api#2"]).toEqual([
      "https://github.com/acme/api/issues/3",
      "https://github.com/acme/api/issues/2#hidden-blocker-1",
      "https://github.com/acme/api/issues/2#hidden-blocker-2",
    ]);
    expect(blockedBy["acme/api#4"]).toEqual([]);
  });

  it("names every hidden blocker on a server whose issues have no dependency counts", async () => {
    const server = buildGitHubConfig(pluginConnection({}, { id: "connection-ghes-1080-summary" }));
    gitHubWith(
      [
        { number: 1, assignee: "me" },
        { number: 2, parent: 1, blockedBy: [900], hiddenClosed: 1 },
      ],
      {
        answer: (call, answered) =>
          call.query.includes("issueDependenciesSummary")
            ? new PartialAnswer(null, [{ message: "Field 'issueDependenciesSummary' doesn't exist on type 'Issue'" }])
            : answered(),
      },
    );

    const result = await syncIssues(server, connection, [], { specTrees });

    const blocked = result.items.find((item) => item.externalId === "acme/api#2");
    expect(blocked?.blockedBy).toEqual(["https://github.com/acme/api/issues/2#hidden-blocker-1"]);
  });

  it("reads no blocking links while no profile is on, and leaves them out", async () => {
    const calls = gitHubWith([
      { number: 1, assignee: "me", blockedBy: [2] },
      { number: 2 },
    ]);

    const result = await syncIssues(config, connection, []);

    expect(result.items.map((item) => item.blockedBy)).toEqual([undefined]);
    expect(calls.some((call) => call.query.includes("blockedBy"))).toBe(false);
  });

  it("syncs without blocking links on a GitHub Enterprise Server that has no issue dependencies", async () => {
    const server = buildGitHubConfig(pluginConnection({}, { id: "connection-ghes-1080" }));
    gitHubWith([{ number: 1, assignee: "me", blockedBy: [2] }, { number: 2 }], {
      answer: (call, answered) =>
        call.query.includes("blockedBy")
          ? new PartialAnswer(null, [{ message: "Field 'blockedBy' doesn't exist on type 'Issue'" }])
          : answered(),
    });

    const result = await syncIssues(server, connection, [], { specTrees });

    expect(result.items.map((item) => [item.externalId, item.blockedBy])).toEqual([["acme/api#1", undefined]]);
  });
});
