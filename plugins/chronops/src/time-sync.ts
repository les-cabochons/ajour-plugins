// The time sync capability (les-cabochons/ajour#685): one round of
// `syncTimeEntries` applies Ajour's changes to ChronOps Time Entries, in
// order, then lists the window back. Ajour keeps an entry as a day and whole
// minutes, and ChronOps as a start and an end, so this file maps between the
// two. Ajour's running entry is the ChronOps timer (ajour-plugins#37).
// MineHunter's change marker lets a check round answer unchanged without
// calling the Forwarder (ajour-plugins#70, change-marker.ts).
import type {
  PluginConnection,
  TimeSyncChange,
  TimeSyncChangeResult,
  TimeSyncEntryValues,
  TimeSyncRemoteEntry,
  TimeSyncAnswer,
  TimeSyncRequest,
  AjourResponse,
} from "@ajour/plugin-sdk";
import { decodeCursor, encodeCursor, markerBeforeListing, nothingChangedSince, windowKey } from "./change-marker.ts";
import {
  CHRONOPS_MAX_LISTED_ENTRIES,
  parseChronopsTimeEntries,
  parseChronopsTimeEntry,
  parseChronopsTimerStart,
  type ChronopsTimeEntry,
} from "./chronops.ts";
import { TIME_SYNC_BOUNDS } from "./contract.ts";
import {
  ChronopsError,
  ChronopsUnavailable,
  forwarderGet,
  forwarderRequest,
  jsonBody,
  refusalReason,
  type ForwarderRequest,
} from "./forwarder.ts";
import { dayAfter, instantAt, localDateIn } from "./local-time.ts";
import { createPacer } from "./pacer.ts";

const ENTRIES = "/integration/entries";
const TIMER_START = `${ENTRIES}/timer/start`;

/** The source ChronOps records on the entries Ajour creates. Client references are unique per source. */
const AJOUR_SOURCE = "ajour";

/**
 * The pace of a round's requests. The Forwarder allows 10 a second with a
 * burst of 20 per address. A round holds at most 20 changes of up to four
 * requests each, such as an edit answered 404, the POST that finds a timer
 * under the key, its stop and a PATCH, or a Continue's DELETE, a timer start
 * whose answer was lost, the POST that puts the saved entry back and finds
 * the timer instead, and a PATCH. The lookup listing, read at most once a
 * round for a delete or a Continue, adds one, and the listing another. Half
 * the burst, then 8 a second, leaves room for a project sync and other tools
 * behind the same address. The longest round,
 * 82 requests, then takes about 9 seconds, inside Ajour's 30-second
 * operation timeout.
 */
const PACE = { burst: 10, perSecond: 8 } as const;

/**
 * The longest description ChronOps takes, in characters as it counts them:
 * code points, after trimming. Ajour sends a note of up to 4,000.
 */
const MAX_DESCRIPTION = 1000;

/** Ajour keeps no start time, so a new entry starts at this hour on its day. */
const STAND_IN_HOUR = 9;

/**
 * How far before now a stand-in start set to "now" goes. ChronOps refuses an
 * edited start after its own clock, so this leaves a minute for a computer
 * clock that runs ahead.
 */
const CLOCK_MARGIN_MS = 60_000;

/**
 * How far from now a timer's start or stop instant may be. ChronOps takes
 * one within 10 minutes of its own clock, so this leaves the same minute for
 * a computer clock that differs.
 */
const INSTANT_REACH_MS = 10 * 60_000 - CLOCK_MARGIN_MS;

