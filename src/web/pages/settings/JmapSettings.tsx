import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { KeyRound, Plus, Trash } from 'lucide-react';
import { del, get, post } from '../../lib/api';
import { fullDate, timeAgo } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { useSession, useUser } from '../../lib/session';
import type { Mailbox } from '../../lib/types';
import { Button } from '../../components/ui/button';
import { Checkbox, Field, Input, PasswordInput, Select } from '../../components/ui/form';
import { Alert, Badge, Card, CardHeader, CopyButton, EmptyState, PageHeader } from '../../components/ui/misc';
import { ConfirmDialog, Dialog } from '../../components/ui/overlay';

interface AppPassword {
  id: number;
  name: string;
  prefix: string;
  scopes: string[];
  readOnly: boolean;
  mailboxIds: number[] | null;
  mode: 'separate' | 'unified';
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  lastUsedIp: string | null;
}

function CopyRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 px-5 py-3">
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium text-muted">{label}</div>
        <div className="truncate font-mono text-[13px] text-fg">{value}</div>
      </div>
      <CopyButton text={value} />
    </div>
  );
}

export function JmapPasswordsListCard({
  title = 'Your app passwords',
  description = 'Main sign-in passwords and regular API keys are never accepted on JMAP endpoints.',
  showCreate = true,
  createLabel = 'New app password',
  actionLabel = 'Revoke',
  compact = false,
  hideWhenEmptyAndDisabled = false,
}: {
  title?: string;
  description?: string;
  showCreate?: boolean;
  createLabel?: string;
  actionLabel?: string;
  compact?: boolean;
  hideWhenEmptyAndDisabled?: boolean;
}) {
  const { data: session } = useSession();
  const user = useUser();
  const enabled = session?.jmap === 'on';
  const passwords = useQuery({ queryKey: ['jmap-passwords'], queryFn: () => get<AppPassword[]>('/account/jmap-passwords') });
  const boxes = useQuery({ queryKey: ['mailboxes'], queryFn: () => get<Mailbox[]>('/mailboxes') });
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<AppPassword | null>(null);
  const { run } = useAction();
  const boxName = (id: number) => boxes.data?.find((b) => b.id === id)?.address ?? `#${id}`;
  const discoveryUrl = `${location.origin}/.well-known/jmap`;

  if (hideWhenEmptyAndDisabled && !enabled && !passwords.data?.length) {
    return null;
  }

  return (
    <>
      <Card>
        <CardHeader
          icon={<KeyRound className="h-5 w-5" />}
          title={title}
          description={description}
          action={
            showCreate && enabled ? (
              <Button size="sm" variant="primary" icon={compact ? undefined : <Plus className="h-3.5 w-3.5" />} onClick={() => setCreating(true)}>
                {createLabel}
              </Button>
            ) : undefined
          }
        />
        {passwords.data?.length === 0 &&
          (compact ? (
            <div className="px-5 py-4 text-sm text-muted">No JMAP apps connected.</div>
          ) : (
            <div className="p-5">
              <EmptyState icon={<KeyRound />} title="No app passwords yet" />
            </div>
          ))}
        {compact && passwords.isLoading && !passwords.data && (
          <div className="px-5 py-4 text-sm text-muted">Loading…</div>
        )}
        <div className="divide-y divide-border">
          {passwords.data?.map((p) => {
            const expired = p.expiresAt !== null && p.expiresAt <= Date.now();
            const multi = p.mailboxIds === null || p.mailboxIds.length > 1;
            return (
              <div key={p.id} className="flex items-center gap-3 px-5 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                    {p.name} <span className="font-mono text-xs text-muted">{p.prefix}…</span>
                    <Badge>{p.readOnly ? 'Read only' : 'Full access'}</Badge>
                    {multi && <Badge>{p.mode === 'unified' ? 'Unified' : 'Separate'}</Badge>}
                    {expired && <Badge tone="danger">Expired</Badge>}
                  </div>
                  <div className="text-xs text-muted">
                    {p.mailboxIds ? p.mailboxIds.map(boxName).join(', ') : 'All your inboxes'} ·{' '}
                    {p.lastUsedAt ? `used ${timeAgo(p.lastUsedAt)}${p.lastUsedIp ? ` from ${p.lastUsedIp}` : ''}` : 'never used'}
                    {p.expiresAt && !expired && ` · expires ${fullDate(p.expiresAt)}`}
                  </div>
                </div>
                <Button size="xs" variant="ghost" icon={<Trash className="h-3.5 w-3.5" />} onClick={() => setRemoving(p)}>
                  {actionLabel}
                </Button>
              </div>
            );
          })}
        </div>
      </Card>

      {creating && (
        <CreateAppPassword
          mailboxes={boxes.data ?? []}
          username={user?.email ?? ''}
          discoveryUrl={discoveryUrl}
          onClose={() => setCreating(false)}
          onCreated={() => passwords.refetch()}
        />
      )}

      <ConfirmDialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        title={`Revoke "${removing?.name}"?`}
        confirmLabel="Revoke app password"
        danger
        onConfirm={() =>
          run(
            'rm',
            () =>
              del(`/account/jmap-passwords/${removing!.id}`).then(() => {
                setRemoving(null);
                passwords.refetch();
              }),
            'App password revoked',
          )
        }
      >
        Mail apps using this password stop syncing right away.
      </ConfirmDialog>
    </>
  );
}

