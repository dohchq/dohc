import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { escapeHtml } from "@dohc/workspace-core/html";
import { Marked, type Tokens } from "marked";

export const SITE_ORIGIN = "https://dohc.computer";
const GITHUB_REPO = "https://github.com/dohchq/dohc";
const OG_IMAGE_URL = `${SITE_ORIGIN}/og-image.png`;
const OG_IMAGE_ALT =
  "dohc. Build and share small apps with your agents. Open source, early alpha. Beside the words, a 3D model of an inline-six engine.";
const BRAND_MARK =
  '<svg class="mark" viewBox="0 0 96 104" aria-hidden="true"><path d="M48 10c14 0 25 9 25 23 0 5-2 9-4 13 10 5 17 15 17 27 0 16-12 27-29 27-12 0-22-5-31-12L12 78C8 68 7 56 10 44 15 23 29 10 48 10Z" fill="none" stroke="currentColor" stroke-width="8" stroke-linejoin="round"/><circle cx="38" cy="58" r="9" fill="currentColor"/></svg>';
const GITHUB_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>';
const DOCS_HUB_LEAD =
  "dohc is a free, open-source, local-first desktop app and runtime for small personal apps built with your own coding agents. Open an ordinary folder on disk to keep plain Markdown pages, Excalidraw sketches, structured Collections, chat, History, and sandboxed web apps together, then share what you choose over a self-hosted Docker server or invite-only alpha dohc Drive.\n\n";

export type PageSection = "docs" | "examples";

export interface GeneratedPageDef {
  route: string;
  outputPath: string;
  markdownPath: string;
  sourcePath: string;
  section: PageSection;
  title: string;
  description: string;
  navLabel: string;
  leadMarkdown?: string;
  extraSourcePath?: string;
}

export interface PageAssets {
  headTags: string;
}

export interface RenderedPage {
  def: GeneratedPageDef;
  html: string;
  markdown: string;
  headingIds: Set<string>;
  internalLinks: Array<{ href: string; route: string; fragment: string | null }>;
  missingRepoTargets: string[];
}

type PageSpec = [
  route: string,
  sourcePath: string,
  section: PageSection,
  navLabel: string,
  title: string,
  description: string,
  extra?: Pick<GeneratedPageDef, "leadMarkdown" | "extraSourcePath">,
];

