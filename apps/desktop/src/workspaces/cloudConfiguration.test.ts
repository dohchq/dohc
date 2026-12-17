import { describe, expect, it } from "vitest";
import { canonicalCloudOrigin } from "./cloudConfiguration";

describe("server origin", () => {
  it("accepts an https origin and refuses plain http, as the release engine does", () => {
    expect(canonicalCloudOrigin("https://cloud.example.test/")).toBe("https://cloud.example.test");
    expect(canonicalCloudOrigin("http://127.0.0.1:1786")).toBeNull();
    expect(canonicalCloudOrigin("", true)).toBeNull();
  });
  it("accepts a loopback origin only under the e2e switch", () => {
    expect(canonicalCloudOrigin("http://[::1]:1786/", true)).toBe("http://[::1]:1786");
  });
});
