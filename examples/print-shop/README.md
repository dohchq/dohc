# Run a print shop

Track orders, see which prints sell best and decide what to reprint.

## What's on the canvas

- **Sales dashboard** shows total sales, best sellers and prints running low. After a reprint, choose **Add 5** in the app to update **Stock**.
- **Orders** is a board. Drag an order from **New** to **Packed** to **Sent**. Each order's **Total** records what the customer paid, even if prices change in **Stock**.
- **Stock** lists each print's price, how many are left and when to reprint.
- **Print fair** is a page with your table number and a packing list.

## Set it up

1. In dohc, choose **New canvas**. Right-click its tab, choose **Rename** and call it **Print shop**.
2. [Connect your AI agent](https://dohc.computer/docs/build-with-agents) and send it this prompt.

   ```text
   Set up the print-shop example on my dohc canvas named “Print shop”.

   1. Download https://dohc.computer/downloads/print-shop.zip and unzip it into my dohc folder. Don't replace files that are already there.
   2. Read print-shop/canvas.json. For each path in "lists", call dohc_dataset with prepare, then approve.
   3. For each item in "widgets", call dohc_link with its "link". Then call dohc_place_widget on that canvas with the reference it returns and the item's "place".

   Tell me which apps need my approval.
   ```
3. Choose **Allow and open** on **Sales dashboard**.

## Make it yours

Send this prompt to your agent.

```text
Adapt my “Print shop” canvas for my shop. Ask what I sell, what I charge, how much stock I have and how I ship orders. Replace the sample stock, orders and fair notes with mine. Keep the Sales dashboard working.
```
