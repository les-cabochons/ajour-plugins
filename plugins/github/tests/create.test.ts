import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGitHubConfig } from "../src/config.ts";
import { createIssue } from "../src/create.ts";
import { createItem } from "../src/plugin.ts";
import {
  HttpAnswer,
  PartialAnswer,
  RawAnswer,
  StatusAnswer,
  json,
  pluginConnection,
  stubGitHub,
  type GraphQLCall,
} from "./support/github-ajour.ts";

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
function stubRepository({ link = () => ({ addSubIssue: { subIssue: { id: "I_12" } } }) }: { link?: () => unknown } = {}) {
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
    // GitHub answers a missing repository, user or issue with null and a
    // NOT_FOUND error beside the rest of the data.
    const errors: { type: string; path: string[]; message: string }[] = [];
    const repo = call.variables.owner === "acme" && call.variables.name === "api";
    if (!repo) {
      errors.push({
        type: "NOT_FOUND",
        path: ["repository"],
        message: `Could not resolve to a Repository with the name '${String(call.variables.owner)}/${String(call.variables.name)}'.`,
      });
    }
    const user = call.variables.login === "octocat";
    if (call.query.includes("assignee:") && !user) {
      errors.push({
        type: "NOT_FOUND",
        path: ["assignee"],
        message: `Could not resolve to a User with the login of '${String(call.variables.login)}'.`,
      });
    }
    const parent = call.variables.parentNumber === 1;
    if (call.query.includes("parent:") && !parent) {
      errors.push({
        type: "NOT_FOUND",
        path: ["parent", "issue"],
        message: `Could not resolve to an Issue with the number of ${String(call.variables.parentNumber)}.`,
      });
    }
    const data = {
      repository: repo ? repository : null,
      ...(call.query.includes("assignee:") ? { assignee: user ? { id: "U_octocat" } : null } : {}),
      ...(call.query.includes("parent:") ? { parent: { issue: parent ? { id: "I_1" } : null } } : {}),
    };
    return errors.length > 0 ? new PartialAnswer(data, errors) : data;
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
      parentLinked: true,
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
      ],      parentLinked: false,
    });
    expect(calls).toHaveLength(3);
  });

  it.each([
    ["no payload", () => ({ addSubIssue: null })],
    ["a payload without the sub-issue", () => ({ addSubIssue: { subIssue: null } })],
    ["a JSON null", () => new RawAnswer(null)],
    ["another issue as the sub-issue", () => ({ addSubIssue: { subIssue: { id: "I_99" } } })],
  ])("names the link as possibly missing when GitHub answers it with %s", async (_, link) => {
    const { calls } = stubRepository({ link });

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
      missing: [expect.stringMatching(/^It may not be a sub-issue of acme\/api#1: GitHub didn't confirm the link\./)],
      parentLinked: false,
    });
    expect(calls[2]!.query).toContain("subIssue { id }");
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

  it("says nothing was created when the lookups fail, before the create is sent", async () => {
    const { calls } = stubGitHub(() => new StatusAnswer(502));

    const failure = await createIssue(config, { sourceProject: "acme/api", title: "X" }).catch((error: unknown) => error);

    expect((failure as Error).message).toMatch(/^GitHub couldn't look up what the issue needs, so it created nothing\./);
    expect(failure).not.toHaveProperty("mayHaveStarted");
    expect(calls).toHaveLength(1);
  });

  /** GitHub's own JSON error, as its API answers a refused request. */
  const gitHubError = (status: number, message: string) =>
    new HttpAnswer(json({ message, documentation_url: "https://docs.github.com/graphql" }, status));
  const issue = {
    id: "I_12",
    number: 12,
    url: "https://github.com/acme/api/issues/12",
    repository: { nameWithOwner: "acme/api" },
  };
  const redirect = (status: number, location: string) =>
    new HttpAnswer({ status, headers: { location }, body: "" });

  /*
   * The outcome rule, as Azure DevOps' create has it (ajour#1092): "no", so
   * GitHub surely made nothing, only for GitHub's own refusal of the create,
   * which is a 4xx other than 408 with GitHub's JSON error, or GraphQL
   * errors with no data; and for a refusal before the broker is called.
   * Anything else may follow a create GitHub made: "unknown".
   */
  it.each<[string, () => unknown, "no" | "unknown"]>([
    ["GraphQL errors with no data", () => new Error("Resource not accessible by personal access token"), "no"],
    [
      "GraphQL errors and a null createIssue",
      () => new PartialAnswer({ createIssue: null }, [{ message: "Title can't be blank" }]),
      "no",
    ],
    ["a 401 with GitHub's JSON error", () => gitHubError(401, "Bad credentials"), "no"],
    ["a 403 with GitHub's JSON error", () => gitHubError(403, "Resource not accessible by integration"), "no"],
    ["a 422 with GitHub's JSON error", () => gitHubError(422, "Validation Failed"), "no"],
    [
      "GraphQL errors beside a createIssue that names the issue",
      () => new PartialAnswer({ createIssue: { issue } }, [{ message: "Something went wrong" }]),
      "unknown",
    ],
    ["a 302 redirect", () => redirect(302, "https://sso.example.com/login"), "unknown"],
    ["a 307 redirect", () => redirect(307, "https://api.github.com/graphql"), "unknown"],
    ["a 408 with GitHub's JSON error", () => gitHubError(408, "Request timeout"), "unknown"],
    ["a 401 with no body", () => new HttpAnswer({ status: 401, body: "" }), "unknown"],
    ["a 401 with a proxy's page", () => new HttpAnswer({ status: 401, body: "<html>Sign in</html>" }), "unknown"],
    ["a 403 with a JSON message that isn't GitHub's", () => new HttpAnswer(json({ message: "Forbidden" }, 403)), "unknown"],
    ["a 400 with no body", () => new HttpAnswer({ status: 400, body: "" }), "unknown"],
    ["a 500", () => gitHubError(500, "Server Error"), "unknown"],
    ["a 502 answer", () => new StatusAnswer(502), "unknown"],
    [
      "a dropped connection",
      () => {
        throw new Error("socket hang up");
      },
      "unknown",
    ],
    // An answer with no errors that doesn't name the issue confirms nothing.
    ["an answer with null data", () => new PartialAnswer(null, []), "unknown"],
    ["an answer without createIssue", () => ({}), "unknown"],
    ["an answer whose createIssue has no issue", () => ({ createIssue: { issue: null } }), "unknown"],
    ["an answer whose issue has no URL", () => ({ createIssue: { issue: { id: "I_12", number: 12 } } }), "unknown"],
    // An intermediary answered 200 with something that isn't GitHub's envelope.
    ["a JSON null", () => new RawAnswer(null), "unknown"],
    ["a JSON string", () => new RawAnswer("OK"), "unknown"],
    ["an envelope whose errors aren't a list", () => new RawAnswer({ data: null, errors: "Bad gateway" }), "unknown"],
    ["an envelope whose data isn't an object", () => new RawAnswer({ data: "created" }), "unknown"],
  ])("says whether GitHub created the issue after %s to the create", async (_, failCreate, outcome) => {
    stubGitHub((call) => (call.query.includes("createIssue") ? failCreate() : { repository: { id: "R_api" } }));

    const failure = await createIssue(config, { sourceProject: "acme/api", title: "X" }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    if (outcome === "no") {
      expect((failure as Error).message).toMatch(
        /^GitHub could not create the issue\. The token needs write access to issues\. /,
      );
      expect(failure).not.toHaveProperty("mayHaveStarted");
    } else {
      expect((failure as Error).message).toMatch(
        /^GitHub didn't confirm the create, so it may have created the issue\. /,
      );
      // Ajour's hint that the create may have happened: it tells the agent to look first.
      expect(failure).toHaveProperty("mayHaveStarted", true);
    }
  });
});

describe("a long repository name (ajour#1091)", () => {
  it("answers the whole owner/repo#n reference and the issue's URL", async () => {
    const owner = "o".repeat(39);
    const name = "r".repeat(80);
    const url = `https://github.com/${owner}/${name}/issues/12345`;
    stubGitHub((call) =>
      call.query.includes("createIssue")
        ? { createIssue: { issue: { id: "I_long", number: 12345, url, repository: { nameWithOwner: `${owner}/${name}` } } } }
        : { repository: { id: "R_long" } },
    );

    await expect(createIssue(config, { sourceProject: `${owner}/${name}`, title: "X" })).resolves.toEqual({
      sourceId: url,
      externalId: `${owner}/${name}#12345`,
      url,
    });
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
