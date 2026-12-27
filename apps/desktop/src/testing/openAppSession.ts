import { expect } from "vitest";

export async function openAppSession(launchUrl: string) {
  const { origin, hash } = new URL(launchUrl);
  const post = (path: string, body: unknown, headers?: Record<string, string>) =>
    fetch(origin + path, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const session = await post("/session", { handoff: hash.slice(1) });
  expect(session.status).toBe(200);
  const { proof, html } = (await session.json()) as { proof: string; html: string };
  return { post, proof, html };
}
