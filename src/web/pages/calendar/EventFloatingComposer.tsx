import { useEffect, useRef, useState } from 'react';
import { CalendarPlus, Maximize2, Minimize2, Minus, X } from 'lucide-react';
import { cn } from '../../lib/utils';
import { Button, IconButton } from '../../components/ui/button';
import { Field, Input, Select, Switch } from '../../components/ui/form';
import { DescriptionEditor } from './DescriptionEditor';
import {
  buildRruleString,
  commonTimezones,
  parseDateInputUtc,
  parseLocalDateTime,
} from './date-utils';
import { normalizeHexColor, type CalendarRecord, type EventFormValues, type RecurrenceEndType, type RecurrenceFreq } from './types';

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const small = 'h-[26px] w-[26px] [&>svg]:h-3.5 [&>svg]:w-3.5';

// Non-blocking bottom-right floating corner composer modeled after OpenInbox's Mail Composer.
export function EventFloatingComposer({
  open,
  mode,
  initial,
  calendars,
  saving,
  onClose,
  onSubmit,
}: {
  open: boolean;
  mode: 'create' | 'edit';
  initial: EventFormValues;
  calendars: CalendarRecord[];
  saving?: boolean;
  onClose: () => void;
  onSubmit: (values: EventFormValues, rrule: string | null) => void;
}) {
  const [form, setForm] = useState<EventFormValues>(initial);
  const [minimized, setMinimized] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState('');
  const titleRef = useRef<HTMLInputElement>(null);
  const timezones = commonTimezones();

  useEffect(() => {
    if (open) {
      setForm(initial);
      setMinimized(false);
      setError('');
      setTimeout(() => titleRef.current?.focus(), 0);
    }
  }, [open, initial]);

  if (!open) return null;

  const set = <K extends keyof EventFormValues>(key: K, val: EventFormValues[K]) => {
    setForm((prev) => ({ ...prev, [key]: val }));
    setError('');
  };

  const handleStartDate = (nextDate: string) => {
    setForm((prev) => ({ ...prev, startDate: nextDate, endDate: prev.endDate < nextDate ? nextDate : prev.endDate }));
    setError('');
  };

  const submit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!form.title.trim()) {
      setError('Enter an event title.');
      titleRef.current?.focus();
      return;
    }
    if (!form.calendarId) {
      setError('Choose a calendar.');
      return;
    }
    if (form.allDay) {
      if (parseDateInputUtc(form.endDate) < parseDateInputUtc(form.startDate)) {
        setError('End date must be on or after the start date.');
        return;
      }
    } else {
      const start = parseLocalDateTime(form.startDate, form.startTime).getTime();
      const end = parseLocalDateTime(form.endDate, form.endTime).getTime();
      if (end < start) {
        setError('End time must be after the start time.');
        return;
      }
    }
    if (form.freq !== 'NONE' && form.endType === 'until' && form.untilDate && form.untilDate < form.startDate) {
      setError('Recurrence end date must be on or after the start date.');
      return;
    }
    const rrule = buildRruleString({
      freq: form.freq,
      endType: form.endType,
      untilDate: form.untilDate,
      count: form.count,
    });
    onSubmit({ ...form, title: form.title.trim(), location: form.location.trim() }, rrule);
  };

  const heading = mode === 'create' ? 'New event' : 'Edit event';
  const activeCal = calendars.find((c) => c.id === form.calendarId);

  if (minimized) {
    return (
      <div className="pointer-events-none fixed right-0 bottom-0 z-30 flex items-end px-2 sm:right-6" data-oi-floating-composer="1">
        <div
          className="pointer-events-auto flex h-10 w-[280px] max-w-full cursor-pointer items-center gap-2 rounded-t-[10px] border border-b-0 border-border-strong bg-surface pr-1.5 pl-3.5 text-[13px] shadow-pop"
          onClick={() => setMinimized(false)}
        >
          <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: normalizeHexColor(activeCal?.color ?? '#4f46e5') }} />
          <span className="min-w-0 flex-1 truncate font-semibold">
            {heading}
            {form.title && <span className="font-normal text-muted"> · {form.title}</span>}
          </span>
          <IconButton
            label="Expand"
            onClick={(e) => {
              e.stopPropagation();
              setMinimized(false);
              setExpanded(true);
            }}
            icon={<Maximize2 />}
            className={small}
          />
          <IconButton
            label="Close"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            icon={<X />}
            className={small}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="pointer-events-none fixed right-0 bottom-0 z-30 flex items-end px-0 sm:right-6 sm:px-2" data-oi-floating-composer="1">
      <form
        onSubmit={submit}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            submit();
          }
        }}
        className={cn(
          'pointer-events-auto flex min-h-0 flex-col border border-border-strong bg-surface shadow-pop animate-slide-up',
          expanded
            ? 'fixed inset-2 z-40 rounded-xl sm:inset-10'
            : 'max-h-[88dvh] w-screen rounded-t-2xl border-b-0 sm:max-h-[82vh] sm:w-[460px] sm:rounded-t-xl',
        )}
      >
        {/* Header */}
        <div className="flex h-[42px] shrink-0 items-center gap-2 border-b border-border pr-2 pl-4 text-[13px]">
          <CalendarPlus className="h-4 w-4 text-primary-text" />
          <span className="min-w-0 flex-1 truncate font-semibold">{heading}</span>
          <IconButton label="Minimize" onClick={() => setMinimized(true)} icon={<Minus />} className={small} />
          <IconButton label={expanded ? 'Shrink' : 'Expand'} onClick={() => setExpanded((x) => !x)} icon={expanded ? <Minimize2 /> : <Maximize2 />} className={cn(small, 'hidden sm:inline-flex')} />
          <IconButton label="Close" onClick={onClose} icon={<X />} className={small} />
        </div>

        {/* Body */}
        <div className="scroll-thin min-h-0 flex-1 space-y-3.5 overflow-y-auto px-4 py-3.5">
          {error && <div className="rounded-lg border border-danger/25 bg-danger-soft px-3 py-2 text-xs text-danger">{error}</div>}

          <Input
            ref={titleRef}
            value={form.title}
            onChange={(e) => set('title', e.target.value)}
            placeholder="Event title"
            aria-label="Event title"
            className="text-[14px] font-medium"
          />

          <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
            <Field label="Calendar" id="fc-cal">
              <Select id="fc-cal" value={form.calendarId} onChange={(e) => set('calendarId', Number(e.target.value))}>
                {calendars.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {!c.isOwner ? ` (${c.ownerEmail})` : ''}
                  </option>
                ))}
              </Select>
            </Field>
            <div className="flex h-9 items-center gap-2 rounded-lg border border-border bg-surface-2 px-3">
              <span className="text-[12.5px] font-medium text-fg">All day</span>
              <Switch checked={form.allDay} onChange={(v) => set('allDay', v)} label="All day event" />
            </div>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <Field label="Start date" id="fc-start-date">
              <Input id="fc-start-date" type="date" value={form.startDate} onChange={(e) => handleStartDate(e.target.value)} required />
            </Field>
            {form.allDay ? (
              <Field label="End date" id="fc-end-date">
                <Input id="fc-end-date" type="date" value={form.endDate} min={form.startDate} onChange={(e) => set('endDate', e.target.value)} required />
              </Field>
            ) : (
              <Field label="Start time" id="fc-start-time">
                <Input id="fc-start-time" type="time" value={form.startTime} onChange={(e) => set('startTime', e.target.value)} required />
              </Field>
            )}
          </div>

          {!form.allDay && (
            <div className="grid gap-2.5 sm:grid-cols-2">
              <Field label="End date" id="fc-end-date">
                <Input id="fc-end-date" type="date" value={form.endDate} min={form.startDate} onChange={(e) => set('endDate', e.target.value)} required />
              </Field>
              <Field label="End time" id="fc-end-time">
                <Input id="fc-end-time" type="time" value={form.endTime} onChange={(e) => set('endTime', e.target.value)} required />
              </Field>
            </div>
          )}

          {!form.allDay && (
            <Field label="Timezone" id="fc-tz">
              <Select id="fc-tz" value={form.timezone} onChange={(e) => set('timezone', e.target.value)}>
                {timezones.map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
              </Select>
            </Field>
          )}

          <div className="space-y-2.5 rounded-lg border border-border bg-surface-2/60 p-3">
            <div className="grid gap-2.5 sm:grid-cols-2">
              <Field label="Recurrence" id="fc-freq">
                <Select id="fc-freq" value={form.freq} onChange={(e) => set('freq', e.target.value as RecurrenceFreq)}>
                  <option value="NONE">Does not repeat</option>
                  <option value="DAILY">Daily</option>
                  <option value="WEEKLY">Weekly</option>
                  <option value="MONTHLY">Monthly</option>
                  <option value="YEARLY">Yearly</option>
                </Select>
              </Field>
              {form.freq !== 'NONE' && (
                <Field label="Ends" id="fc-end-type">
                  <Select id="fc-end-type" value={form.endType} onChange={(e) => set('endType', e.target.value as RecurrenceEndType)}>
                    <option value="never">Never</option>
                    <option value="until">On date</option>
                    <option value="count">After occurrences</option>
                  </Select>
                </Field>
              )}
            </div>
            {form.freq !== 'NONE' && form.endType === 'until' && (
              <Field label="Repeat until" id="fc-until">
                <Input id="fc-until" type="date" value={form.untilDate} min={form.startDate} onChange={(e) => set('untilDate', e.target.value)} required />
              </Field>
            )}
            {form.freq !== 'NONE' && form.endType === 'count' && (
              <Field label="Number of occurrences" id="fc-count">
                <Input id="fc-count" type="number" min={1} max={999} value={form.count} onChange={(e) => set('count', Math.max(1, Number(e.target.value) || 1))} required />
              </Field>
            )}
          </div>

          <Field label="Location" id="fc-loc">
            <Input id="fc-loc" value={form.location} onChange={(e) => set('location', e.target.value)} placeholder="Room, address, or video link" />
          </Field>

          <Field label="Description">
            <DescriptionEditor
              value={form.description}
              onChange={(html) => set('description', html)}
              placeholder="Add agenda, notes, or details…"
            />
          </Field>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center gap-2 border-t border-border px-4 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
          <Button type="submit" variant="primary" size="sm" loading={saving}>
            {mode === 'create' ? 'Create event' : 'Save changes'}
          </Button>
          <span className="font-mono text-[11px] font-medium text-faint max-sm:hidden">{isMac ? '⌘↵' : 'Ctrl ↵'}</span>
          <div className="flex-1" />
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </div>
  );
}
