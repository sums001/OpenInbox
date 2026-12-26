import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  CalendarPlus,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  MapPin,
  Maximize2,
  Pencil,
  Repeat,
  Trash2,
  UserRound,
  X,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { Button, IconButton } from '../../components/ui/button';
import { Field, Input, Select, Switch } from '../../components/ui/form';
import { renderEventDescriptionHtml } from '../../../shared/html-sanitize';
import { formatRruleSummary } from '../../../shared/rrule';
import { DescriptionEditor } from './DescriptionEditor';
import { RecurrencePicker } from './RecurrencePicker';
import {
  commonTimezones,
  formatShortTime,
  formatTimeRange,
  localTimezone,
  MS_DAY,
  parseDateInputUtc,
  parseLocalDateTime,
  type TimeFormat,
} from './date-utils';
import {
  calendarChipStyle,
  normalizeHexColor,
  type CalendarOccurrence,
  type CalendarRecord,
  type EventFormValues,
} from './types';

export interface DraftPreviewData {
  title: string;
  calendarColor: string;
  startAt: number;
  endAt: number;
  allDay: boolean;
}

const POPOVER_W = 368;
const EDGE_GAP = 12;
const ANCHOR_GAP = 10;

function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 640 : false));
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 639.98px)');
    const onChange = () => setMobile(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return mobile;
}

// Reusable non-blocking anchored popover (desktop) / bottom sheet (mobile).
export function AnchoredSurface({
  open,
  anchorRect,
  onClose,
  children,
  className,
  width = POPOVER_W,
  ariaLabel = 'Event details',
}: {
  open: boolean;
  anchorRect: DOMRect | null;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  width?: number;
  ariaLabel?: string;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const mobile = useIsMobile();
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!open || mobile) {
      setPos(null);
      return;
    }
    const compute = () => {
      const el = panelRef.current;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const h = el ? el.offsetHeight : 320;
      const w = Math.min(width, vw - EDGE_GAP * 2);
      if (!anchorRect) {
        setPos({
          left: Math.max(EDGE_GAP, (vw - w) / 2),
          top: Math.max(EDGE_GAP, Math.min(vh - h - EDGE_GAP, 100)),
        });
        return;
      }
      let left = anchorRect.right + ANCHOR_GAP;
      if (left + w > vw - EDGE_GAP) {
        const flippedLeft = anchorRect.left - w - ANCHOR_GAP;
        if (flippedLeft >= EDGE_GAP) {
          left = flippedLeft;
        } else {
          left = Math.max(EDGE_GAP, Math.min(vw - w - EDGE_GAP, anchorRect.left));
        }
      }
      let top = anchorRect.top;
      if (top + h > vh - EDGE_GAP) {
        const flippedTop = anchorRect.bottom - h;
        top = Math.max(EDGE_GAP, Math.min(vh - h - EDGE_GAP, flippedTop));
      }
      top = Math.max(EDGE_GAP, top);
      setPos({ left, top });
    };
    compute();
    const el = panelRef.current;
    const ro = typeof ResizeObserver !== 'undefined' && el ? new ResizeObserver(compute) : null;
    if (ro && el) ro.observe(el);
    window.addEventListener('resize', compute);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', compute);
    };
  }, [open, mobile, anchorRect, width]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (target.closest('[data-oi-floating-composer]') || target.closest('[role="tooltip"]') || target.closest('[data-oi-keep-popover]')) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    // Defer listener so the click that opened the popover doesn't immediately close it.
    const t = setTimeout(() => document.addEventListener('mousedown', onPointerDown), 0);
    document.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <>
      {mobile && (
        <div
          className="fixed inset-0 z-40 bg-scrim/60 animate-fade-in sm:hidden"
          onClick={onClose}
          aria-hidden
        />
      )}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal={mobile ? 'true' : undefined}
        aria-label={ariaLabel}
        data-oi-event-popover="1"
        className={cn(
          mobile
            ? 'fixed inset-x-0 bottom-0 z-50 max-h-[88dvh] overflow-y-auto rounded-t-2xl border-t border-border-strong bg-surface pb-[max(1rem,env(safe-area-inset-bottom))] shadow-pop animate-slide-up'
            : 'fixed z-40 max-h-[calc(100vh-24px)] overflow-y-auto rounded-xl border border-border-strong bg-surface shadow-pop animate-pop-in scroll-thin',
          className,
        )}
        style={
          mobile
            ? undefined
            : {
                width: Math.min(width, typeof window !== 'undefined' ? window.innerWidth - EDGE_GAP * 2 : width),
                left: pos?.left ?? -9999,
                top: pos?.top ?? -9999,
                visibility: pos ? 'visible' : 'hidden',
              }
        }
      >
        {mobile && (
          <div className="flex justify-center pt-2 pb-1">
            <span className="h-1 w-9 rounded-full bg-border-strong" aria-hidden />
          </div>
        )}
        {children}
      </div>
    </>,
    document.body,
  );
}

