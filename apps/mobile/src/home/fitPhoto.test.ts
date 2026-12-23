import { MAX_INBOX_IMAGE_BYTES } from "@dohc/workspace-contracts/inbox";
import { expect, it, vi } from "vitest";
import { fitPhoto } from "./fitPhoto";

const CAPTURE_PHOTO_MAX_CHARS = 4 * Math.ceil(MAX_INBOX_IMAGE_BYTES / 3);

/** A photo whose JPEG takes `perPixel` characters for each pixel of a 4:3 picture. */
const photo = (own: number, perPixel: number) =>
  vi.fn(async (width: number | null) => {
    const at = width ?? own;
    return { base64: "x".repeat(Math.round(at * at * 0.75 * perPixel)), width: at };
  });

it("keeps a photo that fits at its own size", async () => {
  const draw = photo(1_000, 1);
  expect(await fitPhoto(draw)).toHaveLength(750_000);
  expect(draw.mock.calls).toEqual([[null]]);
});

it("makes a photo over the limit smaller until it fits, and only a little smaller than it must", async () => {
  const draw = photo(5_000, 1);
  const base64 = await fitPhoto(draw);
  expect(draw).toHaveBeenCalledTimes(2);
  expect(base64!.length).toBeLessThanOrEqual(CAPTURE_PHOTO_MAX_CHARS);
  expect(base64!.length).toBeGreaterThan(CAPTURE_PHOTO_MAX_CHARS * 0.75);
});

it("gives up on one that never fits", async () => {
  const base64 = "x".repeat(CAPTURE_PHOTO_MAX_CHARS + 1);
  expect(await fitPhoto(async (width) => ({ base64, width: width ?? 100 }))).toBeNull();
});
