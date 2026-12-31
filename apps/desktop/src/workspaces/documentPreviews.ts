import { extname, join } from "node:path";
import type { z } from "zod";
import type { ReadDocumentPreviewPayload } from "../ipc/bridgeContract";
import { OfficePreview, type DocumentPreviewResult } from "../ipc/documentPreview";
import { mediaTypeForExtension, WORKSPACE_ASSET_MAX_BYTES } from "./workspaceAssets";

const cancelled = { kind: "cancelled" } as const;

async function parseOffice(
  format: string,
  bytes: Buffer,
  signal: AbortSignal,
): Promise<DocumentPreviewResult> {
  const { utilityProcess, MessageChannelMain } = await import("electron");
  if (signal.aborted) return cancelled;
  const child = utilityProcess.fork(join(import.meta.dirname, "document-preview.js"), [], {
    serviceName: "dohc document preview",
    env: {},
    stdio: "ignore",
    execArgv: ["--max-old-space-size=256"],
  });
  const { port1, port2 } = new MessageChannelMain();
  return new Promise((resolve) => {
    let answer: DocumentPreviewResult | undefined;
    function finish(result: DocumentPreviewResult) {
      if (answer) return;
      answer = result;
      port1.close();
      child.kill();
    }
    const stop = () => finish(cancelled);
    const failed = { kind: "error", message: "The document reader stopped." } as const;
    const timeout = setTimeout(
      () => finish({ kind: "error", message: "Preview took more than 15 seconds." }),
      15000,
    );
    signal.addEventListener("abort", stop, { once: true });
    child.once("error", () => finish(failed));
    child.once("exit", () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
      port1.close();
      resolve(answer ?? failed);
    });
    port1.once("message", ({ data }) => {
      const result = OfficePreview.safeParse(data);
      finish(result.success ? result.data : failed);
    });
    port1.start();
    child.once("spawn", () => {
      if (answer) {
        child.kill();
        return;
      }
      try {
        child.postMessage(null, [port2]);
        port1.postMessage({ format, bytes });
      } catch {
        finish(failed);
      }
    });
  });
}

// Queue before the file read so opening a canvas of several documents holds
// at most two input buffers and two short-lived Office readers at once.
export function documentPreviews<Sender>() {
  const requests = new Map<
    string,
    { sender: Sender; workspaceId: string; abort: AbortController }
  >();
  const slots = [Promise.resolve(), Promise.resolve()];
  let nextSlot = 0;
  return async (
    sender: Sender,
    input: z.infer<typeof ReadDocumentPreviewPayload>,
    workspaceSignal: AbortSignal | undefined,
    read: (path: string) => Promise<Buffer>,
  ): Promise<DocumentPreviewResult> => {
    const { requestId, workspaceId } = input;
    const previous = requests.get(requestId);
    if ("cancel" in input) {
      if (previous?.sender === sender && previous.workspaceId === workspaceId)
        previous.abort.abort();
      return cancelled;
    }
    if (previous) throw new Error("Preview already running.");
    const path = input.relativePath;
    const format = extname(path).toLowerCase().slice(1);
    const pictureType = input.picture ? mediaTypeForExtension(path) : null;
    if (pictureType !== null) {
      if (!format || !pictureType.startsWith("image/"))
        throw new Error("Choose a supported picture to include in the export.");
    } else if (!["doc", "docx", "xls", "xlsx", "pptx", "pdf"].includes(format))
      throw new Error("This file type has no document preview.");
    const abort = new AbortController();
    requests.set(requestId, { sender, workspaceId, abort });
    const signal = workspaceSignal
      ? AbortSignal.any([workspaceSignal, abort.signal])
      : abort.signal;
    const index = nextSlot++ % slots.length;
    const waiting = slots[index];
    const slot = Promise.withResolvers<void>();
    slots[index] = slot.promise;
    try {
      await waiting;
      if (signal.aborted) return cancelled;
      const bytes = await read(path).catch((error: unknown) => {
        const size =
          error instanceof Error && /^Asset too large to serve \((\d+) bytes\)/.exec(error.message);
        if (size) throw new Error(`Preview allows 64 MiB. This file has ${size[1]} bytes.`);
        throw error;
      });
      if (signal.aborted) return cancelled;
      if (bytes.length > WORKSPACE_ASSET_MAX_BYTES)
        throw new Error(`Preview allows 64 MiB. This file has ${bytes.length} bytes.`);
      if (pictureType !== null)
        return { kind: "picture", mediaType: pictureType, bytes: new Uint8Array(bytes) };
      if (format === "pdf") {
        if (!bytes.subarray(0, 1024).includes("%PDF-"))
          return { kind: "error", message: "This file does not contain a readable PDF." };
        return { kind: "pdf", bytes: new Uint8Array(bytes) };
      }
      return await parseOffice(format, bytes, signal);
    } finally {
      requests.delete(requestId);
      slot.resolve();
    }
  };
}
