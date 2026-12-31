# dohc marketing site

The site uses plain HTML, CSS and a little TypeScript.

The canvas on the home page is a small demo written for this site in `src/canvas`.
It doesn't use the desktop app's code. The build renders the first canvas into the
HTML, so it shows before any script loads. Reloading clears the demo. **Save file**
lets visitors take away a Markdown page. **Open a checklist** reads a copy on a new
canvas, even when the same file is already open. Both operations run in the browser.

| File | What it holds |
| --- | --- |
| `content.ts` | The sample canvases, lists and wording |
| `view.ts` | The functions that draw a canvas as HTML, in the build and in the browser |
| `canvas.ts` | Moving, adding and removing widgets, drawing and switching canvases |
| `store.ts` | The guest list, print stock and sales book shared by the widgets |
| `checklist.ts` | The checkable view of typed lines and local Markdown files |
| `markdown.ts` | The open canvas’s notes, list data, watering choices and posted Room messages |

`src/files.ts` previews the exact text before a visitor downloads, shares or copies it.
The page leaves out unsent drafts, agent threads, layout, drawings and images. Sharing a
file and sharing plain text are labeled separately because some phones refuse Markdown
attachments.

Print fair and Shop share the stock and sales book. The prints are WebP previews of the
artwork in `examples/little-shop/catalogue`.

`src/overnight.ts` runs the print launch below the demo: you ask in the evening, agents work
through the night and you decide in the morning. It's scripted. The HTML holds the finished
morning, so the section also works without the script or motion.

`src/scenes.ts` runs three shorter scenes the same way. Each plays once when you reach it, then
hands over to you:

- **Garage:** you ask for an app, the engine builds it and the calculator works.
- **Desk:** the router simulates losing Wi-Fi. Edit the note and choose **Save file**
  beside **Launch notes.md** to keep it.
- **Friend:** Maya looks, comments and edits. Pick a level to see what it allows.

When the desktop canvas changes, check that the demo still matches it.

## Try the phone handoff

1. On a phone, choose **Make a checklist**. Enter “Clés”, “Clés” and “Tea” on separate
   lines, tick the second and choose **Save file**. On desktop the shortcut is below
   the demo. Ctrl+S or Command+S in the canvas also opens the file preview.
2. Choose **Download .md** and transfer the file to your computer, or use **Share file**.
   Cancelling a share should leave the preview open and start no download. If the browser
   refuses the attachment, **Share text** needs a new tap.
3. Drop the saved file onto an empty part of a test canvas in desktop dohc v0.5.0.
   Check that only the second task is ticked. Tick “Tea” and take the edited Markdown
   page back to the phone.
4. In a fresh browser choose **Open a checklist** below the demo and pick that page.
   Check for **2 of 3 done**. Choose **+ Add item**, type “Passport” and save a copy.
   Open the same file again. The previous tab should still have “Passport”.
5. Remove the widget on each of the two canvases. Go back to the first and choose
   **Restore checklist**. Undo should still restore the second one. Cancel **Reset demo**
   and check both lists again.

The picker accepts UTF-8 `.md` and `.markdown` files with Markdown task lines like
`- [ ] Keys`. The editor keeps surrounding text and indentation. It normalizes line
endings to LF and drops a leading UTF-8 byte order mark. It recognizes task lines
outside backtick and tilde fences. It doesn't render Markdown or fetch linked images.
The file limit is 1 MiB and the row limit is 10,000 tasks. The standalone checks
exercise a 6,000-task file and both rejection paths.

Run `node --test apps/site/checks/markdown.mjs` from the repository root with Node 24.
It needs no install or server. The browser interaction tests live in `src/canvas/canvas.test.ts`.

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
tests, builds and deploys it after a change on `main` reaches the site,
the docs or the examples.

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

Headings use Familjen Grotesk and everything else uses Inter. `fonts/` holds the Latin files from
Fontsource, trimmed to the weights the site uses: 400 to 820 for Inter and 700 for Familjen
Grotesk. Fonts are most of what a phone waits for on the home page, so keep them small.
The site's accent follows the desktop palette. Dots mark a canvas, so pages don't have them.

`styles.css` holds the colors and everything the pages share. `canvas.css` styles the demo
and the widgets around the home page. `overnight.css` styles the print launch, including its own sky and
canvas colors for each time of day. `scenes.css` styles the garage, the desk and the friend.
`home.css` styles the rest of the home page.

The home page is a day in the valley, and each part of it is a place. It starts with the
morning valley, stops at the garage and the desk by the window, and ends with a sunset and the
valley at night. Each scene shows one job in two short lines, so you understand it before you read on.

The valley uses one pixel illustration per theme and a separate composition for narrow screens.
The garage links to the engine. It starts once the request beside it is typed, and again when you
click it. The cylinders fire in a straight six's real order, one frame of `sparks.png` each.
`router.png` holds four frames: off, then one, two and three waves.
`garage-wall.png` continues the wall beside the engine, and `desk.png` continues the desk below
the window. The four `sunset` and `dusk` images are 64-pixel sky tiles, shown at four times their size.
`smoke.png` holds 24 frames of chimney smoke. `fade.png` breaks the forest up into the page.
Behind the print launch, `sun.png` and `moon.png` are pictures. `hills.png`, `pines.png` and
`fade-short.png` are masks that CSS colors for the time of day.
Draw new scene art at one pixel to 1/640 of the page width, so it matches the paintings.

Movement follows the scroll position with CSS. The page also works without it, for someone who
prefers less motion or whose browser lacks scroll timelines.
The site header and footer come from `pages.ts`. Vite inserts them at the markers in
the home, privacy, and 404 pages. The generated pages use the same markup.

## Guides and examples

The docs and examples use the route list in `pages.ts`. The site builds each guide as HTML
and Markdown. Vite inlines `guides.css` only on these pages. The overview uses the same sample guests as the home page.
Search loads a local index of the rendered sections when someone reaches for it.

Browsers download a page as soon as the pointer reaches its link, and run none of its scripts until
someone opens it.
Animate `opacity` and transforms, which stay smooth while the page is busy. `src/main.ts` marks
scenes off screen with `data-away`, and `home.css` pauses their endless animations.
The prompts are in `content/examples.md`. `pages.ts` puts each one under a picture of a canvas.
The examples gallery and the setup steps share the app names, folder names and descriptions
in `pages.ts`. Each walkthrough continues in `content/examples/`.

The Vite plugin uses Git to package each app folder from the current commit with the examples’ MIT
license. Build from a Git checkout. Uncommitted example edits stay out of the downloads.
