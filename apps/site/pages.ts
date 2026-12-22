import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { escapeHtml } from "@dohc/workspace-core/html";
import { Marked, type Tokens } from "marked";

export const SITE_ORIGIN = "https://dohc.computer";
const GITHUB_REPO = "https://github.com/dohchq/dohc";
const OG_IMAGE_URL = `${SITE_ORIGIN}/og-image.png`;
const OG_IMAGE_ALT =
  "dohc. A canvas for your notes, lists and apps. A red coupe sits outside a mountain garage overlooking a valley at dusk.";
const BRAND_MARK =
  '<svg class="mark" viewBox="0 0 96 104" aria-hidden="true"><path d="M48 10C62.5 10 73 19.5 73 33C73 37.9 71.6 41.3 69.5 45Q68.8 46.3 70.1 47C80.1 52.3 86 61.6 86 73C86 88.6 74 99.5 57.5 99.5C46.4 99.5 37.7 95.6 26 87.4L16 80.4Q12.1 77.7 10.9 73.1C8 62.6 8.2 53.2 10.5 44C15.6 23.6 29.6 10 48 10Z" fill="none" stroke="currentColor" stroke-width="9" stroke-linejoin="round"/><circle cx="38" cy="57.5" r="10" fill="currentColor"/></svg>';
const GITHUB_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>';
const examples = [
  {
    slug: "wayfarer",
    name: "Wayfarer",
    art: "wayfarer",
    firstWidget: "Wayfarer",
    description:
      "Your train is an hour late. Find a way across Kyoto that still gets you to tea on time, then keep it or go back to the original plan.",
  },
  {
    slug: "shortlist",
    name: "Shortlist",
    art: "shortlist",
    firstWidget: "Shortlist",
    description:
      "Choose what to do together. Put a few options to a vote and find out which ones work for everyone.",
  },
  {
    slug: "my-corner",
    name: "My Corner",
    art: "my-corner",
    firstWidget: "Nightstand",
    description:
      "Pick up a book where you left off. Keep notes beside the shelf and change your bookmark from the shelf or the reading list.",
  },
  {
    slug: "little-shop",
    name: "Little Shop",
    art: "little-shop",
    firstWidget: "Print shelf",
    description:
      "Sell the last ferry print at a fair. Watch the stock change back at the shop and in a catalogue customers can browse.",
  },
  {
    slug: "family-supper",
    name: "Family Supper",
    art: "family-supper",
    firstWidget: "Seating plan",
    description:
      "Set a table for eight. Try the invitation beside your seating plan and keep the surprise between the hosts.",
  },
  {
    slug: "lightbox",
    name: "Lightbox",
    art: "coast",
    description:
      "Send clients a photo gallery. They can pick favorites and pin comments right on the photos.",
  },
  {
    slug: "fundraiser",
    name: "Fundraiser",
    art: "court",
    description:
      "Take signups for a pickleball fundraiser. Keep track of players, spectators, and receipts.",
  },
  {
    slug: "accounting",
    name: "Accounting",
    art: "books",
    description:
      "Match bank deposits to invoices and give your accountant a read-only view of your reports.",
  },
  {
    slug: "team-roadmap",
    name: "Team roadmap",
    art: "trail",
    description: "Plan work, estimate tasks, and check progress in three apps that share one list.",
  },
  {
    slug: "quant-workbench",
    name: "SignalBook",
    art: "observatory",
    description:
      "Compare two sets of readings over time. Start with sample sleep and heart rate data or import a CSV.",
  },
];

function artSize(item: (typeof examples)[number]) {
  return item.firstWidget
    ? 'width="1925" height="1206" data-canvas-shot'
    : 'width="544" height="344"';
}

export const exampleArchives = new Map(
  examples.map(({ slug }) => [`/downloads/${slug}.zip`, slug]),
);

