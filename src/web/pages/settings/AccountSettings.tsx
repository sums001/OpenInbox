import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { renderSVG } from 'uqr';
import { Bell, Inbox, KeyRound, Laptop, LayoutGrid, Link2, Monitor, Moon, Shield, Smartphone, Sun, Trash } from 'lucide-react';
import { del, get, patch, post, errorText } from '../../lib/api';
import { listDate, timeAgo } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { useRefreshSession, useSession, useUser } from '../../lib/session';
import { useTheme } from '../../lib/theme';
import type { UserOAuthProviderStatus } from '../../lib/types';
import { storageGet, storageSet } from '../../lib/utils';
import { OAuthBrandIcon } from '../../components/OAuthBrandIcon';
import { Button } from '../../components/ui/button';
import { Field, Input, PasswordInput, SegmentedControl, Switch } from '../../components/ui/form';
import { Alert, Badge, Card, CardHeader, CopyButton, PageHeader } from '../../components/ui/misc';
import { ConfirmDialog, Dialog, useToast } from '../../components/ui/overlay';
import { PasswordStrength } from '../../components/PasswordStrength';
import {
  getCurrentPushSubscription,
  isIosDevice,
  isPushSupported,
  isStandalonePwa,
  sendTestNotification,
  subscribeToPush,
  unsubscribeFromPush,
} from '../../lib/push';
import { Phones } from '../../components/Phones';

// Each section is its own page in the settings sidebar.
export function ProfileSettings() {
  return (
    <div className="space-y-6">
      <PageHeader title="Profile" description="Your name and sign-in email." />
      <Profile />
      <StartPage />
    </div>
  );
}

export function AppearanceSettings() {
  return (
    <div className="space-y-6">
      <PageHeader title="Appearance" description="Theme and desktop notifications for this browser." />
      <Appearance />
    </div>
  );
}

export function SecuritySettings() {
  const { data: session } = useSession();
  const user = session?.user;
  const hidePassword = !!session?.oauthOnly || !user?.hasPassword;
  return (
    <div className="space-y-6">
      <PageHeader
        title="Security"
        description={
          hidePassword
            ? 'Two-factor authentication and linked OAuth accounts.'
            : 'Your password, two-factor authentication, and linked OAuth accounts.'
        }
      />
      {!hidePassword && <Password />}
      <TwoFactor />
      <OAuthAccounts />
    </div>
  );
}

export function DevicesSettings() {
  return (
    <div className="space-y-6">
      <PageHeader title="Devices" description="Phones and browsers connected to your account. Remove any you don't recognize." />
      <Phones />
      <Sessions />
    </div>
  );
}

function Profile() {
  const user = useUser();
  const refresh = useRefreshSession();
  const [name, setName] = useState(user?.name ?? '');
  const { run, busy } = useAction();
  return (
    <Card>
      <CardHeader title="Profile" />
      <div className="space-y-4 p-5">
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Sign-in email" hint="Ask an admin to change it.">
          <Input value={user?.email ?? ''} disabled />
        </Field>
        <div className="flex justify-end">
          <Button variant="primary" loading={!!busy} onClick={() => run('save', () => patch('/account', { name }).then(refresh), 'Saved')}>
            Save
          </Button>
        </div>
      </div>
    </Card>
  );
}

function StartPage() {
  const user = useUser();
  const refresh = useRefreshSession();
  const { run, busy } = useAction();
  const isAdmin = user?.role === 'owner' || user?.role === 'admin';
  if (!isAdmin) return null;
  const value: 'admin' | 'mail' = user?.preferences?.startPage === 'mail' ? 'mail' : 'admin';
  return (
    <Card>
      <CardHeader title="Start page" description="Where OpenInbox opens when you sign in or visit the home address." />
      <div className="p-5">
        <Field label="Default page">
          <div className="flex flex-wrap items-center gap-3">
            <SegmentedControl
              value={value}
              onChange={(startPage) => {
                if (startPage === value || busy) return;
                run('start-page', () => patch('/account', { preferences: { startPage } }).then(refresh), 'Saved');
              }}
              options={[
                { value: 'admin', label: <span className="flex items-center gap-1.5"><LayoutGrid className="h-3.5 w-3.5" />Admin</span> },
                { value: 'mail', label: <span className="flex items-center gap-1.5"><Inbox className="h-3.5 w-3.5" />Mail</span> },
              ]}
            />
            <span className="text-xs text-muted">
              Currently opens on <span className="font-medium text-fg">{value === 'mail' ? 'Mail (/mail/all/inbox)' : 'Admin (/admin)'}</span>
            </span>
          </div>
        </Field>
      </div>
    </Card>
  );
}

