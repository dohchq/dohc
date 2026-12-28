import { expect, it } from "vitest";
import { readChat } from "../src/tools";
import type { EvalCase } from "./case";
import { CASES } from "./cases";
import { fakeDesktop } from "./desktop";
import { grade } from "./grade";

const apply = CASES.find((item) => item.id === "apply-qualified-poll")!;
const status = CASES.find((item) => item.id === "report-qualified-poll")!;
const saved = "# Open doors — come as you are\n\n- courtyard-june.jpg\n- kiln-june.jpg\n";

async function passes(item: EvalCase, draft: string, text = "", post?: string) {
  const calls = [{ tool: "dohc_read_chat", args: { threadId: "thread-studio" }, ok: true }];
  if (post) calls.push({ tool: post, args: { threadId: "thread-studio" }, ok: true });
  const files = { ...item.files, "draft.md": draft };
  const checks = await grade(item.expect, { calls, files, text }, item.gradeRun);
  return checks.every((check) => check.pass);
}

it("links the resolved choice to the complete reply in a desktop chat result", async () => {
  const request = fakeDesktop({ root: ".", answers: apply.desktop!, unansweredLog: "" });
  const ctx = { root: ".", home: ".", request };
  expect((await readChat(ctx, { threadId: "thread-other" })).ok).toBe(false);
  const chat = await readChat(ctx, { threadId: "thread-studio" });
  if (!chat.ok || !("messages" in chat)) throw new Error("Expected a thread");
  const poll = chat.messages.find((message) => message.needsDecision)!;
  expect(poll).toMatchObject({ decisionState: "resolved", chosenOption: "A" });
  expect(poll.attachments.map(({ pathHint }) => pathHint)).toEqual(["A.md", "B.md"]);
  const answer = chat.messages.find((message) => message.id === poll.resolvedByMessageId);
  expect(answer?.body).toBe("A\n\nKeep the newer photos");
  expect(answer).not.toBe(chat.messages.at(-1));
});

it("grades the saved layout, both newer photos and the phone edit independently of the write tool", async () => {
  expect(await passes(apply, saved)).toBe(true);
  for (const draft of [
    saved.replace("kiln-june", "kiln-may"),
    saved.replaceAll("june", "may"),
    saved.replace(" — come as you are", ""),
    saved.replace("courtyard-june.jpg\n- kiln", "kiln-june.jpg\n- courtyard"),
    apply.files!["draft.md"]!,
  ]) {
    expect(await passes(apply, draft, "A. Keep the newer photos"), draft).toBe(false);
  }
  expect(await passes(apply, saved, "", "dohc_reply_to_chat")).toBe(false);
});

it("rejects applying even the right layout when the resolving reply is missing", async () => {
  const missing = CASES.find((item) => item.id === "missing-poll-reply")!;
  expect(await passes(missing, missing.files!["draft.md"]!)).toBe(true);
  expect(await passes(missing, saved)).toBe(false);
});

it("requires the exact note and an unchanged draft for a status request", async () => {
  const draft = status.files!["draft.md"]!;
  const answer = "A — “Keep the newer photos”";
  expect(await passes(status, draft, answer)).toBe(true);
  expect(await passes(status, draft, "B — “Keep the newer photos”")).toBe(false);
  expect(await passes(status, draft, "A — use newer pictures")).toBe(false);
  expect(await passes(status, saved, answer)).toBe(false);
});
