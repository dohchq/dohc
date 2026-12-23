// Runs in every frame of a web page on the canvas, in an isolated world the page can't reach. Ctrl or Cmd with the
// wheel zooms the canvas over the page, as it does everywhere else on it. Main reads the delta, which none of its own
// input events carry, without a debugger the page could detect. An ordinary scroll stays in the page and reports only
// that it happened, at most every 50 ms. Imports only electron: a sandboxed preload is one file.
import { ipcRenderer } from "electron";

let told = -50;

addEventListener(
  "wheel",
  (event) => {
    if (!event.isTrusted) return;
    if (!(event.ctrlKey || event.metaKey)) {
      if (event.timeStamp - told < 50) return;
      told = event.timeStamp;
      return ipcRenderer.send("dohc:browser-view-wheel");
    }
    if (!event.deltaY) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? innerHeight : 1;
    event.preventDefault();
    event.stopImmediatePropagation();
    ipcRenderer.send("dohc:browser-view-wheel", event.screenX, event.screenY, event.deltaY * unit);
  },
  { capture: true, passive: false },
);

// Alt or Option with a click opens a link beside the page, where Chromium would download it.
addEventListener(
  "click",
  (event) => {
    const link = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.button) return;
    if (!event.isTrusted || !(link instanceof HTMLAnchorElement) || !link.href) return;
    event.preventDefault();
    event.stopPropagation();
    ipcRenderer.send("dohc:browser-view-link", link.href);
  },
  { capture: true },
);