function Appearance() {
  const toast = useToast();
  const [theme, setTheme] = useTheme();
  const [notify, setNotify] = useState(storageGet('oi.notify', false));
  const [pushSupported] = useState(() => isPushSupported());
  const [isIos] = useState(() => isIosDevice());
  const [isStandalone] = useState(() => isStandalonePwa());
  const [pushActive, setPushActive] = useState<boolean | null>(null);
  const [busyPush, setBusyPush] = useState(false);
  const user = useUser();
  const refreshSession = useRefreshSession();
  const showSubject = user?.preferences?.pushPreview === 'subject';
  const setShowSubject = async (on: boolean) => {
    try {
      await patch('/account', { preferences: { pushPreview: on ? 'subject' : 'sender' } });
      await refreshSession();
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  useEffect(() => {
    if (pushSupported) {
      getCurrentPushSubscription()
        .then((sub) => setPushActive(!!sub))
        .catch(() => setPushActive(false));
    }
  }, [pushSupported]);

  const toggleNotify = async (on: boolean) => {
    if (on && 'Notification' in window && Notification.permission !== 'granted') {
      const p = await Notification.requestPermission();
      if (p !== 'granted') return;
    }
    setNotify(on);
    storageSet('oi.notify', on);
  };

  const handleTogglePush = async (enable: boolean) => {
    setBusyPush(true);
    try {
      if (enable) {
        const ok = await subscribeToPush();
        if (ok) {
          setPushActive(true);
          toast.success('Push notifications enabled for this device.');
        } else {
          toast.error('Permission was not granted.');
        }
      } else {
        await unsubscribeFromPush();
        setPushActive(false);
        toast.info('Push notifications disabled.');
      }
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusyPush(false);
    }
  };

  const handleTestPush = async () => {
    setBusyPush(true);
    try {
      const sent = await sendTestNotification();
      if (sent > 0) {
        toast.success(`Test notification sent to ${sent} device${sent === 1 ? '' : 's'}.`);
      } else {
        toast.error('No active push subscriptions found on server.');
      }
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusyPush(false);
    }
  };

  return (
    <Card>
      <CardHeader title="Theme and notifications" />
      <div className="space-y-6 p-5">
        <Field label="Theme">
          <SegmentedControl
            value={theme}
            onChange={setTheme}
            options={[
              { value: 'light', label: <span className="flex items-center gap-1.5"><Sun className="h-3.5 w-3.5" />Light</span> },
              { value: 'dark', label: <span className="flex items-center gap-1.5"><Moon className="h-3.5 w-3.5" />Dark</span> },
              { value: 'system', label: <span className="flex items-center gap-1.5"><Monitor className="h-3.5 w-3.5" />System</span> },
            ]}
          />
        </Field>

        <div className="border-t border-border pt-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-sm font-medium">
                <Smartphone className="h-4 w-4" /> Phone & device push notifications
              </div>
              <div className="text-xs text-muted">
                Receive real-time notifications even when OpenInbox and your browser are closed.
              </div>
            </div>
            {pushSupported ? (
              <Switch
                checked={!!pushActive}
                disabled={busyPush || (isIos && !isStandalone)}
                onChange={handleTogglePush}
                label="Push notifications"
              />
            ) : (
              <Badge tone="neutral">Not supported</Badge>
            )}
          </div>

          {isIos && !isStandalone && (
            <div className="mt-3 rounded-lg border border-amber-500/20 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200">
              <strong>iPhone / iPad Notice:</strong> Safari only permits push notifications when added to your Home Screen.
              Tap the <strong>Share</strong> button (square with arrow) and choose <strong>Add to Home Screen</strong>, then open OpenInbox from your Home Screen to enable notifications.
            </div>
          )}

          {pushActive && (
            <div className="mt-3 space-y-3 rounded-lg bg-surface-2 p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="text-xs text-muted">Device registered for push notifications.</div>
                <Button size="sm" variant="secondary" onClick={handleTestPush} disabled={busyPush}>
                  Send test notification
                </Button>
              </div>
              <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
                <div>
                  <div className="text-[13px] font-medium">Show the subject</div>
                  <div className="text-xs text-muted">
                    Off: "New mail, from Ann". On: the sender and the subject, also on the lock screen. Applies to all your devices.
                  </div>
                </div>
                <Switch checked={showSubject} onChange={setShowSubject} label="Show the subject" />
              </div>
            </div>
          )}
        </div>

        <div className="border-t border-border pt-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-sm font-medium">
                <Bell className="h-4 w-4" /> In-tab desktop notifications
              </div>
              <div className="text-xs text-muted">Notify about new inbox mail while OpenInbox is open in a background tab (this browser only).</div>
            </div>
            <Switch checked={notify} onChange={toggleNotify} label="Desktop notifications" />
          </div>
        </div>
      </div>
    </Card>
  );
}

function Password() {
  const user = useUser();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const { run, busy } = useAction();
  return (
    <Card>
      <CardHeader icon={<KeyRound className="h-5 w-5" />} title="Password" description="Changing it signs out your other devices." />
      <form
        className="space-y-4 p-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (next !== confirm) return;
          run('pw', () => post('/account/password', { current, next }).then(() => { setCurrent(''); setNext(''); setConfirm(''); }), 'Password changed');
        }}
      >
        <Field label="Current password">
          <PasswordInput value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required={!user?.mustChangePassword} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="New password">
            <PasswordInput value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" required minLength={10} />
          </Field>
          <Field label="Confirm" error={confirm && next !== confirm ? 'Does not match' : undefined}>
            <PasswordInput value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" required />
          </Field>
        </div>
        <PasswordStrength password={next} />
        <div className="flex justify-end">
          <Button type="submit" variant="primary" loading={!!busy}>
            Change password
          </Button>
        </div>
      </form>
    </Card>
  );
}