/** What the user reads for a change that failed or waits. Ajour sends it again next round. */
const MESSAGES = {
  future: "ChronOps takes no entry on a day after today. Ajour sends it on its day.",
  longNote: "ChronOps takes a description of at most 1,000 characters.",
  unreachable: "ChronOps could not be reached. Ajour tries again.",
  brokerLimit: "Ajour sent ChronOps too many requests at once. Ajour tries again.",
  rateLimited: "ChronOps rate limited Ajour. Ajour tries again.",
  concurrent: "ChronOps was saving this entry from another request. Ajour tries again.",
  notRestored: "The saved entry could not be put back after its delete, so ChronOps lost its description.",
  stillHeld: "ChronOps still held the saved entry, so the timer did not start. Ajour tries again.",
  tooMany:
    "ChronOps listed 2,000 time entries for these weeks, the most it lists, so some may be missing. Ajour syncs time entries again once there are fewer.",
} as const;

type Upsert = Extract<TimeSyncChange, { kind: "upsert" }>;
type Delete = Extract<TimeSyncChange, { kind: "delete" }>;
type Unsynced = Exclude<TimeSyncChangeResult, { status: "synced" }>;

/** The values ChronOps holds of an entry, which a PATCH can change. */
type Compared = Pick<TimeSyncEntryValues, "localDate" | "minutes" | "countingSince" | "projectRemoteId" | "taskName" | "note">;

/** What one round did, for its wide event. Counts only, never names. */
interface Counts {
  /** Entries a POST created (201). */
  created: number;
  /** Entries a POST found under the change's client reference (200). */
  adopted: number;
  /** Timer starts ChronOps answered, a repeated client reference included. */
  started: number;
  /** Running entries a stop by id stopped. */
  stopped: number;
  /** Stops answered 409: the entry was stopped elsewhere, such as by another tool's start. */
  stoppedElsewhere: number;
  /** PATCHes ChronOps took. */
  updated: number;
  /** Edits and stops answered 404, so the entry was created or started again. */
  recreated: number;
  deleted: number;
  /** Saved entries put back after a Continue's timer start failed. */
  restored: number;
  refused: number;
  failed: number;
  requests: number;
}

interface Round {
  connection: PluginConnection;
  timeZone: string;
  /** An instant's local date in the user's time zone. */
  localDate: (instant: number) => string;
  /** The window as ChronOps lists it: instants, `from` included, `to` excluded. */
  window: { from: string; to: string };
  pace: () => Promise<void>;
  /** Set once ChronOps did not answer at all. The round's other changes then fail without a request. */
  unreachable: boolean;
  /**
   * The window's entries, read once, to find an entry by its client
   * reference for a delete that has no remote id, or the saved entry a
   * Continue replaces.
   */
  lookup?: ChronopsTimeEntry[];
  counts: Counts;
}

/** Every request of a round waits its turn, so the round stays under the Forwarder's limit. */
async function send(round: Round, request: ForwarderRequest) {
  await round.pace();
  round.counts.requests += 1;
  return forwarderRequest(round.connection, request);
}

const entryPath = (id: string) => `${ENTRIES}/${encodeURIComponent(id)}`;

/**
 * The description a create or a timer start sends: the note, when Ajour
 * sends one, else `kept`, the description a Continue carries over. Without
 * either, ChronOps leaves the description empty.
 */
function described(values: TimeSyncEntryValues, kept?: string) {
  const description = values.note ?? kept;
  return description === undefined ? {} : { description };
}

/** Whether a text fits one of Ajour's bounds, as Ajour checks it: trimmed, 1 to `max` characters. */
function fits(text: string, max: number) {
  const length = text.trim().length;
  return length >= 1 && length <= max;
}

/** A message within Ajour's bound, cut with an ellipsis. */
function cut(message: string) {
  return message.length > TIME_SYNC_BOUNDS.message ? `${message.slice(0, TIME_SYNC_BOUNDS.message - 1)}…` : message;
}

/**
 * A ChronOps entry in Ajour's words: its day where the user is, whole
 * minutes, and the running state. A running entry's minutes are those
 * elapsed since its start, which is also when its count began. The client
 * reference goes back only on Ajour's own entries: another integration's
 * reference is not a sync key.
 */
