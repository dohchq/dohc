import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, externalizeDepsPlugin, type UserConfig } from "electron-vite";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import type { Plugin } from "vite";
import { singleReact } from "../../tools/single-react";
import { lazySchemas } from "./scripts/lazy-schemas.mjs";
import { buildOfficeAssets } from "./scripts/office-assets.mjs";
import { EXCALIDRAW_ASSET_FOLDER } from "./src/renderer/excalidrawFonts";

// Electron 43.3.0 ships Chromium 150 and Node 24.18. electron-vite 5.0.0
// maps Electron targets only through major 39, so keep these explicit until
// upstream support lands. Update both with the `electron` pin in package.json.
const electronMainTarget = "node24.18";
const electronRendererTarget = "chrome150";

// Runtime dependencies that stay in package.json dependencies for packaging
// metadata or main externalization, but must be bundled into main or the
// sandboxed preload. Workspace packages and build-time libraries live in
// devDependencies and are bundled automatically by externalizeDepsPlugin.
export const mainBundledRuntimeDeps = ["electron-updater"];
export const preloadBundledRuntimeDeps = ["zod"];

// Electron starts dist/main/main.js, the small entry module that counts the
// launch and then imports the app's main module, dist/main/app.js.
export const mainBuildEntries = {
  main: "src/entry.ts",
  app: "src/main.ts",
  "workspace-database-worker": "src/workspaces/workspaceDatabaseThread.ts",
  "document-projection-worker": "src/workspaces/documentProjectionThread.ts",
  "document-preview": "src/workspaces/documentPreviewProcess.ts",
  "workspace-files-worker": "src/workspaces/workspaceFilesThread.ts",
  "collection-history-worker": "src/workspaces/localDatasetHistoryThread.ts",
};

// micromark's browser build decodes character references through a DOM
// element, and the chat Markdown worker has no DOM. Every renderer context
// uses the package's entity table instead.
export const rendererAlias = {
  "decode-named-character-reference": createRequire(import.meta.url).resolve(
    "decode-named-character-reference",
  ),
};

// Excalidraw asks for <asset path>fonts/<family>/<file>.woff2. The renderer
// serves the installed package's fonts under that path.
export const excalidrawFontsSource = join(
  dirname(createRequire(import.meta.url).resolve("@excalidraw/excalidraw")),
  "fonts",
);
const excalidrawFontsOutput = `${EXCALIDRAW_ASSET_FOLDER}fonts`;

export async function excalidrawFontAssets(): Promise<{ fileName: string; source: string }[]> {
  const entries = await readdir(excalidrawFontsSource, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const source = join(entry.parentPath, entry.name);
      const name = relative(excalidrawFontsSource, source).split(sep).join("/");
      return { fileName: `${excalidrawFontsOutput}/${name}`, source };
    })
    .sort((left, right) => left.fileName.localeCompare(right.fileName));
}

// Excalidraw gives every font face its CDN as a second source. The content
// security policy blocks the CDN, and Chromium reports each blocked source as
// the face is created, so a drawing logged about 230 refused requests.
const excalidrawCdnFallback = /[\w$]+\.push\(new URL\([\w$]+, ?[\w$]+\.ASSETS_FALLBACK_URL\)\)/gu;

export function withoutExcalidrawCdnFallback(code: string): string {
  const found = code.match(excalidrawCdnFallback)?.length ?? 0;
  if (found !== 1) throw new Error(`Expected one Excalidraw CDN font fallback, found ${found}.`);
  return code.replace(excalidrawCdnFallback, "0");
}

// Excalidraw ignores Delete, arrows and tool letters pressed inside any modal
// dialog. The Sketch editor is itself in one, so only dialogs without the
// drawing in them, such as Excalidraw's own, may hold those keys back.
const excalidrawModalKeys = `closest?.('[aria-modal="true"]')`;

export function withExcalidrawKeysInDialogs(code: string): string {
  const found = code.split(excalidrawModalKeys).length - 1;
  if (found !== 1) throw new Error(`Expected one Excalidraw dialog key check, found ${found}.`);
  return code.replace(
    excalidrawModalKeys,
    `closest?.('[aria-modal="true"]:not(:has(canvas.interactive))')`,
  );
}

function excalidrawFonts(): Plugin {
  return {
    name: "excalidraw-fonts",
    transform(code, id) {
      if (
        !/[\\/]@excalidraw[\\/_]excalidraw[\\/.]/u.test(id) ||
        !code.includes("ASSETS_FALLBACK_URL")
      )
        return null;
      return {
        code: withExcalidrawKeysInDialogs(withoutExcalidrawCdnFallback(code)),
        map: null,
      };
    },
    configureServer(server) {
      let assets: ReturnType<typeof excalidrawFontAssets> | undefined;
      server.middlewares.use(`/${excalidrawFontsOutput}`, (request, response, next) => {
        const fileName = `${excalidrawFontsOutput}${new URL(request.url ?? "/", "http://renderer").pathname}`;
        (assets ??= excalidrawFontAssets())
          .then((list) => {
            const match = list.find((asset) => asset.fileName === fileName);
            return match ? readFile(match.source) : null;
          })
          .then(
            (bytes) => {
              if (!bytes) return next();
              response.setHeader("Content-Type", "font/woff2");
              response.end(bytes);
            },
            () => next(),
          );
      });
    },
    async generateBundle() {
      for (const asset of await excalidrawFontAssets()) {
        this.emitFile({
          type: "asset",
          fileName: asset.fileName,
          source: await readFile(asset.source),
        });
      }
    },
  };
}

