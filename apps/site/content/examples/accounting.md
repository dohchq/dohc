## The books

Start with sample numbers. Under **Periods**, open a fiscal year that includes today. Under **Accounts**, check which account you want to use for bank transactions.

Each entry has equal debits and credits. Once you post an entry, you can reverse it to correct a mistake. You can't edit it in place.

## Bank statements

1. In **Bank**, choose **Import statement** and select a CSV.
2. Match the date, description, and amount columns. You can also use separate columns for money in and money out.
3. Open **Review** or **Suggested**. Choose an account for a new transaction or match the row to an existing entry or invoice.

Imported the same payment twice? Check **Duplicates**. If two purchases really did have the same date and amount, choose **Keep as new**.

## Receipts

Attach a receipt to an expense. Only the owner can open the file. The accountant's link shows the reports without the receipt images.

## Invoices

In **Invoices**, press **C** to create a draft. Enter your business details and the client's details. Issuing the invoice adds it to your books.

When a payment arrives, choose **Record payment**. For a partial payment, the invoice shows the remaining balance.

## Publishing

[Publish the report app](/docs/share-an-app) in `accounting/portal`. It needs a link that includes `accounting` because it uses files from the parent folder. Check that folder before sharing it.

The accountant can read the ledger, trial balance, income statement, and balance sheet. They can't post entries.

## Keys

| Key | Action |
| --- | --- |
| `N` | Create a journal entry |
| `/` | Search |
| `?` | Show all shortcuts |

## Limits

You can lock a period only after the month ends and you've dealt with its bank rows. Check the [accounting rules and limits](https://github.com/dohchq/dohc/blob/main/examples/accounting/README.md#limits) before using your own data.

## Benchmark

See the [performance test](https://github.com/dohchq/dohc/blob/main/examples/accounting/README.md#benchmark) to try the app with a larger set of books.
