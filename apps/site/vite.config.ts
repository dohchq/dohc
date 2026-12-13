/// <reference types="vitest/config" />
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { compileFunction } from "node:vm";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build, defineConfig, type Plugin, type Rolldown } from "vite";
import {
  buildSitemapXml,
  exampleArchives,
  extractBuildPageAssets,
  GENERATED_PAGES,
  renderAllGeneratedPages,
  renderGeneratedPage,
  siteHeader,
  siteFooter,
} from "./pages.ts";
import { demoAppsPlugin } from "./demoAppsPlugin.ts";
import type { DemoSsrPayload } from "./src/DemoSsr.tsx";
import { prefersMarkdown } from "./src/worker.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SITE_ROOT = import.meta.dirname;
const DEV_ASSETS = {
  headTags:
    '<link rel="stylesheet" href="/styles.css" />\n<script type="module" src="/src/navigation.ts"></script><script type="module" src="/src/analytics.ts"></script>',
};
const PAGE_BY_ROUTE = new Map(GENERATED_PAGES.map((page) => [page.route, page]));
const PAGE_BY_MD = new Map(GENERATED_PAGES.map((page) => [`/${page.markdownPath}`, page]));

function exampleZip(slug: string) {
  // Ship only the committed example, never local files dropped into its folder.
  return execFileSync(
    "git",
    ["archive", "--format=zip", "--add-file=LICENSE", "HEAD:examples", slug],
    {
      cwd: REPO_ROOT,
    },
  );
}

// The demo renders the desktop's styles inside a shadow root, where `:root`
// matches nothing. Its tokens also apply to the shadow host.
const shadowHostTokens = {
  postcssPlugin: "shadow-host-tokens",
  Rule(rule: { selector: string }) {
    if (rule.selector === ":root") rule.selector = ":root, :host";
  },
};

// Captures clicks on #demo-job and #trip-actions even while the HTML stream is
// still delivering the shadow DOM below #demo-job.
const DEMO_SSR_EARLY_DOC_SCRIPT =
  '<script>(function(){var q=window.__dohcDemoPre=[];function h(e){if(window.__dohcDemoEarly){document.removeEventListener("click",h);return;}var t=e.target&&e.target.closest&&e.target.closest("button[data-demo-job-target],button[data-demo-trip-path]");if(!t)return;var d=document.getElementById("demo");if(d)d.scrollIntoView();var j=t.dataset.demoJobTarget;if(j){q.push(j==="history"?{kind:"open-history",fromPage:true}:{kind:"open-tab",path:j,fromPage:true,showGuest:true});}else if(t.dataset.demoTripPath){q.push({kind:"open-tab",path:t.dataset.demoTripPath,fromPage:true});}}window.__dohcDemoPreStop=function(){document.removeEventListener("click",h);};document.addEventListener("click",h);})();</script>';

