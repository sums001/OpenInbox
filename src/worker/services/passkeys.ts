// Passkey (WebAuthn) registration, management, and per-user passkey-only policy.
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { all, first, isUniqueViolation, run } from '../db/db';
import { fromBase64Url, randomToken, toBase64Url } from '../lib/crypto';
import { badRequest, conflict, HttpError, notFound } from '../lib/errors';
import { newId } from '../lib/ids';
import { parseJson } from '../lib/json';
import type { SessionUser } from '../types';
import type { UserRow } from './users';

const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_PASSKEYS = 20;

interface PasskeyRow {
  id: number;
  user_id: number;
  credential_id: string;
  public_key: string;
  counter: number;
  transports: string;
  name: string;
  created_at: number;
  last_used_at: number | null;
}

interface ChallengeRow {
  id: string;
  user_id: number | null;
  kind: 'registration' | 'authentication';
  challenge: string;
  rp_id: string;
  origin: string;
  expires_at: number;
}

export interface PasskeySummary {
  id: number;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
  transports: string[];
}

function rpFromUrl(reqUrl: string): { rpID: string; origin: string } {
  const url = new URL(reqUrl);
  return { rpID: url.hostname, origin: url.origin };
}

async function storeChallenge(
  db: D1Database,
  input: { userId: number | null; kind: 'registration' | 'authentication'; challenge: string; rpID: string; origin: string },
): Promise<string> {
  const id = randomToken(24);
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM webauthn_challenges WHERE expires_at < ?').bind(now),
    db
      .prepare('INSERT INTO webauthn_challenges (id, user_id, kind, challenge, rp_id, origin, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, input.userId, input.kind, input.challenge, input.rpID, input.origin, now, now + CHALLENGE_TTL_MS),
  ]);
  return id;
}

async function consumeChallenge(
  db: D1Database,
  id: string,
  kind: 'registration' | 'authentication',
  userId?: number,
): Promise<ChallengeRow | null> {
  const now = Date.now();
  const row = userId !== undefined
    ? await first<ChallengeRow>(
        db,
        'SELECT id, user_id, kind, challenge, rp_id, origin, expires_at FROM webauthn_challenges WHERE id = ? AND kind = ? AND user_id = ? AND expires_at >= ?',
        id,
        kind,
        userId,
        now,
      )
    : await first<ChallengeRow>(
        db,
        'SELECT id, user_id, kind, challenge, rp_id, origin, expires_at FROM webauthn_challenges WHERE id = ? AND kind = ? AND expires_at >= ?',
        id,
        kind,
        now,
      );
  if (!row) return null;
  const delRes = await run(db, 'DELETE FROM webauthn_challenges WHERE id = ?', id);
  // Ensure single-use even if two verification requests race.
  if (delRes.meta.changes === 0) return null;
  return row;
}

export async function listPasskeys(db: D1Database, userId: number): Promise<PasskeySummary[]> {
  const rows = await all<Pick<PasskeyRow, 'id' | 'name' | 'created_at' | 'last_used_at' | 'transports'>>(
    db,
    'SELECT id, name, created_at, last_used_at, transports FROM passkeys WHERE user_id = ? ORDER BY created_at DESC',
    userId,
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    transports: parseJson<string[]>(r.transports, []),
  }));
}

export async function beginPasskeyRegistration(db: D1Database, user: SessionUser, rpName: string, reqUrl: string) {
  const existing = await all<Pick<PasskeyRow, 'credential_id' | 'transports'>>(
    db,
    'SELECT credential_id, transports FROM passkeys WHERE user_id = ?',
    user.id,
  );
  if (existing.length >= MAX_PASSKEYS) {
    throw badRequest(`You can have at most ${MAX_PASSKEYS} passkeys. Remove one you no longer use.`);
  }
  const { rpID, origin } = rpFromUrl(reqUrl);
  const options = await generateRegistrationOptions({
    rpName: rpName || 'OpenInbox',
    rpID,
    userName: user.email,
    userDisplayName: user.name || user.email,
    userID: new Uint8Array(new TextEncoder().encode(String(user.id))),
    attestationType: 'none',
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'preferred',
    },
    excludeCredentials: existing.map((p) => ({
      id: p.credential_id,
      transports: parseJson<string[]>(p.transports, []),
    })),
  });
  const challengeId = await storeChallenge(db, {
    userId: user.id,
    kind: 'registration',
    challenge: options.challenge,
    rpID,
    origin,
  });
  return { challengeId, options };
}

export async function finishPasskeyRegistration(
  db: D1Database,
  user: SessionUser,
  challengeId: string,
  name: string,
  credential: Record<string, unknown>,
): Promise<PasskeySummary> {
  const ch = await consumeChallenge(db, challengeId, 'registration', user.id);
  if (!ch) throw badRequest('Passkey setup expired. Try again.', 'challenge_expired');

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: credential as unknown as RegistrationResponseJSON,
      expectedChallenge: ch.challenge,
      expectedOrigin: ch.origin,
      expectedRPID: ch.rp_id,
      requireUserVerification: false,
    });
  } catch (e) {
    throw badRequest(e instanceof Error ? e.message : 'Passkey verification failed.', 'invalid_passkey');
  }

  if (!verification.verified || !verification.registrationInfo) {
    throw badRequest('Passkey verification failed.', 'invalid_passkey');
  }

  const { credential: verifiedCred } = verification.registrationInfo;
  const transports = verifiedCred.transports ?? [];
  const id = newId();
  const now = Date.now();
  const cleanName = name.trim() || 'Passkey';

  try {
    await run(
      db,
      'INSERT INTO passkeys (id, user_id, credential_id, public_key, counter, transports, name, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)',
      id,
      user.id,
      verifiedCred.id,
      toBase64Url(verifiedCred.publicKey),
      verifiedCred.counter,
      JSON.stringify(transports),
      cleanName,
      now,
    );
  } catch (e) {
    if (isUniqueViolation(e)) throw conflict('This passkey is already registered.');
    throw e;
  }

  return {
    id,
    name: cleanName,
    createdAt: now,
    lastUsedAt: null,
    transports,
  };
}

