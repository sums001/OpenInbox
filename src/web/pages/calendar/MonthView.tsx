import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../../lib/utils';
import { eventOccursOnDay, eventsForDay, formatShortTime, getMonthGridDays, getWeekdayLabels, isTodayLocal, MS_DAY, type TimeFormat, type WeekStart } from './date-utils';
import type { DraftPreviewData } from './EventPopover';
import { calendarChipStyle, normalizeHexColor, type CalendarOccurrence } from './types';

const MAX_VISIBLE = 3;
const DRAG_THRESHOLD = 5;

function draftOccursOnDay(draft: DraftPreviewData, day: Date): boolean {
  const pseudo: CalendarOccurrence = {
    id: '__draft__',
    eventId: -1,
    calendarId: -1,
    source: 'calendar',
    uid: '',
    title: draft.title,
    description: '',
    location: '',
    startAt: draft.startAt,
    endAt: draft.endAt,
    allDay: draft.allDay,
    timezone: 'UTC',
    rrule: null,
    calendarName: '',
    calendarColor: draft.calendarColor,
    canEdit: false,
  };
  return eventOccursOnDay(pseudo, day);
}

interface MonthDragState {
  event: CalendarOccurrence;
  originDay: Date;
  originRect: DOMRect;
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  started: boolean;
  hoverDayIdx: number | null;
}

