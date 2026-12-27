import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { oauthSignInLabel } from '../../../shared/oauth';
import { get, post, errorText } from '../../lib/api';
import { useRefreshSession, useSession } from '../../lib/session';
import type { PublicOAuthConfig } from '../../lib/types';
import { OAuthBrandIcon } from '../../components/OAuthBrandIcon';
import { Button } from '../../components/ui/button';
import { Field, Input, PasswordInput } from '../../components/ui/form';
import { Alert } from '../../components/ui/misc';
import { AuthLayout } from './AuthLayout';

export function LoginPage() {
  const { data: session } = useSession();
  const refresh = useRefreshSession();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [busyProvider, setBusyProvider] = useState<number | null>(null);

  const oauthQuery = useQuery({
    queryKey: ['oauth-providers'],
    queryFn: () => get<PublicOAuthConfig>('/auth/oauth/providers'),
    staleTime: 60_000,
  });

  useEffect(() => {
    const oauthError = params.get('oauth_error');
    if (!oauthError) return;
    setError(oauthError);
    const next = new URLSearchParams(params);
    next.delete('oauth_error');
    setParams(next, { replace: true });
  }, [params, setParams]);

  const nextParam = params.get('next');
  const nextPath = nextParam && nextParam.startsWith('/') && !nextParam.startsWith('//') ? nextParam : '/';

  const providers = oauthQuery.data?.providers ?? [];
  const oauthOnly = !!oauthQuery.data?.oauthOnly && providers.length > 0;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await post('/auth/login', { email, password });
      await refresh();
      navigate(nextPath, { replace: true });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const signInWithOAuth = async (providerId: number) => {
    setBusyProvider(providerId);
    setError('');
    try {
      const { url } = await post<{ url: string }>(`/auth/oauth/${providerId}/start`, { next: nextPath });
      window.location.assign(url);
    } catch (err) {
      setError(errorText(err));
      setBusyProvider(null);
    }
  };

  const oauthButtons = providers.map((p) => (
    <Button
      key={p.id}
      type="button"
      variant="secondary"
      className="w-full justify-center"
      size="lg"
      icon={<OAuthBrandIcon brand={p.brand} className="h-4 w-4" />}
      loading={busyProvider === p.id}
      disabled={busy || busyProvider !== null}
      onClick={() => signInWithOAuth(p.id)}
    >
      {oauthSignInLabel(p)}
    </Button>
  ));

  return (
    <AuthLayout title={`Sign in to ${session?.instanceName ?? 'OpenInbox'}`} footer={<Link to="/recover" className="hover:text-fg">Owner locked out?</Link>}>
      {oauthOnly ? (
        <div className="space-y-4">
          {error && <Alert tone="danger">{error}</Alert>}
          <div className="space-y-2.5">{oauthButtons}</div>
        </div>
      ) : (
        <>
          <form onSubmit={submit} className="space-y-4">
            {error && <Alert tone="danger">{error}</Alert>}
            <Field label="Email" id="email">
              <Input id="email" type="email" autoComplete="username" autoFocus required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@yourdomain.com" />
            </Field>
            <Field label="Password" id="password">
              <PasswordInput id="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            <Button type="submit" variant="primary" className="w-full justify-center" size="lg" loading={busy} disabled={busyProvider !== null}>
              Sign in
            </Button>
          </form>
          {providers.length > 0 && (
            <>
              <div className="relative my-4 flex items-center">
                <div className="flex-1 border-t border-border" />
                <span className="px-3 text-xs text-muted">or</span>
                <div className="flex-1 border-t border-border" />
              </div>
              <div className="space-y-2.5">{oauthButtons}</div>
            </>
          )}
        </>
      )}
    </AuthLayout>
  );
}