async function buildEarlyCaptureScript(): Promise<string> {
  const result = await build({
    configFile: false,
    mode: "production",
    logLevel: "warn",
    root: SITE_ROOT,
    build: {
      write: false,
      minify: true,
      lib: {
        entry: resolve(SITE_ROOT, "src/demoEarlyBootstrap.ts"),
        formats: ["iife"],
        name: "__dohcDemoEarlyInit",
      },
      rolldownOptions: {
        output: { codeSplitting: false },
      },
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]) as Rolldown.RolldownOutput[];
  const chunk = outputs[0]?.output.find((entry) => entry.type === "chunk");
  if (!chunk || chunk.type !== "chunk") {
    throw new Error("Expected early capture chunk while bundling demoEarlyBootstrap.ts.");
  }
  return chunk.code.trim().replace(/<\/script/gi, "<\\/script");
}

async function renderDemoSsrAtBuild(): Promise<DemoSsrPayload> {
  const result = await build({
    configFile: false,
    mode: "production",
    logLevel: "warn",
    root: SITE_ROOT,
    plugins: [react(), tailwindcss()],
    css: { postcss: { plugins: [shadowHostTokens] } },
    build: {
      write: false,
      ssr: resolve(SITE_ROOT, "src/DemoSsr.tsx"),
      rolldownOptions: {
        output: { format: "cjs", codeSplitting: false },
      },
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]) as Rolldown.RolldownOutput[];
  const chunk = outputs[0]?.output.find((entry) => entry.type === "chunk");
  if (!chunk || chunk.type !== "chunk") {
    throw new Error("Expected SSR chunk while rendering DemoSsr.tsx.");
  }
  const siteRequire = createRequire(resolve(SITE_ROOT, "package.json"));
  const mod = { exports: {} as { renderDemoSsr?: () => DemoSsrPayload } };
  const evaluate = compileFunction(chunk.code, ["require", "module", "exports"], {
    filename: resolve(SITE_ROOT, "src/DemoSsr.tsx"),
  });
  evaluate(siteRequire, mod, mod.exports);
  if (typeof mod.exports.renderDemoSsr !== "function") {
    throw new Error("Expected renderDemoSsr export from DemoSsr.tsx.");
  }
  return mod.exports.renderDemoSsr();
}

function escapeStyleContent(css: string): string {
  return css.replace(/<\/style/gi, "<\\/style");
}

function inlineSiteStylesheet(
  html: string,
  bundle: Record<string, Rolldown.OutputAsset | Rolldown.OutputChunk>,
  inlinedAssets: Set<string>,
): string {
  return html.replace(
    /<link\b(?=[^>]*\brel="stylesheet")[^>]*\bhref="\/(assets\/[^"]+\.css)"[^>]*>/g,
    (match, assetPath: string) => {
      const asset = bundle[assetPath];
      if (!asset || asset.type !== "asset") return match;
      inlinedAssets.add(assetPath);
      const css =
        typeof asset.source === "string"
          ? asset.source
          : Buffer.from(asset.source).toString("utf8");
      return `<style data-site-styles>${escapeStyleContent(css)}</style>`;
    },
  );
}

