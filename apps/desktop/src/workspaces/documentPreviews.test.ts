import { expect, it } from "vitest";
import { documentPreviews } from "./documentPreviews";

it("only the requesting window can cancel its read and discard the bytes", async () => {
  const preview = documentPreviews<string>();
  const open = { workspaceId: "home", requestId: crypto.randomUUID(), relativePath: "Map.PDF" };
  const stop = { workspaceId: open.workspaceId, requestId: open.requestId, cancel: true } as const;
  const original = Buffer.from("%PDF-1.7");
  const read = async () => original;
  const visible = preview("a", open, undefined, read);
  await preview("b", stop, undefined, read);
  await expect(visible).resolves.toEqual({ kind: "pdf", bytes: new Uint8Array(original) });
  const started = Promise.withResolvers<void>();
  const held = Promise.withResolvers<Buffer>();
  const retired = preview("a", open, undefined, () => {
    started.resolve();
    return held.promise;
  });
  await started.promise;
  await preview("a", stop, undefined, read);
  held.resolve(original);
  await expect(retired).resolves.toEqual({ kind: "cancelled" });
  await expect(preview("a", open, undefined, read)).resolves.toMatchObject({ kind: "pdf" });
});

it("does not forward content of a renamed non-PDF file", async () => {
  const preview = documentPreviews<string>();
  await expect(
    preview(
      "a",
      {
        requestId: crypto.randomUUID(),
        workspaceId: "home",
        relativePath: "Map.pdf",
      },
      undefined,
      async () => Buffer.from("not a PDF"),
    ),
  ).resolves.toMatchObject({ kind: "error" });
});
