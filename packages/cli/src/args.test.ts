import { describe, expect, it } from "vitest";
import { parseCliArguments } from "./args";
import { renderCliResult } from "./render";

describe("parseCliArguments", () => {
  it("requires the reviewed token before dropping or undoing a held change", () => {
    expect(
      parseCliArguments(["document", "held-change", "note.md", "--as-agent"], {}),
    ).toMatchObject({ verb: "heldNoteChange", path: "note.md", action: "review", actor: "agent" });
    for (const action of ["drop", "undo"]) {
      expect(() =>
        parseCliArguments(["document", "held-change", "note.md", "--action", action], {}),
      ).toThrow("--token");
      expect(() =>
        parseCliArguments(
          ["document", "held-change", "note.md", "--action", action, "--token", "wrong"],
          {},
        ),
      ).toThrow("--token");
      expect(
        parseCliArguments(
          ["document", "held-change", "note.md", "--action", action, "--token", "a".repeat(64)],
          {},
        ),
      ).toMatchObject({ verb: "heldNoteChange", action, token: "a".repeat(64) });
    }
  });
  it("parses the automation host, the move to the server, and incoming webhooks", () => {
    expect(parseCliArguments(["automation", "host"], {})).toMatchObject({ verb: "automationHost" });
    expect(parseCliArguments(["automation", "use-server", "--generation", "3"], {})).toMatchObject({
      verb: "automationUseServer",
      generation: 3,
    });
    expect(() => parseCliArguments(["automation", "use-server"], {})).toThrow(
      "automation use-server requires --generation <n> from dohc automation host",
    );
    for (const generation of ["-1", "1.5", "", " "])
      expect(() =>
        parseCliArguments(["automation", "use-server", "--generation", generation], {}),
      ).toThrow("--generation requires a whole number");
    expect(parseCliArguments(["webhook", "list"], {})).toMatchObject({ verb: "webhookList" });
    expect(parseCliArguments(["secret", "list"], {})).toMatchObject({ verb: "secretList" });
    expect(
      parseCliArguments(["webhook", "create", "Waitlist", "--collection", "forms/waitlist"], {}),
    ).toMatchObject({ verb: "webhookCreate", name: "Waitlist", collection: "forms/waitlist" });
    expect(
      parseCliArguments(
        ["webhook", "create", "Orders", "--collection", "orders", "--action", "record_payment"],
        {},
      ),
    ).toMatchObject({ verb: "webhookCreate", collection: "orders", action: "record_payment" });
    expect(
      parseCliArguments(
        [
          "webhook",
          "create",
          "Waitlist",
          "--collection",
          "waitlist",
          "--form-fields",
          "email, source",
        ],
        {},
      ),
    ).toMatchObject({ verb: "webhookCreate", form: { fields: ["email", "source"] } });
    expect(() =>
      parseCliArguments(
        [
          "webhook",
          "create",
          "Waitlist",
          "--collection",
          "waitlist",
          "--form-fields",
          "email,email",
        ],
        {},
      ),
    ).toThrow();
    expect(() => parseCliArguments(["webhook", "create", "Waitlist"], {})).toThrow(
      "webhook create requires a name and --collection <path>",
    );
    for (const collection of ["/", " ", "\\ /"])
      expect(() =>
        parseCliArguments(["webhook", "create", "Waitlist", "--collection", collection], {}),
      ).toThrow("Choose a Collection folder, not the workspace root.");
    const id = "whk_0123456789abcdef";
    expect(parseCliArguments(["webhook", "update", id, "--pause"], {})).toMatchObject({
      verb: "webhookUpdate",
      webhookId: id,
      paused: true,
    });
    expect(
      parseCliArguments(["webhook", "update", id, "--resume", "--name", "Signups"], {}),
    ).toMatchObject({ verb: "webhookUpdate", paused: false, name: "Signups" });
    expect(() => parseCliArguments(["webhook", "update", id, "--pause", "--resume"], {})).toThrow(
      "choose --pause or --resume, not both",
    );
    for (const argv of [
      ["--name", "--pause", "--resume"],
      ["--name", "--pause", "--name", "New", "--resume"],
    ])
      expect(() => parseCliArguments(["webhook", "update", id, ...argv], {})).toThrow(
        "--name requires a value",
      );
    expect(() => parseCliArguments(["webhook", "update", id], {})).toThrow(
      "webhook update requires --name, --pause, --resume, --signing",
    );
    const whsec = { DOHC_WEBHOOK_SIGNING_SECRET: "whsec_test_5bQ1sJm2vH9kT4pX7cR0yL3n" };
    expect(
      parseCliArguments(
        [
          "webhook",
          "create",
          "Payments",
          "--collection",
          "payments",
          "--signing",
          "stripe",
          "--event-types",
          "checkout.session.completed, invoice.paid",
        ],
        whsec,
      ),
    ).toMatchObject({
      signing: { scheme: "stripe", secret: whsec.DOHC_WEBHOOK_SIGNING_SECRET },
      eventTypes: ["checkout.session.completed", "invoice.paid"],
    });
    expect(() => parseCliArguments(["webhook", "update", id, "--signing", "stripe"], {})).toThrow(
      "--signing reads the signing secret from DOHC_WEBHOOK_SIGNING_SECRET",
    );
    expect(() =>
      parseCliArguments(["webhook", "update", id, "--signing", "paypal"], whsec),
    ).toThrow();
    expect(
      parseCliArguments(
        ["webhook", "update", id, "--signing", "stripe", "--tolerance", "600"],
        whsec,
      ),
    ).toMatchObject({ signing: { scheme: "stripe", toleranceSeconds: 600 } });
    expect(() =>
      parseCliArguments(
        ["webhook", "update", id, "--signing", "github", "--tolerance", "600"],
        whsec,
      ),
    ).toThrow("--tolerance needs --signing stripe");
    expect(
      parseCliArguments(["webhook", "update", id, "--no-signing", "--all-events"], {}),
    ).toMatchObject({ verb: "webhookUpdate", signing: null, eventTypes: null });
    expect(() =>
      parseCliArguments(["webhook", "update", id, "--signing", "stripe", "--no-signing"], whsec),
    ).toThrow("choose --signing or --no-signing, not both");
    expect(parseCliArguments(["webhook", "rotate", id], {})).toMatchObject({
      verb: "webhookRotate",
      webhookId: id,
    });
    expect(parseCliArguments(["webhook", "delete", id], {})).toMatchObject({
      verb: "webhookDelete",
      webhookId: id,
    });
    expect(() => parseCliArguments(["webhook", "delete"], {})).toThrow(
      "webhook delete requires a webhook id",
    );
    expect(() => parseCliArguments(["webhook", "delete", "Waitlist"], {})).toThrow(
      "Invalid webhook ID.",
    );
  });

  it("reads --help as verb input once operands start", () => {
    expect(
      parseCliArguments(["chat", "post", "general", "Use", "-h", "for", "help"], {}),
    ).toMatchObject({
      verb: "post",
      body: "Use -h for help",
    });
    expect(() => parseCliArguments(["chat", "post", "general", "--help", "me"], {})).toThrow(
      "unknown chat post option '--help'; put options first, then --, then text that starts with a dash",
    );
    expect(() => parseCliArguments(["chat", "reply", "th_a", "---", "Report"], {})).toThrow(
      "unknown chat reply option '---'; put options first, then --, then text that starts with a dash",
    );
    expect(
      parseCliArguments(
        ["chat", "reply", "th_a", "--needs-decision", "--as-agent", "--", "--- Report"],
        {},
      ),
    ).toMatchObject({
      actor: "agent",
      verb: "reply",
      needsDecision: true,
      body: "--- Report",
    });
    expect(() => parseCliArguments(["dataset", "list", "--foo"], {})).toThrow(
      /^unknown dataset list option '--foo'$/,
    );
    expect(() => parseCliArguments(["app", "prepare", "-h", "{}"], {})).toThrow(
      "app prepare does not accept '{}'",
    );
  });
});

