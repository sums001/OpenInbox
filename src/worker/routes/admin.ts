// Admin API: dashboard data, users, mailboxes, domains, providers, Cloudflare token, storage,
// settings, logs and maintenance. Mounted twice (app.ts): at /api/admin behind requireAdmin for the
// web app, and at /api/v1/admin behind requireKeyAdmin for a phone with admin access. Routes that
// set, replace or reveal the server's credentials are marked webOnly: the phone gets 403.
import { Hono, type Context } from 'hono';
import type { AppBindings } from '../types';
import { body, intParam } from '../lib/validate';
import {
  addDomainSchema,
  aliasSchema,
  appDomainSchema,
  logoUrlSchema,
  senderLogoSchema,
  createMailboxSchema,
  createUserSchema,
  destinationSchema,
  forwardRuleSchema,
  domainPatchSchema,
  membersSchema,
  providerPatchSchema,
  providerSchema,
  r2Schema,
  r2BucketSchema,
  settingsSchema,
  blockSchema,
  setupTokenSchema,
  updateMailboxSchema,
  updateUserSchema,
  notifyWebhookSchema,
  oauthOnlySchema,
  oauthProviderSchema,
  type NotifyWebhookInput,
} from '../../shared/schemas';
import { all, first, run } from '../db/db';
import { loadSettings, rawSetting, saveSettings, setRawSetting, type AppSettings } from '../db/settings';
import { clientIp, currentUser } from '../auth/middleware';
import { assertWebApp, webOnly } from '../auth/api-key';
import { badRequest, conflict, errorMessage, forbidden, HttpError, notFound } from '../lib/errors';
import { decrypt, encrypt, encryptJson } from '../lib/crypto';
import { newId } from '../lib/ids';
import { parseJson } from '../lib/json';
import { PROVIDER_INFO } from '../../shared/constants';
import { audit } from '../services/audit';
import { overview } from '../services/overview';
import { cloudflareUsage, growthEstimate, storageSummary } from '../services/usage';
import { checkForUpdate } from '../services/updates';
import { createUser, deleteUser, getUser, listUsers, resetUserPassword, resetUserTotp, updateUser } from '../services/users';
import {
  addAlias,
  createMailbox,
  deleteMailbox,
  getMailbox,
  listMailboxesAdmin,
  mailboxSettings,
  removeAlias,
  setMembers,
  updateMailbox,
} from '../services/mailboxes';
import {
  attachAppDomain,
  checkDomainHealth,
  createDomain,
  deleteDomain,
  domainStatePayload,
  getDomain,
  inspectZone,
  requireCf,
  requireWorker,
  resetDomainSteps,
  runDomainStep,
  type StepId,
} from '../services/domains';
import {
  checkSendingDomain,
  connectProvider,
  deleteProvider,
  listProviders,
  registerWebhook,
  setupSendingDomain,
  testProvider,
  updateProvider,
  upgradeWebhooks,
} from '../services/providers';
import { listSuppressions, removeSuppression } from '../services/webhooks';
import { retryMessage } from '../services/send';
import { enforceDmarc, fetchLogo, getSenderLogo, removeSenderLogo, setSenderLogo } from '../services/bimi';
import { noteRecentSenders } from '../services/sender-logos';
import { avatarFor, HOOK_COLUMNS, imageHash, recordResult, rowToHook, sendHook, type HookRow } from '../services/notify-webhooks';
import {
  assertAdminCanEnforceOAuthOnly,
  createOAuthInvite,
  createOAuthProvider,
  deleteOAuthProvider,
  hasEnabledOAuthProviders,
  listAdminOAuthProviders,
  oauthCallbackUrl,
  updateOAuthProvider,
} from '../services/oauth';
import { deleteBlobs } from '../services/threads';
import { forwardDestinations, forwardRules, moveForwardRule, setForwardRuleEnabled } from '../services/forwarding';
import { Cloudflare, cfFromEnv, cfToken, DEFAULT_CF_API } from '../cloudflare/client';
import { updateRelays } from '../services/relay';
import { addNewZones, rememberRemoved, skippedZones, tokenAccounts } from '../services/auto-domains';
import { checkPermissions, listZones, verifyToken, zoneAccess } from '../cloudflare/token';
import { createDestination, deleteDestination, disableRule, listDestinations, listRules } from '../cloudflare/email-routing';
import { R2S3Store, r2KeysFromToken, type R2Config } from '../storage/r2';
import { detectWorker } from '../cloudflare/workers';

export const admin = new Hono<AppBindings>();

const settingsOf = (c: { env: AppBindings['Bindings'] }) => loadSettings(c.env.DB);

// Dashboard ----------------------------------------------------------------------------------------

admin.get('/overview', async (c) => {
  const settings = await settingsOf(c);
  const [data, storage, update] = await Promise.all([overview(c.env, settings), storageSummary(c.env, settings), checkForUpdate(c.env)]);
  const daysUntilFull = await growthEstimate(c.env.DB, storage.d1Bytes);
  return c.json({ ...data, storage: { ...storage, daysUntilFull }, update });
});

admin.get('/usage', async (c) => {
  const settings = await settingsOf(c);
  return c.json(await cloudflareUsage(c.env, settings, c.req.query('fresh') === '1'));
});

admin.get('/updates', async (c) => c.json(await checkForUpdate(c.env, c.req.query('fresh') === '1')));

// Users --------------------------------------------------------------------------------------------

admin.get('/users', async (c) => c.json(await listUsers(c.env.DB)));

admin.post('/users', async (c) => {
  const input = await body(c, createUserSchema);
  const settings = await settingsOf(c);
  if (input.authMode === 'oauth_invite' || settings.oauthOnly === 'on') assertWebApp(c);
  return c.json(await createUser(c.env, currentUser(c), input, clientIp(c), settings));
});

admin.post('/users/:id/oauth-invite', webOnly, async (c) => {
  const actor = currentUser(c);
  if (!(await hasEnabledOAuthProviders(c.env.DB))) {
    throw badRequest('Enable at least one OAuth provider before creating an OAuth invite link.', 'no_oauth_providers');
  }
  const target = await getUser(c.env.DB, intParam(c, 'id'));
  if (target.status !== 'active') throw badRequest('Enable this user account before creating an invite link.');
  if (target.role === 'owner' && actor.id !== target.id) throw forbidden('Only the owner can change the owner account.');
  const { token, expiresAt } = await createOAuthInvite(c.env.DB, target.id, actor.id);
  await audit(c.env.DB, { userId: actor.id, action: 'user.oauth_invite_created', target: target.email, ip: clientIp(c) });
  return c.json({ email: target.email, name: target.name, inviteToken: token, inviteExpiresAt: expiresAt });
});

