# Set up a dohc server

Run a server to sync your devices or share work with others. Local work needs no server. [dohc Drive](https://dohc.computer/drive) runs one for you and is invite only for now.

- **New server:** follow the steps through [Check before inviting other people](#check-before-inviting-other-people).
- **Server already running:** [connect a desktop](#connect-the-desktop-app), [set up app publishing](#publish-apps) or [manage accounts](#choose-who-can-create-an-account).
- **Before an upgrade:** [back up your deployment](#back-up-and-maintain-the-deployment).

## Choose who can reach the server

- **Public access.** Use a server with a domain name and inbound HTTPS access.
  Recipients can open share links without joining your network. Workspace permissions still apply.
- **Private access.** Install Tailscale on the server and each device that needs access.
  Sign each device into the intended tailnet. Enable MagicDNS and HTTPS certificates for the server's Tailscale hostname.
  Recipients need permission to reach the server through Tailscale before opening a share link.
  Tailscale grants no access to dohc workspaces.

Both choices run the same dohc services.
Keep the server running while other devices need sync or browser access.
Local work remains available when the server is offline.
The default bundle leaves [app publishing](#publish-apps) off for both options.

## Prepare the host

Install Git, Docker Engine with Linux container support, Docker Compose 2.24.4 or newer and Node.js 24.16 or newer.
Prepare an SMTP service with TLS for verification emails, password resets and share invitations.

## Get the Compose files and image

On a `linux/amd64` host, clone the repository for the Compose files and setup scripts, then pull the prebuilt image:

```sh
git clone --depth 1 https://github.com/dohchq/dohc.git
cd dohc
docker pull ghcr.io/dohchq/dohc-self-host:latest
```

To pin a specific commit instead of `latest`, use `ghcr.io/dohchq/dohc-self-host:COMMIT_SHA` or a digest from the [dohc-self-host package](https://github.com/orgs/dohchq/packages/container/package/dohc-self-host).
For other architectures such as `linux/arm64`, or to build locally without pulling from GitHub Container Registry, [build the deployment bundle](#build-the-deployment-bundle) instead.

### Build the deployment bundle

The build machine needs Git and at least 40 GB of free disk space.
Clone dohc and select the release to deploy. In a clean checkout, run the command below.
Replace `VERSION` with the release or commit.

```sh
node tools/self-host/release.mjs --image dohc-self-host:VERSION --output ../dohc-server --archive
```

The command packages the services in an image. Running containers need neither the source checkout nor pnpm.
The bundle records the source commit, image ID and platform in `release.json`. It contains no deployment secrets.

Copy the bundle to your server.
Check that the bundle's Linux architecture in `release.json` matches the deployment host.
Open a terminal in the bundle directory, then load its image:

```sh
docker image load -i services.tar
```

If you built on the deployment host, use the image already loaded there.
Keep the bundle's configuration and persistent volumes when you update dohc.

## Create the configuration

For public access, run this command with your domain:

```sh
node tools/self-host/bootstrap.mjs init --origin https://dohc.your-domain.com --name "My dohc server" --image ghcr.io/dohchq/dohc-self-host:latest
```

For private access, use your server's Tailscale HTTPS hostname:

```sh
node tools/self-host/bootstrap.mjs init --origin https://your-server.your-tailnet.ts.net --mode private --name "My dohc server" --image ghcr.io/dohchq/dohc-self-host:latest
```

If you built the image from source or pinned a specific tag, pass that image name instead.

The command creates `.env.self-host` and generates deployment secrets. It refuses to replace an existing configuration.

- Restrict access to this file. It contains credentials.
- Copy `DOHC_SNAPSHOT_KEY` to storage independent of this server. Without it, nobody can open the server's relay snapshots.
  See [Keep the snapshot key away from the server](self-host-recovery.md#keep-the-snapshot-key-away-from-the-server) for storage and replacement instructions.

Edit these SMTP settings and your approved email in `.env.self-host`:

```dotenv
DOHC_SMTP_HOST=smtp.your-provider.com
DOHC_SMTP_PORT=587
DOHC_SMTP_SECURE=false
DOHC_SMTP_USER=your-smtp-user
DOHC_SMTP_PASSWORD=your-smtp-password
DOHC_SMTP_FROM=dohc <dohc@your-domain.com>
DOHC_SIGN_UP_EMAILS=you@your-domain.com
```

Port 587 uses STARTTLS. For implicit TLS, use port 465 and `DOHC_SMTP_SECURE=true`.
Use a sender address accepted by your SMTP provider.
`DOHC_SIGN_UP_EMAILS` keeps sign-up closed to the addresses you list.
To approve more people, see [Choose who can create an account](#choose-who-can-create-an-account).

Print the network setup instructions:

```sh
node tools/self-host/bootstrap.mjs network
```

- **Direct public access.** Point your domain at the server and allow inbound TCP ports 80 and 443. Caddy obtains and renews the HTTPS certificate.
- **Cloudflare.** Follow [Run behind Cloudflare](#run-behind-cloudflare) instead.
- **Private access.** Check existing routes before changing them. Follow the printed Tailscale Serve instructions on the deployment host. The setup tool leaves your Tailscale configuration unchanged.

The HTTPS address must also work inside the relay container.
The readiness check tests that connection and reports DNS, TLS or routing failures.
Before you add your own proxy in front of the relay, read [Use your own proxy](#use-your-own-proxy).

### Decide before the first start

Choose where to store server data and accounts before the first start. This guide doesn't cover changing either choice later.

- To move the server to a new host later by moving a disk, follow [Keep server data on an attached disk](#keep-server-data-on-an-attached-disk).
- To keep accounts when a host or disk is lost, follow [Keep accounts in an external Postgres](#keep-accounts-in-an-external-postgres).

## Start and check the server

Keep deployment secrets and volumes across restarts. Never initialize an existing deployment as new.
For a new, empty deployment with a data disk or external database, use the `--first-start` command below instead.

```sh
node scripts/check-self-host.mjs --start
```

The deployment initializes fresh storage, applies authentication migrations, and starts the services.
On success, the command ends with `Self-host check summary` and two equal numbers.
A failed check starts with `[missing]`.

### First start with a data disk or an external database

With `DOHC_DATA_DIRECTORY` or `DOHC_POSTGRES_HOST` set, add `--first-start` only for a new, empty deployment.
It cannot recover existing workspaces.

```sh
node scripts/check-self-host.mjs --start --first-start
```

A first start requires all four disk folders to be empty. It names any folder that holds data.
With `DOHC_POSTGRES_HOST` set and no data disk, a first start refuses if the relay's Docker volumes already hold relay data.

After the first start, every start and upgrade refuses to run in these cases:

- With `DOHC_DATA_DIRECTORY` set, the disk does not hold the relay deployment.
- With only `DOHC_POSTGRES_HOST` set, the relay's Docker volumes do not hold the relay deployment, for example on a new host.
- With `DOHC_POSTGRES_HOST` set, the external database is unreachable, holds no dohc accounts, or [can lose changes it has confirmed](#keep-accounts-in-an-external-postgres).
- With only `DOHC_DATA_DIRECTORY` set, the accounts volume on the host holds no accounts database.

A start also refuses when Docker cannot complete these checks.
The accounts check accepts any database that holds dohc accounts, including another deployment's, so check that `POSTGRES_DB` names this deployment's database.
Without a data disk, the relay deployment stays in the Docker volumes on its original host, so start it there.

## Connect the desktop app

Turning on sync uploads your whole home to your server. This includes every canvas and Room, your lists and your files with their History. You choose separately who can see them.
To keep some work off the server, keep it in a separate home that doesn't sync.

1. On a canvas, open **dohc → Settings → Sync and sharing** and select **Use your own server**.
2. Enter the HTTPS address you configured above and choose **Connect server**.
3. Follow the browser sign-in flow.
4. Create an account on your server and open the link in the email it sends.
5. Approve the device after checking the displayed code.
6. Return to dohc. **Sync this workspace** is on, and your home starts uploading.

Your account belongs to your server. You don't need a dohc Drive account.
The connection applies to this installation. Workspace permissions still control access.

To join from another computer, follow these steps.

1. On the welcome screen, choose **Join a synced workspace** and sign in to the same server account.
2. Choose the home by name. By default, dohc creates a folder inside your dohc folder. To use a different empty folder, choose **Browse**.
3. Select **Join workspace**.

If you already have a code from **Settings → Sync and sharing**, choose **Use a workspace code** to enter it instead.

If the connection drops or the app closes during the first download, reopen the same home and choose **Finish download**.
dohc checks the account, server copy and local folder before continuing.
If the download stopped before dohc registered the home, the next attempt uses a fresh folder. Earlier files stay in place.

## Share work

1. Right-click a canvas tab and choose **Share canvas…**.
2. Enter the person's email address and choose **Can view**, **Can comment** or **Can edit**.
3. Check the invitation, then choose **Share**.

The person gets the canvas files, the lists you include and the message history from the canvas chat (Room).
A canvas link shares files and layout only. It excludes the Room and lists. Anonymous access works only if the share permits it.

For a private server, recipients also need Tailscale network access.
Changing the network route does not change a share's permissions.

## Check before inviting other people

Keep a local copy of important work while testing your deployment.

1. Create a test account. Check that verification and password reset emails arrive.
2. Connect a second desktop and confirm that an edit reaches it.
3. Open a share link in a separate browser profile and check its permissions.
4. Restart the services and confirm that the workspace remains available.

See the [browser service operations reference](../../services/share-web/README.md) for storage and permission boundaries.

## Choose who can create an account

To restrict sign-up, list approved addresses in `DOHC_SIGN_UP_EMAILS` in `.env.self-host`.
Separate addresses with commas. Include your own address before the first start.
The server ignores case and surrounding spaces when it compares addresses.

```dotenv
DOHC_SIGN_UP_EMAILS=you@your-domain.com,colleague@your-domain.com
```

With a nonempty list, the server also accepts addresses with pending invites.
Sharing work with an address that has no verified account on the server creates a pending invite.
Revoking that share removes the invite.

With a list, the sign-up page asks for no name or password. The server emails a link where the person chooses both.
Opening the link also verifies the address and signs out every session of the account.
Until then, nobody can sign in to that account, and nobody else can set its display name.
For an existing unverified account, select **Forgot your password?** to get the link.

Starting the server with a list signs out everyone whose email is unverified.
To sign back in, they choose a password from an emailed link. Verified users stay signed in.
Run only one account service per database. Another instance with open sign-up could issue new unverified sessions after this sign-out.

Any other address gets a message that the server creates accounts only for approved or invited addresses.
Share links need no account, so closed sign-up does not change them.
The server checks eligibility at account creation. Removing an address or revoking an invite later leaves the account intact.

To reopen sign-up, leave `DOHC_SIGN_UP_EMAILS` empty.
Run `node tools/self-host/bootstrap.mjs start` to apply list changes without stopping the server.
Compose recreates only `workspace-api`. The gateway holds requests during the restart while `gateway`, `sync-relay` and `share-web` keep running.

`workspace-api` asks `sync-relay` about pending invites over the internal Docker network.
If the relay does not answer, an address outside the list gets a message to try again.
Listed addresses can still sign up.
Outside the self-host bundle, set `WORKSPACE_API_RELAY_URL` on `workspace-api` to the relay's internal origin.
Both services must use the same `BETTER_AUTH_SECRET`.

### Offer Google, GitHub, and emailed sign-in links

If the server can send email, the sign-in page always offers **Email me a sign-in link**.
The link works once and expires after 15 minutes. It opens a page with a **Sign in to dohc** button so mail scanners won't use it up.
With closed sign-up, only existing accounts and eligible addresses get a link.

To add **Continue with Google** or **Continue with GitHub**, create an OAuth client with that provider.
Use `${WORKSPACE_API_BASE_URL}/api/auth/callback/google` or `${WORKSPACE_API_BASE_URL}/api/auth/callback/github` as the redirect address.
In the self-host bundle, that is your `DOHC_PUBLIC_ORIGIN`.
Then set both values of each pair in `.env.self-host`:

```dotenv
DOHC_AUTH_GOOGLE_CLIENT_ID=your-google-client-id
DOHC_AUTH_GOOGLE_CLIENT_SECRET=your-google-client-secret
DOHC_AUTH_GITHUB_CLIENT_ID=your-github-client-id
DOHC_AUTH_GITHUB_CLIENT_SECRET=your-github-client-secret
```

A provider turns on only with both its values. The server refuses to start with only one and names the missing variable.
dohc accepts a provider's address only after the provider verified it, and a closed list applies to these sign-ups too.
A person who signs in this way has no password. To delete their account, they first set one with **Forgot your password?**.

## Keep server data on an attached disk

Set up the disk before the first start. You can then [move the server to a new host](self-host-recovery.md#move-to-a-new-host) by moving the disk.

- **The disk holds** the relay database and its files, the continuity record, the session host and workspace copies for automations and account access.
  [Hourly snapshots](self-host-recovery.md#take-hourly-off-site-snapshots) also use the disk. They require free space for two copies of the relay database plus headroom for relay writes.
- **The host keeps** Caddy's certificates in a Docker volume. Accounts also stay in a Docker volume unless you [keep them in an external Postgres](#keep-accounts-in-an-external-postgres).
  The accounts volume is `<DOHC_DEPLOYMENT_NAME>_dohc_self_host_postgres`, or `dohc-self-host_dohc_self_host_postgres` by default.

Mount the disk on the host, for example at `/mnt/dohc-data`, and make the mount persist across restarts.
Create a deployment folder on the mounted disk with one folder for each kind of data.
The services run as UID 1000 and need to own these folders:

```sh
sudo install -d -m 0700 -o 1000 -g 1000 /mnt/dohc-data/dohc/sync-relay /mnt/dohc-data/dohc/continuity /mnt/dohc-data/dohc/host-data \
  /mnt/dohc-data/dohc/snapshots
```

Create the `snapshots` folder even if you do not turn on snapshots.

Set the deployment folder in `.env.self-host`:

```dotenv
DOHC_DATA_DIRECTORY=/mnt/dohc-data/dohc
```

Point `DOHC_DATA_DIRECTORY` at a folder on the disk below the mount point. If the disk isn't mounted, the folder is missing and startup fails.
**Mount the disk if a folder is missing. Never recreate the folders.** Starting with empty folders would create a new deployment.

Set `DOHC_DATA_DIRECTORY` before the first start and leave it unchanged.
Setting it adds the data-disk Compose overlay to setup and recovery commands. Leave it empty to keep all data in Docker volumes on the host.

Docker keeps the storage location it used when creating a volume. If an existing volume stores data elsewhere, setup and move commands refuse to start.
Restore the previous setting. Never remove the volume. It holds the deployment's data.
This guide doesn't cover moving existing volumes onto a disk.

Then [start the server with `--first-start`](#first-start-with-a-data-disk-or-an-external-database).
The disk setup passed when the check prints `[ok] data disk volumes` and `[ok] relay deployment on the data disk`.

## Keep accounts in an external Postgres

By default, the deployment runs its own Postgres for accounts and sign-in sessions, in a Docker volume on the host.
To keep them in a managed Postgres instead, set it up before the first start.
A lost host or disk then loses no accounts.
Relay data stays on the host or its attached disk either way.

The database must accept TLS connections.
Every service verifies the database's certificate and host name against your provider's CA certificate.
The setup has no option to turn this check off.

The database must also store an account change before it confirms it. Otherwise a crash can bring back a session that someone ended.

- **`synchronous_commit`:** If it is `off`, each service uses `local` for its own connections, which waits for the database's disk.
  The services keep any other value.
  `local` protects against a crash of that database server. It does not protect against losing the server, or failing over to a standby that is behind. An ended session can then come back.
  To wait for your synchronous standby too, set `on` for the database user.
- **`fsync`:** It must be `on`. The migrations and services refuse a database with `fsync` off, except Neon, which waits for its own replicated log instead.
  After you turn it on, run `sync` on the database's host.
- **Connection pooler:** Use the provider's direct endpoint or a session-mode pooler. In transaction mode, these connection settings can be lost, and the services cannot detect it.
- **Changes:** The services check these settings when they open a connection. Stop them before you change a setting, and start them again afterward.

1. Create a database for this deployment only, and a user that owns it.
   If your provider limits which addresses can connect, allow the server's address.
2. Download your provider's CA certificate to the server.
   The services run as UID 1000 and need to read it:

   ```sh
   sudo install -D -m 0644 provider-ca.pem /etc/dohc/postgres-ca.pem
   ```

3. Set the database in `.env.self-host`:

   ```dotenv
   DOHC_POSTGRES_HOST=db.your-provider.com
   DOHC_POSTGRES_PORT=5432
   DOHC_POSTGRES_CA_FILE=/etc/dohc/postgres-ca.pem
   POSTGRES_DB=dohc
   POSTGRES_USER=dohc
   POSTGRES_PASSWORD='your-database-password'
   ```

   Use the host name that the provider's certificate names.
   `POSTGRES_DB` and `POSTGRES_USER` can contain only letters, digits, underscores, hyphens and dots.
   `POSTGRES_PASSWORD` replaces the password that `init` generated.
   Keep it in single quotes: Docker Compose replaces `$` and the name after it in an unquoted value.

With `DOHC_POSTGRES_HOST` set, the setup and recovery commands add the external-database Compose overlay.
The deployment then does not start the bundled Postgres or create its volume.
Migrations run against your database.
Leave `DOHC_POSTGRES_HOST`, `DOHC_POSTGRES_PORT` and `DOHC_POSTGRES_CA_FILE` empty to use the bundled database.

Your provider's backups are the only backups of these accounts.
A deployment archive does not include them.
This guide does not move accounts from the bundled database to an external one.

Then [start the server with `--first-start`](#first-start-with-a-data-disk-or-an-external-database).
The database setup passed when the check prints `[ok] compose startup`. The services start only after the migrations finish.
Every later start also prints `[ok] accounts database`.

## Run behind Cloudflare

For a public server behind Cloudflare, set `DOHC_BEHIND_CLOUDFLARE=1` in `.env.self-host`.
The setup and recovery commands then add the Cloudflare gateway overlay.
Leave it at `0` for direct public access or private Tailscale access.
Caddy trusts only the shipped Cloudflare IPv4 and IPv6 ranges and reads `CF-Connecting-IP` from those peers.
It forwards the resolved address to the services for their per-address rate limits.
From any other peer, Caddy ignores client-address headers and uses the connection's address.

Give Cloudflare only the origin's IPv4 address through an A record. Do not add an origin AAAA record.
Cloudflare can still serve IPv6 visitors over an IPv4 connection to the origin.

The Docker network is IPv4-only. IPv6 connections can appear to come from Docker's bridge gateway.
Caddy then loses the Cloudflare peer address, so those connections share one address for rate limits.

Restrict inbound origin connections to Cloudflare's ranges using your provider's network firewall or Docker's `DOCKER-USER` chain.
Docker's published-port rules run before ufw and firewalld rules.
An allowlist in ufw or firewalld alone can leave port 443 open.
`DOCKER-USER` filters only IPv4, so also block inbound IPv6 on ports 80 and 443 in the host firewall, or use the provider's firewall.
Otherwise, a visitor can bypass Cloudflare and choose their own client-address headers.
Caddy ignores those forged headers, but a direct connection still bypasses Cloudflare's controls.

Bypass caching for all account, relay and share responses, including those marked `private, no-store`.
Disable bot challenges for this hostname. The desktop app, CLI and agents with only a share link call it directly and can't complete browser challenges.

Cloudflare Free and Pro reject request bodies over 100 MB (100,000,000 bytes).
dohc accepts Collection files up to 100 MiB (104,857,600 bytes), so files over 100 MB fail to upload through those plans.

A Cloudflare-only allowlist also admits other Cloudflare customers who point their zone at your origin.
They can bypass your zone's WAF and bot rules and choose the address used for rate limits, for example through a Worker.
To restrict access to your zone, use a custom, zone-specific Authenticated Origin Pulls certificate. A Cloudflare Tunnel is another option.
This guide doesn't cover certificate setup, Authenticated Origin Pulls or Cloudflare Tunnel configuration yet.
This overlay does not change Caddy's certificate handling.

The release reads `tools/self-host/cloudflare-proxies.caddy` locally and never fetches ranges at startup.
To refresh it from Cloudflare's published lists, run this command from the checkout or release bundle:

```sh
node scripts/self-host/refresh-cloudflare-ranges.mjs
```

Update the origin firewall to match the refreshed ranges.
Apply the updated trust file to the gateway:

```sh
node tools/self-host/bootstrap.mjs start
```

## Publish apps

App publishing is disabled in the default self-host bundle.
It needs its own HTTPS app domain and additional relay limits.
Use a separate registrable domain that you control for apps.
For example, serve the viewer at `dohc.your-domain.com` and apps under `your-app-domain.net`.
[App domains](../../services/share-web/README.md#app-domains) gives the full rules, including the private suffixes it permits.
Follow the [share-web operations reference](../../services/share-web/README.md) before enabling it.
Behind Cloudflare, the bundle can serve the app domain: see [Serve published apps behind Cloudflare](#serve-published-apps-behind-cloudflare).

Apps use their approved datasets when `DOHC_RELAY_APP_PUBLICATIONS=1` is enabled.
Set `DOHC_RELAY_APP_BACKEND_MAX_PARTICIPANTS_PER_GRANT` to change the default limit of 1,000 submitting participants per app and share grant.
Reading an app does not consume this limit. Uploads and write operations do. Workspace storage quotas still apply.
The release includes the isolated app runtime. The release build checks its compiled child and Wasm dependencies before creating the image.

To publish a local form without syncing the workspace, use one generated create action with text fields.

1. On the form widget, choose **… → Publish app**.
2. Sign in to the server and review the compiled app, list and fields.
3. Choose **Publish app** to confirm, then **Copy app link**.

Anyone with the link can submit, even while your computer is off.
Open the home while signed in to receive submissions.
Local records stay on your computer. The server keeps a history of submissions.

To share edits on the same link, choose **Update published app**.
To stop access, choose **dohc → Settings → Published apps**, select the form and
choose **End link**, then **Confirm end**. You can do this even after removing its widget.
The app and records remain in your home.

### Serve published apps behind Cloudflare

Behind Cloudflare, the gateway can also serve published apps on their app domain.
Choose the domain as described in [App domains](../../services/share-web/README.md#app-domains).
Use the app domain only for published apps. Serve nothing else on it, including its apex.

1. In Cloudflare, add a proxied wildcard A record for `*.your-app-domain.net` with the origin's IPv4 address.
   Do not add an AAAA record.
2. Set the zone's SSL/TLS encryption mode to Full (strict).
   Cloudflare's Universal SSL certificate covers the app hosts at the edge.
3. Create a Cloudflare Origin CA certificate for `*.your-app-domain.net`.
   Install the certificate and its private key on the server:

   ```sh
   sudo install -d -m 0700 /etc/dohc/app-tls
   sudo install -m 0644 app-origin.pem /etc/dohc/app-tls/cert.pem
   sudo install -m 0600 app-origin.key /etc/dohc/app-tls/key.pem
   ```

4. Set these values in `.env.self-host`:

   ```dotenv
   DOHC_RELAY_APP_PUBLICATIONS=1
   DOHC_SHARE_WEB_APP_DOMAIN=your-app-domain.net
   DOHC_APP_TLS_CERT_FILE=/etc/dohc/app-tls/cert.pem
   DOHC_APP_TLS_KEY_FILE=/etc/dohc/app-tls/key.pem
   ```

5. Bypass the cache and turn off bot challenges for the app hosts, as for the server's own host.
6. Run `sudo node tools/self-host/bootstrap.mjs start` to apply the updated settings (with `sudo` so the command can read the root-owned certificate and key files).

To check the setup, publish an app from a connected desktop and open its share link in a browser.
The app opens on a host under your app domain.

With `DOHC_BEHIND_CLOUDFLARE=1` and an app domain, the setup and recovery commands add the Cloudflare app overlay.
They refuse to run when the certificate or key setting is missing.
They also refuse a certificate setting without Cloudflare and an app domain.
Docker refuses to start the gateway when either file is missing, and never creates it.

The gateway serves each app host with the certificate you installed, and Caddy never requests one for those hosts.
It sends app requests only to `share-web`, with the Host header unchanged.
It sets the forwarded address, host, and protocol as on the server's own host, and answers 404 for `/internal/` paths.
Sign-in and the relay stay on the server's own host.
`DOHC_SHARE_WEB_PUBLIC_HOSTS` keeps only that host.
The server's own host still gets its certificate from Caddy's automatic HTTPS.

Only Cloudflare trusts an Origin CA certificate. Browsers do not.
Keep the wildcard record proxied.
Never turn off certificate checks in a client to reach the origin directly.
To replace the certificate, install the new files at the same paths, then run `sudo node tools/self-host/bootstrap.mjs start` (so the command can read the root-owned certificate and key files).

## Use your own proxy

If you add your own proxy in front of the relay, do not let it log the `Authorization` header.
That header carries sign-in credentials and the credential your server syncs with to run your automations.

Let a Collection file's upload and a Collection import through without a body limit, or with one of at least 100 MiB for uploads.
The relay bounds those streamed bodies itself. The shipped Caddyfiles cap every other relay request body at 28 MiB.

`DOHC_GATEWAY_ADDRESS` and `DOHC_SHARE_WEB_ADDRESS` in `.env.self-host` are the Docker network addresses of the gateway and `share-web`.
If you change them, keep each one a single IPv4 address inside `DOHC_NETWORK_SUBNET`, with no hostname, CIDR range, or port.
The bundle passes them to `DOHC_AUTH_TRUSTED_PROXIES`, `DOHC_SHARE_WEB_TRUSTED_PROXIES`, and `DOHC_RELAY_TRUSTED_PROXIES`.
The sign-in service, `workspace-api`, trusts `X-Forwarded-For` from both addresses. `share-web` and the relay trust it only from the gateway.
The relay reads it only for incoming webhook deliveries, to give each sender of a website form its own limit.
Each service refuses to start when a trusted proxy entry is not an IP address.

`workspace-api` reads `X-Forwarded-For` only from a trusted proxy.
If the forwarded address list is missing, invalid, or names only trusted proxies, the service uses the connecting proxy's address.
The [proxy section of the share-web operations reference](../../services/share-web/README.md#public-origin-and-proxy) describes the `share-web` rules.

## Add your own services

You can run your own services next to dohc, such as a billing page or an app review tool, without editing the bundled files.
Leave these settings empty to run the bundle unchanged.

- `DOHC_EXTRA_COMPOSE_FILE` is the absolute path of your own Compose file on the server.
  The setup and recovery commands add it after the bundled files, so it can add services or change bundled ones.
  Use absolute paths inside it. Attach your services to the `dohc` network to reach the relay at `http://sync-relay:1788`.
  Rolling upgrades start your extra services in dependency order after the bundled ones are up.
- `DOHC_CADDY_ROUTES_DIR` is the absolute path of a folder of `.caddy` files on the server.
  The gateway mounts it read-only and imports every `.caddy` file into the server's own site, after it refuses `/internal/` paths and before it serves share links.
  An empty folder adds nothing. Each file holds Caddy route blocks, for example:

  ```caddy
  handle /billing/* {
    reverse_proxy billing:8080
  }
  ```

  Use paths that dohc does not serve. Never match `/` alone, `/internal`, `/sync`, `/account`, `/api/auth`, `/device` or `/.well-known`: Caddy tries longer paths first, so a route there can take over dohc's own.
  The setup, upgrade, and move commands recreate the gateway when a route file changes.

Both commands refuse a relative path, a missing path, or a file where they expect a folder and the reverse.

### Review published apps

`DOHC_RELAY_PUBLICATION_FEED_KEY` turns on a feed of apps published with a public link, for a review or moderation service you run.
Set it to a random value of at least 32 characters, for example from `openssl rand -hex 32`. The relay refuses to start with a shorter key.
Leave it empty to turn the feed off. Its routes then answer 404.

The feed is reachable only on the `dohc` network. The gateway answers 404 for `/internal/` paths.
Send the key in the `x-dohc-publication-feed-key` header. A missing or wrong key gets 404.

- `GET http://sync-relay:1788/internal/app-publications/changes?after=0&limit=50` lists events in order: `published`, `withdrawn`, `reactivated` and `taken_down`.
  `limit` is at most 100. Pass the response's `nextAfter` as `after` to read the next page. Each event has a sequence number that only grows, so a reader that stores `nextAfter` misses nothing.
  Each event names the app's publication, version, entry file, whether it is still live, and the SHA-256 and size of each file.
- `GET http://sync-relay:1788/internal/app-publications/<publication>/files/<sha256>` returns one listed file's bytes.

The feed never includes apps published only for the owner or to the workspace, owner accounts or emails, share links, or workspace files.
To act on what a reviewer finds, [disable the published app](#disable-a-published-app).

## Run automations on the server

The self-host bundle enables server automations with `DOHC_RELAY_AUTOMATIONS=1`.
To run schedules, Group message triggers and button actions with the desktop app closed, first sync the workspace.
Make the server its automation host. In the desktop app, choose **This server** under **dohc → Settings → Automations → Schedules run on**.

- Automatically placed hosts move to the server at their next check-in if it has room.
- A computer the owner chose stays the host until the owner changes it.
- Hosts recorded before automatic placement stay where they are.
- Missed runs don't run later if no computer or server was running schedules when they were due.

Reserve additional disk space for each hosted workspace, about the size of that workspace again.
A workspace stores up to 2 GiB unless you [change the limit](#workspace-storage-limit).
Server copies, engine databases, and run history contain unencrypted workspace content.
Protect the `dohc_self_host_host_data` volume like the relay database.
After a host move, an unused copy closes after one day and remains for 30 more days for run history.

The server hosts at most 64 workspaces and runs at most 4 automations concurrently, one per workspace.
Each workspace can start a burst of 120 runs, then one run every 10 seconds, or 360 an hour.
Excess runs wait. The owner receives a notice at most once a day when the workspace reaches its run limit.
At the workspace limit, newly assigned schedules run on the owner's computer.

Check a running deployment with `node scripts/check-self-host.mjs --running`.
The automation check reports whether the engine daemon is up and a replica pass has completed.
Individual workspace failures appear in the sync-relay logs with their workspace IDs and do not take the server offline.
An unavailable automation host fails this check even when sync and sharing remain available.
If it fails, inspect the sync-relay logs and verify disk space and the relay's public HTTPS route.

### Collect a website form

An incoming webhook can save form responses from any website as records in a private Collection (list).
The form's address is in the page. Anyone who loads it can post to that address. Use a website form address to limit what they can send.

1. In **dohc → Settings → Automations → Incoming webhooks**, choose **New webhook**.
2. Turn on **Website form**.
3. Under **Fields to keep**, list the form's field names, such as `email, source`.
4. Choose **Create webhook**, then copy the example form into your page.

```html
<form method="post" action="WEBHOOK_ADDRESS">
  <input name="email" type="email" required />
  <button type="submit">Join</button>
</form>
```

Agents create the same address with `dohc webhook create Waitlist --collection waitlist --form-fields email,source`.

A website form address works differently from a private one:

- It takes only form-encoded posts of up to 8 KiB.
- It keeps the fields you listed and drops every other field. It refuses a post with none of them, one of them sent twice, a value over 500 characters, or an `email` that isn't an email address.
- Each network can post 5 times in a burst and 20 times in any 24 hours. One IPv6 /64 counts as one network.
- At most 20 of the workspace's 100 waiting deliveries can belong to one form, so one busy form can't hold up the workspace's other webhooks.

The record's title is the webhook name followed by the first of `title`, `subject`, `summary`, `event`, `name`, or `email` that has a value.
The record keeps the response as text. For a website form, that is only the fields you listed.

Without a script, the browser shows the webhook's JSON response.
To submit with `fetch`, send form-encoded fields as `new URLSearchParams(new FormData(form))` without custom headers.
dohc refuses a `FormData` body. JSON needs a preflight the address doesn't answer.
Your script can read the result. `202` means accepted and `429` means a limit was exceeded.

Each webhook accepts 500 deliveries a day. dohc doesn't check whether a person filled in the form.
A script that changes networks can send junk records up to the daily limit.
To stop it, rotate the address in **Settings → Automations → Incoming webhooks**.
To change a website form's fields, create a new webhook and delete the old one.

### Turn server automations off

**Save a private deployment archive first if you need run history.**
Turning off automations deletes their server copies at startup, including claims and run history.
The bundle can't restore or display archived run history.

Set `DOHC_RELAY_AUTOMATIONS=0` in `.env.self-host`.
Apply the setting without stopping the rest of the deployment:

```sh
node tools/self-host/bootstrap.mjs start
```

A copy the phone or a browser search has also read stays for one day after the restart or the last such read, then goes with its run history.
With automations off, a read from the phone or a personal agent, or a search in the owner's browser, still makes a copy of the workspace under `/host-data`.
That copy goes a day after the last read.
At startup, the server ends the hold on a copy if the workspace is hidden from account reads or has a new owner.
Such a copy goes at once unless an automation still uses it.
To keep a workspace's phone reads off the server, turn off **Show on phone** for it in the phone's Settings.
That also turns off search for it in a browser, which reads the same copy.
The synced workspace files remain in the relay.
At the owner's next desktop check-in, schedules move back to that computer.
Set `DOHC_RELAY_AUTOMATIONS=1` and restart to enable server automations again.

## Send iPhone alerts

Apple Push Notification service (APNs) is optional. Leave all five settings empty unless you manage a compatible build and have an APNs auth key from the Apple Developer team that signs it.

1. In that Apple Developer account, create an APNs auth key and download its `.p8` file.
   Apple lets you download the file only once.
2. Keep a copy of the `.p8` file away from the server, for example in your password manager.
   A deployment archive leaves the key out, so the server's backups do not hold it.
3. Install the key on the server.
   The relay runs as UID 1000 and needs to read it:

   ```sh
   sudo install -D -o root -g 1000 -m 0640 AuthKey_ABC123DEFG.p8 /etc/dohc/apns-key.p8
   ```

4. Set the APNs settings in `.env.self-host`:

   ```dotenv
   DOHC_RELAY_APNS_TOPIC=app.dohc.mobile
   DOHC_RELAY_APNS_ENVIRONMENTS=production
   DOHC_RELAY_APNS_KEY_FILE=/etc/dohc/apns-key.p8
   DOHC_RELAY_APNS_KEY_ID=ABC123DEFG
   DOHC_RELAY_APNS_TEAM_ID=XYZ987WVUT
   ```

   | Setting | Value |
   | --- | --- |
   | `DOHC_RELAY_APNS_TOPIC` | The bundle ID, `app.dohc.mobile`. |
   | `DOHC_RELAY_APNS_ENVIRONMENTS` | `production` for TestFlight and App Store builds. `production,sandbox` to also send to development builds. |
   | `DOHC_RELAY_APNS_KEY_FILE` | The absolute path of the APNs auth key (`.p8`) on the server. |
   | `DOHC_RELAY_APNS_KEY_ID` | The key's 10-character Key ID, which Apple shows with the key. |
   | `DOHC_RELAY_APNS_TEAM_ID` | The Apple Developer team's 10-character Team ID, which Apple shows under Membership details. |

5. Run `node tools/self-host/bootstrap.mjs start` to apply the updated settings.

With any APNs setting set, the setup and recovery commands add the APNs Compose overlay.
They refuse to run unless all five are set in the formats above and the key file exists.
They also refuse a key file inside `DOHC_DATA_DIRECTORY`, and an archive refuses a key file inside any deployment volume, because the archive copies those folders.
The overlay binds the key file read-only into the relay at `/etc/dohc/apns-key.p8`.
Docker refuses to start the relay when the file is missing, and never creates it.
The relay refuses to start when the file is not a P-256 private key.

To turn alerts off, clear all five settings, then run `node tools/self-host/bootstrap.mjs start`.
To replace the key, install the new file at the same path, update `DOHC_RELAY_APNS_KEY_ID`, then run `node tools/self-host/bootstrap.mjs start`.

## Send Android alerts

The server can send alerts to the dohc phone app on Android. Google's push service carries them, so the phone needs Google Play services.
You need no Google account or Firebase project: the server signs its alerts with a key pair that you make.
Alerts stay off until you set all three settings.

Each alert is encrypted for the phone it goes to. Google sees that phone's push address, your server's public key and contact, and each alert's time, size, urgency and lifetime, but not its words or chat.

1. Make a key pair. This prints two settings and needs no network:

   ```sh
   node -e 'const j = require("node:crypto").generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
   const point = Buffer.concat([Buffer.from([4]), Buffer.from(j.x, "base64url"), Buffer.from(j.y, "base64url")]);
   console.log(`DOHC_RELAY_PUSH_VAPID_PUBLIC_KEY=${point.toString("base64url")}\nDOHC_RELAY_PUSH_VAPID_PRIVATE_KEY=${j.d}`);'
   ```

2. Add both lines to `.env.self-host`, with a contact Google can reach if your alerts cause trouble:

   ```dotenv
   DOHC_RELAY_PUSH_VAPID_SUBJECT=mailto:admin@example.com
   ```

3. Run `node tools/self-host/bootstrap.mjs start` to apply the updated settings.

Keep the private key secret, and keep the same pair.
After you change it, each phone gets no alerts until dohc is next opened on it, which registers it again.

To turn alerts off, clear all three settings, then run `node tools/self-host/bootstrap.mjs start`.

`DOHC_RELAY_PUSH_HOSTS` optionally lists the push services the server may contact. Leave it empty unless you need to: a list without `fcm.googleapis.com` turns Android alerts off.

## Replace the Markdown reader

The amd64 and arm64 images include the Markdown reader. The relay refuses to start without it, because Edit shares need it.
To override `DOHC_ENGINE_READER_CONFIG`, point its `node`, `bundle` and `manifest` fields at the absolute paths of root-owned regular files.
Keep those files and their parent directories unwritable by the service user and other accounts.

## Sync large canvas files

By default, files over 10 MB stay on the computer that added them. To let owners sync non-text canvas files up to 64 MB between their computers, set `DOHC_RELAY_LARGE_FILES=1` in `.env.self-host` and run `node tools/self-host/bootstrap.mjs start`.

Tell people before you enable this. Updated desktops automatically upload the current versions of large files already added to synced canvases, including files previously marked “Only on this computer”. If a workspace has drafts (named versions), dohc also uploads the copy each draft started with so computers can merge changes consistently. That copy can upload even if the file was later replaced or deleted in every version. A deleted file stays deleted. Private copies stay local.

After the first large file syncs in a workspace, even as a draft’s starting copy, older desktops must update to sync that workspace again. Other workspaces keep syncing.

Uploads resume after an interruption. Unchanged parts are reused. [Storage limits](#workspace-storage-limit) include parts kept for History, and a new computer downloads all synced versions. Text files and shares keep the 10 MB limit. If an ordinary synced file grows past 10 MB, other computers keep its last synced version.

Before turning this off, let every computer finish syncing. Set `DOHC_RELAY_LARGE_FILES=0` and run the same command. The server stops accepting new large files and keeps serving files already synced. Turning this off or deleting a file doesn't restore compatibility with older desktops.

If a computer disconnects after uploading a file but before the server records the change, the server can reclaim the upload. That computer then needs to send the file again before later changes in that workspace can go through. It can still receive changes. Turn large files back on until it finishes syncing. The desktop retries automatically.

## Workspace storage limit

Each workspace stores up to 2 GiB on the server, whatever its account's limit is.
To change that for every workspace, set `SYNC_RELAY_WORKSPACE_QUOTA_BYTES` in `.env.self-host` to a number of bytes, such as `10737418240` for 10 GiB, then run `node tools/self-host/bootstrap.mjs start`.
Leave it empty for 2 GiB. The relay refuses to start when the value is not a whole number above 0, and names the setting.

Before you raise it, check the server's free disk space. A workspace can also use about its own size again for [server automations](#run-automations-on-the-server), and snapshots grow with the database.
Lowering it deletes nothing. A workspace already past the new limit keeps everything it has and refuses new content.

## Account limits

Each account is unlimited by default. To cap what one account keeps on the server, set any of these in `.env.self-host`:

| Setting | Limit |
| --- | --- |
| `DOHC_RELAY_ACCOUNT_QUOTA_BYTES` | Bytes stored across all the account's workspaces |
| `DOHC_RELAY_ACCOUNT_MAX_WORKSPACES` | Workspaces the account owns on the server |
| `DOHC_RELAY_ACCOUNT_MAX_PUBLICATIONS` | Live apps the account publishes on links or to named canvas recipients. `0` turns publishing off |

Leave a setting empty for no limit. The relay refuses to start when a value is not a whole number, and names the setting.

An account at its storage limit keeps reading, deleting files or messages, settling live pages, and exporting what it already has.
The server refuses new uploads and new content writes with `quota_exceeded` and tells the owner the limit, the unit and the current usage.
People the owner shares with only see that the workspace has reached its storage limit.
After a refused upload, desktop dohc keeps downloading changes from other devices. It keeps the refused work on that computer, shows that it isn't sent, and tries again by itself.
Deleting files may not lower usage, because sync history keeps their contents. Permanently deleting a Collection does. To let uploads continue, do that or raise the limit.
A Collection that needs a new saved copy to open can take an account past its limit, by 2 GiB at most and only while the server has at least 3 GiB free. Its workspace's own limit still applies.
Desktop Settings shows the account's usage against its limits.

To link Settings to the page where people change plan, set `DOHC_SERVER_BILLING_URL` to an `https://` address (`http://` is accepted for local testing).

### Set one account's plan

A billing system can give one account its own limits in place of the defaults.
Set `DOHC_RELAY_ACCOUNT_PLAN_KEY` to a random value of at least 32 characters, such as the output of `openssl rand -hex 32`.
Without it, the plan routes answer 404.
The public proxy does not forward them, so call the relay from the Compose network, such as from a billing service you add to the deployment:

```sh
curl -X PUT "http://sync-relay:1788/internal/account-plans/$USER_ID" \
  -H "x-dohc-account-plan-key: $DOHC_RELAY_ACCOUNT_PLAN_KEY" \
  -H "content-type: application/json" \
  -d '{"planName":"Studio","storageQuotaBytes":5368709120,"maxWorkspaces":3,"maxPublications":3,"updatedAtMs":1765960000000}'
```

Use `null` for an unlimited value. `GET` reads the plan. `DELETE` restores the defaults and needs `updatedAtMs` in the query or JSON body.

Each change carries `updatedAtMs`. The server returns `409 conflict` for older changes or a different change with the same `updatedAtMs`.
This prevents late retries from undoing newer changes. Deleting the account removes its plan.
The request log omits the account ID on these routes.

## Live editing limits

The live editing profile allows 384 connections in the relay and 192 per workspace.
The relay keeps 16 of each for workspace owners, so other people share 368 in total and 176 per workspace.
Each grant allows 80 connections, each principal 12, and each editing session 6.
Everyone using one share link counts against its link grant.
One browser or one agent connection holding that link has its own link principal.
Named accounts count across their grants and devices.
The browser gateway applies the same limits to its named and link routes.

A refused connection closes with the code of the limit it hit:

| Code | Limit |
| --- | --- |
| `live_total_limit` | Connections in the relay or gateway |
| `live_workspace_limit` | Connections in one workspace |
| `live_grant_limit` | Connections on one grant |
| `live_person_limit` | Connections for one principal |
| `live_session_limit` | Connections in one editing session |
| `live_buffer_limit` | Live frame buffers |

The relay holds at most 128 MiB of live frame buffers, and the browser gateway has a separate 128 MiB budget.
Checking edits uses another 128 MiB pool in the relay and two validation processes, each with a heap of up to 512 MiB.
The session host's document state and OS socket buffers use memory outside these budgets.

The relay refuses an edit whose document state and new edit total more than 16 MiB, or whose check needs more than the 128 MiB pool.
When a check runs out of heap, the relay refuses the edit as too large and keeps running.
A check that must wait for room gets a retry.

An owner's refused edit stays unapplied and blocks later owner edits to that document.
The owner can save a recovery copy of refused edits, including those kept in an earlier workspace copy.
If this build hasn't migrated that earlier copy, the session host copies it into `.recovery` in its data folder and migrates the copy.
This requires twice the earlier copy's size in free space. The session host removes the copy after the save or one idle minute.

The session host also checks each document before live editing begins.
If this check runs out of heap, the document shows Stopped by the server until its owner chooses Resume.

These limits fit 20 people with three documents open each, with capacity left for owners and other devices.
They remain provisional until measured on your deployment.
The numbers come from [the live editing profile](../../services/sync-relay/src/selfHostLiveProfile.ts).
Custom deployments must supply the same buffer budget to all live routes.

## Back up and maintain the deployment

Follow the [backup and recovery procedure](self-host-recovery.md) before changing your deployment.
To upload an encrypted relay snapshot every hour, follow [Take hourly off-site snapshots](self-host-recovery.md#take-hourly-off-site-snapshots).
Recovery must preserve revoked access; replacing current databases with an older snapshot is not a supported rollback.

Stop the services without removing data:

```sh
node tools/self-host/bootstrap.mjs stop
```

Start them again and check readiness:

```sh
node tools/self-host/bootstrap.mjs start
```

### Get an alert when edits stop arriving

`tools/self-host/sync-check.mjs` checks from outside that syncing works. Every 5 minutes it saves a small edit as one device and waits for a second device to receive it.
It then pings a monitor such as [Healthchecks.io](https://healthchecks.io). The monitor alerts you when a ping reports a failure or when pings stop, so a check that stopped running also alerts you.
Nothing runs until you schedule it.

It uses the server's public address and the routes that desktop dohc uses. It notices trouble with DNS, the certificate, the gateway, sign-ins, saving and reading edits, a full disk, and telling waiting devices about an edit.
It does not test live editing, file contents, the phone's own routes, email, share pages or published apps, or trouble that only some networks see.

**Choose where it runs.** Use another computer that is always on. It needs Node 22 or later and that one file.
You can run it on the server itself. A server that is down still alerts you, because the pings stop. Without a service such as Cloudflare in front, that check may never leave the server, so it can miss a DNS or firewall problem.

**Set it up.**

1. Create an account only for this check, with an email address you own. If you [chose who can create an account](#choose-who-can-create-an-account), add that address first.
   Never open this account in dohc, because devices refuse the check's edits. Never share anything with it, because its sign-ins could then open that work. `sign-in` refuses an account that already has other work.
2. Create a check in the monitor with a period of 5 minutes and a grace time of 20 minutes. Copy its ping address.
3. On the computer that will run the check, sign in as the user who will run it. The command asks for the ping address, then shows two links to approve as the test account. At the end it prints the account's user ID:

   ```sh
   node sync-check.mjs sign-in --server https://dohc.your-domain.com --state "$HOME/sync-check.json"
   ```

   The state file holds both sign-ins and the ping address. On Linux and macOS only that user can read it. On Windows, keep it in that user's own folder. Keep it out of backups and never share it.

4. If your server has no [account limits](#account-limits), limit this account, because whoever holds its sign-ins can store data on your server.
   Set `DOHC_RELAY_ACCOUNT_PLAN_KEY` as in [Set one account's plan](#set-one-accounts-plan) and start the server again. Then run this on the server with the user ID from step 3. It allows 1 workspace, 10 MB and no publications, and prints `200`:

   ```sh
   docker exec -e USER_ID=<user-id> $(docker ps --quiet --filter label=com.docker.compose.service=sync-relay) node -e '
     fetch(`http://127.0.0.1:1788/internal/account-plans/${process.env.USER_ID}`, {
       method: "PUT",
       headers: { "content-type": "application/json", "x-dohc-account-plan-key": process.env.DOHC_RELAY_ACCOUNT_PLAN_KEY },
       body: JSON.stringify({ planName: "Sync check", storageQuotaBytes: 1e7, maxWorkspaces: 1, maxPublications: 0, updatedAtMs: Date.now() }),
     }).then((answer) => console.log(answer.status))'
   ```

5. Try it. It prints what it found and pings the monitor:

   ```sh
   node sync-check.mjs run --state "$HOME/sync-check.json"
   ```

6. Schedule the same command every 5 minutes. With `crontab -e`, using the full paths on that computer:

   ```
   */5 * * * * /usr/bin/node /home/you/sync-check.mjs run --state /home/you/sync-check.json >/dev/null 2>&1
   ```

**When it alerts.** One or two failed checks in a row stay quiet. The third sends the failure to the ping address with `/fail` added, 10 to 15 minutes after the trouble began. The message says what stopped working and what to check first.
If the monitor has no `/fail` address, or the computer has no internet, the missing pings alert you after about 25 minutes. The first check that passes clears the alert.
The sign-ins renew themselves. They end after 7 days without a check, or when the account's password is reset. Then run `sign-out` and `sign-in` again.

**Before planned work.** A normal upgrade restarts services within seconds and needs nothing. For work that takes longer than 10 minutes, stop the schedule first, wait 5 minutes for a running check to finish, then pause the check in the monitor. A ping can start a paused check again.
Afterwards, turn the schedule back on.

**Turn it off.**

1. Stop the schedule and wait 5 minutes for a running check to finish. Then pause or delete the check in the monitor.
2. End both sign-ins and delete the state file:

   ```sh
   node sync-check.mjs sign-out --state "$HOME/sync-check.json"
   ```

3. To remove its data too, [delete the account](#delete-a-server-account).

**What it costs the server.** Each check sends five small requests and adds about 220 bytes to the relay database, or about 23 MB a year. Every snapshot you keep grows by the same amount.
A database that sleeps when idle is unaffected, because the server's own health checks already query it every 30 seconds.
Deleting the account removes its edits from the next snapshot. To start again from nothing, turn the check off, delete the account and set it up with a new one.

### Rotate the workspace secrets key

The server seals workspace secrets, such as API keys and webhook links, with `DOHC_RELAY_LINK_KEY` until you set `DOHC_RELAY_SECRET_KEYS`.
`DOHC_RELAY_SECRET_KEYS` lists keys as `id:key`, separated by commas.
An id is 1 to 32 lowercase letters, digits, and dashes. Each key needs at least 32 characters.
The first key seals new secrets. Every listed key, and `DOHC_RELAY_LINK_KEY`, opens secrets sealed under it.

1. Make a new key:

   ```sh
   openssl rand -hex 32
   ```

2. Put it first in `.env.self-host`, and keep any key already listed after it:

   ```sh
   DOHC_RELAY_SECRET_KEYS=secrets-2026-12:NEW_KEY,secrets-2026-06:OLD_KEY
   ```

3. Run `node tools/self-host/bootstrap.mjs start`.
   At startup the relay reseals every secret, including incoming webhook signing secrets, under the first key and logs a line like this:

   ```text
   [sync-relay] workspace secrets on key secrets-2026-12: 12 resealed, 0 already current, 0 unreadable, 0 changed while resealing
   ```

4. When the line shows 0 unreadable and 0 changed while resealing, every secret is on the new key. Remove the old key from the list. If some are unreadable, check that the older keys are listed exactly as before and restart.

Keep the old key until then. A secret whose key you remove stops working until its owner adds it again in Settings.

### Upgrade the server

> [!WARNING]
> Before upgrading from 0.4.0, let workspace members finish sending changes and take the backups below. The upgrade removes workspace memberships, ends whole-workspace shares and withdraws apps published to that audience. It also [permanently deletes stored Direct messages and their attachments](#stored-direct-messages-are-deleted-on-upgrade). Wait for a phone release without Direct messages. [Plan the move to canvas sharing](upgrade-to-0.5.0.md) with the people using your server.

Each server release supports a range of relay API versions. `GET /ready` on the relay reports it as `apiVersions`.
A desktop newer than that range tells its user that the server runs an older version of dohc.
Upgrade the server to serve that desktop again.

`DOHC_RELAY_ENGINE_API_MIN` in `.env.self-host` sets the oldest relay API version a desktop may sync with. It is 2 by default.
A desktop older than that stops syncing and asks its user to update dohc. Its changes stay on that computer and sync once it is updated.
Share pages keep working. `GET /ready` reports the setting as `engineApiMin`.

For Collection records, upgrade the server first, then update phone apps and reload open browser tabs.
The server now checks that a delete request belongs to the same Collection history as the record the person saw.
An older phone app or browser tab cannot delete records on the updated server. Updated clients also disable deletion on older servers.
If both are old, a delete sent before a restore can remove a different record with the same ID and version after the restore.
If a delete went unanswered, check the list before deciding whether to delete again.

The server writes and accepts notes in the newer format, and desktops that sync with it start new notes in it.
To let a desktop older than version 2 sync for a while, set `DOHC_RELAY_ENGINE_API_MIN=1` and restart.

Save an encrypted relay snapshot online while the deployment keeps running:

```sh
sudo install -d -o 1000 -g 1000 -m 0700 /srv/dohc-backups
node scripts/self-host/recovery.mjs snapshot /srv/dohc-backups/relay-before-upgrade
```

If you use the bundled Postgres database, also save an online database dump before upgrading:

```sh
(umask 077 && install -d -m 0700 /srv/dohc-backups && \
  docker compose --env-file .env.self-host -f docker-compose.self-host.yml exec -T postgres \
    sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > /srv/dohc-backups/postgres-before-upgrade.sql.tmp && \
  mv /srv/dohc-backups/postgres-before-upgrade.sql.tmp /srv/dohc-backups/postgres-before-upgrade.sql)
```

An online snapshot covers offline file salvage, not an in-place relay `restore`.
If you want a stopped continuity-matched backup and full volume archive instead, run `bootstrap.mjs stop`, `recovery.mjs backup`, and `recovery.mjs archive` before upgrading.

Update the Compose files and scripts (`git pull` in a repository checkout, or copy the new release bundle).
Keep your `.env.self-host`, including `DOHC_DEPLOYMENT_NAME`, and all existing data volumes.
Do not rerun `init`.
Pull or load the new image, then upgrade in place (prefix with `sudo` if your gateway TLS files belong to root):

```sh
docker pull ghcr.io/dohchq/dohc-self-host:latest
node tools/self-host/bootstrap.mjs upgrade --image ghcr.io/dohchq/dohc-self-host:latest
```

If you built the image from source or pinned a specific tag, pass that image name instead.

The upgrade checks that the image is loaded, saves the previous configuration privately, updates `DOHC_IMAGE` and checks the deployment.
Unchanged services keep running.

1. Database migrations run first. If the new schema is incompatible with the older API, sign-in can fail until `workspace-api` finishes restarting.
2. If a gateway Caddyfile, Cloudflare trust file or app certificate changed, the upgrade recreates `gateway` before the application containers. This briefly interrupts ports 80 and 443.
   The same happens on the first upgrade from a release before gateway config hashing. Otherwise `gateway` and `postgres` keep running untouched.
3. Compose recreates only services with changed images or settings (`workspace-api` and `sync-relay`, then `share-web`).

During a backend restart, the gateway holds and retries incoming requests for up to 30 s.
Internal calls from `share-web` and `workspace-api` retry connection errors during the switch.
The single SQLite writer, `sync-relay`, usually needs a few seconds to restart or migrate SQLite. Building an index over a large relay log can take longer.
Live editing reconnects once the new relay listens.

If `DOHC_SHARE_WEB_SESSION_SEAL_KEY` is missing, the upgrade adds it so open share pages keep working across restarts.
If the upgrade fails, preserve the data and follow the recovery procedure.

### When the relay stops syncing after a failed write

When the relay cannot finish saving a write, for example because the disk is full, it cannot know whether that write was kept. It then refuses every request until it restarts, because only a start settles that write. Work it already confirmed is safe.

`sync-relay` restarts by itself. Every minute it checks that its database, its continuity record and the server's workspace copies each have 100 MB free, or a tenth of the disk if that is less. When they do, it exits, and the Compose file's restart policy starts it again.
So after a full disk, make room and wait a minute or two. If you run the relay without a restart policy, start it again yourself after it exits.

It stays stopped, and its log says so, in two cases that a restart could make worse:

- Something else changed its database or continuity record. Find and stop any other relay that uses the same files first.
- Its database is damaged. Follow [the recovery guide](self-host-recovery.md).

### Request logs

`workspace-api`, `sync-relay` and `share-web` each write one line per answered request: when it arrived, the method, the route and the status.
For example: `[share-web] request 2026-11-12T11:02:03.456Z GET /s/* 200`.
A line names the route's pattern, never the address that was requested, so link secrets, sign-in tokens and session ids stay out of it.
It also omits the caller's IP address and every header.
A path that matches no route logs as `unmatched`, a request to a published app as `app`, and the relay's service-to-service traffic as `replication`.

Docker keeps the newest 50 MB for `sync-relay`, 20 MB for `share-web` and 10 MB for `workspace-api`.
The gateway writes no request lines. Docker keeps its newest 50 MB of other messages.
These limits keep about a week of lines on a lightly used server, longer on a quieter one and less on a busy one.
Recreating a container deletes its lines.

To adjust retention, change `max-size` and `max-file` under `logging` in `docker-compose.self-host.yml`.
Keep logs only as long as necessary. They still show when each route was used, including when someone opened a share link.

### Report stored bytes

To see how much the server's accounts store, run this while the server is running:

```sh
node scripts/self-host/recovery.mjs usage
```

It reads the relay database read-only, without network access or secrets, and stops nothing.
It reports what owners and file contents store, beside the database's own size.
An owner's bytes are those counted toward its storage limit, the same figure the account deletion preview shows.

The report names no account. Add `--top N` to list the account IDs of the N largest owners.
Keep those IDs in your own notes, not in issues or chat.
The command refuses a stopped relay, because a read-only mount cannot create the database's write-ahead log index.

### Stored Direct messages are deleted on upgrade

The first time this release opens the relay database (`sync-relay.sqlite`), it permanently deletes every stored Direct message and attachment, along with conversations, blocks and queued alerts. **This cannot be undone.**
Any relay command from this release that opens the database for writing triggers deletion, even before server startup.
dohc no longer has Direct messages between two accounts. Workspace chats are unaffected.

- To keep a copy, take a backup before you upgrade, as [Upgrade the server](#upgrade-the-server) describes. Backups and snapshots taken earlier still hold the messages until you delete them or they expire.
- Before upgrading, make sure your clients no longer use Direct messages. Older clients show errors on those screens.

The upgrade drops the `sync_relay_direct_*` tables, then overwrites every free page in the database with zeros, so the messages and attachment bytes leave the file, including copies freed before the upgrade.
Then it frees those pages again with SQLite's `secure_delete`, which zeroes the parts the first pass could not reach.
It writes at most 64 MiB at a time and finishes before the relay starts listening, so that first start takes longer: about as long as writing the free space four times.
In tests on a desktop disk, a database holding 2 GiB of attachments and 1 GiB of workspace files took between 39 and 115 seconds.
If the start fails with `another connection is reading the relay database`, close the process that has the database open and start the relay again.
If the relay stops partway, the next start finishes the overwrite.
The overwrite clears the database file. It cannot reach copies the disk or file system kept underneath, such as volume snapshots.

The database file keeps its size. SQLite reuses the free pages before it grows the file, and `recovery.mjs usage` reports them as free.
A server first set up with this release never has these tables.

Every server keeps the `sync_relay_migrations` rows `direct-messages-v1`, `direct-messages-v2` and `push-direct-deliveries-v1`, and adds `direct-messages-removed-v1`.
A release from before Direct messages were removed then refuses to start with `direct message schema is missing or damaged`.
Nothing is damaged: the database is newer than that release. Run this release or later.
A backup from before the upgrade is a copy to recover files from, not a way back to the older release.

## Delete a server account

Deletion removes the server account, its owned workspaces and all their files, data, shares, apps, chats and history.

- Local copies stay on each device.
- Received shares end. Their local copies remain readable.
- Contributions to other people's workspaces stay in their history and discussion, including stored authorship snapshots.

Share-link and app credentials cannot delete a server account. To delete your account while signed in, follow these steps.

1. Request a preview with `POST /api/auth/account/deletion-preview`.
2. Check the email, server origin, owned workspace IDs, stored bytes and counts of shares and grants.
   The preview returns `passwordRequired: true` and a token that expires after five minutes. If the preview changes, request another before continuing.
3. Send the token and account password as `{"previewToken":"...","password":"..."}` to `POST /api/auth/account/delete`.

The server verifies the password before recording deletion and applies the same rate limits as password sign-in.
An incorrect or missing password blocks deletion, even for sessions created through device approval.

Deletion first blocks account access, then removes server data.
If another service is unavailable, deletion stays pending and account sessions remain blocked.
After the account-session fence commits, share links and server automation access can remain active until the relay receives its fence, especially during a relay outage.
The server resumes pending deletion after a restart.
The response reports `finished: true` only after the relay purge and account cleanup finish.

Account deletion does not edit backups.
Backups keep the account's data until you delete them.
Remove the person's email from `DOHC_SIGN_UP_EMAILS` yourself; the API does not change operator configuration.
An empty list opens sign-up; keep at least one address if you want sign-up closed.

## Disable a published app

If a published app is unsafe, find its publication ID in the owner's publication list or the app URL's `app` parameter.
Disabling it also puts the owner's app publishing on hold on this server. The owner sees the reason and cannot reactivate that publication.

Run this command from the deployment bundle directory on the server. The `sync-relay` container already has the continuity volume it needs.

```sh
docker compose --env-file .env.self-host -f docker-compose.self-host.yml exec -T sync-relay \
  node /app/services/sync-relay/dist/app-publication-takedown.js \
  --publication-id PUBLICATION_ID --reason "Phishing reported and confirmed"
```

On success, the command prints `Disabled publication` with that ID and exits with status 0.
The relay durably records the actor as "operator", the time and the reason.
It immediately refuses serving, new launches and writes for that publication, including requests from existing launches.

While the hold is on, the relay refuses every new publication and republication from that account.
That includes the same app on a new share link, an edited copy, and the app in another workspace.
The owner's other publications keep serving, including copies of the same app published before the takedown.
The command lists the owner's other active publications of the same app, such as the app on another share link or in another workspace.
Disable each of those by its own publication ID. An edited copy has a different bundle, so the list leaves it out.
The list shows up to 50 publications. Run the same takedown again to list the rest.
The hold belongs to the account. Deleting the account removes it.

To lift the hold, run the same command with `--lift-hold` instead of `--reason`.
Any publication taken down since the last lift identifies the hold:

```sh
docker compose --env-file .env.self-host -f docker-compose.self-host.yml exec -T sync-relay \
  node /app/services/sync-relay/dist/app-publication-takedown.js \
  --publication-id PUBLICATION_ID --lift-hold
```

The owner can then publish apps again. The disabled publication stays disabled.

The command uses a private socket inside the running relay container. Other publications, sync, and sharing keep running.
Use Compose's `--env-file`, `-f`, or `--project-name` options when selecting a custom deployment.
Exit codes are 0 for success, 2 for bad input, 3 for not found, and 1 for connection or operation failures.
The operator socket requires a secret from `/continuity/publication-operator.secret`, beside the deployment configuration.
The relay creates this file with mode 0600. The takedown command reads it automatically.

The client times out after 10 seconds. Retries preserve the first takedown record.
A retry after a lift holds the owner's app publishing again.

Restoring a backup taken before the takedown brings that publication back and removes the hold.
Run the takedown command again after restoring such a backup.