function remoteEntry(entry: ChronopsTimeEntry, round: Round): TimeSyncRemoteEntry {
  const started = Date.parse(entry.startedAt);
  const ended = entry.endedAt === null ? null : Date.parse(entry.endedAt);
  const minutes =
    ended === null
      ? Math.max(0, Math.floor((Date.now() - started) / 60_000))
      : (entry.minutes ?? Math.round((ended - started) / 60_000));
  const clientRef =
    entry.source === AJOUR_SOURCE && entry.clientRef !== null && fits(entry.clientRef, TIME_SYNC_BOUNDS.syncKey)
      ? entry.clientRef
      : undefined;
  return {
    remoteId: entry.id,
    ...(clientRef === undefined ? {} : { clientRef }),
    localDate: round.localDate(started),
    minutes,
    running: ended === null,
    ...(ended === null ? { countingSince: new Date(started).toISOString() } : {}),
    projectRemoteId: entry.workdayProject,
    taskName: entry.task,
    ...(entry.description === undefined ? {} : { note: entry.description }),
    updatedAt: new Date(Date.parse(entry.updatedAt)).toISOString(),
  };
}

/**
 * Whether Ajour can take a listed entry. It refuses the whole answer for one
 * project code or task past its bounds, and such a project can't be one the
 * connection manages, since the project sync fails on it too.
 */
function takes(entry: ChronopsTimeEntry) {
  return (
    fits(entry.id, TIME_SYNC_BOUNDS.remoteId) &&
    fits(entry.workdayProject, TIME_SYNC_BOUNDS.remoteId) &&
    fits(entry.task, TIME_SYNC_BOUNDS.taskName)
  );
}

/**
 * Where a new entry starts: 09:00 on its day in the user's time zone, or
 * now, less a minute, when that is earlier, since ChronOps refuses a start
 * in the future. Never before the day's midnight, so the entry stays on its
 * day.
 */
function standInStart(localDate: string, round: Round) {
  const nine = instantAt(localDate, STAND_IN_HOUR, round.timeZone);
  const midnight = instantAt(localDate, 0, round.timeZone);
  return new Date(Math.min(nine, Math.max(Date.now() - CLOCK_MARGIN_MS, midnight))).toISOString();
}

/** An ISO instant, as ChronOps reads it, in milliseconds. */
const iso = (instant: number) => new Date(instant).toISOString();

/** Whether ChronOps takes `instant` as the start or the stop of a timer. */
const withinReach = (instant: number) => Math.abs(instant - Date.now()) <= INSTANT_REACH_MS;

/** When a running entry's count began, in milliseconds. Ajour always sends it for a running entry. */
const countBegan = (values: Pick<TimeSyncEntryValues, "countingSince">) =>
  values.countingSince === undefined ? Date.now() : Date.parse(values.countingSince);

/**
 * Whether a running entry's start moved. Both sides compare in whole
 * minutes, so starts less than a minute apart are the same start: ChronOps
 * keeps microseconds, Ajour may keep a coarser instant, and moving the start
 * by those seconds would be an edit nobody made.
 */
function startMoved(values: TimeSyncEntryValues, from: Partial<Compared> | undefined) {
  return from?.countingSince === undefined || Math.abs(countBegan(values) - Date.parse(from.countingSince)) >= 60_000;
}

/**
 * The PATCH body that brings ChronOps from `from` to Ajour's `values`: the
 * project, task and description that differ, then for a saved entry the
 * minutes, and a stand-in start only when the day differs, so ChronOps keeps
 * the real start it has. A timer has no length yet, so for a running entry
 * it is the start that moves to `countingSince`. A field `from` leaves out
 * is sent. The description goes only when Ajour sends a note: without one,
 * ChronOps keeps the description it has.
 */
