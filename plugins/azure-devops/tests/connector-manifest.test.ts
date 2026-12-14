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
    manifest.apiVersion = 1;

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(
      /API version/,
    );
  });

  it.each([{}, { codeHost: {} }])(
    "rejects a manifest without the connector capability: %j",
    (capabilities) => {
      const manifest = cloneManifest();
      manifest.capabilities = capabilities;

      expect(() => assertConnectorPluginManifest(manifest)).toThrow(
        /capabilities/,
      );
    },
  );

  it("accepts a connector that also declares codeHost", () => {
    const manifest = cloneManifest();
    manifest.capabilities.codeHost = {};

    expect(assertConnectorPluginManifest(manifest)).toBe(manifest);
  });

  it("declares both capabilities and tags each part's fields", () => {
    expect(Object.keys(validManifest.capabilities)).toEqual([
      "connector",
      "codeHost",
    ]);
    const capabilityOf = (id: string) =>
      validManifest.connectionFields.find(
        (field: { id: string }) => field.id === id,
      )?.capability;
    expect(capabilityOf("personalAccessToken")).toBeUndefined();
    expect(capabilityOf("queryScope")).toBe("connector");
    expect(capabilityOf("autoSync")).toBe("connector");
    expect(capabilityOf("autoSyncIntervalMinutes")).toBeUndefined();
    expect(capabilityOf("pullRequestsInclude")).toBe("codeHost");
    expect(capabilityOf("pullRequestAutoSync")).toBe("codeHost");
  });

  it("lets each work item type replace the three estimate fields, right after them, and rejects overrides of a field it lacks", () => {
    const ids = validManifest.connectionFields.map(
      (field: { id: string }) => field.id,
    );
    const byType = validManifest.connectionFields.find(
      (field: { id: string }) => field.id === "estimateFieldsByType",
    );
    expect(byType).toMatchObject({
      label: "By work item type",
      type: "typeOverrides",
      capability: "connector",
      overrides: [
        "originalEstimateFieldName",
        "remainingEstimateFieldName",
        "completedEstimateFieldName",
      ],
    });
    expect(ids.indexOf("estimateFieldsByType")).toBe(
      ids.indexOf("completedEstimateFieldName") + 1,
    );

    const manifest = cloneManifest();
    manifest.connectionFields.find(
      (field: { id: string }) => field.id === "estimateFieldsByType",
    ).overrides = ["personalAccessToken"];
    expect(() => assertConnectorPluginManifest(manifest)).toThrow(
      /overrides/,
    );
  });

  it("rejects a field tagged with a capability the plugin does not declare", () => {
    const manifest = cloneManifest();
    delete manifest.capabilities.codeHost;

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(
      /capability must name/,
    );
  });

  it("declares the settle capability and rejects a non-boolean one", () => {
    expect(validManifest.capabilities.connector.settle).toBe(true);

    const manifest = cloneManifest();
    manifest.capabilities.connector.settle = "yes";

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(/settle/);
  });

  it("declares that it describes item types, and rejects a non-boolean one", () => {
    expect(validManifest.capabilities.connector.itemTypes).toBe(true);
    const manifest = cloneManifest();
    manifest.capabilities.connector.itemTypes = "yes";
    expect(() => assertConnectorPluginManifest(manifest)).toThrow(/itemTypes/);
  });

  it("declares that it writes titles, and rejects a title flag that isn't an object (ajour#1094)", () => {
    expect(validManifest.capabilities.connector.title).toEqual({ write: true });
    for (const title of [true, "yes", { write: "yes" }, { write: true, maxLength: 0 }]) {
      const manifest = cloneManifest();
      manifest.capabilities.connector.title = title;
      expect(() => assertConnectorPluginManifest(manifest)).toThrow(/title/);
    }
  });

  it("declares that it sends and writes labels, and rejects one that isn't an object (ajour#1082)", () => {
    expect(validManifest.capabilities.connector.labels).toEqual({ write: true });
    for (const labels of [true, [], "yes", { write: "yes" }]) {
      const manifest = cloneManifest();
      manifest.capabilities.connector.labels = labels;
      expect(() => assertConnectorPluginManifest(manifest)).toThrow(/labels/);
    }
  });

  it("declares that its sync can list only changed items, and rejects one that isn't an object", () => {
    expect(validManifest.capabilities.connector.changedSince).toEqual({});
    for (const changedSince of [true, [], "yes"]) {
      const manifest = cloneManifest();
      manifest.capabilities.connector.changedSince = changedSince;
      expect(() => assertConnectorPluginManifest(manifest)).toThrow(/changedSince/);
    }
  });

  it("declares that a full sync brings spec trees, and rejects a flag that isn't an object (ajour#1077)", () => {
    expect(validManifest.capabilities.connector.specTrees).toEqual({});
    for (const specTrees of [true, [], "yes"]) {
      const manifest = cloneManifest();
      manifest.capabilities.connector.specTrees = specTrees;
      expect(() => assertConnectorPluginManifest(manifest)).toThrow(/specTrees/);
    }
  });

  it("declares that it sends and writes blocking links, and rejects a flag that isn't an object (ajour#1080, ajour#1093)", () => {
    expect(validManifest.capabilities.connector.blockers).toEqual({ write: true });
    for (const blockers of [true, [], "yes", { write: "yes" }]) {
      const manifest = cloneManifest();
      manifest.capabilities.connector.blockers = blockers;
      expect(() => assertConnectorPluginManifest(manifest)).toThrow(/blockers/);
    }
  });

  it("declares that agents create work items with an area and an iteration, and rejects a malformed flag (ajour#1092)", () => {
    expect(validManifest.capabilities.connector.createItem).toEqual({ areaAndIteration: true });
    for (const createItem of [true, [], { areaAndIteration: "yes" }]) {
      const manifest = cloneManifest();
      manifest.capabilities.connector.createItem = createItem;
      expect(() => assertConnectorPluginManifest(manifest)).toThrow(/createItem/);
    }
  });

  it("ships the Feature → PBI → Task process profile (ajour#1090)", () => {
    const profiles = validManifest.capabilities.connector.processProfiles;
    expect(profiles.map((profile: { id: string; name: string }) => [profile.id, profile.name])).toEqual([
      ["feature-pbi-task", "Feature → PBI → Task"],
    ]);
    const [profile] = profiles;
    // A Feature is the spec, any child of it a backlog item, Tasks below subitems.
    expect(profile.spec).toEqual({ itemTypes: ["Feature"] });
    expect(profile.levels).toEqual({ subitemTypes: ["Task"] });
    // First match wins. A done or dropped item is with nobody before any tag
    // counts, since the skills leave ready-for-agent on a done Task.
    expect(profile.with).toEqual([
      { when: { done: true }, with: "nobody" },
      { when: { labels: ["ready-for-human"] }, with: "you" },
      { when: { labels: ["ready-for-agent"] }, with: "agent" },
      { when: { itemTypes: ["Task"], assignee: "me", done: false }, with: "you" },
      { when: { assignee: "agent" }, with: "agent" },
    ]);
    // Agents work as the user, so putting an item with nobody unassigns it as
    // well as clearing both tags: assigned to the user, a Task would be yours.
    expect(profile.withChanges).toEqual({
      you: { addLabels: ["ready-for-human"], removeLabels: ["ready-for-agent"], assignee: "me" },
      agent: { addLabels: ["ready-for-agent"], removeLabels: ["ready-for-human"] },
      nobody: { removeLabels: ["ready-for-agent", "ready-for-human"], assignee: "unassigned" },
    });
    expect(profile.reasonMarker).toBe("Needs you:");
    // The Scrum process's states first, so a spec's one-click move offers them,
    // then the generic Resolved and Closed. Others fall back to their state category.
    expect(profile.stateBuckets).toEqual({
      New: "notStarted",
      Approved: "notStarted",
      "In Progress": "inProgress",
      Committed: "inProgress",
      Resolved: "inReview",
      Done: "done",
      Closed: "done",
      Removed: "dropped",
    });
    // Triage tags come from the With change on creation, never the type's default.
    expect(profile.createAs).toEqual({
      spec: { itemType: "Feature" },
      item: { itemType: "Product Backlog Item" },
      subitem: { itemType: "Task" },
    });
    expect(profile.handoffPrompts).toEqual({
      spec: "/implement-spec {{item.url}}",
      item: "/implement {{item.url}}",
    });
  });

  it("declares the assign capability and rejects a non-boolean one", () => {
    expect(validManifest.capabilities.connector.assign).toBe(true);

    const manifest = cloneManifest();
    manifest.capabilities.connector.assign = "yes";

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(/assign/);
  });

  it("declares that it writes descriptions, with Azure DevOps' length limit, and rejects a bad one", () => {
    expect(validManifest.capabilities.connector.description).toEqual({
      write: true,
      maxLength: 1_000_000,
    });

    const notWhole = cloneManifest();
    notWhole.capabilities.connector.description = { maxLength: 1.5 };
    expect(() => assertConnectorPluginManifest(notWhole)).toThrow(/maxLength/);

    const notBoolean = cloneManifest();
    notBoolean.capabilities.connector.description = { write: "yes" };
    expect(() => assertConnectorPluginManifest(notBoolean)).toThrow(/write/);
  });
});

