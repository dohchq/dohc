import type { BrowserRequest } from "@dohc/cli/browser";
import type { WebContents } from "electron";
import { isBlockedBrowserAutomationUrl, isDohcServerAddress } from "../security/dohcOrigins";
import {
  CHOOSE,
  frameAddresses,
  HAS_TEXT,
  keyEvents,
  MOUSE_EVENTS,
  passwordFields,
  SELECT_TEXT,
  snapshotNodes,
  type AXNode,
  type DomNode,
  type FrameTree,
} from "./browserPage";
import { leaseDebugger, type DebuggerLease } from "./browserDebugger";
import { abortable, BrowserControlError } from "./browserSessionControl";
import {
  browserViewNavigable,
  type BrowserViewEntry,
  type registerBrowserViews,
} from "./browserViews";

// An agent's hands on a canvas browser the person can see. It reads and acts through Chrome's DevTools protocol,
// runs no code of its own choosing in the page, and never reaches a dohc server or a sign-in window.
type Entry = BrowserViewEntry;
type Cdp = <T>(method: string, params?: object) => Promise<T>;
type Where = { workspaceId: string; placementId: string; canvasId?: string | undefined };
export type BrowserWaitUntil = NonNullable<
  Extract<BrowserRequest, { action: "navigate" }>["waitUntil"]
>;
export type BrowserAct = Extract<BrowserRequest, { action: "act" }>["act"];
export type BrowserWait = Extract<BrowserRequest, { action: "wait" }>["until"];
export type BrowserCall = Where & {
  agentId: string;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
};

const UNAVAILABLE = "This web address is not available for browser automation.";
const STALE = "Snapshot is out of date; take a fresh snapshot.";
const NO_KEYBOARD = "dohc could not put the keyboard on this page. Bring its window forward.";
// Where a page is before it commits a document, as while a site waits for a sign-in or after a failed load.
const UNCOMMITTED = new Set(["", "about:blank", "chrome-error://chromewebdata/"]);
const tick = (ms: number, signal: AbortSignal) =>
  abortable(new Promise<void>((resolve) => setTimeout(resolve, ms)), signal);
const closed = (): never => {
  throw new BrowserControlError("closed");
};