function patchBody(values: TimeSyncEntryValues, from: Partial<Compared> | undefined, round: Round) {
  const body: Record<string, string | number> = {};
  if (from?.projectRemoteId !== values.projectRemoteId) body["workdayProject"] = values.projectRemoteId;
  if (from?.taskName !== values.taskName) body["task"] = values.taskName;
  if (values.note !== undefined && from?.note !== values.note) body["description"] = values.note;
  if (values.running) {
    if (startMoved(values, from)) body["startedAt"] = iso(countBegan(values));
    return body;
  }
  if (from?.minutes !== values.minutes) body["minutes"] = values.minutes;
  if (from?.localDate !== values.localDate) body["startedAt"] = standInStart(values.localDate, round);
  return body;
}

function synced(change: TimeSyncChange, entry?: TimeSyncRemoteEntry): TimeSyncChangeResult {
  return entry === undefined ? { syncKey: change.syncKey, status: "synced" } : { syncKey: change.syncKey, status: "synced", entry };
}

function refused(round: Round, change: TimeSyncChange, message: string): Unsynced {
  round.counts.refused += 1;
  return { syncKey: change.syncKey, status: "refused", message: cut(message) };
}

function failed(round: Round, change: TimeSyncChange, message: string): Unsynced {
  round.counts.failed += 1;
  return { syncKey: change.syncKey, status: "failed", message: cut(message) };
}

/**
 * What an answer that is not a success means for a change. A validation
 * answer is final until the entry changes, with ChronOps' reason. A 409 is a
 * concurrent request with the same client reference, whose retry gets 200.
 * Anything else may work next round.
 */
async function unsuccessful(round: Round, change: TimeSyncChange, response: AjourResponse): Promise<Unsynced> {
  switch (response.status) {
    case 400:
    case 422: {
      const reason = (await refusalReason(response))?.trim().replace(/\.$/, "");
      return refused(round, change, reason ? `ChronOps refused this entry: ${reason}.` : `ChronOps refused this entry with HTTP ${response.status}.`);
    }
    case 409:
      return failed(round, change, MESSAGES.concurrent);
    case 429:
      return failed(round, change, MESSAGES.rateLimited);
    default:
      return failed(round, change, `ChronOps answered HTTP ${response.status}. Ajour tries again.`);
  }
}

async function answeredEntry(response: AjourResponse, round: Round) {
  return remoteEntry(parseChronopsTimeEntry(await jsonBody(response)), round);
}

/**
 * Creates the saved entry with the sync key as its client reference. It
 * starts at `realStart` when that is on its day, such as a stopped timer's
 * start, and at a stand-in start otherwise. A 200 means ChronOps already
 * holds the entry this key created, such as when the answer to an earlier
 * create was lost: Ajour's values win, so it is brought to them. When that
 * entry is a timer, from a start whose answer was lost, it is stopped by id
 * first, since ChronOps gives a timer no length.
 */
async function create(round: Round, change: Upsert, realStart?: number): Promise<TimeSyncChangeResult> {
  const { values } = change;
  const startedAt =
    realStart !== undefined && round.localDate(realStart) === values.localDate ? iso(realStart) : standInStart(values.localDate, round);
  const response = await send(round, {
    method: "POST",
    path: ENTRIES,
    json: {
      workdayProject: values.projectRemoteId,
      task: values.taskName,
      ...described(values),
      startedAt,
      minutes: values.minutes,
      clientRef: change.syncKey,
    },
  });
  if (response.status === 201) {
    round.counts.created += 1;
    return synced(change, await answeredEntry(response, round));
  }
  if (response.status !== 200) return unsuccessful(round, change, response);
  round.counts.adopted += 1;
  const stored = parseChronopsTimeEntry(await jsonBody(response));
  if (stored.endedAt === null) return stop(round, change, stored.id, Date.parse(stored.startedAt), "fail");
  return bringTo(round, change, stored);
}

/**
 * Answers the entry as ChronOps stored it, after a PATCH of what still
 * differs from Ajour's values, if anything does.
 */
async function bringTo(round: Round, change: Upsert, stored: ChronopsTimeEntry) {
  const held = remoteEntry(stored, round);
  const body = patchBody(change.values, held, round);
  return Object.keys(body).length === 0 ? synced(change, held) : patch(round, change, stored.id, body, "fail");
}