const PAGE_SPECS: readonly PageSpec[] = [
  [
    "/docs",
    "docs/README.md",
    "docs",
    "Overview",
    "Documentation | dohc",
    "User guides, self-hosting procedures, app runtime references, and agent MCP documentation for dohc.",
    { leadMarkdown: DOCS_HUB_LEAD, extraSourcePath: "apps/site/content/docs-fit.md" },
  ],
  [
    "/docs/build-with-agents",
    "docs/how-to/build-with-agents.md",
    "docs",
    "Build with agents",
    "Build with agents | dohc docs",
    "Connect Claude Code, Codex, OpenCode, or OpenClaw to a local dohc workspace over MCP or the CLI.",
  ],
  [
    "/docs/app-backend",
    "docs/how-to/app-backend.md",
    "docs",
    "Apps and Collections",
    "Build an app connected to a Collection | dohc docs",
    "Create transactional SQLite Collections, custom QuickJS operations, connected forms, migrations, and shared workspace apps.",
  ],
  [
    "/docs/self-host",
    "docs/how-to/self-host.md",
    "docs",
    "Self-host server",
    "Set up a dohc server | dohc docs",
    "Self-host dohc sync, sharing, automations, website forms, and app publishing with Docker Compose over public HTTPS or Tailscale.",
  ],
  [
    "/docs/self-host-recovery",
    "docs/how-to/self-host-recovery.md",
    "docs",
    "Backup and recovery",
    "Back up and recover a self-hosted server | dohc docs",
    "Take encrypted relay snapshots, verify continuity records, salvage files, and move a self-hosted dohc server to a new host.",
  ],
  [
    "/docs/app-kit",
    "docs/reference/app-kit.md",
    "docs",
    "Built-in app kit",
    "Built-in app kit | dohc docs",
    "Pinned React 19, UI controls, SVG charts, money and CSV helpers, typed dataset hooks, and owner-approved external requests.",
  ],
  [
    "/docs/desktop-capabilities",
    "docs/reference/desktop-capabilities.md",
    "docs",
    "Desktop capabilities",
    "Desktop capabilities and requirements | dohc docs",
    "Platform requirements, supported architectures, app compiler bounds, and sync service limits for dohc.",
  ],
  [
    "/docs/workspace-file-versions",
    "docs/reference/workspace-file-versions.md",
    "docs",
    "Workspace file versions",
    "Workspace file versions | dohc docs",
    "Version 1 rules for app.publish.json, collection.yaml, dohc.json, .dohc/files.toml, and settings files.",
  ],
  [
    "/docs/usage-and-error-reports",
    "docs/reference/usage-and-error-reports.md",
    "docs",
    "Usage and error reports",
    "Usage and error reports | dohc docs",
    "What optional desktop usage and error reports contain, where they go, and how to turn them off.",
  ],
  [
    "/docs/cli-mcp-sdk",
    "docs/reference/cli-mcp-sdk.md",
    "docs",
    "CLI and MCP reference",
    "CLI, MCP, and app channel reference | dohc docs",
    "Complete reference for every desktop MCP tool, dohc CLI command, and app channel operation.",
  ],
  [
    "/docs/skill",
    "skills/dohc/SKILL.md",
    "docs",
    "Agent Skill",
    "Public dohc Agent Skill | dohc docs",
    "Task-oriented instructions for AI coding agents working inside a local-first dohc workspace.",
  ],
  [
    "/docs/skill/collections",
    "skills/dohc/references/collections-and-datasets.md",
    "docs",
    "Skill: Collections",
    "Collections and datasets skill reference | dohc docs",
    "Agent reference for collection.yaml, dataset.json format versions, custom QuickJS operations, and safe migrations.",
  ],
  [
    "/docs/skill/apps",
    "skills/dohc/references/apps-and-publishing.md",
    "docs",
    "Skill: Apps",
    "Apps and publishing skill reference | dohc docs",
    "Agent reference for app.publish.json, the app channel broker, staging, local approval, and share-link publishing.",
  ],
  [
    "/docs/skill/automations",
    "skills/dohc/references/automations.md",
    "docs",
    "Skill: Automations",
    "Automations skill reference | dohc docs",
    "Agent reference for automations.yaml triggers, conditions, formulas, actions, and incoming webhooks.",
  ],
  [
    "/engineering/sandboxed-personal-apps",
    "apps/site/content/engineering/sandboxed-personal-apps.md",
    "docs",
    "App isolation",
    "How dohc isolates workspace apps and bounds their data access | dohc",
    "Closed esbuild compilation with Seatbelt, Landlock, and Job Objects, sandboxed srcdoc iframes, QuickJS Wasm SQLite operations, and write-only host-pinned secrets.",
  ],
  [
    "/examples",
    "apps/site/content/examples.md",
    "examples",
    "All examples",
    "Runnable workspace examples | dohc",
    "Working local-first workspace apps in the dohc repository: double-entry accounting, event registration, team roadmap, photo proofing, and time-series analysis.",
  ],
  [
    "/examples/accounting",
    "examples/accounting/README.md",
    "examples",
    "Accounting",
    "Accounting example | dohc",
    "Double-entry books in a local-first dohc workspace with CSV bank reconciliation, receipts, invoices, and a read-only accountant share link.",
  ],
  [
    "/examples/fundraiser",
    "examples/fundraiser/README.md",
    "examples",
    "Fundraiser",
    "Fundraiser example | dohc",
    "Event registration app with atomic session capacity, receipt uploads, crash-safe retry tokens, and separate organizer controls.",
  ],
  [
    "/examples/team-roadmap",
    "examples/team-roadmap/README.md",
    "examples",
    "Team roadmap",
    "Team roadmap example | dohc",
    "One transactional roadmap Collection powering three role-scoped workspace apps for product, engineering, and leadership.",
  ],
  [
    "/examples/lightbox",
    "examples/lightbox/README.md",
    "examples",
    "Lightbox",
    "Lightbox photo proofing example | dohc",
    "Photo proofing studio and client gallery with EXIF parsing, concurrent pick limits, and pinned photo annotations.",
  ],
  [
    "/examples/quant-workbench",
    "examples/quant-workbench/README.md",
    "examples",
    "SignalBook",
    "SignalBook time-series workbench example | dohc",
    "Personal time-series workbench in SQLite with CSV import, lagged Pearson correlation, outlier scoring, and frozen snapshot share links.",
  ],
];

