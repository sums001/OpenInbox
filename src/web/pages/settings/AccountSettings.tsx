import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { renderSVG } from 'uqr';
import { browserSupportsWebAuthn, startRegistration, type PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import { Bell, Fingerprint, Inbox, KeyRound, Laptop, LayoutGrid, Monitor, Moon, Plus, Shield, Smartphone, Sun, Trash } from 'lucide-react';
import { del, get, patch, post, errorText } from '../../lib/api';
import { listDate, timeAgo } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { useRefreshSession, useUser } from '../../lib/session';
import { useTheme } from '../../lib/theme';
import type { PasskeyInfo } from '../../lib/types';
import { storageGet, storageSet } from '../../lib/utils';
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
  return (
    <div className="space-y-6">
      <PageHeader title="Security" description="Your password, two-factor authentication, and passkeys." />
      <Password />
      <TwoFactor />
      <Passkeys />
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

function defaultPasskeyName(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Android/i.test(ua)) return 'Android';
  return 'Passkey';
}

function Passkeys() {
  const user = useUser();
  const refresh = useRefreshSession();
  const toast = useToast();
  const q = useQuery({ queryKey: ['passkeys'], queryFn: () => get<PasskeyInfo[]>('/account/passkeys') });
  const [supported] = useState(() => browserSupportsWebAuthn());
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [addError, setAddError] = useState('');
  const [busyAdd, setBusyAdd] = useState(false);
  const [removing, setRemoving] = useState<PasskeyInfo | null>(null);
  const { run, busy } = useAction();

  const passkeys = q.data ?? [];
  const hasPasskeys = passkeys.length > 0;
  const passkeyOnly = !!user?.passkeyOnly;
  const isLastLocked = passkeyOnly && passkeys.length <= 1;

  const openAdd = () => {
    setName(defaultPasskeyName());
    setAddError('');
    setAdding(true);
  };

  const submitAdd = async () => {
    setBusyAdd(true);
    setAddError('');
    try {
      const { challengeId, options } = await post<{
        challengeId: string;
        options: PublicKeyCredentialCreationOptionsJSON;
      }>('/account/passkeys/register/options');
      const credential = await startRegistration({ optionsJSON: options });
      await post('/account/passkeys/register/verify', {
        challengeId,
        name: name.trim() || 'Passkey',
        credential,
      });
      setAdding(false);
      await q.refetch();
      toast.success('Passkey added');
    } catch (e) {
      if (e instanceof Error && e.name === 'NotAllowedError') {
        setAddError('Passkey registration was cancelled or timed out.');
      } else {
        setAddError(errorText(e));
      }
    } finally {
      setBusyAdd(false);
    }
  };

  const handleTogglePasskeyOnly = (enabled: boolean) => {
    run(
      'toggle-passkey-only',
      () => post('/account/passkeys/passkey-only', { enabled }).then(refresh),
      enabled ? 'Passkey-only login enabled' : 'Passkey-only login disabled',
    );
  };

  const confirmRemove = () => {
    if (!removing) return;
    run(
      'rm-passkey',
      () =>
        del(`/account/passkeys/${removing.id}`).then(async () => {
          setRemoving(null);
          await q.refetch();
          await refresh();
        }),
      'Passkey removed',
    );
  };

  return (
    <Card>
      <CardHeader
        icon={<Fingerprint className="h-5 w-5" />}
        title="Passkeys"
        description="Sign in with Touch ID, Face ID, Windows Hello, or a security key."
        action={
          <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} disabled={!supported} onClick={openAdd}>
            Add Passkey
          </Button>
        }
      />
      {!supported && (
        <div className="p-5">
          <Alert tone="warning">This browser does not support passkeys (WebAuthn).</Alert>
        </div>
      )}
      {passkeys.length > 0 ? (
        <div className="divide-y divide-border">
          {passkeys.map((p) => (
            <div key={p.id} className="flex items-center gap-3 px-5 py-3">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium text-fg">{p.name}</div>
                <div className="text-xs text-muted">
                  Added {listDate(p.createdAt)} · {p.lastUsedAt ? `last used ${timeAgo(p.lastUsedAt)}` : 'never used'}
                </div>
              </div>
              <Button
                size="xs"
                variant="ghost"
                icon={<Trash className="h-3.5 w-3.5" />}
                disabled={isLastLocked}
                title={isLastLocked ? 'Turn off passkey-only login before removing your last passkey.' : undefined}
                onClick={() => setRemoving(p)}
              >
                Remove
              </Button>
            </div>
          ))}
        </div>
      ) : (
        supported && <div className="px-5 py-4 text-sm text-muted">No passkeys registered yet.</div>
      )}
      <div className="flex items-center justify-between gap-4 border-t border-border px-5 py-4">
        <div>
          <div className="text-sm font-medium">Passkey-only login</div>
          <div className="text-xs text-muted">
            {!hasPasskeys
              ? 'Add at least one passkey to enable passkey-only login.'
              : isLastLocked
                ? 'Password login is disabled. Turn this off before removing your last passkey.'
                : 'Require a passkey to sign in and reject password login attempts.'}
          </div>
        </div>
        <Switch
          checked={passkeyOnly}
          disabled={!hasPasskeys || busy === 'toggle-passkey-only'}
          onChange={handleTogglePasskeyOnly}
          label="Passkey-only login"
        />
      </div>

      <Dialog
        open={adding}
        onClose={() => !busyAdd && setAdding(false)}
        title="Add a passkey"
        description="Give this passkey a name so you can recognize it later."
        size="sm"
        footer={
          <>
            <Button disabled={busyAdd} onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button variant="primary" loading={busyAdd} onClick={submitAdd}>
              Continue
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {addError && <Alert tone="danger">{addError}</Alert>}
          <Field label="Passkey name" id="passkey-name">
            <Input
              id="passkey-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={60}
              placeholder="e.g. MacBook Pro"
              autoFocus
            />
          </Field>
        </div>
      </Dialog>

      <ConfirmDialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        onConfirm={confirmRemove}
        title={`Remove "${removing?.name ?? ''}"?`}
        confirmLabel="Remove"
        danger
        loading={busy === 'rm-passkey'}
      >
        You will no longer be able to sign in with this passkey.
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
