import { useEffect, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Ban, Calendar, Key, Plus, Settings, X } from 'lucide-react';
import { del, get, patch, post } from '../../lib/api';
import { bytes, timeAgo } from '../../lib/format';
import { useAction, useInvalidate } from '../../lib/hooks';
import { useRefreshSession } from '../../lib/session';
import { Button, IconButton } from '../../components/ui/button';
import { Field, Input, Select } from '../../components/ui/form';
import { Alert, Card, CardHeader, PageHeader, PageSpinner, StatusPill } from '../../components/ui/misc';
import { ConfirmDialog } from '../../components/ui/overlay';
import { LogoMark } from '../../components/Logo';

interface InstanceSettings {
  instanceName: string;
  maxInboundMb: number;
  trashRetentionDays: number;
  spamRetentionDays: number;
  spamPolicy: 'spam' | 'reject' | 'off';
  remoteImages: 'block' | 'allow';
  senderLogos: 'off' | 'on';
  tracking: 'off' | 'on';
  autoDomains: 'off' | 'on';
  calendarGlobalEnabled: boolean;
  appUrl: string | null;
  logoUrl: string | null;
  faviconUrl: string | null;
  version: string;
  keyRotation: boolean;
}

export function AdminSettingsPage() {
  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="Settings" description="Instance-wide behavior, forwarding, blocked senders and maintenance." />
      <GeneralSettings />
      <CalendarAdminSettings />
      <div className="grid items-start gap-3 lg:grid-cols-2">
        <ForwardingSettings />
        <BlockedSenders />
        <Suppressions />
        <Maintenance />
      </div>
    </div>
  );
}

// A number input with its unit inside the field: 30 days.
function WithUnit({ unit, children }: { unit: string; children: ReactNode }) {
  return (
    <div className="relative">
      {children}
      <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-[12.5px] text-faint">{unit}</span>
    </div>
  );
}