export const GENERATED_PAGES: readonly GeneratedPageDef[] = PAGE_SPECS.map(
  ([route, sourcePath, section, navLabel, title, description, extra]) => ({
    route,
    outputPath: `${route.slice(1)}.html`,
    markdownPath: `${route.slice(1)}.md`,
    sourcePath,
    section,
    title,
    description,
    navLabel,
    ...extra,
  }),
);

const SOURCE_TO_ROUTE = new Map(GENERATED_PAGES.map((page) => [page.sourcePath, page.route]));

export function stripLeadingFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n)*/, "");
}

function stripHtmlCommentsOutsideFences(markdown: string): string {
  return markdown
    .split(/(^```[\s\S]*?^```|^~~~[\s\S]*?^~~~)/gm)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/<!--[\s\S]*?-->\r?\n?/g, "")))
    .join("");
}

export function githubHeadingSlug(text: string): string {
  return (
    text
      .normalize("NFC")
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, "")
      .trim()
      .replace(/\s+/gu, "-") || "section"
  );
}

function stripTagsAndDecode(html: string): string {
  return html
    .replace(/<[^>]*>/gu, "")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'");
}

function resolveHref(
  rawHref: string,
  page: GeneratedPageDef,
  repoRoot: string,
  absolute: boolean,
  internalLinks: RenderedPage["internalLinks"],
  missingRepoTargets: string[],
): string | null {
  const href = rawHref.trim();
  if (!href) return null;
  if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) return href;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return null;

  const hashIndex = href.indexOf("#");
  const pathPart = hashIndex >= 0 ? href.slice(0, hashIndex) : href;
  const fragment = hashIndex >= 0 ? href.slice(hashIndex + 1) : null;
  const hashSuffix = fragment ? `#${fragment}` : "";

  if (!pathPart) {
    if (!absolute) internalLinks.push({ href, route: page.route, fragment });
    return `#${fragment ?? ""}`;
  }
  if (pathPart.startsWith("/")) {
    if (pathPart.startsWith("//")) return null;
    const cleanRoute = pathPart.length > 1 ? pathPart.replace(/\/+$/, "") : "/";
    if (!absolute) {
      internalLinks.push({ href, route: cleanRoute, fragment });
    }
    return `${absolute ? SITE_ORIGIN : ""}${cleanRoute}${hashSuffix}`;
  }

  const resolved = posix.normalize(posix.join(posix.dirname(page.sourcePath), pathPart));
  if (resolved.startsWith("..")) {
    missingRepoTargets.push(href);
    return null;
  }
  const hostedRoute = SOURCE_TO_ROUTE.get(resolved);
  if (hostedRoute) {
    if (!absolute) internalLinks.push({ href, route: hostedRoute, fragment });
    return `${absolute ? SITE_ORIGIN : ""}${hostedRoute}${hashSuffix}`;
  }
  const diskPath = join(repoRoot, resolved);
  if (!existsSync(diskPath)) {
    missingRepoTargets.push(`${page.sourcePath} -> ${resolved}`);
    return `${GITHUB_REPO}/blob/main/${resolved}${hashSuffix}`;
  }
  return `${GITHUB_REPO}/${statSync(diskPath).isDirectory() ? "tree" : "blob"}/main/${resolved}${hashSuffix}`;
}

function rewriteMarkdownLinks(markdown: string, page: GeneratedPageDef, repoRoot: string): string {
  let fenceChar = "";
  const rewritten = markdown.split(/\r?\n/).map((line) => {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      fenceChar = !fenceChar ? fence[1]![0]! : fence[1]![0] === fenceChar ? "" : fenceChar;
      return line;
    }
    if (fenceChar) return line;
    return line.replace(
      /(!?\[[^\]]*\])\(([^)\s]+)([^)]*)\)/g,
      (full, label: string, url: string, tail: string) => {
        if (label.startsWith("!")) return label.slice(2, -1);
        const next = resolveHref(url, page, repoRoot, true, [], []);
        return next ? `${label}(${next}${tail})` : full;
      },
    );
  });
  return `${rewritten.join("\n").trimEnd()}\n`;
}

