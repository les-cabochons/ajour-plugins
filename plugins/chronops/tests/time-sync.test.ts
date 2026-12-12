import type { TimeSyncChange, TimeSyncEntryValues, TimeSyncRequest } from "@ajour/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeMinehunter } from "../contract/fake-minehunter.mjs";
import { syncTimeEntries } from "../src/plugin.ts";
import { answer, connection, createFakeAjour, forwardTo, requestError, type Responder } from "./fake-ajour.ts";

// Thursday November 12, 2026, 13:00 in Toronto, which is UTC-5 then.
const NOW = "2026-11-12T18:00:00.000Z";
const ZONE = "America/Toronto";
/** The window Ajour sends: the current week and the 4 before it. */
const WINDOW = { from: "2026-10-12", to: "2026-11-12", timeZone: ZONE };
const OWNER = "marie.tremblay@example.com";
const MISSING_ID = "7d3c5bb4-0000-4000-8000-000000000000";

/** A Time Entry as the fake MineHunter takes it, without minutes. */
interface FakeEntry {
  id: string;
  ownerEmail: string;
  workdayProject: string;
  task: string;
  description: string;
  startedAt: string;
  endedAt: string | null;
  source: string;
  workItem: null;
  clientRef: string | null;
  updatedAt: string;
}

/** Ajour's values for an entry, Tuesday's 90 minutes on a support ticket unless overridden. */
function values(overrides: Partial<TimeSyncEntryValues> = {}): TimeSyncEntryValues {
  return {
    localDate: "2026-11-10",
    minutes: 90,
    running: false,
    projectRemoteId: "ACME-SUP",
    taskName: "Billet #101 - Login",
    taskRemoteId: "1001",
    ...overrides,
  };
}

function upsert(syncKey: string, entryValues: TimeSyncEntryValues, extra: Partial<TimeSyncChange> = {}): TimeSyncChange {
  return { kind: "upsert", syncKey, values: entryValues, ...extra } as TimeSyncChange;
}

let lastId = 0;
/** A Time Entry ChronOps already holds, finished, made by Ajour unless overridden. */
function held(overrides: Partial<FakeEntry> & { startedAt: string; minutes?: number }): FakeEntry {
  const { minutes = 90, ...entry } = overrides;
  lastId += 1;
  return {
    id: `00000000-0000-4000-8000-${String(lastId).padStart(12, "0")}`,
    ownerEmail: OWNER,
    workdayProject: "ACME-SUP",
    task: "Billet #101 - Login",
    description: "Private words",
    endedAt: new Date(Date.parse(entry.startedAt) + minutes * 60_000).toISOString(),
    source: "ajour",
    workItem: null,
    clientRef: null,
    updatedAt: "2026-11-10T20:00:00.000Z",
    ...entry,
  };
}

let fake: Awaited<ReturnType<typeof startFakeMinehunter>> | undefined;

/** Starts a fake MineHunter with a read-write token and installs a test `ajour` that forwards to it. */
async function withFake(options: Parameters<typeof startFakeMinehunter>[0] = {}, wrap?: (forward: Responder) => Responder) {
  fake = await startFakeMinehunter({ port: 0, scope: "read-write", ...options });
  const forward = forwardTo(fake.url);
  const ajour = createFakeAjour(wrap ? wrap(forward) : forward);
  vi.stubGlobal("ajour", ajour);
  return { ajour, fake };
}

function request(changes: TimeSyncChange[]): TimeSyncRequest {
  return { ...WINDOW, changes };
}

beforeEach(() => {
  // Only Date is fake, so the fake server, fetch and the pacer's waits keep real timers.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
});

afterEach(async () => {
  await fake?.close();
  fake = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const JSON_HEADERS = { "x-chronops-source": "ajour", "content-type": "application/json" };

describe("syncTimeEntries creates", () => {
  it("an entry with the sync key as its client reference, at 09:00 on its day where the user is", async () => {
    const { ajour, fake } = await withFake();
    const result = await syncTimeEntries(connection, request([upsert("key-1", values())]));

    const [stored] = fake.entries();
    const entry = {
      remoteId: stored!.id,
      clientRef: "key-1",
      localDate: "2026-11-10",
      minutes: 90,
      running: false,
      projectRemoteId: "ACME-SUP",
      taskName: "Billet #101 - Login",
      note: "",
      updatedAt: NOW,
    };
    expect(result).toEqual({ results: [{ syncKey: "key-1", status: "synced", entry }], entries: [entry], cursor: expect.any(String) });
    expect(ajour.requests).toEqual([
      {
        method: "POST",
        path: "/integration/entries",
        headers: JSON_HEADERS,
        body: { workdayProject: "ACME-SUP", task: "Billet #101 - Login", startedAt: "2026-11-10T14:00:00.000Z", minutes: 90, clientRef: "key-1" },
      },
      {
        method: "GET",
        path: "/integration/entries",
        // Midnight in Toronto on the first day, EDT, to midnight after the last, EST.
        query: { from: "2026-10-12T04:00:00.000Z", to: "2026-11-13T05:00:00.000Z" },
        headers: { "x-chronops-source": "ajour" },
      },
    ]);
  });

  it("an entry that starts now, less a minute, when 09:00 on its day is still to come", async () => {
    vi.setSystemTime(new Date("2026-11-12T12:30:00.000Z")); // 07:30 in Toronto
    const { ajour } = await withFake();
    const result = await syncTimeEntries(connection, request([upsert("key-1", values({ localDate: "2026-11-12", minutes: 20 }))]));

    expect(ajour.requests[0]?.body).toMatchObject({ startedAt: "2026-11-12T12:29:00.000Z", minutes: 20 });
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { localDate: "2026-11-12", minutes: 20 } });
  });

  it("nothing twice: a retry with the same client reference adopts the entry the lost answer created", async () => {
    const { ajour, fake } = await withFake();
    const first = await syncTimeEntries(connection, request([upsert("key-1", values())]));
    const retry = await syncTimeEntries(connection, request([upsert("key-1", values())]));

    expect(fake.entries()).toHaveLength(1);
    expect(retry.results).toEqual(first.results);
    // The retry's POST finds the entry as Ajour wants it, so no edit follows.
    expect(ajour.requests.slice(2).map((sent) => sent.method)).toEqual(["POST", "GET"]);
  });

  it("brings the entry ChronOps already holds under the key to Ajour's values, on the first round after the switch goes on", async () => {
    const earlier = held({
      clientRef: "key-1",
      workdayProject: "GLOBEX-INT",
      task: "Old name",
      startedAt: "2026-11-09T15:12:00.000Z",
      minutes: 45,
    });
    const { ajour, fake } = await withFake({ entries: [earlier] });
    const result = await syncTimeEntries(connection, request([upsert("key-1", values())]));

    expect(ajour.requests[1]).toEqual({
      method: "PATCH",
      path: `/integration/entries/${earlier.id}`,
      headers: JSON_HEADERS,
      body: { workdayProject: "ACME-SUP", task: "Billet #101 - Login", minutes: 90, startedAt: "2026-11-10T14:00:00.000Z" },
    });
    expect(result.results[0]).toEqual({
      syncKey: "key-1",
      status: "synced",
      entry: {
        remoteId: earlier.id,
        clientRef: "key-1",
        localDate: "2026-11-10",
        minutes: 90,
        running: false,
        projectRemoteId: "ACME-SUP",
        taskName: "Billet #101 - Login",
        // Ajour sent no note, so ChronOps keeps the description.
        note: "Private words",
        updatedAt: NOW,
      },
    });
    expect(fake.entries()).toHaveLength(1);
  });
});

