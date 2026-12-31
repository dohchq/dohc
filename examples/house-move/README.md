# Move house

Plan moving day, divide up the work and keep track of what's in each box.

## What's on the canvas

- **Jobs** is one list with two views. The board shows progress and the calendar shows due dates. Edit a job in either view and both update.
- **Boxes** is a table of what's in each box, where it goes and whether it's fragile.
- **Moving day** is a page with the day's schedule and what to keep handy.

## Set it up

1. In dohc, choose **New canvas**. Right-click its tab, choose **Rename** and call it **House move**.
2. [Download the example](https://dohc.computer/downloads/house-move.zip) and unzip it. Put each folder from the ZIP directly inside your dohc home. Keep the names. If a folder already exists, use a fresh home to avoid overwriting work.
3. [Connect your AI agent](https://dohc.computer/docs/build-with-agents) and send it this prompt. If you use a Room, use the private Room on this canvas.

   ```text
   Set up the house-move example on my dohc canvas named “House move”.

   1. In a private Room, use this canvas and omit the canvas argument. Otherwise, find the named canvas with dohc_list_canvases and pass its folder as canvas. Ask me if the name matches more than one.
   2. Read house-move/canvas.json. For each path in "lists", call dohc_dataset with prepare, then approve.
   3. Use dohc_read_canvas. If the layout would cover another widget or an occupied area, shift the whole layout together to clear it.
   4. For each item in "widgets", call dohc_link with its "link". Then call dohc_place_widget on that canvas with the reference it returns and the item's "place", adjusted for any shift.
   ```

## Make it yours

Send this prompt to your agent.

```text
Adapt my “House move” canvas for my move. Ask for the moving date, both addresses and who's helping. Replace the sample jobs and boxes with ours and write a plan for moving day.
```
