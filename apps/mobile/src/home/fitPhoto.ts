import { MAX_INBOX_IMAGE_BYTES } from "@dohc/workspace-contracts/inbox";
import { photoFits } from "../server/captureQueue";

const TRIES = 4;

/** The photo at its own size, or smaller until it fits Incoming's limit. Null when it never does. */
export async function fitPhoto(
  /** Draws the photo at this width, or at its own when null. */
  draw: (width: number | null) => Promise<{ readonly base64: string; readonly width: number }>,
): Promise<string | null> {
  let width: number | null = null;
  for (let tries = 0; tries < TRIES; tries += 1) {
    if (width !== null && width < 1) return null;
    const drawn = await draw(width);
    if (!drawn.base64) throw new Error("The photo couldn't be drawn.");
    if (photoFits(drawn.base64)) return drawn.base64;
    // A JPEG's size follows its area. A little less than that, since a smaller picture keeps more detail per pixel.
    width = Math.floor(
      drawn.width * Math.sqrt(MAX_INBOX_IMAGE_BYTES / ((drawn.base64.length * 3) / 4)) * 0.9,
    );
  }
  return null;
}
