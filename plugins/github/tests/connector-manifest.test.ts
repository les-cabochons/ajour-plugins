import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assertConnectorPluginManifest } from "./connector-manifest.mjs";

const validManifest = JSON.parse(
  readFileSync(new URL("../plugin.json", import.meta.url), "utf8"),
);

function cloneManifest() {
  return structuredClone(validManifest);
}

describe("connector manifest packaging contract", () => {
  it("accepts the repository manifest", () => {
    expect(assertConnectorPluginManifest(cloneManifest())).toBeTruthy();
  });

  it.each([
    ["displayName", undefined],
    ["iconSvg", undefined],
    ["connectionFields", []],
  ])("rejects an invalid %s", (field, value) => {
    const manifest = cloneManifest();
    manifest[field] = value;

    expect(() => assertConnectorPluginManifest(manifest)).toThrow();
  });

  it("rejects invalid nested connection fields", () => {
    const manifest = cloneManifest();
    manifest.connectionFields[0].defaultValue = { unsafe: true };

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(
      /defaultValue/,
    );
  });

  it("rejects unsupported API versions", () => {
    const manifest = cloneManifest();
    manifest.apiVersion = 2;

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(
      /API version/,
    );
  });

  it.each([[{}], [{ settle: true }], [undefined]])(
    "rejects capabilities %j",
    (capabilities) => {
      const manifest = cloneManifest();
      manifest.capabilities = capabilities;

      expect(() => assertConnectorPluginManifest(manifest)).toThrow(
        /capabilities/,
      );
    },
  );

  it("declares that its sync can list only changed items, and rejects one that isn't an object", () => {
    expect(validManifest.capabilities.connector.changedSince).toEqual({});
    for (const changedSince of [true, [], "yes"]) {
      const manifest = cloneManifest();
      manifest.capabilities.connector.changedSince = changedSince;
      expect(() => assertConnectorPluginManifest(manifest)).toThrow(/changedSince/);
    }
  });

  it("declares that a full sync brings spec trees, and rejects a flag that isn't an object (ajour#1076)", () => {
    expect(validManifest.capabilities.connector.specTrees).toEqual({});
    for (const specTrees of [true, [], "yes"]) {
      const manifest = cloneManifest();
      manifest.capabilities.connector.specTrees = specTrees;
      expect(() => assertConnectorPluginManifest(manifest)).toThrow(/specTrees/);
    }
  });

  it("declares that a sync sends blocking links and a settle writes them, and rejects a flag that isn't an object (ajour#1080, ajour#1093)", () => {
    expect(validManifest.capabilities.connector.blockers).toEqual({ write: true });
    for (const blockers of [true, [], "yes", { write: "yes" }]) {
      const manifest = cloneManifest();
      manifest.capabilities.connector.blockers = blockers;
      expect(() => assertConnectorPluginManifest(manifest)).toThrow(/blockers/);
    }
  });

  it("declares issues as a connector with settle, assignees, written descriptions, titles and labels, comments, activity, changed since, spec trees and blocking links, and pull requests as a code host", () => {
    const { connector, ...rest } = cloneManifest().capabilities;
    const { processProfiles: _profiles, ...flags } = connector;
    expect(flags).toEqual({
      settle: true,
      // Each issue's assignees, assignee search, and assignee writes (ajour#1082).
      assign: true,
      description: { write: true, maxLength: 65536 },
      // Titles write through the settle write (ajour#1094). GitHub takes 256
      // characters, more than the 240 Ajour writes, so no maxLength.
      title: { write: true },
      // Labels read on every sync, and added and removed on the settle write (ajour#1082).
      labels: { write: true },
      // Issue comments list and post (ajour#1070), up to GitHub's body limit.
      comments: { maxLength: 65536 },
      // An issue's creation, state and assignee changes (ajour#1086).
      activity: {},
      changedSince: {},
      // A spec's whole tree joins with a profile on (ajour#1076).
      specTrees: {},
      // Issue dependencies, read with a profile on (ajour#1080), linked and
      // unlinked on the settle write and on a create (ajour#1093).
      blockers: { write: true },
      // Issues and sub-issues an agent creates, behind Create work items (ajour#1091).
      createItem: {},
    });
    expect(rest).toEqual({ codeHost: {} });
  });

  it("ships the Matt Pocock skills and Wayfinder process profiles (ajour#1074)", () => {
    const profiles = cloneManifest().capabilities.connector.processProfiles;
    expect(profiles.map((profile: { id: string; name: string }) => [profile.id, profile.name])).toEqual([
      ["matt-pocock-skills", "Matt Pocock skills"],
      ["wayfinder", "Wayfinder"],
    ]);
    // A skills spec is the top of a sub-issue tree; a Wayfinder map has its label, shown as Map.
    expect(profiles[0].spec).toEqual({ treeTop: true });
    expect(profiles[1].spec).toEqual({ labels: ["wayfinder:map"], showAs: "Map" });
    // The triage labels say who has an item, first match first.
    expect(profiles[0].with.map((rule: { with: string }) => rule.with)).toEqual([
      "you",
      "someoneElse",
      "agent",
      "agent",
    ]);
    expect(profiles[0].reasonMarker).toBe("Needs you:");
    // Wayfinder: a claimed ticket's kind decides who has it, and claiming assigns it to the user.
    expect(profiles[1].with.map((rule: { with: string }) => rule.with)).toEqual(["you", "agent", "agent"]);
    expect(profiles[1].withChanges).toEqual({
      you: { assignee: "me" },
      agent: { assignee: "me" },
      nobody: { assignee: "unassigned" },
    });
  });

  it("names the token permission writing issues needs", () => {
    const token = validManifest.connectionFields.find((field: { id: string }) => field.id === "token");
    expect(token.helpText).toContain("Issues permission set to Read and write");
  });

  it.each([[true], [[]], ["yes"]])("rejects the labels capability %j", (labels) => {
    const manifest = cloneManifest();
    manifest.capabilities.connector.labels = labels;

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(/labels/);
  });

  it.each([[{ write: "yes" }], [{ maxLength: 0 }], [{ maxLength: 1.5 }], [true]])(
    "rejects the description capability %j",
    (description) => {
      const manifest = cloneManifest();
      manifest.capabilities.connector.description = description;

      expect(() => assertConnectorPluginManifest(manifest)).toThrow(/description/);
    },
  );

  it("tags the fields only one capability uses", () => {
    const capabilityOf = (id: string) =>
      validManifest.connectionFields.find((field: { id: string }) => field.id === id)?.capability;
    expect(capabilityOf("token")).toBeUndefined();
    expect(capabilityOf("include")).toBeUndefined();
    expect(capabilityOf("hideDrafts")).toBe("codeHost");
    expect(capabilityOf("autoSync")).toBe("connector");
    expect(capabilityOf("pullRequestAutoSync")).toBe("codeHost");
  });

  it("rejects a field tagged with a capability the plugin does not declare", () => {
    const manifest = cloneManifest();
    delete manifest.capabilities.connector;

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(/capability must name/);
  });
});

