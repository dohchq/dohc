# Flip

Tap Miso’s empty bowl. The paper turns over, the bowl fills, and Miso licks his lips. Drag partway across the card to peek, then let go when the hint says **Release to return**. Only a flip changes your mark.

The picture records the side you chose. **Full** means you marked the bowl full. Flip can’t feed a cat or tell if someone else did.

## Open in dohc

Copy the whole `flip` folder into the top level of a local home. Keep [app](app/) and [list](list/) together inside it. On a private canvas, choose **Add** and search the Library for **Flip** (`flip/app`). In **Widget settings → App access**, review the **Flip cards** list and its two owner actions, **Read my cards** and **Draw, turn or undo a card**. Choose **Approve and open** if they match.

Try Miso first, then **Undo**. Undo restores the previous mark and its time, even after reopening. No account, server, agent, package install or notification permission is needed.

## Draw something that works

1. Choose **+ New card**. Draw an empty bowl on **Front**. Name the side *Empty*.
2. Choose **Back**. Trace the faint outline, or press **Copy front** and add food in another color. Name this side *Full*. The **Trace** switch only changes what shows through the paper while drawing.
3. Give the card a name if you like. Turn on **Reset at 8 am** for this card if you want the front back each morning. Choose **Save**.
4. Tap your drawing to flip it. Use the name at the top to switch cards. Another placement of the app opens the most recently changed card. Each open placement keeps its own selection and reads changes from the same list.

You can also make a card with just words. Try *Do come in* and *Recording*. A side without ink prints its label across the paper.

**Edit** opens the selected card. Change pen width with the dot beside the colors. Clear a side with the bin. **Copy** replaces the side you’re drawing with an independent copy of the other one. Undo and redo work separately on each side, including after clearing or copying. You can draw on Miso or clear the illustration. Turning the paper while editing leaves the saved mark alone.

A drawing is a draft until **Save**. Cancel or close the app and unsaved edits are lost. If two placements edit the same card, the later draft can be saved as a copy. Every new card starts with reset off. If a save reply goes missing, **Retry** uses the same request so the action happens at most once.

## Keyboard and motion

- Tab to the card. Enter or Space turns it over. All controls also work with the keyboard.
- In the editor, Tab to the paper. Arrows move the pen. Shift moves in larger steps. Space or Enter lowers and lifts the pen. Escape lifts it. Lower and lift in one spot for a dot.
- Outside text fields, use Ctrl/Cmd+Z to undo a stroke and Ctrl/Cmd+Shift+Z to redo it.
- With reduced motion, the sides change immediately. For a small canvas widget try 360 × 310 or larger. A shorter frame can scroll in the editor.

## What the list keeps

Each row stores the labels, both [drawings](app/model.ts), the last side you marked, its time, one previous mark and an optional reset time. The sample’s two underdrawings live in [Miso.tsx](app/Miso.tsx). All other ink is a sequence of pen colors, widths and points on 400 × 300 paper. Both sides and the labels share dohc’s 65,536-byte operation input budget.

The app calculates the next 8 am in the device’s local time when you mark a card or enable reset. It stores that instant in UTC. The card shows the front once the instant passes, including after sleep or reopening. Nothing runs while the app is closed. A reset leaves the last personal mark in the list. Changing the reset setting clears undo for that mark. Removing a widget leaves the list in your home.

The [v8 app](app/app.publish.json) binds only the two [owner actions](list/dataset.json). Both use the [same SQLite table](list/schema.sql). The [write operation](list/operations.js) checks each saved version. It stamps marks with the host clock and never treats a drawing edit as a mark.

## Standalone checks

From a checkout with Node.js 24.16 or newer, run

```sh
node --test examples/flip/flip.test.mjs
```

These checks load the actual schema and operations in memory with a small SQLite adapter. They cover the sample, owner declarations, mark history, drawing round trips, concurrent changes, malformed strokes, compression and morning boundaries. They leave desktop approval and enforcement of the owner grants to dohc.

For a desktop check, save a two-sided sketch, flip it and add **Flip** to a second canvas in the same home. Check the back and use **Undo** there. Return to the original canvas and check that the front is showing. To check reset, leave one opted-in card and one manual card on their backs across 8 am. Only the opted-in card should turn over.
