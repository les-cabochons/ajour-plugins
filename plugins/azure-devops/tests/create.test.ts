import { afterEach, describe, expect, it, vi } from "vitest";
import type { RecordedHttpRequest } from "@ajour/plugin-sdk/testing";
import { createItem } from "../src/plugin.ts";
import { installAjour, label, ORGANIZATION_URL, pluginConnection } from "./support/azure-ajour.ts";

/*
 * Agents create work items through Ajour's MCP server (ajour#1092). Each
 * test drives the plugin's `createItem` export through the SDK's fake
 * broker, which refuses any request the manifest doesn't declare or whose
 * access choice is off, and reads the HTTP calls it made.
 */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const json = (body: unknown, status = 200) => ({
  status,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** The work item Azure DevOps answers a create with, as `$expand=relations` returns it. */
function createdItem(id: number, fields: Record<string, unknown>, relations: unknown[] = []) {
  return {
    id,
    rev: 1,
    fields: { "System.TeamProject": "Mercury", ...fields },
    relations,
    url: `${ORGANIZATION_URL}/_apis/wit/workItems/${id}`,
  };
}

/** The JSON Patch operations of a create, by path. */
function operationsOf(request: RecordedHttpRequest) {
  const operations = JSON.parse(request.bodyText ?? "[]") as { op: string; path: string; value: unknown }[];
  return Object.fromEntries(operations.map((operation) => [operation.path, operation.value]));
}

const PARENT = {
  id: 7,
  rev: 3,
  fields: {
    "System.TeamProject": "Mercury",
    "System.WorkItemType": "Feature",
    "System.AreaPath": "Mercury\\Payments",
    "System.IterationPath": "Mercury\\Sprint 12",
  },
};

/**
 * Azure DevOps with the Feature #7 in Mercury\Payments, Sprint 12. A create
 * answers `answer`, by default the new item #42 echoing what was sent.
 */
function stubAzure({
  answer,
  access,
}: {
  answer?: (request: RecordedHttpRequest) => ReturnType<typeof json>;
  access?: readonly string[];
} = {}) {
  return installAjour(
    (request) => {
      if (request.method === "GET" && /\/_apis\/wit\/workitems\/7$/.test(request.path)) return json(PARENT);
      if (request.method === "GET" && /\/_apis\/wit\/workitems\/\d+$/.test(request.path)) {
        return json({ message: "TF401232: Work item 99 does not exist." }, 404);
      }
      if (request.method === "POST" && /\/_apis\/wit\/workitems\/\$/.test(request.path)) {
        if (answer) return answer(request);
        const sent = operationsOf(request);
        const parentUrl = Object.entries(sent).find(([path]) => path === "/relations/-")?.[1] as
          | { rel: string; url: string }
          | undefined;
        return json(
          createdItem(
            42,
            Object.fromEntries(
              Object.entries(sent)
                .filter(([path]) => path.startsWith("/fields/"))
                .map(([path, value]) => [path.slice("/fields/".length), value]),
            ),
            parentUrl ? [parentUrl] : [],
          ),
        );
      }
      return json({ message: `Unexpected ${request.method} ${request.path}` }, 500);
    },
    access ? { access } : {},
  );
}

const creates = (requests: readonly RecordedHttpRequest[]) =>
  requests.filter((request) => request.method === "POST" && request.path.includes("/_apis/wit/workitems/$"));

describe("blockers a create links (ajour#1093)", () => {
  const blocker = (id: number) => `${ORGANIZATION_URL}/Mercury/_workitems/edit/${id}`;
  const parentLink = { rel: "System.LinkTypes.Hierarchy-Reverse", url: `${ORGANIZATION_URL}/_apis/wit/workItems/7` };

  /** Azure DevOps after the create: #42 reads back with its parent link, and a PATCH answers `patch`. */
  function stubLinks(
    patch: () => ReturnType<typeof json> = () => json(createdItem(42, {}, [parentLink])),
    links: unknown[] = [parentLink],
  ) {
    return installAjour((request) => {
      if (request.method === "GET" && /\/_apis\/wit\/workitems\/7$/.test(request.path)) return json(PARENT);
      if (request.method === "GET" && /\/_apis\/wit\/workitems\/42$/.test(request.path)) {
        return json(createdItem(42, {}, links));
      }
      if (request.method === "PATCH" && /\/_apis\/wit\/workitems\/42$/.test(request.path)) return patch();
      if (request.method === "POST") return json(createdItem(42, {}, [parentLink]));
      return json({ message: `Unexpected ${request.method} ${request.path}` }, 500);
    });
  }
  const create = (blockedBy: string[]) =>
    createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Product Backlog Item",
      title: "Card form",
      parentSourceId: blocker(7),
      blockedBy,
    });

  it("links them after the create, in one update at the revision it read, and says the parent link was made", async () => {
    const fake = stubLinks();

    const result = await create([blocker(9), blocker(10)]);

    expect(result).toEqual({
      sourceId: `${ORGANIZATION_URL}/Mercury/_workitems/edit/42`,
      externalId: "42",
      url: `${ORGANIZATION_URL}/Mercury/_workitems/edit/42`,
      parentLinked: true,
    });
    expect(fake.requests.map(label)).toEqual([
      "GET /_apis/wit/workitems/7",
      "POST /Mercury/_apis/wit/workitems/$Product%20Backlog%20Item",
      "GET /_apis/wit/workitems/42",
      "PATCH /_apis/wit/workitems/42",
    ]);
    const patch = JSON.parse(fake.requests[3]!.bodyText ?? "[]") as { op: string; path: string; value?: unknown }[];
    expect(patch).toEqual(
      expect.arrayContaining([
        { op: "test", path: "/rev", value: 1 },
        {
          op: "add",
          path: "/relations/-",
          value: { rel: "System.LinkTypes.Dependency-Reverse", url: `${ORGANIZATION_URL}/_apis/wit/workItems/9` },
        },
        {
          op: "add",
          path: "/relations/-",
          value: { rel: "System.LinkTypes.Dependency-Reverse", url: `${ORGANIZATION_URL}/_apis/wit/workItems/10` },
        },
      ]),
    );
  });

  it("keeps the item it made when Azure DevOps refuses the links, naming them in missing, apart from the parent link", async () => {
    stubLinks(() =>
      json({ message: "TF201036: A circular link.", typeKey: "WorkItemLinkCircularException" }, 400),
    );

    const result = await create([blocker(9), blocker(10)]);

    expect(result.externalId).toBe("42");
    expect(result.parentLinked).toBe(true);
    expect(result.missing).toHaveLength(1);
    expect(result.missing![0]).toMatch(
      /^It isn't blocked by #9, #10: Azure DevOps couldn't link them\. .+ Check #42 in Azure DevOps\.$/,
    );
  });

  it.each([
    ["an empty answer", () => ({ status: 200, headers: {}, body: "" })],
    ["an answer that names another item", () => json(createdItem(43, {}, [parentLink]))],
    ["an answer that isn't JSON", () => ({ status: 200, headers: {}, body: "{\"id\":4" })],
    ["a 503", () => json({ message: "Service unavailable" }, 503)],
    ["a 400 that isn't Azure DevOps's own error", () => json({ message: "Bad gateway request" }, 400)],
    [
      "a lost answer",
      () => {
        throw Object.assign(new Error("socket hang up"), { name: "AjourRequestError", code: "network" });
      },
    ],
  ])("names the links as unconfirmed when the update answers with %s", async (_answer, patch) => {
    stubLinks(patch);

    const result = await create([blocker(9)]);

    expect(result.externalId).toBe("42");
    expect(result.missing).toEqual([
      expect.stringMatching(
        /^It may not be blocked by #9: Azure DevOps didn't confirm the link\. .+ Check #42 in Azure DevOps\.$/,
      ),
    ]);
  });

  it("counts a blocker already linked as linked, without an update", async () => {
    const fake = stubLinks(undefined, [
      parentLink,
      { rel: "System.LinkTypes.Dependency-Reverse", url: `${ORGANIZATION_URL}/_apis/wit/workItems/9` },
    ]);

    const result = await create([blocker(9)]);

    expect(result.missing).toBeUndefined();
    expect(fake.requests.filter((request) => request.method === "PATCH")).toEqual([]);
  });

  it("links to the organization root when the connection was saved with a project path", async () => {
    const fake = stubLinks();

    await createItem(pluginConnection({ organizationUrl: `${ORGANIZATION_URL}/Mercury` }), {
      sourceProject: "Mercury",
      itemType: "Product Backlog Item",
      title: "Card form",
      blockedBy: [blocker(9)],
    });

    const patch = fake.requests.find((request) => request.method === "PATCH");
    expect(JSON.parse(patch?.bodyText ?? "[]")).toContainEqual({
      op: "add",
      path: "/relations/-",
      value: { rel: "System.LinkTypes.Dependency-Reverse", url: `${ORGANIZATION_URL}/_apis/wit/workItems/9` },
    });
  });

  it("refuses a blocker from another organization before creating anything", async () => {
    const fake = stubLinks();

    await expect(create(["https://dev.azure.com/other/Mercury/_workitems/edit/9"])).rejects.toThrow(
      /is not an Azure DevOps work item/,
    );
    expect(creates(fake.requests)).toEqual([]);
  });
});

