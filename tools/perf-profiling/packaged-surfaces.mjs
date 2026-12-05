import { createHash } from "node:crypto";

// observeSurface, observeSearchSubmit and seededPostThreadId are serialized by Playwright into
// the renderer. Keep them self-contained: no module-scope references.

// Waits until `target` has `minCount` matches, the first one visible, optionally focused, holding
// `value`, with the first `countSelector` element's text containing `firstTextMatches` in order, or
// with the first match's text equal to `textEquals`, ignoring case.
// The predicate runs at installation, on DOM mutations, on focus changes and in every animation
// frame, so a change without a mutation (an entrance animation's opacity, a focus from an effect)
// is seen within one frame. A painted time is the first animation-frame callback after the
// predicate matched, so within one frame of the paint that first shows the surface. `matchedIn`
// records which check saw the match: 'install', 'frame', 'mutation' or 'focus'; the end rule is
// the same for all four. Visible means the first frame where no ancestor computes to opacity 0;
// `entranceAnimating` records whether an animation was still running at that frame.
// `trigger` records the first keydown or mousedown (`triggerKey` filters keydown) seen after
// installation. `fullCount` adds a second milestone, reached when `target` has that many matches;
// both milestones share the trigger. When only the second milestone misses the deadline, the
// result carries `fullTimedOut: true` instead of rejecting.
export function observeSurface({
  trigger = null,
  triggerKey = null,
  target,
  minCount = 1,
  fullCount = null,
  focused = null,
  value = null,
  firstTextMatches = null,
  textEquals = null,
  countSelector = null,
  timeoutMs = 60000,
}) {
  const installedMs = performance.now();
  return new Promise((resolve, reject) => {
    const eventName = { keydown: "keydown", click: "mousedown", null: null }[trigger];
    if (eventName === undefined) {
      reject(Error(`Unknown trigger: ${trigger}`));
      return;
    }
    let finished = false,
      loop = null,
      triggerMs = null,
      triggerTrusted = null,
      found = null,
      entranceAnimating = null;
    const frames = new Set();
    const first = { matchedMs: null, matchedIn: null, paintedMs: null },
      full = { matchedMs: null, matchedIn: null, paintedMs: null };
    const onTrigger = (event) => {
      if (
        triggerMs !== null ||
        (triggerKey !== null && event.key?.toLowerCase() !== triggerKey.toLowerCase())
      )
        return;
      triggerMs = performance.now();
      triggerTrusted = event.isTrusted;
    };
    const onFocus = () => check("focus");
    const observer = new MutationObserver(() => check("mutation"));
    const finish = (error, result) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      observer.disconnect();
      if (loop !== null) cancelAnimationFrame(loop);
      for (const frame of frames) cancelAnimationFrame(frame);
      if (eventName) window.removeEventListener(eventName, onTrigger, true);
      window.removeEventListener("focusin", onFocus, true);
      if (error) reject(error);
      else resolve(result);
    };
    const firstOf = (selector) => document.querySelector(selector);
    const result = (fullTimedOut) => ({
      timeOrigin: performance.timeOrigin,
      installedMs,
      triggerMs,
      triggerTrusted,
      matchedMs: first.matchedMs,
      matchedIn: first.matchedIn,
      paintedMs: first.paintedMs,
      fullCount,
      fullMatchedMs: full.matchedMs,
      fullMatchedIn: full.matchedIn,
      fullPaintedMs: full.paintedMs,
      fullTimedOut,
      entranceAnimating,
      matchedCount: found.length,
      count: document.querySelectorAll(countSelector ?? target).length,
      text: (found[0].textContent ?? "").trim().slice(0, 200),
      firstText:
        firstOf(countSelector ?? target)
          ?.textContent?.trim()
          .slice(0, 200) ?? null,
    });
    const deadline = setTimeout(() => {
      if (first.paintedMs !== null) finish(null, result(true));
      else finish(Error(`Surface did not render within ${timeoutMs}ms: ${target}`));
    }, timeoutMs);
    const visible = (element) => {
      if (
        !element ||
        !element.isConnected ||
        element.closest('[hidden], [inert], [aria-hidden="true"]')
      )
        return false;
      for (let node = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.visibility === "collapse" ||
          style.opacity === "0" ||
          style.contentVisibility === "hidden"
        )
          return false;
      }
      const rect = element.getBoundingClientRect();
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < innerHeight &&
        rect.left < innerWidth
      );
    };
    const animating = (element) => {
      for (let node = element; node; node = node.parentElement) {
        if (
          typeof node.getAnimations === "function" &&
          node.getAnimations().some((animation) => animation.playState === "running")
        )
          return true;
      }
      return false;
    };
    const inOrder = (text, characters) => {
      const haystack = text.toLowerCase();
      let at = 0;
      for (const character of characters.toLowerCase()) {
        at = haystack.indexOf(character, at);
        if (at < 0) return false;
        at++;
      }
      return true;
    };
    const matches = () => {
      if (document.visibilityState !== "visible" || (eventName && triggerMs === null)) return null;
      const nodes = document.querySelectorAll(target);
      if (nodes.length < minCount || !visible(nodes[0])) return null;
      if (focused !== null && !document.activeElement?.matches(focused)) return null;
      if (value !== null && nodes[0].value !== value) return null;
      if (
        textEquals !== null &&
        (nodes[0].textContent ?? "").toLowerCase() !== textEquals.toLowerCase()
      )
        return null;
      if (
        firstTextMatches !== null &&
        !inOrder(firstOf(countSelector ?? target)?.textContent ?? "", firstTextMatches)
      )
        return null;
      return nodes;
    };
    const fullReached = () => document.querySelectorAll(target).length >= fullCount;
    const complete = () => {
      if (first.paintedMs !== null && (fullCount === null || full.paintedMs !== null))
        finish(null, result(false));
    };
    const afterPaint = (milestone, source, stillValid) => {
      milestone.matchedMs = performance.now();
      milestone.matchedIn = source;
      const frame = requestAnimationFrame(() => {
        frames.delete(frame);
        try {
          if (!stillValid()) {
            milestone.matchedMs = null;
            return;
          }
          milestone.paintedMs = performance.now();
          complete();
        } catch (error) {
          finish(error);
        }
      });
      frames.add(frame);
    };
    const check = (source) => {
      if (finished) return;
      try {
        if (first.matchedMs === null) {
          found = matches();
          if (!found) return;
          entranceAnimating = animating(found[0]);
          afterPaint(first, source, () => matches() !== null);
        }
        if (fullCount !== null && full.matchedMs === null && fullReached())
          afterPaint(full, source, fullReached);
      } catch (error) {
        finish(error);
      }
    };
    const frameLoop = () => {
      loop = null;
      check("frame");
      if (!finished) loop = requestAnimationFrame(frameLoop);
    };
    if (eventName) window.addEventListener(eventName, onTrigger, true);
    window.addEventListener("focusin", onFocus, true);
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    check("install");
    if (!finished) loop = requestAnimationFrame(frameLoop);
  });
}

