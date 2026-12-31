# When we can

“I can bring a projector or hang the sheet, if we can pull the rest off.” That’s one hand. The host can see how a new offer might free up two other people to switch jobs. Friends see lanterns come on as more jobs fit, then their own assignment when the host confirms.

## Try it around one table

1. Copy the whole `when-we-can` folder into the top level of a local home. Keep [host](host/), [guest](guest/) and [list](list/) together inside it. No account or network is needed.
2. On a private canvas, choose **Add** and search the Library for **When we can** (`when-we-can/host`). In **Widget settings → App access**, review **Gatherings** and the five host actions. **Approve and open** creates a private rooftop cinema draft with no offers. Choose **Try a swap**. Give Jo the projector and see how two other jobs fall into place. This practice round saves nothing. Choose **Back to draft**. Change the wording or try it as written. **Save privately** keeps a draft. **Open invitation** makes it visible in **Count me in**. It creates no link.
3. Add **Count me in** (`when-we-can/guest`) from the Library. Approve just the invitation, offer and withdrawal actions. Use **App access → Open in browser** for a separate window on this computer. Keep the host view private. Each friend should choose only jobs they can really do and enter a nickname the host will recognize.
4. Try a chain with three friends. The first can bring a projector or hang a sheet. They tick both and choose **Count me in if we can**. After each offer, open **Show my private ticket**, write down the code privately, then **Pass the device**. The second can hang a sheet or make popcorn. At two lights, try **Bring a projector** under **Who could help?** in the host view. Both people could switch. **Copy message** copies a request without adding their names. Nothing is sent.
5. The third can only bring a projector. All three lanterns light. The host checks the proposed match and chooses **Confirm these jobs**. If a new offer changes the lineup while you’re looking, check the highlighted changes and choose **Review new match** before confirming. The first friend now hangs the sheet, the second makes popcorn and the third brings the projector. Each can see their own job using **Already offered here? Find my ticket**. Use **Refresh** if needed.
6. Try **Withdraw my offer** on an assigned ticket. Everyone’s assignments go on hold. Even if a backup can cover the gap, the host must confirm again. A standby withdrawal leaves a confirmed match alone.
7. Change Friday to Saturday with **Change invitation → Replace terms & release offers**. The lanterns go out. Someone who offered can compare their earlier wording with the new edition. Every offer must be made afresh, even if the host later changes Saturday back to Friday.

## What friends can see

- **One invitation per Collection.** For a live link, use a synced home on a server with Collections and app publication enabled and the Collection online. Share **only `when-we-can/guest` at View**. This exposes the entire guest folder. Separately prepare, review and approve that app’s publication for the link, then send the app link yourself. Keep the host, Collection, parent folder and planning canvas private.
- **Every active guest link can see the next invitation.** Revoke old links before changing groups. **End invitation → End & start a draft** hides the current plan and keeps its wording in a private draft. It does not revoke links or erase earlier records, history or copies someone already saw.
- **Use with people you trust.** On a link, dohc supplies the visitor identity. Return with the same browser profile and link. A shared profile shares an offer. Different profiles or links can create separate offers. Neither nicknames nor tickets verify a human. Only the owner’s local view supports passing the device. Anyone with a local ticket there can edit that offer. Without it after reload, check with the host before offering again.
- **The host sees all current offers.** Guests get the invitation, coverage count, which jobs would help, and their own ticket. In a small group, changes in those hints can suggest what others offered. Keep private information out of invitation text, jobs and nicknames.
- **Offers are conditional.** One offer covers at most one of 2–12 jobs. The [Collection actions](list/operations.js) try volunteers in record order and jobs in invitation order, following willing swaps to cover as many jobs as possible. Up to 200 offers can be active in one edition. The host confirms the version reviewed. A late change forces another look. If confirmation of a write is lost, retry in the same window with the original request.

## Verify in a source checkout

The offline checks use Node 24.16+ with in-memory SQLite. They exercise the real actions, check the shareable folder and compare the matching and swap hints against exhaustive search for 4,096 small groups.

```sh
node --test examples/when-we-can/operations.test.mjs
```

With the workspace dependencies installed, the [staged test](staged.test.mts) compiles both app folders, approves them in a temporary home, and exercises a local ticket and a link visitor preview through dohc.

```sh
pnpm test examples/when-we-can/staged.test.mts
```