// Only PDF.js's parser, static fonts, character maps and JavaScript image
// decoders. The viewer and scripting sandbox never enter the app.
function documentAssets(): Plugin {
  const require = createRequire(import.meta.url);
  const source = dirname(require.resolve("pdfjs-dist/package.json"));
  const files = new Map([["pdf.worker.min.mjs", join(source, "build/pdf.worker.min.mjs")]]);
  return {
    name: "document-assets",
    async configResolved() {
      for (const folder of ["standard_fonts", "cmaps", "wasm"]) {
        for (const name of await readdir(join(source, folder))) {
          if (folder === "wasm" && !/^(?:jbig2|openjpeg)_nowasm_fallback\.js$|^LICENSE/.test(name))
            continue;
          files.set(name, join(source, folder, name));
        }
      }
      for (const dependency of ["pdfjs-dist", "word-extractor", "yauzl", "@e965/xlsx"]) {
        const dir =
          dependency === "@e965/xlsx"
            ? dirname(require.resolve(dependency))
            : dirname(require.resolve(dependency + "/package.json"));
        files.set("LICENSE_" + dependency.split("/").at(-1), join(dir, "LICENSE"));
      }
    },
    configureServer(server) {
      server.middlewares.use("/document-pdf", (request, response, next) => {
        const name = new URL(request.url ?? "/", "http://renderer").pathname.slice(1);
        const path = files.get(name);
        if (!path) return next();
        readFile(path).then((bytes) => {
          response.setHeader(
            "Content-Type",
            name.endsWith("js") ? "text/javascript" : "application/octet-stream",
          );
          response.end(bytes);
        }, next);
      });
    },
    async generateBundle() {
      for (const [name, path] of files)
        this.emitFile({
          type: "asset",
          fileName: "document-pdf/" + name,
          source: await readFile(path),
        });
    },
  };
}

function effectFree(surface: "preload" | "renderer"): Plugin {
  return {
    name: `effect-free-${surface}`,
    enforce: "pre",
    resolveId(source) {
      const moduleId = source.replace(/[?#].*$/u, "");
      if (moduleId === "effect" || moduleId.startsWith("effect/")) {
        throw new Error(
          `${surface} cannot import ${source}. Move shared values to an Effect-free module.`,
        );
      }
    },
  };
}

// The PostHog project a release build reports to, compiled into main.
// Empty values name none; see src/telemetry/reportingConfig.ts.
export function reportingBuild(env: NodeJS.ProcessEnv = process.env) {
  return {
    posthogKey: env.DOHC_POSTHOG_KEY?.trim() ?? "",
    posthogHost: env.DOHC_POSTHOG_HOST?.trim() ?? "",
    dist: env.DOHC_DESKTOP_DIST?.trim() ?? "",
  };
}

export default defineConfig(({ mode }) => {
  // Minify production builds only. electron-vite also builds main and
  // preload during dev, and minifying those mangles dev stack traces.
  const minify = mode === "production" ? ("esbuild" as const) : false;
  // A production build that sends error reports writes source maps beside its
  // files with no link to them, so the reports can be read against them.
  // scripts/upload-desktop-source-maps.mjs uploads them by the same key, and
  // electron-builder.yml leaves them out of the installer. Without a key
  // nothing reads them, and writing them slows the build.
  const sourcemap =
    mode === "production" && reportingBuild().posthogKey ? ("hidden" as const) : false;
  const targets: UserConfig = {
    main: {
      define: { __DOHC_REPORTING__: JSON.stringify(reportingBuild()) },
      plugins: [
        externalizeDepsPlugin({
          exclude: mainBundledRuntimeDeps,
        }),
      ],
      build: {
        target: electronMainTarget,
        minify,
        sourcemap,
        outDir: "dist/main",
        lib: {
          entry: mainBuildEntries,
        },
      },
    },
    preload: {
      plugins: [
        effectFree("preload"),
        // Only preload.ts imports schemas. Keep it self-contained so the
        // plugin sees every use. Schema initializers must be side-effect
        // free because an unread schema may never be built.
        mode === "production" && lazySchemas(),
        externalizeDepsPlugin({
          exclude: preloadBundledRuntimeDeps,
        }),
      ],
      build: {
        target: electronMainTarget,
        minify,
        sourcemap,
        outDir: "dist/preload",
        // Sandboxed preloads must be CommonJS, one file each: the browser view's imports only electron.
        lib: {
          entry: {
            preload: "src/preload.ts",
            "browser-view-preload": "src/window/browserViewPreload.ts",
          },
          formats: ["cjs"],
        },
      },
    },
    renderer: {
      root: "src/renderer",
      plugins: [
        effectFree("renderer"),
        react(),
        tailwindcss(),
        excalidrawFonts(),
        documentAssets(),
        { name: "offline-office-editors", buildStart: () => buildOfficeAssets() },
        singleReact(),
      ],
      resolve: { alias: rendererAlias },
      build: {
        target: electronRendererTarget,
        minify,
        sourcemap,
        outDir: "dist/renderer",
      },
    },
  };
  // scripts/build-desktop.mjs names the targets when it builds the renderer beside the others.
  const bundles = process.env.DOHC_DESKTOP_BUNDLES?.split(",");
  for (const name of ["main", "preload", "renderer"] as const)
    if (bundles && !bundles.includes(name)) delete targets[name];
  return targets;
});
