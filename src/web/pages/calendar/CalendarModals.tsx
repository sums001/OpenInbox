import { useEffect, useState } from 'react';
import { CalendarDays, CalendarPlus, Check, Clock, ExternalLink, MapPin, Pencil, Repeat, Trash2, UserRound, X } from 'lucide-react';
import { cn } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import { Field, Input, Select, Switch, Textarea } from '../../components/ui/form';
import { ConfirmDialog, Dialog } from '../../components/ui/overlay';
import {
  buildRruleString,
  commonTimezones,
  describeRrule,
  formatTimeRange,
  localTimezone,
  MS_DAY,
  parseDateInputUtc,
  parseLocalDateTime,
  toLocalDateInput,
  toLocalTimeInput,
  toUtcDateInput,
} from './date-utils';
import {
  CALENDAR_COLORS,
  calendarChipStyle,
  isValidHexColor,
  normalizeHexColor,
  type CalendarOccurrence,
  type CalendarRecord,
  type CalendarSubscriptionRecord,
  type EventFormValues,
  type RecurrenceEndType,
  type RecurrenceFreq,
} from './types';

// Curated 10-color palette plus custom #RRGGBB hex input with live swatch preview.
export function ColorPicker({ value, onChange, label = 'Color' }: { value: string; onChange: (hex: string) => void; label?: string }) {
  const [hexDraft, setHexDraft] = useState(value);
  useEffect(() => {
    setHexDraft(value);
  }, [value]);
  const valid = isValidHexColor(hexDraft);
  return (
    <Field label={label} error={hexDraft && !valid ? 'Enter a 6-digit hex color (e.g. #4f46e5).' : undefined}>
      <div className="space-y-2.5">
        <div className="flex flex-wrap gap-2">
          {CALENDAR_COLORS.map((c) => {
            const active = value.toLowerCase() === c.hex.toLowerCase();
            return (
              <button
                key={c.hex}
                type="button"
                aria-label={c.name}
                aria-pressed={active}
                title={c.name}
                onClick={() => {
                  onChange(c.hex);
                  setHexDraft(c.hex);
                }}
                className={cn(
                  'grid h-7 w-7 place-items-center rounded-full border-2 transition-transform hover:scale-105',
                  active ? 'border-fg ring-2 ring-[var(--ring)] ring-offset-2 ring-offset-surface' : 'border-transparent',
                )}
                style={{ backgroundColor: c.hex }}
              >
                {active && <Check className="h-3.5 w-3.5 text-white drop-shadow" strokeWidth={3} />}
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-2">
          <span
            className="h-9 w-9 shrink-0 rounded-lg border border-border shadow-card"
            style={{ backgroundColor: normalizeHexColor(valid ? hexDraft : value) }}
            aria-hidden
          />
          <Input
            value={hexDraft}
            onChange={(e) => {
              const next = e.target.value;
              setHexDraft(next);
              if (isValidHexColor(next)) onChange(next.trim().toLowerCase());
            }}
            placeholder="#4f46e5"
            aria-label="Custom hex color"
            className="font-mono"
            maxLength={7}
          />
          <input
            type="color"
            aria-label="Pick custom color"
            value={normalizeHexColor(value)}
            onChange={(e) => {
              const next = e.target.value.toLowerCase();
              onChange(next);
              setHexDraft(next);
            }}
            className="h-9 w-11 shrink-0 cursor-pointer rounded-lg border border-border bg-surface p-0.5 transition-colors focus:border-primary focus:outline-none focus:ring-3 focus:ring-[var(--ring)]"
          />
        </div>
      </div>
    </Field>
  );
}

// Quick-view dialog/popover shown when clicking an event.
export function EventQuickView({
  event,
  onClose,
  onEdit,
  onDelete,
  deleting,
}: {
  event: CalendarOccurrence | null;
  onClose: () => void;
  onEdit: (event: CalendarOccurrence) => void;
  onDelete: (event: CalendarOccurrence) => void;
  deleting?: boolean;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setConfirmDelete(false);
  }, [event?.id]);

  if (!event) return null;
  const repeatText = describeRrule(event.rrule);

  return (
    <>
      <Dialog
        open={!!event && !confirmDelete}
        onClose={onClose}
        title={
          <span className="flex items-start gap-2.5 pr-2">
            <span className="mt-1.5 h-3 w-3 shrink-0 rounded-full" style={{ backgroundColor: normalizeHexColor(event.calendarColor) }} />
            <span className="min-w-0 break-words">{event.title}</span>
          </span>
        }
        size="sm"
        footerStart={
          <span
            className="inline-flex h-[22px] items-center gap-1.5 rounded-md border px-2 text-xs font-medium whitespace-nowrap"
            style={calendarChipStyle(event.calendarColor)}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: normalizeHexColor(event.calendarColor) }} />
            {event.calendarName}
          </span>
        }
        footer={
          event.canEdit ? (
            <>
              <Button variant="ghost" className="text-danger hover:bg-danger-soft hover:text-danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setConfirmDelete(true)}>
                Delete
              </Button>
              <Button variant="primary" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => onEdit(event)}>
                Edit
              </Button>
            </>
          ) : (
            <Button onClick={onClose}>Close</Button>
          )
        }
      >
        <div className="space-y-3 text-[13px]">
          <div className="flex items-start gap-2.5 text-fg">
            <Clock className="mt-0.5 h-4 w-4 shrink-0 text-faint" />
            <div>
              <div>{formatTimeRange(event.startAt, event.endAt, event.allDay)}</div>
              {!event.allDay && event.timezone && event.timezone !== localTimezone() && (
                <div className="text-xs text-muted">Event timezone: {event.timezone}</div>
              )}
            </div>
          </div>

          {repeatText && (
            <div className="flex items-start gap-2.5 text-muted">
              <Repeat className="mt-0.5 h-4 w-4 shrink-0 text-faint" />
              <span>{repeatText}</span>
            </div>
          )}

          {event.location && (
            <div className="flex items-start gap-2.5 text-fg">
              <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-faint" />
              <span className="break-words">{event.location}</span>
            </div>
          )}

          {(event.organizerEmail || event.organizerName) && (
            <div className="flex items-start gap-2.5 text-muted">
              <UserRound className="mt-0.5 h-4 w-4 shrink-0 text-faint" />
              <span className="truncate">
                Organizer: <span className="text-fg">{event.organizerName || event.organizerEmail}</span>
                {event.organizerName && event.organizerEmail && event.organizerName !== event.organizerEmail ? ` (${event.organizerEmail})` : ''}
              </span>
            </div>
          )}

          {event.source === 'subscription' && (
            <div className="flex items-center gap-2 rounded-lg bg-surface-2 px-3 py-2 text-xs text-muted">
              <ExternalLink className="h-3.5 w-3.5 shrink-0 text-faint" />
              <span>Read-only event from an external .ics subscription.</span>
            </div>
          )}

          {event.description && (
            <div className="rounded-lg border border-border bg-surface-2 p-3 text-[13px] whitespace-pre-wrap break-words text-fg">
              {event.description}
            </div>
          )}
        </div>
      </Dialog>

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onConfirm={() => {
          onDelete(event);
          setConfirmDelete(false);
        }}
        title="Delete event?"
        confirmLabel="Delete"
        danger
        loading={deleting}
        icon={<Trash2 />}
      >
        {event.rrule
          ? `“${event.title}” is a recurring event. Deleting it will remove the entire series.`
          : `“${event.title}” will be permanently removed from ${event.calendarName}.`}
      </ConfirmDialog>
    </>
  );
}