function sectionMeta(section: PageSection): { label: string; hubRoute: string } {
  return section === "examples"
    ? { label: "Examples", hubRoute: "/examples" }
    : { label: "Docs", hubRoute: "/docs" };
}

function buildJsonLd(page: GeneratedPageDef): string {
  const canonicalUrl = `${SITE_ORIGIN}${page.route}`;
  const { label: sectionLabel, hubRoute } = sectionMeta(page.section);
  const crumbs = [
    { "@type": "ListItem", position: 1, name: "Home", item: `${SITE_ORIGIN}/` },
    { "@type": "ListItem", position: 2, name: sectionLabel, item: `${SITE_ORIGIN}${hubRoute}` },
    ...(page.route !== hubRoute
      ? [{ "@type": "ListItem", position: 3, name: page.navLabel, item: canonicalUrl }]
      : []),
  ];
  return JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "TechArticle",
        headline: page.title.replace(/ \| dohc(?: docs)?$/, ""),
        description: page.description,
        url: canonicalUrl,
        mainEntityOfPage: canonicalUrl,
        publisher: {
          "@type": "Organization",
          "@id": `${SITE_ORIGIN}/#organization`,
          name: "dohc",
          url: `${SITE_ORIGIN}/`,
        },
      },
      { "@type": "BreadcrumbList", itemListElement: crumbs },
    ],
  }).replaceAll("<", "\\u003c");
}