export async function deletePasskey(db: D1Database, userId: number, passkeyId: number): Promise<string> {
  const target = await first<Pick<PasskeyRow, 'id' | 'name'>>(
    db,
    'SELECT id, name FROM passkeys WHERE id = ? AND user_id = ?',
    passkeyId,
    userId,
  );
  if (!target) throw notFound('Passkey not found.');

  const policy = await first<{ passkey_only: number; n: number }>(
    db,
    'SELECT u.passkey_only, (SELECT COUNT(*) FROM passkeys WHERE user_id = u.id) AS n FROM users u WHERE u.id = ?',
    userId,
  );
  if (policy?.passkey_only && policy.n <= 1) {
    throw badRequest('Turn off passkey-only login before removing your last passkey.', 'last_passkey');
  }

  await run(db, 'DELETE FROM passkeys WHERE id = ? AND user_id = ?', passkeyId, userId);
  return target.name;
}

export async function setPasskeyOnly(db: D1Database, userId: number, enabled: boolean): Promise<void> {
  if (enabled) {
    const count = await first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?', userId);
    if ((count?.n ?? 0) === 0) {
      throw badRequest('Add at least one passkey before enabling passkey-only login.', 'no_passkeys');
    }
  }
  await run(db, 'UPDATE users SET passkey_only = ? WHERE id = ?', enabled ? 1 : 0, userId);
}

export async function beginPasskeyAuthentication(db: D1Database, reqUrl: string, email?: string) {
  const { rpID, origin } = rpFromUrl(reqUrl);
  let allowCredentials: { id: string; transports?: string[] }[] | undefined;

  const trimmed = email?.trim().toLowerCase();
  if (trimmed) {
    const user = await first<{ id: number }>(db, "SELECT id FROM users WHERE email = ? AND status = 'active'", trimmed);
    if (user) {
      const rows = await all<Pick<PasskeyRow, 'credential_id' | 'transports'>>(
        db,
        'SELECT credential_id, transports FROM passkeys WHERE user_id = ?',
        user.id,
      );
      if (rows.length > 0) {
        allowCredentials = rows.map((r) => ({
          id: r.credential_id,
          transports: parseJson<string[]>(r.transports, []),
        }));
      }
    }
  }

  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: 'preferred',
    ...(allowCredentials ? { allowCredentials } : {}),
  });
  const challengeId = await storeChallenge(db, {
    userId: null,
    kind: 'authentication',
    challenge: options.challenge,
    rpID,
    origin,
  });
  return { challengeId, options };
}

export async function finishPasskeyAuthentication(
  db: D1Database,
  challengeId: string,
  credential: Record<string, unknown>,
): Promise<{ user: UserRow; passkeyName: string }> {
  const ch = await consumeChallenge(db, challengeId, 'authentication');
  if (!ch) throw badRequest('Sign-in prompt expired. Try again.', 'challenge_expired');

  const credentialId = typeof credential.id === 'string' ? credential.id : '';
  if (!credentialId) throw new HttpError(401, 'invalid_passkey', 'Passkey not recognized.');

  const row = await first<
    UserRow & {
      passkey_id: number;
      passkey_name: string;
      credential_id: string;
      public_key: string;
      counter: number;
      transports: string;
    }
  >(
    db,
    `SELECT u.*, p.id AS passkey_id, p.name AS passkey_name, p.credential_id, p.public_key, p.counter, p.transports
       FROM passkeys p JOIN users u ON u.id = p.user_id
      WHERE p.credential_id = ?`,
    credentialId,
  );
  if (!row) throw new HttpError(401, 'invalid_passkey', 'Passkey not recognized.');

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: credential as unknown as AuthenticationResponseJSON,
      expectedChallenge: ch.challenge,
      expectedOrigin: ch.origin,
      expectedRPID: ch.rp_id,
      credential: {
        id: row.credential_id,
        publicKey: new Uint8Array(fromBase64Url(row.public_key)),
        counter: row.counter,
        transports: parseJson<string[]>(row.transports, []),
      },
      requireUserVerification: false,
    });
  } catch {
    throw new HttpError(401, 'invalid_passkey', 'Passkey verification failed.');
  }

  if (!verification.verified) {
    throw new HttpError(401, 'invalid_passkey', 'Passkey verification failed.');
  }
  if (row.status !== 'active') {
    throw new HttpError(403, 'disabled', 'This account is disabled. Ask an admin.');
  }

  await run(
    db,
    'UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?',
    verification.authenticationInfo.newCounter,
    Date.now(),
    row.passkey_id,
  );

  return { user: row, passkeyName: row.passkey_name };
}
