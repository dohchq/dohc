import { build } from "esbuild";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL("../", import.meta.url));

// esbuild keeps legal comments, but several packages publish the copyright
// notice only in a separate file. Include every package that contributed code.
async function bundleNotices(metafile, notices) {
  const packages = new Map();
  for (const output of Object.values(metafile.outputs)) {
    for (const [file, { bytesInOutput }] of Object.entries(output.inputs)) {
      if (!bytesInOutput || !file.includes("node_modules/")) continue;
      const root = file.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0];
      if (!root) throw new Error("Cannot locate package for " + file);
      const dir = resolve(desktop, root);
      if (packages.has(dir)) continue;
      const { name, version } = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
      packages.set(dir, { name, version });
    }
  }
  const radix = [...packages].find(([, pkg]) => pkg.name === "@radix-ui/react-select")?.[0];
  const texts = [];
  for (const [dir, { name, version }] of packages) {
    const license = (await readdir(dir)).find((f) => /^license(?:\.md|\.txt)?$/i.test(f));
    let file;
    if (license) file = join(dir, license);
    // Some small Radix modules omit the monorepo's common MIT license.
    else if (name.startsWith("@radix-ui/") && radix) file = join(radix, "LICENSE");
    else if (name === "react-remove-scroll-bar" && version === "2.3.8")
      file = join(desktop, "scripts/react-remove-scroll-bar.LICENSE");
    else throw new Error("Missing bundled license for " + name);
    texts.push(name + "@" + version + "\n" + (await readFile(file, "utf8")));
  }
  await writeFile(join(notices, "bundled-licenses.txt"), texts.sort().join("\n\n"));
}

// A separate program, never part of the privileged renderer. Keep the worker,
// WASM and font paths relative to import.meta.url as published by the engines.
export async function buildOfficeAssets() {
  const out = join(desktop, "dist/office");
  await rm(out, { recursive: true, force: true });
  const dist = join(out, "dist");
  const notices = join(out, "notices");
  await mkdir(notices, { recursive: true });
  const copy = async (src, dir, pattern) => {
    for (const name of await readdir(src))
      if (pattern.test(name)) await cp(join(src, name), join(dir, name), { recursive: true });
  };
  const entry = join(desktop, "src/office/editor.tsx");
  const { metafile } = await build({
    metafile: true,
    absWorkingDir: desktop,
    entryPoints: [entry],
    outdir: dist,
    bundle: true,
    splitting: true,
    minify: true,
    format: "esm",
    platform: "browser",
    target: "chrome150",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    legalComments: "linked",
  });
  await bundleNotices(metafile, notices);
  for (const format of ["docx", "xlsx", "pptx"]) {
    const ui = require.resolve("@betteroffice/" + format + "-react");
    const engine = dirname(createRequire(ui).resolve("@betteroffice/" + format));
    await copy(engine, dist, /Worker\.mjs$/);
    for (const file of await readdir(join(engine, "generated"), { recursive: true })) {
      if (file.endsWith(".wasm"))
        await cp(join(engine, "generated", file), join(dist, "generated", file));
    }
    for (const [name, source] of [
      [format, engine],
      [format + "-react", dirname(ui)],
    ]) {
      await copy(dirname(source), join(notices, name), /^(LICENSE|NOTICE|THIRD-PARTY-NOTICES)/);
    }
  }
  for (const name of ["fonts", "fonts-latin"]) {
    const source = dirname(dirname(require.resolve("@betteroffice/" + name)));
    await cp(join(source, "assets"), join(out, "assets"), { recursive: true });
    await copy(source, join(notices, name), /^LICENSE/);
  }
  await cp(
    join(dirname(require.resolve("@betteroffice/fonts")), "decoder"),
    join(dist, "decoder"),
    { recursive: true },
  );
  await writeFile(
    join(notices, "NOTICE"),
    "BetterOffice\nCopyright 2026 Elia Hilse, The OpenOOXML Project\n",
  );
  await cp(join(desktop, "src/office/index.html"), join(out, "index.html"));
}
