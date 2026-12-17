# dohc marketing site

The dohc marketing site is mostly plain HTML and CSS, with one deliberately
real product surface: the interactive demo mounts the desktop app's own title
bar, tabs, panels, palettes, and WYSIWYG editor inside an isolated shadow root.
They therefore stay in sync with `apps/desktop`. The demo's bridge
(`src/demoDesktopBridge.ts`) answers the calls those parts make, in the
browser.

`src/renderer` holds the old workbench views that only the demo mounts: the
Chats view, Explorer, Graph, Search, the palettes and the editor tabs. They
moved here from `apps/desktop/src/renderer`, which now mounts the canvas
instead, and keep its folder layout. They and the rest of the demo import
everything else from the desktop renderer by relative path. Their tests run
with the desktop's renderer test setup (`vite.config.ts`).

## Run locally

Install from the repository root, then run the Vite site:

```bash
pnpm install
pnpm --filter @dohc/site dev
```

## Deploy

The site is a Cloudflare Worker, `dohc-site`, that serves `dist` as static
files (`wrangler.jsonc`). Its script, `src/worker.ts`, forwards `/ingest/*` to
PostHog for the analytics that `src/analytics.ts` loads (project key from
`VITE_SITE_POSTHOG_KEY`), and forwards `POST /telemetry/batch/` for desktop and
dohc Drive analytics when `ALLOWED_TELEMETRY_KEYS` allows the project key.
`GET` and `HEAD` on `/discord` and `/discord/` return a `302` redirect to the
Discord invite with `Cache-Control: no-store`. Other methods on those paths
return `405` with `Allow: GET, HEAD`.

The [Site deploy workflow](../../.github/workflows/site-deploy.yml)
tests, builds and deploys it after a change on `main` reaches the site, the
desktop source its demo imports, or a shared package.

The workflow runs only while the repository variable `SITE_DEPLOY_ENABLED` is
`true`. A build job without secrets tests and builds the site. A deploy job
receives only the built files and runs wrangler, with the commit's
`wrangler.jsonc` and `src/worker.ts`, using `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` from the `site` environment. The token needs Workers
Scripts: Edit on the dohc account, which can change every Worker in that
account.

Anyone with write access can push a workflow on another branch, so only the
`site` environment keeps the token from it. The environment must allow
deployments from `main` alone, and both values must be environment secrets,
never repository secrets. A merge to `main` deploys, so `main` must stay
protected. `SITE_DEPLOY_ENABLED` turns deploys on and off; it protects nothing.

Both jobs run on GitHub's hosted runners, which start fresh for each job, so
nothing another workflow leaves on a runner reaches the deploy job. Keep them
on hosted runners rather than any shared runner that also runs pull request
checks.

To deploy by hand, run `pnpm --filter @dohc/site build`, then run
`pnpm dlx wrangler@<version> deploy` from `apps/site` with the version the
workflow pins.

## Design

The site uses local Inter and IBM Plex Mono fonts.
The site's accent follows the desktop palette, checked in `apps/desktop/src/renderer/tokens.test.ts`.

The valley uses one pixel illustration per theme and a separate composition for narrow screens.
The car links to the workbench. Lifting the covers reveals Trip planner's Collection
permissions. The Lisbon shortcuts open real tabs in the demo once it mounts.
The site header and footer come from `pages.ts`. Vite inserts them at the markers in
the home, privacy, and 404 pages. The generated pages use the same markup.

## Guides and examples

The docs and examples use the route list in `pages.ts`. The site builds each guide as HTML
and Markdown. Search loads a local index of the rendered sections when someone opens it.
The examples gallery and the setup steps share the app names, folder names and descriptions
in `pages.ts`. Each walkthrough continues in `content/examples/`.

The Vite plugin uses Git to package each app folder from the current commit with the repository
license. Build from a Git checkout. Uncommitted example edits stay out of the downloads.
