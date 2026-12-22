import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SHARE_CHAT_REFUSED,
  SHARE_CHAT_WITHHELD,
  SHARE_COMMENT_LEVEL_LOWERED,
} from "./settlementRefusal";

// The engine records these reasons, and the desktop knows a refusal by them.
const relay = readFileSync(
  fileURLToPath(new URL("../../../../crates/dohc-engine-sync/src/relay.rs", import.meta.url)),
  "utf8",
);
const engine = (name: string) =>
  new RegExp(`pub const ${name}: &str =\\s*"([^"]*)";`).exec(relay)?.[1];

describe("the engine's chat refusal reasons", () => {
  it.each([
    ["SHARE_CHAT_REFUSED", SHARE_CHAT_REFUSED],
    ["SHARE_COMMENT_LEVEL_LOWERED", SHARE_COMMENT_LEVEL_LOWERED],
    ["SHARE_CHAT_WITHHELD", SHARE_CHAT_WITHHELD],
  ])("reads %s as the engine writes it", (name, desktop) => {
    expect(engine(name)).toBe(desktop);
  });
});
