// The Android sample check: installs the sample app, opens the canvas and focused screens through dohc:// links in light,
// then dark, and fails when the app dies, logs a crash or a JavaScript error, or a screen never shows its label.
// It checks system Back from a canvas page and Jump to latest in the chat, and taps a wikilink in a page.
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
  ["page", "dohc:///page?path=trip%2Fpacking-list.md", packingItem],
  ["chat", "dohc:///chat/g-planning?name=planning", 'text="#planning"'],
  ["settings", "dohc:///settings", 'text="Settings"'],
];

const adb = (...args) => execFileSync("adb", args, { encoding: "utf8", maxBuffer: 64 << 20 });
const shell = (command) => adb("shell", command);
const alive = () => shell(`pidof ${app} || true`).trim() !== "";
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
      lastReadError = error instanceof Error ? error.message.trim().split("\n")[0] : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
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

async function backToCanvas() {
  const page = 'content-desc="packing-list"';
  const missing = await waitFor(page);
  if (missing) return missing;
  tap(page);
  const unopened = await waitFor(packingItem);
  if (unopened) return unopened;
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

const [apk, out] = process.argv.slice(2);
if (!apk || !out) throw new Error("usage: android-ui.mjs <apk> <out dir>");
mkdirSync(out, { recursive: true });
adb("install", "-r", apk);
// A web view builds its accessibility tree only once a reader asks, and the first reads can find it empty, while
// Chromium can also turn the tree off again after taps and key presses. Either leaves a page's web view without the
// words the check looks for. An emulator that is not a user build reads WebView flags from this file at app start,
// so force the tree on for the whole run.
console.log(`build type ${shell("getprop ro.build.type").trim()}`);
shell(
  "echo '_ --force-renderer-accessibility=basic --disable-features=AutoDisableAccessibility --webview-verbose-logging'" +
    " > /data/local/tmp/webview-command-line",
);
const uid = shell(`pm list packages -U ${app}`).match(/uid:(\d+)/u)[1];
let failed = 0;
let since = now();
for (const mode of ["light", "dark"]) {
  shell(`cmd uimode night ${mode === "dark" ? "yes" : "no"}`);
  shell(`am force-stop ${app}`);
  for (const [name, link, label] of screens) {
    shell(`am start -W -a android.intent.action.VIEW -d '${link}' ${app} > /dev/null`);
    const missing = await waitFor(label);
    // What the check last read, to see why a label it waited for was missing.
    if (missing && lastScreen) writeFileSync(`${out}/${name}-${mode}-ui.xml`, lastScreen);
    const shot = (suffix = "") =>
      writeFileSync(
        `${out}/${name}${suffix}-${mode}.png`,
        execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 64 << 20 }),
      );
    shot();
    const back = name === "canvas" && !missing ? await backToCanvas().catch(String) : "";
    const jumped =
      name === "chat" && !missing
        ? await jumpToLatest(() => shot("-scrolled-up")).catch((error) => String(error))
        : "";
    // The next screen reads from this read's start, so a crash between screens counts.
    const read = now();
    const logged = problems(since, uid);
    const running = alive();
    const verdict = [
      missing,
      back,
      jumped,
      missing || running ? "" : "the app stopped",
      ...logged,
    ].filter(Boolean);
    since = read;
    console.log(
      `${verdict.length ? "FAIL" : "PASS"} ${name} ${mode}${verdict.map((line) => `\n  ${line}`).join("")}`,
    );
    if (verdict.length) failed += 1;
    if (!running) shell(`am start -W -n ${app}/.MainActivity > /dev/null`);
  }
}
// A [[wikilink]] in the budget, a page the desktop wrote, opens the packing list it names.
async function wikilink() {
  shell(
    `am start -W -a android.intent.action.VIEW -d 'dohc:///page?path=trip%2Fbudget.md' ${app} > /dev/null`,
  );
  // A web view's node carries its words as text or as a description, alone or with the rest of its line, and the
  // nodes that hold it hold the link's too: the smallest is the link's.
  const link =
    /(?:text|content-desc)="[^"]*The packing list[^"]*"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/gu;
  const shot = (name) =>
    writeFileSync(
      `${out}/${name}.png`,
      execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 64 << 20 }),
    );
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
  return opened && `after a tap on the wikilink, ${opened}`;
}
shell("cmd uimode night no");
const linked = await wikilink().catch((error) => String(error));
console.log(`${linked ? "FAIL" : "PASS"} wikilink${linked ? `\n  ${linked}` : ""}`);
if (linked) failed += 1;

// An error logged after the last screen's read.
const late = problems(since, uid);
if (late.length)
  console.log(`FAIL after the last screen${late.map((line) => `\n  ${line}`).join("")}`);
writeFileSync(`${out}/logcat.txt`, adb("logcat", "-d"));
// The flags would otherwise stay for every web view on the device.
shell("rm -f /data/local/tmp/webview-command-line");
if (failed || late.length) {
  console.error(
    `${failed} of ${screens.length * 2 + 1} checks failed${late.length ? ", and the app logged an error after the last" : ""}.`,
  );
  process.exit(1);
}
