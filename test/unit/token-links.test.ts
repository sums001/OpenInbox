import { describe, expect, it } from 'vitest';
import { allAccountsTokenUrl, TOKEN_PERMISSIONS, tokenTemplateUrl } from '../../src/shared/constants';

const keys = (url: string) => JSON.parse(new URL(url).searchParams.get('permissionGroupKeys')!) as { key: string; type: string }[];

describe('token links', () => {
  it('makes an account token by default, with permission group ids', () => {
    const url = tokenTemplateUrl();
    expect(url.startsWith('https://dash.cloudflare.com/?to=/:account/api-tokens&')).toBe(true);
    expect(keys(url).map((k) => k.key)).toEqual(TOKEN_PERMISSIONS.map((p) => p.id));
    expect(url).not.toContain('accountId');
  });

  it('makes a user token for all accounts only when asked, with the dashboard keys', () => {
    const url = new URL(allAccountsTokenUrl());
    expect(url.pathname).toBe('/profile/api-tokens');
    expect(url.searchParams.get('accountId')).toBe('*');
    expect(url.searchParams.get('zoneId')).toBe('all');
    expect(keys(url.href).map((k) => k.key)).toContain('email_routing_rule');
  });
});
