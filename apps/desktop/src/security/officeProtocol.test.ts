import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, it } from "vitest";
import { officeAssets, officeNavigation } from "./officeProtocol";

it("isolates each editor and serves only static Office assets", async () => {
  const origin = "dohc-office://" + randomUUID();
  const index = origin + "/index.html";
  expect(officeNavigation(index, "about:blank", true)).toBe(true);
  expect(officeNavigation(index, "about:blank", false)).toBe(false);
  expect(officeNavigation("https://example.org", index, true)).toBe(false);
  expect(officeNavigation("dohc-office://" + randomUUID() + "/index.html", index, true)).toBe(
    false,
  );
  const serve = officeAssets(join(import.meta.dirname, "../office"));
  const response = await serve(new Request(index));
  expect(response.status).toBe(200);
  const policy = response.headers.get("Content-Security-Policy");
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain("connect-src 'self'");
  expect(policy).toContain("sandbox allow-scripts allow-same-origin");
  for (const path of [
    "/editor.tsx",
    "/dist/%2e%2e/editor.tsx",
    "/dist/..%2findex.html",
    "/../index.js",
  ]) {
    expect((await serve(new Request(origin + path))).status).toBe(404);
  }
});
