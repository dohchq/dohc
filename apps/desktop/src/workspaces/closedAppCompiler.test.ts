import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachAppCollectionBroker } from "@dohc/app-browser/broker";
import { createAppDocument, type AppPage } from "@dohc/app-browser/document";
import { compileClosedApp } from "./closedAppCompiler";

const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const file = (path: string, source: string) => {
  const bytes = new TextEncoder().encode(source);
  return { path, bytes, sha256: hash(bytes) };
};
const bounds = { maxInputFiles: 8, maxInputBytes: 100_000, maxOutputBytes: 100_000 };
afterEach(() => vi.unstubAllEnvs());

describe("closed app compiler", () => {
  it("drops whitespace and comments but keeps names, so a running app's stack still reads", async () => {
    const result = await compileClosedApp({
      entryPath: "main.ts",
      bounds,
      inputs: [
        file(
          "main.ts",
          "function sumTotals(rows: number[]) {\n  // Add the rows.\n  return rows.reduce((total, row) => total + row, 0);\n}\nglobalThis.total = sumTotals([1, 2]);",
        ),
      ],
    });
    expect(new TextDecoder().decode(result.files[0]!.bytes)).toBe(
      "(()=>{function sumTotals(rows){return rows.reduce((total,row)=>total+row,0)}globalThis.total=sumTotals([1,2]);})();\n",
    );
  });

  it("bundles ordinary React TSX, dohc/app, dohc/ui, dohc/charts, CSS and an asset using the pinned built-in kit", async () => {
    const require = createRequire(import.meta.url);
    const result = await compileClosedApp({
      entryPath: "main.tsx",
      bounds: { maxInputFiles: 32, maxInputBytes: 5_000_000, maxOutputBytes: 5_000_000 },
      inputs: [
        file(
          "main.tsx",
          `import { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import { AppProvider } from 'dohc/app';
        import { AppShell, Button, StatCard } from 'dohc/ui';
        import { Sparkline } from 'dohc/charts';
        import './style.css';
        import picture from './trip.png';
        function Poll() {
          const [count, setCount] = useState(0);
          return (
            <AppProvider>
              <AppShell>
                <StatCard label="Votes" value={count} footer={<Sparkline values={[1, 3, 2, count + 2]} />} />
                <Button onClick={() => setCount(count + 1)}><img src={picture}/>Votes: {count}</Button>
              </AppShell>
            </AppProvider>
          );
        }
        const root = createRoot(document.getElementById('root')!); root.render(<Poll/>);
        globalThis.unmountPoll = () => root.unmount();`,
        ),
        file("style.css", "button { color: blue }"),
        {
          path: "trip.png",
          bytes: Uint8Array.from([137, 80, 78, 71]),
          sha256: hash(Uint8Array.from([137, 80, 78, 71])),
        },
      ],
    });
    expect(result.compiler.recipe).toBe("dohc-closed-app-v6");
    expect(result.compiler.version).toMatch(/^0\.28\.1\+kit-[0-9a-f]{64}$/);
    expect(result.dependencyLock.map((input) => input.path)).toEqual([
      "main.tsx",
      "style.css",
      "trip.png",
    ]);
    expect(result.files.map((output) => output.path)).toEqual(["bundle.css", "bundle.js"]);
    const bundleCss = new TextDecoder().decode(result.files[0]!.bytes);
    expect(bundleCss).toContain("--kit-bg");
    const calloutAt = bundleCss.indexOf(".kit-callout");
    expect(calloutAt).toBeGreaterThanOrEqual(0);
    for (const tone of [".kit-tone-success", ".kit-tone-warning", ".kit-tone-danger"]) {
      expect(bundleCss.indexOf(tone)).toBeGreaterThan(calloutAt);
    }
    const { JSDOM } = require("jsdom") as {
      JSDOM: new (
        html: string,
        options: { runScripts: "outside-only" },
      ) => {
        window: Window & typeof globalThis & { unmountPoll?: () => void };
      };
    };
    const dom = new JSDOM('<div id="root"></div>', { runScripts: "outside-only" });
    try {
      // Executes a trusted test fixture to prove bundle compatibility, not runtime isolation.
      dom.window.eval(
        new TextDecoder().decode(result.files.find((output) => output.path === "bundle.js")!.bytes),
      );
      await vi.waitFor(() =>
        expect(dom.window.document.querySelector("button")?.textContent).toBe("Votes: 0"),
      );
      expect(dom.window.document.querySelector("img")?.src).toMatch(/^data:image\/png/);
      expect(dom.window.document.querySelector("svg[aria-label='Sparkline']")).not.toBeNull();
      dom.window.document.querySelector("button")!.click();
      await vi.waitFor(() =>
        expect(dom.window.document.querySelector("button")?.textContent).toBe("Votes: 1"),
      );
    } finally {
      dom.window.unmountPoll?.();
      dom.window.close();
    }
  });

  it("forwards valid dataset aliases through attachAppCollectionBroker and rejects invalid or reserved aliases", async () => {
    const forwarded: Array<Record<string, unknown>> = [];
    let port: MessagePort | undefined;
    const listeners = new Map<string, Array<() => void>>();
    const frame = {
      addEventListener(type: string, cb: () => void) {
        const list = listeners.get(type) ?? [];
        list.push(cb);
        listeners.set(type, list);
      },
      contentWindow: {
        postMessage(_message: unknown, _target: string, transfer: MessagePort[]) {
          port = transfer[0];
        },
      },
    } as unknown as HTMLIFrameElement;
    const controller = new AbortController();
    attachAppCollectionBroker(
      frame,
      async (body) => {
        forwarded.push(body as Record<string, unknown>);
        if ((body as { op?: string }).op === "backend.file") {
          const meta = {
            fileId: "file_0123456789abcdef",
            name: "a.txt",
            contentType: "text/plain",
            byteLength: 1,
            sha256: "a".repeat(64),
          };
          return new Response(new Uint8Array([97]), {
            headers: {
              "content-type": "application/octet-stream",
              "x-dohc-app-file": encodeURIComponent(JSON.stringify(meta)),
            },
          });
        }
        return Response.json({ ok: true });
      },
      controller.signal,
    );
    for (const cb of listeners.get("load") ?? []) cb();
    const ask = (payload: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const onMsg = (event: MessageEvent) => {
          port!.removeEventListener("message", onMsg);
          resolve(event.data as Record<string, unknown>);
        };
        port!.addEventListener("message", onMsg);
        port!.start();
        port!.postMessage(payload);
      });
    try {
      expect(
        await ask({
          id: "req-1",
          op: "backend.invoke",
          dataset: "expenses",
          operation: "list",
          input: {},
          idempotencyKey: "k1",
        }),
      ).toEqual({ id: "req-1", ok: true, value: { ok: true } });
      expect(
        await ask({
          id: "req-2",
          op: "backend.upload",
          dataset: "workouts",
          name: "a.txt",
          contentType: "text/plain",
          bytes: new Uint8Array([97]).buffer,
          idempotencyKey: "k2",
        }),
      ).toEqual({ id: "req-2", ok: true, value: { ok: true } });
      expect(
        await ask({
          id: "req-3",
          op: "backend.file",
          dataset: "expenses",
          fileId: "file_1",
          operation: "read",
          input: {},
        }),
      ).toMatchObject({ id: "req-3", ok: true });
      expect(
        await ask({
          id: "req-4",
          op: "backend.attempt",
          dataset: "workouts",
          operation: "log",
          request: { action: "get" },
        }),
      ).toEqual({ id: "req-4", ok: true, value: { ok: true } });
      expect(forwarded.map((entry) => [entry.op, entry.dataset])).toEqual([
        ["backend.invoke", "expenses"],
        ["backend.upload", "workouts"],
        ["backend.file", "expenses"],
        ["backend.attempt", "workouts"],
      ]);

      for (const bad of ["BadAlias", "prototype", "constructor", ""]) {
        expect(
          await ask({
            id: `bad-${bad || "empty"}`,
            op: "backend.invoke",
            dataset: bad,
            operation: "list",
            input: {},
            idempotencyKey: "k-bad",
          }),
        ).toEqual({ id: `bad-${bad || "empty"}`, ok: false, status: 400 });
      }
      expect(forwarded).toHaveLength(4);
    } finally {
      controller.abort();
    }
  });

  it("refuses missing and escaping package targets, transitive imports, and invalid or oversized maps", async () => {
    const main = file("main.ts", "import 'trip'");
    for (const target of ["missing.js", "../private.js"]) {
      await expect(
        compileClosedApp({
          entryPath: "main.ts",
          inputs: [main],
          packageMap: { trip: target },
          bounds,
        }),
      ).rejects.toThrow();
    }
    await expect(
      compileClosedApp({
        entryPath: "main.ts",
        inputs: [main, file("deps/trip.js", "import 'unmapped-pkg';")],
        packageMap: { trip: "deps/trip.js" },
        bounds,
      }),
    ).rejects.toThrow();
    await expect(
      compileClosedApp({
        entryPath: "main.ts",
        inputs: [main, file("deps/trip.js", "import '../private.js';")],
        packageMap: { trip: "deps/trip.js" },
        bounds,
      }),
    ).rejects.toThrow();
    for (const specifier of ["node:fs"]) {
      await expect(
        compileClosedApp({
          entryPath: "main.ts",
          inputs: [main],
          packageMap: { [specifier]: "main.ts" },
          bounds,
        }),
      ).rejects.toThrow();
    }
    await expect(
      compileClosedApp({
        entryPath: "main.ts",
        inputs: [main],
        packageMap: Object.fromEntries(
          Array.from({ length: 9 }, (_, i) => [`trip${i}`, "main.ts"]),
        ),
        bounds,
      }),
    ).rejects.toThrow(/bound/);
  });

  it.each(["console.log(import.meta.url)"])(
    "refuses runtime module resolution in %s",
    async (source) => {
      await expect(
        compileClosedApp({
          entryPath: "src/main.ts",
          inputs: [file("src/main.ts", source)],
          bounds,
        }),
      ).rejects.toThrow();
    },
  );

  describe("HTML page entry", () => {
    const page = (
      html: string,
      ...others: Array<{ path: string; bytes: Uint8Array; sha256: string }>
    ) =>
      compileClosedApp({
        entryPath: "site/index.html",
        bounds,
        inputs: [
          file("site/index.html", /^<!doctype/i.test(html) ? html : `<!doctype html>${html}`),
          ...others,
        ],
      });

    it("pins every script's hash in the page's security policy, and puts the policy before any page markup", async () => {
      const result = await page(
        '<html data-x="a&quot;b"><head><meta name="description" content="first"><script>window.one = 1;</script></head><body><script src="two.js"></script><template><script>window.three = 3;</script></template></body>',
        file("site/two.js", "window.two = 2;"),
      );
      const document = createAppDocument(result.files, {
        maxBundleBytes: 1_000_000,
        maxDocumentBytes: 10_000_000,
      });
      const pinned = (text: string) =>
        `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
      expect(document.scriptSources).toEqual(
        expect.arrayContaining([
          pinned("window.one = 1;"),
          pinned("window.two = 2;"),
          pinned("window.three = 3;"),
        ]),
      );
      expect(document.html).toMatch(
        /^<!doctype html><html data-x="a&quot;b"><head><meta charset="utf-8">.*<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ('sha256-[A-Za-z0-9+/=]+' ?)+;[^"]*"><style>[^<]*<\/style><script>/,
      );
      expect(document.html.indexOf("Content-Security-Policy")).toBeLessThan(
        document.html.indexOf('name="description"'),
      );
      expect(document.html).not.toMatch(/unsafe-inline'[^;]*script|strict-dynamic|unsafe-eval/);
    });

    it.each([
      [
        '<script src="https://cdn.example.test/app.js"></script>',
        "site/index.html loads https://cdn.example.test/app.js from outside the app. Save a copy in the app folder and link to that instead.",
      ],
    ])("refuses %s and names the file", async (html, message) => {
      await expect(
        page(
          html,
          file("site/app.js", "document.writeln('x')"),
          file("site/app.css", "p{}"),
          file("site/close.js", "var s = '</script>';"),
        ),
      ).rejects.toThrow(message);
    });

    it("refuses <!-- with <script> that minification joins from split constants", async () => {
      await expect(
        page(
          '<script type="module">const open = "<!-"; document.title = open + "-<script>";</script>',
        ),
      ).rejects.toThrow(
        'The module scripts in site/index.html contain <!-- together with <script>, which would end the page\'s script early. The compiler joins split strings, so build one at run time, for example ["<!-", "-"].join("").',
      );
      const joined = await page(
        '<script type="module">document.title = ["<!-", "-<script>"].join("");</script>',
      );
      expect(new TextDecoder().decode(joined.files[0]!.bytes)).toContain(
        '["<!-","-<script>"].join("")',
      );
    });
  });

  describe("stylesheet URLs", () => {
    const css = (source: string) =>
      compileClosedApp({
        entryPath: "app/main.ts",
        bounds,
        inputs: [
          file("app/main.ts", "import './css/style.css'"),
          file("app/css/style.css", source),
        ],
      });

    it.each([
      [
        "url(data:text/html,<b>x</b>)",
        "app/css/style.css embeds a data URL of type text/html. Use an image or a WOFF2 font instead.",
      ],
    ])("refuses %s and names the stylesheet", async (url, message) => {
      await expect(css(`.a { background: ${url} }`)).rejects.toThrow(message);
    });
  });

  describe("Tailwind CSS", () => {
    const tailwindBounds = { maxInputFiles: 8, maxInputBytes: 100_000, maxOutputBytes: 1_000_000 };
    const app = (css: string, ...others: Array<ReturnType<typeof file>>) =>
      compileClosedApp({
        entryPath: "app/main.tsx",
        bounds: tailwindBounds,
        inputs: [
          file(
            "app/main.tsx",
            `import "./style.css";\nglobalThis.view = <p className="p-4 text-red-500 hover:underline content-['*']">x</p>;`,
          ),
          file("app/style.css", css),
          ...others,
        ],
      });
    const css = (result: Awaited<ReturnType<typeof compileClosedApp>>) =>
      new TextDecoder().decode(result.files.find((output) => output.path === "bundle.css")!.bytes);

    it("builds only the utilities the app's files use, in Tailwind's layers, and locks what it read", async () => {
      const result = await app(
        `@import "tailwindcss";\n@import "./brand.css";\n.plain { color: blue }`,
        file(
          "app/brand.css",
          "@theme { --color-brand: #123456; }\n@utility glow { box-shadow: 0 0 4px var(--color-brand); }",
        ),
        file("app/data.json", `{ "tone": "bg-brand" }`),
      );
      const output = css(result);
      expect(output).toMatch(/@layer theme,base,components,utilities;/);
      expect(output).toMatch(/@layer utilities\{.*\.p-4\{/s);
      expect(output).toContain(".text-red-500{");
      expect(output).toContain(".bg-brand{");
      expect(output).toMatch(/\.content-\\\[\\'\\\*\\'\\\]\{/);
      expect(output).toMatch(/\.hover\\:underline:hover\{/);
      expect(output).not.toContain(".glow{");
      expect(output).toContain(".plain{color:#00f}");
      expect(result.dependencyLock.map((input) => input.path).sort()).toEqual([
        "app/brand.css",
        "app/data.json",
        "app/main.tsx",
        "app/style.css",
      ]);
    });

    it("leaves a stylesheet without Tailwind as written", async () => {
      const output = css(await app(".plain { color: blue }"));
      expect(output).toBe(".plain{color:#00f}\n");
    });

    it("puts every kit rule in dohc-kit, so app CSS and utilities restyle kit controls", async () => {
      const result = await compileClosedApp({
        entryPath: "main.tsx",
        bounds: { maxInputFiles: 8, maxInputBytes: 1_000_000, maxOutputBytes: 2_000_000 },
        inputs: [
          file("main.tsx", `import { Button } from "dohc/ui";\nglobalThis.kitButton = Button;`),
        ],
      });
      const output = css(result);
      const btnPrimary = output.search(/\.kit-btn-primary\s*\{/);
      expect(btnPrimary).toBeGreaterThan(0);
      const before = output.slice(0, btnPrimary);
      expect((before.match(/\{/g) ?? []).length - (before.match(/\}/g) ?? []).length).toBe(1);
      expect(
        before.match(/@layer [\w-]+\s*\{/g)?.every((layer) => layer.includes("dohc-kit")),
      ).toBe(true);
    });

    it.each([
      [`@import "tailwindcss";\n@plugin "./plugin.js";`, "app/style.css uses @plugin or @config."],
      [
        `@import "tailwindcss";\n@config "./tailwind.config.js";`,
        "app/style.css uses @plugin or @config.",
      ],
      [`@import "tailwindcss";\n@source inline("{0..9999}");`, "app/style.css uses @source."],
      [`@import "tailwindcss";\n@import "./part.css";`, "app/part.css uses @source."],
      [
        `@import "tailwindcss";\n@import "https://cdn.test/x.css";`,
        "app/style.css loads https://cdn.test/x.css from outside the app.",
      ],
      [
        `@import "tailwindcss";\n@import url(//cdn.test/x.css);`,
        "app/style.css loads //cdn.test/x.css from outside the app.",
      ],
      [
        `@import "tailwindcss";\n@import "../../secret.css";`,
        "app/style.css imports ../../secret.css, which is not a stylesheet in the app.",
      ],
      [
        `@import "tailwindcss";\n@import "./main.tsx";`,
        "app/style.css imports ./main.tsx, which is not a stylesheet in the app.",
      ],
      [
        `@import "tailwindcss";\n@import "./css/icons.css";`,
        "app/css/icons.css links to a file with url() and is imported from another folder. Move it into app/.",
      ],
      [
        `@import "tailwindcss";\n@import url("./part.css");`,
        `app/style.css imports ./part.css with url(), which Tailwind doesn't read. Write @import "./part.css"; instead.`,
      ],
    ])("refuses %#: %s", async (source, message) => {
      await expect(
        app(
          source,
          file("app/part.css", `@source "../../";`),
          file("app/css/icons.css", ".i { background: url(./i.png) }"),
        ),
      ).rejects.toThrow(message);
    });

    it("builds a Tailwind import only outside comments, lets no string hide a rule, and keeps non-UTF-8 CSS", async () => {
      expect(css(await app(`/* @import "tailwindcss"; */\n.plain { color: blue }`))).toBe(
        ".plain{color:#00f}\n",
      );
      expect(
        css(await app(`.a { content: "/*"; }\n@import "tailwindcss";\n.b { content: "*/"; }`)),
      ).toContain(".p-4{");
      expect(
        css(await app(`@import "tailwindcss";\n.a { content: "@import 'https://x.test/y.css'"; }`)),
      ).toContain(".p-4{");
      await expect(
        app(
          `@import "tailwindcss";\n.a { content: "/*"; }\n@source inline("p-[{1..5}px]");\n.b { content: "*/"; }`,
        ),
      ).rejects.toThrow("app/style.css uses @source.");
      await expect(
        app(
          `@import "tailwindcss/utilities";\n.a { content: "/*"; }\n@import "https://evil.test/x.css";\n.b { content: "*/"; }`,
        ),
      ).rejects.toThrow("app/style.css loads https://evil.test/x.css from outside the app.");
      const latin1 = Uint8Array.from([...Buffer.from(".a{content:'"), 0xe9, ...Buffer.from("'}")]);
      const result = await compileClosedApp({
        entryPath: "app/main.ts",
        bounds,
        inputs: [
          file("app/main.ts", "import './style.css'"),
          { path: "app/style.css", bytes: latin1, sha256: hash(latin1) },
        ],
      });
      expect(result.files.map((output) => output.path)).toContain("bundle.css");
      const partial = await app(`@import "tailwindcss";\n@import "./latin1.css";`, {
        path: "app/latin1.css",
        bytes: latin1,
        sha256: hash(latin1),
      });
      expect(css(partial)).toContain(".p-4{");
    });

    it("builds a page's inline style from the page's own class names", async () => {
      const result = await compileClosedApp({
        entryPath: "site/index.html",
        bounds: tailwindBounds,
        inputs: [
          file(
            "site/index.html",
            `<!doctype html><style>@import "tailwindcss/theme";@import "tailwindcss/utilities";</style><p class="mt-2 font-bold">x</p>`,
          ),
        ],
      });
      const page = JSON.parse(
        new TextDecoder().decode(result.files.find((output) => output.path === "page.json")!.bytes),
      ) as AppPage;
      const styles = page.head;
      expect(styles).toContain(".mt-2{");
      expect(styles).toContain(".font-bold{");
      expect(styles).not.toContain("box-sizing:border-box;border:0 solid");

      const png = (path: string) => {
        const bytes = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
          "base64",
        );
        return { path, bytes: Uint8Array.from(bytes), sha256: hash(bytes) };
      };
      const based = (style: string) =>
        compileClosedApp({
          entryPath: "site/index.html",
          bounds: tailwindBounds,
          inputs: [
            file(
              "site/index.html",
              `<!doctype html><base href="parts/"><style>@import "tailwindcss/utilities";${style}</style><p class="mt-2">x</p>`,
            ),
            file("site/parts/brand.css", ".brand { background: url(./logo.png) }"),
            png("site/parts/logo.png"),
            file("site/parts/css/icons.css", ".i { background: url(./i.png) }"),
          ],
        });
      expect(
        (await based(`@import "./brand.css";`)).dependencyLock.map((input) => input.path),
      ).toContain("site/parts/brand.css");
      await expect(based(`@source "../";`)).rejects.toThrow("site/index.html uses @source.");
      await expect(based(`@import "./css/icons.css";`)).rejects.toThrow(
        "site/parts/css/icons.css links to a file with url() and is imported from another folder. Move it into site/parts/.",
      );
    });
  });

  it("rejects configuration, unsupported types, mismatched digests and invalid bounds", async () => {
    const input = file("main.ts", "export {};");
    for (const path of ["tsconfig.json", "package.json", "raw.html", "inline.svg", "native.node"]) {
      await expect(
        compileClosedApp({ entryPath: "main.ts", inputs: [input, file(path, "{}")], bounds }),
      ).rejects.toThrow();
    }
    const changed = { ...input, bytes: Uint8Array.from(input.bytes) };
    changed.bytes[0]! ^= 1;
    await expect(
      compileClosedApp({ entryPath: "main.ts", inputs: [changed], bounds }),
    ).rejects.toThrow(/digest/);
    for (const changedBounds of [
      { ...bounds, maxInputFiles: 0 },
      { ...bounds, maxInputBytes: 1 },
      { ...bounds, maxOutputFileBytes: 0 },
    ]) {
      await expect(
        compileClosedApp({
          entryPath: "main.ts",
          inputs: [file("main.ts", "console.log(1)")],
          bounds: changedBounds,
        }),
      ).rejects.toThrow(/bound/);
    }
    await expect(
      compileClosedApp({
        entryPath: "main.ts",
        inputs: [file("main.ts", "console.log(1)")],
        bounds: { ...bounds, maxOutputBytes: 1 },
      }),
    ).rejects.toThrow(
      "The built app is 1 KB. A published app can be at most 1 KB. Remove files and dependencies the app does not use.",
    );
  });
});

describe("extensionless relative imports", () => {
  it("resolves unambiguous .tsx, .TSX, .ts, .jsx, .js, dotted stems, trailing-slash, and index files", async () => {
    const result = await compileClosedApp({
      entryPath: "app/main.tsx",
      bounds,
      inputs: [
        file(
          "app/main.tsx",
          'import { Badge } from "./Badge";\nimport { sum } from "./date.utils";\nimport { Card } from "./cards/";\nimport { Root } from "./";\nconsole.log(Badge, sum(1, 2), Card, Root);',
        ),
        file("app/Badge.TSX", 'export const Badge = "ok";'),
        file("app/date.utils.ts", "export const sum = (a: number, b: number) => a + b;"),
        file("app/cards/index.tsx", 'export const Card = "card";'),
        file("app/index.ts", 'export const Root = "root";'),
      ],
    });
    expect(result.dependencyLock.map((item) => item.path)).toEqual([
      "app/Badge.TSX",
      "app/cards/index.tsx",
      "app/date.utils.ts",
      "app/index.ts",
      "app/main.tsx",
    ]);
  });
});