// With Send notes on, Ajour's note is the ChronOps description
// (les-cabochons/ajour#1101). A note Ajour leaves out keeps the description.
describe("syncTimeEntries syncs the note as the description", () => {
  it("sends the note on a create, and answers the description as the note", async () => {
    const { ajour, fake } = await withFake();
    const result = await syncTimeEntries(connection, request([upsert("key-1", values({ note: "Fixed the login redirect" }))]));

    expect(ajour.requests[0]?.body).toEqual({
      workdayProject: "ACME-SUP",
      task: "Billet #101 - Login",
      description: "Fixed the login redirect",
      startedAt: "2026-11-10T14:00:00.000Z",
      minutes: 90,
      clientRef: "key-1",
    });
    expect(fake.entries()[0]).toMatchObject({ description: "Fixed the login redirect" });
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { note: "Fixed the login redirect" } });
  });

  it("sends the note on a timer start", async () => {
    const { ajour, fake } = await withFake();
    const countingSince = "2026-11-12T17:56:00.000Z";
    const running = values({ localDate: "2026-11-12", minutes: 4, running: true, countingSince, note: "Pairing on the export" });
    const result = await syncTimeEntries(connection, request([upsert("key-1", running)]));

    expect(ajour.requests[0]).toMatchObject({
      method: "POST",
      path: "/integration/entries/timer/start",
      body: { workdayProject: "ACME-SUP", task: "Billet #101 - Login", description: "Pairing on the export", clientRef: "key-1", startedAt: countingSince },
    });
    expect(fake.entries()[0]).toMatchObject({ endedAt: null, description: "Pairing on the export" });
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { running: true, note: "Pairing on the export" } });
  });

  it("edits the description when the note changed since the values both sides agreed on, and clears it for an empty note", async () => {
    const entry = held({ clientRef: "key-1", startedAt: "2026-11-10T15:17:00.000Z" });
    const { ajour, fake } = await withFake({ entries: [entry] });
    const edit = upsert("key-1", values({ note: "Login redirect, with tests" }), { remoteId: entry.id, agreed: values({ note: "Private words" }) });
    const result = await syncTimeEntries(connection, request([edit]));

    expect(ajour.requests[0]).toMatchObject({ method: "PATCH", body: { description: "Login redirect, with tests" } });
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { minutes: 90, note: "Login redirect, with tests" } });

    const cleared = upsert("key-1", values({ note: "" }), { remoteId: entry.id, agreed: values({ note: "Login redirect, with tests" }) });
    await syncTimeEntries(connection, request([cleared]));
    expect(ajour.requests[2]).toMatchObject({ method: "PATCH", body: { description: "" } });
    expect(fake.entries()[0]).toMatchObject({ description: "" });
  });

  it("edits no description when the note is the agreed one", async () => {
    const entry = held({ clientRef: "key-1", startedAt: "2026-11-10T15:17:00.000Z" });
    const { ajour } = await withFake({ entries: [entry] });
    const edit = upsert("key-1", values({ minutes: 120, note: "Private words" }), { remoteId: entry.id, agreed: values({ note: "Private words" }) });
    await syncTimeEntries(connection, request([edit]));

    expect(ajour.requests[0]).toMatchObject({ method: "PATCH", body: { minutes: 120 } });
    expect(ajour.requests[0]?.body).not.toHaveProperty("description");
  });

  it("sends the note on an edit when the agreed values hold none, as on the first round after Send notes goes on", async () => {
    const entry = held({ clientRef: "key-1", startedAt: "2026-11-10T15:17:00.000Z", description: "" });
    const { ajour, fake } = await withFake({ entries: [entry] });
    const edit = upsert("key-1", values({ note: "Written in Ajour" }), { remoteId: entry.id, agreed: values() });
    await syncTimeEntries(connection, request([edit]));

    expect(ajour.requests[0]).toMatchObject({ method: "PATCH", body: { description: "Written in Ajour" } });
    expect(fake.entries()[0]).toMatchObject({ description: "Written in Ajour" });
  });

  it("edits the running entry's description", async () => {
    const countingSince = "2026-11-12T16:00:00.000Z";
    const timer = held({ clientRef: "key-1", startedAt: countingSince, endedAt: null, description: "" });
    const { ajour, fake } = await withFake({ entries: [timer] });
    const running = { localDate: "2026-11-12", minutes: 120, running: true, countingSince };
    const edit = upsert("key-1", values({ ...running, note: "Now on the export" }), { remoteId: timer.id, agreed: values({ ...running, note: "" }) });
    await syncTimeEntries(connection, request([edit]));

    expect(ajour.requests[0]).toMatchObject({ method: "PATCH", body: { description: "Now on the export" } });
    expect(fake.entries()[0]).toMatchObject({ endedAt: null, description: "Now on the export" });
  });

  it("refuses a note over ChronOps' 1,000 characters without a request, and counts characters as ChronOps does", async () => {
    const { ajour, fake } = await withFake();
    const result = await syncTimeEntries(
      connection,
      request([
        upsert("key-1", values({ note: "x".repeat(1001) })),
        upsert("key-2", values({ localDate: "2026-11-12", minutes: 4, running: true, countingSince: "2026-11-12T17:56:00.000Z", note: "x".repeat(1001) })),
        // 1,000 characters of two UTF-16 units each: ChronOps counts characters, so it takes them.
        upsert("key-3", values({ note: "😀".repeat(1000) })),
      ]),
    );

    const message = "ChronOps takes a description of at most 1,000 characters.";
    expect(result.results).toMatchObject([
      { syncKey: "key-1", status: "refused", message },
      { syncKey: "key-2", status: "refused", message },
      { syncKey: "key-3", status: "synced" },
    ]);
    expect(ajour.requests.map((sent) => sent.method)).toEqual(["POST", "GET"]);
    expect(fake.entries()).toHaveLength(1);
  });

  it("leaves the description alone when Ajour sends no note, on an edit and on a stop", async () => {
    const entry = held({ clientRef: "key-1", startedAt: "2026-11-10T15:17:00.000Z" });
    const timer = held({ clientRef: "key-2", startedAt: "2026-11-12T16:00:00.000Z", endedAt: null, description: "Timer words" });
    const { ajour, fake } = await withFake({ entries: [entry, timer] });
    const edit = upsert("key-1", values({ minutes: 60 }), { remoteId: entry.id, agreed: values({ note: "Private words" }) });
    const today = { localDate: "2026-11-12" };
    const stop = upsert("key-2", values({ ...today, minutes: 120 }), {
      remoteId: timer.id,
      agreed: values({ ...today, minutes: 119, running: true, countingSince: "2026-11-12T16:00:00.000Z" }),
    });
    const result = await syncTimeEntries(connection, request([edit, stop]));

    expect(ajour.requests.map((sent) => sent.body).filter((body) => body !== undefined && "description" in (body as object))).toEqual([]);
    expect(fake.entries().map((stored) => stored.description).sort()).toEqual(["Private words", "Timer words"]);
    expect(result.results).toMatchObject([{ entry: { note: "Private words" } }, { entry: { note: "Timer words" } }]);
  });

  it("keeps the description through a Continue when Ajour sends no note, as before the round that would read it", async () => {
    // Continue deletes the saved entry and starts a timer in its place, so the
    // timer must carry the description the deleted entry held.
    const saved = held({ clientRef: "key-1", startedAt: "2026-11-12T14:00:00.000Z", minutes: 30, description: "Written in ChronOps" });
    const { ajour, fake } = await withFake({ entries: [saved] });
    const countingSince = "2026-11-12T17:30:00.000Z";
    const change = upsert("key-1", values({ localDate: "2026-11-12", minutes: 30, running: true, countingSince }), {
      remoteId: saved.id,
      agreed: values({ localDate: "2026-11-12", minutes: 30 }),
    });
    const result = await syncTimeEntries(connection, request([change]));

    expect(ajour.requests.find((sent) => sent.path === "/integration/entries/timer/start")?.body).toMatchObject({
      description: "Written in ChronOps",
    });
    expect(fake.entries()).toMatchObject([{ endedAt: null, clientRef: "key-1", description: "Written in ChronOps" }]);
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { running: true, note: "Written in ChronOps" } });
  });

  describe("when a Continue's timer start fails after its delete", () => {
    const startPath = "/integration/entries/timer/start";
    const countingSince = "2026-11-12T17:30:00.000Z";
    /** This morning's 30 minutes, which Ajour now runs again without a note. */
    const continued = (remoteId: string, note?: string) =>
      upsert("key-1", values({ localDate: "2026-11-12", minutes: 30, running: true, countingSince, ...(note === undefined ? {} : { note }) }), {
        remoteId,
        agreed: values({ localDate: "2026-11-12", minutes: 30, ...(note === undefined ? {} : { note }) }),
      });

    it("puts the saved entry back as it was, so the retry starts the timer with its description", async () => {
      const saved = held({ clientRef: "key-1", startedAt: "2026-11-12T14:00:00.000Z", minutes: 30, description: "Written in ChronOps" });
      let startFails = true;
      const { fake } = await withFake({ entries: [saved] }, (forward) => (sent) =>
        sent.path === startPath && startFails ? answer(503, { error: "unavailable" })(sent) : forward(sent),
      );
      const first = await syncTimeEntries(connection, request([continued(saved.id)]));

      expect(first.results).toEqual([{ syncKey: "key-1", status: "failed", message: "ChronOps answered HTTP 503. Ajour tries again." }]);
      expect(fake.entries()).toMatchObject([
        {
          workdayProject: "ACME-SUP",
          task: "Billet #101 - Login",
          description: "Written in ChronOps",
          startedAt: saved.startedAt,
          endedAt: saved.endedAt,
          clientRef: "key-1",
        },
      ]);

      // Ajour sends Continue again with the id it knows, which the restored entry no longer has.
      startFails = false;
      const retry = await syncTimeEntries(connection, request([continued(saved.id)]));

      expect(fake.entries()).toMatchObject([{ endedAt: null, clientRef: "key-1", description: "Written in ChronOps" }]);
      expect(retry.results[0]).toMatchObject({ status: "synced", entry: { running: true, note: "Written in ChronOps" } });
    });

    it("replaces the entry put back when the retry carries a note the user added since", async () => {
      const saved = held({ clientRef: "key-1", startedAt: "2026-11-12T14:00:00.000Z", minutes: 30, description: "Written in ChronOps" });
      let startFails = true;
      const { ajour, fake } = await withFake({ entries: [saved] }, (forward) => (sent) =>
        sent.path === startPath && startFails ? answer(503, { error: "unavailable" })(sent) : forward(sent),
      );
      await syncTimeEntries(connection, request([continued(saved.id)]));
      const [restored] = fake.entries();

      startFails = false;
      ajour.requests.length = 0;
      const retry = await syncTimeEntries(connection, request([continued(saved.id, "Written in Ajour")]));

      const [timer] = fake.entries();
      expect(ajour.requests.map((sent) => [sent.method, sent.path])).toEqual([
        ["GET", "/integration/entries"],
        ["DELETE", `/integration/entries/${restored!.id}`],
        ["POST", startPath],
        ["PATCH", `/integration/entries/${timer!.id}`],
        ["GET", "/integration/entries"],
      ]);
      expect(fake.entries()).toMatchObject([{ endedAt: null, startedAt: countingSince, clientRef: "key-1", description: "Written in Ajour" }]);
      expect(retry.results[0]).toMatchObject({ status: "synced", entry: { remoteId: timer!.id, running: true, note: "Written in Ajour" } });
    });

    it("answers synced when only the start's answer was lost, since putting the entry back finds the timer under the key", async () => {
      const saved = held({ clientRef: "key-1", startedAt: "2026-11-12T14:00:00.000Z", minutes: 30, description: "Written in ChronOps" });
      const { ajour, fake } = await withFake({ entries: [saved] }, (forward) => async (sent) => {
        if (sent.path !== startPath) return forward(sent);
        await forward(sent);
        return answer(503, { error: "unavailable" })(sent);
      });
      const result = await syncTimeEntries(connection, request([continued(saved.id)]));

      const [timer] = fake.entries();
      expect(ajour.requests.map((sent) => [sent.method, sent.path, sent.body])).toEqual([
        ["GET", "/integration/entries", undefined],
        ["DELETE", `/integration/entries/${saved.id}`, undefined],
        ["POST", startPath, expect.objectContaining({ description: "Written in ChronOps", clientRef: "key-1" })],
        ["POST", "/integration/entries", expect.objectContaining({ description: "Written in ChronOps", clientRef: "key-1" })],
        // The timer started now, as the count began more than 10 minutes ago, so its start moves back.
        ["PATCH", `/integration/entries/${timer!.id}`, { startedAt: countingSince }],
        ["GET", "/integration/entries", undefined],
      ]);
      expect(fake.entries()).toMatchObject([{ endedAt: null, startedAt: countingSince, clientRef: "key-1", description: "Written in ChronOps" }]);
      expect(result.results[0]).toMatchObject({
        status: "synced",
        entry: { remoteId: timer!.id, running: true, countingSince, note: "Written in ChronOps" },
      });
    });

    it("puts nothing back when the timer started and only the PATCH after it failed, and the retry brings that timer to Ajour's values", async () => {
      const saved = held({ clientRef: "key-1", startedAt: "2026-11-12T14:00:00.000Z", minutes: 30, description: "Written in ChronOps" });
      let patchFails = true;
      const { ajour, fake } = await withFake({ entries: [saved] }, (forward) => (sent) =>
        sent.method === "PATCH" && patchFails ? answer(503, { error: "unavailable" })(sent) : forward(sent),
      );
      const first = await syncTimeEntries(connection, request([continued(saved.id)]));

      const [timer] = fake.entries();
      expect(ajour.requests.map((sent) => [sent.method, sent.path])).toEqual([
        ["GET", "/integration/entries"],
        ["DELETE", `/integration/entries/${saved.id}`],
        ["POST", startPath],
        ["PATCH", `/integration/entries/${timer!.id}`],
        ["GET", "/integration/entries"],
      ]);
      expect(first.results).toEqual([{ syncKey: "key-1", status: "failed", message: "ChronOps answered HTTP 503. Ajour tries again." }]);
      expect(fake.entries()).toMatchObject([{ endedAt: null, clientRef: "key-1", description: "Written in ChronOps" }]);

      patchFails = false;
      const retry = await syncTimeEntries(connection, request([continued(saved.id)]));

      expect(fake.entries()).toMatchObject([{ id: timer!.id, endedAt: null, startedAt: countingSince, description: "Written in ChronOps" }]);
      expect(retry.results[0]).toMatchObject({ status: "synced", entry: { remoteId: timer!.id, running: true, countingSince } });
    });

    const noAnswer: Responder = () => {
      throw requestError("network");
    };
    it.each([
      ["answers 503", answer(503, { error: "unavailable" })],
      ["gets no answer", noAnswer],
    ] satisfies [string, Responder][])("says the description is lost when putting the entry back fails too: it %s", async (_, restoreAnswer) => {
      const saved = held({ clientRef: "key-1", startedAt: "2026-11-12T14:00:00.000Z", minutes: 30, description: "Written in ChronOps" });
      const { fake } = await withFake({ entries: [saved] }, (forward) => (sent) => {
        if (sent.path === startPath) return answer(503, { error: "unavailable" })(sent);
        return sent.method === "POST" ? restoreAnswer(sent) : forward(sent);
      });
      const result = await syncTimeEntries(connection, request([continued(saved.id)]));

      expect(result.results).toEqual([
        {
          syncKey: "key-1",
          status: "failed",
          message:
            "ChronOps answered HTTP 503. Ajour tries again. The saved entry could not be put back after its delete, so ChronOps lost its description.",
        },
      ]);
      expect(fake.entries()).toEqual([]);
    });

    it("puts the saved entry back when the Continue carries Ajour's note too, and the retry starts with the note", async () => {
      const saved = held({ clientRef: "key-1", startedAt: "2026-11-12T14:00:00.000Z", minutes: 30, description: "Written in ChronOps" });
      let startFails = true;
      const { ajour, fake } = await withFake({ entries: [saved] }, (forward) => (sent) =>
        sent.path === startPath && startFails ? answer(503, { error: "unavailable" })(sent) : forward(sent),
      );
      const first = await syncTimeEntries(connection, request([continued(saved.id, "Written in Ajour")]));

      expect(ajour.requests.map((sent) => [sent.method, sent.path])).toEqual([
        ["GET", "/integration/entries"],
        ["DELETE", `/integration/entries/${saved.id}`],
        ["POST", startPath],
        ["POST", "/integration/entries"],
        ["GET", "/integration/entries"],
      ]);
      expect(first.results).toEqual([{ syncKey: "key-1", status: "failed", message: "ChronOps answered HTTP 503. Ajour tries again." }]);
      // ChronOps keeps the entry between rounds, so the listing never shows it gone.
      expect(fake.entries()).toMatchObject([{ endedAt: saved.endedAt, clientRef: "key-1", description: "Written in ChronOps" }]);

      startFails = false;
      const retry = await syncTimeEntries(connection, request([continued(saved.id, "Written in Ajour")]));

      expect(fake.entries()).toMatchObject([{ endedAt: null, clientRef: "key-1", description: "Written in Ajour" }]);
      expect(retry.results[0]).toMatchObject({ status: "synced", entry: { running: true, note: "Written in Ajour" } });
    });
  });

  it("sends Ajour's note on a Continue that carries one", async () => {
    const saved = held({ clientRef: "key-1", startedAt: "2026-11-12T14:00:00.000Z", minutes: 30, description: "Written in ChronOps" });
    const { ajour, fake } = await withFake({ entries: [saved] });
    const countingSince = "2026-11-12T17:30:00.000Z";
    const change = upsert("key-1", values({ localDate: "2026-11-12", minutes: 30, running: true, countingSince, note: "" }), {
      remoteId: saved.id,
      agreed: values({ localDate: "2026-11-12", minutes: 30, note: "" }),
    });
    await syncTimeEntries(connection, request([change]));

    // The lookup still goes: only the listing knows the id of an entry a failed Continue put back.
    expect(ajour.requests.map((sent) => sent.method)).toEqual(["GET", "DELETE", "POST", "PATCH", "GET"]);
    expect(ajour.requests.find((sent) => sent.path === "/integration/entries/timer/start")?.body).toMatchObject({ description: "" });
    expect(fake.entries()).toMatchObject([{ endedAt: null, description: "" }]);
  });
});

