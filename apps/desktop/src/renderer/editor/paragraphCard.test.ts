// @ts-expect-error jsdom ships no types.
import { JSDOM } from "jsdom";
import { expect, it, vi } from "vitest";
import { paragraphCard } from "./paragraphCard";
import { readReply, returnId } from "./paragraphFile";

it("keeps markup inert and downloads only one original, one revision and the return id", async () => {
  const original = '</p></script><img src="https://example.invalid/"> & 🎉';
  const id = await returnId("local-only");
  const html = paragraphCard(original, id);
  expect(html).not.toContain("local-only");
  expect(html).toContain("default-src 'none'");
  const reader: Window & typeof globalThis = new JSDOM(html, { runScripts: "outside-only" }).window;
  try {
    const { document } = reader;
    expect(document.scripts).toHaveLength(1);
    expect(document.querySelector("[src], [href], form, iframe")).toBeNull();
    expect(document.scripts[0]!.textContent).not.toContain(original);
    reader.Blob = Blob;
    let downloaded: Blob | undefined;
    reader.URL.createObjectURL = (blob) => {
      downloaded = blob as Blob;
      return "blob:answer";
    };
    let filename = "";
    vi.spyOn(reader.HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      filename = this.download;
    });
    reader.eval(document.scripts[0]!.textContent!);
    const field = document.querySelector("textarea")!;
    const save = document.querySelector<HTMLButtonElement>("#save")!;
    expect(field.value).toBe(original);
    expect(save.disabled).toBe(true);
    field.value = "Two\nlines";
    field.dispatchEvent(new reader.Event("input"));
    expect(save.disabled).toBe(true);
    field.value = "We'll be there. <script>no()</script>";
    field.dispatchEvent(new reader.Event("input"));
    save.click();
    expect(filename).toBe("Paragraph.reply.json");
    const file = new File([downloaded!], filename);
    expect(await readReply(file)).toEqual({ original, reply: field.value, id });
    expect(JSON.parse(await file.text())).toEqual({
      format: "dohc.paragraph.v1",
      original,
      reply: field.value,
      id,
    });
  } finally {
    reader.close();
  }
});

it("rejects active files, multiline answers, unknown fields, invalid bytes and oversized inputs", async () => {
  const data = {
    format: "dohc.paragraph.v1",
    id: await returnId("local-only"),
    original: "Before",
    reply: "After",
  };
  for (const payload of [
    "<html><script>throw 1</script></html>",
    JSON.stringify({ ...data, reply: "A\nB" }),
    JSON.stringify({ ...data, path: "another-note.md" }),
    JSON.stringify({ ...data, format: "future" }),
    JSON.stringify({ ...data, reply: "\udc00" }),
    JSON.stringify({ ...data, id: "" }),
    new Uint8Array([0xff]),
  ]) {
    await expect(readReply(new File([payload], "reply.json"))).rejects.toThrow();
  }
  const huge = new File([new Uint8Array(2 ** 21 + 1)], "reply.json");
  const read = vi.spyOn(huge, "arrayBuffer");
  await expect(readReply(huge)).rejects.toThrow(/2097153 bytes.*2097152 bytes/);
  expect(read).not.toHaveBeenCalled();
});