admin.patch('/users/:id', async (c) => {
  await updateUser(c.env, currentUser(c), intParam(c, 'id'), await body(c, updateUserSchema), clientIp(c));
  return c.json({ ok: true });
});

admin.post('/users/:id/reset-password', async (c) => {
  return c.json({ password: await resetUserPassword(c.env, currentUser(c), intParam(c, 'id'), clientIp(c)) });
});

admin.post('/users/:id/reset-2fa', async (c) => {
  await resetUserTotp(c.env, currentUser(c), intParam(c, 'id'), clientIp(c));
  return c.json({ ok: true });
});

admin.delete('/users/:id', async (c) => {
  const reassign = c.req.query('reassignTo') ? Number(c.req.query('reassignTo')) : null;
  await deleteUser(c.env, currentUser(c), intParam(c, 'id'), reassign, clientIp(c));
  return c.json({ ok: true });
});

// Mailboxes ----------------------------------------------------------------------------------------

admin.get('/mailboxes', async (c) => c.json(await listMailboxesAdmin(c.env.DB)));

admin.post('/mailboxes', async (c) => {
  const input = await body(c, createMailboxSchema);
  const id = await createMailbox(c.env.DB, input);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'mailbox.created', target: String(id), details: { localPart: input.localPart }, ip: clientIp(c) });
  return c.json({ id });
});

admin.get('/mailboxes/:id', async (c) => {
  const m = await getMailbox(c.env.DB, intParam(c, 'id'));
  return c.json({ id: m.id, address: m.address, displayName: m.display_name, kind: m.kind, ...mailboxSettings(m) });
});

admin.patch('/mailboxes/:id', async (c) => {
  const id = intParam(c, 'id');
  await updateMailbox(c.env.DB, id, await body(c, updateMailboxSchema));
  return c.json({ ok: true });
});

admin.delete('/mailboxes/:id', async (c) => {
  const id = intParam(c, 'id');
  const m = await getMailbox(c.env.DB, id);
  if (c.req.query('confirm') !== m.address) throw badRequest(`Type the address (${m.address}) to confirm deleting the mailbox and all its mail.`);
  const raws = await deleteMailbox(c.env.DB, id);
  await deleteBlobs(c.env, await settingsOf(c), [...raws.d1.map((k) => ({ raw_key: k, raw_store: 'd1' as const })), ...raws.r2.map((k) => ({ raw_key: k, raw_store: 'r2' as const }))]);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'mailbox.deleted', target: m.address, ip: clientIp(c) });
  return c.json({ ok: true });
});

admin.post('/mailboxes/:id/aliases', async (c) => {
  const { localPart, domainId } = await body(c, aliasSchema);
  const address = await addAlias(c.env.DB, intParam(c, 'id'), localPart, domainId);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'alias.created', target: address, ip: clientIp(c) });
  return c.json({ address });
});

admin.delete('/mailboxes/:id/aliases/:aliasId', async (c) => {
  await removeAlias(c.env.DB, intParam(c, 'id'), intParam(c, 'aliasId'));
  return c.json({ ok: true });
});

admin.put('/mailboxes/:id/members', async (c) => {
  const id = intParam(c, 'id');
  const { members } = await body(c, membersSchema);
  await setMembers(c.env.DB, id, members);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'mailbox.members_changed', target: String(id), details: { members: members.map((m) => m.userId) }, ip: clientIp(c) });
  return c.json({ ok: true });
});

// Domains ------------------------------------------------------------------------------------------

admin.get('/domains', async (c) => {
  const rows = await all<{ id: number; name: string; zone_id: string; status: string; catch_all_mailbox_id: number | null; provider_id: number | null; setup_state: string; health: string; health_checked_at: number | null; app_hostname: string | null; account_id: string | null; created_at: number }>(
    c.env.DB,
    'SELECT * FROM domains ORDER BY name',
  );
  const counts = await all<{ domain_id: number; n: number }>(c.env.DB, 'SELECT domain_id, COUNT(*) AS n FROM addresses GROUP BY domain_id');
  const logos = new Map((await all<{ domain_id: number; updated_at: number }>(c.env.DB, 'SELECT domain_id, updated_at FROM sender_logos')).map((l) => [l.domain_id, l.updated_at]));
  return c.json(
    rows.map((d) => ({
      id: d.id,
      name: d.name,
      zoneId: d.zone_id,
      status: d.status,
      catchAllMailboxId: d.catch_all_mailbox_id,
      providerId: d.provider_id,
      appHostname: d.app_hostname,
      relayed: !!d.account_id,
      logoUpdatedAt: logos.get(d.id) ?? null,
      addresses: counts.find((x) => x.domain_id === d.id)?.n ?? 0,
      health: d.health_checked_at ? parseJson(d.health, null) : null,
      healthCheckedAt: d.health_checked_at,
      setup: domainStatePayload(d as never),
      createdAt: d.created_at,
    })),
  );
});

// Every zone the token can see, in any account: one in another account than the Worker's gets its
// mail through a relay Worker there (services/relay.ts).
admin.get('/zones', async (c) => {
  const settings = await settingsOf(c);
  const cf = await requireCf(c.env, settings);
  const zones = await listZones(cf);
  const taken = new Set((await all<{ name: string }>(c.env.DB, 'SELECT name FROM domains')).map((d) => d.name));
  const access = await zoneAccess(cf, zones.filter((z) => !taken.has(z.name)).map((z) => z.id));
  const relayed = (z: (typeof zones)[number]) => !!(settings.cfAccountId && z.account?.id && z.account.id !== settings.cfAccountId);
  return c.json(
    zones.map((z) => ({
      id: z.id,
      name: z.name,
      status: z.status,
      connected: taken.has(z.name),
      usable: access.get(z.id) ?? null,
      account: relayed(z) ? z.account.name : null,
    })),
  );
});

admin.get('/zones/:zoneId', async (c) => {
  const settings = await settingsOf(c);
  return c.json(await inspectZone(await requireCf(c.env, settings), c.req.param('zoneId'), settings));
});

