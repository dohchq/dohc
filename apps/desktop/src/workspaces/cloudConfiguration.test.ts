import { describe, expect, it } from "vitest";
import { canonicalCloudOrigin } from "./cloudConfiguration";

const loopback = ["http://localhost:1786", "http://127.0.0.1:1786", "http://[::1]:1786"];

describe("server origin", () => {
  it("accepts an https origin", () => {
    expect(canonicalCloudOrigin("https://cloud.example.test/")).toBe("https://cloud.example.test");
  });
  it.each(loopback)("refuses plain http origin %s, as the release engine does", (origin) => {
    expect(canonicalCloudOrigin(origin)).toBeNull();
  });
  it.each(loopback)("accepts loopback origin %s under the e2e switch", (origin) => {
    expect(canonicalCloudOrigin(origin + "/", true)).toBe(origin);
  });
  it.each([""])("rejects unsupported or secret-bearing address %s", (origin) => {
    expect(canonicalCloudOrigin(origin, true)).toBeNull();
  });
});
