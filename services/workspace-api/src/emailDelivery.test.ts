import { expect, it } from "vitest";
import { accountEmailDelivery } from "./emailDelivery";

it("reports SMTP failure only to the signed-in owner of the target address", async () => {
  const email = accountEmailDelivery(async () => {
    throw new Error("delivery failed");
  });
  const handle = (signedInEmail: string | null) =>
    email.handle(
      new Request("https://server.example.test/api/auth/send-verification-email"),
      async () => {
        try {
          await email.sendEmail({ to: "owner@example.test", subject: "Test", text: "link" });
        } catch {
          /* Better Auth may produce a 500. */
        }
        return new Response(null, { status: 500 });
      },
      async () => signedInEmail,
    );
  expect((await handle("owner@example.test")).status).toBe(503);
  for (const identity of [null, "other@example.test"]) {
    const response = await handle(identity);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: true });
  }
});
