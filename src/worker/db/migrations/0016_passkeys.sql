-- Passkey (WebAuthn) credentials, short-lived challenges, and per-user passkey-only sign-in policy.
ALTER TABLE users ADD COLUMN passkey_only INTEGER NOT NULL DEFAULT 0;

CREATE TABLE passkeys (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,   -- base64url credential ID
  public_key TEXT NOT NULL,             -- base64url COSE public key
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT NOT NULL DEFAULT '[]', -- JSON array of AuthenticatorTransport strings
  name TEXT NOT NULL DEFAULT 'Passkey',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX passkeys_user ON passkeys (user_id);

CREATE TABLE webauthn_challenges (
  id TEXT PRIMARY KEY,                  -- random token returned to client to correlate options & verification
  user_id INTEGER REFERENCES users (id) ON DELETE CASCADE, -- NULL for discoverable login challenges
  kind TEXT NOT NULL CHECK (kind IN ('registration', 'authentication')),
  challenge TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX webauthn_challenges_expiry ON webauthn_challenges (expires_at);