describe("plugin API 4", () => {
  it("declares API version 4 and rejects an API 3 manifest", () => {
    expect(validManifest.apiVersion).toBe(4);
    const manifest = cloneManifest();
    manifest.apiVersion = 3;

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(
      /API version must be 4/,
    );
  });

  it("keeps the personal access token a secret field that is never passed to the plugin", () => {
    const token = validManifest.connectionFields.find(
      (field: { id: string }) => field.id === "personalAccessToken",
    );
    expect(token).toMatchObject({ type: "password", secret: true });
    expect(token).not.toHaveProperty("passToPlugin");
  });

  it("loads the plugin when needed", () => {
    expect(validManifest.runtime).toEqual({ start: "whenNeeded" });
  });
});

const endpointsOf = (
  endpoints: { method: string; path: string; access?: string }[],
) =>
  endpoints.map(
    (endpoint) =>
      `${endpoint.method} ${endpoint.path}${endpoint.access ? ` [${endpoint.access}]` : ""}`,
  );

describe("network declaration", () => {
  it("lets Ajour's broker attach the token as Basic credentials with an empty user, to the Organization URL's connection", () => {
    expect(validManifest.network.auth).toEqual({
      scheme: "patBasic",
      secretField: "personalAccessToken",
    });
    expect(validManifest.network.baseAddress).toEqual({
      field: "organizationUrl",
      allowOnPremises: true,
    });
  });

  it("declares each endpoint the plugin calls on the Organization URL, behind its access choice", () => {
    expect(endpointsOf(validManifest.network.endpoints)).toEqual([
      "GET /_apis/connectionData",
      "POST /_apis/wit/wiql [readBacklog]",
      "POST /*/_apis/wit/wiql [readBacklog]",
      "POST /_apis/wit/workitemsbatch [readBacklog]",
      "GET /_apis/wit/fields [readBacklog]",
      "GET /_apis/wit/workitems [readBacklog]",
      "GET /_apis/wit/workitems/* [readBacklog]",
      "PATCH /_apis/wit/workitems/* [editWorkItems]",
      "POST /*/_apis/wit/workitems/* [createWorkItems]",
      "GET /*/_apis/wit/workitemtypes/*/states [readBacklog]",
      "GET /*/_apis/wit/workitemtypes/*/fields [readBacklog]",
      "GET /*/_apis/wit/workitemtypes [readBacklog]",
      "GET /_apis/wit/workitemicons/* [readBacklog]",
      "GET /_apis/wit/workItems/*/updates [readBacklog]",
      "GET /*/_apis/wit/workItems/*/comments [readBacklog]",
      "POST /*/_apis/wit/workItems/*/comments [editWorkItems]",
      "GET /*/_apis/wit/workItems/*/comments/* [readBacklog]",
      "PATCH /*/_apis/wit/workItems/*/comments/* [editWorkItems]",
      "DELETE /*/_apis/wit/workItems/*/comments/* [editWorkItems]",
      "PUT /*/_apis/wit/workItems/*/comments/*/reactions/* [editWorkItems]",
      "DELETE /*/_apis/wit/workItems/*/comments/*/reactions/* [editWorkItems]",
      "GET /_apis/git/repositories [pullRequests]",
      "GET /_apis/git/pullrequests [pullRequests]",
      "GET /*/_apis/git/pullrequests [pullRequests]",
      "GET /_apis/git/pullrequests/* [pullRequests]",
      "GET /*/_apis/git/repositories/*/pullRequests/*/threads [pullRequests]",
      "POST /*/_apis/git/repositories/*/pullRequests/*/threads [reviewPullRequests]",
      "PUT /*/_apis/git/repositories/*/pullRequests/*/reviewers/* [reviewPullRequests]",
      "PATCH /*/_apis/git/repositories/*/pullRequests/* [reviewPullRequests]",
      "POST /*/_apis/git/repositories/*/pullRequests/*/threads/*/comments [reviewPullRequests]",
      "PATCH /*/_apis/git/repositories/*/pullRequests/*/threads/* [reviewPullRequests]",
      "GET /*/_apis/git/repositories/*/pullRequests/*/workitems [pullRequests]",
      "GET /*/_apis/git/repositories/*/pullRequests/*/iterations [pullRequests]",
      "GET /*/_apis/git/repositories/*/pullRequests/*/labels [pullRequests]",
      "GET /*/_apis/git/repositories/*/pullRequests/*/iterations/*/changes [pullRequests]",
      "GET /*/_apis/git/repositories/*/items [pullRequests]",
      "GET /*/_apis/git/policy/configurations [pullRequests]",
      "GET /*/_apis/policy/evaluations [pullRequests]",
      "GET /_apis/teams [pullRequests]",
    ]);
  });

  it("derives the people search host: vssps.{host} for dev.azure.com, {org}.vssps.visualstudio.com, the collection on a server", () => {
    expect(validManifest.network.derivedHosts.slice(0, 1)).toEqual([
      {
        id: "identities",
        label: "People search",
        forms: [
          { whenHost: "dev.azure.com", host: "vssps.{host}" },
          {
            whenHost: "*.visualstudio.com",
            host: "{match}.vssps.visualstudio.com",
            keepBasePath: false,
          },
          { host: "{host}" },
        ],
        endpoints: [
          { method: "GET", path: "/_apis/identities", access: "peopleSearch" },
        ],
      },
    ]);
  });

  it("lists only the headers the plugin sets, never the credential's", () => {
    expect(validManifest.network.requestHeaders).toEqual([
      "Accept",
      "Content-Type",
    ]);
  });

  it("requires a network declaration", () => {
    const manifest = cloneManifest();
    delete manifest.network;

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(/network/);
  });

  it.each([
    [
      "a bearer scheme",
      (manifest: any) =>
        (manifest.network.auth = {
          scheme: "bearer",
          secretField: "personalAccessToken",
        }),
    ],
    [
      "a secret field that is not secret",
      (manifest: any) => (manifest.network.auth.secretField = "label"),
    ],
    [
      "a base address that is not a url field",
      (manifest: any) => (manifest.network.baseAddress.field = "label"),
    ],
    [
      "no endpoints on the Organization URL",
      (manifest: any) => (manifest.network.endpoints = []),
    ],
    [
      "two derived hosts with one id",
      (manifest: any) =>
        manifest.network.derivedHosts.push(
          structuredClone(manifest.network.derivedHosts[0]),
        ),
    ],
    [
      "a derived host without forms",
      (manifest: any) => (manifest.network.derivedHosts[0].forms = []),
    ],
    [
      "a form without whenHost before another",
      (manifest: any) => manifest.network.derivedHosts[0].forms.reverse(),
    ],
    [
      "an absolute endpoint",
      (manifest: any) =>
        (manifest.network.endpoints[0].path =
          "https://evil.test/_apis/connectionData"),
    ],
    [
      "an endpoint with a query",
      (manifest: any) =>
        (manifest.network.endpoints[1].path =
          "/_apis/wit/wiql?api-version=7.1"),
    ],
    [
      "an endpoint with a trailing slash",
      (manifest: any) =>
        (manifest.network.endpoints[0].path = "/_apis/connectionData/"),
    ],
    [
      "an unknown method",
      (manifest: any) => (manifest.network.endpoints[0].method = "TRACE"),
    ],
    [
      "an endpoint behind an undeclared choice",
      (manifest: any) => (manifest.network.endpoints[0].access = "everything"),
    ],
    [
      "the Authorization header",
      (manifest: any) => manifest.network.requestHeaders.push("authorization"),
    ],
    [
      "an X-Forwarded header",
      (manifest: any) =>
        manifest.network.requestHeaders.push("X-Forwarded-For"),
    ],
  ])("rejects %s", (_name, change) => {
    const manifest = cloneManifest();
    change(manifest);

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(/network/);
  });
});

