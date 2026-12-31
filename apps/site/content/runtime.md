# How the dohc runtime works

Your agent can build a checkout app for a print fair using the stock list you already use in your shop. The dohc runtime runs the app on your computer, checks permissions and records changes.

## Follow one sale

Choose **Sell one** beside *Last Ferry* in the [print fair demo](/#demo). The catalogue shows **Sold out**. Switch to **Shop** to see the sale and the updated stock list. Here's how to build an app that works that way.

1. **Start with the list.** Give each print a name, a price and a quantity. In dohc, the records behind a list are called a **Collection**.
2. **Define the sale.** Ask your agent to write a rule that checks stock before it subtracts one. Put the check and the update in the same operation so two buyers can't take the last print.
3. **Choose what the app can do.** Give the checkout app permission to show prints and record a sale. A separate display can show stock with read access alone.
4. **Check the result.** Sell a sample print. Open the list and choose **… → More → History** to check the change. Try selling a print with zero left. The rule should refuse the sale and leave the count at zero.

The [stock orders example](https://github.com/dohchq/dohc/tree/main/examples/stock-orders) shows the code for reserving stock and a separate read-only board. It doesn't process payments.

## What your agent needs to build

The agent writes the interface and the rules for your work. The runtime already knows how to store records, run approved operations and keep a history. A local app needs no separate database server.

| You want to… | Start here |
| --- | --- |
| Collect names with a form | [Make a form on a list](/docs/app-backend#create-the-collection-first) |
| Ask an agent to build an app | [Make a seating plan](/docs/build-with-agents#give-guests-a-seating-plan) |
| Write your own interface | [Start with the app kit](/docs/app-kit#minimal-example) |
| Add a rule like “never oversell” | [Write custom rules](/docs/app-backend#write-custom-rules) |
| Let an app use those rules | [Connect a custom app](/docs/app-backend#connect-a-custom-app) |

## Review an app before you open it

> **Check the code as well as the permissions.** An app can send data it reads over the internet.

On the app, choose **… → App access**. Review the lists and actions. If a stock display asks to change prices, ask the author to remove that action before approving it.

Approving an app controls the actions it can take through dohc. Your agent has its own permissions. Check what files and tools it can use in the agent's settings.

## Hand the app to someone else

The app's source stays in your folder. Another agent with access can change the checkout screen while keeping the same stock list. Ask it to test a sale and check History before you use the new version.

To work together, [invite someone to a canvas](/docs/canvas#invite-someone) and choose which lists and apps to include. To give customers a browser link, [publish the app](/docs/share-an-app). Running it locally does neither.
