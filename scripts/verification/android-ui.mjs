// The Android sample check: installs the sample app, opens the canvas and focused screens through dohc:// links in light,
// then dark, and fails when the app dies, logs a crash or a JavaScript error, or a screen never shows its label.
// It checks system Back from a canvas page and Jump to latest in the chat, saves a capture from the app icon's
// shortcut and a link another app shares, and taps a wikilink in a page. When a page's
// words never show, it records whether they show later and what the page's web view holds (see recordPage).
// Usage, from the repository root, with one emulator on adb: node scripts/verification/android-ui.mjs <apk> <out dir>
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const app = "app.dohc.mobile";
// Android can expose the visible item on its own or inside the full editor text.
const packingItem = "Walking shoes, already broken in";
const screens = [
  ["canvas", "dohc:///", 'content-desc="Room"'],
  ["chats", "dohc:///chats", 'content-desc="planning, unread, 2 new"'],
  ["notices", "dohc:///notices", 'content-desc="Mark all read"'],
  ["needs-you", "dohc:///needs-you", 'text="All clear"'],
  ["page", "dohc:///page?path=trip%2Fpacking-list.md", packingItem],
  ["chat", "dohc:///chat/g-planning?name=planning", 'text="#planning"'],
  ["settings", "dohc:///settings", 'text="Settings"'],
  // The shortcut opens this one, from a cold launch.
  ["capture", null, 'content-desc="Note"'],
];

// adb can lose the emulator for a moment, as while it sends a long log. It then refuses a command without running it, so
// that one is safe to run again once the emulator is back.
const runAdb = (args, options) => {
  const run = () => execFileSync("adb", args, { maxBuffer: 64 << 20, ...options });
  try {
    return run();
  } catch (error) {
    if (!String(error?.stderr).includes("adb: device offline")) throw error;
    console.log(`  the emulator went offline before adb ${args[0]}; waiting for it`);
    execFileSync("adb", ["wait-for-device"], { timeout: 60_000 });
    return run();
  }
};
const adb = (...args) => runAdb(args, { encoding: "utf8" });
const screenshot = () => runAdb(["exec-out", "screencap", "-p"]);
const shell = (command) => adb("shell", command);
const alive = () => shell(`pidof ${app} || true`).trim() !== "";
// The first line of what went wrong, preferring adb's own words over Node's "Command failed".
const reason = (error) =>
  (error?.stderr?.toString().trim() || (error instanceof Error ? error.message : String(error)))
    .trim()
    .split("\n")[0];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The last screen read, and why the last read failed, for a check that fails.
let lastScreen = "";
let lastReadError = "";
const screenText = () => {
  // A failed dump writes nothing, so an old file would stand in for this screen.
  const said = shell("rm -f /sdcard/ui.xml; uiautomator dump /sdcard/ui.xml 2>&1");
  if (!said.includes("dumped to")) {
    lastReadError = said.trim() || "uiautomator wrote nothing";
    throw new Error(lastReadError);
  }
  lastReadError = "";
  lastScreen = shell("cat /sdcard/ui.xml");
  return lastScreen;
};
const now = () => shell("date +'%m-%d %H:%M:%S.000'").trim();
// The app's crashes, JavaScript errors, and web view renderer crashes logged since a device time.
// Other processes, such as uiautomator, don't count.
const problems = (since, uid) =>
  adb(
    "logcat",
    "-d",
    "-T",
    since,
    `--uid=${uid}`,
    "-v",
    "brief",
    "AndroidRuntime:E",
    "ReactNativeJS:E",
    "RNCWebViewClient:E",
    "*:S",
  )
    .split("\n")
    .filter((line) => /^E\/(AndroidRuntime|ReactNativeJS|RNCWebViewClient)/u.test(line));