function dohcPagesPlugin(): Plugin {
  return {
    name: "dohc-site-pages",
    enforce: "post",
    transformIndexHtml(html) {
      return html
        .replace("<!-- site-header -->", siteHeader())
        .replace("<!-- site-footer -->", siteFooter);
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? "/").split(/[?#]/)[0]!;
        const slug = exampleArchives.get(pathname);
        if (slug) {
          res.setHeader("content-type", "application/zip");
          res.end(exampleZip(slug));
          return;
        }
        if (pathname === "/guide-index.json") {
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify(
              renderAllGeneratedPages(REPO_ROOT, DEV_ASSETS).flatMap((page) => page.search),
            ),
          );
          return;
        }
        if (pathname === "/sitemap.xml") {
          res.setHeader("content-type", "application/xml; charset=utf-8");
          res.end(buildSitemapXml());
          return;
        }
        const mdDef = PAGE_BY_MD.get(pathname);
        if (mdDef) {
          const rendered = renderGeneratedPage(mdDef, REPO_ROOT, DEV_ASSETS);
          res.setHeader("content-type", "text/markdown; charset=utf-8");
          res.setHeader("content-signal", "search=yes, ai-input=yes, ai-train=yes");
          res.end(rendered.markdown);
          return;
        }
        const cleanPath = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
        const pageDef = PAGE_BY_ROUTE.get(cleanPath);
        if (!pageDef) {
          next();
          return;
        }
        if (pathname !== cleanPath) {
          res.statusCode = 307;
          res.setHeader("location", cleanPath);
          res.end();
          return;
        }
        const rendered = renderGeneratedPage(pageDef, REPO_ROOT, DEV_ASSETS);
        if (prefersMarkdown(req.headers.accept ?? null)) {
          res.setHeader("content-type", "text/markdown; charset=utf-8");
          res.setHeader("vary", "Accept");
          res.setHeader("content-signal", "search=yes, ai-input=yes, ai-train=yes");
          res.end(rendered.markdown);
          return;
        }
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.setHeader("vary", "Accept");
        res.end(rendered.html);
      });
    },
    async generateBundle(_options, bundle) {
      const index = bundle["index.html"];
      const privacy = bundle["privacy.html"];
      const notFound = bundle["404.html"];
      if (
        !index ||
        index.type !== "asset" ||
        typeof index.source !== "string" ||
        !privacy ||
        privacy.type !== "asset" ||
        typeof privacy.source !== "string" ||
        !notFound ||
        notFound.type !== "asset" ||
        typeof notFound.source !== "string"
      ) {
        throw new Error("Expected index.html, privacy.html, and 404.html assets in Vite bundle.");
      }

      // Inline the small site stylesheet into every HTML entry so no page
      // waits on a render-blocking CSS round-trip.
      const inlinedAssets = new Set<string>();
      for (const htmlAsset of [index, privacy, notFound]) {
        htmlAsset.source = inlineSiteStylesheet(htmlAsset.source as string, bundle, inlinedAssets);
      }
      for (const assetPath of inlinedAssets) {
        delete bundle[assetPath];
      }

      // Prerender the interactive demo into Declarative Shadow DOM plus its
      // job ticket, trip shortcuts, and inline early-capture bootstrap so the
      // workspace paints and accepts clicks on frame 1 even before main.tsx downloads.
      const [demoSsr, earlyCaptureJs] = await Promise.all([
        renderDemoSsrAtBuild(),
        buildEarlyCaptureScript(),
      ]);
      const shadowMarkup = `<template shadowrootmode="open"><style data-demo-ssr-style>${escapeStyleContent(demoSsr.demoCss)}</style><div id="root" style="height:100%">${demoSsr.shadowHtml}</div></template>`;
      const propertiesMarkup = `<style data-demo-properties>${escapeStyleContent(demoSsr.demoPropertiesCss)}</style>`;
      const earlyScriptMarkup = `<script>${earlyCaptureJs}</script>`;
      index.source = (index.source as string)
        .replace("<!-- demo-ssr-properties -->", () => propertiesMarkup)
        .replace("<!-- demo-ssr-early-doc -->", () => DEMO_SSR_EARLY_DOC_SCRIPT)
        .replace("<!-- demo-ssr-job -->", () => demoSsr.jobHtml)
        .replace("<!-- demo-ssr-shadow -->", () => shadowMarkup)
        .replace("<!-- demo-ssr-sync -->", () => earlyScriptMarkup)
        .replace("<!-- demo-ssr-trip-actions -->", () => demoSsr.tripActionsHtml);

      const assets = extractBuildPageAssets(privacy.source as string, notFound.source as string);
      const pages = renderAllGeneratedPages(REPO_ROOT, assets);
      for (const [path, slug] of exampleArchives) {
        this.emitFile({ type: "asset", fileName: path.slice(1), source: exampleZip(slug) });
      }
      this.emitFile({
        type: "asset",
        fileName: "guide-index.json",
        source: JSON.stringify(pages.flatMap((page) => page.search)),
      });
      for (const page of pages) {
        this.emitFile({ type: "asset", fileName: page.def.outputPath, source: page.html });
        this.emitFile({ type: "asset", fileName: page.def.markdownPath, source: page.markdown });
      }
      this.emitFile({ type: "asset", fileName: "sitemap.xml", source: buildSitemapXml() });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), dohcPagesPlugin(), demoAppsPlugin(SITE_ROOT, REPO_ROOT)],
  css: { postcss: { plugins: [shadowHostTokens] } },
  build: {
    rolldownOptions: {
      input: ["index.html", "privacy.html", "404.html"],
    },
  },
  server: {
    host: "127.0.0.1",
    port: 4173,
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
  },
  // The demo loader test waits on a lazy import and a React render, which a
  // loaded gate host can hold for seconds. 30 s matches sync-relay.
  test: { testTimeout: 30_000 },
});
