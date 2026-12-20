# Share an app

Publish a link so someone else can use your app in a browser. They don't need to install dohc.

## Connect a server

[dohc Drive](/#drive) is paused. To publish now, [set up a server](/docs/self-host) and [enable app publishing](/docs/self-host#publish-apps). Keep the server online so people can open the app and save changes.

To collect text responses without syncing your workspace, follow the [local form instructions](/docs/self-host#publish-apps) if your desktop and server support them.

For other apps, connect your workspace and turn on sync, then follow the steps below.

## Choose what to share

A share link covers files as well as the app. Check the folder for anything you want to keep private.

For example, [Lightbox](/examples/lightbox) has a photographer's studio and a client gallery. Share only the `lightbox/portal` folder with clients. The rest of the shoot stays outside the link.

## Publish a link

1. On the app widget, choose **…** and then **Publish app**. In dohc 0.4.0, open the app and choose **Review app**.
2. Under **Anyone with the link**, choose **Create link**. If you already have a view link for this folder, choose **Publish**.
3. Check the files and the Collection operations the app requests. A view link can still let someone submit data through the app.
4. Confirm with **Publish** and choose **Copy app link**.

Open the link in a private browser window before you send it. Check that you can do what you intended and that private files stay hidden.

## Update the app

After editing the source, choose **Publish changes** and confirm with **Publish**. People can reopen the link you already sent to get the update.

See [how to publish from the command line](/docs/app-backend#share-the-app) or [how dohc checks access](/engineering/sandboxed-personal-apps).
