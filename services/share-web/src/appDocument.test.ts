import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import {
  APP_BUNDLE_CONTENT_TYPES,
  createAppDocument,
  type AppDocumentFile,
  type AppPage,
} from "@dohc/app-browser/document";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (
    html: string,
    options?: {
      runScripts: "dangerously";
      url?: string;
      beforeParse?: (window: Window & typeof globalThis) => void;
    },
  ) => {
    window: Window & typeof globalThis & { value?: string; log?: string[] };
  };
};

const limits = { maxBundleBytes: 4096, maxDocumentBytes: 8192 };
function file(path: string, text: string): AppDocumentFile {
  const bytes = Buffer.from(text);
  return {
    path,
    bytes,
    byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    contentType: APP_BUNDLE_CONTENT_TYPES[path] ?? "text/css; charset=utf-8",
  };
}

describe("compiled app document", () => {
  it("pins loader and exact script text, preserving UTF-8 and original line endings", () => {
    const original = 'window.value="😀";\r\nwindow.ready=true;\r';
    const output = createAppDocument([file("bundle.js", original)], limits);
    const dom = new JSDOM(output.html, { runScripts: "dangerously" });
    const scripts = [...dom.window.document.querySelectorAll("script")];
    expect(scripts).toHaveLength(3);
    expect(scripts[2]!.textContent).toBe(original);
    for (const node of scripts) {
      const source = `'sha256-${createHash("sha256").update(node.textContent!).digest("base64")}'`;
      expect(output.scriptSources).toContain(source);
      expect(
        dom.window.document.querySelector("meta[http-equiv]")!.getAttribute("content"),
      ).toContain(source);
    }
    expect(dom.window.value).toBe("😀");
    expect(output.byteLength).toBe(Buffer.byteLength(output.html));
    dom.window.close();
  });

  it.each([
    '</script><script src="https://evil.test/a.js">',
    "</ScRiPt\n>",
    "<!--<script>",
    "</style><img src=x>",
  ])("keeps HTML syntax inside source text: %s", (attack) => {
    const output = createAppDocument(
      [
        file("bundle.js", `window.value=${JSON.stringify(attack)}`),
        file("bundle.css", `/*${attack}*/`),
      ],
      limits,
    );
    const dom = new JSDOM(output.html, { runScripts: "dangerously" });
    expect(dom.window.value).toBe(attack);
    expect(dom.window.document.querySelectorAll("script[src],img")).toHaveLength(0);
    expect([...dom.window.document.querySelectorAll("style")].at(-1)!.textContent).toBe(
      `/*${attack}*/`,
    );
    dom.window.close();
  });

  it("writes a bundle that HTML keeps as written straight into the document", () => {
    const script = 'window.value=getComputedStyle(document.body).color+"😀";\nwindow.ready=true;';
    const css = "body{color:rgb(1, 2, 3)}";
    const output = createAppDocument([file("bundle.js", script), file("bundle.css", css)], limits);
    expect(output.html).toContain(`<style>${css}</style>`);
    expect(output.html).toContain(`<script>${script}</script>`);
    expect(output.html).not.toContain("createElement");
    const dom = new JSDOM(output.html, { runScripts: "dangerously" });
    const scripts = [...dom.window.document.querySelectorAll("script")];
    expect(scripts.map((node) => node.textContent)).toEqual([expect.any(String), script]);
    const hashes = scripts.map(
      (node) => `'sha256-${createHash("sha256").update(node.textContent!).digest("base64")}'`,
    );
    expect(output.scriptSources).toEqual(hashes);
    expect(dom.window.value).toBe("rgb(1, 2, 3)😀");
    dom.window.close();
  });

  it.each([
    ["a carriage return", "window.value='a';\rwindow.ready=true;", ""],
    ["a Windows line ending", "window.value='a';\r\nwindow.ready=true;", ""],
    ["a NUL", "window.value='a\0';", ""],
    ["a closing style tag in any case", "window.value='a';", "/*</STYLE >*/b{}"],
  ])("loads a bundle with %s from data, keeping every character", (_name, script, css) => {
    const output = createAppDocument(
      [file("bundle.js", script), ...(css ? [file("bundle.css", css)] : [])],
      limits,
    );
    expect(output.html).not.toContain(`<script>${script}</script>`);
    const dom = new JSDOM(output.html, { runScripts: "dangerously" });
    const scripts = [...dom.window.document.querySelectorAll("script")];
    expect(scripts).toHaveLength(3);
    expect(scripts[2]!.textContent).toBe(script);
    expect([...dom.window.document.querySelectorAll("style")].at(-1)!.textContent).toBe(css);
    expect(output.scriptSources).toContain(
      `'sha256-${createHash("sha256").update(script).digest("base64")}'`,
    );
    expect(dom.window.value).toBe(script.includes("\0") ? "a\0" : "a");
    dom.window.close();
  });

  it("tells the launch page an uncaught error left the app showing nothing, once, as one line", async () => {
    const run = async (script: string) => {
      const dom = new JSDOM(createAppDocument([file("bundle.js", script)], limits).html, {
        runScripts: "dangerously",
        // jsdom has no matchMedia, which the frame's color scheme report reads.
        beforeParse: (window) =>
          Object.assign(window, {
            matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
          }),
      });
      const posted: unknown[] = [];
      dom.window.addEventListener("message", (event) => posted.push(event.data));
      // The frame checks after the error's task; this turn comes after that check and its message.
      await new Promise((done) => dom.window.setTimeout(done, 0));
      await new Promise((done) => dom.window.setTimeout(done, 0));
      dom.window.close();
      return posted.filter((data) => (data as { kind?: string }).kind === "dohc-app-error");
    };
    expect(await run('throw new TypeError("trips is\\nundefined");')).toEqual([
      { kind: "dohc-app-error", message: "TypeError: trips is undefined" },
    ]);
    expect(
      await run('setTimeout(()=>{throw new Error("second");});throw new Error("first");'),
    ).toEqual([{ kind: "dohc-app-error", message: "Error: first" }]);
    // An app still showing something keeps running as it is.
    expect(
      await run('document.getElementById("root").textContent="Trips";throw new Error("later");'),
    ).toEqual([]);
  });

  it("refuses altered bytes, active asset names, duplicates, and missing scripts", () => {
    const altered = file("bundle.js", "console.log(1)");
    altered.bytes[0] = 0;
    for (const inventory of [
      [altered],
      [file("../bundle.js", "")],
      [file("bundle.js", ""), file("bundle.js", "")],
      [file("bundle.css", "")],
    ]) {
      expect(() => createAppDocument(inventory, limits)).toThrow();
    }
  });

  it("rejects invalid UTF-8 rather than executing replacement text", () => {
    const input = file("bundle.js", "");
    input.bytes = Uint8Array.from([0xff]);
    input.byteLength = 1;
    input.sha256 = createHash("sha256").update(input.bytes).digest("hex");
    expect(() => createAppDocument([input], limits)).toThrow();
  });

  describe("page record", () => {
    const scripts = [
      "window.log = ['head:' + !!document.body];",
      "log.push('box:' + document.currentScript.parentElement.id + ':' + !!document.getElementById('after'));",
      "throw new Error('stops only itself');",
      "log.push('last:' + !!document.getElementById('after'));",
    ];
    const page = (overrides: Partial<AppPage> = {}): AppPage => ({
      htmlAttributes: [
        ["lang", "fr"],
        ["data-note", 'a "quoted" & value'],
      ],
      head: `<title>Trip</title><script>${scripts[0]}</script>`,
      body: `<body class="trip"><main id="box"><script>${scripts[1]}</script><p id="after">After</p></main><script>${scripts[2]}</script><!-- end --><script>${scripts[3]}</script></body>`,
      scripts,
      ...overrides,
    });
    const build = (value: unknown, bundle = "window.registry = true;") =>
      createAppDocument([file("bundle.js", bundle), file("page.json", JSON.stringify(value))], {
        maxBundleBytes: 1_000_000,
        maxDocumentBytes: 10_000_000,
      });

    it("lets the browser parse the page after the policy and bundle.js, pinning every script by hash", () => {
      const output = build(page());
      expect(output.html).toMatch(
        /^<!doctype html><html lang="fr" data-note="a &quot;quoted&quot; &amp; value"><head><meta charset="utf-8">.*<meta http-equiv="Content-Security-Policy" content="[^"]*"><style>@layer properties,dohc-frame,theme,base,dohc-kit,components,utilities;@layer dohc-frame\{[^<]*<\/style><script>\{let sent=false;[^<]*<\/script><script>window\.registry = true;<\/script><title>Trip<\/title>/,
      );
      const dom = new JSDOM(output.html, { runScripts: "dangerously" });
      expect(dom.window.document.documentElement.getAttribute("data-note")).toBe(
        'a "quoted" & value',
      );
      expect(dom.window.document.title).toBe("Trip");
      expect(dom.window.document.body.className).toBe("trip");
      expect(dom.window.log).toEqual(["head:false", "box:box:false", "last:true"]);
      for (const text of [...scripts, "window.registry = true;"])
        expect(output.scriptSources).toContain(
          `'sha256-${createHash("sha256").update(text).digest("base64")}'`,
        );
      expect(output.scriptSources).toHaveLength(6);
      dom.window.close();
    });

    it.each(["var a = '</script>';", "var a = '<!--<script>';"])(
      "refuses a page whose bundle.js would end its own <script> early: %s",
      (bundle) => {
        expect(() => build(page(), bundle)).toThrow("Invalid app page.");
      },
    );
  });
});
