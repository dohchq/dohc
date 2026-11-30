/// <reference types="vitest/config" />
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import {
  buildSitemapXml,
  extractBuildPageAssets,
  GENERATED_PAGES,
  renderAllGeneratedPages,
  renderGeneratedPage,
} from "./pages.ts";
import { demoAppsPlugin } from "./demoAppsPlugin.ts";
import { prefersMarkdown } from "./src/worker.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const DEV_ASSETS = {
  headTags:
    '<link rel="stylesheet" href="/styles.css" />\n<script type="module" src="/src/analytics.ts"></script>',
};
const PAGE_BY_ROUTE = new Map(GENERATED_PAGES.map((page) => [page.route, page]));
const PAGE_BY_MD = new Map(GENERATED_PAGES.map((page) => [`/${page.markdownPath}`, page]));

// The demo renders the desktop's styles inside a shadow root, where `:root`
// matches nothing. Its tokens also apply to the shadow host.
const shadowHostTokens = {
  postcssPlugin: "shadow-host-tokens",
  Rule(rule: { selector: string }) {
    if (rule.selector === ":root") rule.selector = ":root, :host";
  },
};

function dohcPagesPlugin(): Plugin {
  return {
    name: "dohc-site-pages",
    enforce: "post",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? "/").split(/[?#]/)[0]!;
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
    generateBundle(_options, bundle) {
      const privacy = bundle["privacy.html"];
      const notFound = bundle["404.html"];
      if (
        !privacy ||
        privacy.type !== "asset" ||
        typeof privacy.source !== "string" ||
        !notFound ||
        notFound.type !== "asset" ||
        typeof notFound.source !== "string"
      ) {
        throw new Error("Expected privacy.html and 404.html assets in Vite bundle.");
      }
      const assets = extractBuildPageAssets(privacy.source, notFound.source);
      for (const page of renderAllGeneratedPages(REPO_ROOT, assets)) {
        this.emitFile({ type: "asset", fileName: page.def.outputPath, source: page.html });
        this.emitFile({ type: "asset", fileName: page.def.markdownPath, source: page.markdown });
      }
      this.emitFile({ type: "asset", fileName: "sitemap.xml", source: buildSitemapXml() });
    },
  };
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    dohcPagesPlugin(),
    demoAppsPlugin(import.meta.dirname, REPO_ROOT),
  ],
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
