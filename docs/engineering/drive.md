# Run the dohc Drive server

Use this runbook to run dohc Drive's first server from a self-host release.
Drive runs the same release as any [self-hosted server](../how-to/self-host.md), with the settings in [`tools/drive/drive.env.example`](../../tools/drive/drive.env.example).
[`tools/drive/drive.mjs`](../../tools/drive/drive.mjs) checks the host and then runs the release's own check, start, and move commands.
Follow the sections in order. Each step names who acts:

- **Operator**: the person who runs commands on the server and keeps its secrets.
- **Provider**: an action in the DigitalOcean, Neon, Cloudflare, Postmark, or Healthchecks.io console.
- **Approval**: a step that needs the release owner's approval before it runs. Approve each one separately.

The approval steps are the snapshot bucket lock, DNS publication, the first start, the first mail delivery test, a rebuild after total loss, each update, each change to the sign-up list, and switching on the sync check.

## What Drive uses

| Part | Service |
| --- | --- |
| Server | A DigitalOcean Droplet in New York, with IPv4 only |
| Relay data | One DigitalOcean volume in the same datacenter, mounted by its filesystem UUID |
| Accounts | Neon Postgres 17 in AWS us-east-1, through its direct endpoint |
| Edge | Cloudflare, proxying `drive.dohc.computer` and `*.dohc.app` |
| Mail | Postmark SMTP on port 2525 with STARTTLS |
| Snapshots | Cloudflare R2, with a Healthchecks.io heartbeat |
| Sync check | Off. [Switch on the sync check](#switch-on-the-sync-check) lists the steps |
| Disk watch | A second Healthchecks.io check, pinged every hour while the volume is less than 70% full |

The server's origin is `https://drive.dohc.computer`.
The relay accepts live editing on `drive.dohc.computer,sync-relay:1788`. The release derives that list from `DOHC_PUBLIC_HOST`.
Published apps use the app domain `dohc.app`.

## Prepare the server

1. **Provider:** Create a Droplet in a New York datacenter with Docker, Docker Compose 2.24.4 or newer, and Node.js 24.16 or newer.
   Create it with IPv6 off. `drive.mjs` and the rehearsal refuse a host with a global IPv6 address, because Docker publishes ports 80 and 443 on IPv6 too.
   Do not create or attach a volume yet.
2. **Provider:** Create a Cloud Firewall and apply it to the Droplet:
   - Permit inbound TCP 80 and 443 only from Cloudflare's IPv4 ranges, as listed in the bundle's `tools/self-host/cloudflare-proxies.caddy`.
   - Permit inbound TCP 22 only from the operator's approved addresses.
   - Permit no other inbound traffic. Do not open UDP 443, even though Compose publishes it.
   Docker's published ports bypass ufw, so the Cloud Firewall is the origin's only filter.
   Cloudflare's ranges also admit other Cloudflare customers. The firewall does not prove that a request came through Drive's zone.
3. **Provider:** Confirm in DigitalOcean that the Cloud Firewall lists the Droplet.

## Build and copy the release

1. **Operator:** On a build machine, check out the release commit and follow [Build the deployment bundle](../how-to/self-host.md#build-the-deployment-bundle).
   Use `dohc-self-host:<release-revision>` as the image and `../dohc-release` as the output.
   Use the full commit ID as `<release-revision>`. `drive.mjs` refuses a bundle built from uncommitted source.
2. **Operator:** Copy the Drive recipe from the same commit beside the bundle:

   ```sh
   mkdir ../dohc-drive
   git archive <release-revision> tools/drive docs/engineering/drive.md | tar -x -C ../dohc-drive
   ```

3. **Operator:** Copy both folders to the server, at `/srv/dohc-release` and `/srv/dohc-drive`.
   Keep a copy of both folders off the server. A replacement server needs the same bundle.
4. **Operator:** Load the image on the server with `sudo docker image load -i /srv/dohc-release/services.tar`.

`drive.mjs` checks that `release.json` records a clean build for `linux/amd64`, that every bundled file is present, and that the loaded image has the recorded ID and revision.

## Rehearse on the new server

The rehearsal is the server's first step. It needs no provider accounts.
It runs before the volume, the accounts, and the configuration exist, so nothing it leaves behind can reach them.

1. **Operator:** Run the rehearsal as root, in a session that survives a dropped connection, such as `tmux`:

   ```sh
   sudo node /srv/dohc-drive/tools/drive/rehearse.mjs --bundle /srv/dohc-release --image dohc-self-host:<release-revision> \
     --output /root/dohc-rehearsal
   ```

   The rehearsal refuses a server with a global IPv6 address. It also refuses when Docker already has containers or volumes.
2. **Operator:** Read the result. The rehearsal passed when it prints `[ok]` for each check and exits with status 0.
   If a check fails, stop and report the failure before you go on.
3. **Operator:** Rebuild the server before you go on if the rehearsal reports that cleanup left something, does not exit with status 0, or stops before it prints `Evidence:`.
   Destroy the Droplet, then start again from [Prepare the server](#prepare-the-server).
   A leftover mount, loop device, container, or volume must never meet the deployment.
4. **Operator:** Copy the evidence file that the rehearsal names after `Evidence:` off the server. Then delete its folder:

   ```sh
   sudo rm -r /root/dohc-rehearsal
   ```

   The evidence file holds the rehearsal's commands and assertions. It holds no secrets.

The rehearsal runs `drive.mjs` check, start, and move against loop-device volumes, a local CA, and a local TLS-only Postgres in place of Neon.
The release check's public HTTPS steps need public DNS and a browser-trusted viewer certificate, so the rehearsal expects only those steps to fail.

The release has no setting to trust a local CA for mail, snapshot storage, or the heartbeat, so the rehearsal does not test them.
It also does not test a valid app launch or live editing in a browser.
[Accept the server](#accept-the-server) tests each of these with the real providers.
The rehearsal does not prove Neon's certificate chain, Cloudflare edge behavior, the viewer's certificate through Cloudflare, DigitalOcean firewall enforcement, volume attachment, power-loss durability, or an R2 bucket lock.

## Prepare the volume

1. **Provider:** Create a volume in the same datacenter and attach it to the Droplet.
   Attach no other copy of it. `drive.mjs` refuses when two attached devices have the volume's filesystem UUID, as a restored volume snapshot does.

### Prepare a new volume

Do these steps once, for a new and empty volume only.
Never format a volume that could hold a deployment. `drive.mjs` never formats a disk.

1. **Operator:** Find the volume and its device:

   ```sh
   lsblk -o NAME,SIZE,FSTYPE,UUID,MOUNTPOINT
   ```

2. **Operator:** If the new volume has no filesystem, format it as ext4. Replace `<volume-device>` with its device, such as `/dev/sda`:

   ```sh
   sudo mkfs.ext4 -L dohc-drive <volume-device>
   ```

3. **Operator:** Record the volume's filesystem UUID from `lsblk`. This runbook calls it `<volume-uuid>`. Keep it with the server's private notes.
4. **Operator:** Mount the volume by its UUID, and make the mount persist.
   The mount options make Docker wait for the volume at boot, and fail to start without it:

   ```sh
   sudo install -d -m 0755 /mnt/dohc-drive
   echo 'UUID=<volume-uuid> /mnt/dohc-drive ext4 defaults,nofail,noatime,nodev,nosuid,noexec,x-systemd.before=docker.service,x-systemd.required-by=docker.service 0 2' | sudo tee -a /etc/fstab
   sudo mount /mnt/dohc-drive
   findmnt -o TARGET,SOURCE,UUID /mnt/dohc-drive
   ```

   `findmnt` must show `<volume-uuid>`. If it shows another UUID or nothing, stop and check the volume.
5. **Operator:** Create the deployment folders on the mounted volume. The services run as UID 1000:

   ```sh
   sudo install -d -m 0700 -o 1000 -g 1000 /mnt/dohc-drive/dohc/sync-relay /mnt/dohc-drive/dohc/continuity \
     /mnt/dohc-drive/dohc/host-data /mnt/dohc-drive/dohc/snapshots
   ```

Create these folders only here. After the first start, a missing folder means the wrong volume. Recreating it would start an empty deployment.

## Set up the providers

Do these steps before the configuration and the first start. The configuration needs their values, and the first start uses each of them.

### Accounts in Neon

1. **Provider:** Create a Neon project in AWS us-east-1 with Postgres 17, a database for Drive only, and a role that owns it.
2. **Provider:** Use the project's direct endpoint as `DOHC_POSTGRES_HOST`, not the pooled endpoint, whose host name contains `-pooler`.
   The pooled endpoint can drop the setting that makes a confirmed account change wait for storage.
   Leave `synchronous_commit` at `on`. Neon reports `fsync` as `off` and `synchronous_standby_names` as `walproposer`, and the release accepts only that pair with `fsync` off.
   On another provider, `on` waits for a standby only if the provider set up a synchronous one. Without it, losing the database server or failing over to a standby that is behind can bring back an ended session.
   See [Keep accounts in an external Postgres](../how-to/self-host.md#keep-accounts-in-an-external-postgres) for what the release does with each value.
3. **Operator:** Install Neon's CA file on the server. `drive.mjs` requires root as its owner and mode 0644:

   ```sh
   sudo install -D -m 0644 isrg-root-x1.pem /etc/dohc/postgres-ca.pem
   ```

The release connects to an external database only with `sslmode=verify-full`, so it needs a CA file to check Neon's certificate and host name.
Neon's certificates chain to ISRG Root X1.
Download its PEM from the link in Neon's [secure connections guide](https://neon.com/docs/connect/connect-securely).
The release has no setting to skip this check.

Neon's backups are the only backups of Drive's accounts.
Restore an older Neon state only when the current database is lost.
An older state brings back sessions that were revoked after it. Revoke them again after such a restore.

### Mail through Postmark

DigitalOcean blocks outbound ports 25, 465, and 587 on new Droplets.
Postmark accepts STARTTLS on port 2525, so Drive sends mail through `smtp.postmarkapp.com` on port 2525 with `DOHC_SMTP_SECURE=false`.
The release's mail sender requires STARTTLS for a remote host when `DOHC_SMTP_SECURE=false`, so mail is never sent unencrypted.

1. **Provider:** In Postmark, verify the sender domain `drive.dohc.computer` and create a server token.
2. **Operator:** Check the connection from the Droplet:

   ```sh
   openssl s_client -starttls smtp -connect smtp.postmarkapp.com:2525 -servername smtp.postmarkapp.com \
     -verify_hostname smtp.postmarkapp.com -verify_return_error </dev/null
   ```

   The check passed when the output shows `Verify return code: 0 (ok)`.
   If the certificate or its host name fails verification, `openssl` stops with an error and no session.

The first delivery test comes after the first start, in [Accept the server](#accept-the-server).

### Snapshot storage and heartbeat

The job takes its first snapshot as soon as the relay is healthy after the first start. Create its bucket, lock, and check first.

1. **Provider:** Create a private R2 bucket with lifecycle rules that delete objects under `hourly/` after 2 days and under `daily/` after 30 days, and abort incomplete multipart uploads after 1 day.
2. **Approval:** Add R2 bucket lock rules of 2 days for `hourly/` and 30 days for `daily/`. A locked snapshot cannot be deleted before the lock ends.
   A bucket made before the two prefixes changes its rules in the order in [Move an existing bucket to the two prefixes](../how-to/self-host-recovery.md#move-an-existing-bucket-to-the-two-prefixes).
3. **Provider:** Create an R2 token with Object Read & Write permission for that bucket only.
   R2 tokens cannot be limited to writing. The bucket lock keeps a token on a compromised server from deleting snapshots.
4. **Provider:** Create a Healthchecks.io check with a period of 1 hour. Send its alerts to the operator.
5. **Provider:** Create a second Healthchecks.io check for the disk, with a period of 1 hour. Send its alerts to the operator.

The job takes a snapshot every hour after the first, and pings Healthchecks.io only after an upload succeeds.
The first snapshot of each UTC day goes under `daily/`, the others under `hourly/`.
A failed snapshot emails `DOHC_SNAPSHOT_ALERT_EMAIL` at most once a day.
Missing pings show a job that stopped or cannot email.
See [Take hourly off-site snapshots](../how-to/self-host-recovery.md#take-hourly-off-site-snapshots) and [Verify an encrypted snapshot](../how-to/self-host-recovery.md#verify-an-encrypted-snapshot).

Snapshots omit accounts, host data, the configuration, and continuity.
An old snapshot supports file salvage. It does not restore a server.

No setting limits how much one account stores, so the disk check warns the operator before the volume fills.
Every hour, `drive.mjs disk-watch` pings the disk check while the volume is less than 70% full.
When the volume is 70% full or more, or is not mounted, it reports a failure, and Healthchecks.io alerts the operator at once.
Missing pings show a watch that stopped.
If the volume does fill, syncing stops until there is room, and `sync-relay` then restarts by itself. See [When the relay stops syncing after a failed write](../how-to/self-host.md#when-the-relay-stops-syncing-after-a-failed-write).

### App certificate

1. **Provider:** Create a Cloudflare Origin CA certificate for `*.dohc.app`, and install it as described in [Serve published apps behind Cloudflare](../how-to/self-host.md#serve-published-apps-behind-cloudflare).
   `drive.mjs` requires root as the owner of both files, with mode 0644 for the certificate and 0600 for the key.

The Origin CA certificate serves only the app hosts. It is not the edge certificate, and browsers do not trust it.

### Phone alerts

Drive sends iPhone alerts with an APNs auth key from the Apple Developer team that publishes the phone app.

1. **Provider:** In that Apple Developer account, create an APNs auth key and download its `.p8` file.
   Apple lets you download the file only once.
2. **Operator:** Keep the `.p8` file in the operator's password manager. A deployment archive leaves it out.
3. **Operator:** Install the key on the server, as described in [Send iPhone alerts](../how-to/self-host.md#send-iphone-alerts):

   ```sh
   sudo install -D -o root -g 1000 -m 0640 AuthKey_<key-id>.p8 /etc/dohc/apns-key.p8
   ```

After you create the configuration, add these values to `/etc/dohc/drive.env`, then replace the password manager copy:

```dotenv
DOHC_RELAY_APNS_TOPIC=app.dohc.mobile
DOHC_RELAY_APNS_ENVIRONMENTS=production
DOHC_RELAY_APNS_KEY_FILE=/etc/dohc/apns-key.p8
DOHC_RELAY_APNS_KEY_ID=<key-id>
DOHC_RELAY_APNS_TEAM_ID=<team-id>
```

Use `production,sandbox` only while development builds need alerts from Drive.
Leave all five empty to keep alerts off.

Android alerts need no provider account. Make a key pair as in [Send Android alerts](../how-to/self-host.md#send-android-alerts), add the three `DOHC_RELAY_PUSH_` values to `/etc/dohc/drive.env`, then replace the password manager copy.

## Create the configuration

1. **Operator:** Create the configuration with fresh secrets:

   ```sh
   cd /srv/dohc-release
   sudo install -d -m 0755 /etc/dohc
   sudo node tools/self-host/bootstrap.mjs init --origin https://drive.dohc.computer --name "dohc Drive" \
     --image dohc-self-host:<release-revision> --env-path /etc/dohc/drive.env
   ```

   The file belongs to root and has mode 0600. `drive.mjs` refuses it with any other owner or mode.
2. **Operator:** Copy each value from `/srv/dohc-drive/tools/drive/drive.env.example` into `/etc/dohc/drive.env`, and replace each placeholder.
3. **Operator:** Add the credentials to `/etc/dohc/drive.env` on the server only. Never put them in the repository, a ticket, or a chat:
   - `POSTGRES_PASSWORD`: the Neon role's password, in single quotes.
   - `DOHC_SMTP_USER` and `DOHC_SMTP_PASSWORD`: the Postmark server token, in both settings.
   - `DOHC_AUTH_GOOGLE_CLIENT_SECRET` and `DOHC_AUTH_GITHUB_CLIENT_SECRET`: only for the providers you turn on.
     Create an OAuth client with each provider, with the redirect address `https://drive.dohc.computer/api/auth/callback/google` or `https://drive.dohc.computer/api/auth/callback/github`.
     Set its client ID in the same file. See [Offer Google, GitHub, and emailed sign-in links](../how-to/self-host.md#offer-google-github-and-emailed-sign-in-links).
   - `DOHC_SNAPSHOT_S3_ACCESS_KEY_ID` and `DOHC_SNAPSHOT_S3_SECRET_ACCESS_KEY`: the R2 token for the snapshot bucket.
   - `DOHC_SNAPSHOT_ALERT_EMAIL`: the operator address for snapshot failures.
   - `DOHC_SNAPSHOT_HEARTBEAT_URL`: the snapshot check's Healthchecks.io ping URL.
   - `DOHC_DISK_HEARTBEAT_URL`: the disk check's Healthchecks.io ping URL.
   - `DOHC_SIGN_UP_EMAILS`: the approved addresses.

   Keep each value on one line. `drive.mjs` refuses a secret that spans lines, because it cannot hide that secret in its output.
4. **Operator:** Copy `/etc/dohc/drive.env` to the operator's password manager, as described in the next section.

### Keep the keys away from the server

**Operator:** Keep a copy of `/etc/dohc/drive.env` in the operator's password manager.
After each change to `/etc/dohc/drive.env`, replace the copy. Each step that changes the file says so.
Check that the copy holds `DOHC_SNAPSHOT_KEY` and `DOHC_RELAY_LINK_KEY`.
Without the snapshot key, nobody can open a snapshot. See [Keep the snapshot key away from the server](../how-to/self-host-recovery.md#keep-the-snapshot-key-away-from-the-server).
The release cannot rotate the relay link key, and a replacement server needs the same key to continue the deployment.
A replacement server uses this copy. An old copy can name an older image than the data needs.
Keep both keys out of evidence, logs, and public text.

### Choose who can sign up

Drive keeps sign-up private by default. `drive.mjs` refuses an empty `DOHC_SIGN_UP_EMAILS` list or an invalid email address unless `DOHC_DRIVE_OPEN_SIGN_UP=1` is set with `DOHC_SIGN_UP_EMAILS` empty and all three account limits (`DOHC_RELAY_ACCOUNT_QUOTA_BYTES`, `DOHC_RELAY_ACCOUNT_MAX_WORKSPACES`, `DOHC_RELAY_ACCOUNT_MAX_PUBLICATIONS`) configured.
The server also accepts an address that has a pending share invite, as [Choose who can create an account](../how-to/self-host.md#choose-who-can-create-an-account) describes.

**Approval:** Each change to `DOHC_SIGN_UP_EMAILS` needs approval.
Edit `DOHC_SIGN_UP_EMAILS` in `/etc/dohc/drive.env`, then apply it without stopping the server:

```sh
sudo node /srv/dohc-drive/tools/drive/drive.mjs start --bundle /srv/dohc-release --env-path /etc/dohc/drive.env --volume-uuid <volume-uuid>
```

Compose recreates only `workspace-api` while `gateway`, `sync-relay`, and `share-web` keep running.
The gateway holds sign-in and account requests while `workspace-api` restarts.
Then replace the password manager copy of `/etc/dohc/drive.env`.

## Publish DNS and TLS

These steps make the server reachable. **Approval:** Do them only after approval.

1. **Provider:** In Cloudflare, add a proxied A record for `drive.dohc.computer` with the Droplet's IPv4 address.
2. **Provider:** Add a proxied A record for `*.dohc.app` with the same address. Add no AAAA record for either name.
   Use the `dohc.app` apex for published apps only.
3. **Provider:** Set the SSL/TLS encryption mode to Full (strict) for both zones. Universal SSL covers both names at the edge.
4. **Provider:** Bypass the cache for both names. Turn off bot challenges for both names.
5. **Provider:** Keep Always Use HTTPS off for `drive.dohc.computer`, or exclude `/.well-known/acme-challenge/*` with a rule.
   Caddy gets the viewer's certificate through a challenge on port 80, and redirects every other HTTP request itself.

The viewer's certificate path through Cloudflare is not yet proven.
On the first start, check that Caddy obtains the viewer certificate through proxied port 80. Renewal must work the same way.
If either fails, stop and report it before you change the certificate setup.

## Check and start

1. **Operator:** Run the check. It changes nothing:

   ```sh
   sudo node /srv/dohc-drive/tools/drive/drive.mjs check --bundle /srv/dohc-release --env-path /etc/dohc/drive.env --volume-uuid <volume-uuid>
   ```

   `drive.mjs` checks the release, the configuration file's owner and mode, the Drive settings, the CA and app certificate files, the image, and IPv6.
   It checks that one attached device has `<volume-uuid>`, that it is mounted at `/mnt/dohc-drive`, and the four folders' owner, mode, and filesystem.
   It then runs the release's `scripts/check-self-host.mjs`, which validates the settings and the Compose configuration.
   The check passed when it ends with `Self-host check summary` and equal numbers.
2. **Approval:** Start the deployment for the first time, only after approval:

   ```sh
   sudo node /srv/dohc-drive/tools/drive/drive.mjs start --first-start --bundle /srv/dohc-release --env-path /etc/dohc/drive.env --volume-uuid <volume-uuid>
   ```

   Before it starts anything, `drive.mjs` asks Neon whether it holds dohc accounts, and refuses if it does.
   A first start under existing accounts would create a deployment that none of them can use.
   The release then refuses a first start when any deployment folder holds data.
   Every later start uses `start` without `--first-start`. `drive.mjs` never adds it.
   If the first start fails after it created the deployment, run `start` without `--first-start`.
   If it fails after the release set up the accounts database but before it created the deployment, both starts refuse.
   Keep the volume and the database as they are, and report the failure. Rebuild only under an approved plan.
3. **Operator:** Install the disk watch, which runs at 17 minutes past each hour:

   ```sh
   sudo tee /etc/cron.d/dohc-drive-disk >/dev/null <<'EOF'
   PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
   17 * * * * root node /srv/dohc-drive/tools/drive/drive.mjs disk-watch --env-path /etc/dohc/drive.env --volume-uuid <volume-uuid> >/dev/null 2>&1
   EOF
   ```

   The `PATH` line finds `node` where `sudo` finds it.
   The watch sends each failure's reason to Healthchecks.io, which shows it in the check's log.

### Check that only Cloudflare reaches the origin

Do this after the first start and after each move.

1. **Operator:** From a host outside Cloudflare and outside the approved SSH addresses, connect to the Droplet's IPv4 address:

   ```sh
   curl -sk --connect-timeout 5 https://<droplet-ipv4>/
   curl -s --connect-timeout 5 http://<droplet-ipv4>/
   nc -vz -w 5 <droplet-ipv4> 22
   ```

   Each command must time out. `curl` exits with status 28 when it times out.
2. **Provider:** Confirm in DigitalOcean that the Cloud Firewall lists the Droplet.

If any command connects, apply the Cloud Firewall to the Droplet at once, then check again.

## Accept the server

The rehearsal does not test mail, snapshots, the heartbeat, the disk watch, a published app or its entries, or live editing.
After the first start, the operator tests each of them with the real providers.
Do the checks in order. If a check fails, stop and report it.

Write each result in the server's acceptance record, with the release revision.
Never record a key, password, token, cookie, or email address.

1. **Operator:** [Check that only Cloudflare reaches the origin](#check-that-only-cloudflare-reaches-the-origin).
   Record the exit status of each command.

### Account email

1. **Approval:** Send the first delivery test only after approval.
2. **Operator:** Connect a desktop to Drive, as in [Connect the desktop app](../how-to/self-host.md#connect-the-desktop-app), with an approved address for its account.
   Its verification email is the delivery test. Open its link, approve the device, and check that **Sync this workspace** is on.

The check passes when the account's email arrives, and the mail provider's delivery record shows that the receiving server accepted it over TLS.
If the record does not show the transport, open the received message's headers.
The `Received` header added by the receiving server must show TLS, such as `with ESMTPS`.

Record only the time the email arrived, the delivery status, and the TLS indicator: the provider's TLS field, or the `with ESMTPS` text from the `Received` header.
Record nothing else from the message or the delivery record. The message holds the account's verification link.

### App launch

1. **Operator:** From the desktop you connected in [Account email](#account-email), publish a small app and share it with a link.
2. **Operator:** Open the share link in a browser. The app opens on a host under `dohc.app`.
3. **Operator:** In the browser's developer tools, copy the launch host and the value of its `__Host-dohc-app` cookie.
4. **Operator:** Within 30 minutes, request the launch page again with that cookie:

   ```sh
   curl -sS -o /dev/null -D - --cookie '__Host-dohc-app=<cookie>' https://<launch-host>/bootstrap \
     | sed 's/__Host-dohc-app=[^;]*/__Host-dohc-app=<hidden>/'
   ```

   This request ends the browser's app session. Reopen the share link to continue.

The check passes when the app loads in the browser and the command shows status 200 with these headers:

- `cache-control: private, no-store`
- `content-security-policy`, ending with `frame-ancestors 'none'`
- `cross-origin-opener-policy: same-origin`
- `cross-origin-resource-policy: same-origin`
- `permissions-policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()`
- `referrer-policy: no-referrer`
- `x-content-type-options: nosniff`
- `set-cookie: __Host-dohc-app=<hidden>`, with `Secure`, `HttpOnly`, `SameSite=Strict`, and `Path=/`

The response must not show `cf-cache-status: HIT`.

Record the command's output. Its `sed` step hides the cookie.

### App entries

A published app saves its visitors' entries in the owner's Collection, through the actions the owner approves.
A form's link accepts entries from 1,000 different visitors, each able to submit more than once. The workspace's [storage limit](../how-to/self-host.md#workspace-storage-limit) applies to the entries too.
This check uses the form that the desktop creates for a Collection.

1. **Operator:** On the desktop you connected in [Account email](#account-email), open a synced workspace.
   Choose **New collection** in the command palette (Ctrl+K, or Cmd+K on a Mac). Name it `Drive entry check` and the UTC date and time, such as `Drive entry check 20260115-0130`, so each run gets new folders. Turn on **Require Name**.
   A synced workspace creates the Collection on Drive, so any of your computers can run this check.
2. **Operator:** In the Collection's toolbar, choose **Manage Collection**, then **Create form**. Keep the Name field and choose **Create form**.
3. **Operator:** Open **App access** in the widget menu. Check its files and the access it requests, then choose **Approve and open**.
4. **Operator:** Open the app's review. Under **Publish**, choose **Create link** beside **Anyone with the link**.
   Check that the review says dohc made a view link to the app's folder, and that the table lists only the form's Adds records action, with a check under Link, Helpers, and You.
   Then choose **Publish**.
5. **Operator:** Choose **Copy app link** beside **Anyone with the link**, and close the review.
6. **Operator:** Open the link in a private browser window that is not signed in to Drive. The form opens.
   Enter `drive-entry-check-<UTC time>` as the Name, and choose **Submit**.
7. **Operator:** On the desktop, open the Collection. Choose **Manage Collection**, then **Refresh**. Close the Collection and open it again.
8. **Operator:** Open the app's review and choose **Unpublish** beside **Anyone with the link**, then **Unpublish app**.
   Close the review. Choose **Share app** in the app's toolbar, then **End link**, and **End link** again.
   In the Collection's toolbar, choose **Manage Collection**, then **Archive**, then **Archive Collection**. Archiving keeps the test record and its history.
   Open the old link again. It must no longer open the app.

The check passes when the browser shows `Response received.` on a host under `dohc.app`, the Collection shows exactly one record with that Name before and after it opens again, and the old link no longer opens the app.

Record the times, the Name you entered, and the number of records before and after. Record nothing from the link.

Drive leaves the relay's collection-create setting off. It would let apps save visitors' entries as Markdown files in a shared folder, which everyone with the link can read.

### Live edit

1. **Operator:** Sign in to two approved accounts, one in each of two browsers.
2. **Operator:** From a desktop connected to Drive, share one page with both accounts, with edit access.
3. **Operator:** Open the page in both browsers. Type a different line in each browser.
4. **Operator:** Reload both browsers.

The check passes when each browser shows the other browser's line without a reload, and both lines remain after the reload.
The release check proves the connection descriptor, not live editing.

Record what each browser showed before and after the reload.

### Snapshot

Do this on a Linux host other than the Droplet, with the same release bundle and its loaded image.

1. **Provider:** Wait until Healthchecks.io shows the first ping. Then confirm that the R2 bucket holds the first snapshot under `daily/<namespace>/`.
2. **Operator:** Write the password manager copy of `drive.env` to `$HOME/drive-check/drive.env`, with mode 0600.
3. **Operator:** Download the newest snapshot under `hourly/<namespace>/` or `daily/<namespace>/` from the R2 bucket into `$HOME/drive-check/offsite`.
4. **Operator:** Verify it, as in [Verify an encrypted snapshot](../how-to/self-host-recovery.md#verify-an-encrypted-snapshot):

   ```sh
   cd <release-bundle>
   node scripts/self-host/recovery.mjs verify "$HOME/drive-check/verified" --snapshot "$HOME/drive-check/offsite/<snapshot-file>" \
     --env-path "$HOME/drive-check/drive.env"
   ```

5. **Operator:** Delete the folder whether the check passed or failed. It holds the configuration and unencrypted workspace data:

   ```sh
   rm -r "$HOME/drive-check"
   ```

The check passes when the verify command exits with status 0 and reports the snapshot's namespace, generation, stamp, time, and release.
A wrong or truncated key fails here.

Record the verify command's output. It holds no key material.

### Heartbeat

1. **Operator:** Stop the snapshot job on the Droplet:

   ```sh
   sudo docker stop $(sudo docker ps --quiet --filter label=com.docker.compose.service=relay-snapshot)
   ```

2. **Operator:** Wait until Healthchecks.io marks the check down and alerts the operator.
   This takes up to 1 hour plus the check's grace time.
3. **Operator:** Start the snapshot job again:

   ```sh
   sudo docker start $(sudo docker ps --all --quiet --filter label=com.docker.compose.service=relay-snapshot)
   ```

   The job takes a snapshot when it starts, then pings Healthchecks.io.

The check passes when the operator receives the down alert, and Healthchecks.io then marks the check up again.

Record the times when the job stopped, the alert arrived, the job started, and the check recovered.

### Disk watch

1. **Operator:** Run the watch with a limit of 1%, so that it reports a failure:

   ```sh
   sudo node /srv/dohc-drive/tools/drive/drive.mjs disk-watch --env-path /etc/dohc/drive.env --volume-uuid <volume-uuid> --limit 1
   ```

   It exits with status 1 and ends with `Reported this to the disk check.`
2. **Operator:** Wait until Healthchecks.io marks the disk check down and alerts the operator.
3. **Operator:** Run the watch again without `--limit`. It prints `Pinged the disk check.`
4. **Operator:** After the next run at 17 minutes past the hour, confirm that Healthchecks.io shows its ping.

The check passes when the operator receives the down alert, Healthchecks.io marks the check up again, and the hourly run pings it.

Record the volume's use that each run printed, and the times of the alert, the recovery, and the hourly ping.

The server is accepted when every check passes.

## Switch on the sync check

The sync check saves a small edit every 5 minutes and alerts the operator when a second device stops receiving it.
It is off until these steps run. [Get an alert when edits stop arriving](../how-to/self-host.md#get-an-alert-when-edits-stop-arriving) says what it tests, when it alerts and how to turn it off.

1. **Approval:** Get approval to switch it on. The approval names the test account's address, the computer that runs the check, and who gets its alerts.
   Use an always-on computer other than the Droplet. The Droplet works too, because its request goes out through Cloudflare and back.
2. **Operator:** Add the test account's address to the sign-up list, as in [Choose who can sign up](#choose-who-can-sign-up). Create the account and keep its password in the password manager.
3. **Provider:** Create a third Healthchecks.io check with a period of 5 minutes and a grace time of 20 minutes. Send its alerts to the operator.
4. **Operator:** Copy `tools/self-host/sync-check.mjs` from the release bundle to that computer. Run its `sign-in` with `--server https://drive.dohc.computer`, then `run` once. Healthchecks.io shows the ping.
5. **Operator:** If `/etc/dohc/drive.env` sets no account limits, set `DOHC_RELAY_ACCOUNT_PLAN_KEY` in it, apply it with `drive.mjs start` as in [Choose who can sign up](#choose-who-can-sign-up), and replace the password manager copy.
   Then limit the test account with the command in step 4 of [Get an alert when edits stop arriving](../how-to/self-host.md#get-an-alert-when-edits-stop-arriving), using `sudo docker` for both `docker` commands.
6. **Operator:** Schedule `run` every 5 minutes.
7. **Operator:** Stop the schedule until Healthchecks.io alerts the operator, which takes about 25 minutes. Start it again and confirm that the check recovers.

To turn it off, stop the schedule, wait 5 minutes for a running check to finish, pause the Healthchecks.io check, then run `sign-out`. Turning it off needs no approval.

## Replace a dead server

Use this procedure when the Droplet fails and its volume survives.
The replacement continues from the last write on the volume. Nothing is rolled back.

Never restore a DigitalOcean volume snapshot, and never copy the volume.
A copy rolls back the relay database and its continuity record together, and the relay cannot detect that.

1. **Operator:** Fence the old Droplet:
   - Power it off in DigitalOcean, and detach the volume.
   - Reset the Neon role's password, so the old server's sign-in service cannot use the database.
   - Confirm in DigitalOcean that the old Droplet is off and the volume has no attachment.
2. **Provider:** Create a replacement Droplet as in [Prepare the server](#prepare-the-server), with IPv6 off and the same Cloud Firewall.
3. **Provider:** Attach the volume to the replacement Droplet. Attach no copy of it. `drive.mjs` never attaches a volume.
4. **Operator:** Copy the release bundle from the last approved update and the Drive recipe from the same commit to the replacement. Load its image.
5. **Operator:** Restore `/etc/dohc/drive.env` from the password manager, with root as owner and mode 0600.
   Set the new Neon password in `POSTGRES_PASSWORD`. Keep every other value, including the origin and all keys.
   Then replace the password manager copy.
6. **Operator:** Install the Neon CA file and the app certificate and key at the same paths, with the same owner and modes.
   If `DOHC_RELAY_APNS_KEY_FILE` is set, restore the APNs auth key from the password manager to that path, as in [Phone alerts](#phone-alerts), with root as owner, group 1000, and mode 0640.
7. **Operator:** Create the empty mount point, and add the same `/etc/fstab` line as in [Prepare a new volume](#prepare-a-new-volume):

   ```sh
   sudo install -d -m 0755 /mnt/dohc-drive
   ```

8. **Approval:** Point both A records at the replacement's IPv4 address.
9. **Operator:** Run the move:

   ```sh
   sudo node /srv/dohc-drive/tools/drive/drive.mjs move --bundle /srv/dohc-release --env-path /etc/dohc/drive.env --volume-uuid <volume-uuid>
   ```

10. **Operator:** [Check that only Cloudflare reaches the origin](#check-that-only-cloudflare-reaches-the-origin).
11. **Operator:** Install the disk watch, as in step 3 of [Check and start](#check-and-start). Then run it once without `--limit`. It prints `Pinged the disk check.`

The move mounts the volume by `<volume-uuid>` at `/mnt/dohc-drive` if it is not mounted.
It refuses when no attached volume has that UUID, when two attached devices have it, when the mount point is missing or not empty, or when another filesystem is mounted there.
It refuses when a deployment folder is missing, and never creates one.
The release move then refuses when a running container can write the deployment's storage, when Neon holds no dohc accounts, or when the relay deployment is missing from the volume.
Otherwise it starts the deployment and runs the release checks.

The replacement keeps the same origin, relay link key, snapshot key, sign-in and exchange secrets, Neon database, and image.
Devices need no changes.

## Recover from total loss

If the volume is lost, Drive loses the independent continuity record and the live-host data with it.
The current single-volume deployment has no full-service recovery point after that loss.
Keep traffic closed. Fence the old server, including its existing database connections. Preserve the current accounts database.
An older copy of both the relay and its continuity can pass local checks while bringing back revoked access.
Never promote a disk copy or start an empty relay against those accounts.

For [offline file salvage](../how-to/self-host-recovery.md#establish-the-recovery-point), use the latest successful snapshot you can verify.

1. **Operator:** Download the latest snapshot from R2 to a private folder on a host with the release image.
   Look under both `hourly/<namespace>/` and `daily/<namespace>/`; `hourly/` keeps 2 days and `daily/` keeps 30.
2. **Operator:** Verify it with the snapshot key, as in [Verify an encrypted snapshot](../how-to/self-host-recovery.md#verify-an-encrypted-snapshot).
3. **Operator:** Export its files, as in [Salvage portable files from an old snapshot](../how-to/self-host-recovery.md#salvage-portable-files-from-an-old-snapshot).

Keep the complete snapshot and its key. Salvage evidence omits Collection attachments.
Do not infer which orders arrived from exported files or resubmit them under new keys.
The [isolated repair drill](../how-to/self-host-recovery.md#rehearse-a-relay-repair-with-fictional-work) checks what survives with current continuity and what fails without it.
It provides no evidence of provider durability or protection against loss of this volume.

**Approval:** A new deployment after total loss is a rebuild. Plan it, including what happens to the Neon database, and get approval before any first start.
`drive.mjs start --first-start` refuses while Neon holds dohc accounts.

## Update the server

**Approval:** Each update needs approval.

1. **Operator:** Run `drive.mjs check` with the current bundle. Update only a server that passes it.
   If the sync check is on and the update may stop the server for more than 10 minutes, stop its schedule, wait 5 minutes, then pause its Healthchecks.io check. Start both again after the update.
2. **Operator:** Save an online relay snapshot before changing the bundle. Neon keeps point-in-time backups for accounts:

   ```sh
   cd /srv/dohc-release
   sudo install -d -o 1000 -g 1000 -m 0700 /srv/dohc-backups
   sudo node scripts/self-host/recovery.mjs snapshot /srv/dohc-backups/relay-before-upgrade --env-path /etc/dohc/drive.env
   ```

3. **Operator:** Build the new release and copy the Drive recipe from the same commit, as in [Build and copy the release](#build-and-copy-the-release).
4. **Provider:** If the new bundle's `tools/self-host/cloudflare-proxies.caddy` changed, update the Cloud Firewall's Cloudflare ranges to match.
5. **Operator:** Follow [Upgrade the server](../how-to/self-host.md#upgrade-the-server), using `--env-path /etc/dohc/drive.env`. Do not stop the deployment first.
6. **Operator:** Run `drive.mjs check` with the new bundle.
7. **Operator:** Replace the password manager copy of `/etc/dohc/drive.env`. The upgrade changes `DOHC_IMAGE`.

## Clean up

- Retain the complete encrypted snapshot and its key separately. Remove temporary copies and salvage output only after recovery and any investigation are complete. Verified copies and salvage output hold unencrypted workspace data.
- After a move passes its checks, destroy the old Droplet. Never destroy or reformat the volume.
- Keep the previous release bundle until the next update passes its checks.

## Optional server product analytics

Drive services send no analytics unless both `DOHC_ANALYTICS_KEY` (PostHog `phc_*` project key) and `DOHC_ANALYTICS_HOST` (for example `https://dohc.computer/telemetry`) are set in `/etc/dohc/drive.env`. Self-hosted deployments leave both unset. Every server event uses a fresh random `distinct_id` and records only aggregate counts (signups, sign-ins by client kind, account deletions, share link opens, published app launches, synced workspace activations, server automation outcomes, and remote MCP connections and write/error outcomes), never account identifiers, emails, workspace IDs, share secrets, or content.