function TwoFactor() {
  const user = useUser();
  const refresh = useRefreshSession();
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [disable, setDisable] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const { run, busy } = useAction();
  return (
    <Card>
      <CardHeader
        icon={<Shield className="h-5 w-5" />}
        title="Two-factor authentication"
        description="Ask for a code from an authenticator app when signing in."
        action={user?.totpEnabled ? <Badge tone="success">On</Badge> : <Badge>Off</Badge>}
      />
      <div className="p-5">
        {user?.totpEnabled ? (
          <Button variant="outline" onClick={() => setDisable(true)}>
            Turn off
          </Button>
        ) : (
          <Button variant="primary" loading={busy === 'start'} onClick={() => run('start', async () => setSetup(await post<{ secret: string; uri: string }>('/account/2fa/setup')))}>
            Set up two-factor
          </Button>
        )}
      </div>
      <Dialog
        open={!!setup && !codes}
        onClose={() => setSetup(null)}
        title="Scan with your authenticator app"
        footer={
          <Button
            variant="primary"
            loading={busy === 'enable'}
            onClick={() =>
              run('enable', async () => {
                setError('');
                try {
                  const r = await post<{ recoveryCodes: string[] }>('/account/2fa/enable', { code });
                  setCodes(r.recoveryCodes);
                } catch (e) {
                  setError(errorText(e));
                }
              })
            }
          >
            Verify and turn on
          </Button>
        }
      >
        {setup && (
          <div className="space-y-4">
            <div className="mx-auto w-48 rounded-lg bg-white p-2" dangerouslySetInnerHTML={{ __html: renderSVG(setup.uri, { border: 1 }) }} />
            <div className="text-center text-xs text-muted">
              Or enter this key: <span className="font-mono text-fg">{setup.secret.match(/.{1,4}/g)?.join(' ')}</span> <CopyButton text={setup.secret} />
            </div>
            {error && <Alert tone="danger">{error}</Alert>}
            <Field label="6-digit code from the app">
              <Input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" className="text-center font-mono text-lg tracking-widest" autoFocus />
            </Field>
          </div>
        )}
      </Dialog>
      <Dialog
        open={!!codes}
        onClose={() => {
          setCodes(null);
          setSetup(null);
          refresh();
        }}
        title="Save your recovery codes"
        description="Each code signs you in once if you lose your phone. They won't be shown again."
        footer={
          <Button
            variant="primary"
            onClick={() => {
              setCodes(null);
              setSetup(null);
              refresh();
            }}
          >
            I saved them
          </Button>
        }
      >
        <div className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-surface-2 p-4 font-mono text-sm">
          {codes?.map((c) => <span key={c}>{c}</span>)}
        </div>
        <div className="mt-2 flex justify-end">
          <CopyButton text={(codes ?? []).join('\n')} label="Copy all" />
        </div>
      </Dialog>
      <Dialog
        open={disable}
        onClose={() => setDisable(false)}
        title="Turn off two-factor?"
        size="sm"
        footer={
          <Button variant="danger" loading={busy === 'disable'} onClick={() => run('disable', () => post('/account/2fa/disable', { current: password }).then(() => { setDisable(false); setPassword(''); refresh(); }), 'Two-factor turned off')}>
            Turn off
          </Button>
        }
      >
        <Field label="Your password">
          <PasswordInput value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
        </Field>
      </Dialog>
    </Card>
  );
}

