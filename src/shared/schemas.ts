// Request validation shared by the Worker (enforced) and the web app (form hints).
import { z } from 'zod';
import { API_SCOPES, LABEL_COLORS, PROVIDER_TYPES } from './constants';

export const address = z.object({ name: z.string().max(200).default(''), address: z.string().trim().min(3).max(254) });
const id = z.coerce.number().int().positive();

export const setupTokenSchema = z.object({
  token: z.string().trim().min(20, 'That does not look like a Cloudflare API token.').max(200),
  newKey: z.boolean().default(false),
});

export const claimSchema = z.object({
  zoneId: z.string().min(10).max(64),
  localPart: z.string().trim().min(1).max(64),
  displayName: z.string().trim().min(1, 'Enter your name.').max(100),
  password: z.string().min(10, 'Use at least 10 characters.').max(256),
  setupKey: z.string().min(1, 'Paste your recovery key.').max(500),
  replaceMx: z.boolean().default(false),
});

export const loginSchema = z.object({
  email: z.string().trim().min(3).max(254),
  password: z.string().min(1).max(256),
});

export const totpSchema = z.object({ code: z.string().trim().min(6).max(20) });

export const recoverSchema = z.object({
  email: z.string().trim().min(3).max(254),
  setupKey: z.string().min(1).max(500),
  newPassword: z.string().min(10).max(256),
});

export const passwordChangeSchema = z.object({ current: z.string().max(256).default(''), next: z.string().min(10).max(256) });

export const profileSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  preferences: z.record(z.string(), z.unknown()).optional(),
});

export const createUserSchema = z.object({
  name: z.string().trim().min(1).max(100),
  role: z.enum(['admin', 'member']),
  email: z.string().trim().max(254).optional(),
  newMailbox: z.object({ localPart: z.string().trim().min(1).max(64), domainId: id }).nullable().optional(),
  mailboxIds: z.array(id).max(100).optional(),
  password: z.string().max(256).optional(),
});

export const updateUserSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  role: z.enum(['admin', 'member']).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  email: z.string().trim().min(3).max(254).optional(),
});

export const memberSchema = z.object({ userId: id, canSend: z.boolean().default(true) });

export const createMailboxSchema = z.object({
  localPart: z.string().trim().min(1).max(64),
  domainId: id,
  displayName: z.string().trim().max(100).default(''),
  kind: z.enum(['personal', 'shared']).default('personal'),
  members: z.array(memberSchema).max(200).default([]),
});

export const autoReplySchema = z.object({
  enabled: z.boolean(),
  subject: z.string().max(300).default(''),
  body: z.string().max(10_000).default(''),
  startAt: z.number().int().nullable().optional(),
  endAt: z.number().int().nullable().optional(),
});

export const updateMailboxSchema = z.object({
  displayName: z.string().trim().max(100).optional(),
  kind: z.enum(['personal', 'shared']).optional(),
  signature: z.string().max(20_000).optional(),
  autoReply: autoReplySchema.nullable().optional(),
  forwardTo: z.array(z.string().trim().max(254)).max(5).optional(),
});

export const aliasSchema = z.object({ localPart: z.string().trim().min(1).max(64), domainId: id });
export const membersSchema = z.object({ members: z.array(memberSchema).max(200) });

export const addDomainSchema = z.object({ zoneId: z.string().min(10).max(64), replaceMx: z.boolean().default(false) });
export const domainPatchSchema = z.object({
  catchAllMailboxId: id.nullable().optional(),
  providerId: id.nullable().optional(),
  status: z.enum(['active', 'disabled']).optional(),
});
export const appDomainSchema = z.object({ subdomain: z.string().trim().min(1).max(63).default('mail') });
// The Worker checks the BIMI profile and the exact size limits (src/worker/mail/bimi.ts).
export const logoUrlSchema = z.object({ url: z.string().trim().url().max(2000) });

export const senderLogoSchema = z.object({ svg: z.string().min(1).max(40_000).optional(), certificate: z.string().max(70_000).nullable().optional() });

