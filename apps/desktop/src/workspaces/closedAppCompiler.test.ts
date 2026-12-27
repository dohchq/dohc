import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { createAppDocument } from "@dohc/app-browser/document";
import { compileClosedApp } from "./closedAppCompiler";

const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const file = (path: string, source: string) => {
  const bytes = new TextEncoder().encode(source);
  return { path, bytes, sha256: hash(bytes) };
};
const bounds = { maxInputFiles: 8, maxInputBytes: 100_000, maxOutputBytes: 100_000 };

describe("closed app compiler", () => {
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

    it.each([
      [`@import "tailwindcss";\n@plugin "./plugin.js";`, "app/style.css uses @plugin or @config."],
      [
        `@import "tailwindcss";\n@import "../../secret.css";`,
        "app/style.css imports ../../secret.css, which is not a stylesheet in the app.",
      ],
    ])("refuses %#: %s", async (source, message) => {
      await expect(app(source)).rejects.toThrow(message);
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
  });

  it("resolves a parent base address without a trailing slash as a directory", async () => {
    const result = await compileClosedApp({
      entryPath: "pages/index.html",
      inputs: [
        file("pages/index.html", '<!doctype html><base href=".."><script src="main.js"></script>'),
        file("main.js", "console.log(1)"),
      ],
      bounds,
    });
    expect(result.dependencyLock.map((file) => file.path)).toContain("main.js");
  });

  it("rejects configuration, unsupported types, mismatched digests and invalid bounds", async () => {
    const input = file("main.ts", "export {};");
    for (const path of ["tsconfig.json", "native.node"]) {
      await expect(
        compileClosedApp({ entryPath: "main.ts", inputs: [input, file(path, "{}")], bounds }),
      ).rejects.toThrow();
    }
    const changed = { ...input, bytes: Uint8Array.from(input.bytes) };
    changed.bytes[0]! ^= 1;
    await expect(
      compileClosedApp({ entryPath: "main.ts", inputs: [changed], bounds }),
    ).rejects.toThrow(/digest/);
    await expect(
      compileClosedApp({
        entryPath: "main.ts",
        inputs: [file("main.ts", "console.log(1)")],
        bounds: { ...bounds, maxInputFiles: 0 },
      }),
    ).rejects.toThrow(/bound/);
    await expect(
      compileClosedApp({
        entryPath: "main.ts",
        inputs: [file("main.ts", "console.log(1)")],
        bounds: { ...bounds, maxOutputBytes: 1 },
      }),
    ).rejects.toThrow(
      /The built app is \d+ bytes\. A published app can be at most 1 byte\. Remove files and dependencies the app does not use\./,
    );
  });
});