async function waitFor(label, ms = 30_000) {
  const until = Date.now() + ms;
  lastScreen = "";
  lastReadError = "";
  while (Date.now() < until) {
    if (!alive()) return "the app is not running";
    try {
      const text = screenText();
      if (typeof label === "string" ? text.includes(label) : text.match(label)) return "";
    } catch (error) {
      // uiautomator fails while the screen changes; read it again.
      lastReadError = reason(error);
    }
    await sleep(500);
  }
  return `"${label}" never appeared${lastReadError ? ` (last read failed: ${lastReadError})` : ""}`;
}

// A single read, which falls back to the last good one, as a dump can fail on a screen that just showed.
const screenNow = () => {
  try {
    return screenText();
  } catch {
    return lastScreen;
  }
};

function tap(label) {
  const node = screenNow()
    .split("<node ")
    .find((part) => part.includes(label));
  const bounds = node?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/u);
  if (!bounds) throw new Error(`No bounds for ${label}`);
  const [, left, top, right, bottom] = bounds.map(Number);
  shell(`input tap ${(left + right) / 2} ${(top + bottom) / 2}`);
}

// A shell command for a record, which says what went wrong instead of throwing.
const ask = (command) => {
  try {
    return shell(command).trim();
  } catch (error) {
    return `(${reason(error)})`;
  }
};
// What the device runs, printed on every run, so a failing run can be compared with a passing one.
const deviceFacts = () =>
  [
    `Android ${ask("getprop ro.build.version.release")} (API ${ask("getprop ro.build.version.sdk")}),` +
      ` ${ask("getprop ro.build.type")} build, ${ask("nproc")} cores`,
    ask("dumpsys webviewupdate | grep -m1 'Current WebView package' || true") ||
      "WebView not reported",
    ask("dumpsys SurfaceFlinger | grep -m1 'GLES:' || true") || "GLES not reported",
    `WebView flags: ${ask("cat /data/local/tmp/webview-command-line 2>&1")}`,
  ].join("\n");
const accessibilityState = () =>
  `accessibility on: ${ask("settings get secure accessibility_enabled")},` +
  ` services: ${ask("settings get secure enabled_accessibility_services")},` +
  ` touch exploration: ${ask("settings get secure touch_exploration_enabled")}`;

// The nodes of a uiautomator dump in order, each with its depth, id, class, and the words it carries itself.
function nodesOf(xml) {
  const nodes = [];
  let depth = 0;
  for (const [, attributes, closed] of xml.matchAll(/<node ([^>]*?)(\/?)>|<\/node>/gu)) {
    if (attributes === undefined) {
      depth -= 1;
      continue;
    }
    const value = (name) =>
      attributes.match(new RegExp(`(?:^| )${name}="([^"]*)"`, "u"))?.[1] ?? "";
    nodes.push({
      depth,
      id: value("resource-id"),
      kind: value("class"),
      words: value("text") + value("content-desc"),
    });
    if (!closed) depth += 1;
  }
  return nodes;
}

// One line on what a read of the page found: a web view or not, the page's editor element, and what it holds.
function pageRead(xml) {
  const nodes = nodesOf(xml);
  const shown = xml.includes(packingItem);
  const webViews = nodes.filter((node) => node.kind === "android.webkit.WebView").length;
  const at = nodes.findIndex((node) => node.id === "editor");
  if (at < 0)
    return {
      shown,
      line: `${webViews ? `${webViews} web view nodes, no editor` : "no web view"}${shown ? ", item shown" : ""}`,
    };
  let end = at + 1;
  while (end < nodes.length && nodes[end].depth > nodes[at].depth) end += 1;
  const inside = nodes.slice(at + 1, end);
  const characters = inside.reduce((sum, node) => sum + node.words.length, nodes[at].words.length);
  return {
    shown,
    line: `editor with ${inside.length} nodes inside, ${characters} characters${shown ? ", item shown" : ""}`,
  };
}

