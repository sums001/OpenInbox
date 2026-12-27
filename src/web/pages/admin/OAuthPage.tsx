import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronUp, KeyRound, Pencil, Plus, Shield, Trash } from 'lucide-react';
import { detectOAuthBrand, OAUTH_BRAND_LABELS, OAUTH_PRESETS, type OAuthPreset } from '../../../shared/oauth';
import { del, get, post, put, errorText } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import type { AdminOAuthProvider, AdminOAuthSettings } from '../../lib/types';
import { OAuthBrandIcon } from '../../components/OAuthBrandIcon';
import { Button } from '../../components/ui/button';
import { Field, Input, PasswordInput, Switch } from '../../components/ui/form';
import { Alert, Badge, Card, CardHeader, CopyButton, EmptyState, PageHeader, PageSpinner, StatusPill } from '../../components/ui/misc';
import { ConfirmDialog, Dialog, useToast } from '../../components/ui/overlay';

interface ProviderFormState {
  name: string;
  enabled: boolean;
  clientId: string;
  clientSecret: string;
  issuerUrl: string;
  authorizationUrl: string;
  tokenUrl: string;
  userinfoUrl: string;
  scopes: string;
}

const EMPTY_FORM: ProviderFormState = {
  name: '',
  enabled: true,
  clientId: '',
  clientSecret: '',
  issuerUrl: '',
  authorizationUrl: '',
  tokenUrl: '',
  userinfoUrl: '',
  scopes: 'openid profile email',
};

function toForm(p: AdminOAuthProvider): ProviderFormState {
  return {
    name: p.name,
    enabled: p.enabled,
    clientId: p.clientId,
    clientSecret: '',
    issuerUrl: p.issuerUrl ?? '',
    authorizationUrl: p.authorizationUrl ?? '',
    tokenUrl: p.tokenUrl ?? '',
    userinfoUrl: p.userinfoUrl ?? '',
    scopes: p.scopes,
  };
}

