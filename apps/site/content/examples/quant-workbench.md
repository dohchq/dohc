## Open the workbench

SignalBook opens with a sample chart comparing hours of sleep with resting heart rate.

1. Drag across a week to zoom in. Move through the days with the arrow keys.
2. Press **Z** to zoom back out.
3. Choose **L** beside a series to plot it on the left axis. Choose **R** for the right.

## Import a CSV

Choose **Import CSV** and try these three columns.

```csv
series,observed_at,value
walk,2026-05-01,4100
walk,2026-05-02,5300
walk,2026-05-03,4800
```

Dates without times start at midnight UTC. If you include a time, add `Z` or a time zone offset.

To resume an interrupted import, choose the same file again. For later updates, import only new rows.

## Read the analysis

**Lag** shifts one series in time. At +1 day, you compare Monday's sleep with Tuesday's heart rate.

**Correlation** measures how closely the series move together. Both must vary and have readings on at least ten of the same days. Even a strong correlation can't prove cause and effect.

## Share a snapshot

1. In **Notes**, enter a title and a note, then choose **Save snapshot**.
2. [Connect a server and sync](/docs/share-an-app#connect-a-server). Choose **+ → Apps** and add `quant-workbench/report`. [Publish the report app](/docs/share-an-app#publish-a-link) and keep the link to yourself for now.
3. Open **dohc → Settings → Sync and sharing → Sharing**. Under **Shared by me**, expand the report folder and choose **Open Share…**. Open the link's **Link settings** (**…**) and choose **Connect → Copy link ID**.
4. In the original SignalBook app, choose **Share** and pick the snapshot. Paste the ID under **Report link ID** and choose **Link report**.
5. Open the app link in a private browser window. Check the snapshot before you send the link.

Readers see the saved chart data and note. The report excludes later readings. Choose **Withdraw report** to stop sharing the snapshot.

## Run the checks

See the [calculation and test notes](https://github.com/dohchq/dohc/blob/main/examples/quant-workbench/README.md#read-the-analysis) for rolling averages, outliers and confidence intervals.
