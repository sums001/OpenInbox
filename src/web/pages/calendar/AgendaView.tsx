import { useMemo } from 'react';
import { CalendarDays, CalendarPlus, MapPin, Repeat } from 'lucide-react';
import { cn } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/misc';
import { htmlToPlainText } from '../../../shared/html-sanitize';
import { formatRruleSummary } from '../../../shared/rrule';
import { addDaysLocal, eventsForDay, formatShortTime, isTodayLocal, startOfDayLocal, type TimeFormat } from './date-utils';
import { calendarChipStyle, normalizeHexColor, type CalendarOccurrence } from './types';

export function AgendaView({
  anchor,
  events,
  timeFormat = '24h',
  onSelectEvent,
  onNewEvent,
}: {
  anchor: Date;
  events: CalendarOccurrence[];
  timeFormat?: TimeFormat;
  onSelectEvent: (event: CalendarOccurrence, anchorRect: DOMRect) => void;
  onNewEvent: () => void;
}) {
  const groups = useMemo(() => {
    const start = startOfDayLocal(anchor);
    const out: { day: Date; items: CalendarOccurrence[] }[] = [];
    for (let i = 0; i <= 30; i++) {
      const day = addDaysLocal(start, i);
      const items = eventsForDay(events, day);
      if (items.length > 0) out.push({ day, items });
    }
    return out;
  }, [anchor, events]);

  if (groups.length === 0) {
    return (
      <div className="flex h-full items-center justify-center bg-surface">
        <EmptyState
          icon={<CalendarDays />}
          title="No upcoming events"
          action={
            <Button variant="primary" icon={<CalendarPlus className="h-4 w-4" />} onClick={onNewEvent}>
              New event
            </Button>
          }
        >
          Nothing is scheduled over the next 30 days across your visible calendars.
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="scroll-thin h-full overflow-y-auto bg-surface">
      <div className="mx-auto max-w-3xl pb-[max(2.5rem,env(safe-area-inset-bottom))]">
        {groups.map(({ day, items }) => {
          const today = isTodayLocal(day);
          return (
            <section key={day.toISOString()} className="border-b border-border last:border-b-0">
              <div className="sticky top-0 z-10 flex items-center gap-2.5 border-b border-border/60 bg-bg/95 px-4 py-2 backdrop-blur-sm sm:px-6">
                <span
                  className={cn(
                    'grid h-7 min-w-7 place-items-center rounded-full px-1.5 text-xs font-semibold tabular-nums',
                    today ? 'bg-primary text-primary-fg' : 'bg-surface-2 text-fg',
                  )}
                >
                  {day.getDate()}
                </span>
                <span className={cn('text-[13px] font-semibold', today ? 'text-primary-text' : 'text-fg')}>
                  {today ? 'Today · ' : ''}
                  {day.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
                </span>
              </div>
              <div className="divide-y divide-border/60">
                {items.map((ev) => {
                  const repeat = ev.rrule ? formatRruleSummary(ev.rrule) : null;
                  return (
                    <button
                      key={`${ev.id}-${day.toISOString()}`}
                      type="button"
                      onClick={(e) => onSelectEvent(ev, e.currentTarget.getBoundingClientRect())}
                      className="flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-2/60 sm:gap-4 sm:px-6"
                    >
                      <div className="w-[82px] shrink-0 pt-0.5 text-xs text-muted tabular-nums sm:w-[116px]">
                        {ev.allDay ? (
                          <span className="font-medium text-fg">All day</span>
                        ) : (
                          <>
                            <div className="font-medium text-fg">{formatShortTime(ev.startAt, timeFormat)}</div>
                            <div>{formatShortTime(ev.endAt, timeFormat)}</div>
                          </>
                        )}
                      </div>
                      <span
                        className="mt-1 h-9 w-1 shrink-0 rounded-full"
                        style={{ backgroundColor: normalizeHexColor(ev.calendarColor) }}
                        aria-hidden
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-[14px] font-semibold text-fg">{ev.title}</span>
                          <span
                            className="inline-flex h-[18px] items-center rounded border px-1.5 text-[10.5px] font-medium"
                            style={calendarChipStyle(ev.calendarColor)}
                          >
                            {ev.calendarName}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted">
                          {ev.location && (
                            <span className="inline-flex items-center gap-1 truncate">
                              <MapPin className="h-3 w-3 shrink-0 text-faint" />
                              {ev.location}
                            </span>
                          )}
                          {repeat && (
                            <span className="inline-flex items-center gap-1">
                              <Repeat className="h-3 w-3 shrink-0 text-faint" />
                              {repeat}
                            </span>
                          )}
                        </div>
                        {ev.description && <p className="line-clamp-2 text-xs text-muted">{htmlToPlainText(ev.description)}</p>}
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