// Continue deletes the saved entry, starts the timer, and puts the entry back
// when the start fails. Each step can fail, and Ajour sends the change again
// next round with the saved entry's old id, perhaps changed, stopped or
// discarded since. Each case ends with a running timer as Ajour has it, the
// saved entry still in ChronOps and the change failed, or a loss the README
// names, and never with a second entry or a timer Ajour doesn't know.
describe("syncTimeEntries continues a saved entry, whichever step fails", () => {
  const startPath = "/integration/entries/timer/start";
  /** Half an hour ago: Ajour counts this morning's 30 minutes from here. */
  const countingSince = "2026-11-12T17:30:00.000Z";
  const today = "2026-11-12";
  const noAnswer: Responder = () => {
    throw requestError("network");
  };

  /** This morning's 30 minutes, which ChronOps holds with a description written there. */
  const savedEntry = () => held({ clientRef: "key-1", startedAt: "2026-11-12T14:00:00.000Z", minutes: 30, description: "Written in ChronOps" });

  /** Ajour runs that entry again, with `overrides` such as a note. */
  const continued = (remoteId: string, overrides: Partial<TimeSyncEntryValues> = {}) =>
    upsert("key-1", values({ localDate: today, minutes: 30, running: true, countingSince, ...overrides }), {
      remoteId,
      agreed: values({ localDate: today, minutes: 30 }),
    });

  /** Answers 503 to the first request `matches` picks, and forwards the rest. */
  function failOnce(matches: (sent: { method: string; path: string }) => boolean, failure: Responder = answer(503, { error: "unavailable" })) {
    let failed = false;
    return (forward: Responder): Responder =>
      (sent) => {
        if (failed || !matches(sent)) return forward(sent);
        failed = true;
        return failure(sent);
      };
  }

  const methods = (requests: { method: string; path: string }[]) => requests.map((sent) => [sent.method, sent.path]);

  describe("the lookup listing", () => {
    it("fails the whole round when it answers an error, before anything changed", async () => {
      const saved = savedEntry();
      const { ajour, fake } = await withFake({ entries: [saved] }, failOnce((sent) => sent.method === "GET"));

      await expect(syncTimeEntries(connection, request([continued(saved.id)]))).rejects.toThrow("ChronOps answered HTTP 503");
      expect(methods(ajour.requests)).toEqual([["GET", "/integration/entries"]]);
      expect(fake.entries()).toMatchObject([{ id: saved.id, description: "Written in ChronOps" }]);
    });

    it("fails the change, and sends nothing more, when it gets no answer", async () => {
      const saved = savedEntry();
      const { ajour, fake } = await withFake({ entries: [saved] }, failOnce((sent) => sent.method === "GET", noAnswer));
      const result = await syncTimeEntries(connection, request([continued(saved.id, { note: "Written in Ajour" })]));

      expect(result.results).toEqual([{ syncKey: "key-1", status: "failed", message: "ChronOps could not be reached. Ajour tries again." }]);
      expect(methods(ajour.requests)).toEqual([
        ["GET", "/integration/entries"],
        ["GET", "/integration/entries"],
      ]);
      expect(fake.entries()).toMatchObject([{ id: saved.id, description: "Written in ChronOps" }]);
    });
  });

  describe("the delete", () => {
    it("keeps the saved entry and starts nothing when it answers an error, and the retry continues", async () => {
      const saved = savedEntry();
      const { ajour, fake } = await withFake({ entries: [saved] }, failOnce((sent) => sent.method === "DELETE"));
      const first = await syncTimeEntries(connection, request([continued(saved.id)]));

      expect(first.results).toEqual([{ syncKey: "key-1", status: "failed", message: "ChronOps answered HTTP 503. Ajour tries again." }]);
      expect(methods(ajour.requests)).toEqual([
        ["GET", "/integration/entries"],
        ["DELETE", `/integration/entries/${saved.id}`],
        ["GET", "/integration/entries"],
      ]);
      expect(fake.entries()).toMatchObject([{ id: saved.id, endedAt: saved.endedAt }]);

      const retry = await syncTimeEntries(connection, request([continued(saved.id)]));
      expect(fake.entries()).toMatchObject([{ endedAt: null, clientRef: "key-1", description: "Written in ChronOps" }]);
      expect(retry.results[0]).toMatchObject({ status: "synced", entry: { running: true, countingSince } });
    });

    it("loses the description when it went through but its answer was lost, as the README says, and the retry starts without one", async () => {
      const saved = savedEntry();
      const { ajour, fake } = await withFake({ entries: [saved] }, (forward) => {
        let lost = false;
        return async (sent) => {
          if (sent.method !== "DELETE" || lost) return forward(sent);
          lost = true;
          await forward(sent);
          return noAnswer(sent);
        };
      });
      const first = await syncTimeEntries(connection, request([continued(saved.id)]));

      expect(first.results).toEqual([{ syncKey: "key-1", status: "failed", message: "ChronOps could not be reached. Ajour tries again." }]);
      expect(methods(ajour.requests)).toEqual([
        ["GET", "/integration/entries"],
        ["DELETE", `/integration/entries/${saved.id}`],
        ["GET", "/integration/entries"],
      ]);

      const retry = await syncTimeEntries(connection, request([continued(saved.id)]));
      expect(fake.entries()).toMatchObject([{ endedAt: null, clientRef: "key-1", description: "" }]);
      expect(retry.results[0]).toMatchObject({ status: "synced", entry: { running: true, note: "" } });
    });

    it("answered 404, as when the entry is already gone, starts the timer and puts nothing back when that start fails", async () => {
      const { ajour, fake } = await withFake({}, failOnce((sent) => sent.path === startPath));
      const first = await syncTimeEntries(connection, request([continued(MISSING_ID, { note: "Written in Ajour" })]));

      expect(first.results).toEqual([{ syncKey: "key-1", status: "failed", message: "ChronOps answered HTTP 503. Ajour tries again." }]);
      expect(methods(ajour.requests)).toEqual([
        ["GET", "/integration/entries"],
        ["DELETE", `/integration/entries/${MISSING_ID}`],
        ["POST", startPath],
        ["GET", "/integration/entries"],
      ]);
      expect(fake.entries()).toEqual([]);

      const retry = await syncTimeEntries(connection, request([continued(MISSING_ID, { note: "Written in Ajour" })]));
      expect(fake.entries()).toMatchObject([{ endedAt: null, clientRef: "key-1", description: "Written in Ajour" }]);
      expect(retry.results[0]).toMatchObject({ status: "synced", entry: { running: true, note: "Written in Ajour" } });
    });
  });

  describe("the timer start", () => {
    it("answered with the timer a lost start left under the key brings that timer to Ajour's values, the note written since included", async () => {
      // An earlier Continue deleted the saved entry and started this timer, then got no answer.
      const timer = held({ clientRef: "key-1", startedAt: "2026-11-12T17:45:00.000Z", endedAt: null, description: "Written in ChronOps" });
      const { ajour, fake } = await withFake({ entries: [timer] });
      const result = await syncTimeEntries(connection, request([continued(MISSING_ID, { note: "Written in Ajour" })]));

      expect(ajour.requests.map((sent) => [sent.method, sent.path, sent.body])).toEqual([
        ["GET", "/integration/entries", undefined],
        ["DELETE", `/integration/entries/${MISSING_ID}`, undefined],
        ["POST", startPath, expect.objectContaining({ clientRef: "key-1" })],
        ["PATCH", `/integration/entries/${timer.id}`, { description: "Written in Ajour", startedAt: countingSince }],
        ["GET", "/integration/entries", undefined],
      ]);
      expect(fake.entries()).toMatchObject([{ id: timer.id, endedAt: null, startedAt: countingSince, description: "Written in Ajour" }]);
      expect(result.results[0]).toMatchObject({ status: "synced", entry: { remoteId: timer.id, running: true, note: "Written in Ajour" } });
    });

    it("answered with a finished entry the listing missed fails the change and keeps that entry, and the retry replaces it", async () => {
      const saved = savedEntry();
      // The first listing misses the entry, as when it was written just after the listing.
      const { fake } = await withFake({ entries: [saved] }, (forward) => {
        let hidden = false;
        return async (sent) => {
          const answered = await forward(sent);
          if (sent.method !== "GET" || hidden) return answered;
          hidden = true;
          return { ...answered, body: JSON.stringify((JSON.parse(answered.body!) as FakeEntry[]).filter((entry) => entry.id !== saved.id)) };
        };
      });
      const first = await syncTimeEntries(connection, request([continued(MISSING_ID)]));

      expect(first.results).toEqual([
        { syncKey: "key-1", status: "failed", message: "ChronOps still held the saved entry, so the timer did not start. Ajour tries again." },
      ]);
      expect(fake.entries()).toMatchObject([{ id: saved.id, endedAt: saved.endedAt, description: "Written in ChronOps" }]);

      const retry = await syncTimeEntries(connection, request([continued(MISSING_ID)]));
      expect(fake.entries()).toMatchObject([{ endedAt: null, clientRef: "key-1", description: "Written in ChronOps" }]);
      expect(retry.results[0]).toMatchObject({ status: "synced", entry: { running: true, note: "Written in ChronOps" } });
    });

    it("refused puts the saved entry back and answers ChronOps' reason", async () => {
      const saved = savedEntry();
      const { ajour, fake } = await withFake(
        { entries: [saved] },
        failOnce((sent) => sent.path === startPath, answer(422, { error: "the project is closed" })),
      );
      const result = await syncTimeEntries(connection, request([continued(saved.id)]));

      expect(result.results).toEqual([{ syncKey: "key-1", status: "refused", message: "ChronOps refused this entry: the project is closed." }]);
      expect(methods(ajour.requests).slice(-2)).toEqual([
        ["POST", "/integration/entries"],
        ["GET", "/integration/entries"],
      ]);
      expect(fake.entries()).toMatchObject([{ endedAt: saved.endedAt, clientRef: "key-1", description: "Written in ChronOps" }]);
    });

    it("the broker did not send puts the saved entry back, since no timer started", async () => {
      const saved = savedEntry();
      const notSent: Responder = () => {
        throw requestError("limit");
      };
      const { fake } = await withFake({ entries: [saved] }, failOnce((sent) => sent.path === startPath, notSent));
      const result = await syncTimeEntries(connection, request([continued(saved.id)]));

      expect(result.results).toEqual([
        { syncKey: "key-1", status: "failed", message: "Ajour sent ChronOps too many requests at once. Ajour tries again." },
      ]);
      expect(fake.entries()).toMatchObject([{ endedAt: saved.endedAt, clientRef: "key-1", description: "Written in ChronOps" }]);
    });

    it("that got no answer sends nothing more, so a timer that did not start loses the description, as the README says", async () => {
      const saved = savedEntry();
      const { ajour, fake } = await withFake({ entries: [saved] }, failOnce((sent) => sent.path === startPath, noAnswer));
      const first = await syncTimeEntries(connection, request([continued(saved.id)]));

      expect(first.results).toEqual([{ syncKey: "key-1", status: "failed", message: "ChronOps could not be reached. Ajour tries again." }]);
      expect(methods(ajour.requests)).toEqual([
        ["GET", "/integration/entries"],
        ["DELETE", `/integration/entries/${saved.id}`],
        ["POST", startPath],
        ["GET", "/integration/entries"],
      ]);

      await syncTimeEntries(connection, request([continued(saved.id)]));
      expect(fake.entries()).toMatchObject([{ endedAt: null, clientRef: "key-1", description: "" }]);
    });
  });

  describe("putting the saved entry back", () => {
    it("fails the change and keeps what the key holds when it finds a finished entry there", async () => {
      const saved = savedEntry();
      const { fake } = await withFake({ entries: [saved] }, (forward) => async (sent) => {
        if (sent.path !== startPath) return forward(sent);
        // Another request wrote a finished entry under the key between the delete and the start.
        await forward({
          method: "POST",
          path: "/integration/entries",
          headers: JSON_HEADERS,
          body: { workdayProject: "ACME-SUP", task: "Billet #101 - Login", description: "Elsewhere", startedAt: "2026-11-12T15:00:00.000Z", minutes: 20, clientRef: "key-1" },
        });
        return answer(503, { error: "unavailable" })(sent);
      });
      const result = await syncTimeEntries(connection, request([continued(saved.id)]));

      expect(result.results).toEqual([{ syncKey: "key-1", status: "failed", message: "ChronOps answered HTTP 503. Ajour tries again." }]);
      expect(fake.entries()).toMatchObject([{ endedAt: expect.any(String), clientRef: "key-1", description: "Elsewhere" }]);
    });

    it("says nothing is lost when it fails on a Continue that carries a note, since the retry sends the note", async () => {
      const saved = savedEntry();
      const { fake } = await withFake({ entries: [saved] }, (forward) => (sent) => {
        if (sent.path === startPath) return answer(503, { error: "unavailable" })(sent);
        return sent.method === "POST" ? answer(503, { error: "unavailable" })(sent) : forward(sent);
      });
      const result = await syncTimeEntries(connection, request([continued(saved.id, { note: "Written in Ajour" })]));

      expect(result.results).toEqual([{ syncKey: "key-1", status: "failed", message: "ChronOps answered HTTP 503. Ajour tries again." }]);
      expect(fake.entries()).toEqual([]);
    });
  });

  describe("what Ajour sends after the saved entry was put back", () => {
    /** A round whose Continue start answers 503, which leaves the saved entry put back under a new id. */
    async function putBack() {
      const saved = savedEntry();
      let startFails = true;
      const { ajour, fake } = await withFake({ entries: [saved] }, (forward) => (sent) =>
        sent.path === startPath && startFails ? answer(503, { error: "unavailable" })(sent) : forward(sent),
      );
      await syncTimeEntries(connection, request([continued(saved.id)]));
      startFails = false;
      const [restored] = fake.entries();
      ajour.requests.length = 0;
      return { ajour, fake, saved, restored: restored! };
    }

    it("a Continue on another task, counting from another minute, starts the timer that way with the description", async () => {
      const { fake, saved } = await putBack();
      const since = "2026-11-12T17:55:00.000Z";
      const retry = await syncTimeEntries(
        connection,
        request([continued(saved.id, { taskName: "Billet #102 - Export CSV", taskRemoteId: "1002", countingSince: since, minutes: 5 })]),
      );

      expect(fake.entries()).toMatchObject([
        { endedAt: null, startedAt: since, task: "Billet #102 - Export CSV", clientRef: "key-1", description: "Written in ChronOps" },
      ]);
      expect(retry.results[0]).toMatchObject({ status: "synced", entry: { running: true, countingSince: since, taskName: "Billet #102 - Export CSV" } });
    });

    it("a stop saves the entry put back with Ajour's minutes and keeps its description", async () => {
      const { ajour, fake, saved, restored } = await putBack();
      // The user stopped the entry before the retry, so Ajour edits the saved entry it still agrees on.
      const stopped = upsert("key-1", values({ localDate: today, minutes: 45 }), { remoteId: saved.id, agreed: values({ localDate: today, minutes: 30 }) });
      const result = await syncTimeEntries(connection, request([stopped]));

      expect(methods(ajour.requests)).toEqual([
        ["PATCH", `/integration/entries/${saved.id}`],
        ["POST", "/integration/entries"],
        ["PATCH", `/integration/entries/${restored.id}`],
        ["GET", "/integration/entries"],
      ]);
      expect(fake.entries()).toMatchObject([{ id: restored.id, startedAt: saved.startedAt, minutes: 45, description: "Written in ChronOps" }]);
      expect(result.results[0]).toMatchObject({ status: "synced", entry: { remoteId: restored.id, running: false, minutes: 45 } });
    });

    it("a discard deletes the entry put back", async () => {
      const { fake, saved } = await putBack();
      const discarded: TimeSyncChange = { kind: "delete", syncKey: "key-1", remoteId: saved.id, agreed: values({ localDate: today, minutes: 30 }) };
      const result = await syncTimeEntries(connection, request([discarded]));

      expect(result.results).toEqual([{ syncKey: "key-1", status: "synced" }]);
      expect(fake.entries()).toEqual([]);
    });
  });

  it("a stop before the retry stops by id the timer a Continue left running when only its PATCH failed", async () => {
    const saved = savedEntry();
    const { fake } = await withFake({ entries: [saved] }, failOnce((sent) => sent.method === "PATCH"));
    await syncTimeEntries(connection, request([continued(saved.id)]));
    const [timer] = fake.entries();

    const stopped = upsert("key-1", values({ localDate: today, minutes: 45 }), { remoteId: saved.id, agreed: values({ localDate: today, minutes: 30 }) });
    const result = await syncTimeEntries(connection, request([stopped]));

    expect(fake.entries()).toMatchObject([{ id: timer!.id, endedAt: expect.any(String), minutes: 45, description: "Written in ChronOps" }]);
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { remoteId: timer!.id, running: false, minutes: 45 } });
  });
});

