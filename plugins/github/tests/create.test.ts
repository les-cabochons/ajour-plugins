import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGitHubConfig } from "../src/config.ts";
import { createIssue } from "../src/create.ts";
import { createItem } from "../src/plugin.ts";
import { pluginConnection, stubGitHub, type GraphQLCall } from "./support/github-ajour.ts";

const config = buildGitHubConfig(pluginConnection({ exclude: "acme/legacy" }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const created = (number: number) => ({
  createIssue: {
    issue: {
      id: `I_${number}`,
      number,
      url: `https://github.com/acme/api/issues/${number}`,
      repository: { nameWithOwner: "acme/api" },
    },
  },
});

/**
 * GitHub with the repository acme/api, its labels ready-for-agent and
 * bug, its issue types Feature and Bug, the user octocat and the issue
 * acme/api#1. `addSubIssue` answers `link`.
 */
function stubRepository({ link = () => ({ addSubIssue: { clientMutationId: null } }) }: { link?: () => unknown } = {}) {
  const labels: Record<string, string> = { "ready-for-agent": "LA_ready", bug: "LA_bug" };
  return stubGitHub((call: GraphQLCall) => {
    if (call.query.includes("createIssue")) return created(12);
    if (call.query.includes("addSubIssue")) return link();
    const repository: Record<string, unknown> = { id: "R_api" };
    for (const [key, value] of Object.entries(call.variables)) {
      if (!/^l\d+$/.test(key)) continue;
      const id = labels[(value as string).toLowerCase()];
      repository[key] = id ? { id, name: value } : null;
    }
    if (call.query.includes("issueTypes")) {
      repository.issueTypes = {
        nodes: [
          { id: "IT_feature", name: "Feature" },
          { id: "IT_bug", name: "Bug" },
        ],
      };
    }
    return {
      repository: call.variables.owner === "acme" && call.variables.name === "api" ? repository : null,
      ...(call.query.includes("assignee:")
        ? { assignee: call.variables.login === "octocat" ? { id: "U_octocat" } : null }
        : {}),
      ...(call.query.includes("parent:")
        ? { parent: { issue: call.variables.parentNumber === 1 ? { id: "I_1" } : null } }
        : {}),
    };
  });
}

describe("createIssue (ajour#1091)", () => {
  it("looks everything up in one query, then creates the issue with its labels, type and assignee at once", async () => {
    const { calls } = stubRepository();

    await expect(
      createIssue(config, {
        sourceProject: "acme/api",
        itemType: "Feature",
        title: "PDF export",
        description: "## Why\n\nClients print invoices.",
        labels: ["ready-for-agent", "Ready-For-Agent"],
        assignee: "octocat",
        state: "Open",
      }),
    ).resolves.toEqual({
      sourceId: "https://github.com/acme/api/issues/12",
      externalId: "acme/api#12",
      url: "https://github.com/acme/api/issues/12",
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.query).toContain("l0: label(name: $l0) { id name }");
    expect(calls[0]!.query).toContain("issueTypes(first: 50) { nodes { id name } }");
    expect(calls[0]!.query).toContain("assignee: user(login: $login) { id }");
    expect(calls[0]!.query).not.toContain("parent:");
    expect(calls[0]!.variables).toEqual({ owner: "acme", name: "api", l0: "ready-for-agent", login: "octocat" });
    expect(calls[1]!.query).toContain("createIssue(input: $input)");
    expect(calls[1]!.variables).toEqual({
      input: {
        repositoryId: "R_api",
        title: "PDF export",
        body: "## Why\n\nClients print invoices.",
        labelIds: ["LA_ready"],
        assigneeIds: ["U_octocat"],
        issueTypeId: "IT_feature",
      },
    });
  });

  it("creates a plain issue with no type, labels or assignee, and links it under its parent", async () => {
    const { calls } = stubRepository();

    await expect(
      createIssue(config, {
        sourceProject: "acme/api",
        itemType: "Issue",
        title: "Render the PDF",
        parentSourceId: "https://github.com/acme/api/issues/1",
      }),
    ).resolves.toEqual({
      sourceId: "https://github.com/acme/api/issues/12",
      externalId: "acme/api#12",
      url: "https://github.com/acme/api/issues/12",
    });

    expect(calls.map((call) => /createIssue|addSubIssue/.exec(call.query)?.[0] ?? "lookup")).toEqual([
      "lookup",
      "createIssue",
      "addSubIssue",
    ]);
    expect(calls[0]!.query).not.toContain("issueTypes");
    expect(calls[0]!.query).toContain(
      "parent: repository(owner: $parentOwner, name: $parentName) { issue(number: $parentNumber) { id } }",
    );
    expect(calls[0]!.variables).toEqual({
      owner: "acme",
      name: "api",
      parentOwner: "acme",
      parentName: "api",
      parentNumber: 1,
    });
    expect(calls[1]!.variables).toEqual({ input: { repositoryId: "R_api", title: "Render the PDF" } });
    expect(calls[2]!.variables).toEqual({ issueId: "I_1", subIssueId: "I_12" });
  });

  it("keeps the issue and names the link as missing when GitHub refuses the sub-issue", async () => {
    const { calls } = stubRepository({ link: () => new Error("Parent cannot have more than 100 sub-issues") });

    await expect(
      createIssue(config, {
        sourceProject: "acme/api",
        title: "Render the PDF",
        parentSourceId: "https://github.com/acme/api/issues/1",
      }),
    ).resolves.toEqual({
      sourceId: "https://github.com/acme/api/issues/12",
      externalId: "acme/api#12",
      url: "https://github.com/acme/api/issues/12",
      missing: [
        expect.stringMatching(
          /^It isn't a sub-issue of acme\/api#1: GitHub refused the link\. .*more than 100 sub-issues/,
        ),
      ],
    });
    expect(calls).toHaveLength(3);
  });

  it.each([
    [{ labels: ["needs-design"] }, 'acme/api has no label "needs-design". Create it in GitHub, then try again.'],
    [{ itemType: "Epic" }, 'acme/api has no issue type "Epic". Name one of: Feature, Bug.'],
    [{ assignee: "ghost" }, 'GitHub has no user "ghost".'],
    [{ parentSourceId: "https://github.com/acme/api/issues/404" }, "GitHub could not find issue acme/api#404."],
    [{ sourceProject: "acme/gone" }, "GitHub has no repository acme/gone, or the token can't see it."],
  ])("refuses what GitHub doesn't have, with nothing created: %o", async (change, message) => {
    const { calls } = stubRepository();

    await expect(createIssue(config, { sourceProject: "acme/api", title: "X", ...change })).rejects.toThrow(message);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query).not.toContain("mutation");
  });

  it("refuses a repository outside the connection, a name that isn't one, a closed state or a foreign parent before asking GitHub", async () => {
    const { calls } = stubRepository();

    await expect(createIssue(config, { sourceProject: "acme/legacy", title: "X" })).rejects.toThrow(
      /acme\/legacy is outside the repositories this connection syncs/,
    );
    await expect(createIssue(config, { sourceProject: "acme", title: "X" })).rejects.toThrow(
      '"acme" is not a GitHub repository: name it as owner/repo.',
    );
    await expect(createIssue(config, { sourceProject: "acme/api", title: "X", state: "Closed" })).rejects.toThrow(
      'GitHub creates issues open, so it can\'t create one as "Closed".',
    );
    await expect(
      createIssue(config, {
        sourceProject: "acme/api",
        title: "X",
        parentSourceId: "https://github.acme.com/acme/api/issues/1",
      }),
    ).rejects.toThrow(/not an issue of the connection's GitHub instance/);
    expect(calls).toEqual([]);
  });

  it("says nothing was created when the create itself fails", async () => {
    stubGitHub((call) => (call.query.includes("createIssue") ? new Error("Resource not accessible by personal access token") : { repository: { id: "R_api" } }));

    await expect(createIssue(config, { sourceProject: "acme/api", title: "X" })).rejects.toThrow(
      /^GitHub could not create the issue\. The token needs write access to issues\. .*Resource not accessible/,
    );
  });
});

describe("createItem (ajour#1091)", () => {
  it("creates only while the connection's Create work items choice is on", async () => {
    const { calls } = stubRepository();

    await expect(createItem(pluginConnection(), { sourceProject: "acme/api", title: "X" })).rejects.toThrow(
      "Turn on Create work items (createWorkItems) for this connection to let agents create issues.",
    );
    expect(calls).toEqual([]);

    await expect(
      createItem(pluginConnection({}, { access: ["createWorkItems"] }), { sourceProject: "acme/api", title: "X" }),
    ).resolves.toMatchObject({ externalId: "acme/api#12" });
  });
});