// The words the page's editor holds, read from inside each of the app's web views, so a record can tell a page that is
// fine with an empty accessibility tree from an empty page.
const pageProbe = `(() => {
  const editor = document.getElementById("editor");
  const text = editor ? editor.innerText : "";
  return JSON.stringify({
    page: location.pathname.split("/").pop(),
    spare: window.__dohcPage === undefined,
    ready: document.readyState,
    visibility: document.visibilityState,
    editor: Boolean(editor),
    editable: editor ? editor.isContentEditable : null,
    children: editor ? editor.children.length : 0,
    characters: text.length,
    item: text.includes(${JSON.stringify(packingItem)}),
    start: text.slice(0, 60),
    hidden: document.querySelectorAll("#editor [aria-hidden=true], #editor [hidden], [inert], [aria-hidden=true] #editor").length,
    focus: document.activeElement ? document.activeElement.id || document.activeElement.tagName : null,
  });
})()`;
const evaluate = (expression) => ({
  method: "Runtime.evaluate",
  params: { expression, returnByValue: true },
  read: (answer) =>
    String(
      answer.result?.result?.value ??
        answer.result?.exceptionDetails?.text ??
        JSON.stringify(answer.error),
    ),
});

// Runs calls in turn over one DevTools connection and returns what each read from its answer.
function devtools(url, calls) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const results = [];
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("no answer in 15 s"));
    }, 15_000);
    const next = () => {
      const call = calls[results.length];
      if (!call) {
        clearTimeout(timer);
        socket.close();
        resolve(results);
        return;
      }
      socket.send(
        JSON.stringify({ id: results.length + 1, method: call.method, params: call.params ?? {} }),
      );
    };
    socket.addEventListener("open", next);
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("could not connect"));
    });
    socket.addEventListener("message", ({ data }) => {
      let answer;
      try {
        answer = JSON.parse(String(data));
      } catch {
        return;
      }
      if (answer.id !== results.length + 1) return;
      results.push(
        calls[results.length].read?.(answer) ??
          (answer.error ? JSON.stringify(answer.error) : "ok"),
      );
      next();
    });
  });
}

// Runs calls in each of the app's web views, through the debugging socket WebView opens for every app on a userdebug
// or eng system image, as the emulator's is. One line per web view, or why it could not. With pageOnly, it skips the
// hidden spare editor, so a nudge reaches only the page in front.
async function inWebViews(calls, pageOnly = false) {
  const pid = ask(`pidof ${app} || true`).split(/\s+/u)[0];
  const socket =
    pid &&
    ask("cat /proc/net/unix").match(new RegExp(`@(webview_devtools_remote_${pid})\\b`, "u"))?.[1];
  if (!socket) return [`no web view debugging socket for process ${pid || "(none)"}`];
  let port = "";
  try {
    port = adb("forward", "tcp:0", `localabstract:${socket}`).trim();
    const listed = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(5_000),
    });
    const lines = [];
    for (const target of (await listed.json()).filter((found) => found.type === "page")) {
      const spare = pageOnly
        ? await devtools(target.webSocketDebuggerUrl, [
            evaluate("window.__dohcPage === undefined"),
          ]).catch(() => ["false"])
        : [];
      if (spare[0] === "true") continue;
      const results = await devtools(target.webSocketDebuggerUrl, calls).catch((error) => [
        `failed: ${reason(error)}`,
      ]);
      lines.push(`${target.description || target.url}: ${results.join("; ")}`);
    }
    return lines.length ? lines : ["no page in the web view debugger"];
  } catch (error) {
    return [`web view debugger: ${reason(error)}`];
  } finally {
    if (port) {
      try {
        adb("forward", "--remove", `tcp:${port}`);
      } catch {
        // The forward ends with the adb server anyway.
      }
    }
  }
}

