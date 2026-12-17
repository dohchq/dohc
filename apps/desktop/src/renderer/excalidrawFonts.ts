declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH?: string;
  }
}

// Excalidraw fetches its fonts from window.EXCALIDRAW_ASSET_PATH, then from a
// CDN. The renderer's content security policy blocks the CDN, so the renderer
// build ships the installed package's fonts in this folder and drops the CDN.
// electron.vite.config.ts does both.
export const EXCALIDRAW_ASSET_FOLDER = "excalidraw/";

export function excalidrawAssetPath(documentUrl: string): string {
  return new URL(EXCALIDRAW_ASSET_FOLDER, documentUrl).href;
}

// Call before the drawing code loads. Excalidraw reads the path when it
// first registers its fonts.
export function pointExcalidrawAtAppFonts(): void {
  window.EXCALIDRAW_ASSET_PATH = excalidrawAssetPath(window.location.href);
}

// Canvas ink writes text in Excalidraw's hand font. electron.vite.config.ts
// serves the installed package's basic Latin Excalifont under this fixed name,
// so the renderer never names a file that changes with the package.
export const CANVAS_HAND_FONT_FILE = `${EXCALIDRAW_ASSET_FOLDER}fonts/CanvasHand.woff2`;

// Adds the CanvasHand family and starts loading it. Returns its removal.
export function registerCanvasHand(): () => void {
  if (typeof FontFace === "undefined") return () => {};
  const url = new URL(CANVAS_HAND_FONT_FILE, window.location.href).href;
  const face = new FontFace("CanvasHand", `url("${url}")`);
  document.fonts.add(face);
  face.load().catch((error: unknown) => console.warn("CanvasHand font failed to load", error));
  return () => {
    document.fonts.delete(face);
  };
}
