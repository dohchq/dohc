import { app, session, type WebContents, type WebPreferences } from "electron";
import { APP_VIEWS_PER_WINDOW } from "../ipc/bridgeContract";

// A <webview> whose partition has this prefix asks for a browser view's admission. Any other asks for an app's.
export const BROWSER_LAUNCH_PREFIX = "dohc-launch:";
export type WebviewKind = "app" | "browser";

/** What main lets one <webview> in as. Nothing the renderer supplied reaches the guest. */
export interface WebviewAdmission {
  partition: string;
  preferences: WebPreferences;
  /** Electron loads no src, so the guest starts blank and the kind loads it once it attaches. */
  withoutSrc?: boolean;
  /** Takes the guest Electron created for this admission. False closes it. */
  attach(guest: WebContents): boolean;
}
type Admit = (owner: WebContents, params: Record<string, string>) => WebviewAdmission | undefined;

const kinds = new Map<WebviewKind, { admit: Admit; count(ownerId: number): number }>();
// How many guests each window may hold: fewer on a computer with little memory.
const limits = new Map<number, number>();
// The admission will-attach-webview granted. Electron creates its guest in the same tick, before anything else runs.
let admitted: { owner: WebContents; admission: WebviewAdmission } | undefined;

// Electron creates the guest before loading src, but emits did-attach-webview after loadURL. createGuest emits
// will-attach-webview and then creates the guest, which emits this, with nothing in between.
function takeGuest(_event: Electron.Event, guest: WebContents): void {
  if (guest.getType() !== "webview") return;
  const current = admitted;
  admitted = undefined;
  if (
    !current ||
    guest.hostWebContents !== current.owner ||
    guest.session !== session.fromPartition(current.admission.partition) ||
    !current.admission.attach(guest)
  )
    guest.close({ waitForBeforeUnload: false });
}

/** Lets one kind of guest through the gate. A later registration of the kind replaces it. */
export function registerWebviewKind(
  kind: WebviewKind,
  admit: Admit,
  count: (ownerId: number) => number,
): void {
  kinds.set(kind, { admit, count });
  if (!app.listeners("web-contents-created").includes(takeGuest))
    app.on("web-contents-created", takeGuest);
}

/** The guests of every kind a window holds or was issued. They share webviewLimit. */
export function webviewCount(ownerId: number): number {
  let total = 0;
  for (const { count } of kinds.values()) total += count(ownerId);
  return total;
}

/** How many guests of every kind the window may hold at once. */
export function webviewLimit(ownerId: number): number {
  return limits.get(ownerId) ?? APP_VIEWS_PER_WINDOW;
}

// This gate is present before the workspace renderer can create any guest.
export function installWebviewGate(owner: WebContents, limit = APP_VIEWS_PER_WINDOW): void {
  if (limits.has(owner.id)) return;
  limits.set(owner.id, limit);
  owner.once("destroyed", () => limits.delete(owner.id));
  owner.on("will-attach-webview", (event, preferences, params) => {
    admitted = undefined;
    const kind = params.partition?.startsWith(BROWSER_LAUNCH_PREFIX) ? "browser" : "app";
    const admission = kinds.get(kind)?.admit(owner, params);
    if (!admission) {
      event.preventDefault();
      return;
    }
    // Replace the entire renderer-supplied preference set, including preload and preloadURL.
    for (const key of Object.keys(preferences)) Reflect.deleteProperty(preferences, key);
    Object.assign(preferences, admission.preferences);
    for (const key of ["preload", "preloadURL", "webpreferences", "httpreferrer", "useragent"])
      Reflect.deleteProperty(params, key);
    if (admission.withoutSrc) Reflect.deleteProperty(params, "src");
    params.partition = admission.partition;
    const current = { owner, admission };
    admitted = current;
    // An admission Electron didn't use doesn't outlast the task.
    queueMicrotask(() => {
      if (admitted === current) admitted = undefined;
    });
  });
}
