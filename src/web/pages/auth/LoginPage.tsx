import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { oauthSignInLabel } from '../../../shared/oauth';
import { get, post, errorText } from '../../lib/api';
import { listDate } from '../../lib/format';
import { useRefreshSession, useSession } from '../../lib/session';
import type { OAuthInviteInfo, PublicOAuthConfig } from '../../lib/types';
import { OAuthBrandIcon } from '../../components/OAuthBrandIcon';
import { Button } from '../../components/ui/button';
import { Field, Input, PasswordInput } from '../../components/ui/form';
import { Alert, Avatar, Spinner } from '../../components/ui/misc';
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

  const inviteToken = params.get('oauth_invite')?.trim() || '';

  const oauthQuery = useQuery({
    queryKey: ['oauth-providers'],
    queryFn: () => get<PublicOAuthConfig>('/auth/oauth/providers'),
    staleTime: 60_000,
    enabled: !inviteToken,
  });

  const inviteQuery = useQuery({
    queryKey: ['oauth-invite', inviteToken],
    queryFn: () => get<OAuthInviteInfo>(`/auth/oauth/invite/${encodeURIComponent(inviteToken)}`),
    enabled: !!inviteToken,
    retry: false,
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

  const signInWithOAuth = async (providerId: number, token?: string) => {
    setBusyProvider(providerId);
    setError('');
    try {
      const { url } = await post<{ url: string }>(`/auth/oauth/${providerId}/start`, {
        next: nextPath,
        ...(token ? { inviteToken: token } : {}),
      });
      window.location.assign(url);
    } catch (err) {
      setError(errorText(err));
      setBusyProvider(null);
    }
  };

  if (inviteToken) {
    if (inviteQuery.isLoading) {
      return (
        <AuthLayout title="Checking invite link…">
          <div className="flex justify-center py-6">
            <Spinner className="h-5 w-5" />
          </div>
        </AuthLayout>
      );
    }
    if (inviteQuery.error || !inviteQuery.data) {
      return (
        <AuthLayout title="Invite link unavailable">
          <div className="space-y-4">
            <Alert tone="danger">{inviteQuery.error ? errorText(inviteQuery.error) : 'This invite link is not valid.'}</Alert>
            <Button variant="secondary" className="w-full justify-center" onClick={() => navigate('/login', { replace: true })}>
              Back to sign in
            </Button>
          </div>
        </AuthLayout>
      );
    }
    const invite = inviteQuery.data;
    return (
      <AuthLayout title="Activate your account" subtitle="Choose an OAuth provider to link and finish setup.">
        <div className="space-y-4">
          {error && <Alert tone="danger">{error}</Alert>}
          <div className="flex items-center gap-3 rounded-xl border border-border bg-surface-2 px-3.5 py-3">
            <Avatar name={invite.displayName || invite.username} address={invite.username} size={36} />
            <div className="min-w-0 flex-1 leading-snug">
              <div className="truncate text-sm font-semibold text-fg">{invite.displayName || invite.username}</div>
              <div className="truncate text-xs text-muted">{invite.username}</div>
              <div className="mt-0.5 text-[11.5px] text-faint">Invite expires {listDate(invite.expiresAt)}</div>
            </div>
          </div>
          <div className="space-y-2.5">
            {invite.providers.map((p) => (
              <Button
                key={p.id}
                type="button"
                variant="secondary"
                className="w-full justify-center"
                size="lg"
                icon={<OAuthBrandIcon brand={p.brand} className="h-4 w-4" />}
                loading={busyProvider === p.id}
                disabled={busyProvider !== null}
                onClick={() => signInWithOAuth(p.id, inviteToken)}
              >
                {oauthSignInLabel(p)}
              </Button>
            ))}
          </div>
        </div>
      </AuthLayout>
    );
  }

  const providers = oauthQuery.data?.providers ?? [];
  const oauthOnly = !!oauthQuery.data?.oauthOnly && providers.length > 0;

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
