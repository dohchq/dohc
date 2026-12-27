import { webViewAssets } from "../webViewAssets";
import { sketchAssets, sketchVersion } from "./sketchAssets.generated";

export const {
  cached: cachedSketchHtmlUri,
  prepare: sketchHtmlUri,
  folder: sketchFolderUri,
} = webViewAssets("sketch", sketchVersion, "sketch.html", sketchAssets);
