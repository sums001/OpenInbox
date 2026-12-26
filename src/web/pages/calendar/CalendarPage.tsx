import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { CalendarPlus, ChevronLeft, ChevronRight, Menu as MenuIcon } from 'lucide-react';
import { cn, storageGet, storageSet } from '../../lib/utils';
import { Button, IconButton } from '../../components/ui/button';
import { SegmentedControl, Select } from '../../components/ui/form';
import { ConfirmDialog, useToast } from '../../components/ui/overlay';
import { AgendaView } from './AgendaView';
import {
  CalendarFormModal,
  DayOverflowDialog,
  EventFormModal,
  EventQuickView,
  occurrenceToFormValues,
  SubscriptionFormModal,
} from './CalendarModals';
import { CalendarSidebar } from './CalendarSidebar';
import {
  addPeriod,
  formatToolbarTitle,
  localTimezone,
  pad2,
  toLocalDateInput,
  viewDateRange,
} from './date-utils';
import { useMockCalendarStore } from './mock-data';
import { MonthView } from './MonthView';
import { TimeGridView } from './TimeGridView';
import type { CalendarOccurrence, CalendarRecord, CalendarSubscriptionRecord, CalendarView, EventFormValues } from './types';

const VIEW_KEY = 'oi.calendar.view';

const VIEW_OPTIONS: { value: CalendarView; label: string }[] = [
  { value: 'month', label: 'Month' },
  { value: 'week', label: 'Week' },
  { value: 'day', label: 'Day' },
  { value: 'agenda', label: 'Agenda' },
];

function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  return t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName);
}

