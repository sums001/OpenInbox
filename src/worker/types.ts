import type { Env } from './env';
import type { AppSettings } from './db/settings';
import type { ApiScope, JmapMode, Role } from '../shared/constants';

export interface SessionUser {
  id: number;
  email: string;
  name: string;
  role: Role;
  mustChangePassword: boolean;
  totpEnabled: boolean;
  preferences: Record<string, unknown>;
}

export interface SessionInfo {
  id: string;
  mfaPending: boolean;
}

// The API key behind an /api/v1 request.
export interface ApiKeyInfo {
  id: number;
  // 'device': the key of a phone connected by QR code (services/devices.ts).
  kind: 'key' | 'device';
  name: string;
  scopes: ApiScope[];
  mailboxIds: number[] | null;
}

// The app password behind an /api/jmap request (auth/jmap.ts).
export interface JmapKeyInfo {
  id: number;
  name: string;
  scopes: ApiScope[];
  mailboxIds: number[] | null;
  mode: JmapMode;
  loginAddress: string | null;
}

export type AppBindings = {
  Bindings: Env;
  Variables: {
    settings: AppSettings;
    user: SessionUser | null;
    session: SessionInfo | null;
    apiKey: ApiKeyInfo | null;
    jmapKey?: JmapKeyInfo | null;
  };
};
