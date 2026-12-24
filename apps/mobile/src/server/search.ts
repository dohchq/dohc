import type { ServerProblemKind } from "@dohc/interface-words/account";
import { each, isFields, okAnswer, segment, text } from "./api";
import { ServerError, type ServerClient } from "./client";

export interface SearchHit {
  readonly path: string;
  readonly title: string;
  readonly snippet: string;
}

export interface SearchAnswer {
  readonly results: readonly SearchHit[];
  readonly indexBuilding: boolean;
  readonly truncated: boolean;
  readonly complete: boolean;
}

export interface MatchedSearchAnswer {
  readonly workspaceId: string;
  readonly query: string;
  readonly answer: SearchAnswer;
}

export type SearchUiState =
  | { readonly kind: "idle" }
  | { readonly kind: "loading" }
  | { readonly kind: "indexing"; readonly results: readonly SearchHit[] }
  | { readonly kind: "incomplete"; readonly results: readonly SearchHit[] }
  | { readonly kind: "empty"; readonly query: string }
  | { readonly kind: "results"; readonly results: readonly SearchHit[] }
  | { readonly kind: "preparing" }
  | { readonly kind: "unprepared" }
  | { readonly kind: "error" };

export function deriveSearchUiState(input: {
  readonly workspaceId: string | null;
  readonly query: string;
  readonly loading: boolean;
  readonly matched: MatchedSearchAnswer | null;
  readonly problem: ServerProblemKind | null;
  /** The server is still getting the home ready: the phone keeps asking, or has given up. */
  readonly preparing: "waiting" | "gave-up" | null;
}): SearchUiState {
  const trimmed = input.query.trim();
  if (!trimmed || input.workspaceId === null) return { kind: "idle" };
  const answer =
    input.matched !== null &&
    input.matched.workspaceId === input.workspaceId &&
    input.matched.query === trimmed
      ? input.matched.answer
      : null;
  if (input.problem !== null && answer === null) return { kind: "error" };
  if (answer === null && input.preparing === "gave-up") return { kind: "unprepared" };
  if (answer === null && input.preparing === "waiting") return { kind: "preparing" };
  if (answer === null) return input.loading ? { kind: "loading" } : { kind: "idle" };
  if (answer.indexBuilding) return { kind: "indexing", results: answer.results };
  if (!answer.complete) return { kind: "incomplete", results: answer.results };
  if (answer.results.length === 0) return { kind: "empty", query: trimmed };
  return { kind: "results", results: answer.results };
}

const readHit = (item: unknown): SearchHit | null =>
  isFields(item) &&
  text(item.path) &&
  typeof item.title === "string" &&
  item.title.length <= 4096 &&
  typeof item.snippet === "string" &&
  item.snippet.length <= 16_384
    ? { path: item.path, title: item.title, snippet: item.snippet }
    : null;

export function readSearchAnswer(body: unknown): SearchAnswer | null {
  const result = okAnswer(okAnswer(body)?.result);
  const results = result ? each(result.results, readHit) : null;
  return result &&
    results &&
    typeof result.indexBuilding === "boolean" &&
    typeof result.truncated === "boolean" &&
    typeof result.complete === "boolean"
    ? {
        results,
        indexBuilding: result.indexBuilding,
        truncated: result.truncated,
        complete: result.complete,
      }
    : null;
}

// The server waits a while itself before it says it is still preparing the home.
const PREPARING_RETRY_MS = 1_000;
const BUSY_RETRY_MS = 2_000;
// Several times what a home of 3,000 files took on a slow, busy disk.
const PREPARING_MS = 15 * 60_000;

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const end = () => {
      clearTimeout(timer);
      reject(new ServerError("cancelled"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", end);
      resolve();
    }, ms);
    if (signal.aborted) end();
    else signal.addEventListener("abort", end, { once: true });
  });
}

/**
 * Searches, and keeps asking while the server is still getting the home ready. `wait.since` says since when, and
 * carries over to the next query, so typing doesn't start the wait again.
 */
export async function searchWorkspace(
  client: ServerClient,
  workspaceId: string,
  query: string,
  signal: AbortSignal,
  wait: { since: number | null },
  onPreparing: () => void,
): Promise<SearchAnswer | "unprepared"> {
  // A phone that locks during a long wait loses the request in flight, so one failure doesn't end the wait.
  let retry = wait.since !== null;
  for (;;) {
    let answer: SearchAnswer | "preparing";
    try {
      answer = await client.send(
        "POST",
        // A server from before this answer ignores the parameter.
        `/sync/${segment(workspaceId)}/ops/searchWorkspace?preparing=1`,
        (body) => (okAnswer(body)?.preparing === true ? "preparing" : readSearchAnswer(body)),
        { query, limit: 20 },
        // The server holds these on purpose, which says nothing about the link.
        { signal, held: wait.since !== null },
      );
    } catch (error) {
      if (signal.aborted) throw error;
      const passing =
        error instanceof ServerError &&
        (error.problem === "offline" || error.problem === "server-busy");
      if (!retry || !passing) {
        wait.since = null;
        throw error;
      }
      retry = false;
      await pause(BUSY_RETRY_MS, signal);
      continue;
    }
    if (signal.aborted) throw new ServerError("cancelled");
    if (answer !== "preparing") {
      wait.since = null;
      return answer;
    }
    wait.since ??= Date.now();
    if (Date.now() - wait.since >= PREPARING_MS) {
      wait.since = null;
      return "unprepared";
    }
    retry = true;
    onPreparing();
    await pause(PREPARING_RETRY_MS, signal);
  }
}