export default function CalendarPage() {
  const toast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const [view, setViewState] = useState<CalendarView>(() => {
    const saved = storageGet<string>(VIEW_KEY, 'month');
    return saved === 'month' || saved === 'week' || saved === 'day' || saved === 'agenda' ? saved : 'month';
  });
  const [anchor, setAnchor] = useState<Date>(() => new Date());
  const [drawer, setDrawer] = useState(false);

  const [selectedEvent, setSelectedEvent] = useState<CalendarOccurrence | null>(null);
  const [overflowDay, setOverflowDay] = useState<{ day: Date; events: CalendarOccurrence[] } | null>(null);

  const [eventModal, setEventModal] = useState<{ open: boolean; mode: 'create' | 'edit'; eventId: number | null; initial: EventFormValues } | null>(null);
  const [calModal, setCalModal] = useState<{ open: boolean; calendar: CalendarRecord | null }>({ open: false, calendar: null });
  const [deletingCal, setDeletingCal] = useState<CalendarRecord | null>(null);
  const [subModal, setSubModal] = useState<{ open: boolean; subscription: CalendarSubscriptionRecord | null }>({ open: false, subscription: null });
  const [deletingSub, setDeletingSub] = useState<CalendarSubscriptionRecord | null>(null);

  const setView = useCallback((v: CalendarView) => {
    setViewState(v);
    storageSet(VIEW_KEY, v);
  }, []);

  const range = useMemo(() => viewDateRange(view, anchor), [view, anchor]);
  const store = useMockCalendarStore(range.startMs, range.endMs);

  const writableCalendars = useMemo(
    () => store.calendars.filter((c) => c.isOwner || c.permission === 'write'),
    [store.calendars],
  );
  const defaultCalendarId = useMemo(
    () => writableCalendars.find((c) => c.isDefault)?.id ?? writableCalendars[0]?.id ?? 0,
    [writableCalendars],
  );

  const makeDefaultEventForm = useCallback(
    (day?: Date, startHour?: number, startMin = 0): EventFormValues => {
      const targetDay = day ?? anchor;
      const dateStr = toLocalDateInput(targetDay);
      const now = new Date();
      const hour = startHour ?? Math.min(22, Math.max(8, now.getHours() + 1));
      const endHour = Math.min(23, hour + 1);
      return {
        calendarId: defaultCalendarId,
        title: '',
        description: '',
        location: '',
        allDay: false,
        startDate: dateStr,
        startTime: `${pad2(hour)}:${pad2(startMin)}`,
        endDate: dateStr,
        endTime: `${pad2(endHour)}:${pad2(startMin)}`,
        timezone: localTimezone(),
        freq: 'NONE',
        endType: 'never',
        untilDate: '',
        count: 10,
      };
    },
    [anchor, defaultCalendarId],
  );

  const openNewEvent = useCallback(
    (day?: Date, startHour?: number, startMin = 0) => {
      setEventModal({ open: true, mode: 'create', eventId: null, initial: makeDefaultEventForm(day, startHour, startMin) });
    },
    [makeDefaultEventForm],
  );

  const openEditEvent = useCallback((ev: CalendarOccurrence) => {
    setSelectedEvent(null);
    setEventModal({ open: true, mode: 'edit', eventId: ev.eventId, initial: occurrenceToFormValues(ev) });
  }, []);

  // Support CommandPalette navigation (?new=1) and live event (oi:calendar-new).
  useEffect(() => {
    if (searchParams.get('new') === '1' && defaultCalendarId) {
      openNewEvent();
      const next = new URLSearchParams(searchParams);
      next.delete('new');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams, defaultCalendarId, openNewEvent]);

  useEffect(() => {
    const onNew = () => openNewEvent();
    window.addEventListener('oi:calendar-new', onNew);
    return () => window.removeEventListener('oi:calendar-new', onNew);
  }, [openNewEvent]);

  // Keyboard shortcuts.
  useEffect(() => {
    const anyModal = !!eventModal?.open || !!selectedEvent || !!overflowDay || calModal.open || !!deletingCal || subModal.open || !!deletingSub;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (drawer && !anyModal) setDrawer(false);
        return;
      }
      if (anyModal || isTyping(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      switch (e.key) {
        case 't':
          setAnchor(new Date());
          break;
        case 'm':
          setView('month');
          break;
        case 'w':
          setView('week');
          break;
        case 'd':
          setView('day');
          break;
        case 'a':
          setView('agenda');
          break;
        case 'n':
          e.preventDefault();
          openNewEvent();
          break;
        case '[':
        case 'ArrowLeft':
          setAnchor((d) => addPeriod(view, d, -1));
          break;
        case ']':
        case 'ArrowRight':
          setAnchor((d) => addPeriod(view, d, 1));
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [view, setView, openNewEvent, drawer, eventModal, selectedEvent, overflowDay, calModal.open, deletingCal, subModal.open, deletingSub]);

  const title = formatToolbarTitle(view, anchor);

  return (
    <div className="flex h-full min-h-0">
      {/* Mobile sidebar backdrop */}
      <div
        className={cn('fixed inset-0 z-30 bg-scrim md:hidden', drawer ? 'block animate-fade-in' : 'hidden')}
        onClick={() => setDrawer(false)}
      />

      {/* Sidebar */}
      <aside
        className={cn(
          'fixed inset-y-0 left-0 z-40 w-[296px] bg-bg shadow-pop transition-transform md:static md:z-auto md:w-64 md:shrink-0 md:translate-x-0 md:border-r md:border-border md:shadow-none',
          drawer ? 'translate-x-0' : '-translate-x-full',
        )}
      >
        <CalendarSidebar
          activeDate={anchor}
          onSelectDate={(d) => setAnchor(d)}
          calendars={store.calendars}
          subscriptions={store.subscriptions}
          events={store.events}
          refreshingSubId={store.refreshingSubId}
          onNewEvent={() => openNewEvent()}
          onToggleCalendar={(cal) => store.toggleCalendar(cal.id)}
          onNewCalendar={() => setCalModal({ open: true, calendar: null })}
          onEditCalendar={(cal) => setCalModal({ open: true, calendar: cal })}
          onSetDefaultCalendar={(cal) => {
            store.updateCalendar(cal.id, { isDefault: true });
            toast.success(`${cal.name} set as default`);
          }}
          onDeleteCalendar={(cal) => setDeletingCal(cal)}
          onToggleSubscription={(sub) => store.toggleSubscription(sub.id)}
          onNewSubscription={() => setSubModal({ open: true, subscription: null })}
          onEditSubscription={(sub) => setSubModal({ open: true, subscription: sub })}
          onRefreshSubscription={(sub) => {
            store.refreshSubscription(sub.id).then(() => toast.success(`Refreshed ${sub.name}`));
          }}
          onDeleteSubscription={(sub) => setDeletingSub(sub)}
          onClose={drawer ? () => setDrawer(false) : undefined}
        />
      </aside>

      {/* Main calendar panel */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Toolbar */}
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-bg px-3 py-2 sm:flex-nowrap sm:gap-3 sm:px-4">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setDrawer(true)}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-muted hover:bg-surface-2 hover:text-fg md:hidden"
              aria-label="Open calendar sidebar"
            >
              <MenuIcon className="h-5 w-5" />
            </button>
            <Button size="sm" onClick={() => setAnchor(new Date())}>
              Today
            </Button>
            <div className="flex items-center">
              <IconButton label="Previous" shortcut="[" onClick={() => setAnchor((d) => addPeriod(view, d, -1))}>
                <ChevronLeft />
              </IconButton>
              <IconButton label="Next" shortcut="]" onClick={() => setAnchor((d) => addPeriod(view, d, 1))}>
                <ChevronRight />
              </IconButton>
            </div>
          </div>

          <h1 className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-[-0.015em] text-fg sm:text-[17px]">
            {title}
          </h1>

          <div className="flex items-center gap-2">
            <div className="hidden sm:block">
              <SegmentedControl value={view} options={VIEW_OPTIONS} onChange={setView} />
            </div>
            <div className="w-28 sm:hidden">
              <Select
                aria-label="Calendar view"
                value={view}
                onChange={(e) => setView(e.target.value as CalendarView)}
                className="h-8 text-[12.5px]"
              >
                {VIEW_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            </div>
            <Button
              variant="primary"
              size="sm"
              icon={<CalendarPlus className="h-4 w-4" />}
              onClick={() => openNewEvent()}
              className="shrink-0"
            >
              <span className="hidden sm:inline">New Event</span>
              <span className="sm:hidden">New</span>
            </Button>
          </div>
        </div>

        {/* Active View */}
        <div className="min-h-0 flex-1 overflow-hidden">
          {view === 'month' && (
            <MonthView
              anchor={anchor}
              events={store.events}
              onSelectEvent={setSelectedEvent}
              onCreateOnDay={(d) => openNewEvent(d)}
              onOpenOverflow={(day, dayEvents) => setOverflowDay({ day, events: dayEvents })}
            />
          )}
          {view === 'week' && (
            <TimeGridView
              mode="week"
              anchor={anchor}
              events={store.events}
              onSelectEvent={setSelectedEvent}
              onCreateAtSlot={(d, h, m) => openNewEvent(d, h, m)}
              onOpenDay={(d) => {
                setAnchor(d);
                setView('day');
              }}
            />
          )}
          {view === 'day' && (
            <TimeGridView
              mode="day"
              anchor={anchor}
              events={store.events}
              onSelectEvent={setSelectedEvent}
              onCreateAtSlot={(d, h, m) => openNewEvent(d, h, m)}
            />
          )}
          {view === 'agenda' && (
            <AgendaView
              anchor={anchor}
              events={store.events}
              onSelectEvent={setSelectedEvent}
              onNewEvent={() => openNewEvent()}
            />
          )}
        </div>
      </section>

      {/* Modals & Popovers */}
      <EventQuickView
        event={selectedEvent}
        onClose={() => setSelectedEvent(null)}
        onEdit={openEditEvent}
        onDelete={(ev) => {
          store.deleteEvent(ev.eventId);
          setSelectedEvent(null);
          toast.success('Event deleted');
        }}
      />

      <DayOverflowDialog
        day={overflowDay?.day ?? null}
        events={overflowDay?.events ?? []}
        onClose={() => setOverflowDay(null)}
        onSelectEvent={(ev) => setSelectedEvent(ev)}
        onCreateOnDay={(d) => openNewEvent(d)}
      />

      {eventModal && (
        <EventFormModal
          open={eventModal.open}
          mode={eventModal.mode}
          initial={eventModal.initial}
          calendars={writableCalendars}
          onClose={() => setEventModal(null)}
          onSubmit={(values, rrule) => {
            store.saveEvent(eventModal.eventId, values, rrule);
            setEventModal(null);
            toast.success(eventModal.mode === 'create' ? 'Event created' : 'Event updated');
          }}
        />
      )}

      <CalendarFormModal
        open={calModal.open}
        calendar={calModal.calendar}
        onClose={() => setCalModal({ open: false, calendar: null })}
        onSubmit={(data) => {
          if (calModal.calendar) {
            store.updateCalendar(calModal.calendar.id, data);
            toast.success('Calendar updated');
          } else {
            store.createCalendar(data);
            toast.success('Calendar created');
          }
          setCalModal({ open: false, calendar: null });
        }}
      />

      <ConfirmDialog
        open={!!deletingCal}
        onClose={() => setDeletingCal(null)}
        onConfirm={() => {
          if (!deletingCal) return;
          store.deleteCalendar(deletingCal.id);
          toast.success(`Deleted ${deletingCal.name}`);
          setDeletingCal(null);
        }}
        title={`Delete “${deletingCal?.name}”?`}
        confirmLabel="Delete"
        danger
      >
        All events in this calendar will be permanently removed.
      </ConfirmDialog>

      <SubscriptionFormModal
        open={subModal.open}
        subscription={subModal.subscription}
        onClose={() => setSubModal({ open: false, subscription: null })}
        onSubmit={(data) => {
          if (subModal.subscription) {
            store.updateSubscription(subModal.subscription.id, { name: data.name, color: data.color });
            toast.success('Subscription updated');
          } else {
            store.createSubscription(data);
            toast.success('Subscribed to feed');
          }
          setSubModal({ open: false, subscription: null });
        }}
      />

      <ConfirmDialog
        open={!!deletingSub}
        onClose={() => setDeletingSub(null)}
        onConfirm={() => {
          if (!deletingSub) return;
          store.deleteSubscription(deletingSub.id);
          toast.success(`Unsubscribed from ${deletingSub.name}`);
          setDeletingSub(null);
        }}
        title={`Unsubscribe from “${deletingSub?.name}”?`}
        confirmLabel="Unsubscribe"
        danger
      >
        This feed and its cached events will be removed from your calendar view.
      </ConfirmDialog>
    </div>
  );
}
