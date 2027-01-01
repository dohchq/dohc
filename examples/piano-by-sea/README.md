# Piano by sea

A piano has to reach an island for a birthday concert. [Vans](Vans.md) knows how to get it out of the shop. [Boats](Boats.md) knows how to get it across the water. Can you get it all the way there?

1. Open a **copy** of this folder in dohc desktop as a private local home in Main. Choose **Start with files**. Pick [Piano](Piano.md), [Fish Market](Fish%20Market.md), [Shipyard](Shipyard.md), [Lighthouse](Lighthouse.md), **Vans** and **Boats**. Choose **Start with 6 files**.
2. Choose **Play canvas**. With no drawn arrows, ordinary Play follows the layout. Turn on **Extra tools** in **Settings**, then choose **Play canvas → Find a path**. Pick **Vans** and **Boats**, then **Compare links**.
3. Set **Start** to **Piano** and **Destination** to **Lighthouse**. Both individual notes say **No path**. **Only together** says **2 steps**. Change the destination to **Shipyard** to see what Vans can do alone. Switch back to **Lighthouse**.
4. Choose **Play path**. Take the tail lift to **Fish Market** and Jo’s ferry to **Lighthouse**. Choose **Try another path** and look for *Encore* at **Shipyard**. **Esc** returns you to your canvas.
5. In your copy, edit **Boats** to remove the ferry bullet. Compare the same notes again. Only the shipyard crossing remains.
6. Bring the ferry back. In **Boats**, start a new bullet and type `[[` to pick **Fish Market**. Type ` -> `, pick **Lighthouse** the same way and add ` — Catch the last ferry.` Compare again and try the new crossing.

## Use your own notes

Give each step a top-level bullet. Link two cards in travel order with `→` or `->` between them. Add a plain-text reason if you like. You can mix page links from the editor with relative Markdown links.

```md
- [[Piano]] → [[Fish Market]] — The van has a tail lift.
- [Fish market](Fish%20Market.md) -> [[Lighthouse]] — Catch the last ferry.
```

Place both lists and one card for each linked note or picture on the same private canvas. A short name like `[[Piano]]` looks beside the list. For a page in another folder, pick it from the editor’s `[[` menu so the link includes its path. Include the extension for pictures, as in `[[Pier.jpg]]`. Relative Markdown links name files beside the list or in its subfolders.

If a step is skipped, the count under each list tells you which one to check. Point each end at a different card and leave the two lists out of the route. Play checks the link targets against the cards here. It never follows a URL or guesses from a caption. Reasons come from the notes. Check them before acting on them.

Each comparison uses a snapshot. Choose **Find a path** and **Compare links** again after edits.

## Catch the last tug

The ferry crew want to hear the concert. How will they get back to the shipyard after the ferry stops running?

1. Play the crossing through **Fish Market**. At **Lighthouse**, choose **Keep this path**. Name the page **Outward**, check **Show Markdown**, then choose **Create page**.
2. Add a meeting time to the end of the first bullet in **Outward**. Check that **Vans** still reads as it did.
3. Choose **+** to open the Library. Search for [Homeward.md](Homeward.md) and select it to add it to the same canvas. Choose **Play canvas → Find a path**, pick **Outward** and **Homeward**, then **Compare links**.
4. Set **Start** to **Piano** and **Destination** to **Shipyard**. Look for **3 steps** under **Only together**. Play the path. Can you see your meeting time and the name of the tug?

To send a reader the story instead, **Save this path** offers the stops you visited in order. Select the ones you want and review the copy. The instructions from the route notes stay behind. Your drawing stays as it was.
