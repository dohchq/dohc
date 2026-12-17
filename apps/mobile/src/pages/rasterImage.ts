// The images a page shows: a PNG, JPEG, GIF, or WebP whose bytes match its type, never SVG or HTML. Both the app
// (src/pages/pageImages.ts) and the page itself (editor/images.ts) check.

const startsAt = (content: Uint8Array, offset: number, expected: readonly number[]) =>
  content.byteLength >= offset + expected.length &&
  expected.every((value, index) => content[offset + index] === value);

/** True only when `mimeType` is a safe raster format and `content` matches its magic bytes. */
export function isSafeRasterImage(mimeType: string, content: Uint8Array): boolean {
  if (mimeType === "image/png") return startsAt(content, 0, [137, 80, 78, 71, 13, 10, 26, 10]);
  if (mimeType === "image/jpeg") return startsAt(content, 0, [255, 216, 255]);
  if (mimeType === "image/gif")
    return (
      startsAt(content, 0, [71, 73, 70, 56, 55, 97]) ||
      startsAt(content, 0, [71, 73, 70, 56, 57, 97])
    );
  if (mimeType === "image/webp")
    return startsAt(content, 0, [82, 73, 70, 70]) && startsAt(content, 8, [87, 69, 66, 80]);
  return false;
}
