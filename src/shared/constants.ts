// Values shared by the Worker and the web app.

export const APP_NAME = 'OpenInbox';

// The upstream repository, used for the in-app "update available" notice. Forks and Deploy
// button copies keep pointing here so they hear about new releases.
export const UPSTREAM_REPO = 'sums001/OpenInbox';

// Cloudflare free-plan limits the dashboard measures against. Daily limits reset at 00:00 UTC.
export const FREE_LIMITS = {
  workerRequestsPerDay: 100_000,
  d1RowsReadPerDay: 5_000_000,
  d1RowsWrittenPerDay: 100_000,
  d1DatabaseBytes: 500 * 1000 * 1000,
  d1AccountBytes: 5 * 1000 * 1000 * 1000,
  r2StorageBytes: 10 * 1000 * 1000 * 1000,
  r2ClassAPerMonth: 1_000_000,
  r2ClassBPerMonth: 10_000_000,
  emailRoutingMessageBytes: 25 * 1024 * 1024,
} as const;

// The raw .eml is kept in D1 (text-only mode) only up to this size: 950,000 latin1 bytes is at
// most 1.9 MB as UTF-8, under D1's 2 MB value limit.
export const RAW_D1_MAX_BYTES = 950_000;

export const DEFAULT_SETTINGS = {
  maxInboundMb: 25,
  trashRetentionDays: 30,
  spamRetentionDays: 30,
  spamPolicy: 'spam' as SpamPolicy,
  remoteImages: 'block' as RemoteImagesPolicy,
  senderLogos: 'off' as SenderLogosPolicy,
  tracking: 'off' as TrackingPolicy,
  // Off by default: a zone added to any account the token reaches shouldn't get Email Routing and
  // DNS changes unless the admin asked for that.
  autoDomains: 'off' as AutoDomainsPolicy,
};

export type SpamPolicy = 'spam' | 'reject' | 'off';
// 'on': every zone the Cloudflare token can reach, in any account, is added and set up by itself.
export type AutoDomainsPolicy = 'on' | 'off';
export type RemoteImagesPolicy = 'block' | 'allow';
// Senders' BIMI logos next to their mail, for the whole instance.
export type SenderLogosPolicy = 'off' | 'on';
// Open and click tracking of all mail people send, for the whole instance.
export type TrackingPolicy = 'off' | 'on';

export const PROVIDER_TYPES = ['resend', 'brevo', 'mailjet', 'cloudflare', 'smtp'] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];

// Free-tier sending caps, used as defaults when a provider is connected. Users can change them.
export const PROVIDER_INFO: Record<ProviderType, {
  label: string;
  website: string;
  dailyLimit: number | null;
  monthlyLimit: number | null;
  freeTier: string;
  hasDomainApi: boolean;
  hasWebhookApi: boolean;
}> = {
  resend: {
    label: 'Resend',
    website: 'https://resend.com',
    dailyLimit: 100,
    monthlyLimit: 3000,
    freeTier: '3,000 emails/month, 100/day',
    hasDomainApi: true,
    hasWebhookApi: true,
  },
  brevo: {
    label: 'Brevo',
    website: 'https://www.brevo.com',
    dailyLimit: 300,
    monthlyLimit: null,
    freeTier: '300 emails/day',
    hasDomainApi: true,
    hasWebhookApi: true,
  },
  mailjet: {
    label: 'Mailjet',
    website: 'https://www.mailjet.com',
    dailyLimit: 200,
    monthlyLimit: 6000,
    freeTier: '6,000 emails/month, 200/day',
    hasDomainApi: true,
    hasWebhookApi: true,
  },
  cloudflare: {
    label: 'Cloudflare',
    website: 'https://developers.cloudflare.com/email-service/',
    dailyLimit: null,
    monthlyLimit: 3000,
    freeTier: '3,000 emails/month on Workers Paid',
    hasDomainApi: false,
    hasWebhookApi: false,
  },
  smtp: {
    label: 'SMTP',
    website: '',
    dailyLimit: null,
    monthlyLimit: null,
    freeTier: 'Depends on your provider',
    hasDomainApi: false,
    hasWebhookApi: false,
  },
};

export const FOLDERS = ['inbox', 'sent', 'drafts', 'starred', 'snoozed', 'archive', 'allmail', 'spam', 'trash'] as const;
export type Folder = (typeof FOLDERS)[number];
// Folders a thread can physically be in. The others are views.
export const THREAD_FOLDERS = ['inbox', 'archive', 'spam', 'trash'] as const;
export type ThreadFolder = (typeof THREAD_FOLDERS)[number];

// Who may post to a mailing list.
export const LIST_POST_POLICIES = ['members', 'domain', 'anyone'] as const;
export type ListPostPolicy = (typeof LIST_POST_POLICIES)[number];
// Members per list. A post reaches all of them inside one email() invocation, and the free plan
// allows 1,000 D1 calls in it: an inbox copy takes 7, or up to 12 with alerts and forwarding on.
export const LIST_MAX_MEMBERS = 50;

export const LABEL_COLORS = ['slate', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'indigo', 'violet', 'pink'] as const;
export type LabelColor = (typeof LABEL_COLORS)[number];

export const ROLES = ['owner', 'admin', 'member'] as const;
export type Role = (typeof ROLES)[number];