admin.post('/domains', async (c) => {
  const settings = await settingsOf(c);
  const cf = await requireCf(c.env, settings);
  requireWorker(settings);
  const input = await body(c, addDomainSchema);
  const zone = await cf.get<{ id: string; name: string }>(`/zones/${input.zoneId}`);
  const inspection = await inspectZone(cf, input.zoneId, settings);
  if (inspection.mxState === 'other' && !input.replaceMx) {
    throw new HttpError(409, 'mx_conflict', `${zone.name} already receives mail elsewhere. Confirm that OpenInbox should take over its mail.`, { mx: inspection.mx });
  }
  const d = await createDomain(c.env.DB, zone, input.replaceMx, inspection.relayed ? inspection.account!.id : null);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'domain.added', target: zone.name, ip: clientIp(c) });
  return c.json({ id: d.id });
});

// Adds the zones the token can reach that are not here yet, a few per call (see auto-domains.ts).
admin.post('/domains/auto', async (c) => {
  const settings = await settingsOf(c);
  requireWorker(settings);
  return c.json(await addNewZones(c.env, settings));
});

admin.get('/domains/auto', async (c) => {
  const taken = new Set((await all<{ name: string }>(c.env.DB, 'SELECT name FROM domains')).map((d) => d.name.toLowerCase()));
  return c.json({ skipped: (await skippedZones(c.env.DB)).filter((s) => !taken.has(s.name.toLowerCase())) });
});

admin.post('/domains/:id/setup', async (c) => {
  const settings = await settingsOf(c);
  const step = (c.req.query('step') as StepId | undefined) || undefined;
  if (c.req.query('reset') === '1') await resetDomainSteps(c.env.DB, intParam(c, 'id'), c.req.query('replaceMx') === '1' ? true : undefined);
  const r = await runDomainStep(c.env, settings, intParam(c, 'id'), step, { appBase: appBase(c, settings) });
  return c.json({ status: r.domain.status, steps: r.steps, done: r.done });
});

admin.post('/domains/:id/check', async (c) => {
  return c.json(await checkDomainHealth(c.env, await settingsOf(c), intParam(c, 'id')));
});

// Repair: runs every setup step again and re-syncs sending DNS records.
admin.post('/domains/:id/repair', async (c) => {
  const settings = await settingsOf(c);
  const id = intParam(c, 'id');
  await resetDomainSteps(c.env.DB, id);
  const opts = { appBase: appBase(c, settings) };
  let r = await runDomainStep(c.env, settings, id, undefined, opts);
  for (let i = 0; i < 5 && !r.done && !r.steps.some((s) => s.status === 'error'); i++) r = await runDomainStep(c.env, settings, id, undefined, opts);
  const providers = await all<{ provider_id: number }>(c.env.DB, 'SELECT provider_id FROM provider_domains WHERE domain_id = ?', id);
  for (const p of providers) await setupSendingDomain(c.env, settings, p.provider_id, id).catch(() => undefined);
  const health = await checkDomainHealth(c.env, settings, id).catch(() => null);
  return c.json({ steps: r.steps, done: r.done, health });
});

admin.patch('/domains/:id', async (c) => {
  const id = intParam(c, 'id');
  const d = await getDomain(c.env.DB, id);
  const input = await body(c, domainPatchSchema);
  if (input.catchAllMailboxId) {
    const m = await getMailbox(c.env.DB, input.catchAllMailboxId);
    if (m.domain_id !== id) {
      // A catch-all can deliver to a mailbox on another domain; that's allowed.
    }
  }
  await run(
    c.env.DB,
    'UPDATE domains SET catch_all_mailbox_id = ?, provider_id = ?, status = COALESCE(?, status) WHERE id = ?',
    input.catchAllMailboxId === undefined ? d.catch_all_mailbox_id : input.catchAllMailboxId,
    input.providerId === undefined ? d.provider_id : input.providerId,
    input.status ?? null,
    id,
  );
  return c.json({ ok: true });
});

admin.post('/domains/:id/app-domain', async (c) => {
  const { subdomain } = await body(c, appDomainSchema);
  const hostname = await attachAppDomain(c.env, await settingsOf(c), intParam(c, 'id'), subdomain);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'domain.app_domain', target: hostname, ip: clientIp(c) });
  return c.json({ hostname, url: `https://${hostname}` });
});

// Sender logo (BIMI). Its public address is the app's address, as set in Admin settings.
const appBase = (c: { req: { url: string } }, settings: AppSettings) => settings.appUrl ?? new URL(c.req.url).origin;

admin.get('/domains/:id/logo', async (c) => {
  const settings = await settingsOf(c);
  return c.json(await getSenderLogo(c.env, settings, appBase(c, settings), intParam(c, 'id')));
});

admin.put('/domains/:id/logo', async (c) => {
  const settings = await settingsOf(c);
  const r = await setSenderLogo(c.env, settings, appBase(c, settings), intParam(c, 'id'), await body(c, senderLogoSchema));
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'domain.logo_set', target: r.record.name, ip: clientIp(c) });
  return c.json(r);
});

admin.post('/domains/:id/logo/fetch', async (c) => {
  await getDomain(c.env.DB, intParam(c, 'id'));
  const { url } = await body(c, logoUrlSchema);
  return c.json({ svg: await fetchLogo(url) });
});

admin.post('/domains/:id/dmarc/enforce', async (c) => {
  const d = await getDomain(c.env.DB, intParam(c, 'id'));
  const dmarc = await enforceDmarc(c.env, await settingsOf(c), d.id);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'domain.dmarc_enforced', target: d.name, details: { record: dmarc.record }, ip: clientIp(c) });
  return c.json(dmarc);
});

admin.delete('/domains/:id/logo', async (c) => {
  const d = await getDomain(c.env.DB, intParam(c, 'id'));
  await removeSenderLogo(c.env, await settingsOf(c), d.id);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'domain.logo_removed', target: d.name, ip: clientIp(c) });
  return c.json({ ok: true });
});

admin.post('/domains/:id/disable-rule', async (c) => {
  const settings = await settingsOf(c);
  const cf = await requireCf(c.env, settings);
  const d = await getDomain(c.env.DB, intParam(c, 'id'));
  const { address } = (await c.req.json()) as { address?: string };
  const rule = (await listRules(cf, d.zone_id)).find((r) => r.matchers.some((m) => m.type === 'literal' && m.value === address));
  if (!rule) throw notFound('Rule not found.');
  await disableRule(cf, d.zone_id, rule);
  return c.json({ ok: true });
});

