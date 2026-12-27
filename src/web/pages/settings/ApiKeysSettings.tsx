import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Braces, Plus, ShieldCheck, Trash } from 'lucide-react';
import { OAUTH_BRAND_LABELS } from '../../../shared/oauth';
import { del, get, post, errorText } from '../../lib/api';
import { fullDate, timeAgo } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { useRefreshSession, useSession } from '../../lib/session';
import type { Mailbox, UserOAuthProviderStatus } from '../../lib/types';
import { UPSTREAM_REPO } from '../../../shared/constants';
import { OAuthBrandIcon } from '../../components/OAuthBrandIcon';
import { Button } from '../../components/ui/button';
import { Checkbox, Field, Input, PasswordInput, Select } from '../../components/ui/form';
import { Alert, Badge, Card, CardHeader, CopyButton, EmptyState, PageHeader } from '../../components/ui/misc';
import { ConfirmDialog, Dialog, useToast } from '../../components/ui/overlay';

interface ApiKey {
  id: number;
  name: string;
  prefix: string;
  scopes: string[];
  mailboxIds: number[] | null;
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  lastUsedIp: string | null;
}

interface ApiKeyDraft {
  name: string;
  scopes: string[];
  limit: number[] | null;
  days: string;
}

const DRAFT_STORAGE_KEY = 'oi.api_key_draft';

function readDraft(): ApiKeyDraft | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ApiKeyDraft>;
    return {
      name: typeof parsed.name === 'string' ? parsed.name : '',
      scopes: Array.isArray(parsed.scopes) && parsed.scopes.length ? parsed.scopes.filter((s): s is string => typeof s === 'string') : ['read', 'send'],
      limit: Array.isArray(parsed.limit) ? parsed.limit.filter((n): n is number => typeof n === 'number') : null,
      days: typeof parsed.days === 'string' ? parsed.days : '',
    };
  } catch {
    return null;
  }
}

