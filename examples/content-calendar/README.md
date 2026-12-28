# Plan your content

Collect ideas, schedule posts and see what's ready to publish.

## What's on the canvas

- **Posts** is one list with two views. The calendar shows when each post goes out and the board shows what's ready. Edit a post in either view and both update.
- **Ideas** is a page for rough ideas and a checklist to use before publishing.

## Set it up

1. In dohc, choose **New canvas**. Right-click its tab, choose **Rename** and call it **Content calendar**.
2. [Download the example](https://dohc.computer/downloads/content-calendar.zip) and unzip it. Put each folder from the ZIP directly inside your dohc home. Keep the names. If a folder already exists, use a fresh home to avoid overwriting work.
3. [Connect your AI agent](https://dohc.computer/docs/build-with-agents) and send it this prompt. If you use a Room, use the private Room on this canvas.

   ```text
   Set up the content-calendar example on my dohc canvas named “Content calendar”.

   1. In a private Room, use this canvas and omit the canvas argument. Otherwise, find the named canvas with dohc_list_canvases and pass its folder as canvas. Ask me if the name matches more than one.
   2. Read content-calendar/canvas.json. For each path in "lists", call dohc_dataset with prepare, then approve.
   3. Use dohc_read_canvas. If the layout would cover another widget or an occupied area, shift the whole layout together to clear it.
   4. For each item in "widgets", call dohc_link with its "link". Then call dohc_place_widget on that canvas with the reference it returns and the item's "place", adjusted for any shift.
   ```

## Make it yours

Send this prompt to your agent.

```text
Adapt my “Content calendar” canvas for the next four weeks. Ask what I post about, where I publish and how often. Replace the sample posts with a schedule and save extra ideas on the Ideas page.
```
