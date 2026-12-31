import { afterEach, expect, it, vi } from "vitest";
import { storyPicture, withPicture } from "./storyPicture";

afterEach(() => {
  vi.unstubAllGlobals();
});

const file = { path: "Poster.svg", expectedObjectId: "poster" };
const picture = {
  kind: "picture",
  mediaType: "image/svg+xml",
  bytes: new TextEncoder().encode("<svg><metadata>private</metadata></svg>"),
};

it("exports only painted pixels and keeps the shape when it must resize again", async () => {
  const readDocumentPreview = vi.fn().mockResolvedValue(picture);
  vi.stubGlobal("window", { dohcDesktop: { readDocumentPreview } });
  const image = {
    naturalWidth: 300,
    naturalHeight: 100,
    onload: () => {},
    set src(_url: string) {
      this.onload();
    },
    decode: vi.fn().mockResolvedValue(undefined),
    removeAttribute: vi.fn(),
  };
  vi.stubGlobal("Image", function () {
    return image;
  });
  const drawImage = vi.fn();
  const convertToBlob = vi
    .fn()
    .mockResolvedValueOnce({ type: "image/png", size: 4_000_000 })
    .mockResolvedValueOnce({ type: "image/webp", size: 3_000_000 })
    .mockResolvedValueOnce(new Blob(["pixels"], { type: "image/webp" }));
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      getContext = () => ({ drawImage });
      convertToBlob = convertToBlob;
    },
  );
  const url = await storyPicture("home", file, new AbortController().signal);
  expect(readDocumentPreview).toHaveBeenCalledWith({
    workspaceId: "home",
    requestId: expect.any(String),
    relativePath: file.path,
    picture: { expectedObjectId: file.expectedObjectId },
  });
  expect(drawImage).toHaveBeenCalledWith(image, 0, 0, 2048, 683);
  const [, , , width, height] = drawImage.mock.calls.at(-1)!;
  expect(width).toBeLessThan(2048);
  expect(width / height).toBeCloseTo(3, 2);
  expect(url).toBe("data:image/webp;base64," + btoa("pixels"));
  expect(image.removeAttribute).toHaveBeenCalledWith("src");

  // Compare can draw directly from the decoded original, without an
  // intermediate story-sized WebP. Even a failed paint releases the image.
  image.removeAttribute.mockClear();
  const failure = new Error("Picture changed");
  await expect(
    withPicture("home", file, new AbortController().signal, async (original, mediaType) => {
      expect(original).toBe(image);
      expect(mediaType).toBe(picture.mediaType);
      await Promise.resolve();
      expect(image.removeAttribute).not.toHaveBeenCalled();
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(image.removeAttribute).toHaveBeenCalledWith("src");
  expect(convertToBlob).toHaveBeenCalledTimes(3);

  readDocumentPreview.mockResolvedValue({ ...picture, mediaType: "image/png" });
  image.naturalWidth = image.naturalHeight = 10_000;
  await expect(
    storyPicture("home", { path: "huge.png" }, new AbortController().signal),
  ).rejects.toThrow(`${(100_000_000).toLocaleString()} pixels`);
  expect(image.decode).toHaveBeenCalledTimes(2);
});

it("cancels the exact preview and drops a late reply after a home switch", async () => {
  const pending = Promise.withResolvers<typeof picture>();
  const readDocumentPreview = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({});
  vi.stubGlobal("window", { dohcDesktop: { readDocumentPreview } });
  const controller = new AbortController();
  const result = storyPicture("home", file, controller.signal);
  controller.abort();
  expect(readDocumentPreview).toHaveBeenLastCalledWith({
    workspaceId: "home",
    requestId: readDocumentPreview.mock.calls[0]![0].requestId,
    cancel: true,
  });
  pending.resolve(picture);
  await expect(result).rejects.toBe(controller.signal.reason);
});