describe("createItem", () => {
  it("creates a spec at the project's root area with no iteration, its description as Markdown", async () => {
    const fake = stubAzure();

    const result = await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Feature",
      title: "Checkout v2",
      description: "## Goal\n\nPay in **one** step.",
      labels: ["ready-for-agent"],
    });

    expect(result).toEqual({
      sourceId: `${ORGANIZATION_URL}/Mercury/_workitems/edit/42`,
      externalId: "42",
      url: `${ORGANIZATION_URL}/Mercury/_workitems/edit/42`,
    });
    expect(fake.requests.map(label)).toEqual(["POST /Mercury/_apis/wit/workitems/$Feature"]);
    const [create] = fake.requests;
    expect(create!.headers["content-type"]).toBe("application/json-patch+json");
    expect(create!.query).toMatchObject({ "api-version": "7.1", $expand: "relations" });
    expect(operationsOf(create!)).toEqual({
      "/fields/System.Title": "Checkout v2",
      "/fields/System.AreaPath": "Mercury",
      "/fields/System.IterationPath": "Mercury",
      "/fields/System.Description": "## Goal\n\nPay in **one** step.",
      "/multilineFieldsFormat/System.Description": "Markdown",
      "/fields/System.Tags": "ready-for-agent",
    });
  });

  it("creates a child in its parent's project, area path and iteration, linked to it in the same request", async () => {
    const fake = stubAzure();

    const result = await createItem(pluginConnection(), {
      // Ajour's spelling of the project; the parent's own wins.
      sourceProject: "mercury",
      itemType: "Product Backlog Item",
      title: "Card form",
      parentSourceId: `${ORGANIZATION_URL}/Mercury/_workitems/edit/7`,
      labels: ["ready-for-agent", "Ready-For-Agent", "ui"],
      assignee: "ada@contoso.com",
      state: "New",
    });

    expect(result).toEqual({
      sourceId: `${ORGANIZATION_URL}/Mercury/_workitems/edit/42`,
      externalId: "42",
      url: `${ORGANIZATION_URL}/Mercury/_workitems/edit/42`,
      parentLinked: true,
    });
    expect(fake.requests.map(label)).toEqual([
      "GET /_apis/wit/workitems/7",
      "POST /Mercury/_apis/wit/workitems/$Product%20Backlog%20Item",
    ]);
    expect(operationsOf(fake.requests[1]!)).toEqual({
      "/fields/System.Title": "Card form",
      "/fields/System.AreaPath": "Mercury\\Payments",
      "/fields/System.IterationPath": "Mercury\\Sprint 12",
      "/fields/System.Tags": "ready-for-agent; ui",
      "/fields/System.AssignedTo": "ada@contoso.com",
      "/fields/System.State": "New",
      "/relations/-": {
        rel: "System.LinkTypes.Hierarchy-Reverse",
        url: `${ORGANIZATION_URL}/_apis/wit/workItems/7`,
      },
    });
  });

  it("puts the item in the area and iteration asked for, whole or under the project", async () => {
    const fake = stubAzure();

    await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Feature",
      title: "Checkout v2",
      area: "Payments/Cards",
      iteration: "mercury\\Release 3\\Sprint 13",
    });
    await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Task",
      title: "Card number field",
      parentSourceId: `${ORGANIZATION_URL}/Mercury/_workitems/edit/7`,
      area: "\\Mercury\\Web",
    });

    const [spec, child] = creates(fake.requests).map(operationsOf);
    expect(spec).toMatchObject({
      "/fields/System.AreaPath": "Mercury\\Payments\\Cards",
      "/fields/System.IterationPath": "Mercury\\Release 3\\Sprint 13",
    });
    // A child keeps its parent's iteration when only its area is asked for.
    expect(child).toMatchObject({
      "/fields/System.AreaPath": "Mercury\\Web",
      "/fields/System.IterationPath": "Mercury\\Sprint 12",
    });
  });

  it("writes the description as HTML on Azure DevOps Server, which keeps descriptions as HTML", async () => {
    const server = "https://tfs.contoso.com/tfs/DefaultCollection";
    const fake = installAjour(() => json(createdItem(44, { "System.Title": "Checkout v2" })), {
      baseAddress: server,
    });

    await createItem(pluginConnection({ organizationUrl: server }), {
      sourceProject: "Mercury",
      itemType: "Feature",
      title: "Checkout v2",
      description: "Pay in **one** step.",
    });

    const sent = operationsOf(creates(fake.requests)[0]!);
    expect(sent["/fields/System.Description"]).toBe("<div>Pay in <strong>one</strong> step.</div>");
    expect(sent).not.toHaveProperty("/multilineFieldsFormat/System.Description");
  });

  it("goes through the organization's address when the connection saved a project URL", async () => {
    const fake = installAjour(
      (request) => json(createdItem(43, { "System.Title": "Checkout v2" })),
      { baseAddress: `${ORGANIZATION_URL}/Mercury` },
    );

    const result = await createItem(
      pluginConnection({ organizationUrl: `${ORGANIZATION_URL}/Mercury` }),
      { sourceProject: "Mercury", itemType: "Feature", title: "Checkout v2" },
    );

    expect(fake.requests.map(label)).toEqual(["POST organization /contoso/Mercury/_apis/wit/workitems/$Feature"]);
    expect(result.externalId).toBe("43");
  });

  it("names the required field Azure DevOps refused the create for, and says nothing was created", async () => {
    const message = "TF401320: Rule Error for field Risk. Error code: Required, InvalidEmpty.";
    stubAzure({
      answer: () =>
        json(
          {
            customProperties: {
              RuleValidationErrors: [
                {
                  fieldReferenceName: "Custom.Risk",
                  fieldStatusFlags: "required, invalidEmpty",
                  errorMessage: message,
                },
              ],
            },
            message,
            typeKey: "RuleValidationException",
          },
          400,
        ),
    });

    const error = await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Feature",
      title: "Checkout v2",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      `Azure DevOps requires Custom.Risk on a new Feature in Mercury, which Ajour doesn't set. ${message}`,
    );
    expect(error).not.toHaveProperty("mayHaveStarted");
  });

  it("passes on any other refusal with Azure DevOps's message", async () => {
    stubAzure({
      answer: () =>
        json(
          {
            $id: "1",
            message: "TF401347: Invalid tree name given for work item -1, field 'System.AreaPath'.",
            typeKey: "WorkItemFieldInvalidTreeNameException",
          },
          400,
        ),
    });

    await expect(
      createItem(pluginConnection(), {
        sourceProject: "Mercury",
        itemType: "Feature",
        title: "Checkout v2",
        area: "Nowhere",
      }),
    ).rejects.toThrow(
      "Azure DevOps refused to create the Feature in Mercury (400): TF401347: Invalid tree name given for work item -1, field 'System.AreaPath'.",
    );
  });

  /*
   * The create's outcome, by one rule: "no" only when Azure DevOps itself
   * refused it, with a 4xx and its own JSON error, which names a `typeKey`,
   * a `$id` with a message, or `customProperties.RuleValidationErrors`. A
   * numeric `errorCode` alone isn't one: a proxy can answer it too.
   * Anything else may follow a create it made, so it is unconfirmed
   * (`mayHaveStarted`): a plain JSON `message` may come from a proxy. The
   * plugin's refusals before it calls the broker are the tests after this
   * table.
   */
  const brokerError = (code: string, message: string) => () => {
    throw Object.assign(new Error(message), { name: "AjourRequestError", code });
  };
  const OUTCOMES: [string, (request: RecordedHttpRequest) => ReturnType<typeof json>, "no" | "unknown"][] = [
    [
      "a 400 with Azure DevOps's typeKey",
      () => json({ message: "TF401347: Invalid tree name.", typeKey: "WorkItemFieldInvalidTreeNameException" }, 400),
      "no",
    ],
    [
      "a 401 with Azure DevOps's typeKey and errorCode",
      () => json({ message: "TF400813: Not authorized.", typeKey: "UnauthorizedRequestException", errorCode: 0 }, 401),
      "no",
    ],
    ["a 403 with Azure DevOps's $id", () => json({ $id: "1", message: "TF237111: No permission." }, 403), "no"],
    [
      "a 404 with Azure DevOps's typeKey",
      () => json({ message: "TF200016: No such project.", typeKey: "ProjectDoesNotExistWithNameException" }, 404),
      "no",
    ],
    [
      "a 400 with rule validation errors",
      () =>
        json(
          {
            message: "TF401320: Rule Error for field Risk.",
            customProperties: {
              RuleValidationErrors: [{ fieldReferenceName: "Custom.Risk", fieldStatusFlags: "required" }],
            },
          },
          400,
        ),
      "no",
    ],
    [
      "a 400 naming only a required field, with Azure DevOps's typeKey",
      () =>
        json(
          {
            typeKey: "RuleValidationException",
            customProperties: { ReferenceName: "Custom.Risk", FieldStatusFlags: "required" },
          },
          400,
        ),
      "no",
    ],
    [
      "a 403 with only a generic JSON message, as a proxy blocks",
      () => json({ message: "Blocked by response policy" }, 403),
      "unknown",
    ],
    [
      "a 400 naming a required field without Azure DevOps's error shape",
      () => json({ customProperties: { ReferenceName: "Custom.Risk", FieldStatusFlags: "required" } }, 400),
      "unknown",
    ],
    ["a 404 whose typeKey is empty", () => json({ message: "Not found", typeKey: "" }, 404), "unknown"],
    ["a 403 with only a numeric errorCode, as a proxy answers", () => json({ errorCode: 403 }, 403), "unknown"],
    ["a 403 with a message and a numeric errorCode only", () => json({ message: "Forbidden", errorCode: 403 }, 403), "unknown"],
    ["a 403 with only a $id", () => json({ $id: "1" }, 403), "unknown"],
    ["a 400 whose body isn't JSON", () => ({ status: 400, headers: {}, body: "<html>Bad Request</html>" }), "unknown"],
    ["a 401 with no body", () => ({ status: 401, headers: {}, body: "" }), "unknown"],
    ["a 403 whose JSON has no message", () => json({ error: "denied" }, 403), "unknown"],
    ["a 408 with a message", () => json({ message: "Timed out" }, 408), "unknown"],
    ["a 500", () => json({ message: "Internal error" }, 500), "unknown"],
    ["a 503", () => json({ message: "Unavailable" }, 503), "unknown"],
    [
      "a 203 sign-in page",
      () => ({ status: 203, headers: { "content-type": "text/html" }, body: "<html>Sign in</html>" }),
      "unknown",
    ],
    ["a 302 redirect", () => ({ status: 302, headers: {}, body: "" }), "unknown"],
    ["a 303 to the new item", () => ({ status: 303, headers: {}, body: "" }), "unknown"],
    ["a 200 that isn't JSON", () => ({ status: 200, headers: {}, body: "<html>" }), "unknown"],
    ["a 200 with null", () => json(null), "unknown"],
    ["a 200 without the new id", () => json({ fields: { "System.Title": "Checkout v2" } }), "unknown"],
    ["the broker's refused", brokerError("refused", "The service answered from a private address."), "unknown"],
    ["the broker's limit", brokerError("limit", "The service's answer is larger than 8 MB."), "unknown"],
    ["the broker's timeout", brokerError("timeout", "The service took too long."), "unknown"],
    ["the broker's network", brokerError("network", "socket hang up"), "unknown"],
    [
      "an error without a code",
      () => {
        throw new Error("Something else");
      },
      "unknown",
    ],
  ];

  it.each(OUTCOMES)("after %s, says whether it created the item: %s", async (_name, answer, outcome) => {
    const fake = stubAzure({ answer });

    const error = await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Feature",
      title: "Checkout v2",
    }).catch((caught: unknown) => caught);

    expect(creates(fake.requests)).toHaveLength(1);
    expect(error).toBeInstanceOf(Error);
    if (outcome === "no") {
      expect(error).not.toHaveProperty("mayHaveStarted");
      expect((error as Error).message).toMatch(/^Azure DevOps (refused to create|requires) /);
    } else {
      expect(error).toMatchObject({ mayHaveStarted: true });
      expect((error as Error).message).toContain("may have created");
    }
  });

  it("asks the broker not to follow a redirect on the create, and only there", async () => {
    stubAzure();
    const http = vi.spyOn(ajour, "http");

    await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Product Backlog Item",
      title: "Card form",
      parentSourceId: `${ORGANIZATION_URL}/Mercury/_workitems/edit/7`,
    });

    expect(http.mock.calls.map(([request]) => [request.method, "redirect" in request ? request.redirect : "follow"])).toEqual([
      ["GET", "follow"],
      ["POST", "manual"],
    ]);
  });

  it("returns the created item when the rest of the answer can't be read, under the project it asked for", async () => {
    // A lone surrogate can't be put in an address.
    stubAzure({ answer: () => json(createdItem(42, { "System.TeamProject": "Merc\ud800ury" })) });

    const result = await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Feature",
      title: "Checkout v2",
    });

    expect(result).toEqual({
      sourceId: `${ORGANIZATION_URL}/Mercury/_workitems/edit/42`,
      externalId: "42",
      url: `${ORGANIZATION_URL}/Mercury/_workitems/edit/42`,
      missing: [expect.stringMatching(/^Ajour couldn't read all of Azure DevOps's answer for #42, so its address uses Mercury\. /)],
    });
  });

  it("returns the created item under the project it asked for when Azure DevOps's address is longer than a sourceId may be", async () => {
    // 64 characters, Azure DevOps's longest project name, each nine once encoded.
    stubAzure({ answer: () => json(createdItem(42, { "System.TeamProject": "\u6c34".repeat(64) })) });

    const result = await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Feature",
      title: "Checkout v2",
    });

    expect(result).toEqual({
      sourceId: `${ORGANIZATION_URL}/Mercury/_workitems/edit/42`,
      externalId: "42",
      url: `${ORGANIZATION_URL}/Mercury/_workitems/edit/42`,
      missing: [
        "Azure DevOps's address for #42 is longer than the 400 characters Ajour keeps, so its address uses Mercury. Check #42 in Azure DevOps.",
      ],
    });
  });

  it("returns the created item when the answer's relations aren't a list, with the parent link unconfirmed", async () => {
    stubAzure({ answer: () => json({ id: 42, fields: { "System.TeamProject": "Mercury" }, relations: {} }) });

    const result = await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Product Backlog Item",
      title: "Card form",
      parentSourceId: `${ORGANIZATION_URL}/Mercury/_workitems/edit/7`,
    });

    expect(result).toMatchObject({
      externalId: "42",
      missing: [
        "It may not be a child of #7: Azure DevOps's answer doesn't show the parent link. Check #42 in Azure DevOps.",
      ],
      parentLinked: false,
    });
  });

  it("reports a parent link the answer doesn't show, rather than hiding it", async () => {
    stubAzure({ answer: () => json(createdItem(42, { "System.Title": "Card form" })) });

    const result = await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Product Backlog Item",
      title: "Card form",
      parentSourceId: `${ORGANIZATION_URL}/Mercury/_workitems/edit/7`,
    });

    expect(result.missing).toEqual([
      "It may not be a child of #7: Azure DevOps's answer doesn't show the parent link. Check #42 in Azure DevOps.",
    ]);
    expect(result.parentLinked).toBe(false);
  });

  it("creates nothing when the parent can't be read", async () => {
    const fake = stubAzure();

    const error = await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Task",
      title: "Card number field",
      parentSourceId: `${ORGANIZATION_URL}/Mercury/_workitems/edit/99`,
    }).catch((caught: unknown) => caught);

    expect((error as Error).message).toMatch(/^Azure DevOps couldn't read the parent #99, so it created nothing\./);
    expect(error).not.toHaveProperty("mayHaveStarted");
    expect(creates(fake.requests)).toEqual([]);
  });

  it("creates nothing without Create work items, and the broker refuses the create's endpoint without it", async () => {
    const withoutCreate = ["readBacklog", "editWorkItems"];
    const fake = stubAzure({ access: withoutCreate });

    const error = await createItem(pluginConnection({}, { access: withoutCreate }), {
      sourceProject: "Mercury",
      itemType: "Feature",
      title: "Checkout v2",
    }).catch((caught: unknown) => caught);

    expect((error as Error).message).toContain("Turn on Create work items (createWorkItems) for this connection");
    expect(error).not.toHaveProperty("mayHaveStarted");
    expect(fake.requests).toEqual([]);

    await expect(
      ajour.http({
        connectionId: "connection-1",
        method: "POST",
        path: "/Mercury/_apis/wit/workitems/$Feature",
        headers: { Accept: "application/json" },
      }),
    ).rejects.toMatchObject({ code: "refused" });
  });

  it("needs a work item type", async () => {
    const fake = stubAzure();

    const error = await createItem(pluginConnection(), { sourceProject: "Mercury", title: "Checkout v2" }).catch(
      (caught: unknown) => caught,
    );

    expect((error as Error).message).toContain("Azure DevOps needs a work item type");
    expect(error).not.toHaveProperty("mayHaveStarted");
    expect(fake.requests).toEqual([]);
  });
});