/**
 * Starts the ChronOps timer with the sync key as its client reference.
 * ChronOps runs one timer per person, so the start stops whichever timer
 * runs, at the instant the new one starts. That instant is `countingSince`
 * when ChronOps takes it; otherwise the timer starts now and a PATCH moves
 * its start back. A repeated client reference answers the entry it made,
 * such as after a lost answer, and stops nothing. That entry is brought to
 * Ajour's values while it runs. One stopped since is answered as is: the
 * round's listing shows what stopped it.
 */
async function start(round: Round, change: Upsert): Promise<TimeSyncChangeResult> {
  const started = await startTimer(round, change);
  if (!("id" in started)) return started;
  return started.endedAt === null ? bringTo(round, change, started) : synced(change, remoteEntry(started, round));
}

/**
 * Sends the timer start with the note as its description, else `kept`, and
 * answers the entry ChronOps holds under the key, or why the start failed.
 */
async function startTimer(round: Round, change: Upsert, kept?: string): Promise<ChronopsTimeEntry | Unsynced> {
  const { values } = change;
  const began = countBegan(values);
  const response = await send(round, {
    method: "POST",
    path: TIMER_START,
    json: {
      workdayProject: values.projectRemoteId,
      task: values.taskName,
      ...described(values, kept),
      clientRef: change.syncKey,
      ...(withinReach(began) ? { startedAt: iso(began) } : {}),
    },
  });
  if (response.status !== 200) return unsuccessful(round, change, response);
  round.counts.started += 1;
  return parseChronopsTimerStart(await jsonBody(response)).timer;
}

/**
 * Stops the running entry `id` by its id, never with the plain timer stop,
 * which would stop a timer another tool started since. The stop instant is
 * the end of Ajour's minutes from `startedAt`, when ChronOps takes it, so
 * ChronOps keeps Ajour's minutes; otherwise it is now, and the PATCH that
 * follows sets the minutes.
 *
 * A 409 means the entry no longer runs, stopped elsewhere or by another
 * tool's start, so it is edited to Ajour's values. A 404 means it is gone,
 * so the saved entry is created again, unless `whenMissing` is "fail".
 */
async function stop(
  round: Round,
  change: Upsert,
  id: string,
  startedAt: number,
  whenMissing: "create" | "fail",
): Promise<TimeSyncChangeResult> {
  const { values } = change;
  const endedAt = startedAt + values.minutes * 60_000;
  const response = await send(round, {
    method: "POST",
    path: `${entryPath(id)}/stop`,
    ...(withinReach(endedAt) ? { json: { endedAt: iso(endedAt) } } : {}),
  });
  if (response.ok) {
    round.counts.stopped += 1;
    return bringTo(round, change, parseChronopsTimeEntry(await jsonBody(response)));
  }
  if (response.status === 409) {
    round.counts.stoppedElsewhere += 1;
    // Whoever stopped it set another length, so the project, task and
    // minutes all go. The real start stays while Ajour keeps its day.
    return patch(round, change, id, patchBody(values, { localDate: round.localDate(startedAt) }, round), "fail");
  }
  if (response.status === 404 && whenMissing === "create") {
    round.counts.recreated += 1;
    return create(round, change, startedAt);
  }
  return unsuccessful(round, change, response);
}

/**
 * Continue: Ajour runs a saved entry again. ChronOps never runs a finished
 * entry again, and its client reference stays taken until it is deleted.
 * So the finished entry is deleted, which frees the reference, and the
 * timer starts with it. A 404 means a retry already deleted it. The
 * finished entry is read from the window's listing before the delete, with
 * or without a note: a failed Continue may have put it back under a new id,
 * which only the listing knows. When Ajour sends no note, ChronOps keeps its
 * description, so the timer takes the one the finished entry held.
 * Continue counts on today, so the entry is in the window. A start that
 * fails after that delete puts the entry back, so the retry finds it again.
 */
