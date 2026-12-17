import { describe, expect, it } from "vitest";
import { isSafeRasterImage } from "./rasterImage";

describe("isSafeRasterImage", () => {
  it("verifies safe raster magic bytes and rejects SVG/HTML/spoofed payloads", () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]);
    const jpeg = new Uint8Array([255, 216, 255, 224]);
    const gif89 = new TextEncoder().encode("GIF89a\x01\x00");
    const gif87 = new TextEncoder().encode("GIF87a\x01\x00");
    const webp = new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56]);
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const html = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");

    expect(isSafeRasterImage("image/png", png)).toBe(true);
    expect(isSafeRasterImage("image/jpeg", jpeg)).toBe(true);
    expect(isSafeRasterImage("image/gif", gif89)).toBe(true);
    expect(isSafeRasterImage("image/gif", gif87)).toBe(true);
    expect(isSafeRasterImage("image/webp", webp)).toBe(true);

    expect(isSafeRasterImage("image/svg+xml", svg)).toBe(false);
    expect(isSafeRasterImage("text/html", html)).toBe(false);
    expect(isSafeRasterImage("image/png", svg)).toBe(false);
    expect(isSafeRasterImage("image/webp", new TextEncoder().encode("RIFF1234WAVE"))).toBe(false);
  });
});
