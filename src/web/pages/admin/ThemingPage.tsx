import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Palette, RotateCcw } from 'lucide-react';
import {
  ACCENT_PRESETS,
  accentCssVariables,
  DEFAULT_ACCENT_COLOR,
  deriveAccentPalette,
  isValidAccentColor,
  normalizeAccentColor,
  pickForeground,
} from '../../../shared/theme';
import { get, patch } from '../../lib/api';
import { useAction, useInvalidate } from '../../lib/hooks';
import { applyAccentColor, useIsDark } from '../../lib/theme';
import { cn } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import { Field, Input, Switch } from '../../components/ui/form';
import { Badge, Card, CardHeader, PageHeader, PageSpinner } from '../../components/ui/misc';
import { LogoMark } from '../../components/Logo';

interface ThemingSettingsData {
  instanceName: string;
  logoUrl: string | null;
  faviconUrl: string | null;
  accentColor: string;
}

type BrandingFields = Omit<ThemingSettingsData, 'accentColor'>;

export function ThemingPage() {
  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="Theming" description="Instance branding, custom logo, favicon and accent color." />
      <BrandingCard />
      <AccentColorCard />
    </div>
  );
}

function BrandingCard() {
  const q = useQuery({ queryKey: ['admin', 'settings'], queryFn: () => get<ThemingSettingsData>('/admin/settings') });
  const [s, setS] = useState<BrandingFields | null>(null);
  const { run, busy } = useAction();
  const invalidate = useInvalidate();

  const dataInstanceName = q.data?.instanceName;
  const dataLogoUrl = q.data?.logoUrl;
  const dataFaviconUrl = q.data?.faviconUrl;

  useEffect(() => {
    if (dataInstanceName !== undefined) {
      setS({
        instanceName: dataInstanceName,
        logoUrl: dataLogoUrl ?? null,
        faviconUrl: dataFaviconUrl ?? null,
      });
    }
  }, [dataInstanceName, dataLogoUrl, dataFaviconUrl]);

  if (!s) return <PageSpinner />;
  const set = <K extends keyof BrandingFields>(k: K, v: BrandingFields[K]) => setS({ ...s, [k]: v });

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

function swatchCheckColor(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  return pickForeground([(n >> 16) & 255, (n >> 8) & 255, n & 255]);
}

function AccentColorCard() {
  const q = useQuery({ queryKey: ['admin', 'settings'], queryFn: () => get<ThemingSettingsData>('/admin/settings') });
  const isDark = useIsDark();
  const [accent, setAccent] = useState<string>('');
  const [hexInput, setHexInput] = useState<string>('');
  const [previewOn, setPreviewOn] = useState(true);
  const { run, busy } = useAction();
  const invalidate = useInvalidate();

  const dataAccentColor = q.data?.accentColor;

  useEffect(() => {
    if (dataAccentColor !== undefined) {
      const normalized = normalizeAccentColor(dataAccentColor) ?? '';
      setAccent(normalized);
      setHexInput(normalized);
    }
  }, [dataAccentColor]);

  const trimmed = hexInput.trim();
  const hexError = trimmed !== '' && !isValidAccentColor(trimmed) ? 'Use a 6-digit hex color like #4f46e5.' : undefined;
  const effectiveHex = accent || DEFAULT_ACCENT_COLOR;

  const previewStyle = useMemo<CSSProperties | undefined>(() => {
    if (!accent) return undefined;
    const palette = deriveAccentPalette(accent);
    const shades = isDark ? palette.dark : palette.light;
    return accentCssVariables(shades) as unknown as CSSProperties;
  }, [accent, isDark]);

  if (!q.data) return null;

  const pickPreset = (hex: string) => {
    const normalized = hex.toLowerCase();
    if (normalized === DEFAULT_ACCENT_COLOR) {
      setAccent('');
      setHexInput('');
      return;
    }
    setAccent(normalized);
    setHexInput(normalized);
  };

  const onHexChange = (value: string) => {
    setHexInput(value);
    const t = value.trim();
    if (t === '') {
      setAccent('');
    } else if (isValidAccentColor(t)) {
      setAccent(t.toLowerCase());
    }
  };

  const resetToDefault = () => {
    setAccent('');
    setHexInput('');
  };

  const isDefault = accent === '' && trimmed === '';

  return (
    <Card>
      <CardHeader
        icon={<Palette />}
        title="Accent color"
        description="Buttons, links, selection highlights and focus rings across light and dark themes."
        action={
          <Button size="xs" variant="ghost" icon={<RotateCcw className="h-3.5 w-3.5" />} disabled={isDefault} onClick={resetToDefault}>
            Reset to default
          </Button>
        }
      />
      <div className="flex flex-col gap-5 px-5 pt-4.5 pb-5">
        <div className="grid gap-5 sm:grid-cols-[16rem_1fr] sm:items-start">
          <Field label="Custom color" error={hexError} hint={!hexError ? (accent ? 'Custom shade applied in both light and dark modes.' : 'Using the built-in OpenInbox indigo.') : undefined}>
            <div className="flex items-center gap-2.5">
              <label
                className="relative flex h-9 w-11 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-lg border border-border bg-surface p-0.5 transition-colors hover:border-border-strong focus-within:border-primary focus-within:ring-3 focus-within:ring-[var(--ring)]"
                title="Pick accent color"
              >
                <input
                  type="color"
                  aria-label="Pick accent color"
                  value={effectiveHex}
                  onChange={(e) => {
                    const next = e.target.value.toLowerCase();
                    setAccent(next);
                    setHexInput(next);
                  }}
                  className="h-full w-full cursor-pointer border-0 bg-transparent p-0"
                />
              </label>
              <Input
                aria-label="Accent color hex"
                value={hexInput}
                onChange={(e) => onHexChange(e.target.value)}
                placeholder={DEFAULT_ACCENT_COLOR}
                maxLength={7}
                className="flex-1 font-mono"
              />
            </div>
          </Field>
          <Field label="Quick picks">
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              {ACCENT_PRESETS.map((preset) => {
                const isSelected = preset.hex === DEFAULT_ACCENT_COLOR ? accent === '' || accent === preset.hex : accent === preset.hex;
                return (
                  <button
                    key={preset.hex}
                    type="button"
                    title={preset.name}
                    aria-label={preset.name}
                    aria-pressed={isSelected}
                    onClick={() => pickPreset(preset.hex)}
                    className={cn(
                      'grid h-8 w-8 place-items-center rounded-full border transition-transform hover:scale-105',
                      isSelected ? 'border-fg ring-2 ring-fg/25 ring-offset-2 ring-offset-surface' : 'border-black/10 dark:border-white/15',
                    )}
                    style={{ backgroundColor: preset.hex }}
                  >
                    {isSelected && <Check className="h-3.5 w-3.5" style={{ color: swatchCheckColor(preset.hex) }} strokeWidth={3} />}
                  </button>
                );
              })}
            </div>
          </Field>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-fg">Live preview</span>
            <span className="text-xs text-faint">Reflects your selection before saving ({isDark ? 'dark' : 'light'} mode)</span>
          </div>
          <div
            style={previewStyle}
            className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-bg p-3.5"
          >
            <Button variant="primary" size="sm">
              Compose
            </Button>
            <div className="flex items-center gap-2 rounded-[10px] border border-primary bg-primary-soft px-3 py-1.5 text-[12.5px] font-medium text-primary-text">
              <span className="h-3.5 w-3.5 shrink-0 rounded-full border-[4.5px] border-primary" />
              Selected
            </div>
            <div className="flex items-center gap-2">
              <Switch checked={previewOn} onChange={setPreviewOn} label="Preview toggle" />
              <span className="text-[12.5px] text-muted">{previewOn ? 'On' : 'Off'}</span>
            </div>
            <div className="flex h-8 items-center rounded-lg border border-primary bg-surface px-2.5 text-[12.5px] text-muted ring-3 ring-[var(--ring)]">
              Focused field
            </div>
            <Badge tone="primary" pill>
              3 unread
            </Badge>
          </div>
        </div>
      </div>
      <div className="flex justify-end border-t border-border px-5 py-3">
        <Button
          variant="primary"
          size="sm"
          disabled={!!hexError}
          loading={busy === 'accent'}
          onClick={() =>
            run(
              'accent',
              async () => {
                const next = trimmed === '' ? '' : trimmed.toLowerCase();
                await patch('/admin/settings', { accentColor: next });
                applyAccentColor(next);
                await invalidate(['admin', 'settings'], ['session']);
              },
              'Accent color saved',
            )
          }
        >
          Save changes
        </Button>
      </div>
    </Card>
  );
}
