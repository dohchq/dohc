import { expect } from "vitest";

/** Redeem a browser handoff and collect the values the app page uses on later requests. */
export async function bootstrapApp(
  handler: { handle(request: Request): Promise<Response> },
  viewerOrigin: string,
  issued: Response,
) {
  expect(issued.status).toBe(200);
  const { action, handoff } = await issued.json();
  const { host, origin } = new URL(action);
  const page = await handler.handle(
    new Request(action, {
      method: "POST",
      headers: { host, origin: viewerOrigin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handoff }).toString(),
    }),
  );
  expect(page.status).toBe(200);
  const html = await page.text();
  const proof = /const proof="([A-Za-z0-9_-]{43})"/.exec(html)![1]!;
  const cookie = page.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  expect(cookie).not.toBe("");
  return { html, origin, proof, cookie };
}
