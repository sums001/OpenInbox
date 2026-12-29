import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { KeyRound, Plus, Trash } from 'lucide-react';
import { del, get, post } from '../../lib/api';
import { fullDate, timeAgo } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { useSession, useUser } from '../../lib/session';
import type { Mailbox } from '../../lib/types';
import { Button } from '../../components/ui/button';
import { Checkbox, ChoiceCards, Field, Input, PasswordInput, Select, Switch } from '../../components/ui/form';
import { Badge, Card, CardHeader, CopyButton, EmptyState } from '../../components/ui/misc';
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
        title="Ready to connect"
        description="Copy these into your JMAP client. The password is shown only once."
        footer={
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        }
      >
        <div className="space-y-3">
          <div className="flex items-center gap-3 rounded-lg border border-primary/30 bg-primary-soft/40 px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted">
                <span>App password</span>
                <span className="text-faint">· Shown once</span>
              </div>
              <div className="mt-0.5 font-mono text-[13px] break-all text-fg">{created}</div>
            </div>
            <CopyButton text={created} />
          </div>
          <div className="divide-y divide-border rounded-lg border border-border">
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <div className="min-w-0">
                <div className="text-[11px] font-medium text-muted">Server URL</div>
                <div className="truncate font-mono text-xs text-fg">{discoveryUrl}</div>
              </div>
              <CopyButton text={discoveryUrl} />
            </div>
            {username && (
              <div className="flex items-center justify-between gap-2 px-3 py-2">
                <div className="min-w-0">
                  <div className="text-[11px] font-medium text-muted">Username</div>
                  <div className="truncate font-mono text-xs text-fg">{username}</div>
                  {(!showMode || mode === 'separate') && (
                    <div className="mt-0.5 text-[11px] text-muted">Or any authorized inbox address to connect that inbox directly.</div>
                  )}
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
      description="Generate a dedicated app password for a JMAP mail client."
      footerStart="Server URL & password shown next"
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
          Create password
        </Button>
      }
    >
      <div className="space-y-3.5">
        <div className="grid gap-3 sm:grid-cols-[1fr_132px]">
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Jovra on iPhone" autoFocus maxLength={60} />
          </Field>
          <Field label="Expires">
            <Select value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="">Never</option>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
              <option value="365">1 year</option>
            </Select>
          </Field>
        </div>

        {showMode && (
          <Field label="Account layout">
            <ChoiceCards
              value={mode}
              onChange={setMode}
              options={[
                {
                  value: 'separate',
                  label: 'Separate',
                  hint: 'All inboxes in one session for multi-account clients, or sign in with any inbox address.',
                },
                {
                  value: 'unified',
                  label: 'Unified',
                  hint: 'Recommended for single-account clients. Merges inboxes with Send As.',
                },
              ]}
            />
          </Field>
        )}

        <div className="divide-y divide-border rounded-lg border border-border">
          <div>
            <div className="flex items-center justify-between gap-3 px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-fg">All inboxes</div>
                <div className="text-[11.5px] text-muted">Include inboxes you join later</div>
              </div>
              <Switch checked={limit === null} onChange={(on) => setLimit(on ? null : [])} label="All inboxes" />
            </div>
            {limit !== null && (
              <div className="grid gap-1.5 px-3 pt-1 pb-2.5 sm:grid-cols-2">
                {mailboxes.map((b) => (
                  <Checkbox key={b.id} label={b.address} checked={limit.includes(b.id)} onChange={(on) => setLimit(toggle(limit, b.id, on))} />
                ))}
              </div>
            )}
          </div>
          <div className="flex items-center justify-between gap-3 px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-fg">Read-only</div>
              <div className="text-[11.5px] text-muted">Read and search only, no moving or sending</div>
            </div>
            <Switch checked={readOnly} onChange={setReadOnly} label="Read-only" />
          </div>
        </div>

        <Field label="Your password">
          <PasswordInput value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Enter your password to confirm" autoComplete="current-password" />
        </Field>
      </div>
    </Dialog>
  );
}