// Install before the query is submitted with Enter. Records the Enter keydown, then the first
// visible result row and the complete state of the search issued after it, each at the first
// animation-frame callback after its predicate matched, as in observeSurface.
// `debounceFiredBeforeSubmit` is true when search-as-you-type already replaced the search id
// between installation and Enter. `statesSeen` lists the view states after submit;
// `sawUpdating` means the settled time includes the renderer's retry backoff.
export function observeSearchSubmit({ timeoutMs = 120000 } = {}) {
  const installedMs = performance.now();
  return new Promise((resolve, reject) => {
    const view = () => document.querySelector('[data-testid="search-view"]');
    if (!view() || !document.querySelector('[data-testid="search-input"]')) {
      reject(Error("Search view is not open"));
      return;
    }
    const result = {
      timeOrigin: performance.timeOrigin,
      installedMs,
      searchIdAtInstall: view().dataset.searchId ?? "",
      submitMs: null,
      submitTrusted: null,
      stateAtSubmit: null,
      searchIdAtSubmit: null,
      debounceFiredBeforeSubmit: null,
      searchId: null,
      searchIdChanges: 0,
      statesSeen: [],
      sawUpdating: null,
      firstResultMs: null,
      firstResultMatchedIn: null,
      firstResultPaintedMs: null,
      settledMs: null,
      settledMatchedIn: null,
      settledPaintedMs: null,
      rowsRendered: null,
      summary: null,
      limitHit: null,
      emptyState: null,
    };
    let finished = false,
      settling = false,
      loop = null;
    const frames = new Set();
    const observer = new MutationObserver(() => check("mutation"));
    const finish = (error, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      observer.disconnect();
      if (loop !== null) cancelAnimationFrame(loop);
      for (const frame of frames) cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKeydown, true);
      if (error) reject(error);
      else resolve(value);
    };
    const deadline = setTimeout(
      () => finish(Error(`Search did not settle within ${timeoutMs}ms`)),
      timeoutMs,
    );
    const visible = (element) => {
      if (
        !element ||
        !element.isConnected ||
        element.closest('[hidden], [inert], [aria-hidden="true"]')
      )
        return false;
      for (let node = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.visibility === "collapse" ||
          style.opacity === "0" ||
          style.contentVisibility === "hidden"
        )
          return false;
      }
      const rect = element.getBoundingClientRect();
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < innerHeight &&
        rect.left < innerWidth
      );
    };
    const afterPaint = (done) => {
      const frame = requestAnimationFrame(() => {
        frames.delete(frame);
        try {
          done(performance.now());
        } catch (error) {
          finish(error);
        }
      });
      frames.add(frame);
    };
    const onKeydown = (event) => {
      if (
        event.key !== "Enter" ||
        result.submitMs !== null ||
        !event.target?.matches?.('[data-testid="search-input"]')
      )
        return;
      result.submitMs = performance.now();
      result.submitTrusted = event.isTrusted;
      const current = view();
      result.stateAtSubmit = current?.dataset.state ?? null;
      result.searchIdAtSubmit = current?.dataset.searchId ?? "";
      result.debounceFiredBeforeSubmit = result.searchIdAtSubmit !== result.searchIdAtInstall;
    };
    const check = (source) => {
      if (finished || settling || result.submitMs === null) return;
      try {
        const current = view();
        if (!current) throw Error("Search view unmounted during the search");
        const id = current.dataset.searchId ?? "";
        if (!id || id === result.searchIdAtSubmit) return;
        if (result.searchId !== id) {
          if (result.searchId !== null) result.searchIdChanges++;
          result.searchId = id;
        }
        const state = current.dataset.state ?? "";
        if (state && result.statesSeen.at(-1) !== state) result.statesSeen.push(state);
        if (result.firstResultMs === null) {
          const row = current.querySelector('[data-testid="search-result-row"]');
          if (row && visible(row)) {
            result.firstResultMs = performance.now();
            result.firstResultMatchedIn = source;
            afterPaint((now) => {
              result.firstResultPaintedMs ??= now;
            });
          }
        }
        if (state !== "complete") return;
        settling = true;
        result.settledMs = performance.now();
        result.settledMatchedIn = source;
        afterPaint((now) => {
          const settled = view();
          result.settledPaintedMs = now;
          result.sawUpdating = result.statesSeen.includes("updating");
          result.rowsRendered =
            settled?.querySelectorAll('[data-testid="search-result-row"]').length ?? null;
          result.summary =
            settled?.querySelector('[data-testid="search-summary"]')?.textContent?.trim() ?? null;
          result.limitHit = Boolean(settled?.querySelector('[data-testid="search-cap-notice"]'));
          result.emptyState = Boolean(settled?.querySelector('[data-testid="search-empty-state"]'));
          finish(null, result);
        });
      } catch (error) {
        finish(error);
      }
    };
    const frameLoop = () => {
      loop = null;
      check("frame");
      if (!finished) loop = requestAnimationFrame(frameLoop);
    };
    window.addEventListener("keydown", onKeydown, true);
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    check("install");
    if (!finished) loop = requestAnimationFrame(frameLoop);
  });
}

