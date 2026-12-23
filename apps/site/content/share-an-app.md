# Share an app

Give someone a link to use your app in a browser. They don't need to install dohc. To work together on the canvas itself, [invite them to the canvas](/docs/canvas#invite-someone).

## Connect a server

[dohc Drive](/#drive) is paused. To publish now, [set up a server](/docs/self-host) and [enable app publishing](/docs/self-host#publish-apps). Keep the server online so people can open the app and save changes.

For a local form with text fields, you can [collect responses without syncing your folder](/docs/self-host#publish-apps).

> **Before you sign in:** connecting the desktop app turns on sync. It uploads your whole home, including other canvases, Rooms, lists and file history. Keep private work you don't want on the server in a separate home that doesn't sync.

For other apps, [connect the desktop app](/docs/self-host#connect-the-desktop-app). Choose **+ → Apps** to add the app to your canvas.

## Choose what to share

> **Check the app folder for private files first.** Choosing **Create link** gives anyone with the link access to the files in that folder, even if you cancel before publishing.

For example, [Lightbox](/examples/lightbox) has a photographer's studio and a client gallery. Share only the gallery folder, `lightbox/portal`. This keeps the rest of the shoot private.

## Publish a link

1. On the app, choose **… → Publish app**.
2. Under **Anyone with the link**, choose **Create link**. To reuse an existing view link for this folder, choose **Publish**.
3. Review the files and the actions under **Workspace data access**. Even a view link can let visitors submit data through the app.
4. Confirm with **Publish**, then choose **Copy app link**.

## Check what visitors can do

Open the link in a private browser window before sending it. For a client gallery, check that you can open the photos and leave a comment. Make sure you can't reach the studio or see other clients' files.

## Update the app

After editing the code, open **… → Publish app** again. Choose **Publish changes**, review the update and confirm with **Publish**. People can reopen the same link to see the update.

## Stop sharing

Unpublishing the app leaves the file link active. Take both steps to stop file access too.

1. Open **dohc → Settings → Published apps**, select the app and unpublish it.
2. Open **Settings → Sync and sharing → Sharing** and end the link.
3. Try the link again in a private browser window.

See [how to publish from the command line](/docs/app-backend#share-the-app) or [how dohc checks access](/engineering/sandboxed-personal-apps).
