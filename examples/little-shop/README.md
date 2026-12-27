# Little Shop

There’s one copy of **Last Ferry** left. Take it to the print fair, record the sale there and see it disappear from stock back at the shop. A customer can browse all three prints without seeing the sales book.

## Set up the studio

Use an empty local home in the current dohc desktop app. No account, agent, terminal or package install is needed.

1. Copy the whole `little-shop` folder into the top level of the home. Keep its name so the apps can find `little-shop/stock/dataset.json`.
2. Create a canvas named **Shop**. In **Add to canvas → Library**, search for **Print shelf** and add it. Open **App access** on its widget. Review the new Little Shop Collection, the stock read and the two actions to record and cancel a sale. Choose **Approve and open**. The first approval creates the **Prints** and **Sales** tables with eight prints in stock. Give the shelf about 760 × 520 pixels inside its frame.
3. In the Library, add **Prints** and **Sales** beside the shelf, one above the other. Search for **Packing list.md** and add it below. Tick an item in the note as you pack.
4. Create a second canvas named **Print fair**. Add the **same Print shelf** from the Library. Make it about 390 × 480 inside its frame. It switches to a row per print below 620 pixels wide. Search for **ferry.jpg** and place the artwork beside it. Add the same **Packing list.md** underneath the picture. Leave the sales book on Shop.
5. For a customer view, add **Low Tide Prints** from the Library. Review its single stock read and choose **Allow and open** (or **App access → Approve and open**). From the widget menu, choose **App access → Open in browser** for a standalone local window. Leave dohc running. Select the thumbnails to change prints.

## Make the first sale

On **Print fair**, choose **Sell one** next to **Last Ferry**. The shelf shows **Sold out**, seven prints left and a $28 receipt. On **Shop**, check that the shelf also says **Sold out**, the ferry row in **Prints** has zero left and **Sales** has one sold row for 2800 cents. Check the catalogue too. Use its circular refresh button if the view was asleep.

Even if two people saw the last copy, only one sale can complete. Back on Print fair, **Undo sale** returns that copy and keeps the row marked **Cancelled**. Undo is for the latest sale made in that open shelf. For an uncertain response, use **Retry safely** in the same window. If you closed it, check **Sales** before trying another sale. There is no payment processing.

## Make it yours

- [Print shelf](counter/index.tsx) at `little-shop/counter` is the seller’s app. Both placements run that one source with their own dimensions. Remove a widget and its source and records remain in the home.
- [Low Tide Prints](catalogue/index.tsx) at `little-shop/catalogue` contains the three JPEGs and [print descriptions](catalogue/prints.tsx) used by the gallery. The shelf imports the same pictures. Edit the pictures and stories here, then review changes to each affected app.
- [Little Shop](stock/dataset.json) owns both tables. [The schema](stock/schema.sql) supplies the initial editions, prices in cents and quantities. Change the sample rows **before first approval** to start a fresh home with different stock. Keep the print codes matched to the artwork. Editing seed data later won't change existing records.
- [The operations](stock/operations.js) use the conditional stock update from the stock-orders example. dohc commits the decrement and the sale together. It takes the price from the record. Cancellation changes a sold row once and puts the copy back in the same transaction. Both actions and both table reads require the owner. Collection History records the changes.

## Keep the counter private

The local browser window works on this computer. A real customer link requires a separate decision to sync the home to a server with app publishing enabled, share only `little-shop/catalogue`, then publish that app. Anyone with folder access can read **every file** in it, including the JPEGs. Keep private files and print masters elsewhere. Never share the parent folder for this purpose.

The catalogue binds only `listItems`, a read of print codes, titles, prices and remaining quantities. It has no sale or order form. Keep the seller's app, Sales, the packing list and the canvases private.

## Check it in the dohc source repository

After worktree setup, run these commands from the repository root.

```sh
pnpm --filter @dohc/app-backend-runtime build
pnpm exec vitest run examples/little-shop/little-shop.test.mts
```

For screenshots, set `LITTLE_SHOP_RENDER=1` in the environment before the test run with Playwright Chromium installed. The test opens both shelf sizes and the catalogue on one temporary local Collection. It saves the app views under `.agent-artifacts/little-shop/` without creating desktop canvases or publishing a link.
