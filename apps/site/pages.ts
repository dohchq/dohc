import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { escapeHtml } from "@dohc/workspace-core/html";
import { Marked, type Tokens } from "marked";
import { kits, liveHtml, stillHtml, type Kit } from "./kits.ts";
import { labs, type Lab } from "./src/canvas/lab.ts";
import { home } from "./src/canvas/content.ts";

export const SITE_ORIGIN = "https://dohc.computer";
const GITHUB_REPO = "https://github.com/dohchq/dohc";
const OG_IMAGE_URL = `${SITE_ORIGIN}/og-image.png`;
const OG_IMAGE_ALT =
  "dohc. A canvas for you and your AI agents. A red coupe outside a mountain garage at dusk.";
const MARK_SHAPE =
  '<path d="M48 10C62.5 10 73 19.5 73 33C73 37.9 71.6 41.3 69.5 45Q68.8 46.3 70.1 47C80.1 52.3 86 61.6 86 73C86 88.6 74 99.5 57.5 99.5C46.4 99.5 37.7 95.6 26 87.4L16 80.4Q12.1 77.7 10.9 73.1C8 62.6 8.2 53.2 10.5 44C15.6 23.6 29.6 10 48 10Z" fill="none" stroke="currentColor" stroke-width="9" stroke-linejoin="round"/><circle cx="38" cy="57.5" r="10" fill="currentColor"/>';
const BRAND_MARK = `<svg class="mark" viewBox="0 0 96 104" aria-hidden="true">${MARK_SHAPE}</svg>`;
const GITHUB_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>';
const projects = [
  {
    slug: "shortlist",
    name: "Shortlist",
    firstWidget: "Shortlist",
    description:
      "Where can everyone go on a rainy afternoon in Kyoto? Try both sides of a vote and keep your planning notes private.",
    screenshot: "The host’s private shortlist beside the ballot friends see",
  },
  {
    slug: "wayfarer",
    name: "Wayfarer",
    firstWidget: "Wayfarer",
    description:
      "Replan a day in Kyoto when the train runs late. Put a booking and your friends’ decision from Shortlist beside the route.",
    screenshot:
      "The Kyoto itinerary and route beside a tea reservation and a decision from Shortlist",
  },
  {
    slug: "little-shop",
    name: "Little Shop",
    firstWidget: "Print shelf",
    description:
      "Sell the last copy of a print at a fair. Your catalogue shows it’s sold out and your shop records the sale.",
    screenshot: "A print shelf, stock and sales tables and a packing list on the Shop canvas",
  },
  {
    slug: "my-corner",
    name: "My Corner",
    firstWidget: "Nightstand",
    description:
      "Keep notes beside your bookshelf. Move a bookmark from the shelf or the reading list.",
    screenshot: "The Nightstand bookshelf beside reading notes and a list of books",
  },
  {
    slug: "family-supper",
    name: "Family Supper",
    firstWidget: "Seating plan",
    description:
      "Let guests pick a seat. Only the hosts see everyone’s names and the note about the surprise.",
    screenshot: "A seating plan and guest list beside the invitation to Sunday supper",
  },
];
const apps = [
  {
    slug: "lightbox",
    name: "Lightbox",
    art: "coast",
    description:
      "Share a photo gallery with clients. They can pick favorites and pin comments on photos.",
  },
  {
    slug: "fundraiser",
    name: "Fundraiser",
    art: "court",
    description:
      "Register players and spectators for a pickleball fundraiser. Check payment receipts.",
  },
  {
    slug: "accounting",
    name: "Accounting",
    art: "books",
    description:
      "Match bank deposits to invoices and share read-only reports with your accountant.",
  },
  {
    slug: "team-roadmap",
    name: "Team roadmap",
    art: "trail",
    description: "Estimate tasks, plan work and track progress in three apps that share one list.",
  },
  {
    slug: "quant-workbench",
    name: "SignalBook",
    art: "observatory",
    description:
      "Compare readings over time. Try the sample sleep and heart rate data or import a CSV.",
  },
];

