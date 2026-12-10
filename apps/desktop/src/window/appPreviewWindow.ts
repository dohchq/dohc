import { BrowserWindow, session } from "electron";
import { BLOCK_WEBRTC_SCRIPT } from "../security/blockWebRtc";
import {
  allowRequestUrl,
  deadProxy,
  gateGuestNavigation,
  releaseChildFrame,
  warmUpGuest,
} from "./appFrontendVerifyBrowser";
import { appViewGuestPreferences, hardenAppSession } from "./appViews";

const PARTITION = "dohc-app-preview";
type Preview = { owner: string; guest?: { id: number; origin: string }; close(): Promise<void> };

// One preview across dohc. Teardowns run in order, and the next preview opens after the last one
// cleared the partition, so storage is never cleared under a live preview.
let shown: Preview | null = null;
let settled = Promise.resolve();
let configured = false;

function previewSession(): Electron.Session {
  const isolated = session.fromPartition(PARTITION);
  if (configured) return isolated;
  hardenAppSession(isolated);
  isolated.webRequest.onBeforeRequest((details, callback) => {
    const guest = shown?.guest;
    callback({
      cancel:
        !guest ||
        (details.webContentsId !== undefined && details.webContentsId !== guest.id) ||
        !allowRequestUrl(details.url, details.resourceType, guest.origin),
    });
  });
  configured = true;
  return isolated;
}

/** A preview belongs to the review in the renderer session that opened it, and closes once that
 * session retires or its workspace stops. */
export function previewOwner(
  caller: string,
  operation: { signal: AbortSignal; session: { generation: number; signal: AbortSignal } },
  previewId: string,
) {
  return {
    owner: `${caller}:${operation.session.generation}:${previewId}`,
    signal: AbortSignal.any([operation.signal, operation.session.signal]),
  };
}

/** Closes the preview, or only the owner's preview when an owner is given. */
export function closeAppPreview(owner?: string): Promise<void> {
  const prior = shown;
  if (!prior || (owner !== undefined && prior.owner !== owner)) return settled;
  shown = null;
  return prior.close();
}

/** Opens a window on a dry-run session that reaches only its own loopback origin. "closed" means
 * another preview or a close replaced this one before it opened. */
export async function openAppPreview(input: {
  owner: string;
  title: string;
  signal: AbortSignal;
  start(signal: AbortSignal): Promise<{ url: string; stop(): Promise<void> }>;
}): Promise<"opened" | "closed"> {
  input.signal.throwIfAborted();
  const setup = new AbortController();
  const signal = AbortSignal.any([setup.signal, input.signal]);
  const isolated = previewSession();
  let launched: Awaited<ReturnType<typeof input.start>> | undefined;
  let window: BrowserWindow | undefined;
  let closing: Promise<void> | undefined;
  const preview: Preview = {
    owner: input.owner,
    close() {
      if (closing) return closing;
      setup.abort();
      input.signal.removeEventListener("abort", retire);
      closing = settled = settled.then(async () => {
        if (window && !window.isDestroyed()) window.destroy();
        await launched?.stop().catch(() => {});
        await isolated.setProxy(deadProxy()).catch(() => {});
        await isolated.closeAllConnections().catch(() => {});
        await Promise.all([
          isolated.clearStorageData().catch(() => {}),
          isolated.clearCache().catch(() => {}),
        ]);
      });
      return closing;
    },
  };
  const retire = () => {
    if (shown === preview) shown = null;
    void preview.close();
  };
  input.signal.addEventListener("abort", retire, { once: true });
  void shown?.close();
  shown = preview;
  const live = async <T>(work: Promise<T>): Promise<T> => {
    const value = await work;
    signal.throwIfAborted();
    return value;
  };
  try {
    await live(settled);
    launched = await input.start(signal);
    if (signal.aborted) await launched.stop();
    signal.throwIfAborted();
    const { host, origin } = new URL(launched.url);
    await live(isolated.setProxy(deadProxy(host)));
    window = new BrowserWindow({
      title: input.title,
      show: false,
      width: 1100,
      height: 800,
      webPreferences: appViewGuestPreferences(PARTITION, true),
    });
    window.removeMenu();
    window.on("page-title-updated", (event) => event.preventDefault());
    window.once("closed", retire);
    const wc = window.webContents;
    preview.guest = { id: wc.id, origin };
    wc.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    await warmUpGuest(wc, live);
    gateGuestNavigation(wc, origin);
    const send = (method: string, params: object = {}, sessionId?: string) =>
      wc.debugger.sendCommand(method, params, sessionId);
    wc.debugger.attach("1.3");
    // A frame that went away before it got the WebRTC block can't run; one still here closes the preview.
    const attached = new Set<string>();
    wc.debugger.on("message", (_event, method: string, params: { sessionId?: unknown }) => {
      const child = params.sessionId;
      if (typeof child !== "string") return;
      if (method === "Target.detachedFromTarget") attached.delete(child);
      if (method !== "Target.attachedToTarget") return;
      attached.add(child);
      releaseChildFrame(send, child, ["Page"], () => attached.has(child) && retire());
    });
    await live(send("Page.enable"));
    await live(send("Page.addScriptToEvaluateOnNewDocument", { source: BLOCK_WEBRTC_SCRIPT }));
    const autoAttach = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
    await live(send("Target.setAutoAttach", autoAttach));
    window.show();
    await live(wc.loadURL(launched.url));
    return "opened";
  } catch (error) {
    const replaced = setup.signal.aborted && !input.signal.aborted;
    retire();
    await preview.close();
    if (replaced) return "closed";
    throw error;
  }
}
