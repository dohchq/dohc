-- People who sign in to a shared app with an emailed code. They are not
-- server accounts: nothing here references "user", and each app's people are
-- their own. The same address in two apps, or in two workspaces, is two
-- unrelated app users with nothing linking them.
create table if not exists app_auth_users (
  id text primary key,
  workspace_id text not null,
  app_scope_id text not null,
  email text not null,
  created_at timestamptz not null default clock_timestamp(),
  unique (workspace_id, app_scope_id, email)
);

-- Only a hash of each session token is stored.
create table if not exists app_auth_sessions (
  token_hash text primary key,
  user_id text not null references app_auth_users (id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default clock_timestamp()
);
create index if not exists app_auth_sessions_user_id on app_auth_sessions (user_id);
create index if not exists app_auth_sessions_expires_at on app_auth_sessions (expires_at);

-- One live code per app and address. Sending another replaces it. A row is
-- found by a keyed hash of its workspace, app, and address, so an address
-- that never signs in is not stored.
create table if not exists app_auth_codes (
  code_key text primary key,
  workspace_id text not null,
  code_hash text not null,
  attempts integer not null default 0 check (attempts >= 0),
  expires_at timestamptz not null
);
create index if not exists app_auth_codes_expires_at on app_auth_codes (expires_at);

-- Sign-in limits. A bucket names a keyed hash of what it counts (an address,
-- a network address, or an app owner), never the value itself, and keeps the
-- time of each request still inside its window. It expires when the last one
-- leaves.
create table if not exists app_auth_limits (
  bucket text primary key,
  hits timestamptz[] not null,
  expires_at timestamptz not null
);
create index if not exists app_auth_limits_expires_at on app_auth_limits (expires_at);
