import { isAbsolute, resolve } from "node:path";
import {
  DOHC_DEEP_LINK_SCHEME,
  parseCanvasInvitationUrl,
  parseShareHandoffUrl,
  type CanvasInvitationLink,
  type ShareHandoffIntent,
} from "@dohc/workspace-contracts/deep-links";

const SHARE_HANDOFF_PROTOCOL_PATTERN = /^dohc:/iu;

/** What a link asks dohc to open: a share link's one-time code, or a named canvas invitation. */
export type PendingShareIntent = ShareHandoffIntent | CanvasInvitationLink;
export type ShareHandoffOfferResult = "stored" | "duplicate" | "replaced";
export type ShareHandoffArgumentIntent = "plain" | "accepted" | "rejected";

export interface ShareHandoffIntentSnapshot {
  intent: PendingShareIntent | null;
  generation: number;
}

export interface ShareHandoffIntentSlot {
  offer(intent: PendingShareIntent): ShareHandoffOfferResult;
  pending(): PendingShareIntent | null;
  snapshot(): ShareHandoffIntentSnapshot;
  settle(intent: PendingShareIntent): boolean;
}

export interface ShareHandoffWindow {
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
}

export interface NewShareHandoffWindow extends ShareHandoffWindow {
  once(event: "ready-to-show", listener: () => void): void;
}

export interface ProtocolClientRegistrar {
  setAsDefaultProtocolClient(scheme: string, path?: string, args?: string[]): boolean;
}

export interface ProtocolRuntime {
  platform: NodeJS.Platform;
  defaultApp?: boolean;
  execPath: string;
  argv: string[];
}

function parsePendingShareUrl(rawArgument: string): PendingShareIntent | null {
  return parseShareHandoffUrl(rawArgument) ?? parseCanvasInvitationUrl(rawArgument);
}

function sameIntent(left: PendingShareIntent | null, right: PendingShareIntent): boolean {
  if (left === null) return false;
  if ("code" in left)
    return "code" in right && left.code === right.code && left.relayUrl === right.relayUrl;
  return (
    "shareId" in right && left.shareId === right.shareId && left.serverUrl === right.serverUrl
  );
}

export function classifyShareHandoffArguments(
  rawArguments: readonly string[],
): ShareHandoffArgumentIntent {
  let sawRejectedProtocolArgument = false;
  for (const rawArgument of rawArguments) {
    if (parsePendingShareUrl(rawArgument) !== null) return "accepted";
    if (SHARE_HANDOFF_PROTOCOL_PATTERN.test(rawArgument)) {
      sawRejectedProtocolArgument = true;
    }
  }
  return sawRejectedProtocolArgument ? "rejected" : "plain";
}

export function createShareHandoffIntentSlot(): ShareHandoffIntentSlot {
  let pendingIntent: PendingShareIntent | null = null;
  let generation = 0;
  return {
    offer(intent) {
      if (sameIntent(pendingIntent, intent)) return "duplicate";
      const result = pendingIntent === null ? "stored" : "replaced";
      pendingIntent = { ...intent };
      generation += 1;
      return result;
    },
    pending() {
      return pendingIntent;
    },
    snapshot() {
      return { intent: pendingIntent, generation };
    },
    settle(intent) {
      if (!sameIntent(pendingIntent, intent)) return false;
      pendingIntent = null;
      generation += 1;
      return true;
    },
  };
}

export function receiveShareHandoffArguments(
  rawArguments: readonly string[],
  slot: ShareHandoffIntentSlot,
): boolean {
  let accepted = false;
  for (const rawArgument of rawArguments) {
    const intent = parsePendingShareUrl(rawArgument);
    if (intent === null) continue;
    slot.offer(intent);
    accepted = true;
  }
  return accepted;
}

export function focusShareHandoffWindow(window: ShareHandoffWindow): void {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

export function focusShareHandoffWindowWhenReady(window: NewShareHandoffWindow): void {
  window.once("ready-to-show", () => focusShareHandoffWindow(window));
}

export function registerShareHandoffProtocol(
  registrar: ProtocolClientRegistrar,
  runtime: ProtocolRuntime,
): boolean {
  if (runtime.argv.includes("--dohc-isolated-test")) {
    const profiles = runtime.argv.filter((argument) => argument.startsWith("--user-data-dir="));
    if (profiles.length !== 1 || !isAbsolute(profiles[0]!.slice("--user-data-dir=".length))) {
      throw new Error("An isolated desktop test requires one absolute --user-data-dir path.");
    }
    // QA must not replace the installed app's OS-level share-link handler.
    return false;
  }
  if (runtime.defaultApp) {
    // macOS registers a scheme to an app bundle and ignores the executable
    // and arguments, so a development run would claim dohc:// for Electron.
    if (runtime.platform === "darwin") return false;
    const appEntry = runtime.argv[1];
    if (!appEntry) return false;
    return registrar.setAsDefaultProtocolClient(DOHC_DEEP_LINK_SCHEME, runtime.execPath, [
      resolve(appEntry),
    ]);
  }
  return registrar.setAsDefaultProtocolClient(DOHC_DEEP_LINK_SCHEME);
}
