// Runs in every frame of a web page on the canvas, in an isolated world the page can't reach. Ctrl or Cmd with the
// wheel zooms the canvas over the page, as it does everywhere else on it. Main reads the delta, which none of its own
// input events carry, without a debugger the page could detect. Imports only electron: a sandboxed preload is one file.
import { ipcRenderer } from "electron";

addEventListener(
  "wheel",
  (event) => {
    if (!event.isTrusted || !(event.ctrlKey || event.metaKey) || !event.deltaY) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? innerHeight : 1;
    event.preventDefault();
    event.stopImmediatePropagation();
    ipcRenderer.send("dohc:browser-view-wheel", event.screenX, event.screenY, event.deltaY * unit);
  },
  { capture: true, passive: false },
);