function writeDraft(draft: ApiKeyDraft): void {
  try {
    sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch {
    // ignore storage quota errors
  }
}

function clearDraft(): void {
  try {
    sessionStorage.removeItem(DRAFT_STORAGE_KEY);
  } catch {
    // ignore
  }
}

const SCOPES = [
  { id: 'read', label: 'Read mail', hint: 'List, read and search messages, download attachments.' },
  { id: 'send', label: 'Send mail', hint: 'Send and schedule messages from your addresses.' },
  { id: 'modify', label: 'Organize mail', hint: 'Mark read, archive, label, move to spam or trash.' },
];

const DOCS_URL = `https://github.com/${UPSTREAM_REPO}/blob/main/API.md`;

export function ApiKeysSettings() {
  const keys = useQuery({ queryKey: ['api-keys'], queryFn: () => get<ApiKey[]>('/account/api-keys') });
  const boxes = useQuery({ queryKey: ['mailboxes'], queryFn: () => get<Mailbox[]>('/mailboxes') });
  const refreshSession = useRefreshSession();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const [creating, setCreating] = useState(false);
  const [reauthError, setReauthError] = useState('');
  const [removing, setRemoving] = useState<ApiKey | null>(null);
  const { run } = useAction();
  const boxName = (id: number) => boxes.data?.find((b) => b.id === id)?.address ?? `#${id}`;

  useEffect(() => {
    const reauth = params.get('oauth_reauth');
    const err = params.get('oauth_error');
    if (!reauth && !err) return;
    if (reauth === 'ok') {
      refreshSession();
      setCreating(true);
      setReauthError('');
      toast.success('Identity verified');
    }
    if (err) {
      setReauthError(err);
      if (readDraft()) setCreating(true);
      else toast.error(err);
    }
    const next = new URLSearchParams(params);
    next.delete('oauth_reauth');
    next.delete('oauth_error');
    setParams(next, { replace: true });
  }, [params, setParams, refreshSession, toast]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="API keys"
        description={
          <>
            Let scripts and apps read and send your mail through the Inbox API at <span className="font-mono text-fg">{location.origin}/api/v1</span>.{' '}
            <a href={DOCS_URL} target="_blank" rel="noreferrer" className="text-primary-text hover:underline">
              API docs
            </a>
          </>
        }
      />
      <Card>
        <CardHeader
          icon={<Braces className="h-5 w-5" />}
          title="Your keys"
          description="A key acts as you, limited to the permissions and inboxes you choose."
          action={
            <Button
              size="sm"
              variant="primary"
              icon={<Plus className="h-3.5 w-3.5" />}
              onClick={() => {
                setReauthError('');
                setCreating(true);
              }}
            >
              New key
            </Button>
          }
        />
        {keys.data?.length === 0 && (
          <div className="p-5">
            <EmptyState icon={<Braces />} title="No API keys yet" />
          </div>
        )}
        <div className="divide-y divide-border">
          {keys.data?.map((k) => {
            const expired = k.expiresAt !== null && k.expiresAt <= Date.now();
            return (
              <div key={k.id} className="flex items-center gap-3 px-5 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                    {k.name} <span className="font-mono text-xs text-muted">{k.prefix}…</span>
                    {k.scopes.map((s) => (
                      <Badge key={s}>{s}</Badge>
                    ))}
                    {expired && <Badge tone="danger">Expired</Badge>}
                  </div>
                  <div className="text-xs text-muted">
                    {k.mailboxIds ? k.mailboxIds.map(boxName).join(', ') : 'All your inboxes'} · {k.lastUsedAt ? `used ${timeAgo(k.lastUsedAt)}${k.lastUsedIp ? ` from ${k.lastUsedIp}` : ''}` : 'never used'}
                    {k.expiresAt && !expired && ` · expires ${fullDate(k.expiresAt)}`}
                  </div>
                </div>
                <Button size="xs" variant="ghost" icon={<Trash className="h-3.5 w-3.5" />} onClick={() => setRemoving(k)}>
                  Delete
                </Button>
              </div>
            );
          })}
        </div>
      </Card>
      {creating && (
        <CreateKey
          mailboxes={boxes.data ?? []}
          initialError={reauthError}
          onClose={() => {
            clearDraft();
            setReauthError('');
            setCreating(false);
          }}
          onCreated={() => keys.refetch()}
        />
      )}
      <ConfirmDialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        title={`Delete "${removing?.name}"?`}
        confirmLabel="Delete key"
        danger
        onConfirm={() => run('rm', () => del(`/account/api-keys/${removing!.id}`).then(() => { setRemoving(null); keys.refetch(); }), 'Key deleted')}
      >
        Apps using this key stop working right away.
      </ConfirmDialog>
    </div>
  );
}

function CreateKey({
  mailboxes,
  initialError,
  onClose,
  onCreated,
}: {
  mailboxes: Mailbox[];
  initialError?: string;
  onClose: () => void;
  onCreated: () => void;
}) {
  const { data: session } = useSession();
  const refreshSession = useRefreshSession();
  const user = session?.user;
  const oauthQuery = useQuery({
    queryKey: ['account-oauth'],
    queryFn: () => get<{ oauthOnly: boolean; providers: UserOAuthProviderStatus[] }>('/account/oauth'),
  });

  const [initial] = useState<ApiKeyDraft>(() => readDraft() ?? { name: '', scopes: ['read', 'send'], limit: null, days: '' });
  const [name, setName] = useState(initial.name);
  const [scopes, setScopes] = useState<string[]>(initial.scopes);
  const [limit, setLimit] = useState<number[] | null>(initial.limit);
  const [days, setDays] = useState(initial.days);
  const [password, setPassword] = useState('');
  const [verifyingId, setVerifyingId] = useState<number | null>(null);
  const [verifyError, setVerifyError] = useState(initialError ?? '');
  const [created, setCreated] = useState<string | null>(null);
  const { run, busy } = useAction();

  useEffect(() => {
    if (initialError) setVerifyError(initialError);
  }, [initialError]);

  const linkedProviders = (oauthQuery.data?.providers ?? []).filter((p) => p.enabled && p.linked);
  const passwordUnavailable = !!session?.oauthOnly || !user?.hasPassword;
  const verifiedProvider = user?.oauthReauthProvider ?? null;
  const canCreate =
    !!name.trim() &&
    scopes.length > 0 &&
    (limit === null || limit.length > 0) &&
    (verifiedProvider ? true : !passwordUnavailable && !!password);

  const toggle = <T,>(list: T[], v: T, on: boolean) => (on ? [...list, v] : list.filter((x) => x !== v));

  const startOAuthReauth = async (providerId: number) => {
    setVerifyingId(providerId);
    setVerifyError('');
    writeDraft({ name, scopes, limit, days });
    try {
      const r = await post<{ url: string }>(`/account/oauth/${providerId}/reauth`, { returnTo: '/settings/api-keys' });
      window.location.assign(r.url);
    } catch (e) {
      setVerifyError(errorText(e));
      setVerifyingId(null);
    }
  };

  if (created) {
    return (
      <Dialog
        open
        onClose={onClose}
        title="Copy your new key"
        description="It won't be shown again. Keep it secret, like a password."
        footer={
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        }
      >
        <div className="flex items-center gap-2 rounded-lg border border-border bg-surface-2 p-3">
          <span className="min-w-0 flex-1 font-mono text-[13px] break-all">{created}</span>
          <CopyButton text={created} />
        </div>
        <pre className="mt-3 overflow-x-auto rounded-lg bg-surface-2 p-3 font-mono text-[12px] text-muted">{`curl ${location.origin}/api/v1/me \\\n  -H "Authorization: Bearer ${created.slice(0, 12)}…"`}</pre>
      </Dialog>
    );
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title="New API key"
      footer={
        <Button
          variant="primary"
          loading={busy === 'create'}
          disabled={!canCreate || verifyingId !== null}
          onClick={() =>
            run('create', async () => {
              const payload = verifiedProvider
                ? { authMethod: 'oauth' as const, name, scopes, mailboxIds: limit, expiresInDays: days ? Number(days) : null }
                : { authMethod: 'password' as const, password, name, scopes, mailboxIds: limit, expiresInDays: days ? Number(days) : null };
              const k = await post<{ key: string }>('/account/api-keys', payload);
              clearDraft();
              setCreated(k.key);
              onCreated();
              if (verifiedProvider) await refreshSession();
            })
          }
        >
          Create key
        </Button>
      }
    >
      <div className="space-y-4">
        <Field label="Name" hint="What uses it, e.g. CRM sync or newsletter script.">
          <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={60} />
        </Field>
        <Field label="Permissions">
          <div className="space-y-2">
            {SCOPES.map((s) => (
              <Checkbox key={s.id} label={s.label} hint={s.hint} checked={scopes.includes(s.id)} onChange={(on) => setScopes(toggle(scopes, s.id, on))} />
            ))}
          </div>
        </Field>
        <Field label="Inboxes">
          <div className="space-y-2">
            <Checkbox label="All my inboxes, including ones I join later" checked={limit === null} onChange={(on) => setLimit(on ? null : [])} />
            {limit !== null &&
              mailboxes.map((b) => <Checkbox key={b.id} label={b.address} checked={limit.includes(b.id)} onChange={(on) => setLimit(toggle(limit, b.id, on))} />)}
          </div>
        </Field>
        <Field label="Expires">
          <Select value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="">Never</option>
            <option value="30">In 30 days</option>
            <option value="90">In 90 days</option>
            <option value="365">In a year</option>
          </Select>
        </Field>

        {verifyError && <Alert tone="danger">{verifyError}</Alert>}

        {verifiedProvider ? (
          <Field label="Identity verification">
            <div className="flex flex-wrap items-center gap-2.5 rounded-lg border border-success/25 bg-success-soft px-3.5 py-2.5 text-[13px]">
              <Badge tone="success">
                <ShieldCheck className="h-3.5 w-3.5" />
                Verified with {verifiedProvider}
              </Badge>
              <span className="text-xs text-muted">Click Create key below to finish.</span>
            </div>
          </Field>
        ) : passwordUnavailable ? (
          <Field
            label="Verify your identity"
            hint="Keys keep working after you sign out, so creating one requires confirming your identity with a linked OAuth provider."
          >
            {linkedProviders.length > 0 ? (
              <div className="space-y-2">
                {linkedProviders.map((p) => (
                  <Button
                    key={p.id}
                    type="button"
                    variant="secondary"
                    className="w-full justify-center"
                    icon={<OAuthBrandIcon brand={p.brand} className="h-4 w-4" />}
                    loading={verifyingId === p.id}
                    disabled={verifyingId !== null}
                    onClick={() => startOAuthReauth(p.id)}
                  >
                    Verify with {p.brand !== 'generic' ? OAUTH_BRAND_LABELS[p.brand] : p.name}
                  </Button>
                ))}
              </div>
            ) : (
              <Alert
                tone="warning"
                action={
                  <Link to="/settings/security" className="text-xs font-medium text-primary-text hover:underline whitespace-nowrap">
                    Open Security →
                  </Link>
                }
              >
                Link an OAuth account in Security settings before creating an API key.
              </Alert>
            )}
          </Field>
        ) : (
          <div className="space-y-3">
            <Field label="Your password" hint="Keys keep working after you sign out, so creating one needs your password.">
              <PasswordInput value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
            </Field>
            {linkedProviders.length > 0 && (
              <div className="space-y-2">
                <div className="text-xs text-muted">Or verify with a linked OAuth provider:</div>
                <div className="flex flex-wrap gap-2">
                  {linkedProviders.map((p) => (
                    <Button
                      key={p.id}
                      type="button"
                      size="sm"
                      variant="secondary"
                      icon={<OAuthBrandIcon brand={p.brand} className="h-4 w-4" />}
                      loading={verifyingId === p.id}
                      disabled={verifyingId !== null}
                      onClick={() => startOAuthReauth(p.id)}
                    >
                      Verify with {p.brand !== 'generic' ? OAUTH_BRAND_LABELS[p.brand] : p.name}
                    </Button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {scopes.includes('send') && (
          <Alert tone="warning">
            Sending through the API counts against your providers' daily limits like any other mail. Send only to people who expect to hear from you. For an AI agent (the MCP endpoint), leave Send off unless you need it: anyone who emails you can put instructions in front of the agent.
          </Alert>
        )}
      </div>
    </Dialog>
  );
}