describe("syncTimeEntries edits", () => {
  // Tuesday 10:17 in Toronto: the real start a timer gave the entry.
  const realStart = "2026-11-10T15:17:00.000Z";

  it("only what changed since the values both sides agreed on, and keeps the real start", async () => {
    const entry = held({ clientRef: "key-1", startedAt: realStart });
    const { ajour, fake } = await withFake({ entries: [entry] });
    const change = upsert("key-1", values({ minutes: 120, taskName: "Billet #102 - Export CSV", taskRemoteId: "1002" }), {
      remoteId: entry.id,
      agreed: values(),
    });
    const result = await syncTimeEntries(connection, request([change]));

    expect(ajour.requests[0]).toEqual({
      method: "PATCH",
      path: `/integration/entries/${entry.id}`,
      headers: JSON_HEADERS,
      body: { task: "Billet #102 - Export CSV", minutes: 120 },
    });
    expect(fake.entries()[0]).toMatchObject({ startedAt: realStart, minutes: 120, task: "Billet #102 - Export CSV" });
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { remoteId: entry.id, localDate: "2026-11-10", minutes: 120 } });
  });

  it("the start to 09:00 on the new day when the day changed, and keeps the length", async () => {
    const entry = held({ clientRef: "key-1", startedAt: realStart });
    const { ajour, fake } = await withFake({ entries: [entry] });
    const change = upsert("key-1", values({ localDate: "2026-11-11" }), { remoteId: entry.id, agreed: values() });
    await syncTimeEntries(connection, request([change]));

    expect(ajour.requests[0]?.body).toEqual({ startedAt: "2026-11-11T14:00:00.000Z" });
    expect(fake.entries()[0]).toMatchObject({ startedAt: "2026-11-11T14:00:00.000Z", minutes: 90 });
  });

  it("by creating the entry again when ChronOps answers 404", async () => {
    const { ajour, fake } = await withFake();
    const change = upsert("key-1", values({ minutes: 60 }), { remoteId: MISSING_ID, agreed: values() });
    const result = await syncTimeEntries(connection, request([change]));

    expect(ajour.requests.map((sent) => [sent.method, sent.path])).toEqual([
      ["PATCH", `/integration/entries/${MISSING_ID}`],
      ["POST", "/integration/entries"],
      ["GET", "/integration/entries"],
    ]);
    expect(ajour.requests[1]?.body).toEqual({
      workdayProject: "ACME-SUP",
      task: "Billet #101 - Login",
      startedAt: "2026-11-10T14:00:00.000Z",
      minutes: 60,
      clientRef: "key-1",
    });
    const [stored] = fake.entries();
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { remoteId: stored!.id, clientRef: "key-1", minutes: 60 } });
  });
});