admin.delete('/domains/:id', async (c) => {
  const d = await getDomain(c.env.DB, intParam(c, 'id'));
  await deleteDomain(c.env, await settingsOf(c), d.id);
  await rememberRemoved(c.env.DB, { zoneId: d.zone_id, name: d.name });
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'domain.removed', target: d.name, ip: clientIp(c) });
  return c.json({ ok: true });
});

// Sending providers --------------------------------------------------------------------------------

admin.get('/providers', async (c) => c.json(await listProviders(c.env)));

admin.post('/providers', async (c) => {
  const settings = await settingsOf(c);
  const input = await body(c, providerSchema);
  // Cloudflare sends with the Worker's own binding: no key to hand over.
  if (input.type !== 'cloudflare') assertWebApp(c);
  const r = await connectProvider(c.env, settings, input);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'provider.connected', target: input.type, ip: clientIp(c) });
  // Set up sending for every domain right away; failures show per domain and can be retried.
  // Providers with no domain API (Cloudflare, SMTP) onboard domains elsewhere, so there is nothing
  // to register here.
  const domains = PROVIDER_INFO[input.type].hasDomainApi ? await all<{ id: number }>(c.env.DB, "SELECT id FROM domains WHERE status != 'disabled'") : [];
  const results = [];
  for (const d of domains) {
    try {
      results.push({ domainId: d.id, ...(await setupSendingDomain(c.env, settings, r.id, d.id)) });
    } catch (e) {
      results.push({ domainId: d.id, status: 'failed', error: errorMessage(e) });
    }
  }
  return c.json({ id: r.id, note: r.note, domains: results });
});

admin.patch('/providers/:id', async (c) => {
  const input = await body(c, providerPatchSchema);
  // Its name, limits and order may change anywhere; its keys only on the web.
  if (input.config && Object.keys(input.config).length) assertWebApp(c);
  const id = intParam(c, 'id');
  await updateProvider(c.env, id, input);
  // The webhook's events follow the switch: registered again now, or by the cron if this fails.
  if (input.sentByOthers !== undefined) await upgradeWebhooks(c.env, await settingsOf(c), id).catch(() => undefined);
  return c.json({ ok: true });
});

admin.post('/providers/:id/test', async (c) => c.json(await testProvider(c.env, intParam(c, 'id'))));

// Replaces the webhook's signing secret.
admin.post('/providers/:id/webhook', webOnly, async (c) => {
  const ok = await registerWebhook(c.env, await settingsOf(c), intParam(c, 'id'));
  return c.json({ ok });
});

admin.post('/providers/:id/webhook-secret', webOnly, async (c) => {
  const { secret } = (await c.req.json()) as { secret?: string };
  if (!secret || secret.length < 10) throw badRequest('Paste the signing secret from the provider dashboard.');
  await run(c.env.DB, "UPDATE providers SET webhook_secret = ?, webhook_id = COALESCE(webhook_id, 'manual') WHERE id = ?", await encrypt(c.env, secret.trim()), intParam(c, 'id'));
  return c.json({ ok: true });
});

admin.delete('/providers/:id', async (c) => {
  await deleteProvider(c.env, intParam(c, 'id'));
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'provider.removed', target: c.req.param('id'), ip: clientIp(c) });
  return c.json({ ok: true });
});

admin.post('/providers/:id/domains/:domainId', async (c) => {
  return c.json(await setupSendingDomain(c.env, await settingsOf(c), intParam(c, 'id'), intParam(c, 'domainId')));
});

admin.post('/providers/:id/domains/:domainId/check', async (c) => {
  return c.json(await checkSendingDomain(c.env, intParam(c, 'id'), intParam(c, 'domainId')));
});

// Cloudflare token ---------------------------------------------------------------------------------

admin.get('/cloudflare', async (c) => {
  const settings = await settingsOf(c);
  const cf = await cfFromEnv(c.env, settings).catch(() => null);
  if (!cf) return c.json({ connected: false, source: null, permissions: [] });
  const token = await verifyToken(cf);
  const zone = await first<{ zone_id: string }>(c.env.DB, 'SELECT zone_id FROM domains LIMIT 1');
  const permissions = token.valid && settings.cfAccountId ? await checkPermissions(cf, settings.cfAccountId, zone?.zone_id ?? null) : [];
  const accounts = token.valid ? await tokenAccounts(cf, settings, c.env.DB).catch(() => []) : [];
  return c.json({
    connected: token.valid,
    message: token.message,
    source: c.env.CF_API_TOKEN ? 'secret' : 'stored',
    account: { id: settings.cfAccountId, name: settings.cfAccountName },
    worker: { name: settings.cfWorkerName, subdomain: settings.cfWorkersSubdomain, d1Id: settings.cfD1Id },
    permissions,
    accounts,
  });
});

admin.post('/cloudflare/token', webOnly, async (c) => {
  const { token } = await body(c, setupTokenSchema);
  if (c.env.CF_API_TOKEN) throw conflict('The token is set as the CF_API_TOKEN secret. Change it in the Worker settings instead.');
  const cf = new Cloudflare(token, c.env.CF_API_BASE || DEFAULT_CF_API);
  const check = await verifyToken(cf);
  if (!check.valid) throw new HttpError(400, 'invalid_token', check.message ?? 'Cloudflare rejected this token.');
  await saveSettings(c.env.DB, { cfTokenEnc: await encrypt(c.env, token) });
  // Attachment keys derived from the old token follow the new one.
  const settings = await settingsOf(c);
  if (settings.r2Enc && settings.cfAccountId) {
    const r2 = await decryptJsonSafe(c.env, settings.r2Enc).catch(() => null);
    if (r2?.fromToken) {
      const keys = await r2KeysFromToken(cf, token, settings.cfAccountId).catch(() => null);
      if (keys) await saveSettings(c.env.DB, { r2Enc: await encryptJson(c.env, { ...r2, ...keys }) });
    }
  }
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'cloudflare.token_replaced', ip: clientIp(c) });
  return c.json({ ok: true });
});

admin.post('/cloudflare/detect', async (c) => {
  const settings = await loadSettings(c.env.DB, true);
  const cf = await requireCf(c.env, settings);
  const id = await detectWorker(cf, new URL(c.req.url).host, c.env.WORKER_NAME);
  await saveSettings(c.env.DB, { cfAccountId: id.accountId, cfAccountName: id.accountName, cfWorkerName: id.workerName, cfWorkersSubdomain: id.workersSubdomain, cfD1Id: id.d1Id });
  return c.json(id);
});

