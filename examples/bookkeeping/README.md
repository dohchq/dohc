# Keep your books

Track bills and receipts, issue invoices and close the books each month.

## What's on the canvas

- **Books** is the [accounting app](https://dohc.computer/examples/accounting). Issue invoices, match bank transactions and read your monthly reports.
- **Receipts** is a separate list of expenses. Check off each one as you enter it in **Books**.
- **Bills** is a calendar of payment due dates.
- **Month end** is a page with a checklist for closing the books.

## Set it up

1. In dohc, choose **New canvas**. Right-click its tab, choose **Rename** and call it **Bookkeeping**.
2. [Download the example](https://dohc.computer/downloads/bookkeeping.zip) and unzip it. Put each folder from the ZIP directly inside your dohc home. Keep the names. If a folder already exists, use a fresh home to avoid overwriting work.
3. [Connect your AI agent](https://dohc.computer/docs/build-with-agents) and send it this prompt. If you use a Room, use the private Room on this canvas.

   ```text
   Set up the bookkeeping example on my dohc canvas named “Bookkeeping”.

   1. In a private Room, use this canvas and omit the canvas argument. Otherwise, find the named canvas with dohc_list_canvases and pass its folder as canvas. Ask me if the name matches more than one.
   2. Read bookkeeping/canvas.json. For each path in "lists", call dohc_dataset with prepare, then approve.
   3. Use dohc_read_canvas. If the layout would cover another widget or an occupied area, shift the whole layout together to clear it.
   4. For each item in "widgets", call dohc_link with its "link". Then call dohc_place_widget on that canvas with the reference it returns and the item's "place", adjusted for any shift.

   Tell me which apps need my approval.
   ```
4. Choose **Allow and open** on **Books**. Set the start month and open your fiscal year.

## Make it yours

Send this prompt to your agent.

```text
Adapt my “Bookkeeping” canvas for my business. Ask what I sell, which currency I use and which bills repeat. Replace the sample receipts, bills and checklist with mine. Help me set up the Books app.
```
