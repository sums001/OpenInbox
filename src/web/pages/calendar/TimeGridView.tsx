import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  type TimeFormat,
  type WeekStart,
} from './date-utils';
import type { DraftPreviewData } from './EventPopover';
import { calendarChipStyle, calendarSolidChipStyle, normalizeHexColor, type CalendarOccurrence } from './types';

const HOURS = Array.from({ length: 24 }, (_, i) => i);
const HOUR_HEIGHT = 56; // px per hour
const DRAG_THRESHOLD = 5; // px before mouse click becomes drag
const TOUCH_TAP_SLOP = 8; // px before touch tap becomes scroll/cancel
const TOUCH_LONG_PRESS_MS = 400; // ms hold before touch drag activates

interface TouchSlotTap {
  pointerId: number;
  dayIdx: number;
  anchorMin: number;
  startX: number;
  startY: number;
  startScrollTop: number;
  cancelled: boolean;
}

interface TouchEventHold {
  pointerId: number;
  targetEl: HTMLButtonElement;
  event: CalendarOccurrence;
  dayIdx: number;
  originRect: DOMRect;
  startX: number;
  startY: number;
  startScrollTop: number;
  grabOffsetMin: number;
  durationMin: number;
  timerId: ReturnType<typeof setTimeout> | null;
}

type ActiveGesture =
  | {
      kind: 'move';
      event: CalendarOccurrence;
      originRect: DOMRect;
      pointerId: number;
      startX: number;
      startY: number;
      grabOffsetMin: number;
      durationMin: number;
      started: boolean;
      targetDayIdx: number;
      targetStartMin: number;
    }
  | {
      kind: 'resize';
      event: CalendarOccurrence;
      originRect: DOMRect;
      pointerId: number;
      startX: number;
      startY: number;
      dayIdx: number;
      startMin: number;
      started: boolean;
      targetEndMin: number;
    }
  | {
      kind: 'create';
      pointerId: number;
      startX: number;
      startY: number;
      dayIdx: number;
      anchorMin: number;
      started: boolean;
      rangeStartMin: number;
      rangeEndMin: number;
    };

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function dayAtMinutes(day: Date, minutes: number): number {
  return startOfDayLocal(day).getTime() + minutes * MS_MINUTE;
}

