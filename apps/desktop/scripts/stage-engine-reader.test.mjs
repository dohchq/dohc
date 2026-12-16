import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { stageEngineReader, requireEngineReader } from "./stage-engine-reader.mjs";
import { readPinnedCompilerNode } from "./stage-app-compiler.mjs";
import { PINNED_NODE } from "./pinned-node.mjs";
import { cachedNodeFetch, useCachedNodeDownloads } from "./pinned-node-downloads.testSupport.mjs";
import { installedReaderConfig } from "../src/workspaces/installedReaderConfig.ts";
import { builderRequire } from "./electron-builder.testSupport.mjs";
import prepareEngineReader from "./prepare-engine-reader.mjs";
import { tightenPackagingUmask } from "./require-workspace-engine.mjs";

builderRequire("app-builder-lib");
const { getFileMatchers, copyFiles } = builderRequire("app-builder-lib/out/fileMatcher.js");
const { WinPackager } = builderRequire("app-builder-lib/out/winPackager.js");
const desktop = fileURLToPath(new URL("..", import.meta.url));
useCachedNodeDownloads();

test("a kept pinned Node download serves later runs without the network", async (t) => {
  const cache = await mkdtemp(join(tmpdir(), "dohc-pinned-node-cache-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const archive = Buffer.from("pinned archive");
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const otherSha256 = createHash("sha256").update("other archive").digest("hex");
  const pinned = {
    good: { url: "https://node.test/good.tar.gz", archiveSha256: sha256 },
    bad: { url: "https://node.test/bad.tar.gz", archiveSha256: otherSha256 },
  };
  const body = async (response) => Buffer.from(await (await response).arrayBuffer());
  const online = cachedNodeFetch({
    cache,
    pinned,
    download: async (url) => new Response(url === pinned.good.url ? archive : "tampered"),
  });
  assert.deepEqual(await body(online(pinned.good.url)), archive);
  assert.equal(String(await body(online(pinned.bad.url))), "tampered");
  const offline = cachedNodeFetch({
    cache,
    pinned,
    download: async () => {
      throw new TypeError("fetch failed");
    },
  });
  assert.deepEqual(await body(offline(pinned.good.url)), archive);
  await assert.rejects(
    offline(pinned.bad.url),
    /fetch failed/,
    "a download with the wrong hash is never kept",
  );
  await writeFile(join(cache, sha256), "corrupted");
  await assert.rejects(offline(pinned.good.url), /fetch failed/);
  await assert.rejects(offline("https://node.test/other"), /fetch failed/);
});

test("reader generations and staging files stay out of git", () => {
  for (const path of [
    "resources/engine-reader/selection.json",
    "resources/engine-reader/.staging-incomplete/node",
    `resources/engine-reader/${"a".repeat(64)}/reader.cjs`,
  ]) {
    assert.equal(
      execFileSync("git", ["check-ignore", "--no-index", path], {
        cwd: desktop,
        encoding: "utf8",
      }).trim(),
      path,
    );
  }
});

test("unsupported reader targets leave desktop and self-host preparation available", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dohc-reader-unsupported-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [platform, arch] of [
    ["darwin", "x64"],
    ["darwin", "ia32"],
    ["win32", "arm64"],
    ["freebsd", "x64"],
  ]) {
    assert.deepEqual(await stageEngineReader({ resources: root, platform, arch, selfHost: true }), {
      supported: false,
    });
    assert.equal(await requireEngineReader(root, platform, arch), undefined);
    assert.deepEqual(await readdir(root), []);
  }
  // Only the self-host image has a linux-arm64 reader.
  assert.deepEqual(await stageEngineReader({ resources: root, platform: "linux", arch: "arm64" }), {
    supported: false,
  });
  assert.equal(await requireEngineReader(root, "linux", "arm64"), undefined);
  assert.deepEqual(await readdir(root), []);
  await assert.rejects(requireEngineReader(root, "linux", "arm64", process.execPath), {
    code: "ENOENT",
  });
  assert.equal(installedReaderConfig("/absent", "darwin"), undefined);
  assert.equal(installedReaderConfig("/absent", "win32"), undefined);
});

test("Windows signing keeps the pinned OpenJS Node executable unchanged", async () => {
  const config = load(await readFile(new URL("../electron-builder.yml", import.meta.url), "utf8"));
  const packager = { platformSpecificBuildOptions: config.win };
  for (const fallback of [false, true]) {
    assert.equal(
      WinPackager.prototype.shouldSignFile.call(
        packager,
        "C:\\app\\resources\\app-compiler\\node.exe",
        fallback,
      ),
      false,
    );
    assert.equal(
      WinPackager.prototype.shouldSignFile.call(
        packager,
        "C:\\app\\resources\\workspace-engine\\dohc-workspace-engine.exe",
        fallback,
      ),
      true,
    );
  }
});

