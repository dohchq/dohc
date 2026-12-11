// The page's images. The page can read no workspace file itself: when an image comes within a screen of the visible
// page, it asks the app for it by the `src` the page wrote, under a token made for this page, and the app answers with
// the file's type and bytes (src/pages/pageImages.ts). The page shows only a PNG, JPEG, GIF, or WebP whose bytes
// match its type, from an object URL of its own.
import { isSafeRasterImage } from "@dohc/security-contract/direct-messages";
import { fromBase64 } from "../src/pages/liveBridge";
import { post } from "./bridge";

interface ImageReply {
  readonly token?: unknown;
  readonly src?: unknown;
  readonly type?: unknown;
  readonly base64?: unknown;
}

function pageToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function createPageImages(
  scroller: HTMLElement,
  host = window as Window & { __dohcImage?: (reply: ImageReply) => void },
) {
  const token = pageToken();
  const loads = new Map<string, Promise<string | null>>();
  const waiting = new Map<string, (url: string | null) => void>();
  const asked = new Set<string>();
  const holders = new Map<Element, string>();
  const urls: string[] = [];
  const ask = (src: string) => {
    if (asked.has(src)) return;
    asked.add(src);
    post("image", { token, src });
  };
  const near = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const src = holders.get(entry.target);
        if (!entry.isIntersecting || src === undefined) continue;
        near.unobserve(entry.target);
        holders.delete(entry.target);
        ask(src);
      }
    },
    { root: scroller, rootMargin: "100% 0px" },
  );
  const objectUrl = (type: unknown, base64: unknown): string | null => {
    if (typeof type !== "string" || typeof base64 !== "string") return null;
    try {
      const bytes = fromBase64(base64);
      if (!isSafeRasterImage(type, bytes)) return null;
      const url = URL.createObjectURL(new Blob([bytes], { type }));
      urls.push(url);
      return url;
    } catch {
      return null;
    }
  };
  host.__dohcImage = (reply) => {
    if (reply?.token !== token || typeof reply.src !== "string") return;
    const done = waiting.get(reply.src);
    if (!done) return;
    waiting.delete(reply.src);
    done(objectUrl(reply.type, reply.base64));
  };
  return {
    /** The image's object URL once the app has sent it, or null when it can't be shown. Asks once per `src`. */
    load(src: string, holder: Element): Promise<string | null> {
      let loading = loads.get(src);
      if (!loading) {
        loading = new Promise((done) => waiting.set(src, done));
        loads.set(src, loading);
      }
      if (!asked.has(src)) {
        holders.set(holder, src);
        near.observe(holder);
      }
      return loading;
    },
    /** Frees every image this page made; the page shows none after. */
    revokeAll() {
      near.disconnect();
      holders.clear();
      for (const url of urls.splice(0)) URL.revokeObjectURL(url);
      for (const done of waiting.values()) done(null);
      waiting.clear();
      delete host.__dohcImage;
    },
  };
}
