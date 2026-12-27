# My corner

June gave me *Blue Hour Ferry* on the last boat home. I’m on page 84. When I sit down to read, I want my place and the question I left myself about the kitchen window.

## Put it on a canvas

1. In dohc, choose **Open folder** and select a fresh, empty local folder. Copy this whole folder into it as `my-corner`. Keep the name and nesting. If you already have a copy, use a different empty home to try the example again. Replacing the source could affect your edits.
2. Choose **New canvas** and call it **Reading**. Choose **Add** and search the Library for **Nightstand** (`my-corner/shelf`). Open the app widget’s **App access**. Review the new **Reading list** and the two operations the app requests, **Read books** and **Change the page**. Choose **Approve and open** if they look right. The five fictional books come with the list. The app works offline and uses no external assets.
3. Choose **Add** again, search for **Books**, and place the table from **Reading list** (`my-corner/books/dataset.json`). Search for **Last boat home** and place the Markdown page (`my-corner/Last boat home.md`). Give the shelf the left side, the note the right, and the table the space below. Use **Fit to canvas** if needed.

## Try one evening’s reading

- Select **Page 84 of 216** under *Blue Hour Ferry*. Enter **96** and choose **Save**. Find **96** in the **Page** column of **Books**. Change that cell to **112**. The bookmark follows. The note still refers to the scene on page 84. Add a sentence on the page itself.
- Give Nightstand about 1000 × 560 pixels. Choose *Bitter Peel*, then *Soft Corners*, then return to the ferry. Start a page edit and shrink the widget to about 380 × 216. The draft stays with you. Press Escape to cancel. The shelf needs at least 500 × 320 pixels **inside** the widget. Zooming the canvas changes how large it looks on screen.
- Make a **Today** canvas. Add **Nightstand** from the Library again and keep it small. It opens on the first book in progress in list order, then prefers an unread book if none is in progress. Each view keeps its own cover selection while open. Both use the same rows. Save page **120** here and switch back to **Reading** to check the list. Remove the **Today** widget and reopen it from the Library. The books, bookmarks and page are still yours.
- To try a conflict, start editing the ferry bookmark and type **130**. Before saving, change the book’s page in **Books** to **125**. The shelf shows both numbers. Close the draft and decide where to put the bookmark.

## Make it yours

Add a row in **Books** with a title and a positive whole number of pages. Page zero means unread. Enter the last page to mark a book finished. **From** holds a memory about the copy. Edit the illustrations in [covers.tsx](shelf/covers.tsx) and the paper and shelf in [shelf.css](shelf/shelf.css). The jackets follow record IDs so renaming a book keeps its art. New books use the birds jacket. The app can’t add or delete rows, edit the note or change book details. The ordinary list has those record controls. The note is independent.

## Check the example in the dohc repository

From an installed checkout, run these commands at the repository root. People copying the example into dohc can skip this section.

```sh
pnpm --filter @dohc/app-backend-runtime build
pnpm exec vitest run examples/my-corner/shelf.test.mts
```

Set `CORNER_SHOTS` to an absolute output directory for the optional Chromium test. It needs Playwright Chromium installed. The test stages the source in an isolated local host, approves it in the test fixture, runs the compiled app in dohc’s sandbox and captures the compact, editing, spacious, conflict and updated states. It exercises the list through its operations. Canvas placement and editing the Markdown page are desktop walkthrough steps.