export function MonthView({
  anchor,
  events,
  weekStart = 'monday',
  timeFormat = '24h',
  draftPreview,
  onSelectEvent,
  onCreateOnDay,
  onMoveEvent,
  onOpenOverflow,
}: {
  anchor: Date;
  events: CalendarOccurrence[];
  weekStart?: WeekStart;
  timeFormat?: TimeFormat;
  draftPreview?: DraftPreviewData | null;
  onSelectEvent: (event: CalendarOccurrence, anchorRect: DOMRect) => void;
  onCreateOnDay: (day: Date, anchorRect: DOMRect) => void;
  onMoveEvent: (event: CalendarOccurrence, newStartAt: number, newEndAt: number) => void;
  onOpenOverflow: (day: Date, dayEvents: CalendarOccurrence[], anchorRect: DOMRect) => void;
}) {
  const days = useMemo(() => getMonthGridDays(anchor, weekStart), [anchor, weekStart]);
  const weekdays = useMemo(() => getWeekdayLabels(weekStart, 'short'), [weekStart]);
  const monthIndex = anchor.getMonth();
  const dragRef = useRef<MonthDragState | null>(null);
  const [drag, setDrag] = useState<MonthDragState | null>(null);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointerId) return;
      const started = d.started || Math.hypot(e.clientX - d.startX, e.clientY - d.startY) >= DRAG_THRESHOLD;
      if (!started) return;
      const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-day-index]');
      const hoverDayIdx = el ? Number(el.dataset.dayIndex) : null;
      const next: MonthDragState = {
        ...d,
        started: true,
        x: e.clientX,
        y: e.clientY,
        hoverDayIdx: Number.isInteger(hoverDayIdx) ? hoverDayIdx : null,
      };
      dragRef.current = next;
      setDrag(next);
    };

    const onUp = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointerId) return;
      dragRef.current = null;
      setDrag(null);

      if (!d.started) {
        onSelectEvent(d.event, d.originRect);
        return;
      }
      if (d.hoverDayIdx === null) return;
      const target = days[d.hoverDayIdx];
      if (!target) return;

      const dayDelta = Math.round(
        (Date.UTC(target.getFullYear(), target.getMonth(), target.getDate()) -
          Date.UTC(d.originDay.getFullYear(), d.originDay.getMonth(), d.originDay.getDate())) /
          MS_DAY,
      );
      if (dayDelta === 0) return;

      if (d.event.allDay) {
        const shift = dayDelta * MS_DAY;
        onMoveEvent(d.event, d.event.startAt + shift, d.event.endAt + shift);
      } else {
        const duration = d.event.endAt - d.event.startAt;
        const origStart = new Date(d.event.startAt);
        const newStart = new Date(
          origStart.getFullYear(),
          origStart.getMonth(),
          origStart.getDate() + dayDelta,
          origStart.getHours(),
          origStart.getMinutes(),
          origStart.getSeconds(),
          origStart.getMilliseconds(),
        ).getTime();
        onMoveEvent(d.event, newStart, newStart + duration);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [days, onSelectEvent, onMoveEvent]);

  const startDrag = (ev: CalendarOccurrence, day: Date, e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const originRect = e.currentTarget.getBoundingClientRect();
    if (!ev.canEdit) {
      onSelectEvent(ev, originRect);
      return;
    }
    const next: MonthDragState = {
      event: ev,
      originDay: day,
      originRect,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      started: false,
      hoverDayIdx: null,
    };
    dragRef.current = next;
    setDrag(next);
  };

  return (
    <div className={cn('flex h-full min-h-0 flex-col bg-surface', drag?.started && 'select-none')}>
      <div className="grid shrink-0 grid-cols-7 border-b border-border bg-bg/60">
        {weekdays.map((w) => (
          <div key={w} className="border-r border-border/60 px-2 py-2 text-center text-[11px] font-semibold tracking-wide text-faint uppercase last:border-r-0 sm:text-left">
            {w}
          </div>
        ))}
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-7 grid-rows-6 overflow-hidden pb-[env(safe-area-inset-bottom)]">
        {days.map((day, idx) => {
          const inMonth = day.getMonth() === monthIndex;
          const today = isTodayLocal(day);
          const dayEvents = eventsForDay(events, day);
          const showDraft = draftPreview ? draftOccursOnDay(draftPreview, day) : false;
          const maxReal = showDraft ? MAX_VISIBLE - 1 : MAX_VISIBLE;
          const visible = dayEvents.slice(0, maxReal);
          const overflow = dayEvents.length - visible.length;
          const isDropTarget = drag?.started && drag.hoverDayIdx === idx;
          return (
            <div
              key={day.toISOString()}
              data-day-index={idx}
              onClick={(e) => onCreateOnDay(day, e.currentTarget.getBoundingClientRect())}
              className={cn(
                'group flex min-h-0 min-w-0 cursor-pointer flex-col border-r border-b border-border p-1 transition-colors hover:bg-surface-2/40 sm:p-1.5',
                (idx + 1) % 7 === 0 && 'border-r-0',
                idx >= 35 && 'border-b-0',
                !inMonth && 'bg-bg/50',
                isDropTarget && 'bg-primary-soft/60 ring-2 ring-inset ring-primary/50',
              )}
            >
              <div className="mb-1 flex items-center justify-between">
                <span
                  className={cn(
                    'grid h-6 min-w-6 place-items-center rounded-full px-1 text-[11.5px] font-medium tabular-nums',
                    today ? 'bg-primary font-semibold text-primary-fg' : inMonth ? 'text-fg' : 'text-faint',
                  )}
                >
                  {day.getDate() === 1 && !today
                    ? day.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
                    : day.getDate()}
                </span>
              </div>

              <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-hidden">
                {visible.map((ev) => {
                  const isDragged = drag?.started && drag.event.id === ev.id;
                  return (
                    <button
                      key={`${ev.id}-${day.toISOString()}`}
                      type="button"
                      onPointerDown={(e) => startDrag(ev, day, e)}
                      onClick={(e) => e.stopPropagation()}
                      title={ev.title}
                      className={cn(
                        'flex w-full items-center gap-1 rounded-[5px] border px-1.5 py-[2px] text-left text-[11px] leading-tight font-medium transition-opacity hover:opacity-85',
                        ev.canEdit ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer',
                        isDragged && 'opacity-35',
                      )}
                      style={calendarChipStyle(ev.calendarColor)}
                    >
                      {!ev.allDay && (
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: normalizeHexColor(ev.calendarColor) }}
                        />
                      )}
                      <span className="min-w-0 flex-1 truncate">
                        {!ev.allDay && (
                          <span className="mr-1 hidden font-normal opacity-80 tabular-nums lg:inline">
                            {formatShortTime(ev.startAt, timeFormat)}
                          </span>
                        )}
                        {ev.title}
                      </span>
                    </button>
                  );
                })}
                {showDraft && draftPreview && (
                  <div
                    className="flex w-full items-center gap-1 rounded-[5px] border border-dashed px-1.5 py-[2px] text-left text-[11px] leading-tight font-medium opacity-90"
                    style={{
                      ...calendarChipStyle(draftPreview.calendarColor),
                      borderStyle: 'dashed',
                      borderColor: normalizeHexColor(draftPreview.calendarColor),
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">{draftPreview.title || '(New event)'}</span>
                  </div>
                )}
                {overflow > 0 && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenOverflow(day, dayEvents, e.currentTarget.getBoundingClientRect());
                    }}
                    className="w-full rounded px-1.5 py-0.5 text-left text-[11px] font-semibold text-muted hover:bg-surface-3 hover:text-fg"
                  >
                    +{overflow} more
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Floating drag ghost pill */}
      {drag?.started &&
        createPortal(
          <div
            className="pointer-events-none fixed z-50 flex max-w-[180px] items-center gap-1.5 rounded-[6px] border px-2 py-1 text-xs font-medium shadow-pop ring-2 ring-primary/50"
            style={{
              ...calendarChipStyle(drag.event.calendarColor),
              left: drag.x + 12,
              top: drag.y + 10,
            }}
          >
            <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: normalizeHexColor(drag.event.calendarColor) }} />
            <span className="truncate">{drag.event.title}</span>
          </div>,
          document.body,
        )}
    </div>
  );
}
