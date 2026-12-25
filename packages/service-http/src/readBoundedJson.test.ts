import { describe, expect, it } from "vitest";
import { readBoundedJson } from "./readBoundedJson";

describe("bounded JSON stream", () => {
  it("counts UTF-8 bytes and refuses an oversized stream before reading its remainder", async () => {
    const bytes = Buffer.from('{"text":"é"}');
    expect(
      await readBoundedJson(new Response(bytes), bytes.length, new AbortController().signal),
    ).toEqual({ text: "é" });
    await expect(
      readBoundedJson(new Response(bytes), bytes.length - 1, new AbortController().signal),
    ).rejects.toThrow(/limit/);
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from("x".repeat(9)));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      readBoundedJson(new Response(body), 8, new AbortController().signal),
    ).rejects.toThrow(/limit/);
    expect(cancelled).toBe(true);
  });
});
