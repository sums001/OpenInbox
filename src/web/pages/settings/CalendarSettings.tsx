import { useMemo, useRef, useState } from 'react';
import { Link, Navigate } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { Calendar, Download, FileUp, KeyRound, RefreshCw, Trash, Upload } from 'lucide-react';
import { parseIcsCalendar, type ParsedIcsCalendar } from '../../../shared/ics';
import { errorText, patch, post } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { useRefreshSession, useSession, useUser } from '../../lib/session';
import { cn, downloadBlob } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import { Field, Input, SegmentedControl, Select } from '../../components/ui/form';
import { Alert, Card, CardHeader, CopyButton, PageHeader, PageSpinner } from '../../components/ui/misc';
import { ConfirmDialog, useToast } from '../../components/ui/overlay';
import { useCalendars, useImportIcs } from '../calendar/data';
import { formatTimeRange, type TimeFormat } from '../calendar/date-utils';
import { normalizeHexColor } from '../calendar/types';

export type CalendarSection = 'general' | 'import-export';

const MAX_IMPORT_BYTES = 2 * 1024 * 1024; // 2 MB

export function CalendarSettings({ section }: { section: CalendarSection }) {
  const user = useUser();
  const enabled = user?.calendarEnabled === true;

  if (section === 'import-export') {
    if (!enabled) return <Navigate to="/settings/calendar" replace />;
    return <CalendarImportExportSection />;
  }
  return <CalendarGeneralSection />;
}

