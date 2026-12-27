import { expect, it, vi } from "vitest";
import type { WorkspaceAuth } from "./betterAuth";
import {
  accountSessionFrom,
  createAccountSessionResolver,
  createPhoneCapableAccountSessionResolver,
  createPostgresAccountSessions,
  createSessionActorResolver,
  UnauthorizedError,
  type SessionKind,
} from "./session";
import { createSignInTurns } from "./signInTurns";

vi.mock("./betterAuth", () => {
  throw new Error("Session helpers must not initialize Better Auth.");
});

it("refuses a request without a validated session", async () => {
  const resolve = createSessionActorResolver({
    api: { getSession: async () => null },
  } as unknown as WorkspaceAuth);
  await expect(
    resolve(new Request("https://workspace.example/files"), "workspace-one"),
  ).rejects.toMatchObject(new UnauthorizedError());
});

it("refuses an account session without a validated, consistent sign-in", async () => {
  const resolve = createAccountSessionResolver({
    api: { getSession: async () => null },
  } as unknown as WorkspaceAuth);
  await expect(resolve(new Request("https://workspace.example/push"))).rejects.toMatchObject(
    new UnauthorizedError(),
  );
  expect(() =>
    accountSessionFrom({
      user: { id: "a" },
      session: { id: "s", userId: "b", expiresAt: 1, clientKind: "desktop" },
    }),
  ).toThrow(UnauthorizedError);
  expect(() =>
    accountSessionFrom({
      user: { id: "a" },
      session: { id: "", userId: "a", expiresAt: 1, clientKind: "desktop" },
    }),
  ).toThrow(UnauthorizedError);
  expect(() =>
    accountSessionFrom({
      user: { id: "a" },
      session: { id: "s", userId: "a", expiresAt: "never", clientKind: "desktop" },
    }),
  ).toThrow(UnauthorizedError);
  for (const clientKind of [undefined, null, "", "Phone", "agent"])
    expect(
      () =>
        accountSessionFrom({
          user: { id: "a" },
          session: { id: "s", userId: "a", expiresAt: 1, clientKind },
        }),
      `kind ${String(clientKind)}`,
    ).toThrow(UnauthorizedError);
});

function kindAuth(clientKind: SessionKind) {
  const getSession = vi.fn(async () => ({
    user: { id: "account" },
    session: { id: "sign-in", userId: "account", expiresAt: 5000, clientKind },
  }));
  return { api: { getSession } } as unknown as WorkspaceAuth;
}

it("refuses a phone session on every workspace route, and accepts desktop and browser ones", async () => {
  const request = new Request("https://workspace.example/files", {
    headers: { authorization: "Bearer session-token" },
  });
  await expect(createSessionActorResolver(kindAuth("phone"))(request, "ws")).rejects.toMatchObject(
    new UnauthorizedError(),
  );
  for (const kind of ["desktop", "browser"] as const)
    await expect(createSessionActorResolver(kindAuth(kind))(request, "ws")).resolves.toEqual({
      userId: "account",
      workspaceId: "ws",
      signIn: { sessionId: "sign-in", clientKind: kind },
    });
});

it("refuses a phone session by default, and only the phone-capable resolver accepts it", async () => {
  const request = new Request("https://workspace.example/push", {
    headers: { authorization: "Bearer session-token" },
  });
  const phone = createAccountSessionResolver(kindAuth("phone"))(request);
  await expect(phone).rejects.toBeInstanceOf(UnauthorizedError);
  await expect(phone).rejects.toMatchObject({
    statusCode: 401,
    code: "unauthorized",
    message: "unauthorized",
  });
  for (const clientKind of ["desktop", "browser"] as const)
    await expect(createAccountSessionResolver(kindAuth(clientKind))(request)).resolves.toEqual({
      userId: "account",
      sessionId: "sign-in",
      expiresAtMs: 5000,
      clientKind,
    });
  for (const kind of ["phone", "desktop", "browser"] as const)
    await expect(
      createPhoneCapableAccountSessionResolver(kindAuth(kind))(request),
    ).resolves.toMatchObject({ sessionId: "sign-in", clientKind: kind });
});

it("answers busy when the session table can't be read", async () => {
  const pool = { query: vi.fn().mockRejectedValue(new Error("Query read timeout")) } as never;
  const turns = createSignInTurns({ pool, sessionCookie: "cookie", busy: () => new Error("busy") });
  await expect(createPostgresAccountSessions(pool, turns).read(["sign-in"])).rejects.toThrow(
    "busy",
  );
});
