import { SIGN_UP_INVITE_KEY_HEADER, SIGN_UP_INVITE_PATH } from "@dohc/workspace-auth/signUp";
import { afterEach, describe, expect, it } from "vitest";
import { createSignUpInviteRoute } from "./signUpInviteRoute";
import {
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  LINK_KEY,
  request,
  SHARE_WEB_ORIGIN,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const KEY = "derived-sign-up-key";
const OWNER = "owner";
const WORKSPACE = "workspace-a";

async function relay() {
  const storage = await testStorage();
  const h = testHandler(storage);
  await claimWorkspace(h, OWNER, WORKSPACE);
  return {
    storage,
    h,
    route: createSignUpInviteRoute({ storage, key: KEY, inviteLinkKey: LINK_KEY }),
  };
}

function ask(
  route: (request: Request) => Promise<Response>,
  email: unknown,
  key: string | null = KEY,
  extra: Record<string, unknown> = {},
): Promise<Response> {
  return route(
    new Request(`http://sync-relay:1788${SIGN_UP_INVITE_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(key === null ? {} : { [SIGN_UP_INVITE_KEY_HEADER]: key }),
      },
      body: JSON.stringify({ email, ...extra }),
    }),
  );
}

async function invited(
  route: (request: Request) => Promise<Response>,
  email: string,
  inviteToken?: string,
): Promise<unknown> {
  const response = await ask(route, email, KEY, inviteToken === undefined ? {} : { inviteToken });
  expect(response.status).toBe(200);
  return ((await response.json()) as { invited: unknown }).invited;
}

describe("sign-up invite check", () => {
  it("stops confirming an invite once it is revoked or claimed", async () => {
    const { storage, h, route } = await relay();
    const revoked = await createShare(h, OWNER, WORKSPACE, {
      recipientEmail: "revoked@corp.example",
      paths: ["docs"],
    });
    await createShare(h, OWNER, WORKSPACE, {
      recipientEmail: "claimed@corp.example",
      paths: ["docs"],
    });

    expect(storage.revokeShare(revoked, 3_000)).toBe(true);
    expect(storage.claimPendingSharesForEmail("claimed@corp.example", "claimed-user")).toBe(1);

    expect(await invited(route, "revoked@corp.example")).toBe(false);
    expect(await invited(route, "claimed@corp.example")).toBe(false);
  });

  it("answers a caller without the key as an unknown route", async () => {
    const { h, route } = await relay();
    await createShare(h, OWNER, WORKSPACE, {
      recipientEmail: "late@corp.example",
      paths: ["docs"],
    });

    for (const key of [null, "wrong-key", `${KEY}x`]) {
      const response = await ask(route, "late@corp.example", key);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ ok: false, error: "not found" });
    }
    const get = await route(
      new Request(`http://sync-relay:1788${SIGN_UP_INVITE_PATH}`, {
        headers: { [SIGN_UP_INVITE_KEY_HEADER]: KEY },
      }),
    );
    expect(get.status).toBe(404);
  });

  describe("through a workspace invite link", () => {
    async function inviteLink(
      h: ReturnType<typeof testHandler>,
      action: string,
    ): Promise<string | null> {
      const response = await h(
        request(
          OWNER,
          `/sync/${WORKSPACE}/members/invite-link`,
          jsonBody({ action, workspaceName: "Community" }),
        ),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const url = ((await json(response)).inviteLink as { url: string | null }).url;
      return url === null ? null : url.slice(`${SHARE_WEB_ORIGIN}/join#`.length);
    }

    it("admits any address that presents a link that is turned on", async () => {
      const { h, route } = await relay();
      const token = (await inviteLink(h, "turn-on"))!;
      expect(await invited(route, "newcomer@corp.example", token)).toBe(true);
      expect(await invited(route, "newcomer@corp.example")).toBe(false);
      expect(
        await invited(
          route,
          "newcomer@corp.example",
          `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`,
        ),
      ).toBe(false);
      expect(await invited(route, "newcomer@corp.example", "short")).toBe(false);
    });

    it("stops admitting once the link is turned off or reset", async () => {
      const { h, route } = await relay();
      const first = (await inviteLink(h, "turn-on"))!;
      const second = (await inviteLink(h, "reset"))!;
      expect(await invited(route, "newcomer@corp.example", first)).toBe(false);
      expect(await invited(route, "newcomer@corp.example", second)).toBe(true);
      await inviteLink(h, "turn-off");
      expect(await invited(route, "newcomer@corp.example", second)).toBe(false);
    });

    it("admits nobody through a link while invite-link sign-up is off", async () => {
      const { storage, h } = await relay();
      const token = (await inviteLink(h, "turn-on"))!;
      const off = createSignUpInviteRoute({ storage, key: KEY, inviteLinkKey: null });
      expect(await invited(off, "newcomer@corp.example", token)).toBe(false);
    });
  });
});
