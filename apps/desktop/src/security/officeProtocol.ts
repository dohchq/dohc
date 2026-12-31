import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const OFFICE_SCHEME = "dohc-office";
const host = /^dohc-office:\/\/[a-f0-9-]{36}\/index\.html$/;
const types = new Map([
  ["html", "text/html; charset=utf-8"],
  ["js", "text/javascript"],
  ["mjs", "text/javascript"],
  ["css", "text/css"],
  ["wasm", "application/wasm"],
  ["zst", "application/octet-stream"],
]);

// Each instance has a distinct origin, so the editor can run module workers
// but has no access to the desktop frame or any other open document.
export function officeNavigation(url: string, current: string | undefined, directChild: boolean) {
  if (current?.startsWith(OFFICE_SCHEME + ":")) return false;
  if (!url.startsWith(OFFICE_SCHEME + ":")) return undefined;
  return directChild && host.test(url);
}

const policy =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' blob: data:; connect-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'";

// Only static application assets are served. User bytes travel over a private
// port and never become a URL or a response from this origin.
export function officeAssets(directory: string) {
  return async (request: Request) => {
    const { pathname, hostname } = new URL(request.url);
    const type = types.get(pathname.split(".").at(-1)!);
    if (
      request.method !== "GET" ||
      !type ||
      !/^[a-f0-9-]{36}$/.test(hostname) ||
      !(
        pathname === "/index.html" ||
        /^\/(dist|assets)\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)+$/.test(pathname)
      )
    )
      return new Response(null, { status: 404 });
    const bytes = await readFile(join(directory, pathname)).catch(() => null);
    if (!bytes) return new Response(null, { status: 404 });
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": type,
        "Content-Security-Policy":
          pathname === "/index.html"
            ? policy + "; sandbox allow-scripts allow-same-origin"
            : policy,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  };
}