it("needs a preview's token to trash or keep an ended share's copy, and prints what only it holds", () => {
  expect(parseCliArguments(["ended-copy", "preview", "ws-1"], {})).toMatchObject({
    verb: "endedCopyPreview",
    copyId: "ws-1",
  });
  for (const [action, verb] of [
    ["trash", "endedCopyTrash"],
    ["keep", "endedCopyKeep"],
  ] as const) {
    expect(() => parseCliArguments(["ended-copy", action, "ws-1"], {})).toThrow("--preview-token");
    expect(() => parseCliArguments(["ended-copy", action], {})).toThrow("workspace id");
    expect(
      parseCliArguments(["ended-copy", action, "ws-1", "--preview-token", "t1"], {}),
    ).toMatchObject({ verb, copyId: "ws-1", previewToken: "t1" });
  }
  const text = renderCliResult("endedCopyPreview", {
    ...{ ok: true, copyId: "ws-1", name: "Trip", folder: "/files/Trip", membership: true },
    ...{ unsent: ["a.md"], unsentTotal: 3, unsentComplete: false },
    ...{ recoveryCopies: 2, recoveryFolders: [".dohc/local/recovery"] },
    ...{ typing: true, secrets: true, previewToken: "t1" },
  } as const);
  for (const part of [
    "Your membership ended.",
    "2 recovery copies may hold edits the owner never got.",
    "  .dohc/local/recovery",
    "3 files may exist only here:\n  a.md\n  and 2 more",
    "couldn't check every file",
    "That can't be undone.",
    "dohc ended-copy trash ws-1 --preview-token t1",
    "dohc ended-copy keep ws-1 --preview-token t1",
  ])
    expect(text).toContain(part);
});