export const providerSchema = z.object({
  type: z.enum(PROVIDER_TYPES),
  name: z.string().trim().max(60).optional(),
  config: z.record(z.string(), z.unknown()),
  dailyLimit: z.number().int().min(0).nullable().optional(),
  monthlyLimit: z.number().int().min(0).nullable().optional(),
});

export const providerPatchSchema = z.object({
  name: z.string().trim().max(60).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  dailyLimit: z.number().int().min(0).nullable().optional(),
  monthlyLimit: z.number().int().min(0).nullable().optional(),
  isDefault: z.boolean().optional(),
  priority: z.number().int().min(0).max(1000).optional(),
  // Resend: count and show mail other apps send through the account (off by default).
  sentByOthers: z.boolean().optional(),
});

const bucketName = z.string().trim().min(3).max(63).regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/, 'Bucket names use lowercase letters, digits and dashes.');
export const r2Schema = z.object({
  bucket: bucketName,
  accessKeyId: z.string().trim().min(10).max(200),
  secretAccessKey: z.string().trim().min(10).max(200),
});
export const r2BucketSchema = z.object({ bucket: bucketName });

// A branding asset: an https: URL, or a path on this app ("/x", but not "//host" or "/\host").
function isBrandingUrl(v: string): boolean {
  if (v.startsWith('/')) return !v.startsWith('//') && !v.startsWith('/\\');
  try {
    return new URL(v).protocol === 'https:';
  } catch {
    return false;
  }
}

// '' or null clears the setting; a missing field stays missing so saving other settings leaves it alone.
const brandingUrl = z
  .string()
  .trim()
  .refine((v) => v === '' || isBrandingUrl(v), { message: 'Use an https:// URL or a path starting with /' })
  .transform((v) => (v === '' ? null : v))
  .nullable()
  .optional();

export const settingsSchema = z.object({
  instanceName: z.string().trim().min(1).max(60).optional(),
  logoUrl: brandingUrl,
  faviconUrl: brandingUrl,
  maxInboundMb: z.number().int().min(1).max(25).optional(),
  trashRetentionDays: z.number().int().min(1).max(3650).optional(),
  spamRetentionDays: z.number().int().min(1).max(3650).optional(),
  spamPolicy: z.enum(['spam', 'reject', 'off']).optional(),
  remoteImages: z.enum(['block', 'allow']).optional(),
  senderLogos: z.enum(['off', 'on']).optional(),
  tracking: z.enum(['off', 'on']).optional(),
  autoDomains: z.enum(['off', 'on']).optional(),
  appUrl: z.string().trim().url().max(200).optional(),
});

export const composeSchema = z.object({
  mailboxId: id,
  from: z.string().trim().min(3).max(254),
  to: z.array(address).max(100).default([]),
  cc: z.array(address).max(100).default([]),
  bcc: z.array(address).max(100).default([]),
  subject: z.string().max(998).default(''),
  html: z.string().max(1_500_000).default(''),
  text: z.string().max(1_500_000).optional(),
  replyToMessageId: id.nullable().optional(),
  attachmentIds: z.array(id).max(50).optional(),
  uploadIds: z.array(z.string().max(64)).max(50).optional(),
});

export const sendSchema = z.object({ sendAt: z.number().int().nullable().optional() });

const threadAction = z.enum(['read', 'unread', 'star', 'unstar', 'archive', 'inbox', 'spam', 'notspam', 'trash', 'delete', 'snooze', 'unsnooze', 'label', 'unlabel', 'assign']);

export const threadActionSchema = z.object({
  threadIds: z.array(id).min(1).max(500),
  action: threadAction,
  labelId: id.optional(),
  until: z.number().int().optional(),
  userId: id.nullable().optional(),
});