// Attachments (R2 through the S3 API) -----------------------------------------------------------

async function r2Info(c: { env: AppBindings['Bindings'] }, settings: AppSettings) {
  let config: Omit<R2Config, 'secretAccessKey'> | null = null;
  if (settings.r2Enc) {
    try {
      const { secretAccessKey: _secret, ...rest } = await decryptJsonSafe(c.env, settings.r2Enc);
      config = rest;
    } catch {
      config = null;
    }
  }
  return {
    mode: settings.storageMode,
    configured: !!config,
    bucket: config?.bucket ?? null,
    accessKeyId: config?.accessKeyId ? `${config.accessKeyId.slice(0, 6)}…` : null,
    fromToken: !!config?.fromToken,
  };
}

async function decryptJsonSafe(env: AppBindings['Bindings'], value: string): Promise<R2Config> {
  return JSON.parse(await decrypt(env, value)) as R2Config;
}

admin.get('/storage', async (c) => {
  const settings = await settingsOf(c);
  const summary = await storageSummary(c.env, settings);
  let r2Enabled: boolean | null = null;
  let bucketPermission = false;
  // The account's buckets, so the bucket step shows done once it exists (before its keys are in).
  let buckets: string[] = [];
  const cf = await cfFromEnv(c.env, settings).catch(() => null);
  if (cf && settings.cfAccountId) {
    try {
      const list = await cf.get<{ buckets?: { name: string }[] }>(`/accounts/${settings.cfAccountId}/r2/buckets`);
      buckets = (list?.buckets ?? []).map((b) => b.name);
      r2Enabled = true;
      bucketPermission = true;
    } catch (e) {
      r2Enabled = /10042|enable R2/i.test(errorMessage(e)) ? false : null;
    }
  }
  return c.json({ ...(await r2Info(c, settings)), summary, r2Enabled, bucketPermission, buckets, accountId: settings.cfAccountId });
});

async function ensureBucket(cf: Cloudflare, accountId: string, name: string): Promise<void> {
  try {
    await cf.request('POST', `/accounts/${accountId}/r2/buckets`, { name });
  } catch (e) {
    if (!/already exists|10004/i.test(errorMessage(e))) throw new HttpError(400, 'bucket_failed', errorMessage(e));
  }
}

admin.post('/storage/bucket', async (c) => {
  const settings = await settingsOf(c);
  const cf = await requireCf(c.env, settings);
  const { bucket } = (await c.req.json()) as { bucket?: string };
  const name = (bucket || 'openinbox-mail').toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)) throw badRequest('Bucket names use 3-63 lowercase letters, digits and dashes.');
  await ensureBucket(cf, settings.cfAccountId!, name);
  return c.json({ bucket: name });
});

// Turns attachments on with S3 keys derived from OpenInbox's own Cloudflare token, creating the
// bucket if needed: no keys to create or paste.
admin.post('/storage/r2/token', webOnly, async (c) => {
  const settings = await settingsOf(c);
  if (!settings.cfAccountId) throw conflict('OpenInbox does not know your Cloudflare account yet.');
  const cf = await requireCf(c.env, settings);
  const token = (await cfToken(c.env, settings))!;
  const { bucket } = await body(c, r2BucketSchema);
  await ensureBucket(cf, settings.cfAccountId, bucket);
  const config: R2Config = { accountId: settings.cfAccountId, bucket, ...(await r2KeysFromToken(cf, token, settings.cfAccountId)), fromToken: true };
  try {
    await new R2S3Store(config).selfTest();
  } catch (e) {
    throw new HttpError(400, 'r2_test_failed', `R2 test failed: ${errorMessage(e)}. The Cloudflare token needs Workers R2 Storage: Edit.`);
  }
  await saveSettings(c.env.DB, { r2Enc: await encryptJson(c.env, config), storageMode: 'r2' });
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'storage.r2_enabled', target: bucket, details: { keys: 'cloudflare token' }, ip: clientIp(c) });
  return c.json({ ok: true });
});

admin.post('/storage/r2', webOnly, async (c) => {
  const settings = await settingsOf(c);
  if (!settings.cfAccountId) throw conflict('OpenInbox does not know your Cloudflare account yet.');
  const input = await body(c, r2Schema);
  const config: R2Config = { accountId: settings.cfAccountId, bucket: input.bucket, accessKeyId: input.accessKeyId, secretAccessKey: input.secretAccessKey };
  try {
    await new R2S3Store(config).selfTest();
  } catch (e) {
    throw new HttpError(400, 'r2_test_failed', `R2 test failed: ${errorMessage(e)}`);
  }
  await saveSettings(c.env.DB, { r2Enc: await encryptJson(c.env, config), storageMode: 'r2' });
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'storage.r2_enabled', target: input.bucket, ip: clientIp(c) });
  return c.json({ ok: true });
});

admin.post('/storage/test', async (c) => {
  const settings = await settingsOf(c);
  if (!settings.r2Enc) throw conflict('R2 is not configured.');
  try {
    await new R2S3Store(await decryptJsonSafe(c.env, settings.r2Enc)).selfTest();
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ ok: false, message: errorMessage(e) });
  }
});

admin.post('/storage/mode', async (c) => {
  const { mode } = (await c.req.json()) as { mode?: string };
  if (mode !== 'text' && mode !== 'r2') throw badRequest('Unknown mode.');
  const settings = await settingsOf(c);
  if (mode === 'r2' && !settings.r2Enc) throw conflict('Connect R2 first.');
  await saveSettings(c.env.DB, { storageMode: mode });
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'storage.mode', target: mode, ip: clientIp(c) });
  return c.json({ ok: true });
});

// Settings -----------------------------------------------------------------------------------------

admin.get('/settings', async (c) => {
  const s = await settingsOf(c);
  return c.json({
    instanceName: s.instanceName,
    logoUrl: s.logoUrl,
    faviconUrl: s.faviconUrl,
    maxInboundMb: s.maxInboundMb,
    trashRetentionDays: s.trashRetentionDays,
    spamRetentionDays: s.spamRetentionDays,
    spamPolicy: s.spamPolicy,
    remoteImages: s.remoteImages,
    senderLogos: s.senderLogos,
    tracking: s.tracking,
    autoDomains: s.autoDomains,
    appUrl: s.appUrl,
    version: __APP_VERSION__,
    keyRotation: !!c.env.ENCRYPTION_KEY_PREVIOUS,
  });
});

