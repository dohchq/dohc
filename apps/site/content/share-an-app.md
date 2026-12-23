# Share an app

Publish a link so people can use your app in a browser without installing dohc.

## Connect a server

[dohc Drive](/#drive) is paused. To publish now, [set up a server](/docs/self-host) and [enable app publishing](/docs/self-host#publish-apps). Keep the server online so people can open the app and save changes.

For a local form with text fields, you can [collect responses without syncing your folder](/docs/self-host#publish-apps).

For other apps, [connect the desktop app](/docs/self-host#connect-the-desktop-app). This turns on sync. Choose **+ → Apps** to add the app to your canvas.

## Choose what to share

Check the app folder for private files first. Choosing **Create link** gives anyone with the link access to the files in that folder, even if you cancel before publishing.

For example, [Lightbox](/examples/lightbox) has a photographer's studio and a client gallery. Share only the gallery folder, `lightbox/portal`. This keeps the rest of the shoot private.

## Publish a link

1. On the app, choose **… → Publish app**.
2. Under **Anyone with the link**, choose **Create link**. To reuse an existing view link for this folder, choose **Publish**.
3. Review the files and the actions under **Workspace data access**. Even a view link can let visitors submit data through the app.
4. Confirm with **Publish**, then choose **Copy app link**.

Before sending the link, open it in a private browser window. Try the actions you want visitors to use. Check that private files stay hidden.

## Update the app

After editing the code, open **… → Publish app** again. Choose **Publish changes**, review the update and confirm with **Publish**. People can reopen the same link to see the update.

To stop the app, open **dohc → Settings → Published apps**, select the app and unpublish it. The link still gives access to the shared files. To stop file access too, open **Settings → Sync and sharing → Sharing** and end the link.

See [how to publish from the command line](/docs/app-backend#share-the-app) or [how dohc checks access](/engineering/sandboxed-personal-apps).