function renderPageHtml(page: GeneratedPageDef, bodyHtml: string, assets: PageAssets): string {
  const canonicalUrl = `${SITE_ORIGIN}${page.route}`;
  const markdownUrl = `${SITE_ORIGIN}/${page.markdownPath}`;
  const { label: sectionLabel, hubRoute } = sectionMeta(page.section);
  const siblings = GENERATED_PAGES.filter((candidate) => candidate.section === page.section)
    .map(
      (candidate) =>
        `<li><a href="${candidate.route}"${candidate.route === page.route ? ' aria-current="page"' : ""}>${escapeHtml(candidate.navLabel)}</a></li>`,
    )
    .join("");
  const crumbs = [
    `<a href="/">Home</a>`,
    page.route === hubRoute
      ? `<span aria-current="page">${escapeHtml(sectionLabel)}</span>`
      : `<a href="${hubRoute}">${escapeHtml(sectionLabel)}</a>`,
    ...(page.route !== hubRoute
      ? [`<span aria-current="page">${escapeHtml(page.navLabel)}</span>`]
      : []),
  ].join('<span aria-hidden="true">/</span>');
  const docsCurrent = page.section === "docs" ? ' aria-current="page"' : "";
  const examplesCurrent = page.section === "examples" ? ' aria-current="page"' : "";
  const sourceLink =
    page.route === "/examples"
      ? `<a href="${GITHUB_REPO}/tree/main/examples">Browse examples on GitHub</a>`
      : `<a href="${GITHUB_REPO}/blob/main/${page.sourcePath}">View source on GitHub</a>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(page.title)}</title>
<meta name="description" content="${escapeHtml(page.description)}" />
<link rel="canonical" href="${canonicalUrl}" />
<link rel="alternate" type="text/markdown" href="${markdownUrl}" />
<meta property="og:title" content="${escapeHtml(page.title)}" />
<meta property="og:description" content="${escapeHtml(page.description)}" />
<meta property="og:type" content="article" />
<meta property="og:url" content="${canonicalUrl}" />
<meta property="og:site_name" content="dohc" />
<meta property="og:image" content="${OG_IMAGE_URL}" />
<meta property="og:image:width" content="2400" />
<meta property="og:image:height" content="1260" />
<meta property="og:image:alt" content="${escapeHtml(OG_IMAGE_ALT)}" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${escapeHtml(page.title)}" />
<meta name="twitter:description" content="${escapeHtml(page.description)}" />
<meta name="twitter:image" content="${OG_IMAGE_URL}" />
<script type="application/ld+json">${buildJsonLd(page)}</script>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
${assets.headTags}
<script>(function(){var s=null;try{s=localStorage.getItem('dohc-theme');}catch(_){}document.documentElement.dataset.theme=(s?s==='dark':matchMedia('(prefers-color-scheme: dark)').matches)?'dark':'light';})();</script>
</head>
<body>
<header class="nav">
  <div class="nav-start">
    <a class="nav-brand" href="/" aria-label="dohc home">${BRAND_MARK}<span class="wordmark">dohc</span></a>
    <span class="alpha-tag">Alpha</span>
  </div>
  <nav class="nav-links" aria-label="Site">
    <a href="/#demo">demo</a><a href="/docs"${docsCurrent}>docs</a><a href="/examples"${examplesCurrent}>examples</a><a href="/#drive">drive</a><a href="/#downloads">downloads</a>
  </nav>
  <div class="nav-end">
    <button class="theme-toggle" type="button" aria-label="Toggle color theme" aria-pressed="false"><span class="theme-track" aria-hidden="true"><span class="theme-dial"><svg class="theme-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.5"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg><svg class="theme-moon" viewBox="0 0 24 24"><path d="M20.2 14.2A8.5 8.5 0 0 1 9.8 3.8a8.5 8.5 0 1 0 10.4 10.4Z"/></svg></span></span></button>
    <a class="nav-github" href="${GITHUB_REPO}" aria-label="Star on GitHub">${GITHUB_ICON}<span class="nav-github-label">Star on GitHub</span></a>
    <a class="btn btn-primary btn-small nav-download" href="/#downloads">Download</a>
  </div>
</header>
<main class="doc-shell">
  <aside class="doc-sidebar" aria-label="${escapeHtml(sectionLabel)} navigation"><p class="doc-sidebar-label">${escapeHtml(sectionLabel)}</p><ul>${siblings}</ul></aside>
  <article class="doc-prose">
    <nav class="doc-breadcrumbs" aria-label="Breadcrumb">${crumbs}</nav>
    ${bodyHtml}
    <div class="doc-meta-links"><a href="/${page.markdownPath}">View as Markdown</a><span aria-hidden="true">·</span>${sourceLink}<span aria-hidden="true">·</span><a href="/#downloads">Download dohc</a></div>
  </article>
</main>
<footer class="footer">
  <div class="footer-brand">${BRAND_MARK}<span class="wordmark">dohc</span></div>
  <p class="footer-tagline">Build and share small apps with your agents.</p>
  <nav class="footer-links" aria-label="Footer">
    <a href="/#demo">Demo</a><a href="/docs"${docsCurrent}>Docs</a><a href="/examples"${examplesCurrent}>Examples</a><a href="/#drive">Drive</a><a href="/#downloads">Downloads</a><a href="${GITHUB_REPO}">GitHub</a><a href="/discord">Discord</a><a href="${GITHUB_REPO}/discussions">Discussions</a><a href="/privacy">Privacy</a>
  </nav>
  <p class="footer-line">© 2026</p>
</footer>
<script>(function(){var r=document.documentElement,b=document.querySelector('.theme-toggle');if(!b)return;function s(){var d=r.dataset.theme==='dark';b.setAttribute('aria-pressed',String(d));b.setAttribute('aria-label',d?'Switch to light theme':'Switch to dark theme');b.title=b.getAttribute('aria-label');}b.addEventListener('click',function(){var n=r.dataset.theme==='dark'?'light':'dark';r.dataset.theme=n;try{localStorage.setItem('dohc-theme',n);}catch(_){}s();});s();})();</script>
</body>
</html>
`;
}