// A record of a page whose words never showed, for the next failure to answer: do the words reach the accessibility
// tree later, or never; does the page itself hold them meanwhile; and does a scroll, a focus, or the page's own
// accessibility tree being read change that. It watches only after the check has already failed, for at most two
// pages a run, and writes <tag>-watch.txt, the dump where the item first showed or the last one, and a last screenshot.
// Returns one line for the check's verdict.
let pagesRecorded = 0;
async function recordPage(tag) {
  if (pagesRecorded >= 2) return "";
  pagesRecorded += 1;
  const started = Date.now();
  const at = () => `${((Date.now() - started) / 1000).toFixed(1).padStart(5)} s`;
  const lines = [accessibilityState()];
  // Runs of the same read collapse into one line, so a minute of reads stays a few lines.
  let run = null;
  const settle = () => {
    if (run)
      lines.push(
        `${run.from}${run.count > 1 ? ` to ${run.to}, ${run.count} reads` : ""}: ${run.line}`,
      );
    run = null;
  };
  let shownAfter = "";
  let last = "";
  const readOnce = (step) => {
    let line;
    try {
      const xml = screenText();
      last = xml;
      const read = pageRead(xml);
      line = read.line;
      if (read.shown && !shownAfter) {
        shownAfter = at();
        writeFileSync(`${out}/${tag}-shown-ui.xml`, xml);
      }
    } catch (error) {
      line = `read failed: ${reason(error)}`;
    }
    line = `${step}${line}`;
    if (run && run.line === line) {
      run.to = at();
      run.count += 1;
    } else {
      settle();
      run = { from: at(), to: at(), count: 1, line };
    }
  };
  const note = (line) => {
    settle();
    lines.push(`${at()}: ${line}`);
  };
  const inPage = async (what, calls, pageOnly = false) => {
    for (const line of await inWebViews(calls, pageOnly)) note(`${what}: ${line}`);
  };

  // A read first, so words that show at once aren't put down to the debugger connecting.
  readOnce("");
  if (!shownAfter) await inPage("web view", [evaluate(pageProbe)]);
  // Watch for 90 s more, reading as fast as uiautomator allows.
  while (Date.now() - started < 90_000 && !shownAfter) {
    if (!alive()) {
      note("the app is not running");
      break;
    }
    readOnce("");
    await sleep(1_000);
  }
  if (!shownAfter && alive()) {
    await inPage("web view", [evaluate(pageProbe)]);
    const [, width, height] = (ask("wm size").match(/(\d+)x(\d+)/u) ?? [0, 320, 640]).map(Number);
    // In turn, each after the ones before, so a change after one is after all of them so far.
    const nudges = [
      [
        "a scroll down and back, as a reader's scroll",
        async () => {
          shell(`input swipe ${width / 2} ${height * 0.65} ${width / 2} ${height * 0.45} 300`);
          await sleep(1_000);
          shell(`input swipe ${width / 2} ${height * 0.45} ${width / 2} ${height * 0.65} 300`);
        },
      ],
      [
        "DOM focus on the editor, as a tap gives it (TalkBack moves its own focus instead)",
        () =>
          inPage(
            "focus",
            [
              evaluate(
                `(() => { const editor = document.getElementById("editor"); editor?.focus(); return String(document.activeElement === editor); })()`,
              ),
            ],
            true,
          ),
      ],
      [
        "a read of Chromium's own tree for the page, which no reader does, to see whether that tree has the words",
        () =>
          inPage(
            "the page's tree",
            [
              { method: "Accessibility.enable" },
              {
                method: "Accessibility.getFullAXTree",
                read: ({ result }) => {
                  const nodes = result?.nodes ?? [];
                  const named = nodes.some((node) =>
                    String(node.name?.value ?? "").includes(packingItem),
                  );
                  return `${nodes.length} nodes, ${nodes.filter((node) => !node.ignored).length} not ignored, item ${named ? "named" : "missing"}`;
                },
              },
              { method: "Accessibility.disable" },
            ],
            true,
          ),
      ],
    ];
    for (const [name, nudge] of nudges) {
      if (shownAfter) break;
      note(`after ${name}`);
      await nudge().catch((error) => note(`${name} failed: ${reason(error)}`));
      for (let read = 0; read < 3 && !shownAfter; read += 1) {
        await sleep(1_000);
        readOnce("  ");
      }
    }
  }
  settle();
  if (!shownAfter && last) writeFileSync(`${out}/${tag}-last-ui.xml`, last);
  writeFileSync(`${out}/${tag}-watch.txt`, `${lines.join("\n")}\n`);
  console.log(`  ${tag}-watch.txt:${lines.map((line) => `\n    ${line}`).join("")}`);
  try {
    writeFileSync(`${out}/${tag}-last.png`, screenshot());
  } catch {
    // The record above is what matters.
  }
  return shownAfter
    ? `the item showed ${shownAfter.trim()} after the check gave up`
    : `the item still had not shown ${at().trim()} after the check gave up`;
}

