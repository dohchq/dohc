import {
  AnnotationMode,
  getDocument,
  PDFWorker,
  type PDFDocumentProxy,
  type RenderTask,
} from "pdfjs-dist";

type Request = { bytes: Uint8Array; assets: string } | { id: number; page: number; width: number };
export type Reply = { pages: number } | { error: string } | { id: number; bitmap: ImageBitmap };

let pdf: PDFDocumentProxy;
let current = 0;
let rendering: RenderTask | undefined;

function start(bytes: Uint8Array, assets: string) {
  // No document, Electron bridge, annotation layer or viewer scripting here.
  // PDF.js uses these two DOM entry points to draw in an OffscreenCanvas.
  const owner = {
    fonts: (self as unknown as { fonts: FontFaceSet }).fonts,
    createElement(tag: string) {
      if (tag !== "canvas") throw new Error("Unsupported document element.");
      return new OffscreenCanvas(1, 1);
    },
  };
  const port = new Worker(new URL("pdf.worker.min.mjs", assets), { type: "module" });
  port.onerror = () => self.postMessage({ error: "The PDF reader could not start." });
  return getDocument({
    data: bytes,
    worker: PDFWorker.create({ port }),
    ownerDocument: owner as unknown as Document,
    useWasm: false,
    wasmUrl: assets,
    useSystemFonts: false,
    useWorkerFetch: false,
    enableXfa: false,
    maxImageSize: 32000000,
    canvasMaxAreaInBytes: 48000000,
    BinaryDataFactory: class {
      async fetch({ filename }: { filename: string }) {
        if (!/^[\w-]+\.(bcmap|pfb|ttf)$/.test(filename)) throw new Error("Unknown font.");
        const request = new XMLHttpRequest();
        const url = new URL(filename, assets);
        request.open("GET", url, false);
        request.responseType = "arraybuffer";
        request.send();
        const localFile = url.protocol === "file:" && request.status === 0;
        if ((!localFile && request.status !== 200) || !request.response?.byteLength)
          throw new Error("Unable to read PDF font.");
        return new Uint8Array(request.response);
      }
    },
  }).promise;
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    if ("bytes" in data) {
      pdf = await start(data.bytes, data.assets);
      if (pdf.numPages > 2000) {
        self.postMessage({ error: `This PDF has ${pdf.numPages} pages. Preview allows 2000.` });
        return;
      }
      self.postMessage({ pages: pdf.numPages });
      return;
    }
    current = data.id;
    rendering?.cancel();
    const page = await pdf.getPage(data.page);
    if (current !== data.id) return;
    const { width, height } = page.getViewport({ scale: 1 });
    const scale = Math.min(
      data.width / width,
      8192 / height,
      Math.sqrt(12000000 / (width * height)),
    );
    if (!Number.isFinite(scale) || scale <= 0) throw new Error("Invalid page size.");
    const viewport = page.getViewport({ scale });
    const canvas = new OffscreenCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    rendering = page.render({
      canvas: canvas as unknown as HTMLCanvasElement,
      viewport,
      annotationMode: AnnotationMode.DISABLE,
    });
    await rendering.promise;
    if (current !== data.id) return;
    const bitmap = canvas.transferToImageBitmap();
    page.cleanup();
    self.postMessage({ id: data.id, bitmap }, { transfer: [bitmap] });
  } catch (error) {
    if ("id" in data && current !== data.id) return;
    self.postMessage({
      error:
        error instanceof Error && error.name === "PasswordException"
          ? "Password-protected PDFs need to be opened in a PDF reader."
          : "This PDF could not be displayed.",
    });
  }
};
