import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGitHubConfig } from "../src/config.ts";
import { syncIssues } from "../src/issues.ts";
import { pluginConnection, stubGitHub, type GraphQLCall } from "./support/github-ajour.ts";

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
}

const urlOf = (issue: FakeIssue) => `https://github.com/${issue.repository ?? "acme/api"}/issues/${issue.number}`;

/** Answers the sync's GraphQL queries from `issues`, as GitHub would. */
function gitHubWith(issues: FakeIssue[]) {
  const byNumber = new Map(issues.map((issue) => [issue.number, issue]));
  const childrenOf = (issue: FakeIssue) => issues.filter((child) => child.parent === issue.number);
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
    body: "",
    labels: { nodes: (issue.labels ?? []).map((name) => ({ name, color: "ededed" })) },
    parent: issue.parent ? related(byNumber.get(issue.parent)!) : null,
    subIssuesSummary: { total: childrenOf(issue).length },
  });
  const search = (found: FakeIssue[]) => ({
    search: { issueCount: found.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: found.map(full) },
  });
  return stubGitHub((call: GraphQLCall) => {
    if (call.query.includes("search(")) {
      const q = String(call.variables.q);
      const open = issues.filter((issue) => (issue.state ?? "OPEN") === "OPEN");
      if (q.includes("assignee:@me")) return search(open.filter((issue) => issue.assignee === "me"));
      if (q.includes("author:@me")) {
        const labels = /label:(\S+)/.exec(q)?.[1]?.split(",").map((name) => JSON.parse(name) as string);
        return search(
          open.filter(
            (issue) => issue.author === "me" && (!labels || issue.labels?.some((label) => labels.includes(label))),
          ),
        );
      }
      throw new Error(`Unexpected search: ${q}`);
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
  }).calls;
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
    ).rejects.toThrow("The spec trees hold more than 2,000 issues");
  });
});