const groups = [
  [
    "Get started",
    "/docs",
    "/docs/canvas",
    "/docs/build-with-agents",
    "/docs/app-backend",
    "/docs/share-an-app",
  ],
  ["Run a server", "/docs/self-host", "/docs/self-host-recovery"],
  [
    "Reference",
    "/docs/desktop-capabilities",
    "/docs/app-kit",
    "/docs/cli-mcp-sdk",
    "/docs/workspace-file-versions",
    "/docs/usage-and-error-reports",
    "/engineering/sandboxed-personal-apps",
  ],
  [
    "For agents",
    "/docs/skill",
    "/docs/skill/apps",
    "/docs/skill/collections",
    "/docs/skill/automations",
  ],
] as const;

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
}

export interface PageAssets {
  headTags: string;
}

export interface RenderedPage {
  def: GeneratedPageDef;
  html: string;
  markdown: string;
  headingIds: Set<string>;
  search: Array<{ url: string; page: string; title: string; text: string }>;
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
];

const PAGE_SPECS: readonly PageSpec[] = [
  [
    "/docs",
    "apps/site/content/docs.md",
    "docs",
    "Overview",
    "Get started | dohc docs",
    "Create a folder and a canvas, write your first note, and try the Lisbon trip demo.",
  ],
  [
    "/docs/canvas",
    "apps/site/content/canvas.md",
    "docs",
    "Your first canvas",
    "Set up your first canvas | dohc docs",
    "Add widgets, reuse a list on two canvases, draw, chat in the Room, and restore earlier work.",
  ],
  [
    "/docs/share-an-app",
    "apps/site/content/share-an-app.md",
    "docs",
    "Share an app",
    "Share an app | dohc docs",
    "Publish an app to a link, check what other people can see, and update it.",
  ],
  [
    "/docs/build-with-agents",
    "docs/how-to/build-with-agents.md",
    "docs",
    "Build with an agent",
    "Build an app with an agent | dohc docs",
    "Connect your agent, build a trip planner, and check that it updates the guest list on your canvas.",
  ],
  [
    "/docs/app-backend",
    "docs/how-to/app-backend.md",
    "docs",
    "Connect an app to a list",
    "Build an app connected to a Collection | dohc docs",
    "Make a signup form, connect an app to the same records, and manage Collection rules and access.",
  ],
  [
    "/docs/self-host",
    "docs/how-to/self-host.md",
    "docs",
    "Set up a server",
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
    "System requirements",
    "Desktop capabilities and requirements | dohc docs",
    "Platform requirements, supported architectures, app compiler bounds, and sync service limits for dohc.",
  ],
  [
    "/docs/workspace-file-versions",
    "docs/reference/workspace-file-versions.md",
    "docs",
    "File formats",
    "Workspace file versions | dohc docs",
    "Version numbers for canvas layouts, apps, Collections, file tracking rules, and settings.",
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
    "Workspace guide",
    "Public dohc Agent Skill | dohc docs",
    "Task-oriented instructions for AI coding agents working inside a local-first dohc workspace.",
  ],
  [
    "/docs/skill/collections",
    "skills/dohc/references/collections-and-datasets.md",
    "docs",
    "Collections",
    "Collections and datasets skill reference | dohc docs",
    "Agent reference for collection.yaml, dataset.json format versions, custom QuickJS operations, and safe migrations.",
  ],
  [
    "/docs/skill/apps",
    "skills/dohc/references/apps-and-publishing.md",
    "docs",
    "Apps and publishing",
    "Apps and publishing skill reference | dohc docs",
    "Agent reference for app.publish.json, the app channel broker, staging, local approval, and share-link publishing.",
  ],
  [
    "/docs/skill/automations",
    "skills/dohc/references/automations.md",
    "docs",
    "Automations",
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
    "Canvas examples | dohc",
    "Try a reading shelf, a print shop or a dinner invitation with editable notes, lists and apps in dohc.",
  ],
  ...examples.map(({ slug, name, description }): PageSpec => [
    `/examples/${slug}`,
    `apps/site/content/examples/${slug}.md`,
    "examples",
    name,
    `${name} | dohc examples`,
    description,
  ]),
];

export const GENERATED_PAGES: readonly GeneratedPageDef[] = PAGE_SPECS.map(
  ([route, sourcePath, section, navLabel, title, description]) => ({
    route,
    outputPath: `${route.slice(1)}.html`,
    markdownPath: `${route.slice(1)}.md`,
    sourcePath,
    section,
    title,
    description,
    navLabel,
  }),
);