describe("syncTimeEntries deletes", () => {
  it("an entry by its id, and counts one ChronOps no longer has as synced", async () => {
    const entry = held({ clientRef: "key-1", startedAt: "2026-11-10T15:17:00.000Z" });
    const { ajour, fake } = await withFake({ entries: [entry] });
    const result = await syncTimeEntries(
      connection,
      request([
        { kind: "delete", syncKey: "key-1", remoteId: entry.id, agreed: values() },
        { kind: "delete", syncKey: "key-2", remoteId: MISSING_ID, agreed: values() },
      ]),
    );

    expect(result).toEqual({
      cursor: expect.any(String),
      results: [
        { syncKey: "key-1", status: "synced" },
        { syncKey: "key-2", status: "synced" },
      ],
      entries: [],
    });
    expect(ajour.requests.map((sent) => [sent.method, sent.path])).toEqual([
      ["DELETE", `/integration/entries/${entry.id}`],
      ["DELETE", `/integration/entries/${MISSING_ID}`],
      // The 404 looks for another entry under the key, and finds none.
      ["GET", "/integration/entries"],
      ["GET", "/integration/entries"],
    ]);
    expect(fake.entries()).toEqual([]);
  });

  it("an entry Ajour has no id for, found by the client reference Ajour gave it", async () => {
    const mine = held({ clientRef: "key-1", startedAt: "2026-11-10T15:17:00.000Z" });
    // Another integration's reference may be the same text. It is not Ajour's.
    const devops = held({ clientRef: "key-1", source: "azure_devops", startedAt: "2026-11-11T15:00:00.000Z" });
    const { ajour, fake } = await withFake({ entries: [mine, devops] });
    const result = await syncTimeEntries(connection, request([{ kind: "delete", syncKey: "key-1" }]));

    expect(result.results).toEqual([{ syncKey: "key-1", status: "synced" }]);
    expect(ajour.requests.map((sent) => [sent.method, sent.path])).toEqual([
      ["GET", "/integration/entries"],
      ["DELETE", `/integration/entries/${mine.id}`],
      ["GET", "/integration/entries"],
    ]);
    expect(fake.entries().map((entry) => entry.id)).toEqual([devops.id]);
  });
});

