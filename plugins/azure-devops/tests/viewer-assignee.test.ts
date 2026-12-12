import { afterEach, describe, expect, it, vi } from "vitest";
import type { RecordedHttpRequest } from "@ajour/plugin-sdk/testing";
import * as plugin from "../src/plugin.ts";
import {
  ALL_ACCESS,
  installAjour,
  ORGANIZATION_URL,
  pluginConnection,
} from "./support/azure-ajour.ts";
import { createAzureFixture } from "./support/azure-fixture.ts";

/*
 * The user as an assignee (les-cabochons/ajour#1079): a full sync names the
 * token's account by the uniqueName `System.AssignedTo` uses, so Ajour's
 * process profiles can tell the user's items from someone else's.
 */

function install({ connectionDataFails = false } = {}) {
  const fixture = createAzureFixture(ORGANIZATION_URL);
  return installAjour(
    (request: RecordedHttpRequest) => {
      if (connectionDataFails && request.path === "/_apis/connectionData") {
        return { status: 500, json: { message: "Unavailable" } };
      }
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(request.query ?? {}))
        query.append(key, String(value));
      return fixture.answer({
        method: request.method,
        path: request.path,
        query,
        ...(request.bodyText !== undefined ? { body: request.bodyText } : {}),
        identities: request.host === "identities",
      });
    },
    { access: ALL_ACCESS },
  );
}

const connection = () => pluginConnection({}, { access: [...ALL_ACCESS] });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the user as an assignee", () => {
  it("is named on a full sync, in the id space of each item's assignee", async () => {
    install();

    const result = await plugin.syncConnection!(connection(), []);

    expect(result.viewerAssignee).toEqual({
      id: "ada@contoso.com",
      displayName: "Ada Lovelace",
      email: "ada@contoso.com",
    });
  });

  it("shares its one connectionData read with the comments of settled items", async () => {
    const fake = install();

    const result = await plugin.syncConnection!(connection(), [
      {
        localWorkItemId: "settled",
        sourceId: `${ORGANIZATION_URL}/Contoso%20Portal/_workitems/edit/42`,
        commentsSince: "2026-10-18T10:00:00.000Z",
      },
    ]);

    expect(result.viewer).toBeDefined();
    expect(result.viewerAssignee?.id).toBe("ada@contoso.com");
    expect(
      fake.requests.filter(
        (request) => request.path === "/_apis/connectionData",
      ),
    ).toHaveLength(1);
  });

  it("is left out of a check and a one-item sync, which read no more than they need", async () => {
    const fake = install();

    const check = await plugin.syncConnection!(connection(), [], {
      changedSince: "2026-10-21T00:00:00.000Z",
    });
    const one = await plugin.syncConnection!(connection(), [], {
      sourceIds: [`${ORGANIZATION_URL}/Contoso%20Portal/_workitems/edit/42`],
    });

    expect(check.viewerAssignee).toBeUndefined();
    expect(one.viewerAssignee).toBeUndefined();
    expect(
      fake.requests.filter(
        (request) => request.path === "/_apis/connectionData",
      ),
    ).toEqual([]);
  });

  it("is left out when Azure DevOps doesn't name the account, and the sync goes on", async () => {
    install({ connectionDataFails: true });

    const result = await plugin.syncConnection!(connection(), []);

    expect(result.viewerAssignee).toBeUndefined();
    expect(result.items.length).toBeGreaterThan(0);
  });
});
