import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import * as esbuild from "esbuild";
import { buildClosedAppBuiltins } from "../src/workspaces/closedAppBuiltins.ts";
import { stageAppBackendRuntime } from "./stage-app-backend-runtime.mjs";

const desktopRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = resolve(desktopRoot, "../..");
// npm installs these. The first runs a native binary, and the others hold the Wasm that runs operations.
const INSTALLED = ["esbuild", "quickjs-emscripten-core", "@jitl/quickjs-wasmfile-release-sync"];
// The app kit's own packages, which reach the package already built.
const IN_THE_KIT = ["react", "react-dom", "scheduler", "lucide-react", "tailwindcss"];

// What an app's editor reads beside the app kit's declarations.
const REACT_TYPES = ["@types/react", "@types/react-dom"];

const launcher = (major, minor) => `#!/usr/bin/env node
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < ${major} || (major === ${major} && minor < ${minor})) {
  console.error("dohc-dev needs Node.js ${major}.${minor} or newer. This is " + process.version + ".");
  process.exit(2);
}
// The compiler runs only the esbuild that came with it.
delete process.env.ESBUILD_BINARY_PATH;
// node:sqlite is still marked experimental.
const { emitWarning } = process;
process.emitWarning = (warning, ...rest) =>
  (rest[0]?.type ?? rest[0]) === "ExperimentalWarning" || emitWarning(warning, ...rest);
await import("./main.mjs");
`;

async function packageRoot(name, from) {
  const require = createRequire(join(from, "package.json"));
  // A package of declarations has no file to run.
  const entry = name.startsWith("@types/") ? `${name}/package.json` : name;
  for (let folder = dirname(require.resolve(entry)); ; folder = dirname(folder)) {
    const manifest = await readFile(join(folder, "package.json"), "utf8").then(
      JSON.parse,
      () => null,
    );
    if (manifest?.name === name) return { folder, version: manifest.version };
    if (folder === dirname(folder)) throw new Error(`Cannot find ${name}.`);
  }
}

async function copyLicense(name, folder, destination) {
  const file = (await readdir(folder)).find((entry) => /^licen[cs]e(\.(md|txt))?$/i.test(entry));
  if (!file) throw new Error(`${name} has no license file to ship.`);
  await cp(join(folder, file), join(destination, `${name.replace("/", "-")}.txt`));
}

/** Writes the app kit's declarations to `into`, so an app's editor needs nothing from this repository. */
async function writeKitTypes(kitRoot, into) {
  const tsc = createRequire(join(kitRoot, "package.json")).resolve("typescript/package.json");
  await promisify(execFile)(process.execPath, [
    join(dirname(tsc), "bin/tsc"),
    ...["-p", kitRoot, "--noEmit", "false", "--declaration", "--emitDeclarationOnly"],
    ...["--incremental", "false", "--rootDir", join(kitRoot, "src"), "--outDir", into],
  ]);
  for (const name of await readdir(into)) {
    const file = join(into, name);
    if (name.endsWith(".test.d.ts")) await rm(file);
    else {
      const text = await readFile(file, "utf8");
      await writeFile(
        file,
        name === "icons.d.ts" ? iconTypes(text) : text.replace(/^import "[^"]+\.css";\r?\n/gm, ""),
      );
    }
  }
  await cp(join(kitRoot, "src/globals.d.ts"), join(into, "globals.d.ts"));
}

/** The icons are lucide-react's, which an app's editor doesn't have. Each is the same kind of component. */
function iconTypes(text) {
  const names = /export \{([^}]+)\} from "lucide-react"/.exec(text)[1].match(/\w+/g);
  return `import type { ForwardRefExoticComponent, RefAttributes, SVGProps } from "react";
export interface LucideProps extends RefAttributes<SVGSVGElement>, Partial<Omit<SVGProps<SVGSVGElement>, "ref">> {
    size?: string | number;
    absoluteStrokeWidth?: boolean;
}
export type LucideIcon = ForwardRefExoticComponent<LucideProps>;
${names.map((name) => `export declare const ${name}: LucideIcon;`).join("\n")}
`;
}

