# Shortlist

A Saturday in Kyoto, rain forecast, three ways to spend the afternoon. Which one can everyone make? **Shortlist** keeps the planning private. **Pick together** gives a friend a small ballot and, later, the answer.

## Try it in a local home

1. Copy this folder into the top level of an empty dohc home as `shortlist/`. Keep the names and paths intact. Leave dohc running. No account or network is needed.
2. On a private canvas, open **Add → Library** and add **Shortlist** (`shortlist/host`). In **App access**, review the **Shortlist plans** Collection and the owner actions, then **Approve and open**. The first approval creates a Kyoto draft with no votes. Add the **Decisions** table beside it to keep an editable **Private follow-up** with each decision.
3. Add **Pick together** (`shortlist/guest`). Check that it asks only to see the ballot and send or revise a reply. Approve it, then choose **App access → Open in browser**. The standalone window talks to the same local Collection. It starts with no ballot. Keep this browser session on this computer.
4. In Shortlist, edit the title, invitation and ideas in place. Untick anything that should stay private. **Start blank** replaces the example in the editor. **Discard edits** restores the saved draft. **Save draft** keeps your work private. **Open ballot** saves and locks the invitation and 2–10 checked ideas. It creates no link.
5. Use **Add my vote** in Shortlist. Try loving the trains, accepting the market and ruling out manga. In the other window, rate the trains **Can’t**, the market **Works** and manga **Love it**. Enter a nickname and **Send my picks**. Use **Refresh** in either app if needed. The market is the only choice that works for both of you.
6. Check the names and private notes. **Close ballot** stops new replies and edits. Choose any unblocked option, add a meeting point and **Show decision to guests**. The guest window now shows the title, choice and message. Edit **Private follow-up** in Decisions and check Shortlist. The guest window never gets that field.
7. If nothing works, close voting and **Revise ideas**. This copies the ideas and invitation into a fresh private draft. **Start blank** after closing starts a separate empty round. Both retire the previous guest view immediately. Records stay in Decisions. Old replies remain in the private database, outside the new round.

The Kyoto descriptions are planning suggestions. Check opening times, accessibility and travel before meeting.

If someone changes the plan in another window while you’re editing, copy anything you need from **Unsaved edits** before discarding it to see the current plan. The recovery view lasts only while the app stays open.

## Sharing is separate

A live link needs a synced home, a server with Collections and app publication enabled, and an online Collection. **Share only `shortlist/guest` at View.** This exposes every file in that folder. Separately prepare, review and approve that guest app for the link, then copy its app link. Keep the parent folder, host, Collection source, Decisions and planning canvas private. No publication is part of local setup.

There is one current ballot per Collection. **Every active guest link sees the next ballot you open.** Revoke old links before changing groups. Anyone with a working invitation can forward it or submit more than once. Names are unverified. Use this with friends. Closing ends voting, and starting another draft hides the old decision. Neither withdraws copies people already saw.

## What gets saved

- [The guest binding](guest/app.publish.json) allows only `ballot` and `respond`. The [Collection](list/dataset.json) restricts all planning and table operations to the owner. [Its actions](list/operations.js) return only the released guest fields, check the current round and reject late votes. Participants see their own entries on the page. Only the host can read replies from the database.
- A new reply returns an edit key held in memory. **Change my reply** replaces it while voting is open. If confirmation is lost, retry on that page with the same request key. Reloading loses both keys. Check with the host before sending again. A round holds 100 replies.
- **Can’t** rules an idea out, even with a majority of **Love it** votes. Remaining ideas rank by **Love it** count. Ties stay visible. The host decides. A late change makes an older close request fail, so check the updated replies before closing again.

## Verify in the source checkout

After worktree setup, run from the repository root with Playwright Chromium installed.

```powershell
pnpm --filter @dohc/app-backend-runtime build
pnpm --filter @dohc/desktop exec tsc --noEmit -p tsconfig.canvas-examples.json
$env:SHORTLIST_RENDER = "1"
pnpm exec vitest run examples/shortlist --maxWorkers=1
```

[The runtime tests](shortlist.test.mts) use owner and link principals. [The browser test](browser.test.mts) compiles both apps, opens isolated local windows against one temporary Collection and saves screenshots in `.agent-artifacts/shortlist/`. It exercises the owner table edit directly. It doesn’t publish, create desktop canvases or use an existing home.
