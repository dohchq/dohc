import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { SourceMap } from "node:module";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { resolveConfig } from "electron-vite";
import { build } from "vite";

// Exercise the same minified, self-contained CJS that runs in a sandboxed
// window. Importing the source directly would skip both lazy schema passes.
test("the packaged bridge validates IPC and maps a refusal back to the original parse", async () => {
  process.env.NODE_ENV_ELECTRON_VITE = "production";
  process.env.DOHC_POSTHOG_KEY = "test";
  const { config } = await resolveConfig(
    { envFile: false, build: { write: false } },
    "build",
    "production",
  );
  const [{ output }] = await build(config.preload);
  const preload = output.find((chunk) => chunk.fileName === "preload.cjs");
  assert.deepEqual(preload.imports, ["electron"]);
  assert.deepEqual(preload.dynamicImports, []);
  assert.doesNotMatch(preload.code, /sourceMappingURL/);
  // No IPC module should ship just to construct unused schemas. This catches
  // derived schemas that Rollup mistakes for calls with side effects.
  const unusedContracts = Object.entries(preload.modules)
    .filter(
      ([id, module]) =>
        id.includes("/ipc/contracts/") &&
        module.renderedLength > 0 &&
        !module.renderedExports.length,
    )
    .map(([id]) => id);
  assert.deepEqual(unusedContracts, []);

  const ipcRenderer = new EventEmitter();
  const calls = [];
  let reply = { kind: "listUnavailable" };
  ipcRenderer.invoke = async (channel, payload) => {
    calls.push([channel, structuredClone(payload)]);
    return reply;
  };
  const exposed = {};
  const contextBridge = {
    exposeInMainWorld(name, api) {
      exposed[name] = api;
    },
  };
  runInNewContext(
    preload.code,
    {
      require: () => ({ ipcRenderer, contextBridge }),
      crypto,
      TextEncoder,
      TextDecoder,
      URL,
      URLSearchParams,
      process: { platform: process.platform, argv: [], env: {} },
      window: { location: { search: "" } },
      document: new EventTarget(),
    },
    { filename: preload.fileName },
  );
  const api = exposed.dohcDesktop;
  await assert.rejects(api.dragCanvasFile({}), /Drag the copy handle/);
  assert.equal(calls.length, 0);
  const request = { action: "listLocal", workspaceId: "home", appRoot: "apps/daily" };
  await assert.rejects(api.publishOwnerApp(null), (error) => {
    assert.equal(error.name, "ZodError");
    const [, line, column] = /preload\.cjs:(\d+):(\d+)/.exec(error.stack);
    const map = new SourceMap(JSON.parse(preload.map.toString()));
    const frame = map.findEntry(Number(line) - 1, Number(column) - 1);
    assert.match(frame.originalSource, /src\/preload\.ts$/);
    const source = preload.map.sourcesContent[preload.map.sources.indexOf(frame.originalSource)];
    assert.match(source.split("\n")[frame.originalLine], /OwnerAppPublicationRequest\.parse/);
    return true;
  });
  assert.equal(calls.length, 0);
  assert.deepEqual(structuredClone(await api.publishOwnerApp(request)), reply);
  assert.deepEqual(calls, [["desktop:publish-owner-app", request]]);
  reply = { kind: "unknown" };
  await assert.rejects(api.publishOwnerApp(request), { name: "ZodError" });

  const events = [];
  const off = api.onUpdateState((value) => events.push({ ...value }));
  const send = (value) => ipcRenderer.emit("desktop:update-state", {}, value);
  send({ status: "unknown" });
  send({ status: "idle", message: "Ok", extra: true });
  off();
  send({ status: "idle", message: "Later" });
  assert.deepEqual(events, [{ status: "idle", message: "Ok" }]);

  // Exercise a window event whose schema imports the shared workspace ID.
  const copies = [];
  const stop = api.onCollectionCopyChanged((value) => copies.push({ ...value }));
  const changed = (workspaceId) =>
    ipcRenderer.emit("desktop:collection-copy-changed", {}, { workspaceId });
  changed("Bad ID");
  changed("home");
  stop();
  assert.deepEqual(copies, [{ workspaceId: "home" }]);
});
