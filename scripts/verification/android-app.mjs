// The Android sample check's app. Building it from nothing takes most of the check, and most pull requests change only
// JavaScript, so main saves the app it built and a pull request puts its own JavaScript into that one.
//   key                    names main's saved app by what goes into the native build (nativeInputs)
//   build <apk> [saved]    builds the app with Gradle and, on main, saves it for reuse
//   reuse <saved> <apk>    puts this checkout's JavaScript and assets into the saved app; writes no APK, and says why,
//                          when only a full build will do
// The saved app has no JavaScript, so an app that starts always runs this checkout's.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const mobile = join(root, "apps/mobile");
const jsBundle = "assets/index.android.bundle";

/**
 * What the native build reads, as GitHub path filters: the last match decides. warm-android-app.yml starts on the same
 * list. A new file under apps/mobile counts as native until it is excluded here. The excluded ones reach the app only
 * through Metro, whose whole output `reuse` compares, or not at all. The lockfile covers every dependency.
 */
export const nativeInputs = [
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "package.json",
  ".npmrc",
  ".pnpmfile.*",
  ".node-version",
  ".nvmrc",
  "patches/**",
  "apps/mobile/**",
  "!apps/mobile/app/**",
  "!apps/mobile/src/**",
  "!apps/mobile/editor/**",
  "!apps/mobile/sketch/**",
  "!apps/mobile/scripts/**",
  "!apps/mobile/uitests/**",
  "!apps/mobile/modules/*/ios/**",
  "!apps/mobile/modules/*/*.ts",
  "!apps/mobile/index.js",
  "!apps/mobile/metro.config.js",
  "!apps/mobile/tsconfig.json",
  "!apps/mobile/eas.json",
  "!apps/mobile/**/*.md",
  // plugins/androidLaunchTheme.js draws the splash from the mark in this file.
  "packages/brand/src/DohcLogo.tsx",
  // A workspace package with native code of its own would be linked like the app's modules.
  "packages/**/android/**",
  "packages/**/expo-module.config.json",
  "packages/**/react-native.config.js",
  ".github/workflows/android-ui.yml",
  ".github/workflows/warm-android-app.yml",
  "scripts/verification/android-app.mjs",
];

// GitHub's globs, which match dotfiles too; Node's matchesGlob doesn't.
const globs = nativeInputs.map((input) => ({
  native: !input.startsWith("!"),
  pattern: new RegExp(
    `^${input
      .replace(/^!/u, "")
      .split(/(\*\*\/|\*\*|\*)/u)
      .map(
        (part) =>
          ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*" })[part] ??
          part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"),
      )
      .join("")}$`,
    "u",
  ),
}));

export const isNativeInput = (path) =>
  globs.findLast(({ pattern }) => pattern.test(path))?.native ?? false;

/** The saved app's cache key: the mode, contents and path of each native input in `git ls-files -s -z`. */
export function nativeKey(listing) {
  const hash = createHash("sha256");
  for (const entry of listing.split("\0"))
    if (entry && isNativeInput(entry.slice(entry.indexOf("\t") + 1))) hash.update(`${entry}\0`);
  return `android-sample-app-v1-${hash.digest("hex")}`;
}

/**
 * Which files of the saved app to replace, as [asset, file in the app] pairs, or why it takes a full build. Both sides
 * map each asset Metro wrote to its SHA-256; `entries` has the file in the app that holds each saved asset as is. Android
 * numbers resources by name, so another set of names needs a full build, as does a changed asset that Gradle rewrote.
 */
export function planSwap(saved, built) {
  const added = Object.keys(built).filter((name) => !Object.hasOwn(saved.assets, name));
  const removed = Object.keys(saved.assets).filter((name) => !Object.hasOwn(built, name));
  if (added.length || removed.length)
    return {
      rebuild: `assets were ${[added.length && `added (${added.join(", ")})`, removed.length && `removed (${removed.join(", ")})`].filter(Boolean).join(" and ")}`,
    };
  const changed = Object.keys(built).filter((name) => built[name] !== saved.assets[name]);
  const rewritten = changed.filter((name) => !saved.entries[name]);
  if (rewritten.length) return { rebuild: `the app holds ${rewritten.join(", ")} in another form` };
  return { replace: changed.map((name) => [name, saved.entries[name]]) };
}

