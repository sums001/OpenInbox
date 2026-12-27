import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { browserSupportsWebAuthn, startAuthentication, type PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { Fingerprint } from 'lucide-react';
import { post, errorText } from '../../lib/api';
import { useRefreshSession, useSession } from '../../lib/session';
import { Button } from '../../components/ui/button';
import { Field, Input, PasswordInput } from '../../components/ui/form';
import { Alert } from '../../components/ui/misc';
import { AuthLayout } from './AuthLayout';

export function LoginPage() {
  const { data: session } = useSession();
  const refresh = useRefreshSession();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'password' | 'passkey' | null>(null);

  const finishRedirect = async () => {
    await refresh();
    const next = params.get('next');
    navigate(next && next.startsWith('/') && !next.startsWith('//') ? next : '/', { replace: true });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('password');
    setError('');
    try {
      await post('/auth/login', { email, password });
      await finishRedirect();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const signInWithPasskey = async () => {
    if (!browserSupportsWebAuthn()) {
      setError('This browser does not support passkeys.');
      return;
    }
    setBusy('passkey');
    setError('');
    try {
      const { challengeId, options } = await post<{
        challengeId: string;
        options: PublicKeyCredentialRequestOptionsJSON;
      }>('/auth/passkey/options', { email: email.trim() || undefined });
      const credential = await startAuthentication({ optionsJSON: options });
      await post('/auth/passkey/verify', { challengeId, credential });
      await finishRedirect();
    } catch (err) {
      if (err instanceof Error && err.name === 'NotAllowedError') {
        setError('Passkey sign-in was cancelled or no passkey was available.');
      } else {
        setError(errorText(err));
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <AuthLayout title={`Sign in to ${session?.instanceName ?? 'OpenInbox'}`} footer={<Link to="/recover" className="hover:text-fg">Owner locked out?</Link>}>
      <form onSubmit={submit} className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        <Field label="Email" id="email">
          <Input id="email" type="email" autoComplete="username webauthn" autoFocus required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@yourdomain.com" />
        </Field>
        <Field label="Password" id="password">
          <PasswordInput id="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Button type="submit" variant="primary" className="w-full justify-center" size="lg" loading={busy === 'password'} disabled={busy !== null}>
          Sign in
        </Button>
      </form>
      <div className="relative my-4 flex items-center">
        <div className="flex-1 border-t border-border" />
        <span className="px-3 text-xs text-muted">or</span>
        <div className="flex-1 border-t border-border" />
      </div>
      <Button
        type="button"
        variant="secondary"
        className="w-full justify-center"
        size="lg"
        icon={<Fingerprint className="h-4 w-4" />}
        loading={busy === 'passkey'}
        disabled={busy !== null}
        onClick={signInWithPasskey}
      >
        Sign in with Passkey
      </Button>
    </AuthLayout>
  );
}
