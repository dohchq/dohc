# dohc marketing site

The dohc marketing site is mostly plain HTML and CSS, with one deliberately
real product surface: the interactive demo mounts the desktop app's own title
bar, tabs, panels, palettes, and WYSIWYG editor inside an isolated shadow root.
They therefore stay in sync with `apps/desktop`. The demo's bridge
(`src/demoDesktopBridge.ts`) answers the calls those parts make, in the
browser.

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
there: the self-hosted runner also runs pull requests' checks. Turn
`SITE_DEPLOY_ENABLED` on when the repository goes public.

To deploy by hand, run `pnpm --filter @dohc/site build`, then run
`pnpm dlx wrangler@<version> deploy` from `apps/site` with the version the
workflow pins.

## Design

The site keeps its own warm paper and graphite neutrals and shares the
app's accent, which `apps/desktop/src/renderer/tokens.test.ts` checks. Fonts are bundled from Fontsource packages,
with no external font requests. `styles.css` embeds `Inter`,
`Source Serif 4`, and the handwriting face `Homemade Apple`. The demo
loads `Inter` and `IBM Plex Mono` in `src/main.tsx` when it mounts.

### Rebuild the studio reflections

The three figures use a reflection map baked from the CC0 Poly Haven studio in `assets/`.
If the lighting or three.js cube layout changes, start the local Vite server and open
`/assets/bake-reflections.html`. Download the EXR to `apps/site`. From that directory,
run the command below. It copies the floating-point color channels without clipping the highlights.

```sh
ffmpeg -y -i figure-reflections.exr -vf "mergeplanes=0x000102:gbrpf32le" -frames:v 1 public/figure-reflections.hdr
```