// Counts the renderer's listWorkspaceFiles calls in `window.__dohcListingCalls` when the preload
// bridge lets the harness wrap that method. A read-only bridge reports `observable: false`.
export function countListWorkspaceFiles() {
  const api = window.dohcDesktop;
  const original = api?.listWorkspaceFiles;
  const counter = (window.__dohcListingCalls = { observable: false, calls: 0, reason: null });
  if (typeof original !== "function") {
    counter.reason = "The bridge has no listWorkspaceFiles method";
    return counter;
  }
  try {
    api.listWorkspaceFiles = (...args) => {
      counter.calls++;
      return original(...args);
    };
  } catch (error) {
    counter.reason = `The bridge refused the wrapper: ${error.message}`;
    return counter;
  }
  counter.observable = api.listWorkspaceFiles !== original;
  if (!counter.observable) counter.reason = "The bridge kept its own listWorkspaceFiles";
  return counter;
}

// The CLI reports its own `th_` handle for a thread while the DOM carries the engine id, so the
// seeded post is found by the title the DOM shows and the harness clicks the id the DOM holds.
export function seededPostThreadId({ title }) {
  const cards = [
    ...document.querySelectorAll(
      '[data-testid="chats-channel-view"] [data-testid="chats-post-card"]',
    ),
  ].filter(
    (card) => card.querySelector('[data-testid="chats-post-title"]')?.textContent?.trim() === title,
  );
  if (cards.length !== 1)
    throw Error(`Expected one post titled ${JSON.stringify(title)}, found ${cards.length}`);
  return cards[0].dataset.threadId;
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
function base32(bytes) {
  let bits = 0,
    value = 0,
    out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(value >>> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out;
}
// The engine accepts any `rec_` plus 26 lowercase base32 characters; a pre-minted id keeps
// the fixture bytes stable and spares the engine a write-back per record on first open.
export function recordId(seed) {
  return `rec_${base32(createHash("sha256").update(seed).digest().subarray(0, 16))}`;
}

const STATUSES = ["Todo", "Doing", "Done"];
export function collectionFixtureFiles(count, folder = "records") {
  const files = [
    {
      path: `${folder}/collection.yaml`,
      content:
        "version: 1\nname: Records\nfields:\n  Name:\n    type: text\n  Status:\n    type: select\n    options: [Todo, Doing, Done]\n  Priority:\n    type: number\n  Done:\n    type: checkbox\n  Due:\n    type: date\nviews:\n  - name: Table\n    kind: table\n",
    },
  ];
  for (let n = 1; n <= count; n++) {
    const due = `2026-${String(1 + (n % 12)).padStart(2, "0")}-${String(1 + (n % 28)).padStart(2, "0")}`;
    files.push({
      path: `${folder}/record-${String(n).padStart(6, "0")}.md`,
      content: `---\nid: ${recordId(`${folder}/${n}`)}\nName: Record ${n}\nStatus: ${STATUSES[n % 3]}\nPriority: ${n % 5}\nDone: ${n % 2 === 0}\nDue: "${due}"\n---\n# Record ${n}\n\nPerformance text.\n`,
    });
  }
  return files;
}

export function classifyProcess(process, appPid) {
  const command = process.commandLine ?? "";
  if (process.pid === appPid) return "main";
  if (/dohc-workspace-engine/i.test(`${process.name ?? ""} ${process.path ?? ""}`)) return "engine";
  const type = command.match(/--type=([a-z-]+)/)?.[1];
  return type === "renderer"
    ? "renderer"
    : type === "gpu-process"
      ? "gpu"
      : type === "utility"
        ? "utility"
        : type === "crashpad-handler"
          ? "crashpad"
          : "other";
}

export function aggregateByKind(snapshot, appPid) {
  const kinds = {};
  for (const process of snapshot.processes) {
    const bucket = (kinds[classifyProcess(process, appPid)] ??= {
      count: 0,
      workingSetBytes: 0,
      privateBytes: 0,
    });
    bucket.count++;
    bucket.workingSetBytes += process.workingSetBytes;
    bucket.privateBytes += process.privateBytes;
  }
  return { completedAtMs: snapshot.completedAtMs, processCount: snapshot.processes.length, kinds };
}

// A workspace's Explorer opens on Home, which lists Collections but has no tree rows; Files has the
// tree but no Collections. A step switches to the mode it reads, outside its timings. The choice
// stays for that workspace.
export async function showExplorer(page, mode) {
  const tab = page.getByTestId(`explorer-mode-${mode}`);
  if (!(await tab.count()) || (await tab.getAttribute("aria-selected")) === "true") return;
  await tab.click();
  await page.waitForFunction(
    (expected) => document.querySelector('[data-testid="file-tree"]')?.dataset.mode === expected,
    mode,
  );
}
