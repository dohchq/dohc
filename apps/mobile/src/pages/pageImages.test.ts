import { afterEach, describe, expect, it, vi } from "vitest";
import { createPageImages as createPageStore } from "../../editor/images";
import type { ViewState } from "../server/workspaceData";
import type { WorkspaceFile } from "../server/workspaceReads";
import {
  createPageImages,
  PAGE_IMAGE_BYTES,
  PAGE_IMAGES,
  resolvePageImage,
  type PageImageReply,
} from "./pageImages";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const GIF = new TextEncoder().encode("GIF89a\x01\x00\x01\x00");
const WEBP = new Uint8Array([82, 73, 70, 70, 4, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56]);
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
const HTML = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");

const files: readonly WorkspaceFile[] = [
  "docs/a.md",
  "docs/shot.png",
  "docs/img/photo.JPG",
  "docs/fake.png",
  "docs/logo.svg",
  "docs/report.pdf",
  "docs/png",
  "docs/x.constructor",
  "cover.webp",
  "other/anim.gif",
].map((path, index) => ({ path, objectId: `o${index}`, page: path.endsWith(".md") }));

const resolve = (src: string) => resolvePageImage(src, "docs/a.md", files);

describe("resolvePageImage", () => {
  it("finds a raster image the workspace lists, from the page's folder or the workspace's root", () => {
    expect(resolve("shot.png")).toBe("docs/shot.png");
    expect(resolve("./img/photo.JPG")).toBe("docs/img/photo.JPG");
    expect(resolve("../cover.webp")).toBe("cover.webp");
    expect(resolve("/other/anim.gif")).toBe("other/anim.gif");
    expect(resolve("shot.png?size=2#top")).toBe("docs/shot.png");
    expect(resolve("%73hot.png")).toBe("docs/shot.png");
  });

  it("refuses web addresses, other schemes, and paths outside the workspace", () => {
    for (const src of [
      "https://attacker.example/pixel.png",
      "//attacker.example/pixel.png",
      "javascript:alert(1)",
      "data:image/png;base64,iVBORw0KGgo=",
      "data:image/svg+xml,<svg/>",
      "file:///etc/passwd",
      "blob:null/1234",
      "../../cover.webp",
      "../../../etc/shot.png",
      "",
      "docs/",
      "shot.png\u0000",
    ])
      expect(resolve(src), src).toBeNull();
  });

  it("refuses SVG, other kinds, pages, and files the workspace doesn't list", () => {
    expect(resolve("logo.svg")).toBeNull();
    expect(resolve("report.pdf")).toBeNull();
    expect(resolve("png")).toBeNull();
    expect(resolve("x.constructor")).toBeNull();
    expect(resolve("a")).toBeNull();
    expect(resolve("a.md")).toBeNull();
    expect(resolve("missing.png")).toBeNull();
    expect(resolvePageImage("shot.png", "docs/a.md", null)).toBeNull();
  });
});

function harness(
  options: {
    list?: readonly WorkspaceFile[] | null;
    read?: (path: string) => Promise<string>;
  } = {},
) {
  const bytes: Record<string, Uint8Array> = {
    "docs/shot.png": PNG,
    "docs/img/photo.JPG": JPEG,
    "docs/fake.png": HTML,
    "cover.webp": WEBP,
    "other/anim.gif": GIF,
  };
  let list = options.list === undefined ? files : options.list;
  let stale = false;
  let open = true;
  let current = true;
  const replies: Array<{ mount: number; message: PageImageReply }> = [];
  const pending: Array<{ path: string; finish(): void }> = [];
  const refresh = vi.fn(async () => {
    list = files;
    stale = false;
  });
  const loader = createPageImages({
    path: "docs/a.md",
    data: {
      isOpen: () => open,
      state: <T>() => ({ value: list, stale }) as unknown as ViewState<T>,
      refresh,
    },
    isCurrent: () => current,
    read:
      options.read ??
      ((path) =>
        new Promise((done) =>
          pending.push({ path, finish: () => done(b64(bytes[path] ?? new Uint8Array())) }),
        )),
    reply: (mount, message) => replies.push({ mount, message }),
  });
  const settle = async () => {
    for (let round = 0; round < 10; round++) await Promise.resolve();
  };
  return {
    loader,
    replies,
    pending,
    refresh,
    settle,
    close: () => (open = false),
    signOut: () => (current = false),
  };
}