// Ajour's running entry is the ChronOps timer. A running entry and the saved
// entry it becomes share one sync key, so ChronOps sees a stop, not a delete.
describe("syncTimeEntries runs the ChronOps timer", () => {
  /** Two hours ago, 11:00 in Toronto. */
  const elevenOClock = "2026-11-12T16:00:00.000Z";
  const startPath = "/integration/entries/timer/start";

  /** Ajour's values for today's running entry, counting since `countingSince`. */
  function runningValues(countingSince: string, overrides: Partial<TimeSyncEntryValues> = {}) {
    const minutes = Math.floor((Date.parse(NOW) - Date.parse(countingSince)) / 60_000);
    return values({ localDate: "2026-11-12", minutes, running: true, countingSince, ...overrides });
  }

  /** Ajour's values once it saved that entry: today, `minutes` long. */
  function savedValues(minutes: number, overrides: Partial<TimeSyncEntryValues> = {}) {
    return values({ localDate: "2026-11-12", minutes, ...overrides });
  }

  /** A timer Ajour started, as ChronOps holds it. */
  function timer(overrides: Partial<FakeEntry> = {}) {
    return held({ clientRef: "key-1", startedAt: elevenOClock, endedAt: null, updatedAt: elevenOClock, ...overrides });
  }

  /** Starts a timer through the fake's route as the Azure DevOps extension, which sends no client reference. */
  async function startFromDevops(url: string, startedAt: string) {
    const response = await fetch(`${url}${startPath}`, {
      method: "POST",
      headers: { "X-ChronOps-Token": "t", "X-ChronOps-Source": "azure_devops", "Content-Type": "application/json" },
      body: JSON.stringify({ workdayProject: "ACME-SUP", task: "Billet #102 - Export CSV", startedAt }),
    });
    return ((await response.json()) as { timer: { id: string } }).timer;
  }

  it("starts the timer with the client reference and the instant its count began", async () => {
    const { ajour, fake } = await withFake();
    const countingSince = "2026-11-12T17:56:00.000Z";
    const result = await syncTimeEntries(connection, request([upsert("key-1", runningValues(countingSince))]));

    const [stored] = fake.entries();
    const entry = {
      remoteId: stored!.id,
      clientRef: "key-1",
      localDate: "2026-11-12",
      minutes: 4,
      running: true,
      countingSince,
      projectRemoteId: "ACME-SUP",
      taskName: "Billet #101 - Login",
      note: "",
      updatedAt: NOW,
    };
    expect(result).toEqual({ results: [{ syncKey: "key-1", status: "synced", entry }], entries: [entry], cursor: expect.any(String) });
    expect(ajour.requests.map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      ["POST", startPath, { workdayProject: "ACME-SUP", task: "Billet #101 - Login", clientRef: "key-1", startedAt: countingSince }],
      ["GET", "/integration/entries", undefined],
    ]);
  });

  it("starts the timer, then moves its start, when the count began more than 10 minutes ago", async () => {
    const { ajour, fake } = await withFake();
    const result = await syncTimeEntries(connection, request([upsert("key-1", runningValues(elevenOClock))]));

    const [stored] = fake.entries();
    expect(ajour.requests.map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      // ChronOps takes a start within 10 minutes of its clock, so this one starts now.
      ["POST", startPath, { workdayProject: "ACME-SUP", task: "Billet #101 - Login", clientRef: "key-1" }],
      ["PATCH", `/integration/entries/${stored!.id}`, { startedAt: elevenOClock }],
      ["GET", "/integration/entries", undefined],
    ]);
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { running: true, countingSince: elevenOClock, minutes: 120 } });
  });

  it("starts nothing twice: a retry with the same client reference finds the timer the lost answer started", async () => {
    const running = timer();
    const { ajour, fake } = await withFake({ entries: [running] });
    const result = await syncTimeEntries(connection, request([upsert("key-1", runningValues(elevenOClock))]));

    expect(ajour.requests.map((sent) => sent.method)).toEqual(["POST", "GET"]);
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { remoteId: running.id, running: true, countingSince: elevenOClock } });
    expect(fake.entries()).toHaveLength(1);
  });

  it("stops the timer another tool started, since ChronOps runs one timer per person, and lists that entry stopped", async () => {
    const { fake } = await withFake();
    const devops = await startFromDevops(fake.url, "2026-11-12T17:55:00.000Z");
    const countingSince = "2026-11-12T17:59:00.000Z";
    const result = await syncTimeEntries(connection, request([upsert("key-1", runningValues(countingSince))]));

    expect(result.entries).toEqual([
      expect.objectContaining({ clientRef: "key-1", running: true, countingSince }),
      expect.objectContaining({ remoteId: devops.id, running: false, minutes: 4, taskName: "Billet #102 - Export CSV" }),
    ]);
    expect(result.entries[1]).not.toHaveProperty("countingSince");
  });

  it("edits the running entry's project, task and start, never its minutes, and keeps a start that moved less than a minute", async () => {
    const running = timer();
    const { ajour, fake } = await withFake({ entries: [running] });
    const agreed = runningValues(elevenOClock, { minutes: 115 });
    const moved = upsert("key-1", runningValues("2026-11-12T15:30:00.000Z", { taskName: "Billet #102 - Export CSV", taskRemoteId: "1002" }), {
      remoteId: running.id,
      agreed,
    });
    const first = await syncTimeEntries(connection, request([moved]));

    expect(ajour.requests[0]).toEqual({
      method: "PATCH",
      path: `/integration/entries/${running.id}`,
      headers: JSON_HEADERS,
      body: { task: "Billet #102 - Export CSV", startedAt: "2026-11-12T15:30:00.000Z" },
    });
    expect(first.results[0]).toMatchObject({ status: "synced", entry: { running: true, countingSince: "2026-11-12T15:30:00.000Z", minutes: 150 } });

    // Ajour keeps its own precision. Seconds apart is the same start, so only the project moves.
    const task = { taskName: "Billet #102 - Export CSV", taskRemoteId: "1002" };
    const projectOnly = upsert("key-1", runningValues("2026-11-12T15:30:20.000Z", { ...task, projectRemoteId: "GLOBEX-INT" }), {
      remoteId: running.id,
      agreed: runningValues("2026-11-12T15:30:00.000Z", task),
    });
    await syncTimeEntries(connection, request([projectOnly]));
    expect(ajour.requests[2]?.body).toEqual({ workdayProject: "GLOBEX-INT" });
    expect(fake.entries()[0]).toMatchObject({ startedAt: "2026-11-12T15:30:00.000Z", endedAt: null, workdayProject: "GLOBEX-INT" });
  });

  it("starts the timer again when the running entry is gone from ChronOps", async () => {
    const { ajour, fake } = await withFake();
    const change = upsert("key-1", runningValues(elevenOClock, { taskName: "Billet #102 - Export CSV" }), {
      remoteId: MISSING_ID,
      agreed: runningValues(elevenOClock, { minutes: 110 }),
    });
    const result = await syncTimeEntries(connection, request([change]));

    const [stored] = fake.entries();
    expect(ajour.requests.map((sent) => [sent.method, sent.path])).toEqual([
      ["PATCH", `/integration/entries/${MISSING_ID}`],
      ["POST", startPath],
      ["PATCH", `/integration/entries/${stored!.id}`],
      ["GET", "/integration/entries"],
    ]);
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { remoteId: stored!.id, running: true, countingSince: elevenOClock } });
  });

  it("stops the entry by its id at the instant its minutes end, so ChronOps keeps Ajour's minutes", async () => {
    const running = timer();
    const { ajour, fake } = await withFake({ entries: [running] });
    const stop = upsert("key-1", savedValues(120), { remoteId: running.id, agreed: runningValues(elevenOClock, { minutes: 119 }) });
    const result = await syncTimeEntries(connection, request([stop]));

    expect(ajour.requests.map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      ["POST", `/integration/entries/${running.id}/stop`, { endedAt: NOW }],
      ["GET", "/integration/entries", undefined],
    ]);
    const entry = {
      remoteId: running.id,
      clientRef: "key-1",
      localDate: "2026-11-12",
      minutes: 120,
      running: false,
      projectRemoteId: "ACME-SUP",
      taskName: "Billet #101 - Login",
      note: "Private words",
      updatedAt: NOW,
    };
    expect(result).toEqual({ results: [{ syncKey: "key-1", status: "synced", entry }], entries: [entry], cursor: expect.any(String) });
    expect(fake.entries()[0]).toMatchObject({ startedAt: elevenOClock, endedAt: NOW });
  });

  it("stops the entry now, then edits what the stop could not set, when Ajour changed it while stopping", async () => {
    const running = timer();
    const { ajour } = await withFake({ entries: [running] });
    // Saved at 90 minutes on another task, so its end is half an hour ago, too far for a stop instant.
    const stop = upsert("key-1", savedValues(90, { taskName: "Billet #102 - Export CSV", taskRemoteId: "1002" }), {
      remoteId: running.id,
      agreed: runningValues(elevenOClock, { minutes: 119 }),
    });
    const result = await syncTimeEntries(connection, request([stop]));

    expect(ajour.requests.map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      ["POST", `/integration/entries/${running.id}/stop`, undefined],
      ["PATCH", `/integration/entries/${running.id}`, { task: "Billet #102 - Export CSV", minutes: 90 }],
      ["GET", "/integration/entries", undefined],
    ]);
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { running: false, minutes: 90, taskName: "Billet #102 - Export CSV" } });
  });

  it("edits the entry to Ajour's values when ChronOps answers that it no longer runs", async () => {
    // The extension's start stopped Ajour's timer at 12:00, and Ajour stopped it at 13:00.
    const stopped = timer({ endedAt: "2026-11-12T17:00:00.000Z", updatedAt: "2026-11-12T17:00:00.000Z" });
    const devops = held({ source: "azure_devops", task: "Billet #102 - Export CSV", startedAt: "2026-11-12T17:00:00.000Z", endedAt: null });
    const { ajour, fake } = await withFake({ entries: [stopped, devops] });
    const stop = upsert("key-1", savedValues(120), { remoteId: stopped.id, agreed: runningValues(elevenOClock, { minutes: 50 }) });
    const result = await syncTimeEntries(connection, request([stop]));

    expect(ajour.requests.map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      ["POST", `/integration/entries/${stopped.id}/stop`, { endedAt: NOW }],
      ["PATCH", `/integration/entries/${stopped.id}`, { workdayProject: "ACME-SUP", task: "Billet #101 - Login", minutes: 120 }],
      ["GET", "/integration/entries", undefined],
    ]);
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { running: false, minutes: 120 } });
    // The stop by id never touches the timer the other tool runs.
    expect(fake.entries().find((entry) => entry.id === devops.id)).toMatchObject({ endedAt: null });
  });

  it("creates the finished entry again, at its real start, when ChronOps answers that it is gone", async () => {
    const { ajour, fake } = await withFake();
    const stop = upsert("key-1", savedValues(120), { remoteId: MISSING_ID, agreed: runningValues(elevenOClock, { minutes: 119 }) });
    const result = await syncTimeEntries(connection, request([stop]));

    expect(ajour.requests.map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      ["POST", `/integration/entries/${MISSING_ID}/stop`, { endedAt: NOW }],
      [
        "POST",
        "/integration/entries",
        { workdayProject: "ACME-SUP", task: "Billet #101 - Login", startedAt: elevenOClock, minutes: 120, clientRef: "key-1" },
      ],
      ["GET", "/integration/entries", undefined],
    ]);
    const [stored] = fake.entries();
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { remoteId: stored!.id, clientRef: "key-1", running: false, minutes: 120 } });
  });

  it("stops by id a timer a lost answer left behind, when Ajour saved the entry since", async () => {
    const running = timer();
    const { ajour } = await withFake({ entries: [running] });
    const result = await syncTimeEntries(connection, request([upsert("key-1", savedValues(120))]));

    expect(ajour.requests.map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      ["POST", "/integration/entries", expect.objectContaining({ clientRef: "key-1", minutes: 120 })],
      ["POST", `/integration/entries/${running.id}/stop`, { endedAt: NOW }],
      ["GET", "/integration/entries", undefined],
    ]);
    expect(result.results[0]).toMatchObject({ status: "synced", entry: { remoteId: running.id, running: false, minutes: 120 } });
  });

  it("continues a saved entry: deletes it, starts the timer with the same client reference, and moves the start", async () => {
    // 30 minutes saved this morning, continued now: the count began 30 minutes ago.
    const saved = held({ clientRef: "key-1", startedAt: "2026-11-12T14:00:00.000Z", minutes: 30 });
    const { ajour, fake } = await withFake({ entries: [saved] });
    const countingSince = "2026-11-12T17:30:00.000Z";
    const change = upsert("key-1", runningValues(countingSince), { remoteId: saved.id, agreed: savedValues(30) });
    const result = await syncTimeEntries(connection, request([change]));

    const [stored] = fake.entries();
    expect(ajour.requests.map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      // Ajour sends no note, so the timer keeps the description the saved entry held.
      ["GET", "/integration/entries", undefined],
      ["DELETE", `/integration/entries/${saved.id}`, undefined],
      ["POST", startPath, { workdayProject: "ACME-SUP", task: "Billet #101 - Login", description: "Private words", clientRef: "key-1" }],
      ["PATCH", `/integration/entries/${stored!.id}`, { startedAt: countingSince }],
      ["GET", "/integration/entries", undefined],
    ]);
    expect(fake.entries()).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      status: "synced",
      entry: { remoteId: stored!.id, clientRef: "key-1", running: true, countingSince, minutes: 30 },
    });
  });

  it("discards the running entry by deleting it", async () => {
    const running = timer();
    const { ajour, fake } = await withFake({ entries: [running] });
    const result = await syncTimeEntries(
      connection,
      request([{ kind: "delete", syncKey: "key-1", remoteId: running.id, agreed: runningValues(elevenOClock) }]),
    );

    expect(result).toEqual({ results: [{ syncKey: "key-1", status: "synced" }], entries: [], cursor: expect.any(String) });
    expect(ajour.requests.map((sent) => [sent.method, sent.path])).toEqual([
      ["DELETE", `/integration/entries/${running.id}`],
      ["GET", "/integration/entries"],
    ]);
    expect(fake.entries()).toEqual([]);
  });

  it("discards the timer a lost Continue answer started, when the entry Ajour knows is gone", async () => {
    // Continue deleted the saved entry and started this timer under the same
    // key, but its answer was lost, so Ajour still holds the saved entry's id.
    const running = timer();
    const { ajour, fake } = await withFake({ entries: [running] });
    const result = await syncTimeEntries(connection, request([{ kind: "delete", syncKey: "key-1", remoteId: MISSING_ID, agreed: savedValues(30) }]));

    expect(result).toEqual({ results: [{ syncKey: "key-1", status: "synced" }], entries: [], cursor: expect.any(String) });
    expect(ajour.requests.map((sent) => [sent.method, sent.path])).toEqual([
      ["DELETE", `/integration/entries/${MISSING_ID}`],
      ["GET", "/integration/entries"],
      ["DELETE", `/integration/entries/${running.id}`],
      ["GET", "/integration/entries"],
    ]);
    expect(fake.entries()).toEqual([]);
  });

  it("lists a timer another tool started as running, with its start as the count's", async () => {
    const { fake } = await withFake();
    const devops = await startFromDevops(fake.url, "2026-11-12T17:52:00.000Z");
    const result = await syncTimeEntries(connection, request([]));

    expect(result.entries).toEqual([
      {
        remoteId: devops.id,
        localDate: "2026-11-12",
        minutes: 8,
        running: true,
        countingSince: "2026-11-12T17:52:00.000Z",
        projectRemoteId: "ACME-SUP",
        taskName: "Billet #102 - Export CSV",
        note: "",
        updatedAt: NOW,
      },
    ]);
  });
});