// Inbox API key scopes: read mail, send mail, change threads (read state, folders, labels).
export const API_SCOPES = ['read', 'send', 'modify'] as const;
// 'admin' (the admin API at /api/v1/admin) is not in the list above: only an admin can give it,
// and only to a phone, when allowing it to connect. A key made by hand never has it.
export type ApiScope = (typeof API_SCOPES)[number] | 'admin';
export const API_KEY_PREFIX = 'oik_';

// Cloudflare API token permissions OpenInbox needs. `id` is the permission group ID (from the
// List permission groups API). `dash` is the short key the dashboard's pre-filled user token link
// takes; it silently drops keys it doesn't know, and differs from `key` for Email Routing.
// `optional` ones unlock extras.
export const TOKEN_PERMISSIONS = [
  { key: 'zone', dash: 'zone', id: 'c8fed203ed3043cba015a93ad1616f1f', type: 'read', scope: 'Zone', name: 'Zone', access: 'Read', why: 'List your domains', optional: false },
  { key: 'dns', dash: 'dns', id: '4755a26eedb94da69e1066d98aa820be', type: 'edit', scope: 'Zone', name: 'DNS', access: 'Edit', why: 'Write MX, SPF, DKIM and DMARC records', optional: false },
  { key: 'zone_settings', dash: 'zone_settings', id: '3030687196b94b638145a3953da2b699', type: 'edit', scope: 'Zone', name: 'Zone Settings', access: 'Edit', why: 'Turn on Email Routing', optional: false },
  { key: 'email_routing_rules', dash: 'email_routing_rule', id: '79b3ec0d10ce4148a8f8bdc0cc5f97f2', type: 'edit', scope: 'Zone', name: 'Email Routing Rules', access: 'Edit', why: 'Route mail to OpenInbox', optional: false },
  { key: 'workers_routes', dash: 'workers_routes', id: '28f4b596e7d643029c524985477ae49a', type: 'edit', scope: 'Zone', name: 'Workers Routes', access: 'Edit', why: 'Open the app on mail.yourdomain', optional: true },
  { key: 'analytics', dash: 'analytics', id: '9c88f9c5bce24ce7af9a958ba9c504db', type: 'read', scope: 'Zone', name: 'Analytics', access: 'Read', why: 'Show Email Routing delivery logs', optional: true },
  { key: 'workers_scripts', dash: 'workers_scripts', id: 'e086da7e2179491d91ee5f35b3ca210a', type: 'edit', scope: 'Account', name: 'Workers Scripts', access: 'Edit', why: 'Find this Worker and its database', optional: false },
  { key: 'email_routing_addresses', dash: 'email_routing_address', id: 'e4589eb09e63436686cd64252a3aebeb', type: 'edit', scope: 'Account', name: 'Email Routing Addresses', access: 'Edit', why: 'Verify addresses for forwarding', optional: true },
  { key: 'email_sending', dash: 'email_sending', id: '5df633d6b41c42bcaf5b4a62b9d14b64', type: 'edit', scope: 'Account', name: 'Email Sending', access: 'Edit', why: 'Send through Cloudflare instead of another provider', optional: true },
  { key: 'account_analytics', dash: 'account_analytics', id: 'b89a480218d04ceb98b4fe57ca29dc1f', type: 'read', scope: 'Account', name: 'Account Analytics', access: 'Read', why: 'Show free-tier usage on the dashboard', optional: true },
  { key: 'account_settings', dash: 'account_settings', id: 'c1fde68c7bcc44588cbb6ddbc16d6480', type: 'read', scope: 'Account', name: 'Account Settings', access: 'Read', why: 'Show your account name (recommended)', optional: true },
  { key: 'workers_r2', dash: 'workers_r2', id: 'bf7481a1826f439697cb59a20b22293e', type: 'edit', scope: 'Account', name: 'Workers R2 Storage', access: 'Edit', why: 'Create the attachments bucket (optional feature)', optional: true },
] as const;

// The dashboard's create-token form, pre-filled. Only account-owned token links accept permission
// group IDs (user token links take short keys only), so this makes an account token; ":account"
// lets the dashboard pick the account. Account tokens also keep working if the person leaves it.
// This is the default: most installs use one account, and many people are also members of
// accounts that aren't theirs (an employer's, a client's), which an all-accounts token could change.
export const ACCOUNT_TOKENS_URL = 'https://dash.cloudflare.com/?to=/:account/api-tokens';

export function tokenTemplateUrl(): string {
  const keys = TOKEN_PERMISSIONS.map(({ id, type }) => ({ key: id, type }));
  const params = new URLSearchParams({ permissionGroupKeys: JSON.stringify(keys), name: 'OpenInbox' });
  return `${ACCOUNT_TOKENS_URL}&${params}`;
}

// Opt-in, for domains in more than one Cloudflare account: a user token pre-filled with every
// permission on all accounts and all zones, so domains outside the Worker's account can be added
// through a relay (services/relay.ts). The user token form takes the short `dash` keys.
export const USER_TOKENS_URL = 'https://dash.cloudflare.com/profile/api-tokens';

export function allAccountsTokenUrl(): string {
  const keys = TOKEN_PERMISSIONS.map(({ dash, type }) => ({ key: dash, type }));
  const params = new URLSearchParams({ permissionGroupKeys: JSON.stringify(keys), name: 'OpenInbox', accountId: '*', zoneId: 'all' });
  return `${USER_TOKENS_URL}?${params}`;
}