export function TimeGridView({
  mode,
  anchor,
  events,
  weekStart = 'monday',
  timeFormat = '24h',
  draftPreview,
  onSelectEvent,
  onCreateRange,
  onMoveOrResizeEvent,
  onOpenDay,
}: {
  mode: 'week' | 'day';
  anchor: Date;
  events: CalendarOccurrence[];
  weekStart?: WeekStart;
  timeFormat?: TimeFormat;
  draftPreview?: DraftPreviewData | null;
  onSelectEvent: (event: CalendarOccurrence, anchorRect: DOMRect) => void;
  onCreateRange: (day: Date, startAt: number, endAt: number, anchorRect: DOMRect) => void;
  onMoveOrResizeEvent: (event: CalendarOccurrence, newStartAt: number, newEndAt: number) => void;
  onOpenDay?: (day: Date) => void;
}) {
  const days = useMemo(() => (mode === 'week' ? getWeekDays(anchor, weekStart) : [anchor]), [mode, anchor, weekStart]);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const gridColumnsRef = useRef<HTMLDivElement>(null);
  const gestureRef = useRef<ActiveGesture | null>(null);
  const touchSlotTapRef = useRef<TouchSlotTap | null>(null);
  const touchEventHoldRef = useRef<TouchEventHold | null>(null);
  const [gesture, setGesture] = useState<ActiveGesture | null>(null);
  const [now, setNow] = useState(() => new Date());

  const clearTouchHold = useCallback(() => {
    const h = touchEventHoldRef.current;
    if (h?.timerId) clearTimeout(h.timerId);
    touchEventHoldRef.current = null;
  }, []);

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

  const pointToGrid = useCallback(
    (clientX: number, clientY: number) => {
      const container = gridColumnsRef.current;
      if (!container) return { dayIdx: 0, rawMin: 0, snappedMin: 0 };
      const rect = container.getBoundingClientRect();
      const colW = rect.width / days.length;
      const dayIdx = clamp(Math.floor((clientX - rect.left) / colW), 0, days.length - 1);
      const y = clamp(clientY - rect.top, 0, rect.height - 1);
      const rawMin = (y / rect.height) * 24 * 60;
      const snappedMin = clamp(Math.round(rawMin / 15) * 15, 0, 24 * 60);
      return { dayIdx, rawMin, snappedMin };
    },
    [days.length],
  );

  const syntheticRect = useCallback(
    (dayIdx: number, startMin: number, endMin: number): DOMRect => {
      const container = gridColumnsRef.current;
      if (!container) return new DOMRect(100, 100, 160, 48);
      const rect = container.getBoundingClientRect();
      const colW = rect.width / days.length;
      const left = rect.left + dayIdx * colW;
      const top = rect.top + (startMin / (24 * 60)) * rect.height;
      const height = Math.max(24, ((endMin - startMin) / (24 * 60)) * rect.height);
      return new DOMRect(left, top, colW, height);
    },
    [days.length],
  );

  useEffect(() => {
    const scroller = scrollerRef.current;
    const onScroll = () => {
      if (touchSlotTapRef.current) touchSlotTapRef.current.cancelled = true;
      clearTouchHold();
    };
    scroller?.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroller?.removeEventListener('scroll', onScroll);
      clearTouchHold();
    };
  }, [clearTouchHold]);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      // Cancel pending touch slot tap if finger moves or container scrolls.
      const tap = touchSlotTapRef.current;
      if (tap && e.pointerId === tap.pointerId) {
        const dist = Math.hypot(e.clientX - tap.startX, e.clientY - tap.startY);
        const scrollDelta = Math.abs((scrollerRef.current?.scrollTop ?? 0) - tap.startScrollTop);
        if (dist >= TOUCH_TAP_SLOP || scrollDelta >= 4) {
          tap.cancelled = true;
        }
      }

      // Cancel pending touch long-press if finger moves or container scrolls before 400ms.
      const hold = touchEventHoldRef.current;
      if (hold && e.pointerId === hold.pointerId) {
        const dist = Math.hypot(e.clientX - hold.startX, e.clientY - hold.startY);
        const scrollDelta = Math.abs((scrollerRef.current?.scrollTop ?? 0) - hold.startScrollTop);
        if (dist >= TOUCH_TAP_SLOP || scrollDelta >= 4) {
          clearTouchHold();
        }
      }

      const g = gestureRef.current;
      if (!g || e.pointerId !== g.pointerId) return;
      const dist = Math.hypot(e.clientX - g.startX, e.clientY - g.startY);
      const started = g.started || dist >= DRAG_THRESHOLD;
      if (!started) return;

      const { dayIdx, snappedMin } = pointToGrid(e.clientX, e.clientY);
      let next: ActiveGesture;
      if (g.kind === 'move') {
        const targetStartMin = clamp(
          Math.round((snappedMin - g.grabOffsetMin) / 15) * 15,
          0,
          Math.max(0, 24 * 60 - 15),
        );
        next = { ...g, started: true, targetDayIdx: dayIdx, targetStartMin };
      } else if (g.kind === 'resize') {
        const targetEndMin = clamp(snappedMin, g.startMin + 15, 24 * 60);
        next = { ...g, started: true, targetEndMin };
      } else {
        const rangeStartMin = Math.min(g.anchorMin, snappedMin);
        const rangeEndMin = Math.max(rangeStartMin + 15, Math.max(g.anchorMin + 15, snappedMin));
        next = { ...g, started: true, rangeStartMin, rangeEndMin: Math.min(24 * 60, rangeEndMin) };
      }
      gestureRef.current = next;
      setGesture(next);
    };

    const onUp = (e: PointerEvent) => {
      // Touch clean tap on empty slot.
      const tap = touchSlotTapRef.current;
      if (tap && e.pointerId === tap.pointerId) {
        touchSlotTapRef.current = null;
        const scrollDelta = Math.abs((scrollerRef.current?.scrollTop ?? 0) - tap.startScrollTop);
        if (!tap.cancelled && scrollDelta < 4) {
          const day = days[tap.dayIdx];
          const rounded = clamp(Math.floor(tap.anchorMin / 30) * 30, 0, 23 * 60);
          const endMin = Math.min(24 * 60, rounded + 60);
          onCreateRange(day, dayAtMinutes(day, rounded), dayAtMinutes(day, endMin), syntheticRect(tap.dayIdx, rounded, endMin));
        }
        return;
      }

      // Touch tap released before long-press activated -> open event bottom sheet.
      const hold = touchEventHoldRef.current;
      if (hold && e.pointerId === hold.pointerId) {
        const scrollDelta = Math.abs((scrollerRef.current?.scrollTop ?? 0) - hold.startScrollTop);
        const dist = Math.hypot(e.clientX - hold.startX, e.clientY - hold.startY);
        const { event: ev, originRect } = hold;
        clearTouchHold();
        if (dist < TOUCH_TAP_SLOP && scrollDelta < 4) {
          onSelectEvent(ev, originRect);
        }
        return;
      }

      const g = gestureRef.current;
      if (!g || e.pointerId !== g.pointerId) return;
      gestureRef.current = null;
      setGesture(null);

      if (g.kind === 'move') {
        if (!g.started) {
          onSelectEvent(g.event, g.originRect);
          return;
        }
        const targetDay = days[g.targetDayIdx];
        const newStartAt = dayAtMinutes(targetDay, g.targetStartMin);
        const newEndAt = newStartAt + Math.max(15, g.durationMin) * MS_MINUTE;
        if (newStartAt !== g.event.startAt || newEndAt !== g.event.endAt) {
          onMoveOrResizeEvent(g.event, newStartAt, newEndAt);
        }
      } else if (g.kind === 'resize') {
        if (!g.started) {
          onSelectEvent(g.event, g.originRect);
          return;
        }
        const targetDay = days[g.dayIdx];
        const newEndAt = dayAtMinutes(targetDay, g.targetEndMin);
        if (newEndAt !== g.event.endAt) {
          onMoveOrResizeEvent(g.event, g.event.startAt, newEndAt);
        }
      } else {
        const day = days[g.dayIdx];
        if (!g.started) {
          const rounded = clamp(Math.floor(g.anchorMin / 30) * 30, 0, 23 * 60);
          const endMin = Math.min(24 * 60, rounded + 60);
          onCreateRange(day, dayAtMinutes(day, rounded), dayAtMinutes(day, endMin), syntheticRect(g.dayIdx, rounded, endMin));
        } else {
          onCreateRange(
            day,
            dayAtMinutes(day, g.rangeStartMin),
            dayAtMinutes(day, g.rangeEndMin),
            syntheticRect(g.dayIdx, g.rangeStartMin, g.rangeEndMin),
          );
        }
      }
    };

    // Never treat pointercancel (native scroll taking over) as a tap or drop.
    const onCancel = (e: PointerEvent) => {
      if (touchSlotTapRef.current?.pointerId === e.pointerId) {
        touchSlotTapRef.current = null;
      }
      if (touchEventHoldRef.current?.pointerId === e.pointerId) {
        clearTouchHold();
      }
      if (gestureRef.current?.pointerId === e.pointerId) {
        gestureRef.current = null;
        setGesture(null);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
  }, [days, pointToGrid, syntheticRect, clearTouchHold, onSelectEvent, onCreateRange, onMoveOrResizeEvent]);

  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const nowTopPct = (nowMinutes / (24 * 60)) * 100;
  const hasAnyAllDay =
    days.some((d) => events.some((e) => e.allDay && eventOccursOnDay(e, d))) ||
    !!(
      draftPreview?.allDay &&
      days.some((d) => {
        const dayUtc = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
        return draftPreview.startAt < dayUtc + MS_DAY && draftPreview.endAt > dayUtc;
      })
    );

  const startMove = (ev: CalendarOccurrence, dayIdx: number, e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 && e.pointerType !== 'touch') return;
    e.stopPropagation();
    const originRect = e.currentTarget.getBoundingClientRect();
    const dayStart = startOfDayLocal(days[dayIdx]).getTime();
    const eventStartMin = clamp(Math.round((ev.startAt - dayStart) / MS_MINUTE), 0, 24 * 60 - 15);
    const { rawMin } = pointToGrid(e.clientX, e.clientY);
    const durationMin = Math.max(15, Math.round((ev.endAt - ev.startAt) / MS_MINUTE));

    // Touch: never block native scroll on pointerdown. Require 400ms long-press to move.
    if (e.pointerType === 'touch') {
      clearTouchHold();
      const targetEl = e.currentTarget;
      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startY = e.clientY;
      const grabOffsetMin = rawMin - eventStartMin;
      const timerId = ev.canEdit
        ? setTimeout(() => {
            const active = touchEventHoldRef.current;
            if (!active || active.pointerId !== pointerId) return;
            touchEventHoldRef.current = null;
            const next: ActiveGesture = {
              kind: 'move',
              event: ev,
              originRect,
              pointerId,
              startX,
              startY,
              grabOffsetMin,
              durationMin,
              started: true,
              targetDayIdx: dayIdx,
              targetStartMin: eventStartMin,
            };
            gestureRef.current = next;
            setGesture(next);
            try {
              targetEl.setPointerCapture(pointerId);
            } catch {
              // ignore if pointer is no longer active
            }
          }, TOUCH_LONG_PRESS_MS)
        : null;
      touchEventHoldRef.current = {
        pointerId,
        targetEl,
        event: ev,
        dayIdx,
        originRect,
        startX,
        startY,
        startScrollTop: scrollerRef.current?.scrollTop ?? 0,
        grabOffsetMin,
        durationMin,
        timerId,
      };
      return;
    }

    if (!ev.canEdit) {
      onSelectEvent(ev, originRect);
      return;
    }
    const next: ActiveGesture = {
      kind: 'move',
      event: ev,
      originRect,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      grabOffsetMin: rawMin - eventStartMin,
      durationMin,
      started: false,
      targetDayIdx: dayIdx,
      targetStartMin: eventStartMin,
    };
    gestureRef.current = next;
    setGesture(next);
  };

  const startResize = (ev: CalendarOccurrence, dayIdx: number, e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch' || e.button !== 0 || !ev.canEdit) return;
    e.stopPropagation();
    const card = e.currentTarget.closest('button');
    const originRect = (card ?? e.currentTarget).getBoundingClientRect();
    const dayStart = startOfDayLocal(days[dayIdx]).getTime();
    const startMin = clamp(Math.round((ev.startAt - dayStart) / MS_MINUTE), 0, 24 * 60 - 15);
    const endMin = clamp(Math.round((ev.endAt - dayStart) / MS_MINUTE), startMin + 15, 24 * 60);
    const next: ActiveGesture = {
      kind: 'resize',
      event: ev,
      originRect,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      dayIdx,
      startMin,
      started: false,
      targetEndMin: endMin,
    };
    gestureRef.current = next;
    setGesture(next);
  };

  const startCreate = (dayIdx: number, e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') {
      const { rawMin } = pointToGrid(e.clientX, e.clientY);
      const anchorMin = clamp(Math.floor(rawMin / 15) * 15, 0, 24 * 60 - 15);
      touchSlotTapRef.current = {
        pointerId: e.pointerId,
        dayIdx,
        anchorMin,
        startX: e.clientX,
        startY: e.clientY,
        startScrollTop: scrollerRef.current?.scrollTop ?? 0,
        cancelled: false,
      };
      return;
    }
    if (e.button !== 0) return;
    const { rawMin } = pointToGrid(e.clientX, e.clientY);
    const anchorMin = clamp(Math.floor(rawMin / 15) * 15, 0, 24 * 60 - 15);
    const next: ActiveGesture = {
      kind: 'create',
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      dayIdx,
      anchorMin,
      started: false,
      rangeStartMin: anchorMin,
      rangeEndMin: Math.min(24 * 60, anchorMin + 15),
    };
    gestureRef.current = next;
    setGesture(next);
  };

  const draggingActive = !!gesture?.started;

  return (
    <div
      className={cn(
        'flex h-full min-h-0 flex-col bg-surface',
        draggingActive && 'select-none',
        draggingActive && gesture?.kind === 'move' && '[&_*]:cursor-grabbing!',
        draggingActive && gesture?.kind === 'resize' && '[&_*]:cursor-ns-resize!',
      )}
    >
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
      <div
        ref={scrollerRef}
        className={cn(
          'scroll-thin min-h-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]',
          draggingActive ? 'touch-none' : 'touch-pan-y',
        )}
      >
        <div
          className={cn(
            'relative grid',
            mode === 'week'
              ? 'grid-cols-[52px_1fr] sm:grid-cols-[64px_1fr]'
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
                    {formatHourLabel(h, timeFormat)}
                  </span>
                )}
              </div>
            ))}
          </div>

          {/* Day columns container */}
          <div
            ref={gridColumnsRef}
            className={cn('relative grid', mode === 'week' ? 'grid-cols-7' : 'grid-cols-1')}
          >
            {days.map((day, dayIdx) => {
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

              const createSweep =
                gesture?.kind === 'create' && gesture.started && gesture.dayIdx === dayIdx
                  ? {
                      startAt: dayAtMinutes(day, gesture.rangeStartMin),
                      endAt: dayAtMinutes(day, gesture.rangeEndMin),
                      topPct: (gesture.rangeStartMin / (24 * 60)) * 100,
                      heightPct: Math.max(((gesture.rangeEndMin - gesture.rangeStartMin) / (24 * 60)) * 100, (15 / (24 * 60)) * 100),
                    }
                  : null;

              const moveGhost =
                gesture?.kind === 'move' && gesture.started && gesture.targetDayIdx === dayIdx
                  ? (() => {
                      const startAt = dayAtMinutes(day, gesture.targetStartMin);
                      const endAt = startAt + Math.max(15, gesture.durationMin) * MS_MINUTE;
                      const clampedEnd = Math.min(endAt, dayEnd);
                      return {
                        event: gesture.event,
                        startAt,
                        endAt,
                        topPct: (gesture.targetStartMin / (24 * 60)) * 100,
                        heightPct: Math.max(((clampedEnd - startAt) / MS_DAY) * 100, (15 / (24 * 60)) * 100),
                      };
                    })()
                  : null;

              const resizeGhost =
                gesture?.kind === 'resize' && gesture.started && gesture.dayIdx === dayIdx
                  ? {
                      event: gesture.event,
                      startAt: dayAtMinutes(day, gesture.startMin),
                      endAt: dayAtMinutes(day, gesture.targetEndMin),
                      topPct: (gesture.startMin / (24 * 60)) * 100,
                      heightPct: Math.max(((gesture.targetEndMin - gesture.startMin) / (24 * 60)) * 100, (15 / (24 * 60)) * 100),
                    }
                  : null;

              return (
                <div
                  key={day.toISOString()}
                  onPointerDown={(e) => startCreate(dayIdx, e)}
                  className={cn('relative cursor-default border-r border-border/60 last:border-r-0', draggingActive ? 'touch-none' : 'touch-pan-y')}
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

                  {/* Active drag-to-create sweep block */}
                  {createSweep && (
                    <div
                      className="pointer-events-none absolute inset-x-0.5 z-30 flex flex-col overflow-hidden rounded-[6px] border-2 border-dashed border-primary bg-primary-soft/85 px-1.5 py-0.5 text-left text-primary-text shadow-pop"
                      style={{ top: `${createSweep.topPct}%`, height: `${createSweep.heightPct}%`, minHeight: 20 }}
                    >
                      <span className="truncate text-[11px] font-semibold">New event</span>
                      <span className="truncate text-[10.5px] opacity-85 tabular-nums">
                        {formatShortTime(createSweep.startAt, timeFormat)} – {formatShortTime(createSweep.endAt, timeFormat)}
                      </span>
                    </div>
                  )}

                  {/* Draft preview block while New Event popover is open */}
                  {draftBlock && draftPreview && !createSweep && (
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
                        {formatShortTime(draftBlock.startAt, timeFormat)} – {formatShortTime(draftBlock.endAt, timeFormat)}
                      </span>
                    </div>
                  )}

                  {/* Live Move / Resize ghost preview */}
                  {(moveGhost || resizeGhost) && (() => {
                    const ghost = (moveGhost ?? resizeGhost)!;
                    return (
                      <div
                        className="pointer-events-none absolute inset-x-0.5 z-30 flex flex-col overflow-hidden rounded-[6px] px-1.5 py-0.5 text-left opacity-95 ring-2 ring-primary shadow-pop scale-[1.01]"
                        style={{
                          ...calendarSolidChipStyle(ghost.event.calendarColor),
                          top: `${ghost.topPct}%`,
                          height: `${ghost.heightPct}%`,
                          minHeight: 20,
                        }}
                      >
                        <span className="truncate text-[11.5px] leading-tight font-semibold">{ghost.event.title}</span>
                        <span className="truncate text-[10.5px] leading-tight opacity-90 tabular-nums">
                          {formatShortTime(ghost.startAt, timeFormat)} – {formatShortTime(ghost.endAt, timeFormat)}
                        </span>
                      </div>
                    );
                  })()}

                  {/* Positioned overlapping events */}
                  {laidOut.map(({ event: ev, topPct, heightPct, col, totalCols }) => {
                    const widthPct = 100 / totalCols;
                    const leftPct = col * widthPct;
                    const short = heightPct < 2.6;
                    const isBeingDragged =
                      gesture?.started &&
                      (gesture.kind === 'move' || gesture.kind === 'resize') &&
                      gesture.event.id === ev.id;
                    return (
                      <button
                        key={`${ev.id}-${day.toISOString()}`}
                        type="button"
                        onPointerDown={(e) => startMove(ev, dayIdx, e)}
                        className={cn(
                          'group/ev absolute z-10 flex flex-col overflow-hidden rounded-[6px] px-1.5 py-0.5 text-left transition-opacity hover:z-30 hover:opacity-95 focus-visible:z-30',
                          'cursor-pointer',
                          draggingActive ? 'touch-none' : 'touch-pan-y',
                          isBeingDragged && 'pointer-events-none opacity-25',
                        )}
                        style={{
                          ...calendarSolidChipStyle(ev.calendarColor),
                          ...(isBeingDragged ? { borderStyle: 'dashed' } : {}),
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
                            {formatShortTime(ev.startAt, timeFormat)} – {formatShortTime(ev.endAt, timeFormat)}
                          </span>
                        )}
                        {!short && ev.location && heightPct > 4 && (
                          <span className="truncate text-[10.5px] leading-tight opacity-75">{ev.location}</span>
                        )}
                        {ev.canEdit && (
                          <div
                            onPointerDown={(e) => startResize(ev, dayIdx, e)}
                            aria-label="Resize event"
                            className="absolute inset-x-0 bottom-0 flex h-2 cursor-ns-resize items-end justify-center pb-0.5 [@media(pointer:coarse)]:hidden"
                          >
                            <span className="block h-0.5 w-6 rounded-full bg-current opacity-0 transition-opacity group-hover/ev:opacity-60" />
                          </div>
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
    </div>
  );
}
