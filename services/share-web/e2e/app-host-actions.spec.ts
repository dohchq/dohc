import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { compileClosedApp } from "../../../apps/desktop/src/workspaces/closedAppCompiler";
import { serveApp } from "./appHttps";

const sharedAppSource = `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { copyText, createAppClient, print } from "dohc/app";

const client = createAppClient();
const rows = Array.from({ length: 120 }, (_, i) => i + 1);

function SharedApp() {
  const [copyStatus, setCopyStatus] = useState("idle");
  const [printStatus, setPrintStatus] = useState("idle");
  const [refusal, setRefusal] = useState("idle");
  const [fullscreen, setFullscreen] = useState("idle");
  const [wall, setWall] = useState("idle");
  return (
    <div>
      <style>{\`
        body { margin: 0; font: 14px/24px sans-serif; }
        @media print { .no-print { display: none; } }
      \`}</style>
      <div className="no-print">
        <button id="copy-btn" type="button" onClick={async () => {
          await copyText("SHARED-CODE-4517");
          setCopyStatus("copied");
        }}>Copy</button>
        <button id="print-btn" type="button" onClick={async () => {
          await print();
          setPrintStatus("printed");
        }}>Print</button>
        <button id="refuse-btn" type="button" onClick={async () => {
          try {
            await client.invoke("register", {}, "seat-1");
            setRefusal("unexpected-ok");
          } catch (err: any) {
            setRefusal(err?.status + ":" + err?.refusal?.code);
          }
        }}>Register</button>
        <button id="fullscreen-btn" type="button" onClick={async () => {
          try {
            await document.documentElement.requestFullscreen();
            setFullscreen(document.fullscreenElement === document.documentElement ? "on" : "missing");
          } catch (err: any) {
            setFullscreen("err:" + err?.name);
          }
        }}>Full screen</button>
        <button id="wall-btn" type="button" onClick={async () => {
          const photos = Promise.allSettled(
            Array.from({ length: 100 }, (_, i) =>
              client.file("photo-" + String(i).padStart(12, "0"), "photo"),
            ),
          );
          try {
            await client.invoke("register", {}, "seat-2");
            setWall("unexpected-ok");
          } catch (err: any) {
            setWall(err?.status + ":" + err?.refusal?.code);
          }
          const results = await photos;
          const loaded = results.filter((r) => r.status === "fulfilled").length;
          setWall(loaded + " loaded");
        }}>Photo wall</button>
      </div>
      <p id="wall">{wall}</p>
      <p id="copy-status">{copyStatus}</p>
      <p id="refusal">{refusal}</p>
      <p id="fullscreen">{fullscreen}</p>
      <p id="print-status">{printStatus}</p>
      <div>
        {rows.map((n) => (
          <div key={n}>{n === 120 ? "ROW-120-SHARED-END" : "SHARED-ROW-" + n}</div>
        ))}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SharedApp />);
`;

function extractPdfText(buf: Buffer): string {
  const raw = buf.toString("latin1");
  const streams: string[] = [];
  const cmap = new Map<string, string>();
  const hexToUnicode = (hex: string) => {
    let out = "";
    for (let i = 0; i < hex.length; i += 4) {
      out += String.fromCodePoint(Number.parseInt(hex.slice(i, i + 4), 16));
    }
    return out;
  };
  let pos = 0;
  while (true) {
    const start = raw.indexOf("stream", pos);
    if (start < 0) break;
    let bodyStart = start + 6;
    if (raw[bodyStart] === "\r" && raw[bodyStart + 1] === "\n") bodyStart += 2;
    else if (raw[bodyStart] === "\n") bodyStart += 1;
    const end = raw.indexOf("endstream", bodyStart);
    if (end < 0) break;
    pos = end + 9;
    let chunk = buf.subarray(bodyStart, end);
    while (chunk.length > 0 && (chunk[chunk.length - 1] === 10 || chunk[chunk.length - 1] === 13)) {
      chunk = chunk.subarray(0, chunk.length - 1);
    }
    let text: string;
    try {
      text = inflateSync(chunk).toString("latin1");
    } catch {
      text = chunk.toString("latin1");
    }
    if (text.includes("begincmap")) {
      for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
        for (const m of block[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
          cmap.set(m[1]!.toUpperCase(), hexToUnicode(m[2]!));
        }
      }
      for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
        for (const m of block[1]!.matchAll(
          /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g,
        )) {
          const from = Number.parseInt(m[1]!, 16);
          const to = Number.parseInt(m[2]!, 16);
          const base = Number.parseInt(m[3]!, 16);
          const width = m[1]!.length;
          for (let code = from; code <= to; code += 1) {
            cmap.set(
              code.toString(16).toUpperCase().padStart(width, "0"),
              String.fromCodePoint(base + (code - from)),
            );
          }
        }
      }
    } else {
      streams.push(text);
    }
  }
  const decodeHex = (hex: string) => {
    let out = "";
    for (let i = 0; i < hex.length; i += 4) {
      out += cmap.get(hex.slice(i, i + 4).toUpperCase()) ?? "";
    }
    return out;
  };
  const decoded: string[] = [];
  for (const stream of streams) {
    for (const m of stream.matchAll(/\[([^\]]+)\]\s*TJ|<([0-9A-Fa-f]{4,})>\s*Tj/g)) {
      if (m[1]) {
        let line = "";
        for (const h of m[1].matchAll(/<([0-9A-Fa-f]{4,})>/g)) line += decodeHex(h[1]!);
        if (line) decoded.push(line);
      } else if (m[2]) {
        const line = decodeHex(m[2]);
        if (line) decoded.push(line);
      }
    }
  }
  return decoded.join("");
}