const run = (command, args, options = {}) =>
  execFileSync(command, args, { stdio: "inherit", ...options });
const sampleEnv = { ...process.env, EXPO_PUBLIC_DOHC_SAMPLE: "1" };
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const filesIn = (directory) =>
  existsSync(directory)
    ? readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) =>
          relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/"),
        )
        .sort()
    : [];
const hashesIn = (directory) =>
  Object.fromEntries(filesIn(directory).map((name) => [name, sha256(join(directory, name))]));

// The page editor and the sketch canvas, which Metro bundles as assets.
function buildWebAssets() {
  for (const script of ["build-editor.mjs", "build-sketch.mjs"])
    run(process.execPath, [join("scripts", script)], { cwd: mobile });
}

// Everything Metro writes into the app: one bundle, and its assets as Android resources.
function metroOutput(bundles, resources) {
  const written = filesIn(bundles);
  if (written.join() !== "index.android.bundle")
    throw new Error(`expected only index.android.bundle from Metro, not ${written.join(", ")}`);
  return hashesIn(resources);
}

function build(apk, saved) {
  run(
    "pnpm",
    "exec expo prebuild --platform android --no-install --template ./node_modules/expo/template.tgz".split(
      " ",
    ),
    { cwd: mobile },
  );
  buildWebAssets();
  // A release build bundles the JavaScript, so the app runs without a development server.
  run(
    "./gradlew",
    ["assembleRelease", "-PreactNativeArchitectures=x86_64", "--no-daemon", "--console=plain"],
    { cwd: join(mobile, "android"), env: sampleEnv },
  );
  copyFileSync(join(mobile, "android/app/build/outputs/apk/release/app-release.apk"), apk);
  if (saved) save(apk, saved);
}

function save(apk, saved) {
  const generated = join(mobile, "android/app/build/generated");
  const assets = metroOutput(
    join(generated, "assets/react/release"),
    join(generated, "res/react/release"),
  );
  // A release build shortens resource paths, so find each asset by its contents. One that Gradle rewrote, or whose
  // contents the app holds twice, has no entry.
  const unpacked = mkdtempSync(join(tmpdir(), "dohc-android-app-"));
  run("unzip", ["-q", apk, "res/*", "-d", unpacked]);
  const holders = Map.groupBy(filesIn(unpacked), (name) => sha256(join(unpacked, name)));
  const entries = {};
  for (const [name, hash] of Object.entries(assets)) {
    const found = holders.get(hash) ?? [];
    if (found.length === 1) entries[name] = found[0];
  }
  rmSync(unpacked, { recursive: true });
  mkdirSync(saved, { recursive: true });
  copyFileSync(apk, join(saved, "app.apk"));
  run("zip", ["-q", "-d", join(saved, "app.apk"), jsBundle]);
  writeFileSync(join(saved, "app.json"), JSON.stringify({ assets, entries }, null, 2));
  console.log(
    `Saved the app with ${Object.keys(entries).length} of ${Object.keys(assets).length} assets replaceable.`,
  );
}

