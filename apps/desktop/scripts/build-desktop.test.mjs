import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildLanes, runLanes } from "./build-desktop.mjs";

const names = (lanes) =>
  lanes.map((lane) => lane.map((step) => step.script ?? `bundles:${step.bundles ?? "all"}`));

test("a build is one lane in packaging order unless the host asks for a second", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const packaged = scripts.package
    .split(" && ")
    .filter((command) => !/build:engine|electron-builder|ensure-electron/u.test(command))
    .map((command) => (command === "electron-vite build" ? "bundles:all" : command.slice(5)));
  for (const env of [{}, { DOHC_DESKTOP_PARALLEL_BUILD: "0" }])
    assert.deepEqual(names(buildLanes(env)), [packaged]);
  assert.deepEqual(names(buildLanes({ DOHC_DESKTOP_PARALLEL_BUILD: "1" })), [
    [...packaged.slice(0, -1), "bundles:main,preload"],
    ["bundles:renderer"],
  ]);
});

test("lanes run side by side, and the first failure stops the others before it is thrown", async () => {
  const events = [];
  const until = (signal) =>
    new Promise((_done, reject) =>
      signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }),
    );
  const step = async (name, signal) => {
    events.push(name);
    if (name === "fails") throw new Error("bundle failed");
    if (name === "long") await until(signal);
  };
  await runLanes([["a", "b"], ["c"]], step);
  assert.deepEqual(events.splice(0).sort(), ["a", "b", "c"]);
  await assert.rejects(runLanes([["long", "after"], ["fails"]], step), {
    message: "bundle failed",
  });
  assert.deepEqual(events, ["long", "fails"]);
});
