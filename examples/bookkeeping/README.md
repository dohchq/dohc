# Keep your books

Track bills and receipts, issue invoices and close the books each month.

## What's on the canvas

- **Books** is the [accounting app](https://dohc.computer/examples/accounting). Issue invoices, match bank transactions and read your monthly reports.
- **Receipts** is a separate list of expenses. Check off each one as you enter it in **Books**.
- **Bills** is a calendar of payment due dates.
- **Month end** is a page with a checklist for closing the books.

## Set it up

1. In dohc, choose **New canvas**. Right-click its tab, choose **Rename** and call it **Bookkeeping**.
2. [Connect your AI agent](https://dohc.computer/docs/build-with-agents) and send it this prompt.

   ```text
   Set up the bookkeeping example on my dohc canvas named “Bookkeeping”.

   1. Download https://dohc.computer/downloads/bookkeeping.zip and unzip it into my dohc folder. Don't replace files that are already there.
   2. Read bookkeeping/canvas.json. For each path in "lists", call dohc_dataset with prepare, then approve.
   3. For each item in "widgets", call dohc_link with its "link". Then call dohc_place_widget on that canvas with the reference it returns and the item's "place".

   Tell me which apps need my approval.
   ```
3. Choose **Allow and open** on **Books**. Set the start month and open your fiscal year.

## Make it yours

Send this prompt to your agent.

```text
Adapt my “Bookkeeping” canvas for my business. Ask what I sell, which currency I use and which bills repeat. Replace the sample receipts, bills and checklist with mine. Help me set up the Books app.
```