describe("createPageImages (app)", () => {
  it("takes a file's type from its name, and refuses bytes of another type", async () => {
    const h = harness({ read: async () => b64(GIF) });
    h.loader.ask(1, "t", "../cover.webp");
    h.loader.ask(1, "t", "/other/anim.gif");
    await h.settle();
    expect(
      h.replies.map(({ message }) => [
        message.src,
        message.base64 && "type" in message ? message.type : null,
      ]),
    ).toEqual([
      ["../cover.webp", null],
      ["/other/anim.gif", "image/gif"],
    ]);
  });

  it(`shows ${PAGE_IMAGES} images per page and answers null past them`, async () => {
    const h = harness({ read: async () => b64(PNG) });
    for (let index = 0; index < PAGE_IMAGES; index++) h.loader.ask(1, "t", "missing.png");
    h.loader.ask(1, "t", "shot.png");
    await h.settle();
    expect(h.replies.find(({ message }) => message.src === "shot.png")?.message).toEqual({
      token: "t",
      src: "shot.png",
      base64: null,
    });
    // A new web view starts its own count.
    h.loader.ask(2, "u", "shot.png");
    await h.settle();
    expect(h.replies.at(-1)?.message).toMatchObject({ token: "u", type: "image/png" });
  });

  it(`shows ${PAGE_IMAGE_BYTES / 1024 / 1024} MiB of images per page and answers null past them`, async () => {
    // Each file is half the budget, with its own type's signature.
    const half = (signature: Uint8Array) => {
      const bytes = new Uint8Array(PAGE_IMAGE_BYTES / 2);
      bytes.set(signature);
      return Buffer.from(bytes).toString("base64");
    };
    const read = vi.fn(async (path: string) =>
      half(path.endsWith(".webp") ? WEBP : path.endsWith(".JPG") ? JPEG : PNG),
    );
    const h = harness({ read });
    h.loader.ask(1, "t", "shot.png");
    await h.settle();
    h.loader.ask(1, "t", "../cover.webp");
    await h.settle();
    h.loader.ask(1, "t", "img/photo.JPG");
    await h.settle();
    expect(h.replies.map(({ message }) => [message.src, message.base64 !== null])).toEqual([
      ["shot.png", true],
      ["../cover.webp", true],
      ["img/photo.JPG", false],
    ]);
    // Once the budget is spent, the app downloads nothing more for the page.
    expect(read.mock.calls.map(([path]) => path)).toEqual(["docs/shot.png", "cover.webp"]);
  });

  it("answers nothing once closed, or once the workspace's store or the sign-in has gone", async () => {
    for (const end of ["close", "signOut"] as const) {
      const h = harness();
      h.loader.ask(1, "t", "shot.png");
      await h.settle();
      h[end]();
      h.pending[0]!.finish();
      await h.settle();
      expect(h.replies, end).toEqual([]);
    }
    const h = harness();
    h.loader.ask(1, "t", "shot.png");
    await h.settle();
    h.loader.close();
    h.pending[0]!.finish();
    await h.settle();
    expect(h.replies).toEqual([]);
  });
});

describe("createPageImages (page)", () => {
  const posted: Array<Record<string, unknown>> = [];
  const observed = new Set<Element>();
  let near: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void = () => {};
  vi.stubGlobal("window", {
    ReactNativeWebView: { postMessage: (raw: string) => posted.push(JSON.parse(raw)) },
  });
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: typeof near) {
        near = callback;
      }
      observe(target: Element) {
        observed.add(target);
      }
      unobserve(target: Element) {
        observed.delete(target);
      }
      disconnect() {
        observed.clear();
      }
    },
  );
  afterEach(() => {
    posted.splice(0);
    observed.clear();
  });

  const page = () => {
    const host: { __dohcImage?: (reply: unknown) => void } = {};
    const store = createPageStore({} as HTMLElement, host as Parameters<typeof createPageStore>[1]);
    const holder = () => ({}) as HTMLElement;
    const show = (target: Element) => near([{ target, isIntersecting: true }]);
    return { host, store, holder, show, token: () => posted[0]!.token as string };
  };

  it("refuses bytes that don't match a raster type, and a reply for another page", async () => {
    const { host, store, holder, show, token } = page();
    const loads = ["svg.png", "typed-svg.svg", "bad.png", "shot.png"].map((src) => {
      const at = holder();
      const loading = store.load(src, at);
      show(at);
      return loading;
    });
    host.__dohcImage?.({ token: token(), src: "svg.png", type: "image/png", base64: b64(SVG) });
    host.__dohcImage?.({
      token: token(),
      src: "typed-svg.svg",
      type: "image/svg+xml",
      base64: b64(SVG),
    });
    host.__dohcImage?.({
      token: token(),
      src: "bad.png",
      type: "image/png",
      base64: "not base64!",
    });
    host.__dohcImage?.({ token: "stale", src: "shot.png", type: "image/png", base64: b64(PNG) });
    expect(await loads[0]).toBeNull();
    expect(await loads[1]).toBeNull();
    expect(await loads[2]).toBeNull();
    let settled = false;
    void loads[3]!.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    store.revokeAll();
    expect(await loads[3]).toBeNull();
  });
});