function CalendarGeneralSection() {
  const user = useUser();
  const refresh = useRefreshSession();
  const qc = useQueryClient();
  const { run, busy } = useAction();
  const [confirmDisable, setConfirmDisable] = useState(false);

  const enabled = user?.calendarEnabled === true;
  const weekStart: 'monday' | 'sunday' = user?.calendarWeekStart === 'sunday' ? 'sunday' : 'monday';
  const timeFormat: TimeFormat = user?.calendarTimeFormat === '12h' ? '12h' : '24h';

  return (
    <div className="space-y-6">
      <PageHeader title="General" description="Display preferences and Calendar data for your account." />
      {!enabled ? (
        <Card>
          <CardHeader
            icon={<Calendar />}
            title="Calendar is disabled"
            description="No calendars, events, shares, or .ics subscriptions are stored for your account."
          />
          <div className="flex flex-wrap items-center justify-between gap-4 p-5">
            <p className="max-w-lg text-[13px] text-muted">
              Enable Calendar anytime to create a fresh Personal calendar and show the Calendar tab in navigation.
            </p>
            <Button
              variant="primary"
              loading={busy === 'enable'}
              onClick={() =>
                run(
                  'enable',
                  async () => {
                    await post('/calendar/enable');
                    await refresh();
                  },
                  'Calendar enabled',
                )
              }
            >
              Enable Calendar
            </Button>
          </div>
        </Card>
      ) : (
        <>
          <Card>
            <CardHeader title="Display preferences" description="Applied across Month view, Week view, Day view, Agenda, and the mini calendar." />
            <div className="space-y-5 p-5">
              <Field label="Start week on">
                <SegmentedControl
                  value={weekStart}
                  onChange={(next) => {
                    if (next === weekStart || busy) return;
                    run(
                      'week-start',
                      async () => {
                        await patch('/calendar/preferences', { weekStart: next });
                        await refresh();
                      },
                      'Week start updated',
                    );
                  }}
                  options={[
                    { value: 'monday', label: 'Monday' },
                    { value: 'sunday', label: 'Sunday' },
                  ]}
                />
              </Field>
              <Field label="Time format">
                <SegmentedControl
                  value={timeFormat}
                  onChange={(next) => {
                    if (next === timeFormat || busy) return;
                    run(
                      'time-format',
                      async () => {
                        await patch('/calendar/preferences', { timeFormat: next });
                        await refresh();
                      },
                      'Time format updated',
                    );
                  }}
                  options={[
                    { value: '24h', label: '24-hour (14:00)' },
                    { value: '12h', label: '12-hour (2:00 PM)' },
                  ]}
                />
              </Field>
            </div>
          </Card>

          <Card>
            <CardHeader
              icon={<RefreshCw />}
              title="CalDAV sync"
              description="Sync your OpenInbox calendars with Apple Calendar (macOS/iOS), Thunderbird, DAVx⁵, and other CalDAV clients."
            />
            <div className="space-y-4 p-5">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Server URL">
                  <div className="flex items-center gap-2">
                    <Input readOnly value={`${window.location.origin}/caldav/`} onFocus={(e) => e.currentTarget.select()} className="font-mono text-xs" />
                    <CopyButton text={`${window.location.origin}/caldav/`} label="Copy" className="h-9 shrink-0 border border-border bg-surface" />
                  </div>
                </Field>
                <Field label="Username (email)">
                  <div className="flex items-center gap-2">
                    <Input readOnly value={user?.email ?? ''} onFocus={(e) => e.currentTarget.select()} className="text-xs" />
                    <CopyButton text={user?.email ?? ''} label="Copy" className="h-9 shrink-0 border border-border bg-surface" />
                  </div>
                </Field>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface-2/60 px-3.5 py-2.5 text-[12.5px]">
                <div className="flex items-center gap-2 text-muted">
                  <KeyRound className="h-4 w-4 shrink-0 text-faint" />
                  <span>
                    <strong className="font-medium text-fg">Password:</strong> use an API key created in <strong className="font-medium text-fg">Account → API keys</strong>.
                  </span>
                </div>
                <Link to="/settings/api-keys" className="text-xs font-medium text-primary-text hover:underline">
                  Manage API keys →
                </Link>
              </div>
              <p className="text-xs leading-relaxed text-muted">
                <strong className="font-medium text-fg">Apple Calendar / iOS:</strong> Add Account → Other → Add CalDAV Account → Manual (or Advanced), then enter the Server URL above, your email as Username, and an OpenInbox API key as Password.
              </p>
            </div>
          </Card>

          <Card>
            <CardHeader
              title="Disable Calendar"
              description="Remove the Calendar tab from your navigation and permanently erase all of your calendar data."
            />
            <div className="flex flex-wrap items-center justify-between gap-4 p-5">
              <p className="max-w-lg text-[13px] text-muted">
                Disabling Calendar permanently deletes all of your calendars, events, shared calendar access, and external .ics subscriptions from the database.
              </p>
              <Button variant="danger" onClick={() => setConfirmDisable(true)}>
                Disable Calendar
              </Button>
            </div>
          </Card>

          <ConfirmDialog
            open={confirmDisable}
            onClose={() => setConfirmDisable(false)}
            danger
            icon={<Trash />}
            title="Disable Calendar and delete all data?"
            confirmLabel="Disable & delete data"
            loading={busy === 'disable'}
            onConfirm={() =>
              run(
                'disable',
                async () => {
                  await post('/calendar/disable');
                  qc.removeQueries({ queryKey: ['calendar'] });
                  await refresh();
                  setConfirmDisable(false);
                },
                'Calendar disabled',
              )
            }
          >
            Disabling Calendar will permanently delete all of your calendars, events, shared calendar access, and .ics subscriptions from the database. This cannot be undone.
          </ConfirmDialog>
        </>
      )}
    </div>
  );
}

