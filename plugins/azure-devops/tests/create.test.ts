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
        json({ message: "TF401347: Invalid tree name given for work item -1, field 'System.AreaPath'." }, 400),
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

  it.each([
    ["a 5xx", () => json({ message: "Internal error" }, 503)],
    ["a timeout", () => json({ message: "Timed out" }, 408)],
    ["an answer that isn't JSON", () => ({ status: 200, headers: {}, body: "<html>" })],
    ["a null answer", () => json(null)],
    ["an answer without the new id", () => json({ fields: { "System.Title": "Checkout v2" } })],
  ])("says the item may have been created after %s", async (_name, answer) => {
    stubAzure({ answer });

    const error = await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Feature",
      title: "Checkout v2",
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ mayHaveStarted: true });
  });

  it("says the item may have been created when the connection drops during the create", async () => {
    installAjour((request) => {
      if (request.method === "POST") {
        throw Object.assign(new Error("socket hang up"), { name: "AjourRequestError", code: "network" });
      }
      return json(PARENT);
    });

    const error = await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Feature",
      title: "Checkout v2",
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ mayHaveStarted: true });
  });

  it("says the item may have been created when the broker drops the create's answer past a limit", async () => {
    // The broker answers `limit` before sending, and after it too: for an
    // answer over its size limit, or one it couldn't check for secrets.
    installAjour((request) => {
      if (request.method === "POST") {
        throw Object.assign(new Error("The service's answer is larger than 8 MB."), {
          name: "AjourRequestError",
          code: "limit",
        });
      }
      return json(PARENT);
    });

    const error = await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Feature",
      title: "Checkout v2",
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ mayHaveStarted: true });
    expect((error as Error).message).toContain("may have created the Feature");
  });

  it("says nothing was created when the broker refused to send the create", async () => {
    installAjour((request) => {
      if (request.method === "POST") {
        throw Object.assign(new Error("Turn the plugin on to reach the network."), {
          name: "AjourRequestError",
          code: "refused",
        });
      }
      return json(PARENT);
    });

    const error = await createItem(pluginConnection(), {
      sourceProject: "Mercury",
      itemType: "Feature",
      title: "Checkout v2",
    }).catch((caught: unknown) => caught);

    expect((error as Error).message).toContain("Ajour didn't send the create to Azure DevOps.");
    expect(error).not.toHaveProperty("mayHaveStarted");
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
  });

  it("creates nothing when the parent can't be read", async () => {
    const fake = stubAzure();

    await expect(
      createItem(pluginConnection(), {
        sourceProject: "Mercury",
        itemType: "Task",
        title: "Card number field",
        parentSourceId: `${ORGANIZATION_URL}/Mercury/_workitems/edit/99`,
      }),
    ).rejects.toThrow("Azure DevOps couldn't read the parent #99, so it created nothing.");
    expect(creates(fake.requests)).toEqual([]);
  });

  it("creates nothing without Create work items, and the broker refuses the create's endpoint without it", async () => {
    const withoutCreate = ["readBacklog", "editWorkItems"];
    const fake = stubAzure({ access: withoutCreate });

    await expect(
      createItem(pluginConnection({}, { access: withoutCreate }), {
        sourceProject: "Mercury",
        itemType: "Feature",
        title: "Checkout v2",
      }),
    ).rejects.toThrow("Turn on Create work items (createWorkItems) for this connection");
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

    await expect(
      createItem(pluginConnection(), { sourceProject: "Mercury", title: "Checkout v2" }),
    ).rejects.toThrow("Azure DevOps needs a work item type");
    expect(fake.requests).toEqual([]);
  });
});
