# Edit a note with scissors

Use a disposable local home on Main. Turn on **Extra tools** in **Settings**. Put a Markdown page on a private canvas and open the note widget’s **Pull apart → Paper slips**. The button appears on an unchanged draft of 2–1,023 nonempty text paragraphs or headings that the home allows you to export. Formatting and links stay on the original nodes. Lists, pictures, tables and inline objects are outside this trial.

## At six

Copy [At six](../../../../e2e/fixtures/at-six.md) into the home. Read it once before you move anything.

1. Choose **Save HTML**. Keep the file private. It contains all the words in the note body. You can close Pull apart.
2. Open that file directly in Chrome, even offline. **Print slips** on single-sided A4 or Letter. Check the print preview and keep the white edges around each square. Cut along the dashes. Split paragraphs taller than 240 mm in dohc and export again.
3. Arrange the slips **4, 5, 6, 1, 2, 3** in a single upright column. Line up the squares on the left. Choose a local photo showing the entire column of squares. For long stacks or glare, type the full codes instead. Without a printer, tap those six numbers on screen.
4. Check that the second ring now opens the story and Dad’s promise ends it. Choose **Save order**. Return to **Pull apart → Paper slips → Open order** on the original note and choose the downloaded `.order.txt`.
5. Compare both readings. The two rings should show **4 → 1** and **2 → 5**. **Gather** applies the order. Check the bold word *clock*. One ordinary Undo restores the old order.
6. Try that file again after the undo. The old print set should be refused, even with the words back in place. To challenge the reader, repeat a code or omit a square. There should be no order to save.

## What crosses the table

The square encoder and photo reader are adapted from Paper Cuts at `896f88ea6effc08d63432caa1277574599e9f71a`. The browser works from the HTML alone. It uses the print marks for order and never reads handwriting. An obscured or out-of-frame extra slip cannot be detected. Always review the result.

The return file holds a version tag, a salt, a checksum and the original slip numbers in reading order. The offline browser needs Web Crypto and permission to download files. The checksum covers the printed words, their proposed order and the set identifier. Desktop reconstructs that identifier from the salt, current home, file, version, path, rich document and saved History entry. Wait for your note to finish saving before you print. You can quit dohc and reopen the same saved note to finish. While the original editor is open, dohc also checks its Yjs snapshot for edits between saves. Old v1 files lack the order check and require a fresh export.

Anyone with the HTML can suggest a different order. Review the two readings before choosing Gather. This uses the same live editor transaction as Pull apart and keeps as many unchanged paragraph anchors as possible.

## Repeat the checks

From the repository root, Node 24 can rasterize the printed SVGs and run the photo, typed-code and file checks without a build.

```sh
node --test apps/desktop/scripts/paper-slips.test.mjs
```

In a prepared checkout the editor tests exercise the live document. The desktop trial exports a real note into an offline browser, builds a JPEG from its actual squares, imports the download, checks the settled Markdown and undoes once.

```sh
pnpm test apps/desktop/src/renderer/editor/NoteSlips.test.tsx
pnpm qa:e2e -- --grep @canvas-paper
```
