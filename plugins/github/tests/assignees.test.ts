import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGitHubConfig } from "../src/config.ts";
import { searchIssueAssignees } from "../src/assignees.ts";
import { pluginConnection, stubGitHub } from "./support/github-ajour.ts";

const config = buildGitHubConfig(pluginConnection({}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("searchIssueAssignees (ajour#1082)", () => {
  it("lists the people who can be assigned in the issue's repository, by login", async () => {
    const { calls } = stubGitHub(() => ({
      repository: {
        assignableUsers: {
          nodes: [
            { login: "octocat", name: "Mona Lisa" },
            { login: "build-bot", name: "" },
          ],
        },
      },
    }));

    await expect(
      searchIssueAssignees(config, { sourceId: "https://github.com/acme/api/issues/7", query: "  oct ", limit: 5 }),
    ).resolves.toEqual({
      people: [
        { id: "octocat", displayName: "Mona Lisa" },
        { id: "build-bot", displayName: "build-bot" },
      ],
    });
    expect(calls[0]?.query).toContain("assignableUsers(query: $query, first: $first)");
    expect(calls[0]?.variables).toEqual({ owner: "acme", name: "api", query: "oct", first: 5 });
  });

  it("asks with no query for the repository's first assignable people", async () => {
    const { calls } = stubGitHub(() => ({ repository: { assignableUsers: { nodes: [] } } }));
    await searchIssueAssignees(config, { sourceId: "https://github.com/acme/api/issues/7", query: "", limit: 20 });
    expect(calls[0]?.variables).toEqual({ owner: "acme", name: "api", query: null, first: 20 });
  });

  it("refuses an item of another GitHub", async () => {
    await expect(
      searchIssueAssignees(config, { sourceId: "https://github.acme.com/acme/api/issues/7", query: "", limit: 5 }),
    ).rejects.toThrow(/not an issue/);
  });
});
