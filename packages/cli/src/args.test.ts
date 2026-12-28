import { describe, expect, it } from "vitest";
import { parseCliArguments } from "./args";
import { executeCli } from "./index";
import { renderCliResult } from "./render";

it("distinguishes a partial Incoming listing from an empty one", () => {
  const result = { exists: true, items: [], hasMore: true };
  expect(renderCliResult("inboxList", result)).toContain("when indexing finishes");
  expect(renderCliResult("inboxList", { ...result, hasMore: false })).toBe("Incoming is empty.");
});

it("places a comparison instead of a work link and rejects mixed targets", () => {
  const decision = {
    threadId: "th_1",
    messageId: "msg_2",
    images: [
      { option: "Day", path: "z.png" },
      { option: "Night", path: "a.png" },
    ],
  };
  const command = ["canvas", "place", "--decision", JSON.stringify(decision)];
  const bounds = { x: 20, y: 40, width: 780, height: 510 };
  expect(parseCliArguments([...command, "--bounds", JSON.stringify(bounds)], {})).toMatchObject({
    verb: "canvasPlace",
    decision,
    bounds,
  });
  for (const extra of [["a".repeat(43)], ["--view", '{"kind":"table"}']])
    expect(() => parseCliArguments([...command, ...extra], {})).toThrow();
});