describe("saved cloud project URL routing", () => {
  it("declares host-root forms only for the Azure cloud hosts, with the original access choices", () => {
    const organization = validManifest.network.derivedHosts.find(
      (host: any) => host.id === "organization",
    );
    expect(organization.forms).toEqual([
      { whenHost: "dev.azure.com", host: "{host}", keepBasePath: false },
      { whenHost: "*.visualstudio.com", host: "{host}", keepBasePath: false },
    ]);
    const expectedEndpoints = [
      ...validManifest.network.endpoints,
      ...validManifest.network.endpoints.map((endpoint: any) => ({
        ...endpoint,
        path: "/*" + endpoint.path,
      })),
    ];
    expect(organization.endpoints).toEqual(
      expectedEndpoints.filter(
        (endpoint: any, index: number) =>
          expectedEndpoints.findIndex(
            (candidate: any) =>
              candidate.method === endpoint.method &&
              candidate.path === endpoint.path,
          ) === index,
      ),
    );
    expect(
      validManifest.network.derivedHosts.find(
        (host: any) => host.id === "organizationIdentities",
      ),
    ).toEqual({
      id: "organizationIdentities",
      label: "People search for saved project URLs",
      forms: [
        {
          whenHost: "dev.azure.com",
          host: "vssps.{host}",
          keepBasePath: false,
        },
      ],
      endpoints: [
        { method: "GET", path: "/*/_apis/identities", access: "peopleSearch" },
      ],
    });
  });
});

