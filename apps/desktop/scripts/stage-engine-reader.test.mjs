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
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { stageEngineReader, requireEngineReader } from "./stage-engine-reader.mjs";
import { readPinnedCompilerNode } from "./stage-app-compiler.mjs";
import { PINNED_NODE } from "./pinned-node.mjs";
import { useCachedNodeDownloads } from "./pinned-node-downloads.testSupport.mjs";
import { installedReaderConfig } from "../src/workspaces/installedReaderConfig.ts";
import { builderRequire } from "./electron-builder.testSupport.mjs";
import prepareEngineReader from "./prepare-engine-reader.mjs";

builderRequire("app-builder-lib");
const { getFileMatchers, copyFiles } = builderRequire("app-builder-lib/out/fileMatcher.js");
const { WinPackager } = builderRequire("app-builder-lib/out/winPackager.js");
const desktop = fileURLToPath(new URL("..", import.meta.url));
useCachedNodeDownloads();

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

test(
  "linux-x64 packaged resources contain the verified reader closure",
  { timeout: 180000 },
  async (t) => {
    const platform = "linux",
      arch = "x64";
    const root = await mkdtemp(join(tmpdir(), "dohc-reader-layout-"));
    t.after(() => rm(root, { recursive: true, force: true }));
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
    const before = await stat(staged.bundle);
    assert.deepEqual(await stageEngineReader({ resources, platform, arch }), staged);
    assert.equal((await stat(staged.bundle)).mtimeMs, before.mtimeMs);
    const base = join(resources, "engine-reader");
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
    const packaged = join(outDir, "resources");
    const ancestors = [outDir, packaged];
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
      for (const [path, mode] of expectedModes) await chmod(path, mode === 0o755 ? 0o775 : 0o664);
    }
    await prepareEngineReader(
      {
        appOutDir: outDir,
        electronPlatformName: platform,
        arch: 1,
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
    // Updaters replace every packaged file, and macOS ShipIt cannot clear quarantine from a read-only one.
    for (const entry of await readdir(join(packaged, "engine-reader"), {
      recursive: true,
      withFileTypes: true,
    })) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isFile()) assert.ok((await stat(path)).mode & 0o200, `${path} is owner-writable`);
    }
    await rm(join(root, "source"), { recursive: true, force: true });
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
  },
);
