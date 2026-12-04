import type {} from "@ajour/plugin-sdk/globals";
import { pathSegments, splitRepository, type GitHubClient } from "./github.ts";
import type {
  CodeHostChangedFile,
  CodeHostContentRequest,
  CodeHostContentResult,
  CodeHostFileContentRequest,
  CodeHostFileContentResult,
  CodeHostFileContentsRequest,
  CodeHostFileContentsResult,
} from "./contract.ts";

/*
 * What Deck reads to build a pull request's diff: the changed files with
 * their statuses, and each file's text at a commit. Ajour builds the diff
 * itself from both versions of each file, so the patch GitHub sends with
 * the file list is left out.
 */

const FILES_PAGE_SIZE = 100;
/** GitHub lists at most 3,000 files of a pull request, and Ajour reads as many. */
const MAX_FILES = 3_000;
/** The longest path Ajour accepts. A file with a longer path is left out. */
const MAX_PATH_LENGTH = 1_000;
/** The longest text Ajour reads. A longer file is answered as binary: Deck doesn't show its lines. */
const MAX_TEXT_LENGTH = 5_000_000;

interface GitHubPullRequest {
  head: { sha: string };
  base: { sha: string };
}

interface GitHubComparison {
  merge_base_commit?: { sha?: unknown } | null;
}

interface GitHubChangedFile {
  filename: string;
  previous_filename?: string;
  status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";
  additions: number;
  deletions: number;
  patch?: string;
}

function changedFile(file: GitHubChangedFile): CodeHostChangedFile {
  // "changed" is a mode change, "unchanged" a file only renamed or copied.
  const status =
    file.status === "changed" || file.status === "unchanged" ? "modified" : file.status;
  return {
    path: file.filename,
    ...(file.previous_filename ? { previousPath: file.previous_filename } : {}),
    status,
    additions: file.additions,
    deletions: file.deletions,
    // GitHub sends no patch and counts no line for a binary file. It is a
    // guess: Deck learns it for sure when it reads the file.
    binary:
      file.patch === undefined &&
      file.additions === 0 &&
      file.deletions === 0 &&
      ["added", "removed", "modified"].includes(file.status),
  };
}

const fitsAjour = (file: GitHubChangedFile) =>
  file.filename.length <= MAX_PATH_LENGTH && (file.previous_filename ?? "").length <= MAX_PATH_LENGTH;

/** How many times a listing starts over when a push lands while it reads. */
const SNAPSHOT_ATTEMPTS = 2;

/**
 * The pull request's changed files, from the merge base to the head.
 * `base.sha` is the base branch's tip when the pull request last changed,
 * not where the head branched off, so the merge base comes from comparing
 * the two. The second page of a comparison holds only the merge base and no
 * files: its first page would carry every file's patch. The pull request is
 * read again after its files, so a push in between can't mix two heads.
 */
export async function readPullRequestFiles(
  client: GitHubClient,
  request: CodeHostContentRequest,
): Promise<CodeHostContentResult> {
  const repository = pathSegments(request.repository);
  const readPull = () => client.rest<GitHubPullRequest>(`/repos/${repository}/pulls/${request.number}`);
  let pull = await readPull();
  for (let attempt = 1; ; attempt += 1) {
    const content = await readSnapshot(client, repository, request.number, pull);
    const after = await readPull();
    if (after.head.sha === pull.head.sha && after.base.sha === pull.base.sha) return content;
    if (attempt >= SNAPSHOT_ATTEMPTS) {
      throw new Error("The pull request kept changing while Ajour read it. Try again.");
    }
    pull = after;
  }
}

async function readSnapshot(
  client: GitHubClient,
  repository: string,
  number: number,
  pull: GitHubPullRequest,
): Promise<CodeHostContentResult> {
  const comparison = await client.rest<GitHubComparison>(
    `/repos/${repository}/compare/${pathSegments(`${pull.base.sha}...${pull.head.sha}`)}`,
    { query: { per_page: 1, page: 2 } },
  );
  const mergeBase = comparison.merge_base_commit?.sha;
  // The base branch's tip would show its later commits reverted: no diff is better than a wrong one.
  if (typeof mergeBase !== "string" || !mergeBase) {
    throw new Error("GitHub didn't name where this pull request's branch started.");
  }

  const files: CodeHostChangedFile[] = [];
  for (let page = 1; files.length < MAX_FILES; page += 1) {
    const listed = await client.rest<GitHubChangedFile[]>(`/repos/${repository}/pulls/${number}/files`, {
      query: { per_page: FILES_PAGE_SIZE, page },
    });
    files.push(...listed.filter(fitsAjour).slice(0, MAX_FILES - files.length).map(changedFile));
    if (listed.length < FILES_PAGE_SIZE) break;
  }

  return { headSha: pull.head.sha, baseSha: mergeBase, files };
}

/**
 * Whether the broker can request a path: it refuses a segment that holds,
 * once decoded, a `%`, `;`, `\`, a control character, or that is `.` or `..`.
 */
function isRequestable(path: string) {
  return path
    .split("/")
    .every((segment) => segment && !/^[.\s]+$/.test(segment) && !/[%;\\\u0000-\u001f\u007f]/.test(segment));
}

/**
 * A file's text at a commit, or that it is binary or not there. A file Ajour
 * can't read whole, too long or with a name the broker can't request, is
 * answered as binary, so Deck shows the file without its lines.
 */