admin.patch('/settings', async (c) => {
  const input = await body(c, settingsSchema);
  const before = await settingsOf(c);
  // Only the fields sent: saving appUrl as undefined would delete it.
  const appUrl = input.appUrl?.replace(/\/$/, '');
  await saveSettings(c.env.DB, { ...input, ...(appUrl !== undefined ? { appUrl } : {}) });
  if (input.senderLogos === 'on' && before.senderLogos !== 'on') await noteRecentSenders(c.env.DB);
  // Relays in other Cloudflare accounts pass mail to the app's address.
  if (appUrl && appUrl !== before.appUrl) await updateRelays(c.env, { ...before, appUrl }, appUrl);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'settings.updated', details: input, ip: clientIp(c) });
  return c.json({ ok: true });
});

// Re-encrypts every stored secret with the current ENCRYPTION_KEY (key rotation step 2 of 3).
admin.post('/reencrypt', webOnly, async (c) => {
  const db = c.env.DB;
  const env = c.env;
  let count = 0;
  const providers = await all<{ id: number; config: string; webhook_secret: string | null }>(db, 'SELECT id, config, webhook_secret FROM providers');
  for (const p of providers) {
    await run(db, 'UPDATE providers SET config = ?, webhook_secret = ? WHERE id = ?', await encrypt(env, await decrypt(env, p.config)), p.webhook_secret ? await encrypt(env, await decrypt(env, p.webhook_secret)) : null, p.id);
    count++;
  }
  const oauthProviders = await all<{ id: number; client_secret: string }>(db, 'SELECT id, client_secret FROM oauth_providers');
  for (const p of oauthProviders) {
    await run(db, 'UPDATE oauth_providers SET client_secret = ? WHERE id = ?', await encrypt(env, await decrypt(env, p.client_secret)), p.id);
    count++;
  }
  const users = await all<{ id: number; totp_secret: string }>(db, 'SELECT id, totp_secret FROM users WHERE totp_secret IS NOT NULL');
  for (const u of users) {
    await run(db, 'UPDATE users SET totp_secret = ? WHERE id = ?', await encrypt(env, await decrypt(env, u.totp_secret)), u.id);
    count++;
  }
  // The Web Push key: losing it would silently stop notifications on every subscribed device.
  const vapid = await rawSetting(db, 'vapid.private_key');
  if (vapid) {
    await setRawSetting(db, 'vapid.private_key', await encrypt(env, await decrypt(env, vapid)));
    count++;
  }
  const s = await loadSettings(db, true);
  await saveSettings(db, {
    cfTokenEnc: s.cfTokenEnc ? await encrypt(env, await decrypt(env, s.cfTokenEnc)) : null,
    r2Enc: s.r2Enc ? await encrypt(env, await decrypt(env, s.r2Enc)) : null,
    keyCheck: await encrypt(env, 'openinbox'),
  });
  await audit(db, { userId: currentUser(c).id, action: 'crypto.reencrypted', details: { count }, ip: clientIp(c) });
  return c.json({ ok: true, count });
});

// Logs ---------------------------------------------------------------------------------------------

admin.get('/audit', async (c) => {
  const before = Number(c.req.query('before') ?? Number.MAX_SAFE_INTEGER);
  const rows = await all<{ id: number; action: string; target: string | null; details: string | null; ip: string | null; created_at: number; name: string | null; email: string | null }>(
    c.env.DB,
    'SELECT a.id, a.action, a.target, a.details, a.ip, a.created_at, u.name, u.email FROM audit_log a LEFT JOIN users u ON u.id = a.user_id WHERE a.created_at < ? ORDER BY a.created_at DESC LIMIT 100',
    before,
  );
  return c.json(rows.map((r) => ({ id: r.id, action: r.action, target: r.target, details: parseJson(r.details, null), ip: r.ip, at: r.created_at, by: r.name ?? r.email })));
});

admin.get('/mailflow', async (c) => {
  const before = Number(c.req.query('before') ?? Number.MAX_SAFE_INTEGER);
  const status = c.req.query('status');
  const rows = await all<{ id: number; received_at: number; mail_from: string; rcpt_to: string; subject: string; size: number; status: string; reason: string | null; message_id: number | null }>(
    c.env.DB,
    `SELECT * FROM inbound_log WHERE received_at < ? ${status ? 'AND status = ?' : ''} ORDER BY received_at DESC LIMIT 100`,
    before,
    ...(status ? [status] : []),
  );
  return c.json(rows.map((r) => ({ id: r.id, at: r.received_at, from: r.mail_from, to: r.rcpt_to, subject: r.subject, size: r.size, status: r.status, reason: r.reason })));
});

// Cloudflare's own Email Routing log: includes mail rejected before it reached OpenInbox.
admin.get('/mailflow/cloudflare', async (c) => {
  const settings = await settingsOf(c);
  const cf = await requireCf(c.env, settings);
  const zones = await all<{ zone_id: string; name: string }>(c.env.DB, 'SELECT zone_id, name FROM domains');
  const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const out: { domain: string; datetime: string; from: string; to: string; subject: string; status: string; action: string; errorDetail: string | null; spf: string; dkim: string; dmarc: string }[] = [];
  for (const z of zones) {
    try {
      const r = await cf.graphql<{ viewer: { zones: { emailRoutingAdaptive: Omit<(typeof out)[number], 'domain'>[] }[] } }>(
        `query($zoneTag: string, $since: Time) { viewer { zones(filter: { zoneTag: $zoneTag }) {
          emailRoutingAdaptive(limit: 50, filter: { datetime_geq: $since }, orderBy: [datetime_DESC]) { datetime from to subject status action errorDetail spf dkim dmarc }
        } } }`,
        { zoneTag: z.zone_id, since },
      );
      for (const e of r.viewer.zones[0]?.emailRoutingAdaptive ?? []) out.push({ domain: z.name, ...e });
    } catch (e) {
      return c.json({ available: false, reason: /authoriz|permission/i.test(errorMessage(e)) ? 'The token needs Zone Analytics: Read.' : errorMessage(e), events: [] });
    }
  }
  out.sort((a, b) => b.datetime.localeCompare(a.datetime));
  return c.json({ available: true, events: out.slice(0, 100) });
});