test.use({ trace: "off" });

test("share-web app copyText and multi-page print work over HTTPS without weakening sandbox or logging console errors", async () => {
  const compiled = await compileClosedApp({
    entryPath: "index.tsx",
    inputs: [
      {
        path: "index.tsx",
        bytes: Buffer.from(sharedAppSource),
        sha256: createHash("sha256").update(sharedAppSource).digest("hex"),
      },
    ],
    bounds: { maxInputFiles: 16, maxInputBytes: 256 * 1024, maxOutputBytes: 2 * 1024 * 1024 },
  });
  const files = compiled.files.map((file) => ({
    path: file.path,
    sha256: file.sha256,
    byteLength: file.byteLength,
    contentType: file.contentType,
  }));
  const blobs = new Map(compiled.files.map((file) => [file.sha256, file]));
  const publicationId = "b".repeat(64);
  const photo = Buffer.alloc(64 * 1024, 7);
  const photos = Promise.withResolvers<void>();
  const { browser, viewer, close } = await serveApp(publicationId, async (request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/backend/invoke"))
      return Response.json({ code: "full", message: "Every seat is taken." }, { status: 409 });
    if (path.endsWith("/backend/file")) {
      const { fileId } = (await request.json()) as { fileId: string };
      await photos.promise;
      const file = {
        fileId,
        name: "photo.jpg",
        contentType: "image/jpeg",
        byteLength: photo.byteLength,
        sha256: createHash("sha256").update(photo).digest("hex"),
      };
      return new Response(photo, {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(photo.byteLength),
          "x-dohc-app-file": encodeURIComponent(JSON.stringify(file)),
        },
      });
    }
    if (path.includes("/blobs/")) {
      const sha = path.split("/").at(-1)!;
      const blob = blobs.get(sha)!;
      return new Response(Buffer.from(blob.bytes), {
        headers: { "content-type": blob.contentType },
      });
    }
    return Response.json({ publicationId, authorityRevision: 1, files });
  });
  try {
    const context = await browser.newContext({
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.addInitScript(() => {
      if (window !== top) return;
      (window as unknown as { __printCount: number; __printHeight: string }).__printCount = 0;
      (window as unknown as { __printHeight: string }).__printHeight = "";
      const origPrint = window.print.bind(window);
      window.print = () => {
        (window as unknown as { __printCount: number }).__printCount += 1;
        (window as unknown as { __printHeight: string }).__printHeight =
          document.documentElement.style.getPropertyValue("--dohc-print-h");
        origPrint();
      };
    });

    await page.goto(viewer);
    await page.getByRole("button", { name: "Open app" }).click();
    await expect(page).toHaveURL(/^https:\/\/[a-f0-9]{48}\.example\.net\/bootstrap$/);
    const app = page.frameLocator("iframe");

    await app.locator("#copy-btn").click();
    await expect(app.locator("#copy-status")).toHaveText("copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("SHARED-CODE-4517");

    await app.locator("#print-btn").click();
    await expect(app.locator("#print-status")).toHaveText("printed");
    const printState = await page.evaluate(() => ({
      count: (window as unknown as { __printCount: number }).__printCount,
      height: (window as unknown as { __printHeight: string }).__printHeight,
    }));
    expect(printState.count).toBe(1);
    expect(Number.parseInt(printState.height, 10)).toBeGreaterThan(2000);

    await page.evaluate((h) => {
      document.documentElement.style.setProperty("--dohc-print-h", h);
      document.body.classList.add("dohc-printing");
    }, printState.height);
    const sharedPdfText = extractPdfText(await page.pdf());
    expect(sharedPdfText).toContain("SHARED-ROW-1");
    expect(sharedPdfText).toContain("ROW-120-SHARED-END");
    await page.evaluate(() => document.body.classList.remove("dohc-printing"));

    await app.locator("#refuse-btn").click();
    await expect(app.locator("#refusal")).toHaveText("409:full");

    await app.locator("#wall-btn").click();
    // The call must settle while all photo responses are still held.
    await expect(app.locator("#wall")).toHaveText("409:full");
    photos.resolve();
    await expect(app.locator("#wall")).toHaveText("100 loaded", { timeout: 20_000 });

    expect(await page.locator("iframe").getAttribute("allow")).toBe("fullscreen");
    await app.locator("#fullscreen-btn").click();
    await expect(app.locator("#fullscreen")).toHaveText("on");
    await expect
      .poll(() => page.evaluate(() => document.fullscreenElement?.tagName ?? null))
      .toBe("IFRAME");
    await page.evaluate(() => document.exitFullscreen());
    await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);

    const sandboxAttr = await page.locator("iframe").getAttribute("sandbox");
    expect(sandboxAttr).not.toContain("allow-modals");
    expect(sandboxAttr).not.toContain("allow-same-origin");
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally {
    photos.resolve();
    await close();
  }
});