// Whether the canvas step opened the page and never saw its words, so the check records it.
let pageUnopened = false;
async function backToCanvas(mode) {
  const page = 'content-desc="packing-list"';
  const missing = await waitFor(page);
  if (missing) return missing;
  tap(page);
  const unopened = await waitFor(packingItem);
  if (unopened) {
    if (lastScreen) writeFileSync(`${out}/canvas-page-${mode}-ui.xml`, lastScreen);
    pageUnopened = true;
    return unopened;
  }
  // Back can background the activity while its process stays alive.
  shell("input keyevent KEYCODE_BACK");
  return waitFor('content-desc="Switch canvas, Travel plans"', 10_000);
}

// The chat opens at its newest message. A swipe back through its history shows Jump to latest, and a press on it goes
// back to the end, which hides it again. Returns what went wrong, or "".
async function jumpToLatest(shot) {
  const [, width, height] = shell("wm size")
    .match(/(\d+)x(\d+)/u)
    .map(Number);
  const jump = 'content-desc="Jump to latest"';
  if (screenNow().includes(jump)) return "Jump to latest showed at the newest message";
  shell(`input swipe ${width / 2} ${height * 0.3} ${width / 2} ${height * 0.75} 300`);
  const missing = await waitFor(jump, 10_000);
  shot();
  if (missing) return missing;
  tap(jump);
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    try {
      if (!screenText().includes(jump)) return "";
    } catch {
      // uiautomator fails while the screen changes; read it again.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return "Jump to latest stayed after a press";
}

// What the launcher starts for the icon's shortcut, with the flags Android adds to a static shortcut: a new, cleared task.
const captureShortcut = `am start -W -f 0x10008000 -n ${app}/app.dohc.captureshortcut.CaptureShortcutActivity > /dev/null`;
const noteField = 'content-desc="Note"';
// What the system says of the keyboard: whether it is asked for, and whether its window still has a picture on screen,
// which can outlast that. Its words differ between Android versions.
const keyboardLines = () =>
  shell("dumpsys input_method; dumpsys window InputMethod")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) =>
      /\b(?:mInputShown|mImeWindowVis|mHasSurface|isOnScreen|isVisible)=/u.test(line),
    );
const keyboardUp = () =>
  keyboardLines().some((line) => /\b(?:mInputShown|mHasSurface|isVisible)=true/u.test(line));
async function waitForKeyboard(up, ms = 10_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (keyboardUp() === up) return "";
    await sleep(500);
  }
  return `the keyboard ${up ? "never came up" : "stayed up"}: ${keyboardLines().join(", ") || "the dump says nothing of it"}`;
}

async function waitGone(label, ms = 10_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      if (!screenText().includes(label)) return "";
    } catch {
      // uiautomator fails while the screen changes; read it again.
    }
    await sleep(500);
  }
  return `"${label}" stayed`;
}