admin.get('/failures', async (c) => {
  const rows = await all<{ id: number; thread_id: number; mailbox_id: number; direction: string; status: string; subject: string; from_addr: string; to_addrs: string; error: string | null; attempts: number; send_at: number | null; created_at: number; address: string }>(
    c.env.DB,
    `SELECT g.id, g.thread_id, g.mailbox_id, g.direction, g.status, g.subject, g.from_addr, g.to_addrs, g.error, g.attempts, g.send_at, g.created_at, m.address
       FROM messages g JOIN mailboxes m ON m.id = g.mailbox_id WHERE g.status IN ('failed', 'unparsed') ORDER BY g.created_at DESC LIMIT 200`,
  );
  return c.json(rows.map((r) => ({ id: r.id, threadId: r.thread_id, mailbox: r.address, kind: r.status, subject: r.subject, from: r.from_addr, to: parseJson(r.to_addrs, []), error: r.error, attempts: r.attempts, retryAt: r.send_at, at: r.created_at })));
});

admin.post('/failures/:id/retry', async (c) => c.json(await retryMessage(c.env, null, intParam(c, 'id'))));

// Notification webhooks (Mail flow → Webhooks) ----------------------------------------------------

const MAX_HOOKS = 50;

admin.get('/notify-webhooks', async (c) => {
  const settings = await settingsOf(c);
  const rows = await all<HookRow & { name: string; enabled: number; avatar_image: string | null; last_status: string | null; last_error: string | null; last_at: number | null }>(
    c.env.DB,
    `SELECT ${HOOK_COLUMNS}, name, enabled, avatar_image, last_status, last_error, last_at FROM notify_webhooks ORDER BY id`,
  );
  return c.json(
    rows.map((r) => {
      const { avatar, ...hook } = rowToHook(r, settings.appUrl);
      return { ...hook, name: r.name, enabled: !!r.enabled, avatarUrl: r.avatar_url, avatarImage: r.avatar_image, avatarResolved: avatar ?? null, lastStatus: r.last_status, lastError: r.last_error, lastAt: r.last_at };
    }),
  );
});

// Columns written from the form, in the order of the SQL below.
async function hookValues(c: Context<AppBindings>, h: NotifyWebhookInput) {
  const image = h.type === 'discord' ? h.avatarImage : null;
  return [
    h.name,
    h.type,
    h.url,
    JSON.stringify(h.addresses),
    JSON.stringify(h.events),
    JSON.stringify(h.fields),
    h.enabled ? 1 : 0,
    h.type === 'discord' ? h.username : '',
    h.type === 'discord' && !image ? h.avatarUrl : null,
    image,
    image ? await imageHash(image) : null,
    new URL(c.req.url).origin,
  ];
}

