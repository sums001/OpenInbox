import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Palette } from 'lucide-react';
import { get, patch } from '../../lib/api';
import { useAction, useInvalidate } from '../../lib/hooks';
import { Button } from '../../components/ui/button';
import { Field, Input } from '../../components/ui/form';
import { Card, CardHeader, PageHeader, PageSpinner } from '../../components/ui/misc';
import { LogoMark } from '../../components/Logo';

interface BrandingSettingsData {
  instanceName: string;
  logoUrl: string | null;
  faviconUrl: string | null;
}

export function ThemingPage() {
  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="Theming" description="Instance branding, custom logo and favicon." />
      <BrandingCard />
    </div>
  );
}

function BrandingCard() {
  const q = useQuery({ queryKey: ['admin', 'settings'], queryFn: () => get<BrandingSettingsData>('/admin/settings') });
  const [s, setS] = useState<BrandingSettingsData | null>(null);
  const { run, busy } = useAction();
  const invalidate = useInvalidate();

  useEffect(() => {
    if (q.data) {
      setS({
        instanceName: q.data.instanceName,
        logoUrl: q.data.logoUrl,
        faviconUrl: q.data.faviconUrl,
      });
    }
  }, [q.data?.instanceName, q.data?.logoUrl, q.data?.faviconUrl]);

  if (!s) return <PageSpinner />;
  const set = <K extends keyof BrandingSettingsData>(k: K, v: BrandingSettingsData[K]) => setS({ ...s, [k]: v });

  return (
    <Card>
      <CardHeader icon={<Palette />} title="Branding" description="Shown across the sign-in screen, header and browser tabs." />
      <div className="grid gap-x-6 gap-y-4.5 px-5 pt-4.5 pb-5 md:grid-cols-2">
        <Field label="Instance name" hint="Shown in the header and on the sign-in page." className="md:col-span-2">
          <Input value={s.instanceName} onChange={(e) => set('instanceName', e.target.value)} />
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
                await patch('/admin/settings', {
                  instanceName: s.instanceName,
                  logoUrl: s.logoUrl?.trim() || null,
                  faviconUrl: s.faviconUrl?.trim() || null,
                });
                await invalidate(['admin', 'settings'], ['session']);
              },
              'Branding saved',
            )
          }
        >
          Save changes
        </Button>
      </div>
    </Card>
  );
}
