// Shared OAuth 2.0 / OIDC provider detection, labels, and quick-fill presets.

export type OAuthBrand =
  | 'google'
  | 'github'
  | 'microsoft'
  | 'gitlab'
  | 'discord'
  | 'apple'
  | 'authentik'
  | 'keycloak'
  | 'generic';

export const OAUTH_BRAND_LABELS: Record<OAuthBrand, string> = {
  google: 'Google',
  github: 'GitHub',
  microsoft: 'Microsoft',
  gitlab: 'GitLab',
  discord: 'Discord',
  apple: 'Apple',
  authentik: 'Authentik',
  keycloak: 'Keycloak',
  generic: 'OAuth',
};

export interface OAuthPreset {
  brand: Exclude<OAuthBrand, 'generic'>;
  name: string;
  issuerUrl: string;
  authorizationUrl: string;
  tokenUrl: string;
  userinfoUrl: string;
  scopes: string;
  manual: boolean;
}

export const OAUTH_PRESETS: OAuthPreset[] = [
  {
    brand: 'google',
    name: 'Google',
    issuerUrl: 'https://accounts.google.com',
    authorizationUrl: '',
    tokenUrl: '',
    userinfoUrl: '',
    scopes: 'openid profile email',
    manual: false,
  },
  {
    brand: 'github',
    name: 'GitHub',
    issuerUrl: '',
    authorizationUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    userinfoUrl: 'https://api.github.com/user',
    scopes: 'read:user user:email',
    manual: true,
  },
  {
    brand: 'microsoft',
    name: 'Microsoft',
    issuerUrl: 'https://login.microsoftonline.com/common/v2.0',
    authorizationUrl: '',
    tokenUrl: '',
    userinfoUrl: '',
    scopes: 'openid profile email',
    manual: false,
  },
  {
    brand: 'gitlab',
    name: 'GitLab',
    issuerUrl: 'https://gitlab.com',
    authorizationUrl: '',
    tokenUrl: '',
    userinfoUrl: '',
    scopes: 'openid profile email',
    manual: false,
  },
  {
    brand: 'discord',
    name: 'Discord',
    issuerUrl: '',
    authorizationUrl: 'https://discord.com/api/oauth2/authorize',
    tokenUrl: 'https://discord.com/api/oauth2/token',
    userinfoUrl: 'https://discord.com/api/users/@me',
    scopes: 'identify email',
    manual: true,
  },
  {
    brand: 'apple',
    name: 'Apple',
    issuerUrl: 'https://appleid.apple.com',
    authorizationUrl: '',
    tokenUrl: '',
    userinfoUrl: '',
    scopes: 'name email',
    manual: false,
  },
  {
    brand: 'authentik',
    name: 'Authentik',
    issuerUrl: '',
    authorizationUrl: '',
    tokenUrl: '',
    userinfoUrl: '',
    scopes: 'openid profile email',
    manual: false,
  },
  {
    brand: 'keycloak',
    name: 'Keycloak',
    issuerUrl: '',
    authorizationUrl: '',
    tokenUrl: '',
    userinfoUrl: '',
    scopes: 'openid profile email',
    manual: false,
  },
];

function parseUrlSafe(raw?: string | null): URL | null {
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

export function detectOAuthBrand(input: {
  name?: string | null;
  issuerUrl?: string | null;
  authorizationUrl?: string | null;
}): OAuthBrand {
  const urls = [parseUrlSafe(input.issuerUrl), parseUrlSafe(input.authorizationUrl)].filter(
    (u): u is URL => u !== null,
  );

  for (const u of urls) {
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    if (host === 'accounts.google.com' || host.endsWith('.googleapis.com') || host.endsWith('.google.com')) return 'google';
    if (host === 'github.com' || host.endsWith('.github.com')) return 'github';
    if (host === 'login.microsoftonline.com' || host === 'login.live.com' || host.endsWith('.microsoftonline.com')) return 'microsoft';
    if (host === 'gitlab.com' || host.includes('gitlab')) return 'gitlab';
    if (host === 'discord.com' || host === 'discordapp.com' || host.endsWith('.discord.com')) return 'discord';
    if (host === 'appleid.apple.com' || host.endsWith('.apple.com')) return 'apple';
    if (path.includes('/application/o/') || host.includes('authentik')) return 'authentik';
    if (path.includes('/realms/') || host.includes('keycloak')) return 'keycloak';
  }

  const name = (input.name ?? '').toLowerCase();
  if (/\bgoogle\b/.test(name)) return 'google';
  if (/\bgithub\b/.test(name)) return 'github';
  if (/\b(microsoft|azure|entra)\b/.test(name)) return 'microsoft';
  if (/\bgitlab\b/.test(name)) return 'gitlab';
  if (/\bdiscord\b/.test(name)) return 'discord';
  if (/\bapple\b/.test(name)) return 'apple';
  if (/\bauthentik\b/.test(name)) return 'authentik';
  if (/\bkeycloak\b/.test(name)) return 'keycloak';
  return 'generic';
}

export function oauthSignInLabel(provider: { name?: string | null; brand: OAuthBrand }): string {
  if (provider.brand !== 'generic') {
    return `Sign in with ${OAUTH_BRAND_LABELS[provider.brand]}`;
  }
  const name = provider.name?.trim();
  return name ? `Sign in with ${name}` : 'Sign in with OAuth';
}
