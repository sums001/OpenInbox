import { useMemo } from 'react';
import { cn } from '../../lib/utils';
import { eventOccursOnDay, eventsForDay, formatShortTime, getMonthGridDays, isTodayLocal } from './date-utils';
import type { DraftPreviewData } from './EventPopover';
import { calendarChipStyle, normalizeHexColor, type CalendarOccurrence } from './types';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MAX_VISIBLE = 3;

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

export function MonthView({
  anchor,
  events,
  draftPreview,
  onSelectEvent,
  onCreateOnDay,
  onOpenOverflow,
}: {
  anchor: Date;
  events: CalendarOccurrence[];
  draftPreview?: DraftPreviewData | null;
  onSelectEvent: (event: CalendarOccurrence, anchorRect: DOMRect) => void;
  onCreateOnDay: (day: Date, anchorRect: DOMRect) => void;
  onOpenOverflow: (day: Date, dayEvents: CalendarOccurrence[], anchorRect: DOMRect) => void;
}) {
  const days = useMemo(() => getMonthGridDays(anchor), [anchor]);
  const monthIndex = anchor.getMonth();

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      <div className="grid shrink-0 grid-cols-7 border-b border-border bg-bg/60">
        {WEEKDAYS.map((w) => (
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
                {visible.map((ev) => (
                  <button
                    key={`${ev.id}-${day.toISOString()}`}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectEvent(ev, e.currentTarget.getBoundingClientRect());
                    }}
                    title={ev.title}
                    className="flex w-full items-center gap-1 rounded-[5px] border px-1.5 py-[2px] text-left text-[11px] leading-tight font-medium transition-opacity hover:opacity-85"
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
                          {formatShortTime(ev.startAt)}
                        </span>
                      )}
                      {ev.title}
                    </span>
                  </button>
                ))}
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
    </div>
  );
}
