import { describe, expect, it, vi } from "vitest";
import {
  BoundedFileReadChangedError,
  BoundedFileReadTooLargeError,
  readFileHandleExact,
} from "./boundedFileRead";

function fakeHandle(input: { content: Buffer; sizes: bigint[]; stopAfterBytes?: number }) {
  let statIndex = 0;
  return {
    handle: {
      stat: vi.fn(async () => {
        const size = input.sizes[Math.min(statIndex, input.sizes.length - 1)]!;
        statIndex += 1;
        return { size, isFile: () => true };
      }),
      read: vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => {
        const stop = input.stopAfterBytes ?? input.content.length;
        const available = Math.max(0, Math.min(stop, input.content.length) - position);
        const bytesRead = Math.min(available, length);
        input.content.copy(buffer, offset, position, position + bytesRead);
        return { bytesRead, buffer };
      }),
    },
  };
}

describe("bounded file reads", () => {
  it("rejects an initially oversized asset before allocating or reading", async () => {
    const fake = fakeHandle({ content: Buffer.alloc(0), sizes: [65n] });

    await expect(readFileHandleExact(fake.handle as never, 64)).rejects.toBeInstanceOf(
      BoundedFileReadTooLargeError,
    );
    expect(fake.handle.read).not.toHaveBeenCalled();
  });

  it("refuses an exact read that grows or ends early", async () => {
    const grown = fakeHandle({ content: Buffer.from("hello!"), sizes: [5n, 6n] });
    const short = fakeHandle({
      content: Buffer.from("hello"),
      sizes: [5n, 5n],
      stopAfterBytes: 4,
    });

    await expect(readFileHandleExact(grown.handle as never, 64)).rejects.toBeInstanceOf(
      BoundedFileReadChangedError,
    );
    await expect(readFileHandleExact(short.handle as never, 64)).rejects.toBeInstanceOf(
      BoundedFileReadChangedError,
    );
  });
});