// Create / Edit Event Modal.
export function EventFormModal({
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
  const [error, setError] = useState('');
  const timezones = commonTimezones();

  useEffect(() => {
    if (open) {
      setForm(initial);
      setError('');
    }
  }, [open, initial]);

  const set = <K extends keyof EventFormValues>(key: K, val: EventFormValues[K]) => {
    setForm((prev) => ({ ...prev, [key]: val }));
    setError('');
  };

  const handleToggleAllDay = (nextAllDay: boolean) => {
    setForm((prev) => {
      if (nextAllDay === prev.allDay) return prev;
      return { ...prev, allDay: nextAllDay };
    });
  };

  const handleStartDateChange = (nextDate: string) => {
    setForm((prev) => ({
      ...prev,
      startDate: nextDate,
      endDate: prev.endDate < nextDate ? nextDate : prev.endDate,
    }));
    setError('');
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.title.trim()) {
      setError('Enter an event title.');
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
      setError('Recurrence end date must be on or after the event start date.');
      return;
    }
    const rrule = buildRruleString({
      freq: form.freq,
      endType: form.endType,
      untilDate: form.untilDate,
      count: form.count,
    });
    onSubmit({ ...form, title: form.title.trim(), location: form.location.trim(), description: form.description }, rrule);
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={mode === 'create' ? 'New event' : 'Edit event'}
      icon={<CalendarPlus />}
      tone="primary"
      size="md"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form="oi-event-form" variant="primary" loading={saving}>
            {mode === 'create' ? 'Create event' : 'Save changes'}
          </Button>
        </>
      }
    >
      <form id="oi-event-form" onSubmit={handleSubmit} className="space-y-4">
        {error && <div className="rounded-lg border border-danger/25 bg-danger-soft px-3 py-2 text-xs text-danger">{error}</div>}

        <Field label="Title" id="evt-title">
          <Input id="evt-title" value={form.title} onChange={(e) => set('title', e.target.value)} placeholder="e.g. Q1 Roadmap Review" required autoFocus />
        </Field>

        <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
          <Field label="Calendar" id="evt-cal">
            <Select id="evt-cal" value={form.calendarId} onChange={(e) => set('calendarId', Number(e.target.value))}>
              {calendars.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {!c.isOwner ? ` (${c.ownerEmail})` : ''}
                </option>
              ))}
            </Select>
          </Field>
          <div className="flex h-9 items-center gap-2.5 rounded-lg border border-border bg-surface-2 px-3">
            <span className="text-[12.5px] font-medium text-fg">All day</span>
            <Switch checked={form.allDay} onChange={handleToggleAllDay} label="All day event" />
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Start date" id="evt-start-date">
            <Input id="evt-start-date" type="date" value={form.startDate} onChange={(e) => handleStartDateChange(e.target.value)} required />
          </Field>
          {!form.allDay ? (
            <Field label="Start time" id="evt-start-time">
              <Input id="evt-start-time" type="time" value={form.startTime} onChange={(e) => set('startTime', e.target.value)} required />
            </Field>
          ) : (
            <Field label="End date" id="evt-end-date">
              <Input id="evt-end-date" type="date" value={form.endDate} min={form.startDate} onChange={(e) => set('endDate', e.target.value)} required />
            </Field>
          )}
        </div>

        {!form.allDay && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="End date" id="evt-end-date">
              <Input id="evt-end-date" type="date" value={form.endDate} min={form.startDate} onChange={(e) => set('endDate', e.target.value)} required />
            </Field>
            <Field label="End time" id="evt-end-time">
              <Input id="evt-end-time" type="time" value={form.endTime} onChange={(e) => set('endTime', e.target.value)} required />
            </Field>
          </div>
        )}

        {!form.allDay && (
          <Field label="Timezone" id="evt-tz">
            <Select id="evt-tz" value={form.timezone} onChange={(e) => set('timezone', e.target.value)}>
              {timezones.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </Select>
          </Field>
        )}

        <div className="space-y-3 rounded-lg border border-border bg-surface-2/60 p-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Recurrence" id="evt-freq">
              <Select id="evt-freq" value={form.freq} onChange={(e) => set('freq', e.target.value as RecurrenceFreq)}>
                <option value="NONE">Does not repeat</option>
                <option value="DAILY">Daily</option>
                <option value="WEEKLY">Weekly</option>
                <option value="MONTHLY">Monthly</option>
                <option value="YEARLY">Yearly</option>
              </Select>
            </Field>
            {form.freq !== 'NONE' && (
              <Field label="Ends" id="evt-end-type">
                <Select id="evt-end-type" value={form.endType} onChange={(e) => set('endType', e.target.value as RecurrenceEndType)}>
                  <option value="never">Never</option>
                  <option value="until">On date</option>
                  <option value="count">After occurrences</option>
                </Select>
              </Field>
            )}
          </div>
          {form.freq !== 'NONE' && form.endType === 'until' && (
            <Field label="Repeat until" id="evt-until">
              <Input id="evt-until" type="date" value={form.untilDate} min={form.startDate} onChange={(e) => set('untilDate', e.target.value)} required />
            </Field>
          )}
          {form.freq !== 'NONE' && form.endType === 'count' && (
            <Field label="Number of occurrences" id="evt-count">
              <Input
                id="evt-count"
                type="number"
                min={1}
                max={999}
                value={form.count}
                onChange={(e) => set('count', Math.max(1, Number(e.target.value) || 1))}
                required
              />
            </Field>
          )}
        </div>

        <Field label="Location" id="evt-loc">
          <Input id="evt-loc" value={form.location} onChange={(e) => set('location', e.target.value)} placeholder="Room, address, or video link" />
        </Field>

        <Field label="Description" id="evt-desc">
          <Textarea id="evt-desc" value={form.description} onChange={(e) => set('description', e.target.value)} placeholder="Add agenda, notes, or details…" className="min-h-20" />
        </Field>
      </form>
    </Dialog>
  );
}