export function JmapSettings() {
  const { data: session } = useSession();
  const user = useUser();
  const enabled = session?.jmap === 'on';

  const discoveryUrl = `${location.origin}/.well-known/jmap`;
  const apiUrl = `${location.origin}/api/jmap`;

  return (
    <div className="space-y-6">
      <PageHeader
        title="JMAP"
        description="Connect JMAP mail clients like Thunderbird, Ltt.rs, or Meli using a dedicated app password instead of your sign-in password."
      />

      {!enabled && (
        <Alert tone="warning">
          JMAP is turned off for this instance. Ask an administrator to enable <strong>JMAP mail clients</strong> in Admin → Settings to connect new apps.
        </Alert>
      )}

      {enabled && (
        <Card>
          <CardHeader
            icon={<KeyRound className="h-5 w-5" />}
            title="Connection details"
            description="Use HTTP Basic auth with your username and an app password, or send the app password as a Bearer token."
          />
          <div className="divide-y divide-border">
            <CopyRow label="Server / discovery URL" value={discoveryUrl} />
            <CopyRow label="JMAP API URL" value={apiUrl} />
            {user?.email && <CopyRow label="Username" value={user.email} />}
          </div>
          <div className="border-t border-border px-5 py-3 text-xs text-muted">
            In <strong>Separate</strong> mode you can also sign in with any specific inbox address to make it the default account.
          </div>
        </Card>
      )}

      <JmapPasswordsListCard />
    </div>
  );
}