// Capture opens ready to type, the shortcut again keeps what is typed, and Add closes it and shows the capture's
// receipt. Returns what went wrong, or "".
async function saveCapture(shot) {
  if (!shell("dumpsys shortcut").includes("CaptureShortcutActivity"))
    return "the app icon has no capture shortcut";
  if (screenNow().includes('text="Title"')) return "Title was not folded away";
  // This also shows that the check below can tell.
  const ready = await waitForKeyboard(true);
  if (ready) return ready;
  shell("input text Paper%sbags");
  const typed = await waitFor("Paper bags", 10_000);
  if (typed) return typed;
  shell("input keyevent KEYCODE_HOME");
  // The key can arrive after the shortcut's start, and would then cover the app it brought back.
  const left = await waitGone("Paper bags");
  if (left) return `after Home, ${left}`;
  shell(captureShortcut);
  const kept = await waitFor("Paper bags", 10_000);
  if (kept) return `after the shortcut again, ${kept}`;
  tap('text="Add"');
  const saved = (await waitFor("Saved to Incoming", 10_000)) || (await waitForKeyboard(false));
  shot();
  return saved || waitGone(noteField);
}

const [apk, out] = process.argv.slice(2);
if (!apk || !out) throw new Error("usage: android-ui.mjs <apk> <out dir>");
mkdirSync(out, { recursive: true });
adb("install", "-r", apk);
// A web view builds its accessibility tree only once a reader asks, and the first reads can find it empty, while
// Chromium can also turn the tree off again after taps and key presses. Either leaves a page's web view without the
// words the check looks for. An emulator that is not a user build reads WebView flags from this file at app start,
// so force the tree on for the whole run.
shell(
  "echo '_ --force-renderer-accessibility=basic --disable-features=AutoDisableAccessibility --webview-verbose-logging'" +
    " > /data/local/tmp/webview-command-line",
);
console.log(deviceFacts());
const uid = shell(`pm list packages -U ${app}`).match(/uid:(\d+)/u)[1];
let failed = 0;
let since = now();
for (const mode of ["light", "dark"]) {
  shell(`cmd uimode night ${mode === "dark" ? "yes" : "no"}`);
  shell(`am force-stop ${app}`);
  for (const [name, link, label] of screens) {
    // After uiautomator has read a page, as the canvas step just did, the emulator's WebView can give it a later page as
    // an empty editor, though the page is drawn and has its words. A freshly started app has not done that.
    if (name === "page" || name === "capture") shell(`am force-stop ${app}`);
    shell(
      link
        ? `am start -W -a android.intent.action.VIEW -d '${link}' ${app} > /dev/null`
        : captureShortcut,
    );
    const missing = await waitFor(label);
    // What the check last read, to see why a label it waited for was missing.
    if (missing && lastScreen) writeFileSync(`${out}/${name}-${mode}-ui.xml`, lastScreen);
    const shot = (suffix = "") =>
      writeFileSync(`${out}/${name}${suffix}-${mode}.png`, screenshot());
    shot();
    const back = name === "canvas" && !missing ? await backToCanvas(mode).catch(String) : "";
    const jumped =
      name === "chat" && !missing
        ? await jumpToLatest(() => shot("-scrolled-up")).catch((error) => String(error))
        : "";
    const captured =
      name === "capture" && !missing
        ? await saveCapture(() => shot("-saved")).catch((error) => String(error))
        : "";
    // The next screen reads from this read's start, so a crash between screens counts.
    const read = now();
    const logged = problems(since, uid);
    const running = alive();
    // After this screen's errors are read, as the record's minutes of reads could push them out of the log. What the
    // app logs during the record counts for the next screen.
    const page = name === "page" ? missing && "page" : pageUnopened && "canvas-page";
    pageUnopened = false;
    const recorded = page && running ? await recordPage(`${page}-${mode}`).catch(reason) : "";
    const verdict = [
      missing,
      back,
      jumped,
      captured,
      missing || running ? "" : "the app stopped",
      ...logged,
      recorded,
    ].filter(Boolean);
    since = read;
    console.log(
      `${verdict.length ? "FAIL" : "PASS"} ${name} ${mode}${verdict.map((line) => `\n  ${line}`).join("")}`,
    );
    if (verdict.length) failed += 1;
    if (!running) shell(`am start -W -n ${app}/.MainActivity > /dev/null`);
  }
}
// A [[wikilink]] in the budget, a page the desktop wrote, opens the packing list it names, and Back shows the budget.
async function wikilink() {
  shell(
    `am start -W -a android.intent.action.VIEW -d 'dohc:///page?path=trip%2Fbudget.md' ${app} > /dev/null`,
  );
  // A web view's node carries its words as text or as a description, alone or with the rest of its line, and the
  // nodes that hold it hold the link's too: the smallest is the link's.
  const link =
    /(?:text|content-desc)="[^"]*The packing list[^"]*"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/gu;
  const shot = (name) => writeFileSync(`${out}/${name}.png`, screenshot());
  const missing = await waitFor(link);
  shot("wikilink");
  const ui = screenNow();
  if (ui) writeFileSync(`${out}/wikilink-ui.xml`, ui);
  if (missing) return missing;
  const [, left, top, right, bottom] = [...ui.matchAll(link)]
    .map((found) => found.map(Number))
    .sort((a, b) => (a[3] - a[1]) * (a[4] - a[2]) - (b[3] - b[1]) * (b[4] - b[2]))[0];
  // Near the text's start, as a paragraph's node can be wider than its words.
  const x = Math.min(left + 24, (left + right) / 2);
  const y = (top + bottom) / 2;
  console.log(`  tapping ${x},${y} in [${left},${top}][${right},${bottom}]`);
  shell(`input tap ${x} ${y}`);
  const opened = await waitFor('text="First-aid kit"');
  shot("wikilink-opened");
  if (opened) return `after a tap on the wikilink, ${opened}`;
  // Android takes a covered page's web view off the screen, and Back puts the same one there again.
  shell("input keyevent KEYCODE_BACK");
  const back = await waitFor(link);
  shot("wikilink-back");
  return back && `after Back from the packing list, ${back}`;
}
// A link another app shares opens in a capture of its own, from a cold launch, and Add saves it.
async function shareLink() {
  shell(`am force-stop ${app}`);
  shell(
    "am start -W -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT 'https://example.com/stall-map'" +
      ` -n ${app}/app.dohc.captureshortcut.ShareTextActivity > /dev/null`,
  );
  const shown = await waitFor("example.com/stall-map");
  writeFileSync(`${out}/shared.png`, screenshot());
  if (shown) return shown;
  tap('text="Add"');
  return (await waitFor("Saved to Incoming", 10_000)) || waitGone(noteField);
}
shell("cmd uimode night no");
const shared = await shareLink().catch((error) => String(error));
console.log(`${shared ? "FAIL" : "PASS"} shared${shared ? `\n  ${shared}` : ""}`);
if (shared) failed += 1;
const linked = await wikilink().catch((error) => String(error));
console.log(`${linked ? "FAIL" : "PASS"} wikilink${linked ? `\n  ${linked}` : ""}`);
if (linked) failed += 1;

// An error logged after the last screen's read.
const late = problems(since, uid);
if (late.length)
  console.log(`FAIL after the last screen${late.map((line) => `\n  ${line}`).join("")}`);
// Only a record, so a log Android stops sending partway doesn't fail checks that passed.
let log;
try {
  log = adb("logcat", "-d");
} catch (error) {
  log = `${error?.stdout ?? ""}\n(${reason(error)})\n`;
}
writeFileSync(`${out}/logcat.txt`, log);
// The flags would otherwise stay for every web view on the device.
shell("rm -f /data/local/tmp/webview-command-line");
if (failed || late.length) {
  console.error(
    `${failed} of ${screens.length * 2 + 2} checks failed${late.length ? ", and the app logged an error after the last" : ""}.`,
  );
  process.exit(1);
}
