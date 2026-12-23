# Plan your content

Collect ideas, schedule posts and see what's ready to publish.

## What's on the canvas

- **Posts** is one list with two views. The calendar shows when each post goes out and the board shows what's ready. Edit a post in either view and both update.
- **Ideas** is a page for rough ideas and a checklist to use before publishing.

## Set it up

1. In dohc, choose **New canvas**. Right-click its tab, choose **Rename** and call it **Content calendar**.
2. [Connect your AI agent](https://dohc.computer/docs/build-with-agents) and send it this prompt.

   ```text
   Set up the content-calendar example on my dohc canvas named “Content calendar”.

   1. Download https://dohc.computer/downloads/content-calendar.zip and unzip it into my dohc folder. Don't replace files that are already there.
   2. Read content-calendar/canvas.json. For each path in "lists", call dohc_dataset with prepare, then approve.
   3. For each item in "widgets", call dohc_link with its "link". Then call dohc_place_widget with the reference it returns and the item's "place".

   Tell me which apps need my approval.
   ```

## Make it yours

Send this prompt to your agent.

```text
Adapt my “Content calendar” canvas for the next four weeks. Ask what I post about, where I publish and how often. Replace the sample posts with a schedule and save extra ideas on the Ideas page.
```
