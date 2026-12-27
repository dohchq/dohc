# Sunday supper

There are eight places on the porch. Keep the seating plan, guest list and a surprise on a private canvas. Give friends just the invitation. Picking a plate writes to the same list the host uses.

## Set the table locally

Open an empty folder as a local home in dohc. Keep dohc open. Copy this whole folder into the home as `family-supper/`, alongside `.dohc/`. Keep the paths as they are. No account, agent, package install or server is needed.

1. Approve the **Supper guests** Data Collection first. Review [the definition](list/dataset.json), [eight starting places](list/schema.sql) and [reservation rules](list/operations.js). From the home root, use the dohc CLI in PowerShell. Read the preparation and its warnings before approving.

   ```powershell
   $homeId = (Get-Content -Raw .dohc/manifest.json | ConvertFrom-Json).workspaceId
   @{workspaceId=$homeId; descriptorPath='family-supper/list/dataset.json'} |
     ConvertTo-Json -Compress | dohc dataset prepare -
   ```

   Substitute the returned `preparationId` and `revision.revisionSha256` below.

   ```powershell
   @{workspaceId=$homeId; preparationId='PREPARATION_ID'; revisionSha256='REVISION_SHA256'} |
     ConvertTo-Json -Compress | dohc dataset approve -
   ```

2. Create a canvas called **Supper**. Use **Add → Search library** to place **Guest list** from **Supper guests**, the page `family-supper/Surprise.md` and **Seating plan** (`family-supper/host`). For first use, open **App access**, check the plan requests only `guestList` and `setGuest`, then choose **Approve and open**. The plan imports the illustration and base styles from the guest folder.
3. **First check** — pick plate **4**, enter **Sam** and choose **Save place card**. The count goes from three to four and seat 4 in the ordinary table now says Sam. Widen the plan to see the full place cards alongside the plates. Correct Sam’s name in the table and check the plan. Use **Refresh** if needed. Under Collection history you can review changes and undo a current host edit.
4. Open **Sunday supper** (`family-supper/guest`) in dohc. Review just `openSeats` and `reserve` in **App access** and choose **Approve and open**. Use **Open in browser** and narrow the window to try the phone layout. Pick **2**, enter **Alex** and choose **Save me seat 2**. Look for the receipt, then check Alex on the host’s plate and in the list. Pick Alex’s plate and **Clear seat** to reopen it. Refresh the invitation in a new page to verify.

This local browser session is on the host computer. It uses the local preview principal and writes real records. It doesn’t give a friend a link. You can resize, remove and place the plan again without losing the list.

## What the invitation allows

- Anyone with access to the guest app can ask for open numbers and take any empty seat. A name is only a place-card label. It proves nothing about the caller. Someone can take more than one seat, including under the same name. Only hosts can correct or clear cards.
- The host supplies the caller and checks each binding. The guest operations return open numbers or the reserved number. They never return a name or an existing card. A single conditional update claims a vacancy and advances its record version. A second caller gets a conflict, and a host editing an older card must check it again.
- To try the conflict, open two invitation windows before saving. Choose the same plate in both. Save once in each window. One gets a receipt. The other sees **Someone just took that seat** and the refreshed table. If a reply is lost, **Retry** on the same page reuses the exact request and key. Reloading loses that key. Check with the host before trying again.

## A guest link and a co-host are different decisions

For a live link, the owner needs a synced home on a server with Collections, the app origin and app publications enabled. Check the Collection is on that server and keep it online. Review the invitation wording in [guest/index.tsx](guest/index.tsx) first. **Creating a link exposes the whole chosen folder immediately.** Share only `family-supper/guest` at View. Separately prepare, review and approve that app’s publication with only its two operations. Keep all notes, tests, host files and list source outside that folder. Never share the example root or the planning canvas as the invitation.

For a co-host, use a separate clean canvas, check its files and Room history, and invite a named person at Edit. Explicitly include **Supper guests** with just **Read place cards** and **Change a place card**. That person can see names and edit the table. Keep the surprise on your own canvas. The local plan uses files outside its app folder, so leave it local. No publication or invitation is part of setup.

## Repository checks

From a dohc checkout with dependencies installed, run these commands.

```sh
pnpm --filter @dohc/app-backend-runtime build
pnpm exec vitest run examples/family-supper/supper.test.mts
```

The tests use a temporary Collection host, SQLite and the operation runtime with test principals. They check the guest folder, permissions, malformed requests, simultaneous attempts at the last seat, receipt replay and a stale host edit. They don’t start desktop, publish an app or contact a server.
