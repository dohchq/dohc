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
  [
    "/sync/workspace-a/live-host/kept-edits",
    16 * KiB,
    16 * KiB,
    "too-large",
    "/sync/:workspaceId/live-host/kept-edits",
  ],
  [
    "/sync/workspace-a/live-host/journal",
    16 * KiB,
    16 * KiB,
    "too-large",
    "/sync/:workspaceId/live-host/journal",
  ],
  ["/sync/workspace-a/live-host/", LARGEST, LARGEST, "too-large", undefined],
  ["/sync/live/personal-document", 4 * KiB, 4 * KiB, "too-large", "/sync/live/personal-document"],
  ["/sync/live/personal-tickets", 1111, LARGEST, "not-found", "/sync/live/personal-tickets"],
  ["/sync/live/named-tickets", 1111, LARGEST, "not-found", "/sync/live/named-tickets"],
  ["/sync/live/named-tickets/", LARGEST, LARGEST, "too-large", undefined],
  ["/sync/live/named%2Dtickets", LARGEST, LARGEST, "too-large", undefined],
  ["/sync/live/desktop-open", 2222, LARGEST, "not-found", "/sync/live/desktop-open"],
  ["/sync/live/desktop-ready", 2222, LARGEST, "not-found", "/sync/live/desktop-ready"],
  ["/sync/live/member-open", 2222, LARGEST, "not-found", "/sync/live/member-open"],
  ["/sync/live/member-ready", 2222, LARGEST, "not-found", "/sync/live/member-ready"],
  ["/sync/live/link-tickets", 1111, LARGEST, "opaque-link-refusal", "/sync/live/link-tickets"],
  ["/sync/live/link-session", 1111, LARGEST, "opaque-link-refusal", "/sync/live/link-session"],
  ["/sync/live/link-document", 1111, LARGEST, "opaque-link-refusal", "/sync/live/link-document"],
  [
    "/sync/live/link-document-state",
    1111,
    LARGEST,
    "opaque-link-refusal",
    "/sync/live/link-document-state",
  ],
  ["/sync/live/named-sessions", 2222, LARGEST, "not-found", "/sync/live/named-sessions"],
  [
    "/sync/live/named-sessions/resolve",
    2222,
    LARGEST,
    "not-found",
    "/sync/live/named-sessions/resolve",
  ],
  ["/sync/named-chat/messages", 2222, LARGEST, "too-large", "/sync/named-chat/*"],
  ["/sync/named-chat/channels", LARGEST, LARGEST, "too-large", "/sync/named-chat/*"],
  ["/sync/live/named-documents", LARGEST, LARGEST, "too-large", "/sync/live/named-documents"],
  ["/sync/live/named-collections", LARGEST, LARGEST, "too-large", "/sync/live/named-collections"],
  ["/sync/push/devices", LARGEST, LARGEST, "too-large", "/sync/push/*"],
  ["/sync/link-exchange", 4 * KiB, 4 * KiB, "opaque-link-refusal", undefined],
  ["/sync/link-refresh", 4 * KiB, 4 * KiB, "opaque-link-refusal", undefined],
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