const SOURCE_TO_ROUTE = new Map(GENERATED_PAGES.map((page) => [page.sourcePath, page.route]));

for (const { slug } of examples)
  SOURCE_TO_ROUTE.set(`examples/${slug}/README.md`, `/examples/${slug}`);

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

export function siteHeader(section?: PageSection) {
  const current = (name: PageSection) => (section === name ? ' aria-current="page"' : "");
  return `<header class="nav">
  <div class="nav-start">
    <a class="nav-brand" href="/" aria-label="dohc home">${BRAND_MARK}<span class="wordmark">dohc</span></a>
    <span class="alpha-tag">Alpha</span>
  </div>
  <button class="menu-toggle" type="button" aria-expanded="false" aria-label="Menu" aria-controls="site-links">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8h18M3 16h18"/></svg>
  </button>
  <nav class="nav-links" aria-label="Site" id="site-links">
    <a href="/#demo">Demo</a>
    <a href="/examples"${current("examples")}>Examples</a>
    <a href="/docs"${current("docs")}>Docs</a>
    <a href="/#drive">Drive</a>
  </nav>
  <div class="nav-end">
    <a class="nav-github" href="${GITHUB_REPO}" aria-label="dohc on GitHub" title="dohc on GitHub">${GITHUB_ICON}<span>GitHub</span></a>
    <button class="theme-toggle" type="button" aria-label="Toggle color theme" aria-pressed="false">
      <svg class="theme-sun" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
      <svg class="theme-moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.2 14.2A8.5 8.5 0 0 1 9.8 3.8a8.5 8.5 0 1 0 10.4 10.4Z"/></svg>
    </button>
    <a class="btn btn-primary nav-download" href="/#downloads">Download</a>
  </div>
</header>`;
}

export const siteFooter = `<footer class="footer"><div class="footer-inner">
  <div class="footer-brand">${BRAND_MARK}<span class="wordmark">dohc</span></div>
  <p class="footer-tagline">Free and open source.</p>
  <nav class="footer-links" aria-label="Footer">
    <a href="/#demo">Demo</a><a href="/docs">Docs</a><a href="/examples">Examples</a><a href="/#drive">Drive</a><a href="/#downloads">Downloads</a><a href="${GITHUB_REPO}">GitHub</a><a href="/discord">Discord</a><a href="${GITHUB_REPO}/discussions">Discussions</a><a href="/privacy">Privacy</a>
  </nav>
  <p class="footer-line">© 2026 dohc</p>
</div></footer>
`;

const searchButton = `<button class="find-guide" type="button" aria-haspopup="dialog" aria-keyshortcuts="/">
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" stroke="currentColor" fill="none" stroke-width="2"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
  Search <kbd>/</kbd></button>`;

