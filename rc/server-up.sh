#!/usr/bin/env bash
# Starts the release candidate's own server bundle behind a temporary quick tunnel. Prints no address or secret.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; work="$RUNNER_TEMP/rc"; mkdir -p "$work/tls" "$work/routes"
cd "$RUNNER_TEMP/bundle/dohc-release"
docker image load -i services.tar > /dev/null
id="$(jq -r .imageId release.json)"; image="dohc-self-host:$RC"
[[ "$(docker image inspect "$image" --format '{{.Id}}')" == "$id" ]] || { echo "::error::The image is not the recorded one."; exit 1; }
echo "Server image $id, revision $(jq -r .revision release.json)"

curl -fsSL -o "$work/cloudflared" https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
chmod +x "$work/cloudflared"
# A new name sometimes gets no public DNS record, so take one only once two public resolvers know it.
for attempt in 1 2 3 4 5; do
  nohup "$work/cloudflared" tunnel --no-autoupdate --url http://127.0.0.1:1791 > "$work/tunnel.log" 2>&1 &
  echo $! > "$work/tunnel.pid"
  origin=""; known=""
  for _ in $(seq 60); do
    origin="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$work/tunnel.log" | grep -v '//api\.' | head -1 || true)"
    [[ -n "$origin" ]] && break; sleep 1
  done
  if [[ -n "$origin" ]]; then
    host="${origin#https://}"; echo "::add-mask::$origin"; echo "::add-mask::$host"; echo "::add-mask::${host%%.*}"
    sleep 5
    for second in $(seq 5 5 90); do
      if [[ -n "$(dig +short +time=3 +tries=1 @1.1.1.1 "$host" A)" && -n "$(dig +short +time=3 +tries=1 @8.8.8.8 "$host" A)" ]]; then known=1; break; fi
      sleep 5
    done
  fi
  [[ -n "$known" ]] && { echo "Attempt $attempt: the temporary address resolves after about $second s"; break; }
  echo "Attempt $attempt: the temporary address never resolved; taking a new one"
  cp "$work/tunnel.log" "$work/tunnel-attempt-$attempt.log"; kill "$(cat "$work/tunnel.pid")"; sleep 2
done
[[ -n "$known" ]] || { echo "::error::No tunnel address resolved."; exit 1; }
mailroute="rc-mail-$(openssl rand -hex 24)"; echo "::add-mask::$mailroute"
password="Rc-$(openssl rand -hex 18)"; echo "::add-mask::$password"
printf '%s' "$origin" > "$work/origin"

# The mail sink: STARTTLS with a throwaway certificate that only these containers trust.
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=rc-mail-ca" -keyout "$work/tls/ca.key" -out "$work/tls/ca.pem" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=mailbox" -keyout "$work/tls/mail.key" -out "$work/tls/mail.csr" 2>/dev/null
openssl x509 -req -in "$work/tls/mail.csr" -CA "$work/tls/ca.pem" -CAkey "$work/tls/ca.key" -CAcreateserial -days 2 \
  -extfile <(printf 'subjectAltName=DNS:mailbox') -out "$work/tls/mail.pem" 2>/dev/null
chmod 644 "$work"/tls/*
cat > "$work/routes/mailbox.caddy" <<CADDY
@mailbox path /$mailroute /$mailroute/*
handle @mailbox {
  reverse_proxy mailbox:8025
}
CADDY
cat > "$work/extra.yml" <<YAML
services:
  mailbox:
    image: axllent/mailpit:latest
    restart: unless-stopped
    networks: [dohc]
    environment:
      MP_WEBROOT: /$mailroute/
      MP_SMTP_TLS_CERT: /tls/mail.pem
      MP_SMTP_TLS_KEY: /tls/mail.key
      MP_SMTP_REQUIRE_STARTTLS: 'true'
      MP_DISABLE_VERSION_CHECK: 'true'
    volumes: ['$work/tls:/tls:ro']
  workspace-api:
    environment: {NODE_EXTRA_CA_CERTS: /rc-tls/ca.pem}
    volumes: ['$work/tls/ca.pem:/rc-tls/ca.pem:ro']
  sync-relay:
    environment: {NODE_EXTRA_CA_CERTS: /rc-tls/ca.pem}
    volumes: ['$work/tls/ca.pem:/rc-tls/ca.pem:ro']
  gateway:
    ports: !override ['127.0.0.1:1791:8080']
    volumes: !override
      - '$here/Caddyfile:/etc/caddy/Caddyfile:ro'
      - '$work/routes:/etc/caddy/routes.d:ro'
      - dohc_self_host_tls:/data
      - dohc_self_host_gateway_config:/config
YAML
node tools/self-host/bootstrap.mjs init --origin "$origin" --name "Release check" --image "$image" > "$work/init.log" 2>&1
emails=""
for person in ana ben cleo full; do for where in win mac phone lane; do emails+="$person.$where@rc.test,"; done; done
set_value() { grep -q "^$1=" .env.self-host && sed -i "s|^$1=.*|$1='$2'|" .env.self-host || echo "$1='$2'" >> .env.self-host; }
set_value DOHC_SMTP_HOST mailbox; set_value DOHC_SMTP_PORT 1025; set_value DOHC_SMTP_SECURE false
set_value DOHC_SMTP_USER ''; set_value DOHC_SMTP_PASSWORD ''
set_value DOHC_SMTP_FROM 'dohc <noreply@rc.test>'; set_value DOHC_SIGN_UP_EMAILS "${emails%,}"
set_value DOHC_RELAY_ACCOUNT_QUOTA_BYTES "$QUOTA"; set_value DOHC_EXTRA_COMPOSE_FILE "$work/extra.yml"
status=0; node scripts/check-self-host.mjs --start > "$work/check.log" 2>&1 || status=$?
grep -E '^\[(ok|missing)\]' "$work/check.log" | cut -d' ' -f1-6 | sed -E 's# - .*##'
jq -n --arg origin "$origin" --arg mail "$origin/$mailroute" --arg password "$password" '{origin:$origin,mail:$mail,password:$password}' > "$work/note.json"
# The full readiness check includes native engine and public HTTPS steps that need signed-in input, so judge the parts it can start.
for check in "compose startup" "ready service:workspace-api" "ready service:sync-relay" "ready service:share-web"; do
  grep -qF "[ok] $check" "$work/check.log" || { echo "::error::Missing: $check"; status=9; break; }
  status=0
done
exit "$status"