// Create / Edit Calendar Modal.
export function CalendarFormModal({
  open,
  calendar,
  saving,
  onClose,
  onSubmit,
}: {
  open: boolean;
  calendar: CalendarRecord | null;
  saving?: boolean;
  onClose: () => void;
  onSubmit: (data: { name: string; description: string; color: string; isDefault: boolean }) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [color, setColor] = useState('#4f46e5');
  const [isDefault, setIsDefault] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(calendar?.name ?? '');
    setDescription(calendar?.description ?? '');
    setColor(calendar?.color ?? '#4f46e5');
    setIsDefault(calendar?.isDefault ?? false);
  }, [open, calendar]);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={calendar ? 'Edit calendar' : 'New calendar'}
      icon={<CalendarDays />}
      tone="primary"
      size="sm"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form="oi-cal-form" variant="primary" loading={saving} disabled={!name.trim() || !isValidHexColor(color)}>
            {calendar ? 'Save changes' : 'Create calendar'}
          </Button>
        </>
      }
    >
      <form
        id="oi-cal-form"
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim() || !isValidHexColor(color)) return;
          onSubmit({ name: name.trim(), description: description.trim(), color: normalizeHexColor(color), isDefault });
        }}
      >
        <Field label="Name" id="cal-name">
          <Input id="cal-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Work, Travel, Family" required autoFocus />
        </Field>
        <Field label="Description" id="cal-desc">
          <Input id="cal-desc" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional description" />
        </Field>
        <ColorPicker value={color} onChange={setColor} />
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface-2/60 px-3 py-2.5">
          <div>
            <div className="text-[13px] font-medium text-fg">Default calendar</div>
            <div className="text-xs text-muted">Pre-selected when creating new events.</div>
          </div>
          <Switch checked={isDefault} onChange={setIsDefault} disabled={calendar?.isDefault} label="Default calendar" />
        </div>
      </form>
    </Dialog>
  );
}

