import { describe, expect, it } from "vitest";
import { readScannedCode, scanReader } from "./scan";

const read = (text: string) => readScannedCode(text, { developmentServer: false });

describe("readScannedCode", () => {
  it("refuses a code that holds more than an origin", () => {
    for (const text of [
      "https://dohc.example.com/device",
      "https://dohc.example.com/device?user_code=ABCD-EFGH",
      "https://dohc.example.com/?code=1",
      "https://dohc.example.com/#token",
      "https://me:secret@dohc.example.com",
    ])
      expect(read(text)).toEqual({ problem: "invalid" });
  });
});

describe("scanReader", () => {
  it("takes the first code with a server address, and nothing after it", () => {
    const scan = scanReader({ developmentServer: false });
    expect(scan("https://other.example.com/path")).toEqual({ problem: "invalid" });
    expect(scan("ABCD-EFGH")).toEqual({ problem: "invalid" });
    expect(scan("https://dohc.example.com")).toEqual({ origin: "https://dohc.example.com" });
    expect(scan("https://dohc.example.com")).toBeNull();
    expect(scan("https://other.example.com")).toBeNull();
    expect(scan("junk")).toBeNull();
  });
});
