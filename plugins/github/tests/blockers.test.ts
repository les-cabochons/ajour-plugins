import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGitHubConfig } from "../src/config.ts";
import { createIssue } from "../src/create.ts";
import { writeIssueSettle } from "../src/issues.ts";
import { PartialAnswer, pluginConnection, stubGitHub, type GraphQLCall } from "./support/github-ajour.ts";

const config = buildGitHubConfig(pluginConnection());
const url = (number: number) => `https://github.com/acme/api/issues/${number}`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function issue(number: number) {
  return {
    id: `I_${number}`,
    number,
    url: url(number),
    title: `Issue ${number}`,
    body: "",
    state: "OPEN",
    stateReason: null,
    repository: { nameWithOwner: "acme/api" },
    assignees: { nodes: [] },
    labels: { nodes: [] },
  };
}

/** What each call does, by the field it asks for. */
const what = (call: GraphQLCall) =>
  /addBlockedBy|removeBlockedBy|createIssue|blockedBy\(first|b0: repository/.exec(call.query)?.[0] ?? "read";

/**
 * GitHub with acme/api issues 1 to 9; issue 7 is blocked by issue 3. The
 * dependency mutations answer `link` for the blocker they're given.
 */
function stubDependencies({
  link = (_kind: string, _blocker: string, issueId: string): unknown => ({ issue: { id: issueId } }),
}: { link?: (kind: string, blocker: string, issueId: string) => unknown } = {}) {
  return stubGitHub((call) => {
    const variables = call.variables;
    if (call.query.includes("addBlockedBy") || call.query.includes("removeBlockedBy")) {
      const kind = call.query.includes("addBlockedBy") ? "addBlockedBy" : "removeBlockedBy";
      const answer = link(kind, variables.blockingIssueId as string, variables.issueId as string);
      return answer instanceof Error ? answer : { [kind]: answer };
    }
    if (call.query.includes("updateIssue(")) {
      return { updateIssue: { issue: { ...issue(7), title: variables.title } } };
    }
    if (call.query.includes("closeIssue(")) {
      return { closeIssue: { issue: { ...issue(7), state: "CLOSED", stateReason: "COMPLETED" } } };
    }
    if (call.query.includes("createIssue")) {
      return { createIssue: { issue: { ...issue(12), url: url(12) } } };
    }
    if (call.query.includes("b0: repository")) {
      const data: Record<string, unknown> = {};
      const errors: { type: string; path: string[]; message: string }[] = [];
      for (let index = 0; `k${index}` in variables; index += 1) {
        const number = variables[`k${index}`] as number;
        const known = variables[`o${index}`] === "acme" && variables[`n${index}`] === "api" && number < 10;
        data[`b${index}`] = { issue: known ? { id: `I_${number}` } : null };
        if (!known) errors.push({ type: "NOT_FOUND", path: [`b${index}`, "issue"], message: "Could not resolve." });
      }
      if ("number" in variables) {
        data.own = { issue: { blockedBy: { nodes: variables.number === 7 ? [{ id: "I_3" }] : [] } } };
      }
      return errors.length ? new PartialAnswer(data, errors) : data;
    }
    // The create's own lookups, and the settle's read of the issue.
    return { repository: { id: "R_api", issue: issue(variables.number as number) } };
  });
}

describe("blocker writes on a settle (ajour#1093)", () => {
  it("looks every blocker up with the issue's own links, then links and unlinks only what differs", async () => {
    const { calls } = stubDependencies();

    await expect(
      writeIssueSettle(config, {
        sourceId: url(7),
        addBlockedBy: [url(3), url(4)],
        removeBlockedBy: [url(5)],
      }),
    ).resolves.toMatchObject({ state: "Open" });

    expect(calls.map(what)).toEqual(["read", "b0: repository", "addBlockedBy"]);
    expect(calls[1]!.variables).toEqual({
      o0: "acme",
      n0: "api",
      k0: 3,
      o1: "acme",
      n1: "api",
      k1: 4,
      o2: "acme",
      n2: "api",
      k2: 5,
      owner: "acme",
      name: "api",
      number: 7,
    });
    expect(calls[1]!.query).toContain("blockedBy(first: 100) { nodes { id } }");
    expect(calls[2]!.variables).toEqual({ issueId: "I_7", blockingIssueId: "I_4" });
  });

  it("unlinks a blocker the issue has", async () => {
    const { calls } = stubDependencies();

    await writeIssueSettle(config, { sourceId: url(7), removeBlockedBy: [url(3)] });

    expect(calls.map(what)).toEqual(["read", "b0: repository", "removeBlockedBy"]);
    expect(calls[2]!.query).toContain(
      "removeBlockedBy(input: { issueId: $issueId, blockingIssueId: $blockingIssueId }) { issue { id } }",
    );
    expect(calls[2]!.variables).toEqual({ issueId: "I_7", blockingIssueId: "I_3" });
  });

  it("writes nothing, not the title or the state, when a blocker to link isn't there", async () => {
    const { calls } = stubDependencies();

    await expect(
      writeIssueSettle(config, { sourceId: url(7), title: "New", state: "Closed", addBlockedBy: [url(404)] }),
    ).rejects.toThrow("GitHub could not find issue acme/api#404.");
    expect(calls.filter((call) => call.query.includes("mutation"))).toEqual([]);
  });

  it("refuses a blocker of another GitHub, or one the token can't see, before looking any up", async () => {
    const { calls } = stubDependencies();

    await expect(
      writeIssueSettle(config, { sourceId: url(7), addBlockedBy: ["https://github.acme.com/acme/api/issues/3"] }),
    ).rejects.toThrow("is not an issue of the connection's GitHub instance");
    await expect(
      writeIssueSettle(config, { sourceId: url(7), removeBlockedBy: [`${url(7)}#hidden-blocker-1`] }),
    ).rejects.toThrow("GitHub doesn't show this connection that blocker, so Ajour can't change its link.");
    expect(calls.map(what)).toEqual(["read", "read"]);
  });

  it("fails the settle when GitHub refuses a link, naming it", async () => {
    stubDependencies({ link: () => new Error("Issue dependencies are not enabled.") });

    await expect(writeIssueSettle(config, { sourceId: url(7), addBlockedBy: [url(4)] })).rejects.toThrow(
      /^GitHub refused to change what blocks the issue \(acme\/api#4\): .*Issue dependencies are not enabled\.$/,
    );
  });

  it("writes the title and state before the links, and says they went through when a link fails", async () => {
    const { calls } = stubDependencies({
      link: (_kind, blocker, issueId) =>
        blocker === "I_4" ? new Error("Cannot block an issue more than 50 times.") : { issue: { id: issueId } },
    });

    const settled = writeIssueSettle(config, {
      sourceId: url(7),
      title: "New",
      state: "Closed",
      addBlockedBy: [url(4), url(5)],
    });

    await expect(settled).rejects.toThrow(
      /^GitHub refused to change what blocks the issue \(acme\/api#4\): .*more than 50 times\. The other links went through: the issue is now blocked by acme\/api#5\. The settle's other changes went through; the next sync shows them\.$/,
    );
    expect(calls.map((call) => /updateIssue\(|closeIssue\(|addBlockedBy/.exec(call.query)?.[0]).filter(Boolean)).toEqual([
      "updateIssue(",
      "closeIssue(",
      "addBlockedBy",
      "addBlockedBy",
    ]);
  });

  it("unlinks the old blocker before linking its replacement, so a refused link still frees the slot", async () => {
    const { calls } = stubDependencies({
      link: (kind, _blocker, issueId) =>
        kind === "addBlockedBy" ? new Error("Cannot block an issue more than 50 times.") : { issue: { id: issueId } },
    });

    const error = await writeIssueSettle(config, {
      sourceId: url(7),
      addBlockedBy: [url(4)],
      removeBlockedBy: [url(3)],
    }).catch((caught: Error) => caught);

    expect(calls.map(what).filter((step) => step.endsWith("BlockedBy"))).toEqual(["removeBlockedBy", "addBlockedBy"]);
    expect(String(error)).toMatch(
      /\(acme\/api#4\): .*more than 50 times\. The other links went through: the issue is now no longer blocked by acme\/api#3\.$/,
    );
  });

  it("names the links that went through when only links were written", async () => {
    stubDependencies({
      link: (_kind, blocker, issueId) =>
        blocker === "I_4" ? new Error("Cannot block an issue more than 50 times.") : { issue: { id: issueId } },
    });

    const error = await writeIssueSettle(config, {
      sourceId: url(7),
      addBlockedBy: [url(4), url(5)],
      removeBlockedBy: [url(3)],
    }).catch((caught: Error) => caught);

    expect(String(error)).toMatch(
      /\(acme\/api#4\): .*more than 50 times\. The other links went through: the issue is now blocked by acme\/api#5, and no longer blocked by acme\/api#3\.$/,
    );
    expect(String(error)).not.toContain("other changes");
  });

  it("refuses to link an issue of a repository outside the connection, before looking any up", async () => {
    const scoped = buildGitHubConfig(pluginConnection({ include: "acme/api" }));
    const { calls } = stubDependencies();

    await expect(
      writeIssueSettle(scoped, { sourceId: url(7), addBlockedBy: ["https://github.com/acme/legacy/issues/3"] }),
    ).rejects.toThrow(
      "acme/legacy#3 is outside the repositories this connection syncs, so Ajour can't link it: Ajour wouldn't show it.",
    );
    expect(calls.map(what)).toEqual(["read"]);
  });

  it("still unlinks a blocker of a repository outside the connection", async () => {
    const scoped = buildGitHubConfig(pluginConnection({ include: "acme/api" }));
    const { calls } = stubDependencies();

    await writeIssueSettle(scoped, { sourceId: url(7), removeBlockedBy: ["https://github.com/acme/legacy/issues/3"] });

    expect(calls.map(what)).toEqual(["read", "b0: repository"]);
  });

  it("says a link GitHub didn't confirm may have been made, without blaming the token", async () => {
    stubDependencies({ link: () => ({ issue: null }) });

    const error = await writeIssueSettle(config, { sourceId: url(7), removeBlockedBy: [url(3)] }).catch(
      (caught: Error) => caught,
    );
    expect(String(error)).toMatch(
      /GitHub didn't confirm the change to what blocks the issue \(acme\/api#3\), so it may have made it: .*doesn't name the issue\.$/,
    );
    expect(String(error)).not.toContain("write access");
  });
});

describe("blocker links on a create (ajour#1093)", () => {
  it("looks the blockers up before the create, then links each to the new issue", async () => {
    const { calls } = stubDependencies();

    await expect(
      createIssue(config, { sourceProject: "acme/api", title: "Render", blockedBy: [url(3), url(4)] }),
    ).resolves.toEqual({ sourceId: url(12), externalId: "acme/api#12", url: url(12) });

    expect(calls.map(what)).toEqual(["read", "b0: repository", "createIssue", "addBlockedBy", "addBlockedBy"]);
    // The new issue has no links yet, so its own aren't read.
    expect(calls[1]!.query).not.toContain("own:");
    expect(calls.slice(3).map((call) => call.variables)).toEqual([
      { issueId: "I_12", blockingIssueId: "I_3" },
      { issueId: "I_12", blockingIssueId: "I_4" },
    ]);
  });

  it("creates nothing when a blocker is outside the connection's repositories", async () => {
    const scoped = buildGitHubConfig(pluginConnection({ include: "acme/api" }));
    const { calls } = stubDependencies();

    await expect(
      createIssue(scoped, {
        sourceProject: "acme/api",
        title: "Render",
        blockedBy: ["https://github.com/acme/legacy/issues/3"],
      }),
    ).rejects.toThrow("acme/legacy#3 is outside the repositories this connection syncs");
    expect(calls.filter((call) => call.query.includes("mutation"))).toEqual([]);
  });

  it("creates nothing when a blocker isn't there", async () => {
    const { calls } = stubDependencies();

    await expect(createIssue(config, { sourceProject: "acme/api", title: "Render", blockedBy: [url(404)] })).rejects.toThrow(
      "GitHub could not find issue acme/api#404.",
    );
    expect(calls.filter((call) => call.query.includes("mutation"))).toEqual([]);
  });

  it("keeps the issue and names the links GitHub refused or didn't confirm as missing", async () => {
    stubDependencies({
      link: (_kind, blocker) =>
        blocker === "I_3" ? new Error("Cannot block an issue more than 50 times.") : { issue: null },
    });

    await expect(
      createIssue(config, { sourceProject: "acme/api", title: "Render", blockedBy: [url(3), url(4)] }),
    ).resolves.toEqual({
      sourceId: url(12),
      externalId: "acme/api#12",
      url: url(12),
      missing: [
        expect.stringMatching(
          /^It isn't blocked by acme\/api#3: GitHub refused the link\. .*Cannot block an issue more than 50 times\.$/,
        ),
        "It may not be blocked by acme/api#4: GitHub didn't confirm the link. GitHub's answer doesn't name the issue.",
      ],
    });
  });
});