export function OAuthPage() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['admin', 'oauth'], queryFn: () => get<AdminOAuthSettings>('/admin/oauth') });
  const { run, busy } = useAction();

  const [editing, setEditing] = useState<AdminOAuthProvider | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [form, setForm] = useState<ProviderFormState>(EMPTY_FORM);
  const [showManual, setShowManual] = useState(false);
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<AdminOAuthProvider | null>(null);

  if (q.isLoading) return <PageSpinner />;
  const data = q.data;
  if (!data) {
    return <Alert tone="danger">Could not load OAuth settings.</Alert>;
  }

  const enabledCount = data.providers.filter((p) => p.enabled).length;
  const detectedBrand = detectOAuthBrand({
    name: form.name,
    issuerUrl: form.issuerUrl,
    authorizationUrl: form.authorizationUrl,
  });

  const openCreate = () => {
    setEditing(null);
    setForm(EMPTY_FORM);
    setShowManual(false);
    setFormError('');
    setDialogOpen(true);
  };

  const openEdit = (p: AdminOAuthProvider) => {
    setEditing(p);
    setForm(toForm(p));
    setShowManual(!!(p.authorizationUrl || p.tokenUrl || p.userinfoUrl));
    setFormError('');
    setDialogOpen(true);
  };

  const applyPreset = (preset: OAuthPreset) => {
    setForm((prev) => ({
      ...prev,
      name: preset.name,
      issuerUrl: preset.issuerUrl,
      authorizationUrl: preset.authorizationUrl,
      tokenUrl: preset.tokenUrl,
      userinfoUrl: preset.userinfoUrl,
      scopes: preset.scopes,
    }));
    setShowManual(preset.manual);
    setFormError('');
  };

  const submitForm = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFormError('');
    try {
      const payload = {
        name: form.name.trim(),
        enabled: form.enabled,
        clientId: form.clientId.trim(),
        ...(form.clientSecret.trim() ? { clientSecret: form.clientSecret.trim() } : {}),
        issuerUrl: form.issuerUrl.trim() || null,
        authorizationUrl: form.authorizationUrl.trim() || null,
        tokenUrl: form.tokenUrl.trim() || null,
        userinfoUrl: form.userinfoUrl.trim() || null,
        scopes: form.scopes.trim() || 'openid profile email',
      };
      if (editing) {
        await put(`/admin/oauth/providers/${editing.id}`, payload);
        toast.success('OAuth provider updated');
      } else {
        await post('/admin/oauth/providers', payload);
        toast.success('OAuth provider added');
      }
      setDialogOpen(false);
      await q.refetch();
    } catch (err) {
      setFormError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const toggleProvider = (p: AdminOAuthProvider, enabled: boolean) => {
    run(
      `toggle-${p.id}`,
      () =>
        put(`/admin/oauth/providers/${p.id}`, {
          name: p.name,
          enabled,
          clientId: p.clientId,
          issuerUrl: p.issuerUrl,
          authorizationUrl: p.authorizationUrl,
          tokenUrl: p.tokenUrl,
          userinfoUrl: p.userinfoUrl,
          scopes: p.scopes,
        }).then(() => q.refetch()),
      enabled ? `${p.name} enabled` : `${p.name} disabled`,
    );
  };

  const confirmDelete = () => {
    if (!deleting) return;
    run(
      'delete-provider',
      () =>
        del(`/admin/oauth/providers/${deleting.id}`).then(async () => {
          setDeleting(null);
          await q.refetch();
        }),
      'OAuth provider deleted',
    );
  };

  const toggleOAuthOnly = (enabled: boolean) => {
    run(
      'oauth-policy',
      () => post('/admin/oauth/policy', { enabled }).then(() => q.refetch()),
      enabled ? 'OAuth-only login enforced' : 'OAuth-only login turned off',
    );
  };

  const canEnablePolicy = enabledCount > 0 && data.adminLinked;

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="OAuth"
        description="Configure OAuth 2.0 / OIDC providers so users can link external accounts and sign in with SSO."
        actions={
          <Button variant="primary" icon={<Plus className="h-[15px] w-[15px]" />} onClick={openCreate}>
            Add provider
          </Button>
        }
      />

      <Card>
        <CardHeader
          icon={<KeyRound />}
          title="Callback URL"
          description="Register this redirect URI in your OAuth or OIDC provider application settings."
        />
        <div className="flex flex-wrap items-center gap-3 px-5 py-4">
          <code className="min-w-0 flex-1 truncate rounded-lg border border-border bg-surface-2 px-3 py-2 font-mono text-[12.5px] text-fg">
            {data.callbackUrl}
          </code>
          <CopyButton text={data.callbackUrl} label="Copy URL" />
        </div>
      </Card>

      <Card>
        <CardHeader
          icon={<KeyRound />}
          title="OAuth providers"
          description="Users can link any enabled provider under Account → Security."
        />
        {data.providers.length === 0 ? (
          <EmptyState
            icon={<KeyRound />}
            title="No OAuth providers configured"
            action={
              <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                Add provider
              </Button>
            }
          >
            Add Google, GitHub, Microsoft, Keycloak, Authentik, or any OpenID Connect provider.
          </EmptyState>
        ) : (
          <div className="divide-y divide-border">
            {data.providers.map((p) => {
              const lockedLast = data.oauthOnly && p.enabled && enabledCount <= 1;
              return (
                <div key={p.id} className="flex flex-wrap items-center gap-3 px-5 py-3.5">
                  <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-border bg-surface-2">
                    <OAuthBrandIcon brand={p.brand} className="h-5 w-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-fg">{p.name}</span>
                      {p.brand !== 'generic' && <Badge tone="neutral" size="sm">{OAUTH_BRAND_LABELS[p.brand]}</Badge>}
                      <StatusPill tone={p.enabled ? 'success' : 'neutral'}>{p.enabled ? 'Enabled' : 'Disabled'}</StatusPill>
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted">
                      {p.issuerUrl || p.authorizationUrl} · {p.linkedAccounts} linked {p.linkedAccounts === 1 ? 'account' : 'accounts'}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch
                      checked={p.enabled}
                      disabled={lockedLast || busy === `toggle-${p.id}`}
                      onChange={(next) => toggleProvider(p, next)}
                      label={`Enable ${p.name}`}
                    />
                    <Button size="xs" variant="ghost" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => openEdit(p)}>
                      Edit
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      icon={<Trash className="h-3.5 w-3.5" />}
                      disabled={lockedLast}
                      title={lockedLast ? 'Turn off "Enforce OAuth-only login" before deleting the last enabled provider.' : undefined}
                      onClick={() => setDeleting(p)}
                    >
                      Delete
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <Card>
        <CardHeader
          icon={<Shield />}
          title="Enforce OAuth-only login"
          description="Hide the password form on the sign-in page and reject password login for all users."
          action={
            <Switch
              checked={data.oauthOnly}
              disabled={(!data.oauthOnly && !canEnablePolicy) || busy === 'oauth-policy'}
              onChange={toggleOAuthOnly}
              label="Enforce OAuth-only login"
            />
          }
        />
        <div className="space-y-3 px-5 py-4">
          {enabledCount === 0 && (
            <Alert tone="warning">Add and enable at least one OAuth provider before enforcing OAuth-only login.</Alert>
          )}
          {enabledCount > 0 && !data.adminLinked && !data.oauthOnly && (
            <Alert
              tone="warning"
              title="Link your own account first"
              action={
                <Link to="/settings/security" className="text-xs font-medium text-primary-text hover:underline whitespace-nowrap">
                  Open Security →
                </Link>
              }
            >
              Link your admin account to an enabled OAuth provider so you don&apos;t lock yourself out when enforcing OAuth-only login.
            </Alert>
          )}
          {data.oauthOnly && (
            <Alert tone="warning">
              Password sign-in is disabled instance-wide. Users without a linked OAuth account cannot sign in until this is turned off. Owner recovery via <code>ENCRYPTION_KEY</code> at <code>/recover</code> remains available.
            </Alert>
          )}
          {!data.oauthOnly && canEnablePolicy && (
            <p className="text-xs text-muted">
              Make sure every user who needs access has already linked an OAuth account before enabling this setting.
            </p>
          )}
        </div>
      </Card>

      <Dialog
        open={dialogOpen}
        onClose={() => !saving && setDialogOpen(false)}
        title={editing ? `Edit ${editing.name}` : 'Add OAuth provider'}
        description="Configure an OpenID Connect issuer or manual OAuth 2.0 endpoints."
        size="lg"
        footer={
          <>
            <Button disabled={saving} onClick={() => setDialogOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" form="oauth-provider-form" variant="primary" loading={saving}>
              {editing ? 'Save changes' : 'Add provider'}
            </Button>
          </>
        }
      >
        <form id="oauth-provider-form" onSubmit={submitForm} className="space-y-4">
          {formError && <Alert tone="danger">{formError}</Alert>}

          {!editing && (
            <div className="space-y-1.5">
              <div className="text-[12.5px] font-medium text-fg">Quick presets</div>
              <div className="flex flex-wrap gap-1.5">
                {OAUTH_PRESETS.map((preset) => (
                  <button
                    key={preset.brand}
                    type="button"
                    onClick={() => applyPreset(preset)}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-fg transition-colors hover:bg-surface-2"
                  >
                    <OAuthBrandIcon brand={preset.brand} className="h-3.5 w-3.5" />
                    {preset.name}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2 text-xs text-muted">
            <OAuthBrandIcon brand={detectedBrand} className="h-4 w-4 text-fg" />
            <span>
              Detected button style:{' '}
              <strong className="font-medium text-fg">
                {detectedBrand !== 'generic'
                  ? `Sign in with ${OAUTH_BRAND_LABELS[detectedBrand]}`
                  : form.name.trim()
                    ? `Sign in with ${form.name.trim()}`
                    : 'Sign in with OAuth'}
              </strong>
            </span>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Provider name" id="oauth-name">
              <Input
                id="oauth-name"
                required
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="Google"
              />
            </Field>
            <Field label="Scopes" id="oauth-scopes">
              <Input
                id="oauth-scopes"
                value={form.scopes}
                onChange={(e) => setForm({ ...form, scopes: e.target.value })}
                placeholder="openid profile email"
              />
            </Field>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Client ID" id="oauth-client-id">
              <Input
                id="oauth-client-id"
                required
                value={form.clientId}
                onChange={(e) => setForm({ ...form, clientId: e.target.value })}
                placeholder="client-id"
              />
            </Field>
            <Field
              label="Client Secret"
              id="oauth-client-secret"
              hint={editing ? 'Leave blank to keep the saved secret.' : 'Stored encrypted with ENCRYPTION_KEY.'}
            >
              <PasswordInput
                id="oauth-client-secret"
                required={!editing}
                value={form.clientSecret}
                onChange={(e) => setForm({ ...form, clientSecret: e.target.value })}
                placeholder={editing ? '••••••••••••' : 'Enter client secret'}
              />
            </Field>
          </div>

          <Field
            label="OIDC Issuer URL"
            id="oauth-issuer"
            hint="Optional if you enter manual endpoints below. Discovers endpoints via /.well-known/openid-configuration."
          >
            <Input
              id="oauth-issuer"
              value={form.issuerUrl}
              onChange={(e) => setForm({ ...form, issuerUrl: e.target.value })}
              placeholder="https://accounts.google.com"
            />
          </Field>

          <div className="rounded-lg border border-border">
            <button
              type="button"
              onClick={() => setShowManual((v) => !v)}
              className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-[13px] font-medium text-fg hover:bg-surface-2"
            >
              <span>Manual endpoints (non-OIDC providers like GitHub or Discord)</span>
              {showManual ? <ChevronUp className="h-4 w-4 text-muted" /> : <ChevronDown className="h-4 w-4 text-muted" />}
            </button>
            {showManual && (
              <div className="space-y-3 border-t border-border p-3.5">
                <Field label="Authorization URL" id="oauth-auth-url">
                  <Input
                    id="oauth-auth-url"
                    value={form.authorizationUrl}
                    onChange={(e) => setForm({ ...form, authorizationUrl: e.target.value })}
                    placeholder="https://github.com/login/oauth/authorize"
                  />
                </Field>
                <Field label="Token URL" id="oauth-token-url">
                  <Input
                    id="oauth-token-url"
                    value={form.tokenUrl}
                    onChange={(e) => setForm({ ...form, tokenUrl: e.target.value })}
                    placeholder="https://github.com/login/oauth/access_token"
                  />
                </Field>
                <Field label="UserInfo URL" id="oauth-userinfo-url">
                  <Input
                    id="oauth-userinfo-url"
                    value={form.userinfoUrl}
                    onChange={(e) => setForm({ ...form, userinfoUrl: e.target.value })}
                    placeholder="https://api.github.com/user"
                  />
                </Field>
              </div>
            )}
          </div>

          <div className="flex items-center justify-between rounded-lg bg-surface-2 px-3.5 py-2.5">
            <div>
              <div className="text-[13px] font-medium text-fg">Enabled</div>
              <div className="text-xs text-muted">Allow users to link and sign in with this provider.</div>
            </div>
            <Switch
              checked={form.enabled}
              onChange={(enabled) => setForm({ ...form, enabled })}
              label="Enabled"
            />
          </div>
        </form>
      </Dialog>

      <ConfirmDialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        onConfirm={confirmDelete}
        title={`Delete "${deleting?.name ?? ''}"?`}
        confirmLabel="Delete"
        danger
        loading={busy === 'delete-provider'}
      >
        This removes the provider and unlinks all {deleting?.linkedAccounts ?? 0} associated user account{(deleting?.linkedAccounts ?? 0) === 1 ? '' : 's'}.
      </ConfirmDialog>
    </div>
  );
}
