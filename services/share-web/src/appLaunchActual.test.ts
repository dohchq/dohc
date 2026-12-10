import { it, expect } from "vitest";
import { actualAppLaunchFixture } from "../e2e/actualAppLaunchFixture";
import { linkRefusalBody } from "@dohc/security-contract/link-refusal";
it("real relay checks grants, known profile blocks after reexchange, and withdrawal", async () => {
  const f = actualAppLaunchFixture(Buffer.from("document.body.textContent='ok'"));
  try {
    const request = (path: string, body: unknown, cookie = "") =>
      f.application.handle(
        new Request("https://viewer.example.com" + path, {
          method: "POST",
          headers: {
            host: "viewer.example.com",
            origin: "https://viewer.example.com",
            "content-type": "application/json",
            cookie,
          },
          body: JSON.stringify(body),
        }),
      );
    const exchange = async (secret: string, previous = "") => {
      const e = await request("/api/exchange", { secret }, previous);
      expect(e.status).toBe(200);
      return {
        value: await e.json(),
        cookie: e.headers
          .getSetCookie()
          .map((v) => v.split(";")[0])
          .join("; "),
      };
    };
    const issue = (session: { value: { session: string }; cookie: string }) =>
      request(
        "/api/apps/launch",
        { discriminator: session.value.session, publicationId: f.publicationId },
        session.cookie,
      );
    const good = await exchange(f.secret);
    expect((await issue(good)).status).toBe(200);
    const wrong = await exchange(f.wrongSecret);
    expect((await issue(wrong)).status).toBe(404);
    f.blockProfile();
    expect((await issue(good)).status).toBe(404);
    const refreshed = await exchange(f.secret, good.cookie);
    expect((await issue(refreshed)).status).toBe(404);
    f.withdraw();
    expect((await issue(refreshed)).status).toBe(404);
  } finally {
    f.close();
  }
});

it("opens a copied app link after a move and tells the previous launch the app was updated", async () => {
  const f = actualAppLaunchFixture(Buffer.from("document.body.textContent='moved app'"));
  const viewer = "https://viewer.example.com";
  const send = (url: string, body: string, headers: Record<string, string>) =>
    f.application.handle(
      new Request(url, {
        method: "POST",
        headers: { host: new URL(url).host, ...headers },
        body,
      }),
    );
  const viewerPost = (path: string, body: unknown, cookie = "") =>
    send(viewer + path, JSON.stringify(body), {
      origin: viewer,
      "content-type": "application/json",
      cookie,
    });
  try {
    const exchanged = await viewerPost("/api/exchange", { secret: f.secret });
    expect(exchanged.status).toBe(200);
    const { session } = await exchanged.json();
    const cookie = exchanged.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const issue = () =>
      viewerPost(
        "/api/apps/launch",
        {
          discriminator: session,
          publicationId: f.publicationId,
        },
        cookie,
      );
    const launch = async () => {
      const issued = await issue();
      expect(issued.status).toBe(200);
      const { action, handoff } = await issued.json();
      const redeemed = await send(action, new URLSearchParams({ handoff }).toString(), {
        origin: viewer,
        "content-type": "application/x-www-form-urlencoded",
      });
      expect(redeemed.status).toBe(200);
      const proof = /const proof="([A-Za-z0-9_-]{43})"/.exec(await redeemed.text())![1]!;
      const origin = new URL(action).origin;
      return (path: string) =>
        send(origin + path, "", {
          origin,
          cookie: redeemed.headers.get("set-cookie")!.split(";")[0]!,
          "x-dohc-app-proof": proof,
        });
    };
    const old = await launch();
    expect((await old("/status")).status).toBe(204);
    f.moveApp("renamed");
    expect((await old("/status")).status).toBe(404);
    expect((await issue()).status).toBe(404);
    f.publish("renamed");
    const current = await launch();
    expect((await current("/document")).status).toBe(200);
    expect(await (await old("/status")).json()).toEqual(linkRefusalBody("app_updated"));
  } finally {
    f.close();
  }
});

it("tells an open launch the app was updated when an earlier version is restored", async () => {
  const f = actualAppLaunchFixture(Buffer.from("document.body.textContent='restored app'"));
  const viewer = "https://viewer.example.com";
  const send = (url: string, body: string, headers: Record<string, string>) =>
    f.application.handle(
      new Request(url, { method: "POST", headers: { host: new URL(url).host, ...headers }, body }),
    );
  try {
    const exchanged = await send(viewer + "/api/exchange", JSON.stringify({ secret: f.secret }), {
      origin: viewer,
      "content-type": "application/json",
    });
    const { session } = await exchanged.json();
    const cookie = exchanged.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const v2 = f.publish("app", "2".repeat(64));
    const issued = await send(
      viewer + "/api/apps/launch",
      JSON.stringify({ discriminator: session, publicationId: v2.publicationId }),
      { origin: viewer, "content-type": "application/json", cookie },
    );
    const { action, handoff } = await issued.json();
    const redeemed = await send(action, new URLSearchParams({ handoff }).toString(), {
      origin: viewer,
      "content-type": "application/x-www-form-urlencoded",
    });
    const proof = /const proof="([A-Za-z0-9_-]{43})"/.exec(await redeemed.text())![1]!;
    const origin = new URL(action).origin;
    const status = () =>
      send(origin + "/status", "", {
        origin,
        cookie: redeemed.headers.get("set-cookie")!.split(";")[0]!,
        "x-dohc-app-proof": proof,
      });
    expect((await status()).status).toBe(204);
    // Restoring v1 gives it a new authority revision, unlike the v2 the tab opened.
    f.restore(f.publicationId, 2);
    expect(await (await status()).json()).toEqual(linkRefusalBody("app_updated"));
  } finally {
    f.close();
  }
});
