## Open the workbench

SignalBook starts with sample data. The first chart compares sleep duration with resting heart rate.

1. Drag across a week to zoom in. Move through the days with the arrow keys.
2. Press **Z** to zoom back out.
3. Choose **L** beside a different series to change the left axis. Choose **R** for the right.

## Import a CSV

Choose **Import CSV**. Try a file with these three columns.

```csv
series,observed_at,value
walk,2026-05-01,4100
walk,2026-05-02,5300
walk,2026-05-03,4800
```

Dates start at midnight UTC. If you include a time, add `Z` or a time zone offset. To resume an interrupted import, choose the same file again. For later updates, import only new rows.

## Read the analysis

**Lag** shifts the series against each other. A lag of +1 day compares Monday's sleep with Tuesday's heart rate.

**Correlation** describes how closely the two series move together. It needs at least ten days with readings in both series, and both series have to vary. A strong correlation alone can't tell you whether one caused the other.

## Share a snapshot

1. Save a snapshot. Share `quant-workbench/report` with a **Can view** link.
2. In **Link options**, choose **Copy link ID**.
3. In SignalBook, choose **Share** and pick the snapshot. Paste the ID under **Report link ID** and choose **Link report**.
4. [Publish the report app](/docs/share-an-app) on that link.

The reader sees the saved chart data and note. Future readings stay out of the report. Choose **Withdraw report** to stop sharing the snapshot.

## Run the checks

Read the [calculation and test notes](https://github.com/dohchq/dohc/blob/main/examples/quant-workbench/README.md#read-the-analysis) for details on rolling averages, outliers, and confidence intervals.
