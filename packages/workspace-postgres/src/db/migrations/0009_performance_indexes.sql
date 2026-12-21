-- Performance indexes for verified email resolution, app sign-in listing/cleanup,
-- and device code cleanup during account deletion.
set local lock_timeout = '5s';

create index if not exists "user_verified_lower_email_idx"
  on "user" (lower("email"))
  where "emailVerified" = true;

create index if not exists app_auth_users_scope_id
  on app_auth_users (workspace_id, app_scope_id, id);

create index if not exists app_auth_codes_workspace_id
  on app_auth_codes (workspace_id);

create index if not exists "deviceCode_userId_idx"
  on "deviceCode" ("userId")
  where "userId" is not null;
