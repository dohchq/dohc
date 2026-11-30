import { resolve } from "node:path";
import { build, type Plugin, type Rolldown } from "vite";

const PREFIX = "virtual:demo-app/";

/**
 * Bundles each demo app (`src/demo-apps/<root>/main.tsx`) into one script and
 * one stylesheet, as dohc compiles an app before it frames it. The page
 * imports `virtual:demo-app/<root>` for `{ script, style }`.
 */
export function demoAppsPlugin(siteRoot: string, repoRoot: string): Plugin {
  return {
    name: "dohc-demo-apps",
    resolveId(id) {
      return id.startsWith(PREFIX) ? `\0${id}` : null;
    },
    async load(id) {
      if (!id.startsWith(`\0${PREFIX}`)) return null;
      const root = id.slice(PREFIX.length + 1);
      if (!/^[a-z0-9-]+$/.test(root)) this.error(`No demo app is named ${root}.`);
      const result = await build({
        configFile: false,
        // The app ships React's production build, even from the dev server.
        mode: "production",
        oxc: { jsx: { runtime: "automatic", development: false } },
        logLevel: "warn",
        root: siteRoot,
        resolve: {
          alias: { "dohc/app": resolve(repoRoot, "packages/app-kit/src/app.tsx") },
          dedupe: ["react", "react-dom"],
        },
        define: { "process.env.NODE_ENV": JSON.stringify("production") },
        build: {
          write: false,
          minify: true,
          cssCodeSplit: false,
          lib: {
            entry: resolve(siteRoot, "src/demo-apps", root, "main.tsx"),
            formats: ["iife"],
            name: "dohcDemoApp",
            fileName: () => "app.js",
            cssFileName: "app",
          },
        },
      });
      let script = "";
      let style = "";
      for (const output of (Array.isArray(result)
        ? result
        : [result]) as Rolldown.RolldownOutput[]) {
        for (const file of output.output) {
          if (file.type === "chunk") {
            script += file.code;
            for (const module of file.moduleIds)
              if (!module.startsWith("\0")) this.addWatchFile(module);
          } else if (file.fileName.endsWith(".css")) style += String(file.source);
        }
      }
      return `export const script = ${JSON.stringify(script)};\nexport const style = ${JSON.stringify(style)};\n`;
    },
  };
}
