// Waits for each test machine's one-time public key, then seals the server's note to it.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { seal } from "./seal.mjs";
const [mode, out, ...names] = process.argv.slice(2);
const api = `repos/${process.env.GITHUB_REPOSITORY}/actions`;
const gh = (...args) => execFileSync("gh", ["api", ...args], { maxBuffer: 1 << 26 });
export function artifact(name) {
  const found = JSON.parse(gh(`${api}/runs/${process.env.GITHUB_RUN_ID}/artifacts?name=${name}&per_page=10`)).artifacts;
  if (!found.length) return null;
  const dir = join(process.env.RUNNER_TEMP, `artifact-${name}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.zip"), gh(`${api}/artifacts/${found[0].id}/zip`));
  execFileSync(process.platform === "win32" ? "C:\\Windows\\System32\\tar.exe" : "unzip", process.platform === "win32" ? ["-xf", "a.zip"] : ["-qo", "a.zip"], { cwd: dir });
  return dir;
}
const until = async (names, minutes, each) => {
  const left = new Set(names), end = Date.now() + minutes * 60_000;
  while (left.size && Date.now() < end) {
    for (const name of left) {
      try { const dir = artifact(name); if (dir) { await each?.(name, dir); left.delete(name); } } catch (error) { console.log(`Retrying ${name}: ${String(error.message).split("\n")[0].slice(0, 80)}`); }
    }
    if (left.size) await delay(8_000);
  }
  return [...left];
};
mkdirSync(out, { recursive: true });
if (mode === "seal") {
  if (names.includes("lane")) throw new Error("Use a unique client name. The address for the test operator is reserved.");
  const note = readFileSync(join(process.env.RUNNER_TEMP, "rc/note.json"));
  writeFileSync(join(out, "note-lane.sealed"), seal(readFileSync(new URL("./lane.pub.pem", import.meta.url)), note));
  const missing = await until(names.map((name) => `rc-key-${name}`), 10, (name, dir) =>
    writeFileSync(join(out, `note-${name.slice(7)}.sealed`), seal(readFileSync(join(dir, "key.pub.pem")), note)));
  if (missing.length) console.log(`::warning::No key from ${missing.join(", ")}`);
} else if (mode === "wait") {
  const missing = await until(names, Number(process.env.WAIT_MINUTES), () => {});
  console.log(missing.length ? `Stopped waiting for ${missing.join(", ")}` : "Everyone finished.");
} else if (mode === "note") {
  const missing = await until(["rc-note"], 60, (_, dir) => writeFileSync(join(out, "note.sealed"), readFileSync(join(dir, `note-${names[0]}.sealed`))));
  if (missing.length) throw new Error("The server's note never came.");
} else if (mode === "pushed") {
  // The lane pushes the sealed note to the branch, under this run's id.
  const path = `repos/${process.env.GITHUB_REPOSITORY}/contents/rc/notes/${process.env.GITHUB_RUN_ID}-${names[0]}.sealed?ref=drive/release-candidate`;
  const end = Date.now() + 80 * 60_000;
  for (;;) {
    try { writeFileSync(join(out, "note.sealed"), Buffer.from(Buffer.from(JSON.parse(execFileSync("gh", ["api", path], { stdio: ["ignore", "pipe", "ignore"] })).content, "base64").toString("latin1"), "base64")); break; }
    catch { if (Date.now() > end) throw new Error("The lane never pushed the note."); await delay(8_000); }
  }
}
