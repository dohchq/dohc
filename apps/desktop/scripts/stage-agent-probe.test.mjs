import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runProbeProcess, windowsProbeOwner } from "../src/agents/agentProbeProcess.ts";
import { resolveSpawnCommand } from "../src/process/windowsSpawn.ts";
import { readPinnedCompilerNode } from "./stage-app-compiler.mjs";
import { requireAgentProbe, stageAgentProbe } from "./stage-agent-probe.mjs";
import { packageExtraResources } from "./electron-builder.testSupport.mjs";

const desktopRoot = fileURLToPath(new URL("..", import.meta.url));

async function packageResources(sourceRoot, resourcesRoot) {
  const count = await packageExtraResources(
    sourceRoot,
    resourcesRoot,
    (entry) => entry.from === "resources/agent-probe" || entry.from === "resources/app-compiler",
  );
  assert.equal(count, 2);
}

test(
  "packaged agent probe runs on the compiler's pinned Node and checks its closure",
  { skip: process.platform !== "win32" || process.arch !== "x64", timeout: 120000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "dohc-agent-probe-packaged-"));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const sourceRoot = join(root, "source");
    const compilerRoot = join(sourceRoot, "resources/app-compiler");
    await mkdir(compilerRoot, { recursive: true });
    await writeFile(
      join(compilerRoot, "node.exe"),
      await readPinnedCompilerNode({
        platform: "win32",
        arch: "x64",
        stagedNodePaths: [join(desktopRoot, "resources/app-compiler/node.exe")],
      }),
    );
    const staged = join(sourceRoot, "resources/agent-probe");
    assert.equal((await stageAgentProbe({ destination: staged, compilerRoot })).changed, true);
    assert.equal((await stageAgentProbe({ destination: staged, compilerRoot })).changed, false);
    const resourcesRoot = join(root, "packaged/resources");
    await packageResources(sourceRoot, resourcesRoot);
    await rm(sourceRoot, { recursive: true, force: true });
    const probeRoot = join(resourcesRoot, "agent-probe"),
      packagedCompiler = join(resourcesRoot, "app-compiler");
    await requireAgentProbe(probeRoot, packagedCompiler);
    const owner = windowsProbeOwner(resourcesRoot);
    assert.equal(owner.node, join(packagedCompiler, "node.exe"));
    // Tamper before running the probe to avoid rewriting a just-executed node.exe.
    const relayPath = join(probeRoot, "agentProbeRelay.mjs"),
      relay = await readFile(relayPath);
    await writeFile(relayPath, "changed");
    await assert.rejects(requireAgentProbe(probeRoot, packagedCompiler), /asset changed/);
    await writeFile(relayPath, relay);
    const node = await readFile(owner.node);
    await writeFile(owner.node, "not Node");
    await assert.rejects(requireAgentProbe(probeRoot, packagedCompiler), /Node identity/);
    await rm(owner.node);
    assert.throws(() => windowsProbeOwner(resourcesRoot), /missing/);
    await writeFile(owner.node, node);
    await requireAgentProbe(probeRoot, packagedCompiler);
    const tool = join(root, "tool.cmd");
    await writeFile(tool, "@echo off\r\necho tool 9.8.7\r\n");
    const result = await runProbeProcess(
      resolveSpawnCommand(tool, ["--version"], { cwd: homedir() }),
      new AbortController().signal,
      owner,
    );
    assert.deepEqual(result, { exitCode: 0, stdout: "tool 9.8.7\r\n", stderr: "" });
  },
);