async function resume(round: Round, change: Upsert, remoteId: string) {
  const saved = await savedEntry(round, change, remoteId);
  const response = await send(round, { method: "DELETE", path: entryPath(saved?.id ?? remoteId) });
  if (!response.ok && response.status !== 404) return unsuccessful(round, change, response);
  // Only a finished entry that the delete removed goes back, and only when the start failed.
  const removed = response.ok && saved?.endedAt != null ? saved : undefined;
  let started: ChronopsTimeEntry | Unsynced;
  try {
    started = await startTimer(round, change, saved?.description);
  } catch (error) {
    // A start the broker never sent started no timer. One that got no answer
    // may have, and the round sends nothing more, as the README says.
    if (!(error instanceof ChronopsUnavailable) || error.unreachable || removed === undefined) throw error;
    return restore(round, change, removed, failed(round, change, MESSAGES.brokerLimit));
  }
  if (!("id" in started)) return removed === undefined ? started : restore(round, change, removed, started);
  if (started.endedAt === null) return bringTo(round, change, started);
  // The key still holds a finished entry the listing missed. It stays, and
  // the retry finds it under the key and replaces it.
  return failed(round, change, MESSAGES.stillHeld);
}

/**
 * The saved entry a Continue replaces, read from the window's listing: the
 * one with Ajour's remote id, or else the finished entry under the sync key,
 * which a Continue whose start failed put back with a new id.
 */
async function savedEntry(round: Round, change: Upsert, remoteId: string) {
  const withId = await entryWithId(round, remoteId);
  if (withId !== undefined) return withId;
  const underKey = await ajourEntryWithKey(round, change.syncKey);
  return underKey?.endedAt === null ? undefined : underKey;
}

/**
 * Puts back the saved entry a Continue deleted, when the timer start that
 * should replace it failed: the same client reference, start, minutes,
 * project, task and description. The change keeps the start's answer, so
 * Ajour sends Continue again, and the retry finds the entry put back. When
 * it can't be put back, the description is lost, unless Ajour sent a note,
 * which the retry sends again.
 */
async function restore(round: Round, change: Upsert, saved: ChronopsTimeEntry, started: Unsynced): Promise<TimeSyncChangeResult> {
  const lost = change.values.note === undefined ? { ...started, message: cut(`${started.message} ${MESSAGES.notRestored}`) } : started;
  let response: AjourResponse;
  try {
    response = await send(round, {
      method: "POST",
      path: ENTRIES,
      json: {
        workdayProject: saved.workdayProject,
        task: saved.task,
        ...(saved.description === undefined ? {} : { description: saved.description }),
        startedAt: saved.startedAt,
        minutes: saved.minutes ?? Math.round((Date.parse(saved.endedAt!) - Date.parse(saved.startedAt)) / 60_000),
        clientRef: change.syncKey,
      },
    });
  } catch (error) {
    if (!(error instanceof ChronopsUnavailable)) throw error;
    if (error.unreachable) round.unreachable = true;
    return lost;
  }
  if (response.status === 201) {
    round.counts.restored += 1;
    return started;
  }
  if (response.status !== 200) return lost;
  // The key already holds an entry. A timer means the start did start it and
  // only its answer was lost: the Continue happened, with the description
  // the start sent, so it is brought to Ajour's values. A finished entry
  // stays, and the retry replaces it.
  const held = parseChronopsTimeEntry(await jsonBody(response));
  if (held.endedAt !== null) return started;
  round.counts[started.status] -= 1;
  round.counts.adopted += 1;
  return bringTo(round, change, held);
}

/**
 * Sends a PATCH and answers the entry as ChronOps stored it. An edit of an
 * entry ChronOps no longer has creates it again, or starts the timer again
 * for a running entry; a PATCH that follows a create, a start or a stop
 * does not, so they never loop.
 */
