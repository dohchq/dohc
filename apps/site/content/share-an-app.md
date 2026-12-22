# Share an app

Publish a link so someone else can use your app in a browser. They don't need to install dohc.

## Connect a server

[dohc Drive](/#drive) is paused. To publish now, [set up a server](/docs/self-host) and [enable app publishing](/docs/self-host#publish-apps). Keep the server online so people can open the app and save changes.

For a local form with text fields, you can [collect responses without syncing your folder](/docs/self-host#publish-apps).

For other apps, [connect the desktop app and turn on sync](/docs/self-host#connect-the-desktop-app). Add the app to your canvas with **+ → Apps**.

## Choose what to share

**Create link** gives anyone with the link access to the files in the app folder, even if you cancel before publishing. Check the folder for anything private first.

For example, [Lightbox](/examples/lightbox) has a photographer's studio and a client gallery. Share only the `lightbox/portal` folder with clients. The rest of the shoot stays outside the link.

## Publish a link

1. On the app widget, choose **… → Publish app**.
2. Under **Anyone with the link**, choose **Create link**. If you already have a view link for this folder, choose **Publish** to use it.
3. Check the files and the actions under **Workspace data access**. Even a view link can let visitors submit data through the app.
4. Confirm with **Publish**, then choose **Copy app link**.

Open the link in a private browser window before you send it. Check that you can do what you intended and that private files stay hidden.

## Update the app

After editing the source, open **… → Publish app** again. Choose **Publish changes**, review the update and confirm with **Publish**. People can reopen the link you already sent to get the update.

To stop the app, open **dohc → Settings → Published apps**, select it and unpublish it. The link still gives access to the shared files. To end that access too, open **Settings → Sync and sharing → Sharing** and end the link.

See [how to publish from the command line](/docs/app-backend#share-the-app) or [how dohc checks access](/engineering/sandboxed-personal-apps).
