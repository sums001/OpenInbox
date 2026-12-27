-- OAuth 2.0 / OIDC providers, short-lived PKCE states, linked user accounts, and per-user OAuth-only policy.
ALTER TABLE users ADD COLUMN oauth_only INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN has_password INTEGER NOT NULL DEFAULT 1;
ALTER TABLE sessions ADD COLUMN oauth_reauth_at INTEGER;
ALTER TABLE sessions ADD COLUMN oauth_reauth_provider TEXT;

CREATE TABLE oauth_providers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  client_id TEXT NOT NULL,
  client_secret TEXT NOT NULL,          -- encrypted with ENCRYPTION_KEY (lib/crypto.ts)
  issuer_url TEXT,
  authorization_url TEXT,
  token_url TEXT,
  userinfo_url TEXT,
  scopes TEXT NOT NULL DEFAULT 'openid profile email',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE oauth_accounts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  provider_id INTEGER NOT NULL REFERENCES oauth_providers (id) ON DELETE CASCADE,
  provider_user_id TEXT NOT NULL,
  email TEXT,
  display_name TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  UNIQUE (provider_id, provider_user_id),
  UNIQUE (user_id, provider_id)
);
CREATE INDEX oauth_accounts_user ON oauth_accounts (user_id);

CREATE TABLE oauth_invites (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,      -- SHA-256 hex of raw invite token
  created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX oauth_invites_user ON oauth_invites (user_id);
CREATE INDEX oauth_invites_expiry ON oauth_invites (expires_at);

CREATE TABLE oauth_states (
  state TEXT PRIMARY KEY,
  provider_id INTEGER NOT NULL REFERENCES oauth_providers (id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users (id) ON DELETE CASCADE, -- non-null when linking, re-authenticating, or accepting an invite
  session_id TEXT REFERENCES sessions (id) ON DELETE CASCADE, -- non-null when linking or re-authenticating an active session
  invite_id INTEGER REFERENCES oauth_invites (id) ON DELETE CASCADE,
  intent TEXT NOT NULL CHECK (intent IN ('login', 'link', 'invite', 'reauth')),
  code_verifier TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  next_path TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX oauth_states_expiry ON oauth_states (expires_at);