function guideLayout(
  page: GeneratedPageDef,
  body: string,
  outline: { id: string; label: string }[],
) {
  const { label, hubRoute } = sectionMeta(page.section);
  const gallery = page.route === "/examples";
  const sections =
    page.section === "docs"
      ? groups
      : [["Examples", "/examples", ...examples.map((item) => `/examples/${item.slug}`)] as const];
  const side = sections
    .map(
      ([title, ...routes]) =>
        `<section><h2>${title}</h2>${routes
          .map((route) => {
            const item = GENERATED_PAGES.find((candidate) => candidate.route === route)!;
            return `<a href="${route}"${page.route === item.route ? ' aria-current="page"' : ""}>${escapeHtml(item.navLabel)}</a>`;
          })
          .join("")}</section>`,
    )
    .join("");
  const toc = outline
    .map((h) => `<a href="#${escapeHtml(h.id)}">${escapeHtml(h.label)}</a>`)
    .join("");
  const source = gallery
    ? `${GITHUB_REPO}/tree/main/examples`
    : `${GITHUB_REPO}/blob/main/${page.sourcePath}`;
  const meta = `<div class="doc-meta"><a href="/${page.markdownPath}">View Markdown</a><a href="${source}">View source ↗</a></div>`;
  const routes: string[] = sections.flatMap(([, ...items]): string[] => items);
  const next = GENERATED_PAGES.find(
    (item) => item.route === routes[routes.indexOf(page.route) + 1],
  );
  const nextLink = next
    ? `<a class="doc-next" href="${next.route}"><span>Next</span>${escapeHtml(next.navLabel)} →</a>`
    : "";
  const article = `<article class="doc-prose">
    <nav class="doc-breadcrumbs" aria-label="Breadcrumb"><a href="${hubRoute}">${label}</a> / <span aria-current="page">${escapeHtml(page.navLabel)}</span></nav>
    ${body}
    ${nextLink}
    ${meta}
    </article>`;
  const dialog = `<dialog class="doc-search" aria-label="Search docs and examples">
    <div><input type="search" aria-label="Search docs and examples" placeholder="Search docs and examples" autocomplete="off" autofocus><button type="button">Close</button></div>
    <p role="status"></p><nav aria-label="Search results"></nav>
  </dialog>`;
  if (gallery) return `<main class="gallery doc-prose">${body}${meta}</main>${dialog}`;
  return `<main class="doc-shell">
  <aside class="doc-sidebar">
    ${searchButton}
    <button class="guide-toggle" type="button" aria-expanded="false" aria-controls="guides">Browse ${label.toLowerCase()}</button>
    <nav id="guides" aria-label="${label}">${side}</nav>
  </aside>
  <aside class="doc-outline">
    ${toc ? `<details><summary>On this page</summary><nav aria-label="On this page">${toc}</nav></details><script>if(matchMedia('(min-width:1101px)').matches)document.currentScript.previousElementSibling.open=true;</script>` : ""}
    ${meta}
  </aside>
  ${article}
</main>${dialog}`;
}