admin.post('/notify-webhooks', async (c) => {
  const h = await body(c, notifyWebhookSchema);
  const count = await first<{ n: number }>(c.env.DB, 'SELECT COUNT(*) AS n FROM notify_webhooks');
  if ((count?.n ?? 0) >= MAX_HOOKS) throw badRequest(`You can have at most ${MAX_HOOKS} webhooks.`);
  const id = newId();
  await run(
    c.env.DB,
    `INSERT INTO notify_webhooks (name, type, url, addresses, events, fields, enabled, username, avatar_url, avatar_image, avatar_hash, public_origin, id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ...(await hookValues(c, h)),
    id,
    Date.now(),
  );
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'webhook.created', target: h.name || h.type, ip: clientIp(c) });
  return c.json({ id });
});

admin.put('/notify-webhooks/:id', async (c) => {
  const id = intParam(c, 'id');
  const h = await body(c, notifyWebhookSchema);
  const res = await c.env.DB.prepare(
    `UPDATE notify_webhooks SET name = ?, type = ?, url = ?, addresses = ?, events = ?, fields = ?, enabled = ?, username = ?, avatar_url = ?, avatar_image = ?, avatar_hash = ?, public_origin = ?
     WHERE id = ?`,
  )
    .bind(...(await hookValues(c, h)), id)
    .run();
  if (!res.meta.changes) throw notFound('Webhook not found.');
  return c.json({ ok: true });
});

admin.delete('/notify-webhooks/:id', async (c) => {
  const id = intParam(c, 'id');
  await run(c.env.DB, 'DELETE FROM notify_webhooks WHERE id = ?', id);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'webhook.deleted', target: String(id), ip: clientIp(c) });
  return c.json({ ok: true });
});

// Sends a sample notification with the given, possibly unsaved, settings. An unsaved pasted image
// has no public URL yet, so the test then uses the default logo; saving first fixes that.
admin.post('/notify-webhooks/test', async (c) => {
  const h = await body(c, notifyWebhookSchema);
  const id = Number(c.req.query('id')) || 0;
  const settings = await settingsOf(c);
  let avatar = h.avatarImage ? undefined : h.avatarUrl ?? undefined;
  if (h.avatarImage && id) {
    const hash = await imageHash(h.avatarImage);
    const saved = await first<{ avatar_hash: string | null }>(c.env.DB, 'SELECT avatar_hash FROM notify_webhooks WHERE id = ?', id);
    if (saved?.avatar_hash === hash) avatar = avatarFor({ id, avatar_url: null, avatar_hash: hash, public_origin: new URL(c.req.url).origin }, settings.appUrl);
  }
  const sample = h.addresses.find((a) => !a.startsWith('@')) ?? (h.addresses[0] ? `hello${h.addresses[0]}` : currentUser(c).email);
  const error = await sendHook(
    { id, type: h.type, url: h.url, addresses: h.addresses, events: h.events, fields: h.fields, username: h.username, avatar },
    {
      event: h.events[0],
      mailbox: sample,
      to: sample,
      from: { name: 'OpenInbox', address: currentUser(c).email },
      subject: 'Test notification',
      snippet: 'If you can read this, the webhook works.',
      date: Date.now(),
      link: settings.appUrl ? `${settings.appUrl.replace(/\/+$/, '')}/mail` : null,
    },
  );
  if (id) await recordResult(c.env.DB, id, error);
  return c.json({ ok: !error, error });
});

admin.get('/suppressions', async (c) => c.json(await listSuppressions(c.env.DB)));
admin.delete('/suppressions/:address', async (c) => {
  await removeSuppression(c.env.DB, decodeURIComponent(c.req.param('address')));
  return c.json({ ok: true });
});

admin.get('/blocked', async (c) => {
  return c.json(
    await all<{ id: number; mailbox_id: number | null; pattern: string; created_at: number; address: string | null }>(
      c.env.DB,
      'SELECT b.id, b.mailbox_id, b.pattern, b.created_at, m.address FROM blocked_senders b LEFT JOIN mailboxes m ON m.id = b.mailbox_id ORDER BY b.created_at DESC',
    ),
  );
});

admin.post('/blocked', async (c) => {
  const input = await body(c, blockSchema);
  await run(c.env.DB, 'INSERT INTO blocked_senders (id, mailbox_id, pattern, created_at) VALUES (?, ?, ?, ?)', newId(), input.mailboxId ?? null, input.pattern.toLowerCase(), Date.now());
  return c.json({ ok: true });
});

admin.delete('/blocked/:id', async (c) => {
  await run(c.env.DB, 'DELETE FROM blocked_senders WHERE id = ?', intParam(c, 'id'));
  return c.json({ ok: true });
});

// Forwarding destinations (Email Routing destination addresses) ---------------------------------

admin.get('/forwarding', async (c) => c.json(await forwardDestinations(c.env, await settingsOf(c), 'always')));

// Cloudflare's forwarding rules for single addresses, which bypass OpenInbox (services/forwarding.ts).
admin.get('/forwarding/rules', async (c) => c.json(await forwardRules(c.env, await settingsOf(c))));

admin.post('/forwarding/rules/move', async (c) => {
  const { domainId, ruleId } = await body(c, forwardRuleSchema);
  const r = await moveForwardRule(c.env, await settingsOf(c), domainId, ruleId);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'forwarding.rule_moved', target: r.address, details: { to: r.to }, ip: clientIp(c) });
  return c.json(r);
});

admin.post('/forwarding/rules/toggle', async (c) => {
  const { domainId, ruleId, enabled } = await body(c, forwardRuleSchema);
  await setForwardRuleEnabled(c.env, await settingsOf(c), domainId, ruleId, enabled !== false);
  await audit(c.env.DB, { userId: currentUser(c).id, action: enabled === false ? 'forwarding.rule_off' : 'forwarding.rule_on', target: ruleId, ip: clientIp(c) });
  return c.json({ ok: true });
});

admin.post('/forwarding', async (c) => {
  const settings = await settingsOf(c);
  const cf = await requireCf(c.env, settings);
  const { email } = await body(c, destinationSchema);
  const address = email.toLowerCase();
  let created;
  try {
    created = await createDestination(cf, settings.cfAccountId!, address);
  } catch (e) {
    const existing = (await listDestinations(cf, settings.cfAccountId!)).find((d) => d.email.toLowerCase() === address);
    if (!existing) throw new HttpError(400, 'destination_failed', errorMessage(e));
    created = existing;
  }
  await run(
    c.env.DB,
    'INSERT INTO forward_destinations (address, cf_id, verified_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (address) DO UPDATE SET cf_id = excluded.cf_id, verified_at = excluded.verified_at',
    address,
    created.id ?? created.tag ?? null,
    created.verified ? Date.parse(created.verified) : null,
    Date.now(),
  );
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'forwarding.added', target: address, ip: clientIp(c) });
  return c.json({ ok: true, verified: !!created.verified });
});

admin.delete('/forwarding/:address', async (c) => {
  const settings = await settingsOf(c);
  const address = decodeURIComponent(c.req.param('address')).toLowerCase();
  const row = await first<{ cf_id: string | null }>(c.env.DB, 'SELECT cf_id FROM forward_destinations WHERE address = ?', address);
  const cf = await cfFromEnv(c.env, settings).catch(() => null);
  if (cf && row?.cf_id && settings.cfAccountId) await deleteDestination(cf, settings.cfAccountId, row.cf_id).catch(() => undefined);
  await run(c.env.DB, 'DELETE FROM forward_destinations WHERE address = ?', address);
  return c.json({ ok: true });
});

// OAuth 2.0 / OIDC providers -----------------------------------------------------------------------

admin.get('/oauth', async (c) => {
  const settings = await settingsOf(c);
  const user = currentUser(c);
  const [providers, linkedRow] = await Promise.all([
    listAdminOAuthProviders(c.env.DB),
    first<{ n: number }>(
      c.env.DB,
      'SELECT COUNT(*) AS n FROM oauth_accounts a JOIN oauth_providers p ON p.id = a.provider_id WHERE a.user_id = ? AND p.enabled = 1',
      user.id,
    ),
  ]);
  return c.json({
    oauthOnly: settings.oauthOnly === 'on',
    adminLinked: (linkedRow?.n ?? 0) > 0,
    callbackUrl: oauthCallbackUrl(c.req.url, settings.appUrl),
    providers,
  });
});

admin.post('/oauth/providers', webOnly, async (c) => {
  const input = await body(c, oauthProviderSchema);
  const created = await createOAuthProvider(c.env, input, c.req.url);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'oauth.provider_created', target: input.name, ip: clientIp(c) });
  return c.json(created);
});

admin.put('/oauth/providers/:id', webOnly, async (c) => {
  const id = intParam(c, 'id');
  const input = await body(c, oauthProviderSchema);
  const settings = await settingsOf(c);
  await updateOAuthProvider(c.env, settings, id, input, c.req.url);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'oauth.provider_updated', target: input.name, ip: clientIp(c) });
  return c.json({ ok: true });
});

admin.delete('/oauth/providers/:id', webOnly, async (c) => {
  const id = intParam(c, 'id');
  const settings = await settingsOf(c);
  const name = await deleteOAuthProvider(c.env.DB, settings, id);
  await audit(c.env.DB, { userId: currentUser(c).id, action: 'oauth.provider_deleted', target: name, ip: clientIp(c) });
  return c.json({ ok: true });
});

admin.post('/oauth/policy', webOnly, async (c) => {
  const { enabled } = await body(c, oauthOnlySchema);
  const user = currentUser(c);
  if (enabled) await assertAdminCanEnforceOAuthOnly(c.env.DB, user.id);
  await saveSettings(c.env.DB, { oauthOnly: enabled ? 'on' : 'off' });
  await audit(c.env.DB, { userId: user.id, action: 'oauth.policy_updated', details: { oauthOnly: enabled }, ip: clientIp(c) });
  return c.json({ ok: true, oauthOnly: enabled });
});
