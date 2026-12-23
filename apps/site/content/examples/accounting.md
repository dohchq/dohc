## The books

Use the sample data. In **Periods**, open the current fiscal year. In **Accounts**, check which account to use for bank transactions. If the app is narrow, both pages are under **More**.

Debits and credits must balance. You can't edit a posted entry. Reverse it to correct a mistake.

## Bank statements

1. In **Bank**, choose **Import statement** and select a CSV.
2. Match the date, description and amount columns. You can use separate columns for money in and money out.
3. Open **Review** or **Suggested**. Choose an account for a new transaction or match the row to an existing entry or invoice.

Check **Duplicates** for repeat payments. If two separate purchases share a date and amount, choose **Keep as new**.

## Receipts

Attach a receipt to an expense. Only the owner can open the receipt. The accountant's link shows reports without receipt images.

## Invoices

In **Invoices**, press **C** to create a draft. Enter your business and client details. Issuing the invoice adds it to your books.

When a payment arrives, choose **Record payment**. For partial payments, the invoice shows the balance due.

## Publishing

The report app uses files from its parent folder. [Connect a server](/docs/share-an-app#connect-a-server) and check the whole `accounting` folder for private files.

This command creates a view link. Anyone with it can read the files in `accounting`.

Keep dohc open. Run the command from the folder containing `accounting`. Replace `WORKSPACE_ID` with `workspaceId` from `.dohc/manifest.json` and `NEW_UUID` with a new UUID. Reuse that UUID if you retry. [Using PowerShell?](/docs/app-backend#using-powershell)

```sh
dohc app createLink '{"workspaceId":"WORKSPACE_ID","appRoot":"accounting/portal","paths":["accounting"],"access":"view","operationId":"NEW_UUID"}'
```

1. Choose **+ → Apps** and select `accounting/portal`. On the report, choose **… → Publish app**.
2. Under **Anyone with the link**, select **Choose a link**. Under **Who can open it**, pick the view link for `accounting`.
3. Select **Prepare app**. Review the files and data access, then select **Publish**.
4. Choose **Copy app link** and check the reports in a private browser window before sending the link.

The accountant can read the ledger, trial balance, income statement and balance sheet. They can't post entries.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `N` | Create a journal entry |
| `/` | Search |
| `?` | Show all shortcuts |

## Limits

You can lock a period only after the month ends and you've dealt with its bank rows. Check the [accounting rules and limits](https://github.com/dohchq/dohc/blob/main/examples/accounting/README.md#limits) before using your own data.

## Benchmark

Try a larger set of books with the [performance test](https://github.com/dohchq/dohc/blob/main/examples/accounting/README.md#benchmark).