export function EventPopover({
  open,
  mode,
  anchorRect,
  event,
  initialForm,
  calendars,
  timeFormat = '24h',
  saving,
  deleting,
  onDraftChange,
  onClose,
  onSwitchToEdit,
  onPopOut,
  onSubmit,
  onDelete,
}: {
  open: boolean;
  mode: 'view' | 'create' | 'edit';
  anchorRect: DOMRect | null;
  event?: CalendarOccurrence | null;
  initialForm?: EventFormValues;
  calendars: CalendarRecord[];
  timeFormat?: TimeFormat;
  saving?: boolean;
  deleting?: boolean;
  onDraftChange?: (patch: DraftPreviewData) => void;
  onClose: () => void;
  onSwitchToEdit: (ev: CalendarOccurrence) => void;
  onPopOut: (form: EventFormValues, editingEventId: number | null) => void;
  onSubmit: (values: EventFormValues, rrule: string | null, scope?: 'single' | 'all') => void;
  onDelete: (ev: CalendarOccurrence, scope?: 'single' | 'all') => void;
}) {
  const [form, setForm] = useState<EventFormValues | null>(initialForm ?? null);
  const [moreDetails, setMoreDetails] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pendingSave, setPendingSave] = useState<{ values: EventFormValues; rrule: string | null } | null>(null);
  const [error, setError] = useState('');
  const titleRef = useRef<HTMLInputElement>(null);
  const timezones = commonTimezones();

  useEffect(() => {
    if (!open) return;
    setConfirmDelete(false);
    setPendingSave(null);
    setError('');
    if (mode === 'create' || mode === 'edit') {
      setForm(initialForm ?? null);
      setMoreDetails(mode === 'edit' && !!initialForm && !!initialForm.rrule);
      setTimeout(() => titleRef.current?.focus(), 0);
    } else {
      setMoreDetails(false);
    }
  }, [open, mode, initialForm, event?.id]);

  // Emit live preview updates while creating/editing from a grid slot.
  useEffect(() => {
    if (!open || (mode !== 'create' && mode !== 'edit') || !form || !onDraftChange) return;
    const cal = calendars.find((c) => c.id === form.calendarId);
    const startAt = form.allDay
      ? parseDateInputUtc(form.startDate)
      : parseLocalDateTime(form.startDate, form.startTime).getTime();
    const endAt = form.allDay
      ? parseDateInputUtc(form.endDate) + MS_DAY
      : Math.max(startAt + 15 * 60_000, parseLocalDateTime(form.endDate, form.endTime).getTime());
    onDraftChange({
      title: form.title,
      calendarColor: cal?.color ?? '#4f46e5',
      startAt,
      endAt,
      allDay: form.allDay,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode, form?.title, form?.calendarId, form?.startDate, form?.startTime, form?.endDate, form?.endTime, form?.allDay, calendars]);

  if (!open) return null;

  if (mode === 'view' && event) {
    const isRecurringSeries = !!(event.isRecurring || event.rrule || event.recurrenceParentId != null);
    const repeatText = event.rrule ? formatRruleSummary(event.rrule) : event.recurrenceParentId != null ? 'Edited occurrence of a recurring series' : null;
    return (
      <AnchoredSurface open={open} anchorRect={anchorRect} onClose={onClose} ariaLabel={event.title}>
        <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-2">
          <span
            className="mt-1.5 h-3 w-3 shrink-0 rounded-full"
            style={{ backgroundColor: normalizeHexColor(event.calendarColor) }}
            aria-hidden
          />
          <div className="min-w-0 flex-1">
            <h2 className="text-[15.5px] leading-snug font-semibold break-words text-fg">{event.title}</h2>
            <p className="mt-0.5 text-xs text-muted">{formatTimeRange(event.startAt, event.endAt, event.allDay, timeFormat)}</p>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {event.canEdit && (
              <>
                <IconButton label="Edit event" onClick={() => onSwitchToEdit(event)} className="h-7 w-7 [&>svg]:h-3.5 [&>svg]:w-3.5">
                  <Pencil />
                </IconButton>
                <IconButton
                  label="Delete event"
                  onClick={() => setConfirmDelete((v) => !v)}
                  className={cn('h-7 w-7 [&>svg]:h-3.5 [&>svg]:w-3.5', confirmDelete && 'bg-danger-soft text-danger')}
                >
                  <Trash2 />
                </IconButton>
              </>
            )}
            <IconButton label="Close" onClick={onClose} className="h-7 w-7 [&>svg]:h-3.5 [&>svg]:w-3.5">
              <X />
            </IconButton>
          </div>
        </div>

        {confirmDelete && (
          <div className="mx-4 mb-2 space-y-2 rounded-lg border border-danger/25 bg-danger-soft px-3 py-2 text-xs text-danger">
            <div className="font-medium">{isRecurringSeries ? 'Delete recurring event:' : 'Delete this event?'}</div>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <Button size="xs" variant="ghost" onClick={() => setConfirmDelete(false)} className="h-6 px-2 text-xs">
                Cancel
              </Button>
              {isRecurringSeries ? (
                <>
                  <Button size="xs" variant="secondary" loading={deleting} onClick={() => onDelete(event, 'single')} className="h-6 px-2 text-xs">
                    This event only
                  </Button>
                  <Button size="xs" variant="danger" loading={deleting} onClick={() => onDelete(event, 'all')} className="h-6 px-2 text-xs">
                    All events in series
                  </Button>
                </>
              ) : (
                <Button size="xs" variant="danger" loading={deleting} onClick={() => onDelete(event, 'all')} className="h-6 px-2 text-xs">
                  Delete
                </Button>
              )}
            </div>
          </div>
        )}

        <div className="space-y-2.5 px-4 pt-1 pb-4 text-[13px]">
          {!event.allDay && event.timezone && event.timezone !== localTimezone() && (
            <div className="flex items-start gap-2.5 text-xs text-muted">
              <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-faint" />
              <span>Event timezone: {event.timezone}</span>
            </div>
          )}

          {repeatText && (
            <div className="flex items-start gap-2.5 text-muted">
              <Repeat className="mt-0.5 h-3.5 w-3.5 shrink-0 text-faint" />
              <span className="text-[12.5px]">{repeatText}</span>
            </div>
          )}

          {event.location && (
            <div className="flex items-start gap-2.5 text-fg">
              <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-faint" />
              <span className="text-[12.5px] break-words">{event.location}</span>
            </div>
          )}

          {(event.organizerEmail || event.organizerName) && (
            <div className="flex items-start gap-2.5 text-muted">
              <UserRound className="mt-0.5 h-3.5 w-3.5 shrink-0 text-faint" />
              <span className="truncate text-[12.5px]">
                <span className="text-fg">{event.organizerName || event.organizerEmail}</span>
                {event.organizerName && event.organizerEmail && event.organizerName !== event.organizerEmail ? ` (${event.organizerEmail})` : ''}
              </span>
            </div>
          )}

          {event.source === 'subscription' && (
            <div className="flex items-center gap-2 rounded-lg bg-surface-2 px-2.5 py-1.5 text-xs text-muted">
              <ExternalLink className="h-3.5 w-3.5 shrink-0 text-faint" />
              <span>Read-only event from external .ics feed</span>
            </div>
          )}

          {event.description && (
            <div
              className="calendar-desc max-h-44 overflow-y-auto rounded-lg border border-border bg-surface-2/70 p-2.5 text-[12.5px] leading-relaxed break-words text-fg scroll-thin"
              dangerouslySetInnerHTML={{ __html: renderEventDescriptionHtml(event.description) }}
            />
          )}

          <div className="flex items-center justify-between pt-1">
            <span
              className="inline-flex h-[22px] items-center gap-1.5 rounded-md border px-2 text-xs font-medium"
              style={calendarChipStyle(event.calendarColor)}
            >
              <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: normalizeHexColor(event.calendarColor) }} />
              {event.calendarName}
            </span>
          </div>
        </div>
      </AnchoredSurface>
    );
  }

  if (!form) return null;

  const set = <K extends keyof EventFormValues>(key: K, val: EventFormValues[K]) => {
    setForm((prev) => (prev ? { ...prev, [key]: val } : prev));
    setError('');
  };

  const handleStartDate = (nextDate: string) => {
    setForm((prev) =>
      prev ? { ...prev, startDate: nextDate, endDate: prev.endDate < nextDate ? nextDate : prev.endDate } : prev,
    );
    setError('');
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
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
    const rrule = form.rrule;
    const cleaned = { ...form, title: form.title.trim(), location: form.location.trim(), rrule };
    const isRecurringEdit = mode === 'edit' && !!event && (event.isRecurring || !!event.rrule || event.recurrenceParentId != null);
    if (isRecurringEdit) {
      setPendingSave({ values: cleaned, rrule });
      return;
    }
    onSubmit(cleaned, rrule, 'all');
  };

  const activeCal = calendars.find((c) => c.id === form.calendarId);

  return (
    <AnchoredSurface open={open} anchorRect={anchorRect} onClose={onClose} ariaLabel={mode === 'create' ? 'New event' : 'Edit event'}>
      <form
        onSubmit={handleSubmit}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            handleSubmit(e);
          }
        }}
      >
        {/* Top bar */}
        <div className="flex items-center gap-1 border-b border-border/70 px-3 py-2">
          <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: normalizeHexColor(activeCal?.color ?? '#4f46e5') }} />
          <span className="flex-1 text-xs font-semibold text-muted">{mode === 'create' ? 'New event' : 'Edit event'}</span>
          <IconButton
            label="Open in composer"
            onClick={() => onPopOut(form, mode === 'edit' && event ? event.eventId : null)}
            className="hidden h-7 w-7 sm:inline-flex [&>svg]:h-3.5 [&>svg]:w-3.5"
          >
            <Maximize2 />
          </IconButton>
          <IconButton label="Close" onClick={onClose} className="h-7 w-7 [&>svg]:h-3.5 [&>svg]:w-3.5">
            <X />
          </IconButton>
        </div>

        <div className="space-y-3 px-4 py-3">
          {error && <div className="rounded-lg border border-danger/25 bg-danger-soft px-2.5 py-1.5 text-xs text-danger">{error}</div>}

          <Input
            ref={titleRef}
            value={form.title}
            onChange={(e) => set('title', e.target.value)}
            placeholder="Add title"
            aria-label="Event title"
            className="h-9 border-0 border-b border-border bg-transparent px-0 text-[15px] font-semibold rounded-none focus:border-primary focus:ring-0"
          />

          {/* Compact date & time rows */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-muted">
                <Clock className="h-3.5 w-3.5 text-faint" />
                <span>Date &amp; time</span>
              </div>
              <div className="flex items-center gap-1.5 text-xs text-muted">
                <span>All day</span>
                <Switch checked={form.allDay} onChange={(v) => set('allDay', v)} label="All day event" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Input type="date" aria-label="Start date" value={form.startDate} onChange={(e) => handleStartDate(e.target.value)} className="h-8 text-xs" required />
              {form.allDay ? (
                <Input type="date" aria-label="End date" value={form.endDate} min={form.startDate} onChange={(e) => set('endDate', e.target.value)} className="h-8 text-xs" required />
              ) : (
                <Input type="time" aria-label="Start time" value={form.startTime} onChange={(e) => set('startTime', e.target.value)} className="h-8 text-xs" required />
              )}
            </div>
            {!form.allDay && (
              <div className="grid grid-cols-2 gap-2">
                <Input type="date" aria-label="End date" value={form.endDate} min={form.startDate} onChange={(e) => set('endDate', e.target.value)} className="h-8 text-xs" required />
                <Input type="time" aria-label="End time" value={form.endTime} onChange={(e) => set('endTime', e.target.value)} className="h-8 text-xs" required />
              </div>
            )}
          </div>

          <div className="grid gap-2">
            <Select aria-label="Calendar" value={form.calendarId} onChange={(e) => set('calendarId', Number(e.target.value))} className="h-8 text-xs">
              {calendars.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {!c.isOwner ? ` (${c.ownerEmail})` : ''}
                </option>
              ))}
            </Select>
            <div className="relative">
              <MapPin className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
              <Input value={form.location} onChange={(e) => set('location', e.target.value)} placeholder="Add location or video link" aria-label="Location" className="h-8 pl-8 text-xs" />
            </div>
            <DescriptionEditor
              value={form.description}
              onChange={(html) => set('description', html)}
              placeholder="Add description"
              compact
            />
            <RecurrencePicker
              value={form.rrule}
              startDate={form.startDate}
              onChange={(rrule) => set('rrule', rrule)}
              compact
            />
          </div>

          {/* Expandable More details */}
          <button
            type="button"
            onClick={() => setMoreDetails((v) => !v)}
            className="flex w-full items-center justify-between rounded-md px-1 py-1 text-xs font-medium text-muted hover:bg-surface-2 hover:text-fg"
          >
            <span>More details</span>
            {moreDetails ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </button>

          {moreDetails && (
            <div className="space-y-2.5 rounded-lg border border-border bg-surface-2/50 p-2.5">
              {!form.allDay && (
                <Field label="Timezone" id="pop-tz">
                  <Select id="pop-tz" value={form.timezone} onChange={(e) => set('timezone', e.target.value)} className="h-8 text-xs">
                    {timezones.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
            </div>
          )}

          {pendingSave && (
            <div className="space-y-2 rounded-lg border border-primary/30 bg-primary-soft p-2.5 text-xs">
              <div className="font-medium text-primary-text">Update recurring event:</div>
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <Button size="xs" variant="ghost" onClick={() => setPendingSave(null)} className="h-6 px-2 text-xs">
                  Cancel
                </Button>
                <Button
                  size="xs"
                  variant="secondary"
                  loading={saving}
                  onClick={() => onSubmit(pendingSave.values, pendingSave.rrule, 'single')}
                  className="h-6 px-2 text-xs"
                >
                  This event only
                </Button>
                <Button
                  size="xs"
                  variant="primary"
                  loading={saving}
                  onClick={() => onSubmit(pendingSave.values, pendingSave.rrule, 'all')}
                  className="h-6 px-2 text-xs"
                >
                  All events in series
                </Button>
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border bg-surface-2/70 px-4 py-2.5">
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" size="sm" variant="primary" loading={saving}>
            {mode === 'create' ? 'Save' : 'Save changes'}
          </Button>
        </div>
      </form>
    </AnchoredSurface>
  );
}

// Non-blocking anchored popover for MonthView "+N more" overflow.
export function DayOverflowPopover({
  day,
  anchorRect,
  events,
  timeFormat = '24h',
  onClose,
  onSelectEvent,
  onCreateOnDay,
}: {
  day: Date | null;
  anchorRect: DOMRect | null;
  events: CalendarOccurrence[];
  timeFormat?: TimeFormat;
  onClose: () => void;
  onSelectEvent: (ev: CalendarOccurrence, rect: DOMRect) => void;
  onCreateOnDay: (day: Date, rect: DOMRect) => void;
}) {
  if (!day) return null;
  return (
    <AnchoredSurface
      open={!!day}
      anchorRect={anchorRect}
      onClose={onClose}
      width={300}
      ariaLabel={day.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}
    >
      <div className="flex items-center justify-between border-b border-border px-3.5 py-2.5">
        <div>
          <div className="text-[11px] font-semibold tracking-wide text-faint uppercase">
            {day.toLocaleDateString(undefined, { weekday: 'short' })}
          </div>
          <div className="text-sm font-semibold text-fg">
            {day.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })}
          </div>
        </div>
        <div className="flex items-center gap-0.5">
          <IconButton
            label="New event on this day"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              onClose();
              onCreateOnDay(day, r);
            }}
            className="h-7 w-7 [&>svg]:h-3.5 [&>svg]:w-3.5"
          >
            <CalendarPlus />
          </IconButton>
          <IconButton label="Close" onClick={onClose} className="h-7 w-7 [&>svg]:h-3.5 [&>svg]:w-3.5">
            <X />
          </IconButton>
        </div>
      </div>
      <div className="max-h-72 space-y-1 overflow-y-auto p-2.5 scroll-thin">
        {events.map((ev) => (
          <button
            key={ev.id}
            type="button"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              onClose();
              onSelectEvent(ev, rect);
            }}
            className="flex w-full items-center gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs transition-opacity hover:opacity-85"
            style={calendarChipStyle(ev.calendarColor)}
          >
            <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: normalizeHexColor(ev.calendarColor) }} />
            <span className="min-w-0 flex-1 truncate font-medium">{ev.title}</span>
            <span className="shrink-0 opacity-80 tabular-nums">
              {ev.allDay ? 'All day' : formatShortTime(ev.startAt, timeFormat)}
            </span>
          </button>
        ))}
      </div>
    </AnchoredSurface>
  );
}