describe("syncTimeEntries answers a change it could not apply", () => {
  it("as refused, with ChronOps' message, when ChronOps refuses the values", async () => {
    await withFake();
    const result = await syncTimeEntries(
      connection,
      request([upsert("key-1", values({ minutes: 1441 })), upsert("key-2", values({ taskName: "x".repeat(201) }))]),
    );
    expect(result.results).toEqual([
      { syncKey: "key-1", status: "refused", message: "ChronOps refused this entry: minutes must be between 1 and 1440." },
      { syncKey: "key-2", status: "refused", message: "ChronOps refused this entry: the task must be 1 to 200 characters." },
    ]);
  });

  it("as failed on a 409 from a concurrent request with the same key, and synced on the retry", async () => {
    let raced = false;
    const { fake } = await withFake({}, (forward) => async (sent) => {
      if (sent.method !== "POST" || raced) return forward(sent);
      // The concurrent request wins: ChronOps stores its entry and answers this one 409.
      raced = true;
      await forward(sent);
      return { status: 409, body: JSON.stringify({ error: "the entry was added at the same time, try again" }) };
    });
    const first = await syncTimeEntries(connection, request([upsert("key-1", values())]));
    const retry = await syncTimeEntries(connection, request([upsert("key-1", values())]));

    expect(first.results).toEqual([
      { syncKey: "key-1", status: "failed", message: "ChronOps was saving this entry from another request. Ajour tries again." },
    ]);
    expect(retry.results[0]).toMatchObject({ status: "synced", entry: { remoteId: fake.entries()[0]!.id } });
    expect(fake.entries()).toHaveLength(1);
  });

  it("as failed on a 429, a 5xx or a network error, and sends nothing more once ChronOps can't be reached", async () => {
    const { ajour } = await withFake({}, (forward) => (sent) => {
      const key = (sent.body as { clientRef?: string } | undefined)?.clientRef;
      if (key === "key-1") return answer(429)(sent);
      if (key === "key-2") return answer(503, { error: "unavailable" })(sent);
      if (key === "key-3") throw requestError("network");
      return forward(sent);
    });
    const result = await syncTimeEntries(
      connection,
      request(["key-1", "key-2", "key-3", "key-4"].map((key) => upsert(key, values()))),
    );

    expect(result.results).toEqual([
      { syncKey: "key-1", status: "failed", message: "ChronOps rate limited Ajour. Ajour tries again." },
      { syncKey: "key-2", status: "failed", message: "ChronOps answered HTTP 503. Ajour tries again." },
      { syncKey: "key-3", status: "failed", message: "ChronOps could not be reached. Ajour tries again." },
      { syncKey: "key-4", status: "failed", message: "ChronOps could not be reached. Ajour tries again." },
    ]);
    expect(ajour.requests.map((sent) => sent.method)).toEqual(["POST", "POST", "POST", "GET"]);
  });

  it("as failed, without a request, for a day after today", async () => {
    const { ajour } = await withFake();
    const result = await syncTimeEntries(connection, request([upsert("key-1", values({ localDate: "2026-11-13" }))]));

    expect(result.results).toEqual([
      { syncKey: "key-1", status: "failed", message: "ChronOps takes no entry on a day after today. Ajour sends it on its day." },
    ]);
    expect(ajour.requests.map((sent) => sent.method)).toEqual(["GET"]);
  });
});