function GeneralSettings() {
  const q = useQuery({ queryKey: ['admin', 'settings'], queryFn: () => get<InstanceSettings>('/admin/settings') });
  const [s, setS] = useState<InstanceSettings | null>(null);
  const { run, busy } = useAction();
  const invalidate = useInvalidate();
  useEffect(() => {
    if (q.data) setS(q.data);
  }, [q.data]);
  if (!s) return <PageSpinner />;
  const set = <K extends keyof InstanceSettings>(k: K, v: InstanceSettings[K]) => setS({ ...s, [k]: v });
  return (
    <Card>
      <CardHeader icon={<Settings />} title="General" />
      <div className="grid gap-x-6 gap-y-4.5 px-5 pt-4.5 pb-5 md:grid-cols-2">
        <Field label="Instance name" hint="Shown in the header and on the sign-in page.">
          <Input value={s.instanceName} onChange={(e) => set('instanceName', e.target.value)} />
        </Field>
        <Field label="App address" hint="Used in webhook URLs and links. Set automatically at setup.">
          <Input value={s.appUrl ?? ''} onChange={(e) => set('appUrl', e.target.value)} placeholder="https://mail.example.com" />
        </Field>
        <Field label="Logo URL" hint="A logo (SVG, PNG, JPEG, GIF or WebP) to use instead of the OpenInbox icon. An https:// address or a path on this site.">
          <div className="flex items-center gap-2.5">
            <Input value={s.logoUrl ?? ''} onChange={(e) => set('logoUrl', e.target.value)} placeholder="https://example.com/logo.svg" className="flex-1" />
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-border bg-surface-2 p-1" title="Logo preview">
              <LogoMark size={22} src={s.logoUrl?.trim() || null} />
            </div>
          </div>
        </Field>
        <Field label="Favicon URL" hint="The icon in browser tabs (ICO, PNG or SVG). An https:// address or a path on this site.">
          <div className="flex items-center gap-2.5">
            <Input value={s.faviconUrl ?? ''} onChange={(e) => set('faviconUrl', e.target.value)} placeholder="https://example.com/favicon.svg" className="flex-1" />
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-border bg-surface-2 p-1" title="Favicon preview">
              <img
                key={s.faviconUrl?.trim() || 'default'}
                src={s.faviconUrl?.trim() || '/favicon.svg'}
                alt=""
                className="h-5 w-5 object-contain"
                onError={(e) => (e.currentTarget.style.display = 'none')}
              />
            </div>
          </div>
        </Field>
        <Field label="Largest message accepted" hint="Email Routing allows up to 25 MB. Bigger mail is rejected and the sender is told.">
          <Select value={s.maxInboundMb} onChange={(e) => set('maxInboundMb', Number(e.target.value))}>
            {[5, 10, 15, 20, 25].map((n) => (
              <option key={n} value={n}>
                {n} MB
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Failed SPF / DKIM / DMARC" hint="What to do with mail that fails sender authentication.">
          <Select value={s.spamPolicy} onChange={(e) => set('spamPolicy', e.target.value as InstanceSettings['spamPolicy'])}>
            <option value="off">Deliver normally</option>
            <option value="spam">Move to Spam</option>
            <option value="reject">Reject it</option>
          </Select>
        </Field>
        <Field label="Empty Trash after" hint="Conversations in Trash are deleted permanently after this many days.">
          <WithUnit unit="days">
            <Input type="number" min={1} value={s.trashRetentionDays} onChange={(e) => set('trashRetentionDays', Number(e.target.value))} className="pr-12" />
          </WithUnit>
        </Field>
        <Field label="Empty Spam after" hint="Spam is deleted permanently after this many days.">
          <WithUnit unit="days">
            <Input type="number" min={1} value={s.spamRetentionDays} onChange={(e) => set('spamRetentionDays', Number(e.target.value))} className="pr-12" />
          </WithUnit>
        </Field>
        <Field label="Remote images in mail" hint="Remote images can track when you open a message. Users can always load them per message.">
          <Select value={s.remoteImages} onChange={(e) => set('remoteImages', e.target.value as InstanceSettings['remoteImages'])}>
            <option value="block">Block until allowed</option>
            <option value="allow">Always load</option>
          </Select>
        </Field>
        <Field
          label="Senders' logos"
          hint="Shows the BIMI logo a domain publishes next to its mail, when the mail passes DMARC and the domain enforces DMARC. Logos are fetched by the server and aren't checked against a mark certificate, so a look-alike domain can publish a look-alike logo."
        >
          <Select value={s.senderLogos} onChange={(e) => set('senderLogos', e.target.value as InstanceSettings['senderLogos'])}>
            <option value="off">Off: show initials</option>
            <option value="on">Show senders' logos</option>
          </Select>
        </Field>
        <Field label="Open and click tracking" hint="Adds a tracking image and redirects links in all mail your users send, to show opens and clicks under each sent message. It can make spam filters more suspicious, and some laws require the recipient's consent.">
          <Select value={s.tracking} onChange={(e) => set('tracking', e.target.value as InstanceSettings['tracking'])}>
            <option value="off">Off</option>
            <option value="on">Track all sent mail</option>
          </Select>
        </Field>
        <Field
          label="New domains in Cloudflare"
          hint="When on, checked every hour in every account the Cloudflare token reaches. A domain whose mail goes to another provider or whose catch-all sends it elsewhere, or that you removed here, is left for you to add."
        >
          <Select value={s.autoDomains} onChange={(e) => set('autoDomains', e.target.value as InstanceSettings['autoDomains'])}>
            <option value="off">Leave them for me to add</option>
            <option value="on">Set them up automatically</option>
          </Select>
        </Field>
      </div>
      <div className="flex justify-end border-t border-border px-5 py-3">
        <Button
          variant="primary"
          size="sm"
          loading={busy === 'save'}
          onClick={() =>
            run(
              'save',
              async () => {
                const { version: _v, keyRotation: _k, appUrl, logoUrl, faviconUrl, ...rest } = s;
                await patch('/admin/settings', { ...rest, ...(appUrl ? { appUrl } : {}), logoUrl: logoUrl?.trim() || null, faviconUrl: faviconUrl?.trim() || null });
                await invalidate(['admin', 'settings'], ['session']);
              },
              'Settings saved',
            )
          }
        >
          Save changes
        </Button>
      </div>
    </Card>
  );
}

const row = 'flex items-center gap-2.5 border-b border-border px-5 py-2.5 text-[13px]';

function ForwardingSettings() {
  const q = useQuery({
    queryKey: ['admin', 'forwarding'],
    queryFn: () => get<{ address: string; verified: boolean }[]>('/admin/forwarding'),
    // The owner clicks the verification link in their own mail, then comes back to this tab.
    refetchOnWindowFocus: (query) => !!query.state.data?.some((d) => !d.verified),
  });
  const [email, setEmail] = useState('');
  const { run, busy } = useAction();
  return (
    <Card>
      <CardHeader title="Forwarding addresses" description="Members choose which verified address their mailbox forwards to in Mail settings." />
      {q.data?.map((d) => (
        <div key={d.address} className={row}>
          <span className="min-w-0 flex-1 truncate">{d.address}</span>
          <StatusPill tone={d.verified ? 'success' : 'warning'}>{d.verified ? 'Verified' : 'Pending'}</StatusPill>
          <IconButton label="Remove" onClick={() => run('rm', () => del(`/admin/forwarding/${encodeURIComponent(d.address)}`).then(() => q.refetch()))} icon={<X />} className="h-7 w-7 [&>svg]:h-3.5 [&>svg]:w-3.5" />
        </div>
      ))}
      <form
        className="flex gap-2 px-5 py-3.5"
        onSubmit={(e) => {
          e.preventDefault();
          run(
            'add',
            () =>
              post('/admin/forwarding', { email }).then(() => {
                setEmail('');
                q.refetch();
              }),
            'Verification email sent',
          );
        }}
      >
        <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="me@gmail.com" required aria-label="Forwarding address" />
        <Button type="submit" icon={<Plus className="h-3.5 w-3.5" />} loading={busy === 'add'} className="h-9">
          Add
        </Button>
      </form>
      <p className="px-5 pb-4 text-xs text-faint text-pretty">
        Cloudflare emails each one a verification link. Forwarding is free and doesn&apos;t use your sending quota. Addresses already verified in your Cloudflare account are listed too; removing one removes it there.
      </p>
      <ForwardRules />
    </Card>
  );
}

interface ForwardRule {
  domainId: number;
  domain: string;
  ruleId: string;
  address: string;
  to: string[];
  enabled: boolean;
  inOpenInbox: boolean;
}

// Cloudflare's own forwarding rules for single addresses. While one is on, mail to that address
// goes straight to its destination and never reaches OpenInbox.
function ForwardRules() {
  const q = useQuery({ queryKey: ['admin', 'forwarding-rules'], queryFn: () => get<ForwardRule[]>('/admin/forwarding/rules') });
  const invalidate = useInvalidate();
  const { run, busy } = useAction();
  if (!q.data?.length) return null;
  const key = (r: ForwardRule) => `${r.domainId}:${r.ruleId}`;
  const done = () => Promise.all([q.refetch(), invalidate(['admin', 'forwarding'], ['admin', 'mailboxes'])]);
  return (
    <div className="border-t border-border">
      <div className="px-5 pt-3.5 pb-1">
        <div className="text-[13px] font-semibold">Forwarding set up in Cloudflare</div>
        <p className="mt-0.5 text-xs text-muted text-pretty">
          While one of these is on, mail to that address goes straight to its destination and never reaches OpenInbox. Move it in: OpenInbox keeps a copy in a mailbox for the address and forwards it as before. Add members to that mailbox to read it here.
        </p>
      </div>
      {q.data.map((r) => (
        <div key={key(r)} className={row}>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5 truncate">
              <span className="truncate font-medium">{r.address}</span>
              <ArrowRight className="h-3 w-3 shrink-0 text-faint" />
              <span className="truncate text-muted">{r.to.join(', ')}</span>
            </div>
            <div className="text-xs text-faint">{r.enabled ? 'On in Cloudflare: bypasses OpenInbox' : r.inOpenInbox ? 'Off: mail arrives in OpenInbox' : 'Off'}</div>
          </div>
          {r.enabled && (
            <Button size="xs" variant="primary" loading={busy === `move:${key(r)}`} onClick={() => run(`move:${key(r)}`, () => post('/admin/forwarding/rules/move', { domainId: r.domainId, ruleId: r.ruleId }).then(done), `${r.address} now arrives in OpenInbox`)}>
              Move into OpenInbox
            </Button>
          )}
          <button
            type="button"
            className="text-[12.5px] text-muted hover:text-fg"
            onClick={() => run(`toggle:${key(r)}`, () => post('/admin/forwarding/rules/toggle', { domainId: r.domainId, ruleId: r.ruleId, enabled: !r.enabled }).then(done))}
          >
            {busy === `toggle:${key(r)}` ? '…' : r.enabled ? 'Turn off' : 'Turn on'}
          </button>
        </div>
      ))}
    </div>
  );
}

function BlockedSenders() {
  const q = useQuery({ queryKey: ['admin', 'blocked'], queryFn: () => get<{ id: number; pattern: string; address: string | null; created_at: number }[]>('/admin/blocked') });
  const [pattern, setPattern] = useState('');
  const { run } = useAction();
  return (
    <Card>
      <CardHeader title="Blocked senders" description="Mail from these addresses or @domains is rejected." />
      <form
        className="flex gap-2 border-b border-border px-5 py-3.5"
        onSubmit={(e) => {
          e.preventDefault();
          run('add', () =>
            post('/admin/blocked', { pattern }).then(() => {
              setPattern('');
              q.refetch();
            }),
          );
        }}
      >
        <Input value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="spammer@example.com or @example.com" required aria-label="Address or domain to block" />
        <Button type="submit" className="h-9">
          Block
        </Button>
      </form>
      {q.data?.length === 0 && <div className="px-5 py-5 text-center text-[13px] text-muted">Nobody is blocked.</div>}
      {q.data?.map((b) => (
        <div key={b.id} className={row}>
          <Ban className="h-3.5 w-3.5 shrink-0 text-faint" />
          <span className="min-w-0 flex-1 truncate">
            <span className="font-mono text-[12.5px]">{b.pattern}</span> <span className="text-xs text-faint">{b.address ? `for ${b.address}` : 'for every inbox'}</span>
          </span>
          <button type="button" className="text-[12.5px] text-muted hover:text-fg" onClick={() => run('rm', () => del(`/admin/blocked/${b.id}`).then(() => q.refetch()))}>
            Remove
          </button>
        </div>
      ))}
    </Card>
  );
}

function Suppressions() {
  const q = useQuery({ queryKey: ['admin', 'suppressions'], queryFn: () => get<{ address: string; reason: string; detail: string | null; created_at: number }[]>('/admin/suppressions') });
  const { run } = useAction();
  return (
    <Card>
      <CardHeader title="Suppressed recipients" description="Addresses that bounced or marked your mail as spam. Sends to them are skipped, protecting your sender reputation." />
      {q.data?.length === 0 && <div className="px-5 py-5.5 text-center text-[13px] text-muted">None. Delivery webhooks add addresses here automatically.</div>}
      {q.data?.map((s) => (
        <div key={s.address} className={row}>
          <div className="min-w-0 flex-1">
            <div className="truncate">{s.address}</div>
            <div className="truncate text-xs text-muted">
              {s.reason} · {timeAgo(s.created_at)} {s.detail ? `· ${s.detail}` : ''}
            </div>
          </div>
          <button type="button" className="text-[12.5px] text-muted hover:text-fg" onClick={() => run('rm', () => del(`/admin/suppressions/${encodeURIComponent(s.address)}`).then(() => q.refetch()))}>
            Remove
          </button>
        </div>
      ))}
    </Card>
  );
}

function Maintenance() {
  const settings = useQuery({ queryKey: ['admin', 'settings'], queryFn: () => get<InstanceSettings>('/admin/settings') });
  const [confirm, setConfirm] = useState(false);
  const { run, busy } = useAction();
  const code = (t: string) => <code className="rounded bg-surface-2 px-1 font-mono text-[12px] text-fg">{t}</code>;
  const steps: ReactNode[] = [
    <>
      In the Worker's settings, add the current key as a new secret {code('ENCRYPTION_KEY_PREVIOUS')}, then set {code('ENCRYPTION_KEY')} to a new random value.
    </>,
    'Come back here and re-encrypt everything with the new key.',
    <>Delete {code('ENCRYPTION_KEY_PREVIOUS')}.</>,
  ];
  return (
    <Card>
      <CardHeader title="Encryption key rotation" description="Stored credentials (provider keys, the Cloudflare token, R2 keys, 2FA secrets) are encrypted with ENCRYPTION_KEY." />
      <div className="flex flex-col gap-2.5 px-5 py-3.5 text-[13px]">
        {steps.map((t, i) => (
          <div key={i} className="flex gap-2.5">
            <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-surface-2 text-[11px] font-semibold text-muted">{i + 1}</span>
            <span className="leading-normal text-muted text-pretty">{t}</span>
          </div>
        ))}
        {settings.data?.keyRotation && <Alert tone="warning">ENCRYPTION_KEY_PREVIOUS is set: a rotation is in progress.</Alert>}
        <div className="mt-1 flex items-center justify-between gap-3">
          <Button size="sm" onClick={() => setConfirm(true)} icon={<Key className="h-3.5 w-3.5" />}>
            Re-encrypt now
          </Button>
          <span className="text-xs text-faint">OpenInbox {settings.data?.version}</span>
        </div>
      </div>
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        icon={<Key />}
        title="Re-encrypt with the current key?"
        confirmLabel="Re-encrypt"
        loading={!!busy}
        onConfirm={() => run('re', () => post('/admin/reencrypt').then(() => setConfirm(false)), 'Secrets re-encrypted')}
      >
        Every stored secret is decrypted (with either key) and saved again with ENCRYPTION_KEY. Mail isn't affected.
      </ConfirmDialog>
    </Card>
  );
}

interface CalendarUsageStats {
  enabledUsers: number;
  calendars: number;
  events: number;
  shares: number;
  subscriptions: number;
  cachedIcsBytes: number;
}

function CalendarAdminSettings() {
  const settings = useQuery({ queryKey: ['admin', 'settings'], queryFn: () => get<InstanceSettings>('/admin/settings') });
  const stats = useQuery({ queryKey: ['admin', 'calendar-stats'], queryFn: () => get<CalendarUsageStats>('/admin/calendar/stats') });
  const invalidate = useInvalidate();
  const refreshSession = useRefreshSession();
  const qc = useQueryClient();
  const { run, busy } = useAction();
  const [confirmDisable, setConfirmDisable] = useState(false);

  const enabled = settings.data?.calendarGlobalEnabled !== false;
  const metrics = [
    { label: 'Enabled users', value: stats.data?.enabledUsers ?? '–' },
    { label: 'Calendars', value: stats.data?.calendars ?? '–' },
    { label: 'Events', value: stats.data?.events ?? '–' },
    { label: 'Subscriptions', value: stats.data?.subscriptions ?? '–' },
    { label: 'Cached .ics size', value: stats.data ? bytes(stats.data.cachedIcsBytes) : '–' },
  ];

  return (
    <Card>
      <CardHeader
        icon={<Calendar />}
        title="Calendar"
        description="Global kill switch for the native Calendar module across all users and domains."
        action={<StatusPill tone={enabled ? 'success' : 'neutral'}>{enabled ? 'Enabled' : 'Disabled'}</StatusPill>}
      />
      <div className="space-y-4 px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <p className="max-w-xl text-[13px] text-muted">
            {enabled
              ? 'Calendar is available to users (each user opts in before any calendar data is created). Disabling globally wipes all calendars, events, shares, public .ics links, and subscriptions.'
              : 'Calendar is disabled for the entire instance and hidden from navigation and account settings. All /api/calendar/* endpoints return 403/404.'}
          </p>
          {enabled ? (
            <Button variant="danger" size="sm" onClick={() => setConfirmDisable(true)}>
              Disable Calendar globally
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              loading={busy === 'enable-cal'}
              onClick={() =>
                run(
                  'enable-cal',
                  async () => {
                    await post('/admin/calendar/enable');
                    invalidate(['admin', 'settings']);
                    invalidate(['admin', 'calendar-stats']);
                    await refreshSession();
                  },
                  'Calendar enabled globally',
                )
              }
            >
              Enable Calendar
            </Button>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
          {metrics.map((m) => (
            <div key={m.label} className="rounded-lg border border-border bg-bg/60 px-3 py-2.5">
              <div className="text-[11px] font-medium text-faint">{m.label}</div>
              <div className="mt-0.5 text-[15px] font-semibold tabular-nums text-fg">{m.value}</div>
            </div>
          ))}
        </div>
        <p className="text-[11.5px] leading-relaxed text-faint">
          Workers Free Plan guards active: 10 ms CPU budget per request, max 10 external .ics subscriptions per user (1 MB feed limit), non-blocking background feed sync, and 5-minute ETag caching on public .ics links.
        </p>
      </div>
      <ConfirmDialog
        open={confirmDisable}
        onClose={() => setConfirmDisable(false)}
        danger
        icon={<Calendar />}
        title="Disable Calendar for every user?"
        confirmLabel="Disable & wipe all data"
        loading={busy === 'disable-cal'}
        onConfirm={() =>
          run(
            'disable-cal',
            async () => {
              await post('/admin/calendar/disable');
              qc.removeQueries({ queryKey: ['calendar'] });
              invalidate(['admin', 'settings']);
              invalidate(['admin', 'calendar-stats']);
              await refreshSession();
              setConfirmDisable(false);
            },
            'Calendar disabled globally',
          )
        }
      >
        This will disable Calendar for every user, invalidate all public .ics links, hide Calendar from navigation and user settings, and permanently delete all calendar data (calendars, events, shares, and .ics subscriptions) from the database. This cannot be undone.
      </ConfirmDialog>
    </Card>
  );
}