// Create / Edit External .ics Subscription Modal.
export function SubscriptionFormModal({
  open,
  subscription,
  saving,
  onClose,
  onSubmit,
}: {
  open: boolean;
  subscription: CalendarSubscriptionRecord | null;
  saving?: boolean;
  onClose: () => void;
  onSubmit: (data: { name: string; url: string; color: string }) => void;
}) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [color, setColor] = useState('#0d9488');

  useEffect(() => {
    if (!open) return;
    setName(subscription?.name ?? '');
    setUrl(subscription?.url ?? '');
    setColor(subscription?.color ?? '#0d9488');
  }, [open, subscription]);

  const validUrl = subscription ? true : /^https?:\/\//i.test(url.trim());

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={subscription ? 'Edit subscription' : 'Subscribe to .ics feed'}
      description={subscription ? 'Update display name or color.' : 'Add a read-only external calendar by its public http:// or https:// .ics URL.'}
      size="sm"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form="oi-sub-form" variant="primary" loading={saving} disabled={!name.trim() || !validUrl || !isValidHexColor(color)}>
            {subscription ? 'Save changes' : 'Subscribe'}
          </Button>
        </>
      }
    >
      <form
        id="oi-sub-form"
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim() || !validUrl || !isValidHexColor(color)) return;
          onSubmit({ name: name.trim(), url: url.trim(), color: normalizeHexColor(color) });
        }}
      >
        <Field label="Name" id="sub-name">
          <Input id="sub-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Public Holidays" required autoFocus />
        </Field>
        {!subscription && (
          <Field label=".ics feed URL" id="sub-url" error={url && !validUrl ? 'URL must start with https:// or http://' : undefined}>
            <Input id="sub-url" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/calendar.ics" required />
          </Field>
        )}
        <ColorPicker value={color} onChange={setColor} />
      </form>
    </Dialog>
  );
}

