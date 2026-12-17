import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { checkIpcSites, extractIpcSites } from "./check-ipc-sites.mjs";

const preload = "apps/desktop/src/preload.ts";
const main = "apps/desktop/src/main.ts";
const registrar = "apps/desktop/src/ipc/exampleIpc.ts";
const root = resolve(import.meta.dirname, "..");
const oldSite = preload + " | CHANNELS.old";

function fixture(t, sources = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dohc-ipc-sites-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path, source) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), source);
  };
  write(preload, "ipcRenderer.invoke(CHANNELS.old);");
  write(main, "");
  for (const [path, source] of Object.entries(sources)) write(path, source);
  return { dir, write };
}

test("rejects a new hand invoke even when another legacy invoke is removed", (t) => {
  const { dir } = fixture(t, { [preload]: "ipcRenderer.invoke(CHANNELS.new);" });
  const { failures } = checkIpcSites(dir, { sites: [oldSite] });
  assert.equal(failures.length, 2);
  assert.match(failures[0], /CHANNELS.new.*new hand-written IPC site/u);
  assert.match(failures[0], /OperationTable in apps\/desktop\/src\/ipc\/bridgeContract\.ts/u);
  assert.match(failures[0], /operationBridge and registerOperations/u);
  assert.match(failures[1], /CHANNELS.old.*stale entry/u);
  assert.doesNotMatch(failures[0], /[Ii]f this change only moves/u);
});

test("accepts an added table row and its derived bridge and registration", (t) => {
  const { dir } = fixture(t, {
    [preload]:
      "function invoke(channel: string, payload: unknown) { return ipcRenderer.invoke(channel, payload); } const bridge = { old: () => ipcRenderer.invoke(CHANNELS.old), ...operationBridge(ops, invoke) };",
    [main]: "registerOperations(boundary, ops, handlers);",
    "apps/desktop/src/ipc/bridgeContract.ts":
      'const ops = { new: { channel: "desktop:new", payload: Schema, guard: "trusted" } } satisfies OperationTable;',
  });
  const { failures, sites } = checkIpcSites(dir, { sites: [oldSite] });
  assert.deepEqual(failures, []);
  assert.deepEqual(
    sites.map((site) => site.fingerprint),
    [oldSite],
  );
});

test("accepts the bridge derived from every listed table", (t) => {
  const { dir } = fixture(t, {
    [preload]:
      "function invoke(channel: string, payload: unknown) { return ipcRenderer.invoke(channel, payload); } const bridge = { old: () => ipcRenderer.invoke(CHANNELS.old), ...operationTablesBridge(invoke) };",
  });
  const { failures, sites } = checkIpcSites(dir, { sites: [oldSite] });
  assert.deepEqual(failures, []);
  assert.deepEqual(
    sites.map((site) => site.fingerprint),
    [oldSite],
  );
});

test("accepts removing a legacy site together with its inventory entry", (t) => {
  const { dir } = fixture(t, { [preload]: "" });
  assert.deepEqual(checkIpcSites(dir, { sites: [] }), { failures: [], sites: [] });
});

test("rejects a stale inventory entry", (t) => {
  const { dir } = fixture(t, { [preload]: "" });
  const { failures } = checkIpcSites(dir, { sites: [oldSite] });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /CHANNELS.old.*stale entry.*inventory only shrinks/u);
});

for (const [path, expression] of [
  [main, "handleIpc(CHANNELS.new, handler);"],
  [main, 'ipcMain.handle("desktop:new", handler);'],
  [registrar, "registerHandler(CHANNELS.new, handler);"],
  [registrar, "dependencies.registerHandler(CHANNELS.new, handler);"],
]) {
  test("rejects a main-side hand handler: " + expression, (t) => {
    const { dir } = fixture(t, { [path]: expression });
    const { failures } = checkIpcSites(dir, { sites: [oldSite] });
    assert.equal(failures.length, 1);
    assert.match(failures[0], /new hand-written IPC site/u);
  });
}

test("rejects an added invokeParsed helper call", (t) => {
  const helper =
    "async function invokeParsed(channel: string, schema: Schema) { return schema.parse(await ipcRenderer.invoke(channel)); }";
  const { dir, write } = fixture(t, { [preload]: helper + " invokeParsed(CHANNELS.old, Schema);" });
  const inventory = {
    sites: extractIpcSites(preload, helper + " invokeParsed(CHANNELS.old, Schema);").map(
      (site) => site.fingerprint,
    ),
  };
  assert.deepEqual(inventory.sites, [
    preload + " | invokeParsed forwards channel to ipcRenderer.invoke",
    oldSite,
  ]);
  write(preload, helper + " invokeParsed(CHANNELS.new, Schema);");
  const { failures } = checkIpcSites(dir, inventory);
  assert.equal(failures.length, 2);
  assert.match(failures[0], /CHANNELS.new.*new hand-written IPC site/u);
});

