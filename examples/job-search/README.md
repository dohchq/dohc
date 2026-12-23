# Find a job

Track applications, plan follow-ups and prepare for interviews.

## What's on the canvas

- **Applications** is one list with two views. The board tracks each application from **Saved** to **Offer**. The calendar shows when to take the next step. Edit an application in either view and both update.
- **People** is a table of who you know at each company.
- **Interview prep** is a page for stories to tell and questions to ask.

## Set it up

1. In dohc, choose **New canvas**. Right-click its tab, choose **Rename** and call it **Job search**.
2. [Connect your AI agent](https://dohc.computer/docs/build-with-agents) and send it this prompt.

   ```text
   Set up the job-search example on my dohc canvas named “Job search”.

   1. Download https://dohc.computer/downloads/job-search.zip and unzip it into my dohc folder. Don't replace files that are already there.
   2. Read job-search/canvas.json. For each path in "lists", call dohc_dataset with prepare, then approve.
   3. For each item in "widgets", call dohc_link with its "link". Then call dohc_place_widget with the reference it returns and the item's "place".

   Tell me which apps need my approval.
   ```

## Make it yours

Send this prompt to your agent.

```text
Adapt my “Job search” canvas for the roles I want. Ask which roles and locations interest me, where I've applied and who I know. Replace the sample applications and contacts with mine. Use my resume to draft the interview prep page.
```