for (const [platform, arch] of [
  ["win32", "x64"],
  ["linux", "x64"],
  ["darwin", "arm64"],
])
  test(`${platform}-${arch} refuses missing or unpinned app-compiler Node`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "dohc-reader-compiler-node-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await assert.rejects(stageEngineReader({ resources: root, platform, arch }), /ENOENT/);
    await mkdir(join(root, "app-compiler"), { recursive: true });
    await writeFile(join(root, "app-compiler", PINNED_NODE[`${platform}-${arch}`].file), "wrong", {
      mode: 0o755,
    });
    await assert.rejects(
      stageEngineReader({ resources: root, platform, arch }),
      /pinned compiler Node/,
    );
  });

for (const [platform, arch] of [
  ["win32", "x64"],
  ["linux", "x64"],
  ["darwin", "arm64"],
])
  test(
    `${platform}-${arch} packaged resources contain the verified reader closure`,
    { timeout: 180000, skip: process.platform !== "win32" && platform === "win32" },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), "dohc-reader-layout-"));
      t.after(async () => {
        // Permit cleanup after a test injects a protected retired generation.
        for (const path of [
          join(root, "source/resources/engine-reader"),
          join(root, "packaged/engine-reader"),
          join(root, "dohc.app/Contents/Resources/engine-reader"),
        ]) {
          const { readdir } = await import("node:fs/promises");
          for (const entry of await readdir(path).catch(() => []))
            await chmod(join(path, entry), 0o700).catch(() => {});
        }
        await rm(root, { recursive: true, force: true });
      });
      const resources = join(root, "source/resources");
      const nodeFile = PINNED_NODE[`${platform}-${arch}`].file;
      await mkdir(join(resources, "app-compiler"), { recursive: true, mode: 0o755 });
      await chmod(join(resources, "app-compiler"), 0o755);
      await writeFile(
        join(resources, "app-compiler", nodeFile),
        await readPinnedCompilerNode({
          platform,
          arch,
          stagedNodePaths:
            platform === process.platform && arch === process.arch
              ? [join(desktop, "resources/app-compiler", nodeFile)]
              : [],
        }),
        { mode: 0o755 },
      );
      const staged = await stageEngineReader({ resources, platform, arch });
      assert.equal(staged.supported, true);
      assert.deepEqual((await readdir(dirname(staged.bundle))).sort(), [
        "manifest.json",
        "reader.cjs",
      ]);
      if (process.platform === "win32")
        assert.ok(
          (await stat(dirname(staged.bundle))).mode & 0o200,
          "a Windows generation folder stays removable",
        );
      const before = await stat(staged.bundle);
      assert.deepEqual(await stageEngineReader({ resources, platform, arch }), staged);
      assert.equal((await stat(staged.bundle)).mtimeMs, before.mtimeMs);
      const base = join(resources, "engine-reader");
      await t.test(
        "preparation rejects and replaces a stale engine-reader node binary on repeat builds",
        async () => {
          const staleNode = join(dirname(staged.bundle), "node");
          await writeFile(staleNode, "stale duplicate node", { mode: 0o755 });
          await assert.rejects(requireEngineReader(resources, platform, arch), /unexpected files/);
          assert.deepEqual(await stageEngineReader({ resources, platform, arch }), staged);
          assert.deepEqual((await readdir(dirname(staged.bundle))).sort(), [
            "manifest.json",
            "reader.cjs",
          ]);
          await requireEngineReader(resources, platform, arch);
        },
      );
      await t.test(
        "preparation preserves another run's recent staging and generation",
        async () => {
          const names = ["b".repeat(64), ".staging-active", ".selection-active.json"];
          for (const name of names.slice(0, 2)) await mkdir(join(base, name));
          await writeFile(join(base, names[2]), "in progress");
          await stageEngineReader({ resources, platform, arch });
          for (const name of names) await stat(join(base, name));
          for (const name of names) await rm(join(base, name), { recursive: true });
        },
      );
      await t.test(
        "preparation removes old generations and interrupted staging files",
        async () => {
          for (const name of ["a".repeat(64), ".staging-abandoned"]) {
            await mkdir(join(base, name));
            await writeFile(join(base, name, "leftover"), "unused");
            await chmod(join(base, name), 0o555);
            await utimes(join(base, name), 1, 1);
          }
          await writeFile(join(base, ".selection-old.json"), "unused");
          await utimes(join(base, ".selection-old.json"), 1, 1);
          await stageEngineReader({ resources, platform, arch });
          assert.deepEqual(
            (await readdir(base)).sort(),
            [staged.generation, "selection.json"].sort(),
          );
        },
      );
      await t.test(
        "preparation repairs a corrupt existing generation before selecting it",
        async () => {
          await writeFile(staged.bundle, "corrupt existing bundle");
          assert.deepEqual(await stageEngineReader({ resources, platform, arch }), staged);
          await requireEngineReader(resources, platform, arch);
        },
      );
      const config = load(
        await readFile(new URL("../electron-builder.yml", import.meta.url), "utf8"),
      );
      const extraResources = config.extraResources.filter(
        (e) => e.from === "resources/engine-reader" || e.from === "resources/app-compiler",
      );
      assert.equal(extraResources.length, 2);
      // Seed a recent unselected generation containing a legacy node binary to prove packaging excludes it.
      const recentStaleGen = join(base, "c".repeat(64));
      await mkdir(recentStaleGen, { recursive: true });
      await writeFile(join(recentStaleGen, "node"), "legacy unselected node");
      const outDir = join(root, `${platform}-out`);
      const ancestors =
        platform === "darwin"
          ? [
              join(outDir, "dohc.app"),
              join(outDir, "dohc.app", "Contents"),
              join(outDir, "dohc.app", "Contents/Resources"),
            ]
          : platform === "linux"
            ? [outDir, join(outDir, "resources")]
            : [];
      const packaged = ancestors.at(-1) ?? join(root, "packaged");
      await copyFiles(
        getFileMatchers({ extraResources }, "extraResources", packaged, {
          defaultSrc: join(root, "source"),
          globalOutDir: packaged,
          customBuildOptions: {},
          macroExpander: (x) => x,
        }),
      );
      await assert.rejects(stat(join(packaged, "engine-reader", "c".repeat(64), "node")), {
        code: "ENOENT",
      });
      await rm(join(packaged, "engine-reader", "c".repeat(64)), { recursive: true, force: true });
      await rm(recentStaleGen, { recursive: true, force: true });
      if (platform === "linux" || platform === "darwin") {
        // Pre-poison group-writable bits (as umask 0002 leaves) and verify afterPack repairs every ancestor and file.
        const modes = new Map();
        const setMode = async (path, mode) => {
          modes.set(path, mode);
          await chmod(path, mode);
        };
        await mkdir(join(packaged, "engine-reader", "d".repeat(64)));
        const expectedModes = [
          ...ancestors.map((path) => [path, 0o755]),
          [join(packaged, "engine-reader"), 0o755],
          [join(packaged, "engine-reader", staged.generation), 0o755],
          [join(packaged, "engine-reader", "selection.json"), 0o644],
          [join(packaged, "engine-reader", staged.generation, "manifest.json"), 0o644],
          [join(packaged, "engine-reader", staged.generation, "reader.cjs"), 0o644],
          [join(packaged, "app-compiler"), 0o755],
          [join(packaged, "app-compiler", nodeFile), 0o755],
        ];
        if (process.platform !== "win32") {
          for (const [path, mode] of expectedModes)
            await chmod(path, mode === 0o755 ? 0o775 : 0o664);
        }
        await prepareEngineReader(
          {
            appOutDir: outDir,
            electronPlatformName: platform,
            arch: arch === "arm64" ? 3 : 1,
            ...(platform === "darwin"
              ? { packager: { appInfo: { productFilename: "dohc" } } }
              : {}),
          },
          { chmod: setMode },
        );
        for (const [path, mode] of expectedModes) {
          assert.equal(modes.get(path), mode, `requested POSIX mode for ${path}`);
          if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, mode);
        }
        assert.deepEqual(
          (await readdir(join(packaged, "engine-reader"))).sort(),
          [staged.generation, "selection.json"].sort(),
        );
        if (platform === "linux") {
          // Linux arm64 has no desktop reader and returns without touching modes.
          const modeCountBefore = modes.size;
          await prepareEngineReader(
            { appOutDir: root, electronPlatformName: "linux", arch: 3 },
            { chmod: setMode },
          );
          assert.equal(modes.size, modeCountBefore);
        }
      }
      // Updaters replace every packaged file, and macOS ShipIt cannot clear quarantine from a read-only one.
      for (const entry of await readdir(join(packaged, "engine-reader"), {
        recursive: true,
        withFileTypes: true,
      })) {
        const path = join(entry.parentPath, entry.name);
        if (entry.isFile()) assert.ok((await stat(path)).mode & 0o200, `${path} is owner-writable`);
      }
      await t.test("plain rm deletes the staged layout without mode repair", async () => {
        await rm(join(root, "source"), { recursive: true, force: true });
      });
      const installed = await requireEngineReader(packaged, platform, arch);
      assert.deepEqual(JSON.parse(installedReaderConfig(packaged, platform, arch)), installed);
      assert.equal(installedReaderConfig(packaged, platform, "ia32"), undefined);
      assert.equal(installed.node, join(packaged, "app-compiler", nodeFile));
      assert.deepEqual((await readdir(dirname(installed.bundle))).sort(), [
        "manifest.json",
        "reader.cjs",
      ]);
      if (process.platform !== "win32") {
        assert.ok((await stat(installed.node)).mode & 0o111, "shared reader Node is executable");
        assert.equal((await stat(dirname(installed.node))).mode & 0o022, 0);
      }
      for (const key of ["bundle", "node", "manifest"]) {
        const file = installed[key],
          backup = `${file}.saved`;
        await rename(file, backup);
        await assert.rejects(requireEngineReader(packaged, platform, arch), /ENOENT/);
        await mkdir(file);
        await assert.rejects(requireEngineReader(packaged, platform, arch), /regular file/);
        await rm(file, { recursive: true });
        await writeFile(file, "changed");
        await assert.rejects(requireEngineReader(packaged, platform, arch));
        await rm(file);
        await rename(backup, file);
      }
      const manifest = JSON.parse(await readFile(installed.manifest, "utf8"));
      assert.ok(
        manifest.sources.some(
          (source) => source.path === "packages/ydoc-projection/scripts/build-engine-reader.mjs",
        ),
      );
      assert.deepEqual(
        Object.fromEntries(Object.entries(manifest.runtime).filter(([key]) => key !== "sha256")),
        { version: "24.16.0", platform, arch, unicode: "17.0", icu: "78.3" },
      );
      for (const key of ["version", "platform", "arch", "unicode", "icu"]) {
        const changed = structuredClone(manifest);
        changed.runtime[key] = "wrong";
        const { sources, buildSha256, ...identity } = changed;
        changed.buildSha256 = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
        const oldRoot = join(packaged, "engine-reader", staged.generation);
        const newRoot = join(packaged, "engine-reader", changed.buildSha256);
        await chmod(oldRoot, 0o700);
        await writeFile(installed.manifest, JSON.stringify(changed));
        await rename(oldRoot, newRoot);
        await writeFile(
          join(packaged, "engine-reader/selection.json"),
          JSON.stringify({ generation: changed.buildSha256 }),
        );
        await assert.rejects(requireEngineReader(packaged, platform, arch), /identity mismatch/);
        await rename(newRoot, oldRoot);
        await writeFile(installed.manifest, JSON.stringify(manifest));
        await chmod(oldRoot, 0o755);
        await writeFile(
          join(packaged, "engine-reader/selection.json"),
          JSON.stringify({ generation: staged.generation }),
        );
      }
      // Preserve an optional, task-owned layout for native engine integration.
      if (process.env.DOHC_READER_TEST_LAYOUT) {
        const { cp } = await import("node:fs/promises");
        await cp(
          packaged,
          join(
            process.env.DOHC_READER_TEST_LAYOUT,
            platform === "darwin" ? `${platform}-${arch}` : platform,
          ),
          { recursive: true },
        );
      }
      await t.test("plain rm deletes the packaged layout without mode repair", async () => {
        await rm(packaged, { recursive: true, force: true });
      });
    },
  );