export function renderGeneratedPage(
  page: GeneratedPageDef,
  repoRoot: string,
  assets: PageAssets,
): RenderedPage {
  const rawSource = readFileSync(join(repoRoot, page.sourcePath), "utf8");
  let assembled = stripHtmlCommentsOutsideFences(stripLeadingFrontmatter(rawSource));
  if (page.leadMarkdown)
    assembled = assembled.replace(/^(# [^\r\n]+\r?\n)/, `$1\n${page.leadMarkdown}`);
  if (page.extraSourcePath) {
    const extra = readFileSync(join(repoRoot, page.extraSourcePath), "utf8").trim();
    assembled = `${assembled.trimEnd()}\n\n${extra}\n`;
  }

  const headingIds = new Set<string>();
  const headingCounts = new Map<string, number>();
  const internalLinks: RenderedPage["internalLinks"] = [];
  const missingRepoTargets: string[] = [];

  const parser = new Marked({
    gfm: true,
    breaks: false,
    tokenizer: {
      html(source) {
        const match = this.rules.block.html.exec(source);
        if (!match) return false;
        const nl = source.indexOf("\n");
        const raw = nl < 0 ? source : source.slice(0, nl + 1);
        return {
          type: "html",
          raw,
          text: raw,
          block: true,
          pre: /^(?:pre|script|style)$/.test(match[1] ?? ""),
        };
      },
    },
    renderer: {
      html({ text }) {
        return escapeHtml(text);
      },
      heading({ tokens, depth }) {
        const inlineHtml = this.parser.parseInline(tokens);
        const base = githubHeadingSlug(stripTagsAndDecode(inlineHtml));
        let id = base;
        let suffix = headingCounts.get(base) ?? 0;
        while (headingIds.has(id)) {
          suffix += 1;
          id = `${base}-${suffix}`;
        }
        headingCounts.set(base, suffix);
        headingIds.add(id);
        return `<h${depth} id="${escapeHtml(id)}">${inlineHtml}</h${depth}>\n`;
      },
      image({ text }) {
        return escapeHtml(text);
      },
      table(token: Tokens.Table) {
        const head = token.header
          .map((c) => `<th>${this.parser.parseInline(c.tokens)}</th>`)
          .join("");
        const body = token.rows
          .map(
            (row) =>
              `<tr>${row.map((c) => `<td>${this.parser.parseInline(c.tokens)}</td>`).join("")}</tr>`,
          )
          .join("");
        return `<div class="prose-table"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>\n`;
      },
      link({ href, title, tokens }) {
        const text = this.parser.parseInline(tokens);
        const resolved = resolveHref(
          href,
          page,
          repoRoot,
          false,
          internalLinks,
          missingRepoTargets,
        );
        if (!resolved) return text;
        return `<a href="${escapeHtml(resolved)}"${title ? ` title="${escapeHtml(title)}"` : ""}>${text}</a>`;
      },
    },
  });

  const bodyHtml = parser.parse(assembled);
  if (typeof bodyHtml !== "string")
    throw new Error(`Expected sync Markdown render for ${page.route}.`);
  return {
    def: page,
    html: renderPageHtml(page, bodyHtml, assets),
    markdown: rewriteMarkdownLinks(assembled, page, repoRoot),
    headingIds,
    internalLinks,
    missingRepoTargets,
  };
}

export function renderAllGeneratedPages(repoRoot: string, assets: PageAssets): RenderedPage[] {
  return GENERATED_PAGES.map((page) => renderGeneratedPage(page, repoRoot, assets));
}

export function buildSitemapXml(): string {
  const entries = ["/", "/privacy", ...GENERATED_PAGES.map((page) => page.route)]
    .map((route) => `  <url>\n    <loc>${SITE_ORIGIN}${route}</loc>\n  </url>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;
}

export function extractBuildPageAssets(privacyHtml: string, notFoundHtml: string): PageAssets {
  const fontPreloads = [
    ...notFoundHtml.matchAll(/<link\b(?=[^>]*\brel="preload")(?=[^>]*\bas="font")[^>]*>/g),
  ].map((m) => m[0]!);
  const stylesheets = [
    ...privacyHtml.matchAll(/<link\b(?=[^>]*\brel="(?:stylesheet|modulepreload)")[^>]*>/g),
  ].map((m) => m[0]!);
  const moduleScripts = [
    ...privacyHtml.matchAll(/<script\b(?=[^>]*\btype="module")[^>]*><\/script>/g),
  ].map((m) => m[0]!);
  if (!stylesheets.some((tag) => /\brel="stylesheet"/.test(tag)) || moduleScripts.length === 0) {
    throw new Error("Expected stylesheet and module script tags in built privacy.html.");
  }
  return { headTags: [...fontPreloads, ...stylesheets, ...moduleScripts].join("\n") };
}
