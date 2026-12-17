import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Session } from "electron";
import { BLOCK_WEBRTC_SCRIPT } from "./blockWebRtc";
import { trackInternalLoopbackServer } from "./internalLoopbackPorts";

export const VISUAL_PREVIEW_LIMITS = { file: 2 * 1024 * 1024, inline: 512 * 1024 } as const;
export const VISUAL_PREVIEW_TOKEN_CAP = 64;
export type VisualPreviewKind = keyof typeof VISUAL_PREVIEW_LIMITS;

export const VISUAL_PREVIEW_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
} as const;

const TOKEN_PATH = /^\/v\/([0-9a-f]{64})$/;

// The page as served: a frame preload never reaches a sandboxed child frame,
// so a small page blocks WebRTC first, then replaces its own document with
// the snapshot once parsed. The window and its blocked constructors carry
// over; the snapshot parses untouched, keeping its mode and attributes.
export function visualFramePage(html: string): string {
  // document.write bypasses the UTF-8 byte decoder, so an unstripped leading
  // BOM would be tokenized as text before <!doctype> and force quirks mode.
  const body = html.startsWith("\uFEFF") ? html.slice(1) : html;
  const snapshot = JSON.stringify(body).replaceAll("<", "\\u003c");
  return `<!doctype html><script>${BLOCK_WEBRTC_SCRIPT}
addEventListener("DOMContentLoaded", () => { document.open(); document.write(${snapshot}); document.close(); }, { once: true });</script>`;
}
type Entry = { senderId: number; workspaceId: string; html: string };
export type VisualFrameNavigation = "admit" | "deny" | "not-visual";

// Serves HTML a renderer already holds, one unguessable URL per snapshot, to
// sandboxed frames in that renderer only. Entries are kept least recently
// opened first.
export function createVisualPreviewHost() {
  const entries = new Map<string, Entry>();
  let server: Server | undefined;
  let listening: Promise<string> | undefined;
  let origin: string | undefined;

  const respond = (request: IncomingMessage, response: ServerResponse) => {
    const token = TOKEN_PATH.exec(request.url ?? "")?.[1];
    const entry = token === undefined ? undefined : entries.get(token);
    if (request.headers.host !== origin?.slice("http://".length)) {
      response.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("Forbidden");
    } else if (request.method !== "GET" || !entry) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
    } else {
      response.writeHead(200, VISUAL_PREVIEW_HEADERS).end(visualFramePage(entry.html));
    }
  };

  const start = () =>
    (listening ??= new Promise<string>((resolve, reject) => {
      const created = trackInternalLoopbackServer(createServer(respond));
      created.once("error", (error) => {
        listening = undefined;
        reject(error);
      });
      created.listen(0, "127.0.0.1", () => {
        server = created;
        origin = `http://127.0.0.1:${(created.address() as AddressInfo).port}`;
        resolve(origin);
      });
    }));

  const isVisualUrl = (url: string | undefined) =>
    origin !== undefined && url !== undefined && url.startsWith(`${origin}/`);

  return {
    async open(input: {
      senderId: number;
      workspaceId: string;
      kind: VisualPreviewKind;
      html: string;
    }): Promise<{ token: string; url: string }> {
      const bytes = Buffer.byteLength(input.html, "utf8");
      const limit = VISUAL_PREVIEW_LIMITS[input.kind];
      if (bytes > limit)
        throw new Error(
          `This preview is ${Math.ceil(bytes / 1024)} KiB. dohc previews up to ${limit / 1024} KiB.`,
        );
      const served = await start();
      const token = randomBytes(32).toString("hex");
      entries.set(token, {
        senderId: input.senderId,
        workspaceId: input.workspaceId,
        html: input.html,
      });
      for (const oldest of entries.keys()) {
        if (entries.size <= VISUAL_PREVIEW_TOKEN_CAP) break;
        entries.delete(oldest);
      }
      return { token, url: `${served}/v/${token}` };
    },
    close(senderId: number, workspaceId: string, token: string): void {
      const entry = entries.get(token);
      if (entry?.senderId === senderId && entry.workspaceId === workspaceId) entries.delete(token);
    },
    revokeSender(senderId: number): void {
      for (const [token, entry] of entries) if (entry.senderId === senderId) entries.delete(token);
    },
    // A visual frame loads its own entry URL once and goes nowhere after. Its
    // parent must be the renderer that opened the token.
    frameNavigation(input: {
      senderId: number;
      url: string;
      frameUrl: string | undefined;
      parentIsMainFrame: boolean;
    }): VisualFrameNavigation {
      if (isVisualUrl(input.frameUrl)) return "deny";
      if (!isVisualUrl(input.url)) return "not-visual";
      const token = TOKEN_PATH.exec(new URL(input.url).pathname)?.[1];
      const entry = token === undefined ? undefined : entries.get(token);
      return input.parentIsMainFrame && entry?.senderId === input.senderId ? "admit" : "deny";
    },
    isVisualUrl,
    async stop(): Promise<void> {
      entries.clear();
      const closing = server;
      server = undefined;
      listening = undefined;
      origin = undefined;
      if (!closing) return;
      closing.closeAllConnections();
      await new Promise<void>((resolve) => closing.close(() => resolve()));
    },
  };
}

export type VisualPreviewHost = ReturnType<typeof createVisualPreviewHost>;
export const visualPreviewHost = createVisualPreviewHost();

// The window's session grants its top frame by default. A frame inside it, a
// visual frame or an app preview, is granted nothing: a check from a
// cross-origin frame carries no URL to tell them apart.
export function denyVisualPermissions(
  session: Pick<Session, "setPermissionRequestHandler" | "setPermissionCheckHandler">,
  host: Pick<VisualPreviewHost, "isVisualUrl">,
): void {
  const grants = (details: { isMainFrame: boolean; requestingUrl?: string }) =>
    details.isMainFrame && !host.isVisualUrl(details.requestingUrl);
  session.setPermissionRequestHandler((_contents, _permission, callback, details) =>
    callback(grants(details)),
  );
  session.setPermissionCheckHandler((_contents, _permission, _origin, details) => grants(details));
}
