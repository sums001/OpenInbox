import { useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '../../lib/utils';
import {
  eventOccursOnDay,
  formatHourLabel,
  formatShortTime,
  getWeekDays,
  isTodayLocal,
  layoutTimedEvents,
  MS_DAY,
  MS_MINUTE,
  startOfDayLocal,
} from './date-utils';
import type { DraftPreviewData } from './EventPopover';
import { calendarChipStyle, calendarSolidChipStyle, normalizeHexColor, type CalendarOccurrence } from './types';

const HOURS = Array.from({ length: 24 }, (_, i) => i);
const HOUR_HEIGHT = 56; // px per hour

export function TimeGridView({
  mode,
  anchor,
  events,
  draftPreview,
  onSelectEvent,
  onCreateAtSlot,
  onOpenDay,
}: {
  mode: 'week' | 'day';
  anchor: Date;
  events: CalendarOccurrence[];
  draftPreview?: DraftPreviewData | null;
  onSelectEvent: (event: CalendarOccurrence, anchorRect: DOMRect) => void;
  onCreateAtSlot: (day: Date, hour: number, minute: number, anchorRect: DOMRect) => void;
  onOpenDay?: (day: Date) => void;
}) {
  const days = useMemo(() => (mode === 'week' ? getWeekDays(anchor) : [anchor]), [mode, anchor]);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => new Date());

  // Refresh the current-time indicator line every minute.
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(id);
  }, []);

  // Scroll to ~07:30 on mount so working hours are visible immediately.
  useEffect(() => {
    if (scrollerRef.current) {
      scrollerRef.current.scrollTop = Math.max(0, 7.5 * HOUR_HEIGHT);
    }
  }, [mode]);

  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const nowTopPct = (nowMinutes / (24 * 60)) * 100;
  const hasAnyAllDay =
    days.some((d) => events.some((e) => e.allDay && eventOccursOnDay(e, d))) ||
    !!(draftPreview?.allDay && days.some((d) => {
      const dayUtc = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
      return draftPreview.startAt < dayUtc + MS_DAY && draftPreview.endAt > dayUtc;
    }));

  const handleSlotClick = (day: Date, e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const y = Math.max(0, Math.min(rect.height - 1, e.clientY - rect.top));
    const totalMinutes = (y / rect.height) * 24 * 60;
    const rounded = Math.floor(totalMinutes / 30) * 30;
    const hour = Math.floor(rounded / 60);
    const minute = rounded % 60;
    const endMinutes = Math.min(24 * 60, rounded + 60);
    const slotTop = rect.top + (rounded / (24 * 60)) * rect.height;
    const slotHeight = ((endMinutes - rounded) / (24 * 60)) * rect.height;
    onCreateAtSlot(day, hour, minute, new DOMRect(rect.left, slotTop, rect.width, Math.max(24, slotHeight)));
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      {/* Header row with day titles + all-day strip */}
      <div className="shrink-0 overflow-hidden border-b border-border bg-bg/60">
        <div className={cn('grid', mode === 'week' ? 'grid-cols-[52px_repeat(7,minmax(0,1fr))] sm:grid-cols-[64px_repeat(7,minmax(0,1fr))]' : 'grid-cols-[52px_1fr] sm:grid-cols-[64px_1fr]')}>
          <div className="border-r border-border/60" />
          {days.map((day) => {
            const today = isTodayLocal(day);
            const weekday = day.toLocaleDateString(undefined, { weekday: mode === 'week' ? 'short' : 'long' });
            return (
              <div key={day.toISOString()} className="flex flex-col items-center justify-center border-r border-border/60 py-2 last:border-r-0">
                <span className={cn('text-[11px] font-semibold tracking-wide uppercase', today ? 'text-primary-text' : 'text-faint')}>
                  {weekday}
                </span>
                <button
                  type="button"
                  onClick={() => (mode === 'week' ? onOpenDay?.(day) : undefined)}
                  className={cn(
                    'mt-0.5 grid h-8 min-w-8 place-items-center rounded-full px-1.5 text-sm font-semibold tabular-nums transition-colors',
                    today ? 'bg-primary text-primary-fg' : 'text-fg',
                    mode === 'week' && !today && 'hover:bg-surface-2',
                  )}
                >
                  {day.getDate()}
                </button>
              </div>
            );
          })}
        </div>

        {/* All-day header strip */}
        {hasAnyAllDay && (
          <div className={cn('grid border-t border-border/60', mode === 'week' ? 'grid-cols-[52px_repeat(7,minmax(0,1fr))] sm:grid-cols-[64px_repeat(7,minmax(0,1fr))]' : 'grid-cols-[52px_1fr] sm:grid-cols-[64px_1fr]')}>
            <div className="flex items-start justify-end border-r border-border/60 px-1.5 py-1.5 text-[10px] font-medium text-faint uppercase">
              All day
            </div>
            {days.map((day) => {
              const allDayEvents = events.filter((e) => e.allDay && eventOccursOnDay(e, day));
              const dayUtc = Date.UTC(day.getFullYear(), day.getMonth(), day.getDate());
              const showDraft = !!draftPreview?.allDay && draftPreview.startAt < dayUtc + MS_DAY && draftPreview.endAt > dayUtc;
              return (
                <div key={day.toISOString()} className="flex min-w-0 flex-col gap-0.5 border-r border-border/60 p-1 last:border-r-0">
                  {allDayEvents.map((ev) => (
                    <button
                      key={`${ev.id}-${day.toISOString()}`}
                      type="button"
                      onClick={(e) => onSelectEvent(ev, e.currentTarget.getBoundingClientRect())}
                      className="w-full truncate rounded-[5px] border px-1.5 py-0.5 text-left text-[11px] font-medium transition-opacity hover:opacity-85"
                      style={calendarChipStyle(ev.calendarColor)}
                    >
                      {ev.title}
                    </button>
                  ))}
                  {showDraft && draftPreview && (
                    <div
                      className="w-full truncate rounded-[5px] border border-dashed px-1.5 py-0.5 text-left text-[11px] font-medium opacity-90"
                      style={{
                        ...calendarChipStyle(draftPreview.calendarColor),
                        borderStyle: 'dashed',
                        borderColor: normalizeHexColor(draftPreview.calendarColor),
                      }}
                    >
                      {draftPreview.title || '(New event)'}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Scrollable 24-hour grid */}
      <div ref={scrollerRef} className="scroll-thin min-h-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]">
        <div
          className={cn(
            'relative grid',
            mode === 'week'
              ? 'grid-cols-[52px_repeat(7,minmax(0,1fr))] sm:grid-cols-[64px_repeat(7,minmax(0,1fr))]'
              : 'grid-cols-[52px_1fr] sm:grid-cols-[64px_1fr]',
          )}
          style={{ height: 24 * HOUR_HEIGHT }}
        >
          {/* Time axis gutter */}
          <div className="relative border-r border-border/60 select-none">
            {HOURS.map((h) => (
              <div key={h} className="relative" style={{ height: HOUR_HEIGHT }}>
                {h > 0 && (
                  <span className="absolute -top-2 right-1.5 text-[10.5px] font-medium text-faint tabular-nums sm:right-2">
                    {formatHourLabel(h)}
                  </span>
                )}
              </div>
            ))}
          </div>

          {/* Day columns */}
          {days.map((day) => {
            const today = isTodayLocal(day);
            const laidOut = layoutTimedEvents(events, day);
            const dayStart = startOfDayLocal(day).getTime();
            const dayEnd = dayStart + MS_DAY;
            const draftBlock =
              draftPreview && !draftPreview.allDay && draftPreview.startAt < dayEnd && draftPreview.endAt > dayStart
                ? (() => {
                    const s = Math.max(draftPreview.startAt, dayStart);
                    const e = Math.min(Math.max(draftPreview.endAt, draftPreview.startAt + 15 * MS_MINUTE), dayEnd);
                    return {
                      topPct: ((s - dayStart) / MS_DAY) * 100,
                      heightPct: Math.max(((e - s) / MS_DAY) * 100, (20 / (24 * 60)) * 100),
                      startAt: draftPreview.startAt,
                      endAt: draftPreview.endAt,
                    };
                  })()
                : null;

            return (
              <div
                key={day.toISOString()}
                onClick={(e) => handleSlotClick(day, e)}
                className="relative cursor-pointer border-r border-border/60 last:border-r-0"
              >
                {/* Hour & half-hour lines */}
                {HOURS.map((h) => (
                  <div key={h} className="border-b border-border/70" style={{ height: HOUR_HEIGHT }}>
                    <div className="h-1/2 border-b border-dashed border-border/40" />
                  </div>
                ))}

                {/* Current-time indicator */}
                {today && (
                  <div
                    className="pointer-events-none absolute inset-x-0 z-20 flex items-center"
                    style={{ top: `${nowTopPct}%` }}
                  >
                    <span className="-ml-1.5 h-2.5 w-2.5 rounded-full bg-danger shadow" />
                    <span className="h-[2px] flex-1 bg-danger" />
                  </div>
                )}

                {/* Draft preview block */}
                {draftBlock && draftPreview && (
                  <div
                    className="pointer-events-none absolute inset-x-0.5 z-30 flex flex-col overflow-hidden rounded-[6px] border-2 border-dashed px-1.5 py-0.5 text-left shadow-pop"
                    style={{
                      ...calendarSolidChipStyle(draftPreview.calendarColor),
                      borderColor: normalizeHexColor(draftPreview.calendarColor),
                      top: `${draftBlock.topPct}%`,
                      height: `${draftBlock.heightPct}%`,
                      minHeight: 22,
                    }}
                  >
                    <span className="truncate text-[11.5px] leading-tight font-semibold">
                      {draftPreview.title || '(New event)'}
                    </span>
                    <span className="truncate text-[10.5px] leading-tight opacity-85 tabular-nums">
                      {formatShortTime(draftBlock.startAt)} – {formatShortTime(draftBlock.endAt)}
                    </span>
                  </div>
                )}

                {/* Positioned overlapping events */}
                {laidOut.map(({ event: ev, topPct, heightPct, col, totalCols }) => {
                  const widthPct = 100 / totalCols;
                  const leftPct = col * widthPct;
                  const short = heightPct < 2.6;
                  return (
                    <button
                      key={`${ev.id}-${day.toISOString()}`}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectEvent(ev, e.currentTarget.getBoundingClientRect());
                      }}
                      className="absolute z-10 flex flex-col overflow-hidden rounded-[6px] px-1.5 py-0.5 text-left transition-opacity hover:z-30 hover:opacity-95 focus-visible:z-30"
                      style={{
                        ...calendarSolidChipStyle(ev.calendarColor),
                        top: `${topPct}%`,
                        height: `${heightPct}%`,
                        left: `calc(${leftPct}% + 2px)`,
                        width: `calc(${widthPct}% - 4px)`,
                        minHeight: 20,
                      }}
                    >
                      <span className="truncate text-[11.5px] leading-tight font-semibold">{ev.title}</span>
                      {!short && (
                        <span className="truncate text-[10.5px] leading-tight opacity-80 tabular-nums">
                          {formatShortTime(ev.startAt)} – {formatShortTime(ev.endAt)}
                        </span>
                      )}
                      {!short && ev.location && heightPct > 4 && (
                        <span className="truncate text-[10.5px] leading-tight opacity-75">{ev.location}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