describe("plugin API 4", () => {
  it("declares API version 4 and rejects an API 3 manifest", () => {
    expect(validManifest.apiVersion).toBe(4);
    const manifest = cloneManifest();
    manifest.apiVersion = 3;

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(/API version must be 4/);
  });

  it("keeps the token a secret field that is never passed to the plugin", () => {
    const token = validManifest.connectionFields.find((field: { id: string }) => field.id === "token");
    expect(token).toMatchObject({ type: "password", secret: true });
    expect(token).not.toHaveProperty("passToPlugin");
  });
});

describe("network declaration", () => {
  it("lets Ajour's broker attach the token as a bearer credential, to the GitHub URL's connection", () => {
    expect(validManifest.network.auth).toEqual({ scheme: "bearer", secretField: "token" });
    expect(validManifest.network.baseAddress).toEqual({ field: "hostUrl", allowOnPremises: true });
  });

  it("derives the REST host: api.github.com on GitHub.com, /api/v3 on Enterprise Server", () => {
    const rest = validManifest.network.derivedHosts.find((host: { id: string }) => host.id === "rest");
    expect(rest.forms).toEqual([
      { whenHost: "github.com", host: "api.github.com", keepBasePath: false },
      { host: "{host}", pathPrefix: "/api/v3", keepBasePath: false },
    ]);
    expect(rest.endpoints.map((endpoint: { method: string; path: string }) => `${endpoint.method} ${endpoint.path}`)).toEqual([
      // Changed since: the viewer's issues changed after a time (les-cabochons/ajour#1073).
      "GET /issues",
      "GET /repos/*/*/activity",
      "GET /repos/*/*/compare/*",
      "GET /repos/*/*/contents/**",
      "GET /repos/*/*/issues/*",
      "PATCH /repos/*/*/issues/*",
      "POST /repos/*/*/issues/*/comments",
      "GET /repos/*/*/pulls/*",
      "PATCH /repos/*/*/pulls/*",
      "POST /repos/*/*/pulls/*/comments",
      "POST /repos/*/*/pulls/*/comments/*/replies",
      "GET /repos/*/*/pulls/*/files",
      "PUT /repos/*/*/pulls/*/merge",
      "POST /repos/*/*/pulls/*/reviews",
      "GET /repos/*/*/rules/branches/**",
      "GET /repositories/*/activity",
      "GET /repositories/*/compare/*",
      "GET /repositories/*/contents/**",
      "GET /repositories/*/issues/*",
      "PATCH /repositories/*/issues/*",
      "POST /repositories/*/issues/*/comments",
      "GET /repositories/*/pulls/*",
      "PATCH /repositories/*/pulls/*",
      "POST /repositories/*/pulls/*/comments",
      "POST /repositories/*/pulls/*/comments/*/replies",
      "GET /repositories/*/pulls/*/files",
      "PUT /repositories/*/pulls/*/merge",
      "POST /repositories/*/pulls/*/reviews",
      "GET /repositories/*/rules/branches/**",
    ]);
    // The writes of Deck's draft review and the author's actions, and only they, wait for Review pull requests.
    expect(
      rest.endpoints
        .filter((endpoint: { access?: string }) => endpoint.access)
        .map((endpoint: { method: string; path: string; access: string }) => `${endpoint.access}: ${endpoint.method} ${endpoint.path}`),
    ).toEqual([
      "reviewPullRequests: POST /repos/*/*/issues/*/comments",
      "reviewPullRequests: PATCH /repos/*/*/pulls/*",
      "reviewPullRequests: POST /repos/*/*/pulls/*/comments",
      "reviewPullRequests: POST /repos/*/*/pulls/*/comments/*/replies",
      "reviewPullRequests: PUT /repos/*/*/pulls/*/merge",
      "reviewPullRequests: POST /repos/*/*/pulls/*/reviews",
      "reviewPullRequests: POST /repositories/*/issues/*/comments",
      "reviewPullRequests: PATCH /repositories/*/pulls/*",
      "reviewPullRequests: POST /repositories/*/pulls/*/comments",
      "reviewPullRequests: POST /repositories/*/pulls/*/comments/*/replies",
      "reviewPullRequests: PUT /repositories/*/pulls/*/merge",
      "reviewPullRequests: POST /repositories/*/pulls/*/reviews",
    ]);
  });

  it("derives the GraphQL host: api.github.com/graphql on GitHub.com, /api/graphql on Enterprise Server", () => {
    const graphql = validManifest.network.derivedHosts.find((host: { id: string }) => host.id === "graphql");
    expect(graphql.forms).toEqual([
      { whenHost: "github.com", host: "api.github.com", keepBasePath: false },
      { host: "{host}", pathPrefix: "/api", keepBasePath: false },
    ]);
    expect(graphql.endpoints).toEqual([{ method: "POST", path: "/graphql" }]);
  });

  it("calls nothing on the GitHub URL itself", () => {
    expect(validManifest.network.endpoints).toBeUndefined();
  });

  it("lists only the headers the plugin sets, never the credential's", () => {
    expect(validManifest.network.requestHeaders).toEqual(["Accept", "Content-Type", "If-None-Match", "User-Agent", "X-GitHub-Api-Version"]);
  });

  it("loads the plugin when needed", () => {
    expect(validManifest.runtime).toEqual({ start: "whenNeeded" });
  });

  it("puts reviewing pull requests and agents' creates behind their own access choices, off until the user turns them on", () => {
    expect(validManifest.connectionAccess).toEqual([
      {
        id: "reviewPullRequests",
        label: "Review pull requests",
        description:
          "Comment on pull requests, submit your reviews, and make Ajour's other pull request changes: replies, resolving, viewed files, titles and merges.",
        tokenScope: "Pull requests (Read and write), and Contents (Read and write) to merge",
        always: false,
        operations: [
          "submitReview",
          "postComment",
          "replyToThread",
          "setThreadResolved",
          "setFileViewed",
          "updatePullRequest",
          "mergePullRequest",
        ],
      },
      {
        id: "createWorkItems",
        label: "Create work items",
        description:
          "Let agents create issues and sub-issues through Ajour's MCP server, with their labels, type and assignee.",
        tokenScope: "Issues (Read and write)",
        always: false,
        operations: ["createItem"],
      },
    ]);
  });

  it("requires a network declaration", () => {
    const manifest = cloneManifest();
    delete manifest.network;

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(/network/);
  });

  it.each([
    ["a basic scheme", (manifest: any) => (manifest.network.auth = { scheme: "basic", userField: "label", secretField: "token" })],
    ["a secret field that is not secret", (manifest: any) => (manifest.network.auth.secretField = "include")],
    ["a base address that is not a url field", (manifest: any) => (manifest.network.baseAddress.field = "label")],
    ["an endpoint on the GitHub URL itself", (manifest: any) => (manifest.network.endpoints = [{ method: "GET", path: "/user" }])],
    ["no derived hosts", (manifest: any) => (manifest.network.derivedHosts = [])],
    ["two derived hosts with one id", (manifest: any) => (manifest.network.derivedHosts[1].id = "rest")],
    ["a derived host without forms", (manifest: any) => (manifest.network.derivedHosts[0].forms = [])],
    [
      "a www host mapped to a sibling API host",
      (manifest: any) =>
        (manifest.network.derivedHosts[0].forms[0].whenHost = "www.github.com"),
    ],
    [
      "a port-bearing host mapped to a literal API host",
      (manifest: any) =>
        (manifest.network.derivedHosts[0].forms[0].whenHost =
          "github.com:8443"),
    ],
    ["a form without whenHost before another", (manifest: any) => manifest.network.derivedHosts[0].forms.reverse()],
    ["an absolute endpoint", (manifest: any) => (manifest.network.derivedHosts[1].endpoints[0].path = "https://evil.test/graphql")],
    ["an endpoint with a trailing slash", (manifest: any) => (manifest.network.derivedHosts[1].endpoints[0].path = "/graphql/")],
    ["an unknown method", (manifest: any) => (manifest.network.derivedHosts[1].endpoints[0].method = "TRACE")],
    ["no endpoints on a derived host", (manifest: any) => (manifest.network.derivedHosts[1].endpoints = [])],
    ["the Authorization header", (manifest: any) => manifest.network.requestHeaders.push("authorization")],
    ["an X-Forwarded header", (manifest: any) => manifest.network.requestHeaders.push("X-Forwarded-For")],
  ])("rejects %s", (_name, change) => {
    const manifest = cloneManifest();
    change(manifest);

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(/network/);
  });
});