test("expands loop channels and rejects an added channel", (t) => {
  const loop = (channels) =>
    "for (const [channel, stop] of [" +
    channels +
    "] as const) { registerHandler(channel, handler); }";
  const before = loop("[CHANNELS.stop, true], [CHANNELS.resume, false]");
  const fingerprints = extractIpcSites(registrar, before).map((site) => site.fingerprint);
  assert.deepEqual(fingerprints, [
    registrar + " | CHANNELS.stop",
    registrar + " | CHANNELS.resume",
  ]);
  const { dir } = fixture(t, { [registrar]: loop("[CHANNELS.stop, true], [CHANNELS.new, false]") });
  const { failures } = checkIpcSites(dir, { sites: [oldSite, ...fingerprints] });
  assert.equal(failures.length, 2);
  assert.match(failures[0], /CHANNELS.new.*new hand-written IPC site/u);
});

test("CLI passes the inventory and exits nonzero for a new hand operation", (t) => {
  const { dir, write } = fixture(t);
  write("scripts/ipc-sites.json", JSON.stringify({ sites: [oldSite] }));
  const check = () =>
    spawnSync(process.execPath, [join(root, "scripts/check-ipc-sites.mjs"), dir], {
      encoding: "utf8",
    });
  const passing = check();
  assert.equal(passing.status, 0, passing.stderr);
  assert.equal(passing.stdout.trim(), "IPC sites check passed (1 legacy sites).");
  write(main, "handleIpc(CHANNELS.new, handler);");
  const failing = check();
  assert.equal(failing.status, 1, failing.stderr);
  assert.match(failing.stderr, /CHANNELS.new.*new hand-written IPC site/u);
});

test("moved preload and registrar modules remain in the scanned set", (t) => {
  const paths = [
    "apps/desktop/src/bridge/transport.ts",
    "apps/desktop/src/ipc/settings/handlers.ts",
  ];
  const { dir } = fixture(t, {
    [paths[0]]: "ipcRenderer.invoke(CHANNELS.new);",
    [paths[1]]: "registerHandler(CHANNELS.new, handler);",
  });
  const inventory = {
    sites: extractIpcSites(preload, "ipcRenderer.invoke(CHANNELS.old);").map(
      (site) => site.fingerprint,
    ),
  };
  const { failures, sites } = checkIpcSites(dir, inventory);
  assert.equal(failures.length, 2);
  assert.equal(sites.length, 3);
  for (const path of paths) assert.ok(failures.some((failure) => failure.startsWith(path)));
});

test("exported table helper declarations are transport escapes", (t) => {
  for (const source of [
    'import { ipcRenderer } from "electron"; export function invoke(channel: string, payload: unknown) { return ipcRenderer.invoke(channel, payload); } operationBridge(ops, invoke);',
    "export const invoke = (channel, payload) => ipcRenderer.invoke(channel, payload); operationBridge(ops, invoke);",
    "export const { invoke: request } = ipcRenderer;",
    "export const { invoke } = ipcRenderer;",
    "export const invoke = ((channel, payload) => ipcRenderer.invoke(channel, payload)); operationBridge(ops, invoke);",
  ]) {
    const provider = "apps/desktop/src/bridge/transport.ts";
    const reference = source.includes("const {") ? "ipcRenderer.invoke" : "invoke";
    const { dir } = fixture(t, {
      [preload]: "",
      [provider]: source,
      "apps/desktop/src/bridge/methods.ts":
        'import { invoke } from "./transport"; export const getStatus = () => invoke("desktop:new", undefined);',
    });
    const { failures, sites } = checkIpcSites(dir, { sites: [] });
    assert.deepEqual(
      sites.map((site) => site.fingerprint),
      [
        provider + " | invoke transport reference: " + reference,
        ...(source.includes("const {")
          ? [provider + " | IPC receiver reference: ipcRenderer"]
          : []),
      ],
      source,
    );
    assert.equal(failures.length, source.includes("const {") ? 2 : 1);
  }
});