function OAuthAccounts() {
  const user = useUser();
  const refresh = useRefreshSession();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const [callbackError, setCallbackError] = useState('');
  const [linkingId, setLinkingId] = useState<number | null>(null);
  const [unlinking, setUnlinking] = useState<UserOAuthProviderStatus | null>(null);
  const { run, busy } = useAction();

  const q = useQuery({
    queryKey: ['account-oauth'],
    queryFn: () => get<{ oauthOnly: boolean; providers: UserOAuthProviderStatus[] }>('/account/oauth'),
  });

  useEffect(() => {
    const linked = params.get('oauth_linked');
    const err = params.get('oauth_error');
    if (!linked && !err) return;
    if (linked === '1') {
      toast.success('OAuth account linked');
      q.refetch();
      refresh();
    }
    if (err) {
      setCallbackError(err);
    }
    const next = new URLSearchParams(params);
    next.delete('oauth_linked');
    next.delete('oauth_error');
    setParams(next, { replace: true });
  }, [params, setParams, toast, q, refresh]);

  const providers = q.data?.providers ?? [];
  const linkedActiveCount = providers.filter((p) => p.enabled && p.linked).length;
  const linkedTotalCount = providers.filter((p) => p.linked).length;
  const oauthOnly = !!(q.data?.oauthOnly ?? user?.oauthOnly);
  const isLastLocked = (p: UserOAuthProviderStatus) =>
    oauthOnly && !!p.linked && (linkedTotalCount <= 1 || (p.enabled && linkedActiveCount <= 1));

  const startLink = async (providerId: number) => {
    setLinkingId(providerId);
    setCallbackError('');
    try {
      const r = await post<{ url: string }>(`/account/oauth/${providerId}/link`);
      window.location.assign(r.url);
    } catch (e) {
      toast.error(errorText(e));
      setLinkingId(null);
    }
  };

  const confirmUnlink = () => {
    if (!unlinking) return;
    run(
      'unlink-oauth',
      () =>
        del(`/account/oauth/${unlinking.id}`).then(async () => {
          setUnlinking(null);
          await q.refetch();
          await refresh();
        }),
      'OAuth account unlinked',
    );
  };

  const handleToggleOAuthOnly = (enabled: boolean) => {
    run(
      'toggle-oauth-only',
      () =>
        post('/account/oauth/oauth-only', { enabled }).then(async () => {
          await q.refetch();
          await refresh();
        }),
      enabled ? 'OAuth-only login enabled' : 'OAuth-only login disabled',
    );
  };

  return (
    <Card>
      <CardHeader
        icon={<Link2 className="h-5 w-5" />}
        title="OAuth / Linked accounts"
        description="Link an external identity provider to sign in without a password."
      />
      {callbackError && (
        <div className="px-5 pt-4">
          <Alert tone="danger">{callbackError}</Alert>
        </div>
      )}
      {providers.length > 0 ? (
        <div className="divide-y divide-border">
          {providers.map((p) => {
            const locked = isLastLocked(p);
            return (
              <div key={p.id} className="flex items-center gap-3 px-5 py-3">
                <div className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-border bg-surface-2">
                  <OAuthBrandIcon brand={p.brand} className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-fg">
                    <span className="truncate">{p.name}</span>
                    {p.linked && <Badge tone="success">Linked</Badge>}
                    {!p.enabled && <Badge tone="neutral">Disabled</Badge>}
                  </div>
                  <div className="truncate text-xs text-muted">
                    {p.linked
                      ? `${p.linked.email || p.linked.displayName || 'Linked account'} · linked ${listDate(p.linked.createdAt)}${p.linked.lastUsedAt ? ` · last used ${timeAgo(p.linked.lastUsedAt)}` : ''}`
                      : 'Not linked'}
                  </div>
                </div>
                {p.linked ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    icon={<Trash className="h-3.5 w-3.5" />}
                    disabled={locked}
                    title={locked ? 'Turn off OAuth-only login before unlinking your last active OAuth account.' : undefined}
                    onClick={() => setUnlinking(p)}
                  >
                    Unlink
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={linkingId === p.id}
                    disabled={linkingId !== null}
                    onClick={() => startLink(p.id)}
                  >
                    Link
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="px-5 py-4 text-sm text-muted">
          No OAuth providers have been enabled by an administrator yet.
        </div>
      )}
      <div className="flex items-center justify-between gap-4 border-t border-border px-5 py-4">
        <div>
          <div className="text-sm font-medium">OAuth login only</div>
          <div className="text-xs text-muted">
            {linkedActiveCount === 0 && !oauthOnly
              ? 'Link at least one OAuth account to enable OAuth-only login.'
              : oauthOnly && linkedActiveCount <= 1
                ? 'Password login is disabled. Turn this off before unlinking your last active OAuth account.'
                : 'Require a linked OAuth account to sign in and reject password login attempts.'}
          </div>
        </div>
        <Switch
          checked={oauthOnly}
          disabled={(!oauthOnly && linkedActiveCount === 0) || busy === 'toggle-oauth-only'}
          onChange={handleToggleOAuthOnly}
          label="OAuth login only"
        />
      </div>

      <ConfirmDialog
        open={!!unlinking}
        onClose={() => setUnlinking(null)}
        onConfirm={confirmUnlink}
        title={`Unlink ${unlinking?.name ?? ''}?`}
        confirmLabel="Unlink"
        danger
        loading={busy === 'unlink-oauth'}
      >
        You will no longer be able to sign in with this {unlinking?.name ?? 'OAuth'} account.
      </ConfirmDialog>
    </Card>
  );
}

function Sessions() {
  const q = useQuery({ queryKey: ['sessions'], queryFn: () => get<{ id: string; ip: string | null; userAgent: string | null; createdAt: number; lastSeenAt: number; current: boolean }[]>('/account/sessions') });
  const { run } = useAction();
  const describe = (ua: string | null) => {
    if (!ua) return 'Unknown device';
    const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
    const os = /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Linux/.test(ua) ? 'Linux' : '';
    return `${browser}${os ? ` on ${os}` : ''}`;
  };
  useEffect(() => undefined, []);
  return (
    <Card>
      <CardHeader
        icon={<Laptop className="h-5 w-5" />}
        title="Signed-in devices"
        action={
          (q.data?.length ?? 0) > 1 && (
            <Button size="sm" onClick={() => run('all', () => post('/account/sessions/revoke-others').then(() => q.refetch()), 'Signed out everywhere else')}>
              Sign out others
            </Button>
          )
        }
      />
      <div className="divide-y divide-border">
        {q.data?.map((s) => (
          <div key={s.id} className="flex items-center gap-3 px-5 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">
                {describe(s.userAgent)} {s.current && <Badge tone="success">This device</Badge>}
              </div>
              <div className="text-xs text-muted">
                {s.ip ?? 'unknown IP'} · active {timeAgo(s.lastSeenAt)} · signed in {timeAgo(s.createdAt)}
              </div>
            </div>
            {!s.current && (
              <Button size="xs" variant="ghost" icon={<Trash className="h-3.5 w-3.5" />} onClick={() => run('rm', () => del(`/account/sessions/${s.id}`).then(() => q.refetch()))}>
                Sign out
              </Button>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}
