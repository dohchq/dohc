---
status: accepted
---

# Sharing a canvas syncs the whole home

To [share a canvas by name](0023-share-is-the-only-access-model.md), its home must be synced to a server. Everything in the home then goes to that server, including work outside the canvas. People you share with still see only what you shared.

A florist plans a wedding on one canvas and keeps wages in the same home. They want the couple to comment on the plan. Today the wages go to the server too, although the couple can't open them. The florist may reasonably want them to stay on the computer.

## Keep one rule and say it first

- Sync covers a whole home or none of it. Never show part of a home as if it were all of it.
- Before sync turns on, say that the whole home uploads. Sharing a canvas stays a separate decision.
- To keep some work off the server, keep it in a separate home that doesn't sync.
- When sharing stops, say that access ended. Don't say the server copy is gone.

This applies equally to a server you host yourself.

## What we tried

A prototype sent only the shared canvas and its Room from an unsynced home. In a test with real engines and a local server, nothing private left the computer, two people could work on the canvas, and syncing the whole home later caused no conflicts or lost files.

It isn't enough to ship:

- Lists, notes, links, agent names and automations upload by other routes. Each would need its own check, and so would every route added later. Missing one uploads private work without anyone noticing.
- Phones, other computers and older versions of dohc treat a synced home as complete. The server would have to tell them otherwise.
- History from before a file was shared would never sync. Sending it later opened conflicts and brought back files at old paths.

## Alternatives

**Copy the canvas into its own synced home.** The shared home never holds the private work, so sync can't leak it, and it needs no change to sync itself. The cost is two copies, with a new Room and copied lists. Build this first if people decline to share because the whole home uploads.

**Give each canvas its own store inside the home.** This has the same privacy and keeps one home on screen, but every view and agent would have to work across several stores.

**Serve the canvas from the owner's computer.** Sharing would stop whenever that computer sleeps.
