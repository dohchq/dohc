# Find a job

Track applications, plan follow-ups and prepare for interviews.

## What's on the canvas

- **Applications** is one list with two views. The board tracks each application from **Saved** to **Offer**. The calendar shows when to take the next step. Edit an application in either view and both update.
- **People** is a table of who you know at each company.
- **Interview prep** is a page for stories to tell and questions to ask.

## Set it up

1. In dohc, choose **New canvas**. Right-click its tab, choose **Rename** and call it **Job search**.
2. [Download the example](https://dohc.computer/downloads/job-search.zip) and unzip it. Put each folder from the ZIP directly inside your dohc home. Keep the names. If a folder already exists, use a fresh home to avoid overwriting work.
3. [Connect your AI agent](https://dohc.computer/docs/build-with-agents) and send it this prompt. If you use a Room, use the private Room on this canvas.

   ```text
   Set up the job-search example on my dohc canvas named “Job search”.

   1. In a private Room, use this canvas and omit the canvas argument. Otherwise, find the named canvas with dohc_list_canvases and pass its folder as canvas. Ask me if the name matches more than one.
   2. Read job-search/canvas.json. For each path in "lists", call dohc_dataset with prepare, then approve.
   3. Use dohc_read_canvas. If the layout would cover another widget or an occupied area, shift the whole layout together to clear it.
   4. For each item in "widgets", call dohc_link with its "link". Then call dohc_place_widget on that canvas with the reference it returns and the item's "place", adjusted for any shift.
   ```

## Make it yours

Send this prompt to your agent.

```text
Adapt my “Job search” canvas for the roles I want. Ask which roles and locations interest me, where I've applied and who I know. Replace the sample applications and contacts with mine. Use my resume to draft the interview prep page.
```