const guidedExamples = [...projects, ...apps];
const exampleSections: [string, ...string[]][] = [
  ["With T3 Code", ...labs.map(({ slug }) => `/examples/${slug}`)],
  ["Projects", "/examples", ...projects.map(({ slug }) => `/examples/${slug}`)],
  ["In your browser", ...kits.map(({ slug }) => `/examples/${slug}`)],
  ["Apps", ...apps.map(({ slug }) => `/examples/${slug}`)],
];

/** Each download and the folders in it. */
export const exampleArchives: ReadonlyMap<string, readonly string[]> = new Map(
  [...kits, ...guidedExamples.map(({ slug }) => ({ slug, folders: [slug] }))].map(
    ({ slug, folders }) => [`/downloads/${slug}.zip`, folders],
  ),
);

const groups = [
  ["Get started", "/docs", "/docs/canvas", "/docs/troubleshooting"],
  [
    "Build apps",
    "/docs/build-with-agents",
    "/docs/runtime",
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
  /** The canvas styles, for pages that show one. */
  canvasTags?: string;
  /** The script that runs a live canvas. */
  canvasScript?: string;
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
    "Start here",
    "Get started with dohc | dohc docs",
    "Try an interactive guest list, make a canvas and save your first note on your computer.",
  ],
  [
    "/docs/canvas",
    "apps/site/content/canvas.md",
    "docs",
    "Your first canvas",
    "Set up your first canvas | dohc docs",
    "Arrange notes and apps, use one list on two canvases, draw, chat and undo changes.",
  ],
  [
    "/docs/troubleshooting",
    "apps/site/content/troubleshooting.md",
    "docs",
    "Troubleshooting",
    "Troubleshooting | dohc docs",
    "Find missing widgets, recover work, reconnect an agent and check what you shared.",
  ],
  [
    "/docs/runtime",
    "apps/site/content/runtime.md",
    "docs",
    "How the runtime works",
    "How the dohc runtime works | dohc docs",
    "Follow a print sale to see how your agent, your app and the dohc runtime work with one stock list.",
  ],
  [
    "/docs/share-an-app",
    "apps/site/content/share-an-app.md",
    "docs",
    "Share an app",
    "Share an app | dohc docs",
    "Publish an app, check what visitors can see and update it at the same link.",
  ],
  [
    "/docs/build-with-agents",
    "docs/how-to/build-with-agents.md",
    "docs",
    "Build with an agent",
    "Build an app with an agent | dohc docs",
    "Connect your agent, turn a guest list into a seating plan and check that they stay in sync.",
  ],
  [
    "/docs/app-backend",
    "docs/how-to/app-backend.md",
    "docs",
    "Connect an app to a list",
    "Connect an app to a list | dohc docs",
    "Save signups in a list, connect an app and set rules for who can use the records.",
  ],
  [
    "/docs/self-host",
    "docs/how-to/self-host.md",
    "docs",
    "Set up a server",
    "Set up a dohc server | dohc docs",
    "Run sync, sharing, automations, web forms and app publishing with Docker Compose over public HTTPS or Tailscale.",
  ],
  [
    "/docs/self-host-recovery",
    "docs/how-to/self-host-recovery.md",
    "docs",
    "Backup and recovery",
    "Back up and recover a self-hosted server | dohc docs",
    "Create encrypted snapshots, check continuity records, recover files and move dohc to a new server.",
  ],
  [
    "/docs/app-kit",
    "docs/reference/app-kit.md",
    "docs",
    "Built-in app kit",
    "Built-in app kit | dohc docs",
    "Use a pinned version of React 19, UI controls, SVG charts, money and CSV helpers, typed dataset hooks and owner-approved external requests.",
  ],
  [
    "/docs/desktop-capabilities",
    "docs/reference/desktop-capabilities.md",
    "docs",
    "System requirements",
    "Desktop system requirements | dohc docs",
    "Check which computers run dohc and what limits apply to app compilation and sync.",
  ],
  [
    "/docs/workspace-file-versions",
    "docs/reference/workspace-file-versions.md",
    "docs",
    "File formats",
    "Workspace file versions | dohc docs",
    "Check file versions for canvas layouts, apps, Collections, file tracking rules and settings.",
  ],
  [
    "/docs/usage-and-error-reports",
    "docs/reference/usage-and-error-reports.md",
    "docs",
    "Usage and error reports",
    "Usage and error reports | dohc docs",
    "See what optional desktop reports contain, who receives them and how to turn them off.",
  ],
  [
    "/docs/cli-mcp-sdk",
    "docs/reference/cli-mcp-sdk.md",
    "docs",
    "CLI and MCP reference",
    "CLI, MCP, and app channel reference | dohc docs",
    "Look up any desktop MCP tool, dohc CLI command or app channel operation.",
  ],
  [
    "/docs/skill",
    "skills/dohc/SKILL.md",
    "docs",
    "Workspace guide",
    "dohc skill for agents | dohc docs",
    "How coding agents can work with files, lists and apps in a dohc folder.",
  ],
  [
    "/docs/skill/collections",
    "skills/dohc/references/collections-and-datasets.md",
    "docs",
    "Collections",
    "Collections and datasets for agents | dohc docs",
    "Check collection.yaml and dataset.json versions, write custom QuickJS operations and migrate data safely.",
  ],
  [
    "/docs/skill/apps",
    "skills/dohc/references/apps-and-publishing.md",
    "docs",
    "Apps and publishing",
    "Apps and publishing for agents | dohc docs",
    "Use app.publish.json and the app channel broker, stage changes, get local approval and publish a link.",
  ],
  [
    "/docs/skill/automations",
    "skills/dohc/references/automations.md",
    "docs",
    "Automations",
    "Automations for agents | dohc docs",
    "Set up triggers, conditions, formulas, actions and incoming webhooks in automations.yaml.",
  ],
  [
    "/engineering/sandboxed-personal-apps",
    "apps/site/content/engineering/sandboxed-personal-apps.md",
    "docs",
    "App isolation",
    "How dohc isolates apps and limits data access | dohc",
    "How dohc limits the app compiler, runs apps in sandboxed frames and controls access to data and secrets.",
  ],
  [
    "/examples",
    "apps/site/content/examples.md",
    "examples",
    "All examples",
    "Example canvases | dohc",
    "Plan a trip with friends, run a print shop or keep a reading journal. Download a project for dohc or try a canvas in your browser.",
  ],
  ...labs.map(({ slug, title, lead }): PageSpec => [
    `/examples/${slug}`,
    "apps/site/content/examples/t3-code.md",
    "examples",
    title,
    `${title} with T3 Code | dohc examples`,
    lead,
  ]),
  ...kits.map(({ slug, title, lead }): PageSpec => [
    `/examples/${slug}`,
    `examples/${slug}/README.md`,
    "examples",
    title,
    `${title} | dohc examples`,
    lead,
  ]),
  ...guidedExamples.map(({ slug, name, description }): PageSpec => [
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

for (const { slug } of guidedExamples)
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
  // The guide inside a download needs whole addresses for links to this site.
  const href = rawHref.trim().replace(/^https:\/\/dohc\.computer(?=\/)/, "");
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

// Chrome gets a page ready while the pointer rests on its link, so a click shows it at
// once. `src/navigation.ts` does what it can in the other browsers.
const LOAD_AHEAD = {
  prerender: [
    {
      where: {
        and: [
          { href_matches: "/*" },
          { not: { href_matches: ["/*.*", "/discord"] } },
          { not: { selector_matches: "[download], [href^='#']" } },
        ],
      },
      eagerness: "moderate",
    },
  ],
};

export const siteFooter = `<footer class="footer"><div class="footer-inner">
  <div class="footer-brand">${BRAND_MARK}<span class="wordmark">dohc</span></div>
  <p class="footer-tagline">Free and open source.</p>
  <nav class="footer-links" aria-label="Footer">
    <a href="/#demo">Demo</a><a href="/docs">Docs</a><a href="/examples">Examples</a><a href="/#drive">Drive</a><a href="/#downloads">Downloads</a><a href="${GITHUB_REPO}">GitHub</a><a href="/discord">Discord</a><a href="${GITHUB_REPO}/discussions">Discussions</a><a href="/privacy">Privacy</a>
  </nav>
  <p class="footer-line">© 2026 dohc</p>
</div></footer>
<script type="speculationrules">${JSON.stringify(LOAD_AHEAD)}</script>
`;

const searchButton = `<button class="find-guide" type="button" aria-haspopup="dialog" aria-keyshortcuts="/ Control+k Meta+k">
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" stroke="currentColor" fill="none" stroke-width="2"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
  Search <kbd>/</kbd></button>`;

// The docs use the same four confirmed guests as the Lisbon canvas.
function tripExercise() {
  const coming = home.lists.Guests!.rows.filter(([, status]) => status === "Going");
  const paid = coming.filter(([, , , paid]) => paid).length;
  const rows = coming
    .map(
      ([name, , , paid]) =>
        `<label><input type="checkbox"${paid ? " checked" : ""}><span>${escapeHtml(String(name))}</span></label>`,
    )
    .join("");
  return `<div class="trip-exercise" data-demo role="group" aria-label="Lisbon trip example">
    <fieldset disabled><legend>Guests</legend>${rows}</fieldset>
    <div class="trip-summary">
      <img src="/tram.png" width="544" height="344" alt="" decoding="async">
      <div><strong>Trip planner</strong>
      <output aria-live="polite"><b>${paid} of ${coming.length}</b> deposits paid</output>
      <progress aria-label="Deposits paid" value="${paid}" max="${coming.length}"></progress></div>
    </div>
  </div>`;
}

/** Where the dev server keeps the search index. The build puts a hash in its name. */
export const SEARCH_INDEX = "/guide-index.json";

const searchDialog = (
  page: GeneratedPageDef,
) => `<dialog class="doc-search" aria-label="Search docs and examples" data-index="${SEARCH_INDEX}">
    <div><input type="search" aria-label="Search docs and examples" placeholder="Search docs and examples" autocomplete="off" autofocus><button type="button">Close</button></div>
    <header><p role="status"></p><label><input type="checkbox" value="${page.route}"> This page only</label></header><nav aria-label="Search results"></nav>
  </dialog>`;

const cardSources = (slug: string, prefix = "") =>
  `${prefix}srcset="/${slug}-card-small.webp 640w, /${slug}-card.webp 880w" ${prefix}sizes="(max-width: 600px) calc(89vw - 18px), 550px"`;

function docMeta(page: GeneratedPageDef, source: string) {
  return `<div class="doc-meta"><button type="button" data-copy-page="/${page.markdownPath}" aria-live="polite">Copy Markdown</button><a href="/${page.markdownPath}">View Markdown</a><a href="${GITHUB_REPO}/${source}">View source</a></div>`;
}

function docPager(page: GeneratedPageDef, routes: readonly string[]) {
  const position = routes.indexOf(page.route);
  const neighbor = (offset: number, direction: string) => {
    const item = GENERATED_PAGES.find((entry) => entry.route === routes[position + offset]);
    if (!item) return "";
    return `<a rel="${offset < 0 ? "prev" : "next"}" href="${item.route}"><span>${direction}</span>${escapeHtml(item.navLabel)}</a>`;
  };
  return `<nav class="doc-pager" aria-label="Guide navigation">${neighbor(-1, "Previous")}${neighbor(1, "Next")}</nav>`;
}

const breadcrumbs = (page: GeneratedPageDef) => {
  const { label, hubRoute } = sectionMeta(page.section);
  return `<nav class="doc-breadcrumbs" aria-label="Breadcrumb"><a href="${hubRoute}">${label}</a> / <span aria-current="page">${escapeHtml(page.navLabel)}</span></nav>`;
};

function galleryLayout(page: GeneratedPageDef, body: string) {
  return `<main class="gallery"><div class="doc-prose">${body}${docMeta(page, "tree/main/examples")}</div></main>${searchDialog(page)}`;
}

// Show the full canvas above the guide, interactive for the browser examples.
function canvasLayout(
  page: GeneratedPageDef,
  body: string,
  example: Lab | Kit | (typeof projects)[number],
) {
  const [head, about, ...rest] = body.split(/(?=<h2 )/);
  const { slug } = example;
  const preview =
    "seed" in example
      ? `<header class="kit-head doc-prose"><div>${head}</div><p><a class="btn btn-primary" href="#set-it-up">Set it up</a>${"folders" in example ? `<a class="btn btn-ghost" download href="/downloads/${slug}.zip">Download ${slug}.zip</a>` : ""}</p></header>
  <svg class="os-symbols" aria-hidden="true"><symbol id="dohc-mark" viewBox="0 0 96 104">${MARK_SHAPE}</symbol></svg>
  <section class="kit-canvas" data-demo aria-label="${escapeHtml(example.seed.canvases[0]!.name)} canvas"><h2 class="visually-hidden">Interactive canvas preview</h2>${liveHtml(example.seed)}</section>
  <script type="application/json" id="canvas-seed">${JSON.stringify(example.seed).replaceAll("<", "\\u003c")}</script>`
      : `<header class="project-head doc-prose">${head}</header>
  <a class="project-shot" href="/${slug}.png">
    <img src="/${slug}-preview.webp" alt="${escapeHtml(example.screenshot)}" width="1925" height="1206" fetchpriority="high">
    <span>View full size</span>
  </a>`;
  return `<a href="#guide-content" class="skip-guide">Skip to guide</a><main class="kit">
  <div class="kit-top">${breadcrumbs(page)}${searchButton}</div>
  ${preview}
  <div class="kit-guide" id="guide-content" tabindex="-1"><section class="doc-prose">${about}</section><section class="doc-prose">${rest.join("")}</section></div>
  ${docPager(
    page,
    exampleSections.flatMap(([, ...routes]) => routes),
  )}
  ${docMeta(page, "seed" in example && !("folders" in example) ? "blob/main/apps/site/src/canvas/lab.ts" : `tree/main/examples/${slug}`)}
</main>${searchDialog(page)}`;
}

/**
 * Wraps each section of a long page, so the browser lays out only the ones near the screen.
 * The counts let `guides.css` estimate a section's height until it does.
 */
function inParts(body: string) {
  if (body.length < 30_000) return body;
  const [head, ...parts] = body.split(/(?=<h[23] id=")/);
  return `${head}${parts
    .map((part) => {
      const blocks = part.match(/<(?:p|li|pre|h[2-4])\b/g)!.length;
      const lines =
        part
          .match(/<pre[\s\S]*?<\/pre>/g)
          ?.join("")
          .match(/\n/g)?.length ?? 0;
      const text = part.replace(/<pre[\s\S]*?<\/pre>|<[^>]+>/g, "").length;
      return `<div class="doc-prose doc-part" style="--blocks:${blocks + lines};--text:${text}">${part}</div>`;
    })
    .join("")}`;
}

function guideLayout(
  page: GeneratedPageDef,
  body: string,
  outline: { id: string; label: string }[],
) {
  const { label } = sectionMeta(page.section);
  const sections: readonly (readonly [string, ...string[]])[] =
    page.section === "docs" ? groups : exampleSections;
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
  const meta = docMeta(page, `blob/main/${page.sourcePath}`);
  const article = `<article id="guide-content" tabindex="-1" class="doc-prose">
    ${breadcrumbs(page)}
    ${inParts(body)}
    ${docPager(
      page,
      sections.flatMap(([, ...routes]) => routes),
    )}
    ${meta}
    </article>`;
  return `<a href="#guide-content" class="skip-guide">Skip to guide</a><main class="doc-shell">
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
</main>${searchDialog(page)}`;
}

function renderPageHtml(page: GeneratedPageDef, content: string, headTags: string): string {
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
${page.route === "/examples" ? `<link rel="preload" as="image" fetchpriority="high" href="/${projects[0]!.slug}-card.webp" ${cardSources(projects[0]!.slug, "image")}>` : ""}
${headTags}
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
  const gallery = page.route === "/examples";
  const kit = kits.find((item) => page.route === `/examples/${item.slug}`);
  const lab = labs.find((item) => page.route === `/examples/${item.slug}`);
  if (lab) assembled = `# ${lab.title}\n\n${lab.lead}\n\n${assembled}`;
  const app = guidedExamples.find((item) => page.route === `/examples/${item.slug}`);
  const project = app && "firstWidget" in app ? app : undefined;
  if (gallery) {
    const card = (slug: string, name: string, line: string) =>
      `- [${name}](/examples/${slug})\n\n  ${line}`;
    const canvases = (plain: boolean) =>
      kits
        .filter((item) => item.plain === plain)
        .map(({ slug, title, lead }) => card(slug, title, lead))
        .join("\n\n");
    assembled = assembled
      .replace(
        "{{labs}}",
        labs.map(({ slug, title, lead }) => card(slug, title, lead)).join("\n\n"),
      )
      .replace(
        "{{projects}}",
        projects.map(({ slug, name, description }) => card(slug, name, description)).join("\n\n"),
      )
      .replace("{{canvases}}", canvases(false))
      .replace("{{plain-canvases}}", canvases(true))
      .replace(
        "{{apps}}",
        apps.map(({ slug, name, description }) => card(slug, name, description)).join("\n\n"),
      );
  }
  if (app) {
    const { slug, description, name } = app;
    const uses = kits
      .filter((item) => item.apps.includes(page.route))
      .map((item) => `[${item.title}](/examples/${item.slug})`);
    const folder = slug === "team-roadmap" ? "team-roadmap/roadmap-pm" : slug;
    const prepare =
      slug === "fundraiser"
        ? "3. [Approve this version of the fundraiser list's rules](/docs/app-backend#write-custom-rules) for the app.\n"
        : "";
    const firstWidget = project ? `**${project.firstWidget}**` : `\`${folder}\``;
    assembled = `# ${name}

${description}

[Download ${slug}.zip](/downloads/${slug}.zip) ${project ? "[How to open it](#open-in-dohc)" : `[Source on GitHub](${GITHUB_REPO}/tree/main/examples/${slug})`}
${uses.length ? `\nSee this app in ${uses.join(", ")}.\n` : ""}
## Open in dohc

1. [Install dohc](/#downloads) and choose **Create folder and canvas**. If you’ve already opened a sample project, use the same home.
2. Unzip the download. Put the whole \`${slug}\` folder directly inside your dohc home folder. Keep its name so the app can find its data.
${prepare}${prepare ? 4 : 3}. Choose **+ (Add)** on a private canvas. Search the Library for ${firstWidget} and add it.
${prepare ? 5 : 4}. Open **… → App access** on the widget. Review the code and the actions it requests. Choose **Approve and open** if you agree.

Apps can send data they read over the internet.

${assembled}
[Read the technical notes](${GITHUB_REPO}/blob/main/examples/${slug}/README.md)
`;
  }

  const outline: { id: string; label: string }[] = [];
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
        if (depth === 2) outline.push({ id, label: stripTagsAndDecode(inlineHtml) });
        const linked = depth === 2 || depth === 3;
        const title =
          linked && !inlineHtml.includes("<a ") && !gallery
            ? `<a class="section-link" href="#${escapeHtml(id)}">${inlineHtml}</a>`
            : inlineHtml;
        const heading = `<h${depth} id="${escapeHtml(id)}">${title}</h${depth}>`;
        if (depth === 1 && gallery)
          return `<div class="gallery-head">${heading}${searchButton}</div>`;
        if (depth === 1 && page.route === "/docs")
          return `<img class="doc-art" width="720" height="180" src="/library.png" alt="" fetchpriority="high">${heading}`;
        if (depth === 1 && app && "art" in app)
          return `<img class="app-art" src="/${app.art}.png" width="544" height="344" alt="" fetchpriority="high">${heading}`;
        return heading + "\n";
      },
      paragraph({ tokens }) {
        const first = tokens[0];
        const exercise =
          page.route === "/docs" && first?.type === "link" && first.href === "/#demo";
        return `${exercise ? tripExercise() : ""}<p>${this.parser.parseInline(tokens)}</p>\n`;
      },
      code({ text, lang }) {
        const language = (lang ?? "").trim().split(/\s+/)[0] ?? "";
        const label =
          language === "text" && (kit || page.route === "/docs/build-with-agents")
            ? "Prompt for your agent"
            : escapeHtml(language || "text");
        const classAttr = language ? ` class="language-${escapeHtml(language)}"` : "";
        return `<div class="code-bar">${label}<button type="button" aria-live="polite">Copy</button></div><pre><code${classAttr}>${escapeHtml(text)}</code></pre>\n`;
      },
      image({ text }) {
        return escapeHtml(text);
      },
      table(token: Tokens.Table) {
        const head = token.header
          .map((c) => `<th scope="col">${this.parser.parseInline(c.tokens)}</th>`)
          .join("");
        const body = token.rows
          .map(
            (row) =>
              `<tr>${row.map((c) => `<td>${this.parser.parseInline(c.tokens)}</td>`).join("")}</tr>`,
          )
          .join("");
        return `<div class="prose-table"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>\n`;
      },
      // The gallery's lists of examples become cards, outside the text so its
      // styles stay out of the canvases. Its other lists stay as they are.
      list({ raw, items }) {
        const slugOf = (text: string) => /\]\(\/examples\/([\w-]+)\)/.exec(text)?.[1];
        const first = gallery && slugOf(raw);
        if (!first) return false;
        const kit = kits.find((item) => item.slug === first);
        const kind = labs.some(({ slug }) => slug === first)
          ? "labs"
          : kit
            ? kit.plain
              ? "plain"
              : "canvases"
            : projects.some(({ slug }) => slug === first)
              ? "projects"
              : "apps";
        return `</div><ul class="cards" data-kind="${kind}">${items.map((item) => `<li><!--${slugOf(item.raw)}-->${this.parser.parse(item.tokens)}</li>`).join("")}</ul><div class="doc-prose">\n`;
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
          return `<a class="btn btn-primary" download href="${resolved}">${text}</a>`;
        return `<a href="${escapeHtml(resolved)}"${title ? ` title="${escapeHtml(title)}"` : ""}>${text}</a>`;
      },
    },
  });

  const bodyHtml = parser.parse(assembled);
  if (typeof bodyHtml !== "string")
    throw new Error(`Expected sync Markdown render for ${page.route}.`);
  let content: string;
  const tags = [assets.headTags];
  const canvas = lab ?? kit ?? project;
  if (canvas) {
    content = canvasLayout(page, bodyHtml, canvas);
    if (kit || lab) tags.push(assets.canvasTags ?? "", assets.canvasScript ?? "");
  } else if (gallery) {
    const picture = (_: string, slug: string) => {
      if (projects.some((item) => item.slug === slug))
        return `<img width="880" height="660" src="/${slug}-card.webp" ${cardSources(slug)} alt="" ${slug === projects[0]!.slug ? 'fetchpriority="high"' : 'loading="lazy" decoding="async"'}>`;
      const art = apps.find((item) => item.slug === slug)?.art;
      return art
        ? `<img width="544" height="344" src="/${art}.png" alt="" loading="lazy" decoding="async">`
        : stillHtml([...labs, ...kits].find((item) => item.slug === slug)!);
    };
    content = galleryLayout(page, bodyHtml.replace(/<!--([\w-]+)-->/g, picture));
    tags.push(assets.canvasTags ?? "");
  } else content = guideLayout(page, bodyHtml, outline);
  return {
    def: page,
    html: renderPageHtml(page, content, tags.join("\n")),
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
              .replace(/<\/?(?:strong|em|code|a|b|i|mark|span|s)\b[^>]*>/g, "")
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
