import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";
import { promotedAppFiles, type SourceFile } from "./appSourceFiles";

const file = (path: string, content: string | Uint8Array = "x"): SourceFile => {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  return { path, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
};
const manifest = (extra: object = {}) =>
  file(
    "trip/app.publish.json",
    JSON.stringify({ entryPath: "index.html", inputs: ["index.html"], ...extra }),
  );

describe("promotedAppFiles", () => {
  it("moves an app's files under the new folder", () => {
    const placed = promotedAppFiles("Apps/copy", [manifest(), file("trip/index.html")]);
    expect(placed.map(({ path }) => path)).toEqual([
      "Apps/copy/app.publish.json",
      "Apps/copy/index.html",
    ]);
  });

  it.each<[string, string, SourceFile[], string]>([
    ["a folder outside the workspace", "../copy", [file("trip/x.ts")], "not a folder dohc can"],
    ["a secret folder", "apps/.env", [file("trip/x.ts")], "not a folder dohc can"],
    ["a reserved folder", ".dohc/apps", [file("trip/x.ts")], "not a folder dohc can"],
    ["a file that leaves the app", "copy", [file("trip/../x.ts")], "not a file dohc can copy"],
    ["files from two folders", "copy", [file("trip/x.ts"), file("other/y.ts")], "more than one"],
    ["no files", "copy", [], "more than one folder"],
    [
      "bytes that don't match their digest",
      "copy",
      [{ ...file("trip/x.ts"), bytes: new TextEncoder().encode("changed") }],
      "changed while dohc read it",
    ],
    [
      "names that differ only by case",
      "copy",
      [file("trip/Main.ts"), file("trip/main.ts")],
      "differ only by case",
    ],
    [
      "a file over the size limit",
      "copy",
      [file("trip/big.png", new Uint8Array(MAX_VERSIONED_BINARY_FILE_BYTES + 1))],
      "copies app files up to",
    ],
    [
      "an app that calls outside services",
      "copy",
      [
        manifest({
          external: {
            usage: {
              method: "GET",
              url: "https://api.example.com/v1/usage",
              secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
            },
          },
        }),
        file("trip/index.html"),
      ],
      "calls outside services",
    ],
  ])("refuses %s", (_name, folder, files, reason) => {
    expect(() => promotedAppFiles(folder, files)).toThrow(reason);
  });
});
