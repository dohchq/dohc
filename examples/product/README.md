# Build a product

Track requests, plan a release and see what's done for each milestone.

## What's on the canvas

- **Spec** is a page that says what you're building and why.
- **Roadmap** is the [planning app](https://dohc.computer/examples/team-roadmap). Add a task here.
- **Triage** is where you estimate how many days a task will take. Go back to **Roadmap** to give it a priority and a milestone. Then start and finish it in **Triage**.
- **Progress** shows how many tasks are done or in progress for each milestone.
- **Feedback** is a board of requests, from **New** to **Planned** to **Shipped**.

## Set it up

1. In dohc, choose **New canvas**. Right-click its tab, choose **Rename** and call it **Product launch**.
2. [Connect your AI agent](https://dohc.computer/docs/build-with-agents) and send it this prompt.

   ```text
   Set up the product example on my dohc canvas named “Product launch”.

   1. Download https://dohc.computer/downloads/product.zip and unzip it into my dohc folder. Don't replace files that are already there.
   2. Read product/canvas.json. For each path in "lists", call dohc_dataset with prepare, then approve.
   3. For each item in "widgets", call dohc_link with its "link". Then call dohc_place_widget on that canvas with the reference it returns and the item's "place".

   Tell me which apps need my approval.
   ```
3. Choose **Allow and open** on **Roadmap**, **Triage** and **Progress**. In **Roadmap**, choose **Load sample roadmap**.

## Make it yours

Send this prompt to your agent.

```text
Adapt my “Product launch” canvas for what I'm building. Ask me what it is, who it's for and when it ships. Then write the spec, replace the sample feedback and add our milestones and first tasks to the roadmap.
```
