import { expect, test } from "@playwright/test";
import { DOCUMENT_END } from "../helpers/keys";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { openHomeFile, openHomeFilesModal } from "../helpers/workspace";
import { startCdpCapture } from "./cdpCapture";
import { launchFixture, editableBigDoc, readRendererMarks, writeProfileArtifact } from "./harness";

// The debug engine re-proves its note cache against a fresh rebuild after every edit.
// With the crates that do that work optimized in Cargo.toml, this save took 7 to 9 s
// on a 16-core desktop. Unoptimized, it took about a minute. Release engines skip the checks.
const SAVED_AFTER_TYPING_LIMIT_MS = 30_000;

test("profiles opening, typing in, and saving the 250 KiB document", async () => {
  const context = await launchFixture("big-docs", "profile-bigdoc");
  try {
    const { page, desktop, manifest } = context;
    const document = editableBigDoc(manifest);
    await openHomeFilesModal(page);
    const beforeMarks = await readRendererMarks(page);
    const capture = await startCdpCapture(desktop.app, page);
    const startedAt = performance.now();
    await openHomeFile(page, document.path);
    // The canvas opens a note straight into its editor once the note finishes opening.
    const editor = page.getByTestId("markdown-editor");
    await expect(editor).toHaveAttribute("contenteditable", "true", { timeout: 240_000 });
    const editEnabledAfterMs = performance.now() - startedAt;
    await editor.click();
    await page.keyboard.press(DOCUMENT_END);
    const typedText = "profilex-0123456789-abcdefghij";
    expect(typedText).toHaveLength(30);
    const typingStartedAt = performance.now();
    await page.keyboard.type(typedText);
    const typingDurationMs = performance.now() - typingStartedAt;
    // Wait past the limit so a slow save is still measured and recorded before the check fails.
    await expect(page.getByTestId("markdown-save-state")).toHaveAttribute("data-state", "saved", {
      timeout: 240_000,
    });
    await expect
      .poll(
        async () =>
          await readFile(join(context.fixtureRoot, document.path), "utf8").catch(() => ""),
        { timeout: 240_000 },
      )
      .toContain(typedText);
    const savedAfterTypingMs = performance.now() - typingStartedAt - typingDurationMs;
    const captured = await capture.stop();
    const afterMarks = await readRendererMarks(page);

    await writeProfileArtifact("bigdoc-profile", {
      fixture: {
        name: "big-docs",
        seed: manifest.seed,
        path: document.path,
        bytes: document.bytes,
      },
      measurements: {
        elapsedMs: performance.now() - startedAt,
        editEnabledAfterMs,
        typingDurationMs,
        savedAfterTypingMs,
        typedCharacters: typedText.length,
        rendererMarks: { before: beforeMarks, after: afterMarks },
        ...captured,
        reactCommitCount: null,
        reactCommitCountSource: "unavailable",
      },
    });
    expect(
      savedAfterTypingMs,
      `The ${document.bytes}-byte note saved ${Math.round(savedAfterTypingMs)} ms after typing. The limit is ${SAVED_AFTER_TYPING_LIMIT_MS} ms.`,
    ).toBeLessThanOrEqual(SAVED_AFTER_TYPING_LIMIT_MS);
  } finally {
    await context.close();
  }
});
