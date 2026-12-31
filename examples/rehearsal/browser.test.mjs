import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

// A file: document has no module server. Embed the app's relative modules
// recursively and supply only the four host calls at its mount point.
const read = (file) => readFileSync(join(import.meta.dirname, "app", file), "utf8");
function inline(file) {
  const source = read(file).replace(
    /from "\.\/(.*?)"/g,
    (_, name) => 'from "' + inline(name) + '"',
  );
  return "data:text/javascript;base64," + Buffer.from(source).toString("base64");
}

async function exercise(mount) {
  const rows = [];
  let attempt;
  let serial = 0;
  const check = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const click = async (name) => {
    const target = [...document.querySelectorAll("button")].find(
      (b) => (b.getAttribute("aria-label") || b.textContent) === name,
    );
    check(target && !target.disabled, "Unavailable button " + name);
    target.click();
    await Promise.resolve();
  };
  const has = (selector, value) =>
    check(document.querySelector(selector)?.textContent.includes(value), "Expected " + value);
  const scrub = (value) => {
    const input = document.querySelector(".scrub");
    input.value = value;
    input.dispatchEvent(new Event("input"));
  };
  await mount(document.querySelector("#root"), {
    key: () => String(++serial),
    keep: async (take, key) => {
      if (take.note === "Too long")
        throw Object.assign(new Error("Limit 65,536 bytes. Received 70,000 bytes."), {
          uncertain: false,
        });
      if (!attempt) {
        attempt = key;
        rows.push(take);
        throw new Error("Lost reply");
      }
      check(key === attempt, "Retry changed the request key");
      return { id: 1 };
    },
    read: async ({ id, latest }) =>
      latest
        ? null
        : id
          ? rows[id - 1]
          : { rows: rows.map((r, i) => ({ name: r.plan.name, note: r.note, id: i + 1 })) },
    copy: async () => {
      throw new Error("Clipboard unavailable");
    },
  });
  await click("Play tomorrow");
  await new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (!document.querySelector(".direction .option")) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(document.querySelector(".direction"), { childList: true });
  });
  has(".time", "18:57");
  await click("Wait it out");
  scrub(70);
  has(".time", "19:55");
  await click("Try another choice");
  await click("Bring forward Shadow ballet");
  await click("Pause");
  has(".comparison", "10 min shorter");
  has(".echo", "Ghost · Hold");
  await click("Undo");
  has(".direction", "ON HOLD");
  await click("Redo");
  scrub(70);
  has(".time", "19:45");
  await click("Replay");
  has(".time", "18:45");
  scrub(13);
  has(".current", "Shadow ballet");
  check(!rows.length, "Rehearsing saved without a request");
  await click("Keep take");
  document.querySelector("dialog input").value = "Too long";
  await click("Save to kept takes");
  has("dialog .error", "Limit 65,536 bytes. Received 70,000 bytes.");
  document.querySelector("dialog input").value = "Have the boats ready";
  await click("Save to kept takes");
  has("dialog .error", "Save unconfirmed");
  await click("Save to kept takes");
  has(".controls", "Kept #1");
  await click("Shorten hold by five minutes");
  has(".summary", "5 min over");
  const hold = document.querySelector(".ruler input");
  hold.value = String(19 * 60 + 32);
  hold.dispatchEvent(new Event("input"));
  has(".sweep", "4 min spare");
  hold.dispatchEvent(new Event("change"));
  has(".summary", "19:41");
  await click("Undo");
  has(".summary", "5 min over");
  await click("New show");
  document.querySelector("dialog input").value = "Office hours";
  const order = document.querySelector("dialog textarea");
  order.value = "Questions 5m\nDemo 25m";
  order.dispatchEvent(new Event("input", { bubbles: true }));
  await click("Start rehearsing");
  has("h1", "Office hours");
  has(".summary", "18:40");
  await click("Edit Demo at 18:05");
  await click("Remove cue");
  has(".summary", "18:05");
  await click("Undo");
  has(".summary", "18:40");
  await click("Edit Demo at 18:05");
  document.querySelector("dialog input[type=checkbox]").click();
  await click("Apply cue");
  has(".summary", "18:30");
  await click("Kept takes");
  await click("Compare with take 1");
  has(".comparison", "Lanterns on the pier");
  has("h1", "Office hours");
  await click("Kept takes");
  await click("Open take 1");
  has(".summary", "19:45 · On time");
  await click("Cue sheet");
  await click("Copy cue sheet");
  const text = document.querySelector("dialog textarea");
  check(text.value.includes("Have the boats ready"), "Kept note missing from handoff");
  check(
    text.selectionEnd === text.value.length && text.value.includes("Resume · Keeper’s tale"),
    "Select the handoff when copying fails",
  );
  await click("Close");
  check(
    document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    "Horizontal overflow",
  );
}

test(
  "offline playback, branch, undo, editable running order, reopening and handoff",
  {
    skip:
      !process.env.REHEARSAL_CHROMIUM && "Set REHEARSAL_CHROMIUM to a local Chromium executable",
  },
  (t) => {
    const temp = mkdtempSync(join(import.meta.dirname, ".browser-"));
    t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
    const page = join(temp, "offline.html");
    writeFileSync(
      page,
      `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src data: 'unsafe-inline'; style-src 'unsafe-inline'">
    <style>${read("stage.css")}</style><div id="root"></div>
    <script type="module">
      import { mount } from "${inline("desk.js")}";
      try {
        await (${exercise})(mount);
        document.body.textContent = "Rehearsal passed";
      } catch (error) { document.body.textContent = error.stack; }
    </script>`,
    );
    for (const size of ["360,720", "960,760"]) {
      const html = execFileSync(
        process.env.REHEARSAL_CHROMIUM,
        [
          "--headless",
          "--no-first-run",
          "--disable-background-networking",
          "--user-data-dir=" + join(temp, "profile"),
          "--window-size=" + size,
          "--virtual-time-budget=6000",
          "--dump-dom",
          pathToFileURL(page).href,
        ],
        { encoding: "utf8", timeout: 20000, windowsHide: true },
      );
      const result = html.split("<body>")[1]?.split("</body>")[0];
      assert.equal(result?.slice(0, 500), "Rehearsal passed", size + " " + result?.slice(0, 500));
    }
  },
);