describe("syncTimeEntries lists the window", () => {
  it("with every source's entries, on the user's local day, the running one with the minute it started", async () => {
    const mine = held({ clientRef: "key-1", startedAt: "2026-11-10T15:17:00.000Z", updatedAt: "2026-11-10T20:00:00.000Z" });
    // Logged on My time at 22:30 on Monday in Toronto, which is Tuesday in UTC.
    const myTime = held({ source: "grafana", workdayProject: "GLOBEX-INT", task: "Réunion d'équipe", startedAt: "2026-11-10T03:30:00.000Z", minutes: 45 });
    // A timer the Azure DevOps extension started at 09:05 and still runs. Its own reference is not Ajour's.
    const timer = held({
      source: "azure_devops",
      clientRef: "devops-77",
      task: "Billet #102 - Export CSV",
      startedAt: "2026-11-12T14:05:00.000Z",
      endedAt: null,
      updatedAt: "2026-11-12T14:05:00.000Z",
    });
    const beforeWindow = held({ source: "grafana", startedAt: "2026-10-12T03:00:00.000Z" });
    // Ajour refuses a project remote id over 100 characters, so this one can't be a project it manages.
    const longCode = held({ source: "grafana", workdayProject: "X".repeat(101), startedAt: "2026-11-11T15:00:00.000Z" });
    await withFake({ entries: [mine, myTime, timer, beforeWindow, longCode] });

    const result = await syncTimeEntries(connection, request([]));

    expect(result).toEqual({
      cursor: expect.any(String),
      results: [],
      entries: [
        {
          remoteId: timer.id,
          localDate: "2026-11-12",
          minutes: 235,
          running: true,
          countingSince: "2026-11-12T14:05:00.000Z",
          projectRemoteId: "ACME-SUP",
          taskName: "Billet #102 - Export CSV",
          note: "Private words",
          updatedAt: "2026-11-12T14:05:00.000Z",
        },
        {
          remoteId: mine.id,
          clientRef: "key-1",
          localDate: "2026-11-10",
          minutes: 90,
          running: false,
          projectRemoteId: "ACME-SUP",
          taskName: "Billet #101 - Login",
          note: "Private words",
          updatedAt: "2026-11-10T20:00:00.000Z",
        },
        {
          remoteId: myTime.id,
          localDate: "2026-11-09",
          minutes: 45,
          running: false,
          projectRemoteId: "GLOBEX-INT",
          taskName: "Réunion d'équipe",
          note: "Private words",
          updatedAt: "2026-11-10T20:00:00.000Z",
        },
      ],
    });
    // The description is the note, which Ajour reads only with Send notes on. The owner's email never leaves.
    expect(JSON.stringify(result)).not.toMatch(/marie/);
  });

  it("with an empty note for a null description, and no note when ChronOps leaves the description out", async () => {
    const listed = (id: string, description: unknown) => ({
      id,
      ownerEmail: OWNER,
      workdayProject: "ACME-SUP",
      task: "Billet #101 - Login",
      ...(description === undefined ? {} : { description }),
      startedAt: "2026-11-10T14:00:00.000Z",
      endedAt: "2026-11-10T15:30:00.000Z",
      minutes: 90,
      source: "grafana",
      workItem: null,
      clientRef: null,
      updatedAt: "2026-11-10T20:00:00.000Z",
    });
    vi.stubGlobal("ajour", createFakeAjour(answer(200, [listed("e-null", null), listed("e-missing", undefined)])));
    const result = await syncTimeEntries(connection, request([]));

    expect(result.entries[0]).toMatchObject({ remoteId: "e-null", note: "" });
    expect(result.entries[1]).toMatchObject({ remoteId: "e-missing" });
    expect(result.entries[1]).not.toHaveProperty("note");
  });

  it("fails the whole round when the token is refused or the listing fails", async () => {
    vi.stubGlobal("ajour", createFakeAjour(answer(401, { error: "unknown or revoked personal token" })));
    await expect(syncTimeEntries(connection, request([]))).rejects.toThrow(/revoked or expired/);

    vi.stubGlobal("ajour", createFakeAjour(answer(400, { error: "to must be after from, at most 93 days later" })));
    await expect(syncTimeEntries(connection, request([]))).rejects.toThrow(
      'ChronOps answered HTTP 400: "to must be after from, at most 93 days later".',
    );
  });

  it("fails the whole round when ChronOps lists as many entries as it can, so the oldest never look deleted", async () => {
    // GET /integration/entries answers the newest 2,000 only.
    const entries = Array.from({ length: 2000 }, (_, index) =>
      held({ clientRef: `key-${index}`, startedAt: new Date(Date.parse("2026-10-13T13:00:00.000Z") + index * 15 * 60_000).toISOString(), minutes: 10 }),
    );
    await withFake({ entries });

    await expect(syncTimeEntries(connection, request([]))).rejects.toThrow(/2,000 time entries/);
  });
});

describe("syncTimeEntries paces and reports", () => {
  it(
    "keeps the longest round under the Forwarder's limit of 10 requests a second with a burst of 20",
    async () => {
      // The longest path a change can take is four requests: an edit answered
      // 404, a POST that finds a timer a lost answer left under the key, its
      // stop, and a PATCH of what the stop could not set. Or a Continue
      // without a note: its delete, a timer start whose answer was lost, the
      // POST that puts the saved entry back and finds the timer instead, and
      // a PATCH of its start, after the lookup listing a round reads once.
      // ChronOps runs one timer per person, so 19 of them is the code's worst
      // case, not a likely round. With the listing, 82 requests.
      const today = { localDate: "2026-11-12" };
      const twoHoursAgo = "2026-11-12T16:00:00.000Z";
      const entries = Array.from({ length: 19 }, (_, index) =>
        held({ clientRef: `key-${index}`, task: "Old name", startedAt: twoHoursAgo, endedAt: null }),
      );
      const saved = held({ clientRef: "key-19", startedAt: "2026-11-12T14:00:00.000Z", minutes: 30 });
      const { ajour } = await withFake({ entries: [...entries, saved], rateLimit: { perSecond: 10, burst: 20 } }, (forward) => async (sent) => {
        if (sent.path !== "/integration/entries/timer/start") return forward(sent);
        await forward(sent);
        return answer(503, { error: "unavailable" })(sent);
      });
      const continued = upsert("key-19", values({ ...today, minutes: 120, running: true, countingSince: twoHoursAgo }), {
        remoteId: saved.id,
        agreed: values({ ...today, minutes: 30 }),
      });
      const result = await syncTimeEntries(
        connection,
        request([...entries.map((_, index) => upsert(`key-${index}`, values(today), { remoteId: MISSING_ID, agreed: values(today) })), continued]),
      );

      expect(ajour.requests).toHaveLength(82);
      expect(ajour.requests.slice(0, 4).map((sent) => sent.method)).toEqual(["PATCH", "POST", "POST", "PATCH"]);
      expect(ajour.requests.slice(76).map((sent) => sent.method)).toEqual(["GET", "DELETE", "POST", "POST", "PATCH", "GET"]);
      expect(result.results.map((change) => change.status)).toEqual(Array(20).fill("synced"));
    },
    20_000,
  );

  it("logs one wide event per round with counts and no names", async () => {
    const entry = held({ clientRef: "key-2", startedAt: "2026-11-10T15:17:00.000Z" });
    const { ajour } = await withFake({ entries: [entry] });
    await syncTimeEntries(
      connection,
      request([
        upsert("key-1", values()),
        upsert("key-2", values({ minutes: 30 }), { remoteId: entry.id, agreed: values() }),
        upsert("key-3", values({ minutes: 1441 })),
        upsert("key-4", values({ localDate: "2026-11-12", minutes: 4, running: true, countingSince: "2026-11-12T17:56:00.000Z" })),
      ]),
    );

    expect(ajour.logs).toEqual([
      {
        level: "info",
        message: "ChronOps time entries synced",
        fields: {
          connectionId: "c1",
          outcome: "synced",
          changes: 4,
          created: 1,
          adopted: 0,
          started: 1,
          stopped: 0,
          stoppedElsewhere: 0,
          updated: 1,
          recreated: 0,
          deleted: 0,
          restored: 0,
          refused: 1,
          failed: 0,
          listed: 3,
          skipped: 0,
          // Ajour sent no cursor, so the round never asked for the change marker.
          marker: "not_asked",
          requests: 5,
          durationMs: expect.any(Number),
        },
      },
    ]);
    expect(JSON.stringify(ajour.logs)).not.toMatch(/ACME|Billet|marie/);
  });
});