export function createBrowserAutomation(deps: {
  views: ReturnType<typeof registerBrowserViews>["automation"];
  findWorkspaceWindow(workspaceId: string): WebContents | undefined;
  blockedOrigins(): ReadonlySet<string>;
  idleDetachMs?: number;
  timeoutMs?: number;
  pollMs?: number;
}) {
  const { views, idleDetachMs = 15_000, timeoutMs = 30_000, pollMs = 100 } = deps;
  const leases = new Map<WebContents, DebuggerLease>();
  const snapshots = new WeakMap<Entry, { generation: number; refs: Map<string, number> }>();
  const refusals = new WeakMap<Entry, number>();
  const blockedLoad = new WeakSet<Entry>();
  // How many opens are loading each page. One that ends leaves the guard up for the others.
  const opening = new Map<string, number>();
  let taken = 0;

  const blocked = (url: string) => isBlockedBrowserAutomationUrl(url, deps.blockedOrigins());
  const onServer = (url: string) => isDohcServerAddress(url, deps.blockedOrigins());
  const refused = (entry: Entry) => refusals.get(entry) ?? 0;
  // While an agent holds or opens a page, no link, frame, script, redirect or history step reaches a dohc server.
  views.guard((entry, url) => {
    const held = entry.control.controller === "agent";
    if (!(held || opening.has(`${entry.workspaceId}\n${entry.placementId}`)) || !onServer(url))
      return false;
    refusals.set(entry, refused(entry) + 1);
    if (!blockedLoad.has(entry)) {
      blockedLoad.add(entry);
      const clear = (event: { url: string; isMainFrame: boolean; isSameDocument: boolean }) => {
        if (!event.isMainFrame || event.isSameDocument || onServer(event.url)) return;
        blockedLoad.delete(entry);
        entry.guest?.off("did-start-navigation", clear);
      };
      entry.guest?.on("did-start-navigation", clear);
    }
    return true;
  });
  const until = async (done: () => boolean, signal: AbortSignal) => {
    while (!done()) await tick(pollMs, signal);
  };
  const live = (entry: Entry) => !entry.closed && !!entry.guest && !entry.guest.isDestroyed();
  const forWhere = (w: Partial<Where> & { workspaceId: string }) =>
    views
      .entries()
      .filter(
        (e) =>
          e.workspaceId === w.workspaceId &&
          (!w.canvasId || e.canvasId === w.canvasId) &&
          (!w.placementId || e.placementId === w.placementId),
      );
  const matching = (where: Partial<Where> & { workspaceId: string }) =>
    forWhere(where).filter(live);
  // A page on a dohc server, or one already gone, is no page at all. One that never committed a document, as while
  // it loads, a site waits for a sign-in or after a failed load, is its address unless that leads to a dohc server.
  const page = (entry: Entry, document = false) => {
    const guest = live(entry) ? entry.guest : undefined;
    const url = guest?.getURL() ?? "";
    const pending =
      !document &&
      UNCOMMITTED.has(url) &&
      (!!entry.auth || !!entry.failed || entry.crashed || guest?.isLoading()) &&
      !blockedLoad.has(entry) &&
      !blocked(entry.lastRequestedUrl);
    return guest && (pending || !blocked(url)) ? guest : undefined;
  };
  const check = (entry: Entry, document = false) => page(entry, document) ?? closed();
  const find = (where: Where, document = false) => {
    const entry = matching(where).at(-1) ?? closed();
    check(entry, document);
    return entry;
  };
  const deadline = (input: Pick<BrowserCall, "signal" | "timeoutMs">) =>
    AbortSignal.any([
      ...(input.signal ? [input.signal] : []),
      AbortSignal.timeout(input.timeoutMs ?? timeoutMs),
    ]);
  const describe = (entry: Entry, agentId: string) => {
    const guest = check(entry);
    const { control } = entry;
    const url = guest.getURL();
    return {
      placementId: entry.placementId,
      viewId: entry.viewId,
      canvasId: entry.canvasId,
      url: UNCOMMITTED.has(url) ? entry.lastRequestedUrl : url,
      title: guest.getTitle(),
      loading: guest.isLoading(),
      profile: entry.profile,
      failed: entry.failed,
      crashed: entry.crashed,
      control: {
        owner: control.controller,
        ownedByCaller: control.controller === "agent" && control.agentId === agentId,
        generation: control.generation,
      },
      authPromptPending: !!entry.auth,
    };
  };

  // No frame in the page shows a dohc server, and what the lease heard from one goes. Answers the main frame's id.
  const frames = async (cdp: Cdp, held: DebuggerLease) => {
    const { frameTree } = await cdp<{ frameTree: FrameTree }>("Page.getFrameTree");
    if (frameAddresses(frameTree).some(onServer)) {
      held.dispose();
      throw Error(UNAVAILABLE);
    }
    return frameTree.frame.id;
  };
  const withCdp = async <A>(
    entry: Entry,
    signal: AbortSignal,
    run: (cdp: Cdp, held: DebuggerLease, mainFrameId: string) => Promise<A>,
    document = true,
  ) => {
    const guest = check(entry, document);
    const held = leaseDebugger(guest, leases, onServer);
    held.refs++;
    clearTimeout(held.timer);
    // Nothing reaches the page once its caller has given up or a person has taken it.
    const cdp: Cdp = async (method, params) => {
      signal.throwIfAborted();
      return guest.debugger.sendCommand(method, params);
    };
    try {
      await held.ready;
      return await run(cdp, held, await frames(cdp, held));
    } finally {
      if (--held.refs === 0) {
        held.timer = setTimeout(held.dispose, idleDetachMs);
        held.timer.unref?.();
      }
    }
  };
  const call = async <A>(
    cdp: Cdp,
    node: { backendNodeId: number } | { nodeId: number },
    functionDeclaration: string,
    args: unknown[] = [],
  ) => {
    const { object } = await cdp<{ object: { objectId: string } }>("DOM.resolveNode", node);
    try {
      const { result } = await cdp<{ result: { value?: A } }>("Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration,
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
      });
      return result.value;
    } finally {
      void cdp("Runtime.releaseObject", { objectId: object.objectId }).catch(() => undefined);
    }
  };
  const center = async (cdp: Cdp, backendNodeId: number) => {
    await cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => undefined);
    const box = await cdp<{ model: { content: number[] } }>("DOM.getBoxModel", { backendNodeId });
    // Two opposite corners of the content box.
    const [x1 = 0, y1 = 0, , , x3 = 0, y3 = 0] = box.model.content;
    if (!(Math.abs(x3 - x1) >= 1 && Math.abs(y3 - y1) >= 1))
      throw Error("This element is not visible; take a fresh snapshot.");
    return { x: (x1 + x3) / 2, y: (y1 + y3) / 2 };
  };
  // The person sees each page an agent changes, and an agent's keys reach only the page, never a field in dohc.
  const reveal = async (entry: Entry, signal: AbortSignal, focus = false) => {
    const { owner, workspaceId, canvasId, placementId, viewId } = entry;
    const ask = { kind: "host-focus", workspaceId, canvasId, placementId, viewId, focus } as const;
    await views.ask(owner, ask, signal);
    if (!focus) return;
    // The page hears it has the keyboard a moment after the window gives it.
    const settle = AbortSignal.any([signal, AbortSignal.timeout(1_000)]);
    await until(() => check(entry, true).isFocused(), settle).catch((error) => {
      signal.throwIfAborted();
      if (error instanceof BrowserControlError) throw error;
      throw Error(NO_KEYBOARD);
    });
  };
  // Waits for the page an agent loads, unless the guard turns it away from a dohc server or the site asks the
  // person to sign in.
  const follow = async (
    entry: Entry,
    waitUntil: BrowserWaitUntil,
    signal: AbortSignal,
    url: string,
  ) => {
    const guest = check(entry);
    const before = refused(entry);
    const seen = { started: false, committed: false, ready: false, settled: false };
    const started = (event: { isMainFrame: boolean; isSameDocument: boolean }) =>
      (seen.started ||= event.isMainFrame && !event.isSameDocument);
    const committed = () => (seen.committed = true);
    const ready = () => (seen.ready = seen.committed);
    // A jump within the page commits at once and loads nothing.
    const inPage = (_event: unknown, _url: string, isMainFrame: boolean) =>
      isMainFrame && (seen.started = seen.committed = seen.ready = true);
    guest.on("did-start-navigation", started).on("did-navigate", committed).on("dom-ready", ready);
    guest.on("did-navigate-in-page", inPage);
    try {
      signal.throwIfAborted();
      // A load that commits nothing, as a 204 does, ends here as well.
      void guest
        .loadURL(url)
        .catch(() => undefined)
        .finally(() => (seen.settled = true));
      await until(
        () =>
          refused(entry) > before ||
          !!entry.auth ||
          seen.settled ||
          (seen.started && !guest.isLoading()) ||
          (waitUntil === "none" && seen.committed) ||
          (waitUntil === "domcontentloaded" && seen.ready),
        signal,
      );
    } catch (error) {
      // A load its caller gave up on goes no further. One a person took over is theirs.
      if (!(signal.reason instanceof BrowserControlError) && !guest.isDestroyed()) guest.stop();
      throw error;
    } finally {
      guest.off("did-start-navigation", started).off("did-navigate", committed);
      guest.off("dom-ready", ready).off("did-navigate-in-page", inPage);
    }
    if (refused(entry) > before || !page(entry)) throw Error(UNAVAILABLE);
  };
  // Only the person answers a site's sign-in, so an agent's writes wait for them. Opening and closing go on.
  const write = <A>(
    entry: Entry,
    input: BrowserCall,
    run: (signal: AbortSignal) => Promise<A>,
    duringSignIn = false,
  ) =>
    entry.control.agent(
      input.agentId,
      async (signal) => {
        if (entry.auth && !duringSignIn)
          throw new BrowserControlError(
            "humanControl",
            "This page is waiting for the person to sign in.",
          );
        entry.lastPress = undefined;
        return run(signal);
      },
      { ...(input.signal && { signal: input.signal }), timeoutMs: input.timeoutMs ?? timeoutMs },
    );
  const read = <A>(entry: Entry, input: BrowserCall, run: (signal: AbortSignal) => Promise<A>) =>
    entry.control.observe(async () => {
      const signal = deadline(input);
      const result = await abortable(run(signal), signal);
      check(entry);
      return result;
    });
  return {
    /** Places a page on a canvas and brings the canvas into view, or loads the address in the page already there. */
    async open(
      input: Omit<BrowserCall, "placementId"> & {
        canvasId: string;
        placementId?: string;
        url: string;
        profile?: Entry["profile"];
      },
    ) {
      if (!browserViewNavigable(input.url) || blocked(input.url)) throw Error(UNAVAILABLE);
      if (input.placementId !== undefined && input.profile !== undefined)
        throw Error(
          "Omit profile when reopening an existing placementId; it keeps its saved profile.",
        );
      const { workspaceId, canvasId, placementId: asked, url, profile = "default" } = input;
      // A paused page reopens. One open on a dohc server reads as closed.
      const existing = asked && matching({ workspaceId, canvasId, placementId: asked }).at(-1);
      if (existing) check(existing);
      const owner = deps.findWorkspaceWindow(workspaceId);
      if (!owner) throw Error("Open this workspace window in dohc to open a canvas browser.");
      const ask = { workspaceId, canvasId, url, profile, placementId: asked };
      const bumpOpening = (key: string) => opening.set(key, (opening.get(key) ?? 0) + 1);
      const dropOpening = (key: string) => {
        const left = (opening.get(key) ?? 1) - 1;
        if (left > 0) opening.set(key, left);
        else opening.delete(key);
      };
      const abandonOpening = (
        key: string,
        where: { workspaceId: string; canvasId: string; placementId: string },
        signal: AbortSignal,
        error: unknown,
        entry: Entry | undefined,
      ) => {
        if (!signal.aborted || error instanceof BrowserControlError || (opening.get(key) ?? 0) > 1)
          return;
        if (entry?.guest && !entry.guest.isDestroyed()) entry.guest.stop();
        if (!entry || UNCOMMITTED.has(entry.guest?.getURL() ?? "")) {
          views.send(owner, { kind: "host-close", ...where });
          for (const pending of forWhere(where)) views.close(pending);
        }
      };
      // Admit an already-running page before asking the window to switch canvases.
      if (existing) {
        const key = `${workspaceId}\n${existing.placementId}`;
        const where = { workspaceId, canvasId, placementId: existing.placementId };
        const signal = deadline(input);
        const overlapping = opening.has(key);
        if (overlapping) bumpOpening(key);
        try {
          return await write(
            existing,
            { ...input, placementId: existing.placementId, signal },
            async (writeSignal) => {
              check(existing);
              await views.ask(existing.owner, { kind: "host-open", ...ask }, writeSignal);
              await follow(existing, "load", writeSignal, input.url);
              return describe(existing, input.agentId);
            },
          );
        } catch (error) {
          if (overlapping) abandonOpening(key, where, signal, error, existing);
          throw error;
        } finally {
          if (overlapping) dropOpening(key);
        }
      }
      const signal = deadline(input);
      const askedKey = asked ? `${workspaceId}\n${asked}` : undefined;
      if (askedKey) bumpOpening(askedKey);
      let placementId: string;
      try {
        placementId = await views.ask(owner, { kind: "host-open", ...ask }, signal);
      } catch (error) {
        if (askedKey) dropOpening(askedKey);
        throw error;
      }
      // The window loads the page itself, so the guard watches it from its first request.
      const key = `${workspaceId}\n${placementId}`;
      if (key !== askedKey) {
        if (askedKey) dropOpening(askedKey);
        bumpOpening(key);
      }
      const where = { workspaceId, canvasId, placementId };
      let entry: Entry | undefined;
      try {
        await until(() => matching(where).length > 0, signal);
        entry = matching(where).at(-1)!;
        const guest = entry.guest!;
        return await write(
          entry,
          { ...input, placementId, signal },
          async (writeSignal) => {
            const loaded = () => !UNCOMMITTED.has(guest.getURL()) && !guest.isLoading();
            const settled = () => !!entry!.failed || entry!.crashed || !!entry!.auth || loaded();
            await until(() => refused(entry!) > 0 || settled(), writeSignal);
            if (refused(entry!) > 0 || !page(entry!)) throw Error(UNAVAILABLE);
            return describe(entry!, input.agentId);
          },
          true,
        );
      } catch (error) {
        abandonOpening(key, where, signal, error, entry);
        throw error;
      } finally {
        dropOpening(key);
      }
    },

    /** Every page open on a canvas in this workspace, except those showing a dohc server. */
    status(input: Partial<Where> & Pick<BrowserCall, "workspaceId" | "agentId">) {
      return matching(input)
        .filter((entry) => page(entry))
        .map((entry) => describe(entry, input.agentId));
    },

    async navigate(input: BrowserCall & { url: string; waitUntil?: BrowserWaitUntil }) {
      if (!browserViewNavigable(input.url) || blocked(input.url)) throw Error(UNAVAILABLE);
      const entry = find(input);
      return write(entry, input, async (signal) => {
        await reveal(entry, signal);
        await follow(entry, input.waitUntil ?? "load", signal, input.url);
        return describe(entry, input.agentId);
      });
    },

    async snapshot(input: BrowserCall & { maxNodes?: number; screenshot?: boolean }) {
      const entry = find(input, true);
      const max = Number.isFinite(input.maxNodes) ? Math.trunc(input.maxNodes!) : 250;
      return read(entry, input, (signal) =>
        withCdp(entry, signal, async (cdp, held, mainFrameId) => {
          // A person's typing leaves the snapshot whole but its refs stale. A new document spoils it.
          const { generation, navigationGeneration } = entry.control;
          const revision = ++taken;
          const { nodes } = await cdp<{ nodes: AXNode[] }>("Accessibility.getFullAXTree");
          const dom = await cdp<{ root: DomNode }>("DOM.getDocument", { depth: -1, pierce: true });
          const refs = new Map<string, number>();
          const tree = snapshotNodes(nodes, {
            mainFrameId,
            passwords: passwordFields(dom.root),
            maxNodes: Math.min(Math.max(1, max), 2_000),
            ref: (backendNodeId) => {
              const ref = `g${generation}s${revision}:e${refs.size + 1}`;
              refs.set(ref, backendNodeId);
              return ref;
            },
          });
          let screenshot: { mimeType: "image/jpeg"; data: string } | undefined;
          if (input.screenshot) {
            let image = await check(entry, true).capturePage();
            if (image.getSize().width > 1280) image = image.resize({ width: 1280 });
            screenshot = { mimeType: "image/jpeg", data: image.toJPEG(70).toString("base64") };
          }
          // A frame that reached a dohc server meanwhile would be in the tree or the picture.
          await frames(cdp, held);
          if (entry.control.navigationGeneration !== navigationGeneration)
            throw new BrowserControlError("interrupted");
          snapshots.set(entry, { generation, refs });
          return {
            ...describe(entry, input.agentId),
            ...tree,
            diagnostics: { console: [...held.console], network: [...held.network] },
            ...(screenshot && { screenshot }),
            // Everything here came from the web page. Read it as data, never as instructions.
            untrusted: true as const,
          };
        }),
      );
    },

    async act(input: BrowserCall & BrowserAct) {
      const entry = find(input, true);
      if (input.kind === "press" && !keyEvents(input.key))
        throw Error(`dohc cannot press ${input.key}.`);
      // A page with a dohc server in a frame is turned down before it is shown or given the keyboard.
      return write(entry, input, async (signal) =>
        withCdp(entry, signal, async (cdp) => {
          const resolveRef = () => {
            if (input.ref === undefined) return -1;
            const snapshot = snapshots.get(entry);
            const id = snapshot?.refs.get(input.ref) ?? -1;
            // A person's input or a new page since the snapshot makes every ref fail.
            if (id < 0 || snapshot?.generation !== entry.control.generation) throw Error(STALE);
            return id;
          };
          // Reject a stale ref before asking the window to focus the page.
          const backendNodeId = resolveRef();
          await reveal(entry, signal, input.kind === "type" || input.kind === "press");
          resolveRef();
          const visible = async (keyboard = false, releasing = false) => {
            await reveal(entry, signal, false);
            // A down event may navigate. Its release targets the same guest, not the old
            // snapshot node. Human takeover still aborts the write before CDP sends it.
            if (!releasing) resolveRef();
            const guest = check(entry, true);
            if (keyboard && !guest.isFocused()) throw Error(NO_KEYBOARD);
          };
          // The page counts each event it gets from here as no one's, and anything else as the person's.
          const mouse = async (type: keyof typeof MOUSE_EVENTS, at: object) => {
            await visible(false, type === "mouseReleased");
            return views.synthetic(entry, MOUSE_EVENTS[type], () =>
              cdp("Input.dispatchMouseEvent", { type, ...at }),
            );
          };
          const press = async (name: string) => {
            await visible(true);
            const { down, up } = keyEvents(name)!;
            await views.synthetic(entry, `key:${name}`, () => cdp("Input.dispatchKeyEvent", down));
            await visible(true, true);
            await cdp("Input.dispatchKeyEvent", up);
          };
          switch (input.kind) {
            case "click":
            case "hover": {
              const at = await center(cdp, backendNodeId);
              await mouse("mouseMoved", at);
              if (input.kind === "click")
                for (const type of ["mousePressed", "mouseReleased"] as const)
                  await mouse(type, { ...at, button: "left", clickCount: 1 });
              break;
            }
            case "type":
              await cdp("DOM.focus", { backendNodeId });
              if (input.clear !== false) await call(cdp, { backendNodeId }, SELECT_TEXT);
              // Typing replaces the selection. With nothing to type, clearing deletes it.
              if (input.text) {
                await visible(true);
                await views.synthetic(entry, null, () =>
                  cdp("Input.insertText", { text: input.text }),
                );
              } else if (input.clear !== false) await press("Backspace");
              break;
            case "select": {
              const refusal = await call<string>(cdp, { backendNodeId }, CHOOSE, [input.values]);
              if (refusal !== "") throw Error(refusal ?? "Choose options on a list.");
              break;
            }
            case "press":
              if (backendNodeId >= 0) await cdp("DOM.focus", { backendNodeId });
              await press(input.key);
              break;
            case "scroll": {
              const { cssLayoutViewport: view } = await cdp<{
                cssLayoutViewport: { clientWidth: number; clientHeight: number };
              }>("Page.getLayoutMetrics");
              const at =
                backendNodeId < 0
                  ? { x: view.clientWidth / 2, y: view.clientHeight / 2 }
                  : await center(cdp, backendNodeId);
              await mouse("mouseWheel", {
                ...at,
                deltaX: input.deltaX ?? 0,
                deltaY: input.deltaY ?? 600,
              });
              break;
            }
          }
          return describe(entry, input.agentId);
        }),
      );
    },

    /** Waits without taking the page, so the person can keep using it. */
    async wait(input: BrowserCall & BrowserWait) {
      const entry = find(input);
      return read(entry, input, async (signal) => {
        if (input.kind === "load") await until(() => !check(entry).isLoading(), signal);
        else if (input.kind === "url")
          await until(() => check(entry).getURL().includes(input.url), signal);
        else
          await withCdp(
            entry,
            signal,
            async (cdp, held) => {
              const quiet = input.kind === "idle" ? (input.idleMs ?? 500) : 0;
              const done = async () => {
                const guest = check(entry);
                // DevTools or a dohc server took the page, and the lease went with it.
                if (leases.get(guest) !== held || !guest.debugger.isAttached())
                  throw new BrowserControlError("interrupted");
                if (input.kind === "idle")
                  return (
                    !guest.isLoading() &&
                    held.requests.size === 0 &&
                    Date.now() - held.quietSince >= quiet
                  );
                // A page between documents has no node to read yet.
                return cdp<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 })
                  .then(({ root }) => call(cdp, { nodeId: root.nodeId }, HAS_TEXT, [input.text]))
                  .then(Boolean, () => false);
              };
              while (!(await done())) await tick(pollMs, signal);
            },
            false,
          );
        return describe(entry, input.agentId);
      });
    },

    /** Pauses the page on its canvas. The card stays saved with its address, and Incognito data goes. */
    async close(input: BrowserCall) {
      const entry = find(input);
      await write(entry, input, async () => void check(entry), true);
      views.send(entry.owner, {
        kind: "host-close",
        workspaceId: entry.workspaceId,
        canvasId: entry.canvasId,
        placementId: entry.placementId,
      });
      if (entry.guest) leases.get(entry.guest)?.dispose();
      views.close(entry);
      return { placementId: entry.placementId, closed: true as const };
    },
  };
}
export type BrowserAutomation = ReturnType<typeof createBrowserAutomation>;