function renderPageHtml(page: GeneratedPageDef, content: string, assets: PageAssets): string {
  const canonicalUrl = `${SITE_ORIGIN}${page.route}`;
  const markdownUrl = `${SITE_ORIGIN}/${page.markdownPath}`;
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
<meta name="twitter:image:alt" content="${escapeHtml(OG_IMAGE_ALT)}" />
<script type="application/ld+json">${buildJsonLd(page)}</script>
<link rel="icon" type="image/png" href="/favicon.png" />
${assets.headTags}
<script>(function(){var s=null;try{s=localStorage.getItem('dohc-theme');}catch(_){}document.documentElement.dataset.theme=(s?s==='dark':matchMedia('(prefers-color-scheme: dark)').matches)?'dark':'light';})();</script>
</head>
<body>
${siteHeader(page.section)}
${content}
${siteFooter}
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
  const example = examples.find((item) => page.route === `/examples/${item.slug}`);
  if (page.route === "/examples") {
    assembled = assembled.replace(
      "{{examples}}",
      examples
        .map(({ slug, name, description }) => `- [${name}](/examples/${slug})\n\n  ${description}`)
        .join("\n\n"),
    );
  }
  if (example) {
    const { slug, description, name } = example;
    const folder = slug === "team-roadmap" ? "team-roadmap/roadmap-pm" : slug;
    const prepare =
      slug === "fundraiser"
        ? "3. [Approve the fundraiser Collection](/docs/app-backend#write-custom-rules) so the app can use this version of its rules.\n"
        : "";
    const open = example.firstWidget
      ? `3. Choose **New canvas**, then **Add**. Search the Library for **${example.firstWidget}** and add it.
4. Open **… → App access** on the widget. Review the new list and the actions the app requests. Choose **Approve and open** if you agree.`
      : `${prepare}${prepare ? 4 : 3}. Open \`${folder}\` in dohc. Choose **Review app**, check the code and the data it can access, then select **Approve and open**.`;
    assembled = `# ${name}

${description}

[Download ${slug}.zip](/downloads/${slug}.zip) [Source on GitHub](${GITHUB_REPO}/tree/main/examples/${slug})

## Open in dohc

1. [Install dohc](/#downloads) and open an empty folder as your workspace.
2. Unzip the download. Move the \`${slug}\` folder directly into your workspace. Keep its name so the app can find its data.
${open}

${assembled}
[Read the full technical notes](${GITHUB_REPO}/blob/main/examples/${slug}/README.md)
`;
  }

  const outline: { id: string; label: string }[] = [];
  const headingIds = new Set<string>();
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
        for (let suffix = 1; headingIds.has(id); suffix++) id = `${base}-${suffix}`;
        headingIds.add(id);
        if (depth === 2) outline.push({ id, label: stripTagsAndDecode(inlineHtml) });
        const heading = `<h${depth} id="${escapeHtml(id)}">${inlineHtml}</h${depth}>`;
        if (depth === 1 && page.route === "/examples")
          return `<div class="gallery-head">${heading}${searchButton}</div>`;
        if (depth === 1 && page.route === "/docs")
          return `<img class="doc-art" width="720" height="180" src="/library.png" alt="" fetchpriority="high">${heading}`;
        if (depth === 1 && example)
          return `<img class="app-art" src="/${example.art}.png" ${artSize(example)} alt="" fetchpriority="high">${heading}`;
        return heading + "\n";
      },
      code({ text, lang }) {
        const language = (lang ?? "").trim().split(/\s+/)[0] ?? "";
        const label = escapeHtml(language || "text");
        const classAttr = language ? ` class="language-${escapeHtml(language)}"` : "";
        return `<div class="code-bar">${label}<button type="button" aria-live="polite">Copy</button></div><pre><code${classAttr}>${escapeHtml(text)}</code></pre>\n`;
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
        if (exampleArchives.has(resolved))
          return `<a class="btn btn-primary" download href="${resolved}">↓ ${text}</a>`;
        if (page.route === "/examples") {
          const idx = examples.findIndex((row) => resolved === `/examples/${row.slug}`);
          const item = idx >= 0 ? examples[idx] : undefined;
          if (item) {
            const loading =
              idx === 0
                ? ' fetchpriority="high"'
                : idx >= 3
                  ? ' loading="lazy" decoding="async"'
                  : "";
            return `<a href="${resolved}"><img ${artSize(item)} src="/${item.art}.png" alt=""${loading}><strong>${text}</strong></a>`;
          }
        }
        return `<a href="${escapeHtml(resolved)}"${title ? ` title="${escapeHtml(title)}"` : ""}>${text}</a>`;
      },
    },
  });

  const bodyHtml = parser.parse(assembled);
  if (typeof bodyHtml !== "string")
    throw new Error(`Expected sync Markdown render for ${page.route}.`);
  return {
    def: page,
    html: renderPageHtml(page, guideLayout(page, bodyHtml, outline), assets),
    search: bodyHtml.split(/(?=<h[1-3] id=")/).flatMap((part) => {
      const match = /^<h([1-3]) id="([^"]+)">(.*?)<\/h[1-3]>/s.exec(part);
      if (!match) return [];
      return [
        {
          page: page.navLabel,
          title: stripTagsAndDecode(match[3]!),
          url: page.route + (match[1] === "1" ? "" : "#" + match[2]),
          text: stripTagsAndDecode(
            part
              .slice(match[0].length)
              .replace(/<div class="code-bar">.*?<\/div>/g, " ")
              .replace(/<[^>]+>/g, " "),
          )
            .replace(/\s+/g, " ")
            .trim(),
        },
      ];
    }),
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
  const inlineStyles = [
    ...privacyHtml.matchAll(/<style\b[^>]*\bdata-site-styles\b[^>]*>[\s\S]*?<\/style>/g),
  ].map((m) => m[0]!);
  const stylesheets = [
    ...privacyHtml.matchAll(/<link\b(?=[^>]*\brel="(?:stylesheet|modulepreload)")[^>]*>/g),
  ].map((m) => m[0]!);
  const moduleScripts = [
    ...privacyHtml.matchAll(/<script\b(?=[^>]*\btype="module")[^>]*><\/script>/g),
  ].map((m) => m[0]!);
  const hasStyles =
    inlineStyles.length > 0 || stylesheets.some((tag) => /\brel="stylesheet"/.test(tag));
  if (!hasStyles || moduleScripts.length === 0) {
    throw new Error("Expected stylesheet and module script tags in built privacy.html.");
  }
  return {
    headTags: [...fontPreloads, ...inlineStyles, ...stylesheets, ...moduleScripts].join("\n"),
  };
}
