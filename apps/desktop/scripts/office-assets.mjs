import { build } from "esbuild";
import { cp, mkdir, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL("../", import.meta.url));

// A separate program, never part of the privileged renderer. Keep the worker,
// WASM and font paths relative to import.meta.url as published by the engines.
export async function buildOfficeAssets(out = join(desktop, "dist/office")) {
  const dist = join(out, "dist");
  const notices = join(out, "notices");
  await mkdir(notices, { recursive: true });
  const copy = async (src, dir, pattern) => {
    for (const name of await readdir(src))
      if (pattern.test(name)) await cp(join(src, name), join(dir, name), { recursive: true });
  };
  const entry = join(desktop, "src/office/editor.tsx");
  await build({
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
