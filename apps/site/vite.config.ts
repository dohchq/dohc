import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { defineConfig, type Plugin, type Rolldown } from "vite";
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
import { kits, liveHtml, stillHtml } from "./kits.ts";
import { home } from "./src/canvas/content.ts";
import { catalogue } from "./src/canvas/stand.ts";
import { shortlistHtml } from "./src/shortlist.ts";
import { prefersMarkdown } from "./src/worker.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const DEV_ASSETS = {
  headTags:
    '<link rel="stylesheet" href="/styles.css" /><link rel="stylesheet" href="/guides.css" />\n<script type="module" src="/src/navigation.ts"></script><script type="module" src="/src/analytics.ts"></script>',
  canvasTags: '<link rel="stylesheet" href="/canvas.css" />',
};
const PAGE_BY_ROUTE = new Map(GENERATED_PAGES.map((page) => [page.route, page]));
const PAGE_BY_MD = new Map(GENERATED_PAGES.map((page) => [`/${page.markdownPath}`, page]));

function exampleZip(folders: readonly string[]) {
  // Ship only the committed files, never local ones dropped into a folder. Git on
  // Windows would change their line endings, and apps check lists byte for byte.
  return execFileSync(
    "git",
    [
      "-c",
      "core.autocrlf=false",
      "archive",
      "--format=zip",
      "HEAD:examples",
      "LICENSE",
      ...folders,
    ],
    { cwd: REPO_ROOT },
  );
}

// The home page's canvas is in the HTML, so it paints before any script loads.
function renderHomeCanvas(html: string): string {
  return html
    .replace("<!-- canvas-demo -->", () => liveHtml(home))
    .replace("<!-- shortlist-demo -->", shortlistHtml)
    .replace("<!-- catalogue-demo -->", () => catalogue(home.lists))
    .replace(/<!-- still-([\w-]+) -->/g, (_, slug) =>
      stillHtml(kits.find((kit) => kit.slug === slug)!),
    );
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
      return renderHomeCanvas(html)
        .replace("<!-- site-header -->", siteHeader())
        .replace("<!-- site-footer -->", siteFooter);
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? "/").split(/[?#]/)[0]!;
        const folders = exampleArchives.get(pathname);
        if (folders) {
          res.setHeader("content-type", "application/zip");
          res.end(exampleZip(folders));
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
    generateBundle(_options, bundle) {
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

      const takeStyles = (name: string) => {
        const asset = Object.values(bundle).find(
          (each) => each.type === "asset" && each.names.includes(name),
        );
        if (asset?.type !== "asset" || typeof asset.source !== "string")
          throw new Error(`Missing ${name} in site build`);
        delete bundle[asset.fileName];
        return `<style>${escapeStyleContent(asset.source)}</style>`;
      };
      const preload = (source: string) => {
        const chunk = Object.values(bundle).find(
          (each) => each.type === "chunk" && each.moduleIds.some((id) => id.endsWith(source)),
        );
        if (!chunk) throw new Error(`Missing ${source} in site build`);
        return `<link rel="modulepreload" href="/${chunk.fileName}">`;
      };
      // Keep the guide styles off the home page, and the canvas styles off
      // guides without a canvas.
      const guideTags = takeStyles("guides.css");
      const canvasTags = takeStyles("canvas.css");

      // Inline the small site stylesheet into every HTML entry so no page
      // waits on a render-blocking CSS round-trip.
      const inlinedAssets = new Set<string>();
      for (const htmlAsset of [index, privacy, notFound]) {
        htmlAsset.source = inlineSiteStylesheet(htmlAsset.source as string, bundle, inlinedAssets);
      }
      for (const assetPath of inlinedAssets) {
        delete bundle[assetPath];
      }

      const { headTags } = extractBuildPageAssets(
        privacy.source as string,
        notFound.source as string,
      );
      // Fetch the controls alongside navigation, only on pages that use them.
      const pages = renderAllGeneratedPages(REPO_ROOT, {
        headTags: `${preload("/src/guides.ts")}\n${headTags}${guideTags}`,
        canvasTags,
        canvasScript: preload("/src/canvas/canvas.ts"),
      });
      for (const [path, folders] of exampleArchives) {
        this.emitFile({ type: "asset", fileName: path.slice(1), source: exampleZip(folders) });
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
  plugins: [dohcPagesPlugin()],
  // The sandbox worker loads its engine as a separate module.
  worker: { format: "es" },
  build: {
    rolldownOptions: {
      input: ["index.html", "privacy.html", "404.html", "guides.css", "canvas.css"],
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
});