// An action on every conversation in a view, one batch per request (see routes/mail.ts).
export const viewActionSchema = z.object({
  mailbox: z.union([z.literal('all'), id]),
  view: z.enum(['inbox', 'sent', 'drafts', 'starred', 'snoozed', 'archive', 'allmail', 'spam', 'trash', 'label', 'assigned']),
  label: id.optional(),
  cursor: z.string().max(64).nullable().optional(),
  action: threadAction,
  labelId: id.optional(),
  until: z.number().int().optional(),
  userId: id.nullable().optional(),
});

export const labelSchema = z.object({ name: z.string().trim().min(1).max(60), color: z.enum(LABEL_COLORS).default('slate') });

export const filterSchema = z.object({
  name: z.string().trim().max(80).default(''),
  conditions: z.object({
    match: z.enum(['all', 'any']).default('all'),
    from: z.string().max(200).optional(),
    to: z.string().max(200).optional(),
    subject: z.string().max(200).optional(),
    body: z.string().max(200).optional(),
    hasAttachment: z.boolean().optional(),
    isList: z.boolean().optional(),
  }),
  actions: z.object({
    labelIds: z.array(id).max(20).optional(),
    folder: z.enum(['inbox', 'archive', 'spam', 'trash']).optional(),
    markRead: z.boolean().optional(),
    star: z.boolean().optional(),
    forwardTo: z.string().max(254).optional(),
    neverSpam: z.boolean().optional(),
  }),
  enabled: z.boolean().default(true),
});

export const NOTIFY_EVENTS = ['received', 'spam'] as const;
export const NOTIFY_FIELDS = ['to', 'from', 'subject', 'snippet', 'date', 'link'] as const;

export const notifyWebhookSchema = z.object({
  name: z.string().trim().max(80).default(''),
  type: z.enum(['discord', 'json']),
  url: z
    .string()
    .trim()
    .url()
    .max(500)
    .refine((u) => u.startsWith('https://'), 'The URL must start with https://.'),
  addresses: z.array(z.string().trim().toLowerCase().min(3).max(254).regex(/^[^\s@]*@[^\s@]+$/, 'Use a full address or @domain.')).max(50).default([]),
  events: z.array(z.enum(NOTIFY_EVENTS)).min(1, 'Pick at least one event.').default(['received']),
  fields: z.array(z.enum(NOTIFY_FIELDS)).min(1, 'Pick at least one field.').default(['to', 'from', 'subject']),
  enabled: z.boolean().default(true),
  username: z.string().trim().max(80).default(''),
  avatarUrl: z
    .string()
    .trim()
    .url()
    .max(500)
    .refine((u) => u.startsWith('https://'), 'The image URL must start with https://.')
    .nullable()
    .default(null),
  // A small image pasted or uploaded in the browser, already resized to 256×256.
  avatarImage: z
    .string()
    .max(400_000, 'The image is too large.')
    .regex(/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/, 'Unsupported image.')
    .nullable()
    .default(null),
});
export type NotifyWebhookInput = z.infer<typeof notifyWebhookSchema>;

export const noteSchema = z.object({ body: z.string().trim().min(1).max(5000) });
export const blockSchema = z.object({ pattern: z.string().trim().min(3).max(254), mailboxId: id.nullable().optional() });
export const destinationSchema = z.object({ email: z.string().trim().email().max(254) });
export const forwardRuleSchema = z.object({ domainId: id, ruleId: z.string().trim().min(1).max(64), enabled: z.boolean().optional() });
export const trustedSenderSchema = z.object({ pattern: z.string().trim().min(3).max(254) });

// Connecting a phone (services/devices.ts).
export const pairClaimSchema = z
  .object({
    code: z.string().trim().min(20).max(100).optional(),
    shortCode: z.string().trim().min(8).max(12).optional(),
    name: z.string().trim().min(1).max(60),
    platform: z.enum(['android', 'ios', 'web', 'other']).default('other'),
  })
  .refine((x) => !!x.code !== !!x.shortCode, 'Send either the code from the QR code or the short code.');