export async function readFileAtCommit(
  client: GitHubClient,
  request: CodeHostFileContentRequest,
): Promise<CodeHostFileContentResult> {
  if (!isRequestable(request.path)) return { kind: "binary" };
  const file = await client.rawFile(
    `/repos/${pathSegments(request.repository)}/contents/${pathSegments(request.path)}`,
    request.sha,
  );
  if (file.kind === "missing") return { kind: "missing" };
  if (file.kind === "too large") return { kind: "binary" };
  // Git calls a file binary when it holds a NUL byte, which UTF-8 decodes to U+0000.
  if (file.text.includes("\u0000") || file.text.length > MAX_TEXT_LENGTH) return { kind: "binary" };
  return { kind: "text", content: file.text };
}

/** The file versions one GraphQL query reads. */
const FILES_PER_QUERY = 20;
/**
 * Queries of one operation at once. Ajour runs 3 batches at once, and its
 * broker sends at most 6 requests of a plugin at a time.
 */
const QUERIES_AT_ONCE = 2;
/** Versions read raw at once, when GraphQL couldn't give their text. */
const RAW_READS_AT_ONCE = 2;
/**
 * The most characters of text one answer holds. Ajour refuses an answer
 * over 8 MB, and a character other than Latin-1 takes 2 bytes in it.
 */
const MAX_ANSWER_CHARACTERS = 3_000_000;

/** A version as GraphQL's `object` answers it: a blob, another object (`{}`), or nothing. */
type GitHubObject = { isBinary: boolean; isTruncated: boolean; text: string | null } | Record<string, never> | null;

/** Runs `read` on each item, `atOnce` at a time, answering in order. */
async function eachAtOnce<T, R>(items: readonly T[], atOnce: number, read: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await read(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, worker));
  return results;
}

/**
 * Versions read 20 to a GraphQL query, so a pull request opens in a few
 * requests instead of one per file (les-cabochons/ajour#1008). GraphQL
 * answers a blob's text, cut past its own limit: a cut text, an object that
 * isn't a blob, such as a submodule, and every version of a query that
 * failed are read raw, as `getFileContent` reads them.
 */
async function readQueried(
  client: GitHubClient,
  repository: string,
  files: readonly { sha: string; path: string }[],
): Promise<(GitHubObject | undefined)[]> {
  const [owner, name] = splitRepository(repository);
  const queries: { sha: string; path: string }[][] = [];
  for (let start = 0; start < files.length; start += FILES_PER_QUERY) {
    queries.push(files.slice(start, start + FILES_PER_QUERY));
  }
  const answers = await eachAtOnce(queries, QUERIES_AT_ONCE, async (batch) => {
    const fields = batch.map(
      (_, index) =>
        `f${index}: object(expression: $e${index}) { ... on Blob { isBinary isTruncated text } }`,
    );
    const variables: Record<string, string> = { owner, name };
    batch.forEach((file, index) => {
      variables[`e${index}`] = `${file.sha}:${file.path}`;
    });
    const query = `query($owner: String!, $name: String!, ${batch.map((_, index) => `$e${index}: String!`).join(", ")}) {
  repository(owner: $owner, name: $name) { ${fields.join(" ")} }
}`;
    try {
      const data = await client.query<{ repository: Record<string, GitHubObject> | null }>(query, variables);
      return batch.map((_, index) => (data.repository ? data.repository[`f${index}`] : undefined));
    } catch {
      return batch.map(() => undefined);
    }
  });
  return answers.flat();
}

/** A blob's text as `getFileContent` answers it, or undefined when it must be read raw. */
function fromObject(object: GitHubObject | undefined): CodeHostFileContentResult | undefined {
  if (object === null) return { kind: "missing" };
  if (!object || !("isBinary" in object)) return undefined;
  if (object.isBinary) return { kind: "binary" };
  if (object.isTruncated || object.text === null) return undefined;
  if (object.text.includes("\u0000") || object.text.length > MAX_TEXT_LENGTH) return { kind: "binary" };
  return { kind: "text", content: object.text };
}

/**
 * Several versions' text, in the order asked. A version whose text would
 * take the answer past what Ajour accepts is answered `unread`, and Ajour
 * reads it alone.
 */
export async function readFilesAtCommits(
  client: GitHubClient,
  request: CodeHostFileContentsRequest,
): Promise<CodeHostFileContentsResult> {
  const requestable = request.files.filter((file) => isRequestable(file.path));
  const objects = await readQueried(client, request.repository, requestable);
  const queried = new Map(requestable.map((file, index) => [file, fromObject(objects[index])]));
  const raw = request.files.filter((file) => isRequestable(file.path) && !queried.get(file));
  const read = await eachAtOnce(raw, RAW_READS_AT_ONCE, (file) =>
    readFileAtCommit(client, { repository: request.repository, ...file }),
  );
  raw.forEach((file, index) => queried.set(file, read[index]));

  let characters = 0;
  return {
    files: request.files.map((file) => {
      // A name the broker can't request is answered binary, as getFileContent answers it.
      const found = queried.get(file) ?? { kind: "binary" as const };
      if (found.kind !== "text") return found;
      if (characters + found.content.length > MAX_ANSWER_CHARACTERS) return { kind: "unread" as const };
      characters += found.content.length;
      return found;
    }),
  };
}