function CreateAppPassword({
  mailboxes,
  username,
  discoveryUrl,
  onClose,
  onCreated,
}: {
  mailboxes: Mailbox[];
  username: string;
  discoveryUrl: string;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [name, setName] = useState('');
  const [readOnly, setReadOnly] = useState(false);
  const [limit, setLimit] = useState<number[] | null>(null);
  const [mode, setMode] = useState<'separate' | 'unified'>('separate');
  const [days, setDays] = useState('');
  const [password, setPassword] = useState('');
  const [created, setCreated] = useState<string | null>(null);
  const { run, busy } = useAction();
  const toggle = (list: number[], v: number, on: boolean) => (on ? [...list, v] : list.filter((x) => x !== v));
  const showMode = limit === null || limit.length > 1;

  if (created) {
    return (
      <Dialog
        open
        onClose={onClose}
        title="Copy your new app password"
        description="It won't be shown again. Paste it into your mail app along with the server URL and username below."
        footer={
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        }
      >
        <div className="space-y-3">
          <div>
            <div className="mb-1 text-xs font-medium text-muted">App password</div>
            <div className="flex items-center gap-2 rounded-lg border border-border bg-surface-2 p-3">
              <span className="min-w-0 flex-1 font-mono text-[13px] break-all">{created}</span>
              <CopyButton text={created} />
            </div>
          </div>
          <div className="divide-y divide-border rounded-lg border border-border">
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <div className="min-w-0">
                <div className="text-[11px] font-medium text-muted">Server URL</div>
                <div className="truncate font-mono text-xs">{discoveryUrl}</div>
              </div>
              <CopyButton text={discoveryUrl} />
            </div>
            {username && (
              <div className="flex items-center justify-between gap-2 px-3 py-2">
                <div className="min-w-0">
                  <div className="text-[11px] font-medium text-muted">Username</div>
                  <div className="truncate font-mono text-xs">{username}</div>
                </div>
                <CopyButton text={username} />
              </div>
            )}
          </div>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title="Connect a JMAP app"
      description="Use these details with a new app password to connect any JMAP mail client."
      footer={
        <Button
          variant="primary"
          loading={busy === 'create'}
          disabled={!name.trim() || !password || (limit !== null && !limit.length)}
          onClick={() =>
            run('create', async () => {
              const res = await post<{ password: string }>('/account/jmap-passwords', {
                password,
                name,
                readOnly,
                mailboxIds: limit,
                mode: showMode ? mode : 'separate',
                expiresInDays: days ? Number(days) : null,
              });
              setCreated(res.password);
              onCreated();
            })
          }
        >
          Create app password
        </Button>
      }
    >
      <div className="space-y-4">
        <div className="divide-y divide-border rounded-lg border border-border bg-surface-2/60">
          <div className="flex items-center justify-between gap-2 px-3 py-2">
            <div className="min-w-0">
              <div className="text-[11px] font-medium text-muted">Server URL</div>
              <div className="truncate font-mono text-xs">{discoveryUrl}</div>
            </div>
            <CopyButton text={discoveryUrl} />
          </div>
          {username && (
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <div className="min-w-0">
                <div className="text-[11px] font-medium text-muted">Username</div>
                <div className="truncate font-mono text-xs">{username}</div>
              </div>
              <CopyButton text={username} />
            </div>
          )}
        </div>
        <Field label="Name" hint="Which app or device uses it, e.g. Jovra on iPhone.">
          <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={60} />
        </Field>
        <Field label="Access">
          <Checkbox
            label="Read-only"
            hint="Read and search mail, without moving, deleting, labeling, or sending."
            checked={readOnly}
            onChange={setReadOnly}
          />
        </Field>
        <Field label="Inboxes">
          <div className="space-y-2">
            <Checkbox label="All my inboxes, including ones I join later" checked={limit === null} onChange={(on) => setLimit(on ? null : [])} />
            {limit !== null &&
              mailboxes.map((b) => <Checkbox key={b.id} label={b.address} checked={limit.includes(b.id)} onChange={(on) => setLimit(toggle(limit, b.id, on))} />)}
          </div>
        </Field>
        {showMode && (
          <Field
            label="Account layout"
            hint={
              mode === 'unified'
                ? 'Combines all selected inboxes into one JMAP account, adds per-inbox folders under Inboxes, and exposes every sendable address as a Send As identity.'
                : 'Exposes each selected inbox as its own JMAP account with its own folders and identities.'
            }
          >
            <Select value={mode} onChange={(e) => setMode(e.target.value as 'separate' | 'unified')}>
              <option value="separate">Separate JMAP accounts (one per inbox)</option>
              <option value="unified">Unified JMAP account (Send As + per-inbox folders)</option>
            </Select>
          </Field>
        )}
        <Field label="Expires">
          <Select value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="">Never</option>
            <option value="30">In 30 days</option>
            <option value="90">In 90 days</option>
            <option value="365">In a year</option>
          </Select>
        </Field>
        <Field label="Your password" hint="App passwords keep working after you sign out, so creating one needs your password.">
          <PasswordInput value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        </Field>
      </div>
    </Dialog>
  );
}