export const pairCollectSchema = z.object({ secret: z.string().trim().min(20).max(100) });
// An Expo push token for new-mail alerts on a connected phone; null turns them off.
export const devicePushSchema = z.object({
  token: z
    .string()
    .trim()
    .regex(/^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,200}\]$/, 'That is not an Expo push token.')
    .nullable(),
});
export const pairDecisionSchema = z.object({ allow: z.boolean(), admin: z.boolean().default(false) });
export const deviceUpdateSchema = z.object({ admin: z.boolean() });

export const apiKeySchema = z.object({
  // A key outlives sessions, so creating one asks for the password again.
  password: z.string().min(1, 'Enter your password.').max(256),
  name: z.string().trim().min(1, 'Name the key, e.g. the app that uses it.').max(60),
  scopes: z.array(z.enum(API_SCOPES)).min(1, 'Choose at least one permission.').max(API_SCOPES.length),
  mailboxIds: z.array(id).max(100).nullable().default(null),
  expiresInDays: z.number().int().min(1).max(3650).nullable().default(null),
});

// Recipients as "ann@example.com" or { name, address }.
const recipient = z.union([z.string().trim().min(3).max(254).transform((a) => ({ name: '', address: a })), address]);

export const apiSendSchema = z
  .object({
    from: z.string().trim().min(3).max(254),
    to: z.array(recipient).min(1, 'Add at least one recipient.').max(100),
    cc: z.array(recipient).max(100).default([]),
    bcc: z.array(recipient).max(100).default([]),
    subject: z.string().max(998).default(''),
    text: z.string().max(1_500_000).optional(),
    html: z.string().max(1_500_000).optional(),
    inReplyTo: id.optional(),
    sendAt: z.union([z.number().int().positive(), z.iso.datetime({ offset: true })]).optional(),
    attachments: z
      .array(z.object({ filename: z.string().trim().min(1).max(200), contentType: z.string().trim().max(100).default('application/octet-stream'), content: z.string().max(28_000_000) }))
      .max(10)
      .default([]),
  })
  .refine((m) => !!(m.text?.trim() || m.html?.trim()), { message: 'Give the message a text or html body.', path: ['text'] });

// 'delete' is for good, and only for conversations already in Trash or Spam.
const apiThreadAction = z.enum(['read', 'unread', 'star', 'unstar', 'archive', 'inbox', 'spam', 'notspam', 'trash', 'delete', 'snooze', 'unsnooze', 'label', 'unlabel']);
export const apiThreadActionSchema = threadActionSchema.extend({ action: apiThreadAction }).omit({ userId: true });

// An action on every conversation in a view, one batch per request: "select all", "empty Trash".
export const apiViewActionSchema = z.object({
  mailbox: z.union([z.literal('all'), id]).default('all'),
  view: z.enum(['inbox', 'sent', 'drafts', 'starred', 'snoozed', 'archive', 'allmail', 'spam', 'trash']),
  cursor: z.string().max(64).nullable().optional(),
  action: apiThreadAction,
  labelId: id.optional(),
  until: z.number().int().optional(),
});

// The push services browsers subscribe with. The Worker POSTs to a subscription's endpoint, so
// it only accepts these hosts: anything else would let a user make the Worker call any URL.
const PUSH_HOSTS = ['fcm.googleapis.com', 'web.push.apple.com'];
const PUSH_HOST_SUFFIXES = ['.push.services.mozilla.com', '.notify.windows.com'];

export function isPushEndpoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s));
}

const pushEndpoint = z.string().trim().max(1000).refine(isPushEndpoint, 'Not a push service this server can send to.');

export const pushSubscriptionSchema = z.object({
  endpoint: pushEndpoint,
  // base64url, unpadded: an uncompressed P-256 point (65 bytes, 0x04 first) and a 16-byte secret.
  p256dh: z.string().trim().transform((s) => s.replace(/=+$/, '')).pipe(z.string().regex(/^B[\w-]{86}$/, 'Not a P-256 public key.')),
  auth: z.string().trim().transform((s) => s.replace(/=+$/, '')).pipe(z.string().regex(/^[\w-]{22}$/, 'Not a 16-byte secret.')),
});