test("macOS signing uses the reader hook without enabling Electron Node mode", async () => {
  const config = load(await readFile(new URL("../electron-builder.yml", import.meta.url), "utf8"));
  assert.equal(config.mac.sign, "scripts/sign-engine-reader-macos.mjs");
  assert.equal(config.electronFuses.runAsNode, false);
  await builderRequire("app-builder-lib/out/util/config/config.js").validateConfiguration(config);
  const hook = await builderRequire("app-builder-lib/out/util/resolve.js").resolveFunction(
    "module",
    join(desktop, config.mac.sign),
    "sign",
    desktop,
  );
  assert.equal(typeof hook, "function");
});

test("the reader has no Intel Mac runtime pin", async () => {
  const { PINNED_NODE, SELF_HOST_NODE } = await import("./pinned-node.mjs");
  assert.equal(PINNED_NODE["darwin-x64"], undefined);
  assert.equal(SELF_HOST_NODE["darwin-x64"], undefined);
});

test(
  "beforePack tightens a group-writable packaging umask without loosening a stricter one",
  { skip: process.platform === "win32" },
  () => {
    const saved = process.umask(0o002);
    try {
      tightenPackagingUmask();
      assert.equal(process.umask(0o077), 0o022);
      tightenPackagingUmask();
      assert.equal(process.umask(saved), 0o077);
    } finally {
      process.umask(saved);
    }
  },
);