/** Writes the installable dohc-dev package to `destination`, replacing only an earlier one. */
export async function buildDevPackage({
  destination = join(desktopRoot, "resources/dohc-dev"),
} = {}) {
  destination = resolve(destination);
  const present = await readdir(destination).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (present.length) {
    const manifest = await readFile(join(destination, "package.json"), "utf8").then(
      JSON.parse,
      () => null,
    );
    if (manifest?.name !== "dohc-dev")
      throw new Error(`${destination} holds something else. Choose an empty folder.`);
  }
  await rm(destination, { recursive: true, force: true });
  await mkdir(join(destination, "builtins"), { recursive: true });
  const licenses = join(destination, "licenses");
  await mkdir(licenses);

  const kitRoot = join(repoRoot, "packages/app-kit");
  const [builtins] = await Promise.all([
    buildClosedAppBuiltins(esbuild, desktopRoot),
    writeKitTypes(kitRoot, join(destination, "types")),
    stageAppBackendRuntime({ destination: join(destination, "runtime") }),
  ]);
  for (const [name, asset] of builtins.files)
    await writeFile(join(destination, "builtins", name), asset.bytes);
  // npm leaves a nested node_modules out of a package, so its manifest lists these instead.
  // main.mjs holds the Collection compiler, and nothing here runs automations.
  for (const extra of [
    "node_modules",
    "manifest.json",
    "automation-worker.mjs",
    "dataset-compiler.mjs",
  ])
    await rm(join(destination, "runtime", extra), { recursive: true, force: true });

  const { metafile } = await esbuild.build({
    absWorkingDir: desktopRoot,
    entryPoints: ["src/dev/main.ts"],
    outfile: join(destination, "main.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    minifyWhitespace: true,
    minifySyntax: true,
    metafile: true,
    logLevel: "error",
    external: INSTALLED,
    define: {
      __DOHC_STAGED_BUILTINS__: JSON.stringify({
        digest: builtins.digest,
        files: Object.fromEntries([...builtins.files].map(([name, asset]) => [name, asset.sha256])),
      }),
    },
  });
  // This repository's MIT packages need their notice too.
  const ours = new Set([kitRoot]);
  const bundled = new Map();
  const [output] = Object.values(metafile.outputs);
  for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
    if (!bytesInOutput) continue;
    const at = input.lastIndexOf("node_modules/");
    if (at < 0) {
      const file = resolve(desktopRoot, input);
      // Data from elsewhere keeps its license beside it.
      const beside = file.replace(/\.\w+$/, ".LICENSE");
      if (existsSync(beside))
        await cp(beside, join(licenses, `${basename(beside, ".LICENSE")}.txt`));
      const [, name] = /^\.\.\/\.\.\/packages\/([^/]+)\//.exec(input) ?? [];
      if (name) ours.add(join(repoRoot, "packages", name));
      continue;
    }
    const parts = input.slice(at + "node_modules/".length).split("/");
    const name = parts.slice(0, parts[0].startsWith("@") ? 2 : 1).join("/");
    bundled.set(name, resolve(desktopRoot, input.slice(0, at), "node_modules", name));
  }
  for (const name of IN_THE_KIT) {
    const from =
      name === "scheduler" ? (await packageRoot("react-dom", desktopRoot)).folder : desktopRoot;
    const { folder } = await packageRoot(name, from).catch(() => packageRoot(name, kitRoot));
    bundled.set(name, folder);
  }
  for (const folder of ours) {
    const { name, license } = JSON.parse(await readFile(join(folder, "package.json"), "utf8"));
    if (license === "MIT") bundled.set(name, folder);
  }
  for (const [name, folder] of bundled) await copyLicense(name, folder, licenses);

  const runtimeRoot = join(repoRoot, "packages/app-backend-runtime");
  const dependencies = {};
  for (const name of INSTALLED) dependencies[name] = (await packageRoot(name, runtimeRoot)).version;
  for (const name of REACT_TYPES) dependencies[name] = (await packageRoot(name, kitRoot)).version;
  const { version } = JSON.parse(await readFile(join(desktopRoot, "package.json"), "utf8"));
  const { engines } = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
  await writeFile(
    join(destination, "package.json"),
    `${JSON.stringify(
      {
        name: "dohc-dev",
        version,
        // Releases carry the package. npm refuses to publish it to its registry.
        private: true,
        description: "Runs a dohc app from a terminal, without the dohc desktop app.",
        license: "AGPL-3.0-only",
        repository: { type: "git", url: "git+https://github.com/dohchq/dohc.git" },
        type: "module",
        bin: { "dohc-dev": "dohc-dev.mjs" },
        engines: { node: engines.node },
        dependencies,
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    join(destination, "dohc-dev.mjs"),
    launcher(...engines.node.match(/\d+/g).map(Number)),
  );
  await chmod(join(destination, "dohc-dev.mjs"), 0o755);
  await cp(join(repoRoot, "LICENSE"), join(destination, "LICENSE"));
  await cp(join(desktopRoot, "src/dev/README.md"), join(destination, "README.md"));
  return { destination, dependencies };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { destination } = await buildDevPackage(
    process.argv[2] ? { destination: process.argv[2] } : {},
  );
  console.log(destination);
}