async function patch(
  round: Round,
  change: Upsert,
  id: string,
  body: Record<string, string | number>,
  whenMissing: "create" | "fail",
): Promise<TimeSyncChangeResult> {
  const response = await send(round, { method: "PATCH", path: entryPath(id), json: body });
  if (response.ok) {
    round.counts.updated += 1;
    return synced(change, await answeredEntry(response, round));
  }
  if (response.status === 404 && whenMissing === "create") {
    round.counts.recreated += 1;
    return change.values.running ? start(round, change) : create(round, change);
  }
  return unsuccessful(round, change, response);
}

/**
 * Edits only what changed since the values both sides agreed on, a running
 * entry's included. When nothing ChronOps holds changed, such as only the
 * task's remote id, the PATCH is empty: it still answers the entry as
 * stored, and a 404 still creates the entry again.
 */
async function update(round: Round, change: Upsert, remoteId: string) {
  return patch(round, change, remoteId, patchBody(change.values, change.agreed, round), "create");
}

/**
 * Deletes the entry. ChronOps deletes for good, so a 404 means it is
 * already gone. Without a remote id, the entry is found by the client
 * reference Ajour gave it, in case the create's answer was lost; with none,
 * there is nothing to delete. A remote id answered 404 is looked up the same
 * way: a Continue whose answer was lost deleted that entry and started a
 * timer under the same reference, which must not keep running.
 */
async function remove(round: Round, change: Delete) {
  const id = change.remoteId ?? (await ajourEntryWithKey(round, change.syncKey))?.id;
  if (id !== undefined) {
    let response = await send(round, { method: "DELETE", path: entryPath(id) });
    if (response.status === 404 && change.remoteId !== undefined) {
      const underKey = (await ajourEntryWithKey(round, change.syncKey))?.id;
      if (underKey !== undefined && underKey !== id) response = await send(round, { method: "DELETE", path: entryPath(underKey) });
    }
    if (!response.ok && response.status !== 404) return unsuccessful(round, change, response);
  }
  round.counts.deleted += 1;
  return synced(change);
}

async function ajourEntryWithKey(round: Round, syncKey: string) {
  round.lookup ??= await listWindow(round);
  return round.lookup.find((entry) => entry.source === AJOUR_SOURCE && entry.clientRef === syncKey);
}

async function entryWithId(round: Round, id: string) {
  round.lookup ??= await listWindow(round);
  return round.lookup.find((entry) => entry.id === id);
}

/**
 * Every source's entries started in the window, and the running one
 * wherever it started, as ChronOps lists them. A failure here fails the
 * whole round: Ajour must not read a missing listing as deleted entries.
 * So does a listing at ChronOps' cap, which leaves out the oldest entries.
 */
async function listWindow(round: Round) {
  await round.pace();
  round.counts.requests += 1;
  const listed = parseChronopsTimeEntries(await jsonBody(await forwarderGet(round.connection, ENTRIES, {}, round.window)));
  if (listed.length >= CHRONOPS_MAX_LISTED_ENTRIES) throw new ChronopsError(MESSAGES.tooMany);
  return listed;
}

/**
 * Picks what a change does from where the entry runs. A running entry and
 * the saved entry it becomes share one sync key, so `agreed.running` tells
 * a stop from an edit, and a saved entry sent running again is Continue.
 * Discard is a delete.
 */
async function upsert(round: Round, change: Upsert) {
  const { values, agreed, remoteId } = change;
  if (remoteId === undefined) return values.running ? start(round, change) : create(round, change);
  if (values.running) return agreed?.running ? update(round, change, remoteId) : resume(round, change, remoteId);
  if (agreed?.running) return stop(round, change, remoteId, countBegan(agreed), "create");
  return update(round, change, remoteId);
}

