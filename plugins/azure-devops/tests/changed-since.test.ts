import { afterEach, describe, expect, it, vi } from "vitest";
import type { RecordedHttpRequest } from "@ajour/plugin-sdk/testing";
import * as plugin from "../src/plugin.ts";
import { ALL_ACCESS, installAjour, ORGANIZATION_URL, pluginConnection } from "./support/azure-ajour.ts";
import { createAzureFixture, PROJECT, type AzureFixture } from "./support/azure-fixture.ts";

/*
 * Changed since (les-cabochons/ajour#1073): a check lists only the work items
 * changed at or after a time, with WIQL on System.ChangedDate, and reads
 * nothing about the items that didn't change.
 */

const SOURCE = (id: number) => `${ORGANIZATION_URL}/${PROJECT}/_workitems/edit/${id}`;
const SINCE = "2026-10-21T00:00:00.000Z";

let fixture: AzureFixture;

/** The fixture service, whose WIQL answers only `changed` when the query asks for changed items. */
function install(changed: number[] = [7]) {
  fixture = createAzureFixture(ORGANIZATION_URL);
  return installAjour(
    (request: RecordedHttpRequest) => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(request.query ?? {})) query.append(key, String(value));
      if (request.path.endsWith("/_apis/wit/wiql") && request.bodyText?.includes("System.ChangedDate] >=")) {
        // WIQL answers at most `$top` items, as the service does.
        const top = Number(query.get("$top") ?? changed.length);
        return { status: 200, json: { workItems: changed.slice(0, top).map((id) => ({ id })) } };
      }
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

const connection = () => pluginConnection({ originalEstimateFieldName: "Original Estimate" }, { access: [...ALL_ACCESS] });

/** Both tracked items are settled, so a full sync reads both one's comments. */
const tracked = [
  { localWorkItemId: "local-42", sourceId: SOURCE(42), commentsSince: "2026-10-20T00:00:00Z" },
  { localWorkItemId: "local-7", sourceId: SOURCE(7), commentsSince: "2026-10-20T00:00:00Z" },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a changed-since sync", () => {
  it("asks WIQL for the items changed since the time, to the second, in the connection's scope", async () => {
    const fake = install();

    await plugin.syncConnection!(connection(), [], { changedSince: SINCE });

    const wiql = fake.requests.find((request) => request.path.endsWith("/_apis/wit/wiql"))!;
    // One item more than a sync reads, to tell a list that was cut off.
    expect(wiql.query).toMatchObject({ $top: 201, timePrecision: true, "api-version": "7.1" });
    const text = JSON.parse(wiql.bodyText!).query as string;
    expect(text).toContain(`[System.ChangedDate] >= '${SINCE}'`);
    expect(text).toContain("[System.AssignedTo] = @Me");
  });

  it("answers the changed items, done ones included, and reads nothing of the items that didn't change", async () => {
    const fake = install();

    const result = await plugin.syncConnection!(connection(), tracked, { changedSince: SINCE });

    expect(result.items.map((item) => [item.sourceId, item.stateDone])).toEqual([[SOURCE(7), true]]);
    expect(result.commentFacts).toMatchObject([{ localWorkItemId: "local-7" }]);
    const touched = fake.requests.flatMap((request) => {
      const body = request.bodyText ? (JSON.parse(request.bodyText) as { ids?: number[] }) : {};
      return [request.path, ...(body.ids ?? []).map(String)];
    });
    expect(touched.some((entry) => entry.includes("42"))).toBe(false);
  });

  it("uploads estimates and reads comments only for the items that changed, not for a parent read for context", async () => {
    // Task 42 changed; its parent, 40, didn't, and has an estimate waiting.
    const fake = install([42]);
    fixture.items.get(40)!.fields["System.WorkItemType"] = "Task";
    const parent = {
      localWorkItemId: "local-40",
      sourceId: SOURCE(40),
      originalEstimateHours: 6,
      estimateSync: { originalEstimateHours: { baselineValue: null, remoteValue: null } },
      commentsSince: "2026-10-20T00:00:00Z",
    };

    const result = await plugin.syncConnection!(connection(), [parent], { changedSince: SINCE });

    // Since ajour#364, the parent comes as a context item.
    expect((result.contextItems ?? []).map((item) => item.sourceId)).toContain(SOURCE(40));
    expect(result.workItemUpdates).toEqual([]);
    expect(fake.requests.filter((request) => request.method === "PATCH")).toEqual([]);
    expect(fake.requests.filter((request) => request.path.includes("/40/comments"))).toEqual([]);
  });

  it("fails rather than answer part of the list when more items changed than WIQL answers at once", async () => {
    install(Array.from({ length: 250 }, (_, index) => 1000 + index));

    await expect(plugin.syncConnection!(connection(), tracked, { changedSince: SINCE })).rejects.toThrow(
      /More than 200 work items changed/,
    );
  });

  it("answers a check with exactly as many changed items as WIQL answers at once", async () => {
    install(Array.from({ length: 200 }, (_, index) => (index === 0 ? 7 : 1000 + index)));

    const result = await plugin.syncConnection!(connection(), tracked, { changedSince: SINCE });

    expect(result.items.map((item) => item.sourceId)).toContain(SOURCE(7));
  });

  it("keeps a full sync as it was: the whole query, and every settled item's comments", async () => {
    const fake = install();

    const result = await plugin.syncConnection!(connection(), tracked);

    const wiql = fake.requests.find((request) => request.path.endsWith("/_apis/wit/wiql"))!;
    expect(JSON.parse(wiql.bodyText!).query).not.toContain("System.ChangedDate] >=");
    expect(wiql.query).not.toHaveProperty("timePrecision");
    expect(result.commentFacts.map((entry) => entry.localWorkItemId).sort()).toEqual(["local-42", "local-7"]);
  });
});
