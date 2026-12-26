import { useMemo, useRef, useState } from 'react';
import { Calendar, FileUp, Upload } from 'lucide-react';
import { parseIcsCalendar, type ParsedIcsCalendar } from '../../../shared/ics';
import { cn } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import { Field, Select } from '../../components/ui/form';
import { Alert } from '../../components/ui/misc';
import { Dialog } from '../../components/ui/overlay';
import { formatTimeRange, type TimeFormat } from './date-utils';
import { useImportIcs } from './data';
import { normalizeHexColor, type CalendarRecord } from './types';

const MAX_BYTES = 2 * 1024 * 1024; // 2 MB

export function ImportIcsModal({
  open,
  calendars,
  timeFormat = '24h',
  onClose,
}: {
  open: boolean;
  calendars: CalendarRecord[];
  timeFormat?: TimeFormat;
  onClose: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const importIcs = useImportIcs();
  const [dragging, setDragging] = useState(false);
  const [fileName, setFileName] = useState('');
  const [rawIcs, setRawIcs] = useState('');
  const [parsed, setParsed] = useState<ParsedIcsCalendar | null>(null);
  const [error, setError] = useState('');

  const writable = useMemo(
    () => calendars.filter((c) => c.isOwner || c.permission === 'write'),
    [calendars],
  );
  const defaultCalId = writable.find((c) => c.isDefault)?.id ?? writable[0]?.id ?? 0;
  const [targetCalId, setTargetCalId] = useState<number>(defaultCalId);
  const effectiveCalId = writable.some((c) => c.id === targetCalId) ? targetCalId : defaultCalId;

  const reset = () => {
    setFileName('');
    setRawIcs('');
    setParsed(null);
    setError('');
    setDragging(false);
  };

  const handleClose = () => {
    reset();
    onClose();
  };

  const loadFile = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    setParsed(null);
    setRawIcs('');
    setFileName(file.name);
    if (file.size > MAX_BYTES) {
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
    if (!effectiveCalId || !rawIcs) return;
    importIcs.mutate(
      { calendarId: effectiveCalId, ics: rawIcs },
      { onSuccess: handleClose },
    );
  };

  const previewEvents = parsed?.events.filter((e) => e.recurrenceIdMs == null).slice(0, 4) ?? [];
  const totalCount = parsed?.events.length ?? 0;
  const selectedCal = writable.find((c) => c.id === effectiveCalId);

  return (
    <Dialog
      open={open}
      onClose={handleClose}
      title="Import .ics calendar"
      description="Upload an iCalendar (.ics) file up to 2 MB. Re-importing the same events updates them in place instead of creating duplicates."
      footer={
        <>
          <Button variant="secondary" onClick={handleClose} disabled={importIcs.isPending}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon={<FileUp className="h-4 w-4" />}
            loading={importIcs.isPending}
            disabled={!parsed || !effectiveCalId}
            onClick={handleImport}
          >
            {parsed ? `Import ${totalCount} event${totalCount === 1 ? '' : 's'}` : 'Import'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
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
            {fileName ? fileName : 'Choose an .ics file or drag it here'}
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
              <button
                type="button"
                onClick={reset}
                className="text-xs font-medium text-primary-text hover:underline"
              >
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
                <li className="pl-5 text-[11.5px] text-faint">
                  …and {totalCount - previewEvents.length} more
                </li>
              )}
            </ul>
          </div>
        )}

        <Field label="Import into calendar">
          <div className="flex items-center gap-2">
            {selectedCal && (
              <span
                className="h-3 w-3 shrink-0 rounded-full"
                style={{ backgroundColor: normalizeHexColor(selectedCal.color) }}
              />
            )}
            <Select
              value={effectiveCalId}
              onChange={(e) => setTargetCalId(Number(e.target.value))}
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
      </div>
    </Dialog>
  );
}
