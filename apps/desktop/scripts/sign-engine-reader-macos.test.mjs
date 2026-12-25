import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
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
import { installedReaderConfig } from "../src/workspaces/installedReaderConfig.ts";
import { NODE_VERSION, PINNED_NODE } from "./pinned-node.mjs";
import signReader from "./sign-engine-reader-macos.mjs";
import { useCachedNodeDownloads } from "./pinned-node-downloads.testSupport.mjs";
import { builderRequire } from "./electron-builder.testSupport.mjs";

builderRequire("app-builder-lib");
const desktop = fileURLToPath(new URL("..", import.meta.url));
useCachedNodeDownloads();
const { resolveFunction } = builderRequire("app-builder-lib/out/util/resolve.js");
const config = load(await readFile(new URL("../electron-builder.yml", import.meta.url), "utf8"));

async function removeLayout(path) {
  const base = join(path, "engine-reader");
  await chmod(base, 0o700).catch(() => {});
  for (const entry of await readdir(base).catch(() => []))
    await chmod(join(base, entry), 0o700).catch(() => {});
  await rm(path, { recursive: true, force: true });
}

// ShipIt clears quarantine from every file of a macOS update, which needs the owner's write bit.
async function assertOwnerWritable(base) {
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile()) assert.ok((await stat(path)).mode & 0o200, `${path} is owner-writable`);
  }
}

test("packaged macOS runtime signing", { timeout: 600000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dohc-reader-signing-")),
    source = join(root, "source"),
    app = join(root, "dohc.app"),
    resources = join(app, "Contents/Resources");
  t.after(async () => {
    await removeLayout(source);
    await removeLayout(resources);
    await rm(root, { recursive: true, force: true });
  });
  const sourceCompiler = join(source, "app-compiler");
  await mkdir(sourceCompiler, { recursive: true, mode: 0o755 });
  await chmod(sourceCompiler, 0o755);
  await writeFile(
    join(sourceCompiler, "node"),
    await readPinnedCompilerNode({
      platform: "darwin",
      arch: "arm64",
      stagedNodePaths:
        process.platform === "darwin" && process.arch === "arm64"
          ? [join(desktop, "resources/app-compiler/node")]
          : [],
    }),
    { mode: 0o755 },
  );
  const upstreamCompilerManifest = {
    platform: "darwin",
    arch: "arm64",
    nodeVersion: NODE_VERSION,
    nodeSha256: PINNED_NODE["darwin-arm64"].sha256,
    files: { node: PINNED_NODE["darwin-arm64"].sha256, "unchanged-asset": "unchanged digest" },
  };
  await writeFile(join(sourceCompiler, "manifest.json"), JSON.stringify(upstreamCompilerManifest), {
    mode: 0o644,
  });
  const staged = await stageEngineReader({ resources: source, platform: "darwin", arch: "arm64" });
  const sourceBase = join(source, "engine-reader");
  await cp(source, resources, { recursive: true });
  const original = await requireEngineReader(resources, "darwin", "arm64");
  const modes = new Map();
  const setMode = async (path, mode) => {
    modes.set(path, mode);
    await chmod(path, mode);
  };
  if (config.afterPack) {
    const hook = await resolveFunction(
      "module",
      join(desktop, config.afterPack),
      "afterPack",
      desktop,
    );
    await hook(
      {
        appOutDir: root,
        electronPlatformName: "darwin",
        arch: 3,
        packager: { appInfo: { productFilename: "dohc" } },
      },
      { chmod: setMode },
    );
  }
  const sourceManifest = await readFile(staged.manifest),
    sourceSelection = await readFile(join(sourceBase, "selection.json"));
  const sourceCompilerManifest = await readFile(join(sourceCompiler, "manifest.json"));
  const sourceNodeHash = PINNED_NODE["darwin-arm64"].sha256;
  const compilerNode = join(resources, "app-compiler/node");
  assert.equal(original.node, compilerNode);
  let attempts = 0,
    verifications = 0,
    outerCalls = 0;
  const options = {
    app,
    platform: "darwin",
    identity: "synthetic-app-identity",
    keychain: "/synthetic.keychain",
    ignore: (file) => file.endsWith("already-ignored"),
  };
  await signReader(
    options,
    {},
    {
      chmod: setMode,
      run: async (command, args) => {
        assert.equal(command, "/usr/bin/codesign");
        const node = args.at(-1);
        assert.equal(node, compilerNode);
        if (args.includes("--sign")) {
          attempts++;
          assert.equal(args[args.indexOf("--sign") + 1], options.identity);
          assert.equal(args[args.indexOf("--options") + 1], "runtime");
          assert.equal(args[args.indexOf("--keychain") + 1], options.keychain);
          assert.ok(args.includes("--timestamp"));
          const plist = await readFile(args[args.indexOf("--entitlements") + 1], "utf8");
          assert.deepEqual(
            [...plist.matchAll(/<key>([^<]+)<[/]key>/g)].map((match) => match[1]),
            ["com.apple.security.cs.allow-jit"],
          );
          await writeFile(
            node,
            Buffer.concat([await readFile(node), Buffer.from("synthetic signature")]),
          );
        } else {
          verifications++;
          assert.deepEqual(args, ["--verify", "--strict", node]);
        }
      },
      signApp: async (signedOptions) => {
        outerCalls++;
        assert.equal(verifications, 1);
        const signedNodeHash = createHash("sha256")
          .update(await readFile(compilerNode))
          .digest("hex");
        const compilerManifest = JSON.parse(
          await readFile(join(resources, "app-compiler/manifest.json"), "utf8"),
        );
        assert.deepEqual(compilerManifest, {
          ...upstreamCompilerManifest,
          files: {
            ...upstreamCompilerManifest.files,
            node: signedNodeHash,
          },
        });
        assert.notEqual(compilerManifest.files.node, upstreamCompilerManifest.files.node);
        const final = JSON.parse(installedReaderConfig(resources, "darwin", "arm64"));
        const finalManifest = JSON.parse(await readFile(final.manifest, "utf8"));
        assert.equal(final.node, compilerNode);
        assert.notEqual(final.bundle, original.bundle);
        assert.equal(finalManifest.runtime.sha256, signedNodeHash);
        const { sources, buildSha256, ...identity } = finalManifest;
        assert.equal(
          buildSha256,
          createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
        );
        assert.equal(dirname(final.bundle), join(resources, "engine-reader", buildSha256));
        assert.deepEqual((await readdir(dirname(final.bundle))).sort(), [
          "manifest.json",
          "reader.cjs",
        ]);
        assert.ok(signedOptions.ignore(compilerNode));
        assert.ok(signedOptions.ignore("already-ignored"));
        assert.equal(
          signedOptions.ignore(join(resources, "workspace-engine/dohc-workspace-engine")),
          false,
        );
        assert.equal(signedOptions.optionsForFile, options.optionsForFile);
        for (const [path, mode] of [
          [join(resources, "engine-reader"), 0o755],
          [dirname(final.bundle), 0o755],
          [join(resources, "engine-reader/selection.json"), 0o644],
          [final.manifest, 0o644],
          [join(resources, "app-compiler"), 0o755],
          [join(resources, "app-compiler/manifest.json"), 0o644],
          [compilerNode, 0o755],
        ]) {
          assert.equal(modes.get(path === final.manifest ? original.manifest : path), mode);
          if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, mode);
        }
        await assertOwnerWritable(join(resources, "engine-reader"));
        await assertOwnerWritable(join(resources, "app-compiler"));
      },
    },
  );
  assert.equal(attempts, 1);
  assert.equal(outerCalls, 1);
  assert.deepEqual(await readFile(join(sourceCompiler, "manifest.json")), sourceCompilerManifest);
  assert.equal(
    createHash("sha256")
      .update(await readFile(join(sourceCompiler, "node")))
      .digest("hex"),
    sourceNodeHash,
  );
  assert.deepEqual(await readFile(staged.manifest), sourceManifest);
  assert.deepEqual(await readFile(join(sourceBase, "selection.json")), sourceSelection);
  await requireEngineReader(source, "darwin", "arm64");
});