describe("connection access", () => {
  // Ajour's own table for this plugin on API 3 (packages/shared/connection-access.ts),
  // by the same ids, so a migrated connection keeps its choices, and Review pull
  // requests since 2.6.0 (les-cabochons/ajour#784) and Create work items since
  // 2.31.0 (les-cabochons/ajour#1092), which start off and which an API 3
  // plugin never had.
  it("declares Ajour's Azure DevOps choices, by the same ids, each with its token scope", () => {
    expect(
      validManifest.connectionAccess.map((choice: any) => [
        choice.id,
        choice.label,
        choice.tokenScope,
        choice.always === true,
      ]),
    ).toEqual([
      ["readBacklog", "Read the backlog", "Work Items (Read)", true],
      ["editWorkItems", "Edit work items", "Work Items (Read & write)", false],
      [
        "pullRequests",
        "Pull requests",
        "Code (Read), and Project and Team (Read) for teams",
        false,
      ],
      ["reviewPullRequests", "Review pull requests", "Code (Read & write)", false],
      [
        "peopleSearch",
        "Search people across the organisation",
        "Identity (Read)",
        false,
      ],
      ["createWorkItems", "Create work items", "Work Items (Read & write)", false],
    ]);
  });

  it("gates agents' creates behind their own Create work items choice, on the project's create endpoint only (ajour#1092)", () => {
    const create = validManifest.connectionAccess.find(
      (choice: any) => choice.id === "createWorkItems",
    );
    expect(create.operations).toEqual(["createItem"]);
    const gated = [
      ...validManifest.network.endpoints,
      ...validManifest.network.derivedHosts.flatMap(
        (host: any) => host.endpoints,
      ),
    ].filter((endpoint: any) => endpoint.access === "createWorkItems");
    expect(endpointsOf(gated)).toEqual([
      "POST /*/_apis/wit/workitems/* [createWorkItems]",
      "POST /*/_apis/wit/workitems/* [createWorkItems]",
      "POST /*/*/_apis/wit/workitems/* [createWorkItems]",
    ]);
  });

  it("gates every write behind Edit work items, the estimate upload included, Review pull requests or Create work items", () => {
    const edit = validManifest.connectionAccess.find(
      (choice: any) => choice.id === "editWorkItems",
    );
    expect(edit.operations).toEqual([
      "writeSettle",
      "writeDescription",
      "postItemComment",
      "editItemComment",
      "deleteItemComment",
      "setItemCommentReaction",
      "pushEstimates",
    ]);
    const writes = [
      ...validManifest.network.endpoints,
      ...validManifest.network.derivedHosts.flatMap(
        (host: any) => host.endpoints,
      ),
    ].filter(
      (endpoint: any) =>
        endpoint.method !== "GET" &&
        endpoint.access !== "editWorkItems" &&
        endpoint.access !== "reviewPullRequests" &&
        endpoint.access !== "createWorkItems",
    );
    // Reads that POST a query or a list of ids.
    expect([...new Set(endpointsOf(writes))]).toEqual([
      "POST /_apis/wit/wiql [readBacklog]",
      "POST /*/_apis/wit/wiql [readBacklog]",
      "POST /_apis/wit/workitemsbatch [readBacklog]",
      "POST /*/*/_apis/wit/wiql [readBacklog]",
      "POST /*/_apis/wit/workitemsbatch [readBacklog]",
    ]);
  });

  it("gates the code host reads behind Pull requests, its writes behind Review pull requests, and the organisation's people behind people search", () => {
    const choice = (id: string) =>
      validManifest.connectionAccess.find(
        (candidate: any) => candidate.id === id,
      );
    expect(choice("pullRequests").operations).toEqual([
      "syncPullRequests",
      "getPullRequestContent",
      "getFileContent",
      "getPullRequestConversation",
      "getChecks",
      "getLinkedTickets",
      "getPullRequestVersions",
      "browsePullRequests",
    ]);
    // Every write to a pull request waits for Review pull requests, Code (Read & write).
    // Azure DevOps keeps no per-file viewed state, so setFileViewed isn't among them.
    expect(choice("reviewPullRequests").operations).toEqual([
      "submitReview",
      "postComment",
      "replyToThread",
      "setThreadResolved",
      "updatePullRequest",
      "mergePullRequest",
    ]);
    expect(choice("peopleSearch").operations).toEqual([
      "searchItemPeople",
      "searchAssignees",
    ]);
    expect(choice("readBacklog").operations).toEqual([]);
  });

  it("reads a pull request's changes for Deck only through GET endpoints behind the read-only Pull requests choice", () => {
    const choice = validManifest.connectionAccess.find(
      (candidate: any) => candidate.id === "pullRequests",
    );
    expect(choice.operations).toEqual(
      expect.arrayContaining(["getPullRequestContent", "getFileContent"]),
    );
    const contentReads = [
      ...validManifest.network.endpoints,
      ...validManifest.network.derivedHosts.flatMap(
        (host: any) => host.endpoints,
      ),
    ].filter((endpoint: any) =>
      /\/iterations\/\*\/changes$|\/items$/.test(endpoint.path),
    );
    expect(endpointsOf(contentReads)).toEqual([
      "GET /*/_apis/git/repositories/*/pullRequests/*/iterations/*/changes [pullRequests]",
      "GET /*/_apis/git/repositories/*/items [pullRequests]",
      "GET /*/_apis/git/repositories/*/pullRequests/*/iterations/*/changes [pullRequests]",
      "GET /*/_apis/git/repositories/*/items [pullRequests]",
      "GET /*/*/_apis/git/repositories/*/pullRequests/*/iterations/*/changes [pullRequests]",
      "GET /*/*/_apis/git/repositories/*/items [pullRequests]",
    ]);
  });

  it.each([
    [
      "two choices with one id",
      (manifest: any) => (manifest.connectionAccess[1].id = "readBacklog"),
    ],
    [
      "a choice without a token scope",
      (manifest: any) => delete manifest.connectionAccess[0].tokenScope,
    ],
    [
      "a choice id that is not camel case",
      (manifest: any) => (manifest.connectionAccess[0].id = "read-backlog"),
    ],
    [
      "an operation that is not a name",
      (manifest: any) =>
        manifest.connectionAccess[1].operations.push("write settle"),
    ],
  ])("rejects %s", (_name, change) => {
    const manifest = cloneManifest();
    change(manifest);

    expect(() => assertConnectorPluginManifest(manifest)).toThrow(
      /connectionAccess/,
    );
  });
});
