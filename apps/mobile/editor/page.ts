// The page script the app's web views load, bundled by scripts/build-editor.mjs. The app injects the page as
// `__dohcPage`; the hidden warm web view gets `__dohcWarm` instead and shows nothing.
import { post } from "./bridge";
import { mountDocument, type PageConfig } from "./document";

const host = window as Window & { __dohcPage?: PageConfig; __dohcWarm?: boolean };
// When the script starts running, to split the time to first text into the web view's start and the render.
post("started", { at: Date.now() });
// Inter loads before the page draws, so its text never swaps or hides: the page waits only for the faces its own text
// uses, and the rest load meanwhile, so a letter typed later has its face too (the warm web view loads all three at
// launch). If the faces its text uses can't load within 5 seconds, the page doesn't draw, and the app shows "dohc could
// not open this file." with Try again. A large file's text is monospace only, so it doesn't wait.
const INTER = '1rem "Inter Variable"';
void document.fonts.load(INTER, "aĀạ").catch(() => undefined);
// The "a" keeps the Latin face in every page's set, so a page written only in CJK still waits for a face that loads.
const pageText = (page: PageConfig) =>
  [
    "a",
    page.title,
    page.icon ?? "",
    page.emptyPropertyLabel ?? "",
    ...page.properties.flatMap((property) => [property.name, property.value]),
    ...Object.values(page.relationLabels ?? {}),
    page.markdown,
  ].join("\n");
const fontsFor = (page: PageConfig) =>
  Promise.race([
    document.fonts.load(INTER, pageText(page)).then((faces) => faces.length > 0),
    new Promise<boolean>((done) => setTimeout(() => done(false), 5000)),
  ]).catch(() => false);
function start(page: PageConfig) {
  if (page.large) mountDocument(page);
  else
    void fontsFor(page).then((loaded) => {
      if (!loaded) {
        post("fontsFailed", { at: Date.now() });
        return;
      }
      post("fonts", { at: Date.now() });
      mountDocument(page);
    });
}
// iOS injects the page before this script runs. Android's web view may inject it after, so the page starts when it
// arrives.
if (host.__dohcPage) {
  if (!host.__dohcWarm) start(host.__dohcPage);
} else {
  Object.defineProperty(host, "__dohcPage", {
    configurable: true,
    set(page: PageConfig) {
      Object.defineProperty(host, "__dohcPage", { value: page, configurable: true });
      if (!host.__dohcWarm) start(page);
    },
  });
}