export const pushUnsubscribeSchema = z.object({
  endpoint: z.string().trim().max(1000),
});

// Calendar --------------------------------------------------------------------------------------

export const hexColorSchema = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Use a 6-digit hex color like #4f46e5.').transform((v) => v.toLowerCase());

export const calendarCreateSchema = z.object({
  name: z.string().trim().min(1, 'Enter a calendar name.').max(80),
  description: z.string().trim().max(500).default(''),
  color: hexColorSchema.default('#4f46e5'),
  isDefault: z.boolean().default(false),
});

export const calendarPatchSchema = z.object({
  name: z.string().trim().min(1, 'Enter a calendar name.').max(80).optional(),
  description: z.string().trim().max(500).optional(),
  color: hexColorSchema.optional(),
  isDefault: z.boolean().optional(),
  isVisible: z.boolean().optional(),
});

export const calendarEventCreateSchema = z
  .object({
    calendarId: id,
    title: z.string().trim().min(1, 'Enter an event title.').max(200),
    description: z.string().max(10_000).default(''),
    location: z.string().trim().max(300).default(''),
    startAt: z.number().int(),
    endAt: z.number().int(),
    allDay: z.boolean().default(false),
    timezone: z.string().trim().min(1).max(100).default('UTC'),
    rrule: z.string().trim().max(500).nullable().default(null),
  })
  .refine((e) => e.endAt >= e.startAt, { message: 'End time must be on or after the start time.', path: ['endAt'] });

export const calendarEventPatchSchema = z
  .object({
    calendarId: id.optional(),
    title: z.string().trim().min(1, 'Enter an event title.').max(200).optional(),
    description: z.string().max(10_000).optional(),
    location: z.string().trim().max(300).optional(),
    startAt: z.number().int().optional(),
    endAt: z.number().int().optional(),
    allDay: z.boolean().optional(),
    timezone: z.string().trim().min(1).max(100).optional(),
    rrule: z.string().trim().max(500).nullable().optional(),
    scope: z.enum(['single', 'all']).default('all'),
    instanceStartAt: z.number().int().optional(),
  })
  .refine((e) => (e.startAt !== undefined && e.endAt !== undefined ? e.endAt >= e.startAt : true), {
    message: 'End time must be on or after the start time.',
    path: ['endAt'],
  });

export const calendarShareCreateSchema = z.object({
  email: z.string().trim().email('Enter a valid email address.').max(254),
  permission: z.enum(['read', 'write']).default('read'),
});

export const calendarSharePatchSchema = z.object({
  shareId: id.optional(),
  permission: z.enum(['read', 'write']).optional(),
  isVisible: z.boolean().optional(),
  colorOverride: hexColorSchema.nullable().optional(),
});

export const calendarIcsTokenSchema = z.object({
  enabled: z.boolean(),
  regenerate: z.boolean().default(false),
});

export const calendarSubscriptionCreateSchema = z.object({
  name: z.string().trim().min(1, 'Enter a subscription name.').max(80),
  url: z.string().trim().url('Enter a valid .ics URL.').max(2000),
  color: hexColorSchema.default('#0d9488'),
});

export const calendarSubscriptionPatchSchema = z.object({
  name: z.string().trim().min(1, 'Enter a subscription name.').max(80).optional(),
  color: hexColorSchema.optional(),
  isVisible: z.boolean().optional(),
});

export const calendarPreferencesSchema = z.object({
  weekStart: z.enum(['monday', 'sunday']).optional(),
  timeFormat: z.enum(['24h', '12h']).optional(),
});

export const calendarImportIcsSchema = z.object({
  ics: z.string().min(15, 'File is too short to be a valid .ics calendar.').max(2_100_000, '.ics file exceeds the 2 MB limit.'),
});

export const caldavToggleSchema = z.object({
  enabled: z.boolean(),
});

export const caldavPasswordCreateSchema = z.object({
  name: z.string().trim().min(1, 'Name this app password, e.g. iPhone Calendar.').max(60),
  password: z.string().min(1, 'Enter your account password.').max(256),
});