async function apply(round: Round, change: TimeSyncChange, today: string): Promise<TimeSyncChangeResult> {
  if (round.unreachable) return failed(round, change, MESSAGES.unreachable);
  try {
    if (change.kind === "delete") return await remove(round, change);
    // Ajour waits for the day, so this only guards a stand-in start ChronOps would put on today.
    if (change.values.localDate > today) return failed(round, change, MESSAGES.future);
    // ChronOps would refuse it, so no request goes until the note changes.
    if ([...(change.values.note?.trim() ?? "")].length > MAX_DESCRIPTION) return refused(round, change, MESSAGES.longNote);
    return await upsert(round, change);
  } catch (error) {
    if (!(error instanceof ChronopsUnavailable)) throw error;
    if (error.unreachable) round.unreachable = true;
    return failed(round, change, error.unreachable ? MESSAGES.unreachable : MESSAGES.brokerLimit);
  }
}

/**
 * One round: applies `request.changes` in order, then lists the window,
 * from midnight on `from` to midnight after `to` in the user's time zone. A
 * refused token, a forbidden request or a listing that fails throws, and
 * Ajour applies nothing from the round. Every change Ajour sends again is
 * safe to repeat: a create or a start finds its entry by client reference,
 * an edit sets the same values, a repeated stop answers 409 and sets them,
 * and a delete of a gone entry is synced.
 *
 * Every answer carries a cursor. A check round, Ajour's cursor and no
 * changes, answers unchanged while the change marker says nothing changed,
 * without calling the Forwarder. With a cursor, the round reads the marker
 * just before it lists, so a write during the listing shows at the next
 * check. A marker problem never fails a round: the plugin lists instead, at
 * most once a minute. An Ajour that sends no cursor gets a full answer every
 * time, as before.
 */
export async function syncTimeEntries(connection: PluginConnection, request: TimeSyncRequest): Promise<TimeSyncAnswer> {
  const startedAt = performance.now();
  const { timeZone } = request;
  const window = windowKey(request);
  const cursor = decodeCursor(request.cursor);
  if (cursor !== undefined && request.changes.length === 0 && (await nothingChangedSince(cursor, window, Date.now()))) {
    // No line in Ajour's log: a check that found nothing comes every 5 seconds.
    return { unchanged: true, cursor: request.cursor! };
  }
  const round: Round = {
    connection,
    timeZone,
    localDate: localDateIn(timeZone),
    window: {
      from: new Date(instantAt(request.from, 0, timeZone)).toISOString(),
      to: new Date(instantAt(dayAfter(request.to), 0, timeZone)).toISOString(),
    },
    pace: createPacer(PACE),
    unreachable: false,
    counts: {
      created: 0,
      adopted: 0,
      started: 0,
      stopped: 0,
      stoppedElsewhere: 0,
      updated: 0,
      recreated: 0,
      deleted: 0,
      restored: 0,
      refused: 0,
      failed: 0,
      requests: 0,
    },
  };
  const event = (outcome: string) => ({
    connectionId: connection.id,
    outcome,
    changes: request.changes.length,
    ...round.counts,
    durationMs: Math.round(performance.now() - startedAt),
  });
  try {
    const today = round.localDate(Date.now());
    const results: TimeSyncChangeResult[] = [];
    for (const change of request.changes) results.push(await apply(round, change, today));
    const listingAt = Date.now();
    const marker = cursor === undefined ? {} : await markerBeforeListing(connection, cursor, listingAt);
    const listed = await listWindow(round);
    const entries = listed.filter(takes).map((entry) => remoteEntry(entry, round));
    ajour.log("info", "ChronOps time entries synced", {
      ...event("synced"),
      listed: entries.length,
      skipped: listed.length - entries.length,
      marker: "etag" in marker ? "read" : "link" in marker ? "unreadable" : "retryLinkAt" in marker ? "none" : "not_asked",
    });
    return { results, entries, cursor: encodeCursor({ v: 1, window, listedAt: listingAt, ...marker }) };
  } catch (error) {
    ajour.log("warn", "ChronOps time entries synced", { ...event("failed"), error: error instanceof Error ? error.name : "unknown" });
    throw error;
  }
}
