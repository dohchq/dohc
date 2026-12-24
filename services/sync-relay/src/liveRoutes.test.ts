import { expect, it } from "vitest";
import { maxRequestBodyBytes, oversizedBodyAnswer } from "./relayRoutes";
import { relayEntryPattern } from "./requestLog";

const url = (path: string) => new URL(`http://relay.test${path}`);
// A path neither table names, so the adapter's largest cap.
const LARGEST = maxRequestBodyBytes(url("/elsewhere"));
const budgets = { liveTransport: 1111, browserSession: 2222 };
const KiB = 1024;

// Path, cap with both budgets set, cap with neither, answer past the cap, and request log pattern.
const CASES: ReadonlyArray<
  readonly [string, number, number, ReturnType<typeof oversizedBodyAnswer>, string | undefined]
> = [
  ["/sync/workspace-a/live-host", 16 * KiB, 16 * KiB, "too-large", "/sync/:workspaceId/live-host"],
  ["/sync/live/personal-document", 4 * KiB, 4 * KiB, "too-large", "/sync/live/personal-document"],
  ["/sync/live/personal-tickets", 1111, LARGEST, "not-found", "/sync/live/personal-tickets"],
  ["/sync/live/desktop-open", 2222, LARGEST, "not-found", "/sync/live/desktop-open"],
  ["/sync/live/link-tickets", 1111, LARGEST, "opaque-link-refusal", "/sync/live/link-tickets"],
  ["/sync/named-chat/messages", 2222, LARGEST, "too-large", "/sync/named-chat/*"],
  ["/sync/link-exchange", 4 * KiB, 4 * KiB, "opaque-link-refusal", undefined],
  ["/sync/workspace-a/log", LARGEST, LARGEST, "too-large", undefined],
  // A workspace called `live` takes its parse.
  ["/sync/live/keys", 256 * KiB, 256 * KiB, "too-large", undefined],
];

it.each(CASES)(
  "%s keeps its body cap, oversized answer and log pattern",
  (path, configured, unconfigured, oversized, pattern) => {
    expect({
      configured: maxRequestBodyBytes(url(path), budgets),
      unconfigured: maxRequestBodyBytes(url(path)),
      oversized: oversizedBodyAnswer(url(path)),
      pattern: relayEntryPattern(null, path),
    }).toEqual({ configured, unconfigured, oversized, pattern });
  },
);