// The same commands as React Native's Gradle task (BundleHermesCTask), without Gradle. The source map has the name Gradle
// gives it because the bundle holds that name, so the same JavaScript makes the same bundle.
function bundle(out) {
  buildWebAssets();
  const require = createRequire(join(mobile, "package.json"));
  const expo = createRequire(require.resolve("expo/package.json"));
  const reactNative = createRequire(require.resolve("react-native/package.json"));
  const file = join(out, "bundle/index.android.bundle");
  const resources = join(out, "res");
  for (const directory of [dirname(file), resources]) mkdirSync(directory, { recursive: true });
  run(
    process.execPath,
    [
      expo.resolve("@expo/cli"),
      "export:embed",
      ...["--platform", "android", "--dev", "false", "--reset-cache", "--entry-file", "index.js"],
      ...["--bundle-output", file, "--assets-dest", resources],
      ...[
        "--sourcemap-output",
        join(out, `${basename(file)}.packager.map`),
        "--minify",
        "false",
        "--verbose",
      ],
    ],
    { cwd: mobile, env: sampleEnv },
  );
  const hermes = dirname(reactNative.resolve("hermes-compiler/package.json"));
  const bytecode = join(out, "index.android.bundle.hbc");
  run(
    join(hermes, "hermesc/linux64-bin/hermesc"),
    [
      ...["-w", "-emit-binary", "-max-diagnostic-width=80", "-out", bytecode, file],
      ...["-O", "-output-source-map"],
    ],
    { cwd: mobile },
  );
  renameSync(bytecode, file);
  return { file, resources, assets: metroOutput(dirname(file), resources) };
}

function reuse(saved, apk) {
  // The check takes any APK found here for the reused app.
  rmSync(apk, { force: true });
  const work = mkdtempSync(join(tmpdir(), "dohc-android-app-"));
  const { file, resources, assets } = bundle(work);
  const plan = planSwap(JSON.parse(readFileSync(join(saved, "app.json"), "utf8")), assets);
  if (plan.rebuild) {
    console.log(`Building the whole app: ${plan.rebuild}.`);
    return;
  }
  const changes = [
    [file, jsBundle],
    ...plan.replace.map(([name, entry]) => [join(resources, name), entry]),
  ];
  const stage = join(work, "stage");
  for (const [from, entry] of changes) {
    mkdirSync(dirname(join(stage, entry)), { recursive: true });
    copyFileSync(from, join(stage, entry));
  }
  const unsigned = join(work, "app.apk");
  copyFileSync(join(saved, "app.apk"), unsigned);
  // Stored, not compressed, as React Native keeps its bundle.
  run("zip", ["-q", "-X", "-0", unsigned, ...changes.map(([, entry]) => entry)], { cwd: stage });
  const versions = join(process.env.ANDROID_HOME, "build-tools");
  const tools = join(
    versions,
    readdirSync(versions)
      .filter((name) => /^\d+\.\d+\.\d+$/u.test(name))
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
      .at(-1),
  );
  const aligned = join(work, "aligned.apk");
  run(join(tools, "zipalign"), ["-P", "16", "4", unsigned, aligned]);
  // The debug key that Expo's template signs a release build with. Gradle writes no v1 signature either.
  const keystore = join(work, "debug.keystore");
  const template = join(mobile, "node_modules/expo/template.tgz");
  writeFileSync(
    keystore,
    execFileSync("tar", ["-xzOf", template, "package/android/app/debug.keystore"]),
  );
  const password = ["--ks-pass", "pass:android", "--key-pass", "pass:android"];
  run(join(tools, "apksigner"), [
    ...["sign", "--v1-signing-enabled", "false", "--ks", keystore, ...password, aligned],
  ]);
  for (const [from, entry] of changes)
    if (
      !readFileSync(from).equals(
        execFileSync("unzip", ["-p", aligned, entry], { maxBuffer: 256 << 20 }),
      )
    )
      throw new Error(`the app doesn't hold this checkout's ${entry}`);
  copyFileSync(aligned, apk);
  rmSync(work, { recursive: true });
  console.log(
    `Reused main's native app with this checkout's JavaScript and ${plan.replace.length} changed assets.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "key")
    console.log(
      nativeKey(
        execFileSync("git", ["ls-files", "-s", "-z"], {
          cwd: root,
          encoding: "utf8",
          maxBuffer: 64 << 20,
        }),
      ),
    );
  else if (command === "build" && args.length) build(...args);
  else if (command === "reuse" && args.length === 2) reuse(...args);
  else throw new Error("usage: android-app.mjs key | build <apk> [saved] | reuse <saved> <apk>");
}
