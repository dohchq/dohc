# Second Look

Make an eight-page pocket book from old notes. Pick a word you keep coming back to, rearrange the passages and fold the result from a single sheet. A friend can open your edition and put a passage of their own on the next page.

## Open the press

Copy the whole `second-look` folder into the top level of a local home. On a private canvas, choose **Add** and search the Library for **Second Look** (`second-look/app`). In **Widget settings → App access**, check that it requests no lists or outside connections. Choose **Approve and open**. The [app](app/) folder contains everything the press needs.

Choose **Try the example**. Follow **blue** instead of **ferry**. The book gets three passages and three illustrated pages. On page 4, choose **Pick a passage**, search for `oranges` and pick the line about the wind. Use **Earlier** to move it. On the cover, choose an ink or add a dedication. **Undo** reverses the last edit or selection.

## Bring your own notes

Choose **New book**, then choose or drop UTF-8 `.md`, `.markdown` or `.txt` files from your computer, up to 16 MiB together. **Paste text** works with a selection from an open page. Use paste for edits that haven't reached disk. The app reads the copies you supply in memory. It doesn't scan the home, edit originals or save a draft on close.

Dates like `2025-02-14` in filenames, a front matter `date` field, Markdown headings and dated lines put passages in order. Undated text follows in input order. The press splits prose by line and sentence and breaks long passages to fit 140 characters. It's a plain-text extractor. Check the wording and dates before sharing.

- Word buttons show how many passages match. **Across time** samples the full set. A short selection leaves illustrated pages.
- Choose an inside page to check its original passage, edit it or swap it. In **Pick a passage**, search for any phrase or date. Choose one result, or **Fill book from matches** when several match.
- On a small canvas, use the arrows below the book to turn pages. The cover controls dates and ink. The back cover holds a dedication.

## Keep it or pass it on

**Keep & print** shows the exact Markdown that **Copy Markdown** puts on the clipboard. If automatic copy fails, copy the text in **Your edition**. Save it as plain Markdown before closing. It includes the title, ink, selected text, visible date labels and dedication. Source filenames, discarded passages and undo history stay behind. Hiding date labels leaves any dates written in the passages themselves.

A friend with the app can choose **Paste text**, paste the Markdown as written and choose **Open text**. To keep the edition in dohc, paste it into an empty page. Copy all its paragraphs back into Second Look to reopen it. **Add my notes** lets the next reader pick an inside page and replace a passage with one of their own. They can send the revised Markdown back. Neither person needs the other's archive.

For paper, match **A4** or **US Letter** in the app and print dialog. Choose landscape, one-sided, no margins or headers. Check for one sheet with four panels across and two down. The top row prints upside down on purpose. Open **How to fold it** for the center cut and folds. Keep a Markdown copy if the host has no print dialog.

## Change the tool

[notes.js](app/notes.js) selects passages and reads and writes editions. [book.js](app/book.js) draws the illustrations and sets the folding order. [press.js](app/press.js) connects them to the controls and the two dohc host actions. The model tests run with Node 24 from the repository root.

```sh
node --test examples/second-look/notes.test.mjs
```