it("parses Access refresh without operands", () => {
  expect(parseCliArguments(["access", "refresh"], {})).toMatchObject({ verb: "accessRefresh" });
  for (const extra of ["workspace", "sharing-open"])
    expect(() => parseCliArguments(["access", "refresh", extra], {})).toThrow();
});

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
  it("parses Access references and pages without workspace or account selectors", () => {
    expect(
      parseCliArguments(
        ["access", "object", '{"kind":"path","path":"Notes/a.md"}', "--cursor", "page"],
        {},
      ),
    ).toMatchObject({
      verb: "accessObject",
      ref: { kind: "path", path: "Notes/a.md", versionId: null },
      cursor: "page",
    });
    expect(parseCliArguments(["access", "sharing", "received"], {})).toMatchObject({
      verb: "accessSharing",
      lane: "received",
    });
    expect(() =>
      parseCliArguments(
        ["access", "object", '{"kind":"path","path":"a","workspaceId":"other"}'],
        {},
      ),
    ).toThrow();
    expect(() => parseCliArguments(["access", "sharing", "other"], {})).toThrow();
  });
  it("parses automation list and an explicit switch base, consent, and retry id", () => {
    expect(parseCliArguments(["automation", "list", "Tasks"], {})).toMatchObject({
      verb: "automationList",
      collectionPath: "Tasks",
    });
    expect(
      parseCliArguments(
        [
          "automation",
          "switch",
          "Tasks",
          "stamp",
          "off",
          "--base",
          "a".repeat(64),
          "--submit-id",
          "switch-1",
          "--reformat",
        ],
        {},
      ),
    ).toMatchObject({
      verb: "automationSwitch",
      collectionPath: "Tasks",
      automation: "stamp",
      enabled: false,
      expectedContentHash: "a".repeat(64),
      submitId: "switch-1",
      reformat: true,
    });
    expect(() => parseCliArguments(["automation", "switch", "Tasks", "stamp", "off"], {})).toThrow(
      "--base",
    );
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
  it("parses the read verbs and global actor options", () => {
    expect(parseCliArguments(["chat", "groups"], {})).toEqual({
      actor: "human",
      json: false,
      verb: "groups",
    });
    expect(
      parseCliArguments(["--json", "chat", "show", "msg_ab", "--peek"], {
        DOHC_CHAT_ACTOR: "agent",
      }),
    ).toEqual({
      actor: "agent",
      json: true,
      verb: "show",
      target: "msg_ab",
      peek: true,
    });
    expect(parseCliArguments(["chat", "threads", "engineering", "--as-agent"], {})).toEqual({
      actor: "agent",
      json: false,
      verb: "threads",
      group: "engineering",
    });
    expect(parseCliArguments(["chat", "inbox"], {})).toEqual({
      actor: "human",
      json: false,
      verb: "inbox",
    });
  });

  it("parses an agent's work report and refuses a bad status or link", () => {
    expect(
      parseCliArguments(
        [
          "chat",
          "post",
          "general",
          "--as-agent",
          "--work",
          "working",
          "--link",
          "https://example.com/threads/7",
          "Fixing the login redirect",
        ],
        {},
      ),
    ).toMatchObject({
      actor: "agent",
      verb: "post",
      work: { status: "working", url: "https://example.com/threads/7" },
      body: "Fixing the login redirect",
    });
    const reply = parseCliArguments(
      ["chat", "reply", "th_a", "--as-agent", "--work", "done", "Merged"],
      {},
    );
    expect(reply).toMatchObject({ verb: "reply", work: { status: "done" } });
    expect(parseCliArguments(["chat", "reply", "th_a", "Merged"], {})).not.toHaveProperty("work");
    expect(() =>
      parseCliArguments(["chat", "reply", "th_a", "--work", "paused", "Merged"], {}),
    ).toThrow("--work requires one of: working, waiting, done, failed, stopped");
    expect(() =>
      parseCliArguments(["chat", "reply", "th_a", "--link", "https://example.com", "Merged"], {}),
    ).toThrow("--link needs --work <status>");
    expect(() =>
      parseCliArguments(
        ["chat", "reply", "th_a", "--work", "done", "--link", "file:///etc/passwd", "Merged"],
        {},
      ),
    ).toThrow(
      "--link requires an http or https address in plain ASCII with no spaces; percent-encode other characters",
    );
  });

  it("parses a poll's choices and the answer that picks one", () => {
    expect(
      parseCliArguments(
        [
          "chat",
          "post",
          "trip",
          "--option",
          "7am direct",
          "--option",
          "2pm with a stop",
          "Which fare?",
        ],
        {},
      ),
    ).toEqual({
      actor: "human",
      json: false,
      verb: "post",
      group: "trip",
      attachments: [],
      needsDecision: true,
      options: ["7am direct", "2pm with a stop"],
      body: "Which fare?",
    });
    expect(
      parseCliArguments(
        [
          "chat",
          "reply",
          "thread-1",
          "--resolve",
          "message-1",
          "--choose",
          "7am direct",
          "The early one.",
        ],
        {},
      ),
    ).toEqual({
      actor: "human",
      json: false,
      verb: "reply",
      thread: "thread-1",
      attachments: [],
      needsDecision: false,
      resolve: "message-1",
      choose: "7am direct",
      body: "The early one.",
    });
    expect(() =>
      parseCliArguments(["chat", "reply", "thread-1", "--choose", "7am direct", "x"], {}),
    ).toThrow(/--choose needs --resolve/);
  });

  it("parses post and reply write options", () => {
    expect(
      parseCliArguments(
        [
          "chat",
          "post",
          "engineering",
          "--title",
          "Conflict policy",
          "--attach",
          "plans/q3.md",
          "--attach",
          "notes.md",
          "--needs-decision",
          "Please review",
        ],
        {},
      ),
    ).toEqual({
      actor: "human",
      json: false,
      verb: "post",
      group: "engineering",
      title: "Conflict policy",
      attachments: ["plans/q3.md", "notes.md"],
      needsDecision: true,
      body: "Please review",
    });

    expect(
      parseCliArguments(
        [
          "chat",
          "reply",
          "th_8f2",
          "--to",
          "msg_a1",
          "--resolve",
          "msg_old",
          "--attach",
          "report.md",
          "-",
        ],
        {},
      ),
    ).toEqual({
      actor: "human",
      json: false,
      verb: "reply",
      thread: "th_8f2",
      to: "msg_a1",
      resolve: "msg_old",
      attachments: ["report.md"],
      needsDecision: false,
      body: "-",
    });
  });

  it("parses react, grep, and export", () => {
    expect(parseCliArguments(["chat", "react", "msg_a", "👍"], {})).toMatchObject({
      verb: "react",
      message: "msg_a",
      emoji: "👍",
    });
    expect(
      parseCliArguments(["chat", "react", "msg_a", "👍", "--agent", "Helper"], {}),
    ).toMatchObject({ verb: "react", agent: "Helper" });
    expect(
      parseCliArguments(
        [
          "chat",
          "grep",
          "BlockId",
          "--group",
          "engineering",
          "--thread",
          "th_8",
          "--from",
          "agent",
          "--since",
          "7d",
          "-i",
          "-l",
          "-C",
          "2",
          "--limit",
          "25",
          "--regex",
        ],
        {},
      ),
    ).toEqual({
      actor: "human",
      json: false,
      verb: "grep",
      pattern: "BlockId",
      group: "engineering",
      thread: "th_8",
      from: "agent",
      since: "7d",
      ignoreCase: true,
      filesWithMatches: true,
      context: 2,
      limit: 25,
      regex: true,
    });
    expect(
      parseCliArguments(["chat", "export", "--group", "eng", "--out", "exports"], {}),
    ).toMatchObject({
      verb: "export",
      scope: { kind: "group", group: "eng" },
      outDir: "exports",
    });
  });

  it("accepts a literal grep pattern beginning with dashes after the terminator", () => {
    expect(parseCliArguments(["--json", "chat", "grep", "--", "--as-agent"], {})).toEqual({
      actor: "human",
      json: true,
      verb: "grep",
      pattern: "--as-agent",
      ignoreCase: false,
      filesWithMatches: false,
      context: 0,
      limit: 100,
      regex: false,
    });
    expect(() => parseCliArguments(["chat", "grep", "--", "--literal", "extra"], {})).toThrow(
      "grep does not accept 'extra' after the pattern",
    );
  });

  it("keeps global-looking body text after the option terminator", () => {
    expect(parseCliArguments(["chat", "post", "general", "--", "--json"], {})).toMatchObject({
      verb: "post",
      json: false,
      body: "--json",
    });
  });

  it("does not consume verb option values that look like global flags", () => {
    expect(
      parseCliArguments(
        [
          "chat",
          "post",
          "general",
          "--title",
          "--json",
          "--attach",
          "--as-agent",
          "Body",
          "--json",
        ],
        {},
      ),
    ).toEqual({
      actor: "human",
      json: true,
      verb: "post",
      group: "general",
      title: "--json",
      attachments: ["--as-agent"],
      needsDecision: false,
      body: "Body",
    });
  });

  it("continues to accept global flags after verb operands", () => {
    expect(
      parseCliArguments(["chat", "reply", "th_one", "Reply body", "--as-agent", "--json"], {}),
    ).toMatchObject({
      actor: "agent",
      json: true,
      verb: "reply",
      thread: "th_one",
      body: "Reply body",
    });
  });

  it("asks for help without parsing the verb's arguments", () => {
    expect(parseCliArguments([], {})).toEqual({ help: [] });
    expect(parseCliArguments(["-h"], {})).toEqual({ help: [] });
    expect(parseCliArguments(["chat"], {})).toEqual({ help: ["chat"] });
    expect(parseCliArguments(["--help", "dataset"], {})).toEqual({ help: ["dataset"] });
    expect(parseCliArguments(["chat", "reply", "--help"], {})).toEqual({ help: ["chat", "reply"] });
    expect(parseCliArguments(["chat", "--help", "post"], {})).toEqual({ help: ["chat", "post"] });
  });

  it("adds to the Incoming folder and points the old inbox command at it", () => {
    expect(
      parseCliArguments(["incoming", "add", "--title", "Follow up", "Send it"], {}),
    ).toMatchObject({
      verb: "inboxAdd",
      title: "Follow up",
      body: "Send it",
    });
    expect(() => parseCliArguments(["inbox", "add", "--title", "Follow up"], {})).toThrow(
      "'dohc inbox' is now 'dohc incoming'; run dohc incoming --help",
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

  it("reads --help as text after the terminator or as a flag value", () => {
    expect(parseCliArguments(["chat", "post", "general", "--", "--help"], {})).toMatchObject({
      verb: "post",
      body: "--help",
    });
    expect(
      parseCliArguments(["chat", "post", "general", "--title", "--help", "Body"], {}),
    ).toMatchObject({
      verb: "post",
      title: "--help",
      body: "Body",
    });
  });

  it("requires the fields the CLI cannot ask for later", () => {
    expect(() =>
      parseCliArguments(["dataset", "prepareRecovery", JSON.stringify({ workspaceId: "w" })], {}),
    ).toThrow("dataset prepareRecovery requires sourcePath");
    expect(() =>
      parseCliArguments(
        ["dataset", "list", JSON.stringify({ workspaceId: "w", action: "delete" })],
        {},
      ),
    ).toThrow("dataset list arguments must not name another action");
  });

  it("accepts a renamed app verb's own name or its request action", () => {
    const selection = { workspaceId: "w", grantId: "g" };
    for (const action of ["responses", "list"]) {
      expect(
        parseCliArguments(["app", "responses", JSON.stringify({ ...selection, action })], {}),
      ).toMatchObject({
        verb: "ownerAppResponses",
        request: { action: "list" },
      });
    }
    expect(() =>
      parseCliArguments(["app", "responses", JSON.stringify({ ...selection, action: "undo" })], {}),
    ).toThrow("app responses arguments must not name another action");
  });

  it("returns distinct input errors", () => {
    expect(() => parseCliArguments(["chat", "reply", "th_a"], {})).toThrow(
      "reply requires a body or '-' for stdin",
    );
    expect(() => parseCliArguments(["chat", "grep", "term", "--limit", "0"], {})).toThrow(
      "--limit requires a positive whole number",
    );
    expect(() =>
      parseCliArguments(["chat", "export", "--all", "--thread", "th_a", "--out", "exports"], {}),
    ).toThrow("export accepts only one");
  });
});

it("parses an optional chat mention subject and cursor without changing the chat capability", () => {
  expect(parseCliArguments(["chat", "file-mentions"], {})).toMatchObject({
    verb: "chatFileMentions",
  });
  expect(
    parseCliArguments(
      ["chat", "file-mentions", "--subject", '{"path":"notes/a.md"}', "--cursor", "sealed"],
      {},
    ),
  ).toMatchObject({ verb: "chatFileMentions", subject: { path: "notes/a.md" }, cursor: "sealed" });
  expect(() =>
    parseCliArguments(
      ["chat", "file-mentions", "--subject", '{"workspaceId":"other","objectId":"file"}'],
      {},
    ),
  ).toThrow();
});

it("links and resolves a record without turning a text id into a number", () => {
  for (const recordId of ["7", 7, 0]) {
    expect(
      parseCliArguments(
        [
          "chat",
          "link",
          "--path",
          "Signups",
          "--record",
          JSON.stringify(recordId),
          "--table",
          "people",
        ],
        {},
      ),
    ).toMatchObject({
      verb: "link",
      target: { kind: "path", path: "Signups", tableId: "people", recordId },
    });
  }
  const ref = "z".repeat(43);
  expect(parseCliArguments(["links", "work", ref], {})).toMatchObject({
    verb: "linksWork",
    references: [ref],
  });
  const dashed = "--" + "x".repeat(41);
  const canvasFolder = "canvas-11111111-1111-4111-8111-111111111111";
  expect(parseCliArguments(["canvas", "list"], {})).toMatchObject({ verb: "canvasList" });
  expect(parseCliArguments(["canvas", "show"], {})).toMatchObject({ verb: "canvasRead" });
  expect(parseCliArguments(["canvas", "show", "--canvas", canvasFolder], {})).toMatchObject({
    verb: "canvasRead",
    canvas: canvasFolder,
  });
  expect(parseCliArguments(["canvas", "place", "--", dashed], {})).toMatchObject({
    verb: "canvasPlace",
    reference: dashed,
  });
  expect(
    parseCliArguments(["canvas", "place", "--canvas", canvasFolder, "--", dashed], {}),
  ).toMatchObject({
    verb: "canvasPlace",
    reference: dashed,
    canvas: canvasFolder,
  });
  const widgetId = "22222222-2222-4222-8222-222222222222";
  const revision = "a".repeat(64);
  const view = { kind: "calendar", field: "33333333-3333-4333-8333-333333333333" };
  const bounds = { x: -20, y: 0, width: 400, height: 300 };
  const setup = ["--view", JSON.stringify(view), "--bounds", JSON.stringify(bounds)];
  expect(parseCliArguments(["canvas", "place", ref, ...setup], {})).toMatchObject({
    verb: "canvasPlace",
    reference: ref,
    view,
    bounds,
  });
  const widget = [widgetId, "--revision", revision, "--canvas", canvasFolder];
  expect(parseCliArguments(["canvas", "update", ...widget, ...setup], {})).toMatchObject({
    verb: "canvasUpdate",
    canvas: canvasFolder,
    widgetId,
    revision,
    view,
    bounds,
  });
  expect(parseCliArguments(["canvas", "remove", ...widget], {})).toMatchObject({
    verb: "canvasRemove",
    canvas: canvasFolder,
    widgetId,
    revision,
  });
  for (const args of [
    ["update", ...widget],
    ["update", widgetId, ...setup],
    ["update", ...widget, "--view", "board"],
    ["update", ...widget, "--bounds", '{"x":0}'],
    ["remove", widgetId],
    ["remove", ...widget, "other"],
    ["place", ref, "--view", '{"kind":"gallery"}'],
  ])
    expect(() => parseCliArguments(["canvas", ...args], {}), args.join(" ")).toThrow();
  expect(() => parseCliArguments(["canvas", "list", "other"], {})).toThrow();
  expect(() => parseCliArguments(["canvas", "show", "--canvas", "not-a-canvas"], {})).toThrow();
  expect(() => parseCliArguments(["canvas", "place", ref, "--canvas", "bad"], {})).toThrow();
  expect(() => parseCliArguments(["canvas", "show", "other"], {})).toThrow();
  expect(() => parseCliArguments(["canvas", "place", "path"], {})).toThrow();
  expect(() => parseCliArguments(["canvas", "place", ref, "other"], {})).toThrow();
  expect(
    parseCliArguments(
      ["links", "work", "--workspace", "ws-1", "--agent-id", "chief", "--json", "--", dashed],
      {},
    ),
  ).toMatchObject({ verb: "linksWork", references: [dashed], workspaceId: "ws-1" });
  for (const args of [
    ["links", "work"],
    ["links", "work", "no"],
    ["chat", "link", "--group", "club", "--record", "0"],
    ["chat", "link", "--path", "club", "--record", "9007199254740992"],
    ["chat", "link", "--path", "club", "--record", "false"],
  ])
    expect(() => parseCliArguments(args, {})).toThrow();
});

it("takes the usual group operand for Links and continues without a page-size option", () => {
  expect(parseCliArguments(["chat", "links", "#general", "--cursor", "sealed"], {})).toMatchObject({
    verb: "chatLinks",
    group: "#general",
    cursor: "sealed",
  });
  for (const args of [
    [],
    ["general", "extra"],
    ["--channel-wire-id", "wire"],
    ["general", "--limit", "20"],
  ]) {
    expect(() => parseCliArguments(["chat", "links", ...args], {})).toThrow();
  }
});

it("parses workspace status with global flags and rejects extra operands", () => {
  expect(parseCliArguments(["workspace", "status"], {})).toMatchObject({
    verb: "workspaceStatus",
    json: false,
  });
  expect(
    parseCliArguments(["workspace", "status", "--workspace", "ws-1", "--json"], {}),
  ).toMatchObject({
    verb: "workspaceStatus",
    workspaceId: "ws-1",
    json: true,
  });
  expect(() => parseCliArguments(["workspace", "status", "extra"], {})).toThrow();
});

it("parses browser verbs from JSON or stdin and rejects invalid action or profile-on-reopen", () => {
  expect(
    parseCliArguments(["browser", "open", '{"url":"https://shop.example/"}'], {}),
  ).toMatchObject({
    verb: "browser",
    request: { action: "open", url: "https://shop.example/" },
  });
  const stdin = parseCliArguments(["browser", "status", "-"], {});
  expect("stdinJson" in stdin && stdin.stdinJson('{"placementId":"card"}')).toEqual({
    verb: "browser",
    request: { action: "status", placementId: "card" },
  });
  for (const args of [
    ["browser", "open", "{}"],
    ["browser", "open", '{"action":"close","url":"https://shop.example/"}'],
    [
      "browser",
      "open",
      '{"url":"https://shop.example/","placementId":"card","profile":"incognito"}',
    ],
  ])
    expect(() => parseCliArguments(args, {})).toThrow();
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

it("names a private copy only outside its folder, and prints what needs a decision", () => {
  expect(parseCliArguments(["copy", "create", "checkout"], {})).toMatchObject({
    verb: "privateCopyCreate",
    name: "checkout",
  });
  expect(parseCliArguments(["copy", "create", "checkout"], {})).not.toHaveProperty("empty");
  expect(parseCliArguments(["copy", "create", "checkout", "--empty"], {})).toMatchObject({
    empty: true,
  });
  expect(() => parseCliArguments(["copy", "create"], {})).toThrow("requires a name");
  for (const [action, verb] of [
    ["update", "privateCopyUpdate"],
    ["review", "privateCopyReview"],
    ["merge", "privateCopyMerge"],
    ["finish", "privateCopyFinish"],
  ] as const) {
    expect(parseCliArguments(["copy", action], {})).not.toHaveProperty("name");
    expect(parseCliArguments(["copy", action, "checkout"], {})).toMatchObject({
      verb,
      name: "checkout",
    });
    expect(() => parseCliArguments(["copy", action, "checkout", "extra"], {})).toThrow();
  }
  expect(parseCliArguments(["copy", "finish", "--discard"], {})).toMatchObject({ discard: true });
  expect(parseCliArguments(["copy", "resolve", "a.md", "--keep", "workspace"], {})).toMatchObject({
    ...{ verb: "privateCopyResolve", file: "a.md", keep: "workspace" },
  });
  for (const args of [["a.md"], ["a.md", "--keep", "both"], ["--keep", "copy"]])
    expect(() => parseCliArguments(["copy", "resolve", ...args], {})).toThrow("copy resolve");

  const review = renderCliResult("privateCopyReview", {
    ...{ ok: true, name: "checkout", workspace: "Shop" },
    ...{ folder: "/copies/checkout", workspaceFolder: "/files/Shop" },
    changes: [
      { path: "b.md", from: "a.md", change: "moved", edited: true },
      { path: "c.md", change: "edited" },
    ],
    ...{ changesTotal: 5, conflicts: ["d.md"], notMerged: [".env"], mergeStopped: true },
  } as const);
  for (const part of [
    "A merge stopped partway.",
    "checkout changed 5 files since its last update:\n  moved and edited a.md to b.md\n  edited c.md\n  and 3 more",
    "1 file changed in both. The copy keeps its own until you choose:\n  d.md",
    "A merge leaves these behind:\n  .env",
    "/copies/checkout",
    "/files/Shop",
  ])
    expect(review).toContain(part);
  const noRecords = { records: [], recordsLeftOut: [] };
  expect(
    renderCliResult("privateCopyUpdate", {
      ...{ ok: true, name: "checkout", updated: 0, conflicts: ["d.md"], notUpdated: ["big.csv"] },
      ...noRecords,
    } as const),
  ).toMatch(
    /^checkout already has the workspace's other changes\.\n1 file changed in both\.[^]*the ones it has:\n  big\.csv$/u,
  );
  expect(
    renderCliResult("privateCopyUpdate", {
      ...{ ok: true, name: "checkout", updated: 0, conflicts: [], notUpdated: ["big.csv"] },
      ...noRecords,
    } as const),
  ).toMatch(/^checkout already has the workspace's other changes\.\n/u);
  const created = renderCliResult("privateCopyCreate", {
    ...{ ok: true, name: "checkout", workspace: "Shop", folder: "/copies/checkout", files: 2 },
    ...{ leftOut: [], leftOutTotal: 0 },
    records: [{ name: "Orders", file: "/copies/checkout/records.sqlite", savedAtMs: 0 }],
    recordsLeftOut: [{ name: "Stock", reason: "It is archived." }],
  } as const);
  expect(created).toContain(
    "Records in the copy, each a SQLite database:\n  Orders, as of 1970-01-01T00:00:00.000Z: /copies/checkout/records.sqlite\nRecords that didn't come:\n  Stock: It is archived.",
  );
  expect(
    renderCliResult("privateCopyMerge", {
      ...{ ok: true, outcome: "nothing", name: "checkout", workspace: "Shop" },
      notMerged: [".env"],
    } as const),
  ).toBe("Shop already has every other change in checkout.\nA merge leaves these behind:\n  .env");
  expect(
    renderCliResult("privateCopyMerge", {
      ...{ ok: true, outcome: "asked", name: "checkout", workspace: "Shop", notMerged: [] },
      message: "dohc asked the person at this computer about 1 file in checkout.",
      ...{ asked: [{ path: "a.md", change: "added" }], askedTotal: 1 },
    } as const),
  ).toBe("dohc asked the person at this computer about 1 file in checkout.\n  added a.md");
  const copy = { name: "checkout", workspace: "Shop", folder: "/copies/checkout", createdAtMs: 0 };
  expect(
    renderCliResult("privateCopyList", {
      ok: true,
      copies: [
        {
          ...{ ...copy, state: "ready", mergeStopped: false },
          lastMerge: { askedAtMs: 0, state: "merged", files: 3, leftOut: 1 },
        },
      ],
    }),
  ).toContain("Last asked to merge 1970-01-01T00:00:00.000Z: merged 3 files, left 1 out.");
  expect(
    renderCliResult("privateCopyMerge", {
      ...{ ok: true, outcome: "merged", name: "checkout", workspace: "Shop", notMerged: [] },
      ...{ notApproved: ["b.md"], notApprovedTotal: 3 },
      ...{ changes: [{ path: "a.md", change: "added" }], changesTotal: 1 },
    } as const),
  ).toBe(
    "Merged 1 file into Shop:\n  added a.md\nThe person left these out, so they stay in the copy:\n  b.md\n  and 2 more",
  );
});

it("fails a merge nobody has answered yet, so a script stops there", async () => {
  const merge = (outcome: "asked" | "merged") =>
    executeCli({
      argv: ["copy", "merge"],
      env: {},
      request: async () => ({
        ...{ ok: true, outcome, name: "checkout", workspace: "Shop", notMerged: [] },
        ...(outcome === "asked"
          ? { message: "dohc asked.", asked: [], askedTotal: 0 }
          : { changes: [], changesTotal: 0, notApproved: [], notApprovedTotal: 0 }),
      }),
    });
  expect(await merge("asked")).toMatchObject({ exitCode: 1, stdout: "dohc asked.\n" });
  expect(await merge("merged")).toMatchObject({ exitCode: 0 });
});

it("names the change that lists older ones", () => {
  expect(parseCliArguments(["history", "list", "--before", "change-1"])).toMatchObject({
    verb: "moments",
    before: "change-1",
  });
  expect(() => parseCliArguments(["history", "list", "--before", " "])).toThrow(
    "--before must not be empty",
  );
  const change = (id: string) => ({
    id,
    recordedAtMs: 1,
    source: "workspace-engine" as const,
    operation: "write" as const,
    path: "notes.md",
    versionId: "main",
    fileCount: 1 as const,
  });
  const result = {
    changes: [change("change-3"), change("change-2")],
    count: 2,
    totalAvailable: 3,
    hasMore: true,
    cursorMs: 1,
  };
  expect(renderCliResult("moments", result).split("\n").at(-1)).toBe(
    "There are older changes. Add --before change-2 to list them.",
  );
  expect(renderCliResult("moments", { ...result, hasMore: false })).not.toContain("--before");
});