// Color Override Modal for Shared Calendars.
export function SharedColorModal({
  open,
  calendar,
  saving,
  onClose,
  onSave,
}: {
  open: boolean;
  calendar: CalendarRecord | null;
  saving?: boolean;
  onClose: () => void;
  onSave: (color: string | null) => void;
}) {
  const [color, setColor] = useState('#4f46e5');
  useEffect(() => {
    if (open && calendar) setColor(calendar.color);
  }, [open, calendar]);
  if (!calendar) return null;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`Color for ${calendar.name}`}
      description="Changes how this shared calendar appears for you only."
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={() => onSave(null)} disabled={saving}>
            Reset default
          </Button>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={saving} disabled={!isValidHexColor(color)} onClick={() => onSave(normalizeHexColor(color))}>
            Save color
          </Button>
        </>
      }
    >
      <ColorPicker value={color} onChange={setColor} />
    </Dialog>
  );
}

// Day overflow modal/popover used by MonthView when a day has more than 3 events.
export function DayOverflowDialog({
  day,
  events,
  onClose,
  onSelectEvent,
  onCreateOnDay,
}: {
  day: Date | null;
  events: CalendarOccurrence[];
  onClose: () => void;
  onSelectEvent: (ev: CalendarOccurrence) => void;
  onCreateOnDay: (day: Date) => void;
}) {
  if (!day) return null;
  return (
    <Dialog
      open={!!day}
      onClose={onClose}
      title={day.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
      size="sm"
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button
            variant="primary"
            icon={<CalendarPlus className="h-3.5 w-3.5" />}
            onClick={() => {
              onClose();
              onCreateOnDay(day);
            }}
          >
            New event
          </Button>
        </>
      }
    >
      <div className="space-y-1.5">
        {events.map((ev) => (
          <button
            key={ev.id}
            type="button"
            onClick={() => {
              onClose();
              onSelectEvent(ev);
            }}
            className="flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-left text-[13px] transition-opacity hover:opacity-90"
            style={calendarChipStyle(ev.calendarColor)}
          >
            <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: normalizeHexColor(ev.calendarColor) }} />
            <span className="min-w-0 flex-1 truncate font-medium">{ev.title}</span>
            <span className="shrink-0 text-xs opacity-80 tabular-nums">
              {ev.allDay ? 'All day' : new Date(ev.startAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
            </span>
          </button>
        ))}
        {events.length === 0 && (
          <div className="flex items-center justify-center gap-2 py-4 text-xs text-muted">
            <X className="h-3.5 w-3.5" /> No events on this day.
          </div>
        )}
      </div>
    </Dialog>
  );
}

// Helper to convert an existing occurrence into initial EventFormValues for editing.
export function occurrenceToFormValues(ev: CalendarOccurrence): EventFormValues {
  const startDate = ev.allDay ? toUtcDateInput(ev.startAt) : toLocalDateInput(new Date(ev.startAt));
  const endDate = ev.allDay ? toUtcDateInput(Math.max(ev.startAt, ev.endAt - MS_DAY)) : toLocalDateInput(new Date(ev.endAt));
  const startTime = ev.allDay ? '09:00' : toLocalTimeInput(new Date(ev.startAt));
  const endTime = ev.allDay ? '10:00' : toLocalTimeInput(new Date(ev.endAt));

  let freq: RecurrenceFreq = 'NONE';
  let endType: RecurrenceEndType = 'never';
  let untilDate = '';
  let count = 10;
  if (ev.rrule) {
    const map = new Map<string, string>();
    for (const part of ev.rrule.replace(/^RRULE:/i, '').split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) map.set(part.slice(0, idx).trim().toUpperCase(), part.slice(idx + 1).trim());
    }
    const f = map.get('FREQ')?.toUpperCase();
    if (f === 'DAILY' || f === 'WEEKLY' || f === 'MONTHLY' || f === 'YEARLY') freq = f;
    const until = map.get('UNTIL');
    const c = Number(map.get('COUNT'));
    if (until && /^\d{8}/.test(until)) {
      endType = 'until';
      untilDate = `${until.slice(0, 4)}-${until.slice(4, 6)}-${until.slice(6, 8)}`;
    } else if (Number.isFinite(c) && c > 0) {
      endType = 'count';
      count = Math.round(c);
    }
  }
  return {
    calendarId: ev.calendarId,
    title: ev.title,
    description: ev.description,
    location: ev.location,
    allDay: ev.allDay,
    startDate,
    startTime,
    endDate,
    endTime,
    timezone: ev.timezone || localTimezone(),
    rrule: ev.rrule,
    freq,
    endType,
    untilDate,
    count,
  };
}
