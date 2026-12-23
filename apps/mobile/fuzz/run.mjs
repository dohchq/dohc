// Runs random sequences of draw, cover, back, Save, lost web view, Try again and relaunch on the phone sketch screen.
// From apps/mobile: node fuzz/run.mjs <mode> <copies> <renames 0|1> <pop one|focus> <first seed> <seeds> [out.jsonl]
//   mode: real (a covered page may draw no frames), delay (answers take up to 6 s), hang (a covered page may never answer)
//   pop: one (the upper screen goes and the lower is focused in one commit) or focus (focused first)
// Then: python3 fuzz/sum.py out.jsonl. "LOST" counts sequences that lose a stroke, "killed" those that lose one drawn on
// a canvas that wasn't keeping its strokes. FUZZ_TRACE=1 writes every log.
import { spawnSync } from "node:child_process";
import { copyFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const [mode = "real", copies = "2", rename = "0", pop = "one", from = "1", seeds = "250", out] = process.argv.slice(2);
const file = resolve(out ?? `fuzz-${mode}-${copies}-${rename}-${pop}-${from}.jsonl`);
rmSync(file, { force: true });
// It mocks the screen's own imports, so it runs from the screen's folder.
const test = `src/sketches/fuzz-${process.pid}.test.ts`;
copyFileSync("fuzz/sketch.fuzz.ts", test);
try {
  const { status } = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--no-cache", "--reporter=dot", test], {
    stdio: "inherit",
    env: { ...process.env, FUZZ_MODE: mode, FUZZ_DEPTH: copies, FUZZ_RENAME: rename, FUZZ_POP: pop, FUZZ_FROM: from, FUZZ_SEEDS: seeds, FUZZ_OUT: file },
  });
  console.log(file);
  process.exitCode = status ?? 1;
} finally {
  rmSync(test, { force: true });
}