const developerIDRequirement =
  "anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists";

for (const [name, signature, failure] of [
  ["required signing rejects a self-signed Developer ID name", "self-signed", /Developer ID/],
  ["required signing accepts a verified Developer ID", "developer", undefined],
])
  test(`electron-builder sign path: ${name}`, async (t) => {
    const { MacPackager } = builderRequire("app-builder-lib/out/macPackager.js");
    const { MacTargetHelper } = builderRequire("app-builder-lib/out/mac/MacTargetHelper.js");
    const { PlatformPackager } = builderRequire("app-builder-lib/out/platformPackager.js");
    const codesign = builderRequire("app-builder-lib/out/codeSign/macCodeSign.js");
    t.mock.method(codesign, "isSignAllowed", () => true);
    t.mock.method(codesign, "findIdentity", async () => null);
    const root = await mkdtemp(join(tmpdir(), "dohc-reader-sign-path-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "dohc.app"));
    assert.ok(config.mac.sign);
    let checks = 0,
      afterSign = 0;
    const packager = {
      forceCodeSigning: true,
      platformSpecificBuildOptions: {
        ...config.mac,
        identity: "bad-synthetic-identity",
        type: "distribution",
      },
      codeSigningInfo: { value: Promise.resolve({}) },
      appInfo: { productFilename: "dohc" },
      computeAsarOptions: async () => null,
      sign: MacPackager.prototype.sign,
      signApp: MacPackager.prototype.signApp,
      doSign: () => assert.fail("custom signer must never run without a resolved identity"),
      info: {
        emitAfterSign: async (context) => {
          afterSign++;
          if (!config.afterSign) return;
          const hook = await resolveFunction(
            "module",
            join(desktop, config.afterSign),
            "afterSign",
            desktop,
          );
          await hook(context, {
            run: async (command, args) => {
              checks++;
              assert.equal(command, "/usr/bin/codesign");
              assert.equal(args.at(-1), join(root, "dohc.app"));
              if (args.includes("--verify")) {
                // Only Apple's anchored Developer ID certificate chain satisfies -R.
                if (args.includes(`-R=${developerIDRequirement}`) && signature !== "developer")
                  throw Error("code failed requirement");
                return { stdout: "", stderr: "" };
              }
              assert.deepEqual(args, ["--display", "--verbose=2", join(root, "dohc.app")]);
              const authority = "Authority=Developer ID Application: Synthetic (SYNTHETIC1)\n";
              return { stdout: "", stderr: authority };
            },
          });
        },
      },
    };
    packager.helper = new MacTargetHelper(packager);
    const operation = PlatformPackager.prototype.doSignAfterPack.call(
      packager,
      root,
      root,
      "darwin",
      3,
      config.mac,
      [],
    );
    if (failure) await assert.rejects(operation, failure);
    else await operation;
    assert.equal(afterSign, 1, "the real signApp return emits afterSign even without an identity");
    assert.equal(
      checks,
      1,
      "one designated-requirement verification, without display-name matching",
    );
  });