function CalendarImportExportSection() {
  const { data: session } = useSession();
  const timeFormat: TimeFormat = session?.user?.calendarTimeFormat === '12h' ? '12h' : '24h';
  const calendarsQuery = useCalendars(true);
  const calendars = useMemo(() => calendarsQuery.data?.calendars ?? [], [calendarsQuery.data]);
  const writable = useMemo(() => calendars.filter((c) => c.isOwner || c.permission === 'write'), [calendars]);

  const inputRef = useRef<HTMLInputElement>(null);
  const importIcs = useImportIcs();
  const toast = useToast();

  const [dragging, setDragging] = useState(false);
  const [fileName, setFileName] = useState('');
  const [rawIcs, setRawIcs] = useState('');
  const [parsed, setParsed] = useState<ParsedIcsCalendar | null>(null);
  const [error, setError] = useState('');

  const defaultWritableId = writable.find((c) => c.isDefault)?.id ?? writable[0]?.id ?? 0;
  const [importCalId, setImportCalId] = useState<number>(defaultWritableId);
  const effectiveImportId = writable.some((c) => c.id === importCalId) ? importCalId : defaultWritableId;
  const selectedImportCal = writable.find((c) => c.id === effectiveImportId);

  const defaultExportId = calendars.find((c) => c.isDefault)?.id ?? calendars[0]?.id ?? 0;
  const [exportCalId, setExportCalId] = useState<number>(defaultExportId);
  const effectiveExportId = calendars.some((c) => c.id === exportCalId) ? exportCalId : defaultExportId;
  const selectedExportCal = calendars.find((c) => c.id === effectiveExportId);
  const [exporting, setExporting] = useState(false);

  const resetImport = () => {
    setFileName('');
    setRawIcs('');
    setParsed(null);
    setError('');
    setDragging(false);
  };

  const loadFile = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    setParsed(null);
    setRawIcs('');
    setFileName(file.name);
    if (file.size > MAX_IMPORT_BYTES) {
      setError('This file is larger than 2 MB. Split it into smaller .ics files and try again.');
      return;
    }
    try {
      const text = await file.text();
      if (!/BEGIN:VCALENDAR/i.test(text)) {
        setError('This file does not appear to be a valid iCalendar (.ics) file.');
        return;
      }
      const result = parseIcsCalendar(text);
      if (result.events.length === 0) {
        setError('No events (VEVENT entries) were found in this file.');
        return;
      }
      setRawIcs(text);
      setParsed(result);
    } catch {
      setError('Could not read this .ics file.');
    }
  };

  const handleImport = () => {
    if (!effectiveImportId || !rawIcs) return;
    importIcs.mutate({ calendarId: effectiveImportId, ics: rawIcs }, { onSuccess: resetImport });
  };

  const handleExport = async () => {
    if (!selectedExportCal) return;
    setExporting(true);
    try {
      const res = await fetch(`/api/calendar/calendars/${selectedExportCal.id}/export`, {
        credentials: 'same-origin',
      });
      if (!res.ok) {
        const msg = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        throw new Error(msg?.error?.message ?? `Export failed (HTTP ${res.status})`);
      }
      const blob = await res.blob();
      const slug = selectedExportCal.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'calendar';
      downloadBlob(blob, `${slug}.ics`);
      toast.success(`Exported ${selectedExportCal.name}`);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setExporting(false);
    }
  };

  if (calendarsQuery.isLoading) return <PageSpinner />;
  const previewEvents = parsed?.events.filter((e) => e.recurrenceIdMs == null).slice(0, 4) ?? [];
  const totalCount = parsed?.events.length ?? 0;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Import & export"
        description="Import events from an .ics file or download any of your owned or shared calendars as an .ics file."
      />

      <Card>
        <CardHeader
          icon={<FileUp />}
          title="Import .ics file"
          description="Upload an iCalendar (.ics) file up to 2 MB. Re-importing the same events updates them in place instead of creating duplicates."
        />
        <div className="space-y-4 p-5">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              loadFile(e.dataTransfer.files?.[0]);
            }}
            onClick={() => inputRef.current?.click()}
            className={cn(
              'flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-4 py-7 text-center transition-colors',
              dragging ? 'border-primary bg-primary-soft/50' : 'border-border-strong bg-bg/60 hover:border-primary/60 hover:bg-surface-2/60',
            )}
          >
            <input
              ref={inputRef}
              type="file"
              accept=".ics,text/calendar"
              className="hidden"
              onChange={(e) => {
                loadFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <div className="grid h-10 w-10 place-items-center rounded-full bg-surface-2 text-muted">
              <Upload className="h-5 w-5" />
            </div>
            <p className="mt-2.5 text-[13px] font-medium text-fg">
              {fileName || 'Choose an .ics file or drag it here'}
            </p>
            <p className="mt-0.5 text-xs text-muted">iCalendar (.ics), up to 2 MB</p>
          </div>

          {error && <Alert tone="danger">{error}</Alert>}

          {parsed && (
            <div className="space-y-3 rounded-lg border border-border bg-bg/50 p-3.5">
              <div className="flex items-center justify-between gap-2 text-[13px]">
                <span className="font-semibold text-fg">
                  Found {totalCount} event{totalCount === 1 ? '' : 's'}
                  {parsed.calendarName ? ` in “${parsed.calendarName}”` : ''}
                </span>
                <button type="button" onClick={resetImport} className="text-xs font-medium text-primary-text hover:underline">
                  Choose another
                </button>
              </div>
              <ul className="space-y-1.5 text-xs text-muted">
                {previewEvents.map((ev, i) => (
                  <li key={`${ev.uid}-${i}`} className="flex items-center gap-2 truncate">
                    <Calendar className="h-3.5 w-3.5 shrink-0 text-faint" />
                    <span className="truncate font-medium text-fg">{ev.title}</span>
                    <span className="ml-auto shrink-0 tabular-nums text-faint">
                      {formatTimeRange(ev.startAt, ev.endAt, ev.allDay, timeFormat)}
                    </span>
                  </li>
                ))}
                {totalCount > previewEvents.length && (
                  <li className="pl-5 text-[11.5px] text-faint">…and {totalCount - previewEvents.length} more</li>
                )}
              </ul>
            </div>
          )}

          <div className="flex flex-wrap items-end gap-3">
            <Field label="Import into calendar" className="min-w-60 flex-1">
              <div className="flex items-center gap-2">
                {selectedImportCal && (
                  <span className="h-3 w-3 shrink-0 rounded-full" style={{ backgroundColor: normalizeHexColor(selectedImportCal.color) }} />
                )}
                <Select
                  value={effectiveImportId}
                  onChange={(e) => setImportCalId(Number(e.target.value))}
                  className="flex-1"
                  disabled={writable.length === 0}
                >
                  {writable.map((cal) => (
                    <option key={cal.id} value={cal.id}>
                      {cal.name}
                      {cal.isDefault ? ' (Default)' : ''}
                    </option>
                  ))}
                </Select>
              </div>
            </Field>
            <Button
              variant="primary"
              icon={<FileUp className="h-4 w-4" />}
              loading={importIcs.isPending}
              disabled={!parsed || !effectiveImportId}
              onClick={handleImport}
            >
              {parsed ? `Import ${totalCount} event${totalCount === 1 ? '' : 's'}` : 'Import events'}
            </Button>
          </div>
        </div>
      </Card>

      <Card>
        <CardHeader
          icon={<Download />}
          title="Export .ics file"
          description="Download an RFC 5545 .ics backup of any calendar you own or have access to."
        />
        <div className="flex flex-wrap items-end gap-3 p-5">
          <Field label="Calendar to export" className="min-w-60 flex-1">
            <div className="flex items-center gap-2">
              {selectedExportCal && (
                <span className="h-3 w-3 shrink-0 rounded-full" style={{ backgroundColor: normalizeHexColor(selectedExportCal.color) }} />
              )}
              <Select
                value={effectiveExportId}
                onChange={(e) => setExportCalId(Number(e.target.value))}
                className="flex-1"
                disabled={calendars.length === 0}
              >
                {calendars.map((cal) => (
                  <option key={cal.id} value={cal.id}>
                    {cal.name}
                    {!cal.isOwner ? ` (shared by ${cal.ownerEmail})` : cal.isDefault ? ' (Default)' : ''}
                  </option>
                ))}
              </Select>
            </div>
          </Field>
          <Button
            variant="secondary"
            icon={<Download className="h-4 w-4" />}
            loading={exporting}
            disabled={!selectedExportCal}
            onClick={handleExport}
          >
            Export .ics
          </Button>
        </div>
      </Card>
    </div>
  );
}
