import { describe, expect, it } from "vitest";
import { noticeRows, type NoticeWindow } from "./noticeRows";
import type { ShellError } from "./useShellError";

const AT = Date.UTC(2026, 11, 17, 4, 0, 0);
const TIME = "Time: 2026-12-17T04:00:00.000Z";
const NOOP = () => undefined;

const WINDOWS: ReadonlyArray<{ name: string; window: NoticeWindow; facts: string[] }> = [
  {
    name: "a canvas home",
    window: { kind: "home", workspace: "Shop", folder: "/home/sam/Shop", dohc: "0.9.0 (nightly)" },
    facts: ["Workspace: Shop", "Folder: /home/sam/Shop", "dohc: 0.9.0 (nightly)"],
  },
  {
    name: "a shared view",
    window: { kind: "shared", shareId: "share-1" },
    facts: ["Share id: share-1"],
  },
  { name: "no workspace", window: { kind: "none" }, facts: [] },
];

const row = (error: Omit<ShellError, "id" | "atMs" | "seen">): ShellError => ({
  id: "row-1",
  atMs: AT,
  seen: false,
  ...error,
});

// What useUpdateFailureNotices files when a Linux package's installer fails.
const COMMAND = "sudo apt install '/tmp/dohc_0.9.1_amd64.deb'";
const installFailure = row({
  kind: "update",
  title: "dohc could not install the update",
  message: "Run this command in a terminal to install it.",
  command: COMMAND,
  details: [["Cause", "Command pkexec exited with code 1"]],
  retry: NOOP,
});

// What reportShareCapture files when a shared view's changes did not reach the share.
const shareCapture = row({
  kind: "share-capture",
  identity: "share-capture:w:share-1",
  title: "Changes kept on this computer",
  message: "dohc could not confirm these changes reached the share.",
  details: [
    ["File", "notes/a.md", 10],
    ["File", "notes/b.md", 10],
  ],
  retry: null,
});

describe.each(WINDOWS)("Notices rows in $name", ({ window, facts }) => {
  it("shows an update's install command and copies it in Copy details", () => {
    const [shown] = noticeRows([installFailure], window, "linux");
    expect(shown).toMatchObject({ command: COMMAND, canRetry: true });
    expect(shown!.copy).toEqual({
      report: [
        "Error: Run this command in a terminal to install it.",
        "Title: dohc could not install the update",
        `Command: ${COMMAND}`,
        "Cause: Command pkexec exited with code 1",
        ...facts,
        "Platform: linux",
        TIME,
      ].join("\n"),
    });
  });

  it("lists a share capture's files and copies them as file paths", () => {
    const [shown] = noticeRows([shareCapture], window, "linux");
    expect(shown).toMatchObject({
      filePaths: ["notes/a.md", "notes/b.md"],
      copy: { label: "Copy file paths", text: "notes/a.md\nnotes/b.md" },
    });
  });

  it("carries every field a row can have", () => {
    const target = { to: "file", path: "notes/a.md" } as const;
    const shown = noticeRows(
      [
        row({
          tone: "warning",
          stays: true,
          title: "Title",
          message: "Message",
          lastLine: "And 3 more.",
          paths: ["a.md"],
          rows: ["Sam can edit"],
          lead: "That did not run.",
          retry: NOOP,
          retryBusy: true,
          retryStays: true,
          action: {
            label: "Open",
            run: NOOP,
            afterRetry: true,
            additional: [{ label: "Show folder", run: NOOP }],
            busy: 1,
            stays: true,
          },
          target,
          read: true,
          noDismiss: true,
        }),
      ],
      window,
      "linux",
    );
    expect(shown).toEqual([
      {
        id: "row-1",
        tone: "warning",
        stays: true,
        title: "Title",
        message: "Message",
        lastLine: "And 3 more.",
        paths: ["a.md"],
        rows: ["Sam can edit"],
        lead: "That did not run.",
        copy: {
          report: ["Path: a.md", "Change: Sam can edit", ...facts, "Platform: linux", TIME].join(
            "\n",
          ),
        },
        atMs: AT,
        canRetry: true,
        retryBusy: true,
        retryStays: true,
        actionLabel: "Open",
        actionAfterRetry: true,
        additionalActionLabels: ["Show folder"],
        actionBusy: 1,
        actionStays: true,
        seen: false,
        read: true,
        noDismiss: true,
        target,
      },
    ]);
  });

  it("gives a change of state no Copy details", () => {
    const [shown] = noticeRows(
      [row({ tone: "warning", change: true, message: "You can now only view.", retry: null })],
      window,
      "linux",
    );
    expect(shown).not.toHaveProperty("copy");
    expect(shown).toMatchObject({ message: "You can now only view.", canRetry: false });
  });
});
