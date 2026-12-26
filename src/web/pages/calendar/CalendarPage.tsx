import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router';
import { Calendar as CalendarIcon, CalendarPlus, ChevronLeft, ChevronRight, Menu as MenuIcon, Share2, Globe, Repeat } from 'lucide-react';
import { cn, storageGet, storageSet } from '../../lib/utils';
import { errorText, post } from '../../lib/api';
import { useRefreshSession, useSession } from '../../lib/session';
import { Button, IconButton } from '../../components/ui/button';
import { SegmentedControl, Select } from '../../components/ui/form';
import { Alert, Card, PageSpinner, Spinner } from '../../components/ui/misc';
import { ConfirmDialog, useToast } from '../../components/ui/overlay';
import { singleKeysOn } from '../mail/CommandPalette';
import { AgendaView } from './AgendaView';
import {
  CalendarFormModal,
  occurrenceToFormValues,
  SharedColorModal,
  SubscriptionFormModal,
} from './CalendarModals';
import { CalendarSidebar } from './CalendarSidebar';
import {
  addPeriod,
  formatToolbarTitle,
  localTimezone,
  MS_DAY,
  pad2,
  parseDateInputUtc,
  parseLocalDateTime,
  toLocalDateInput,
  viewDateRange,
} from './date-utils';
import {
  useCalendarEvents,
  useCalendars,
  useCreateCalendar,
  useCreateEvent,
  useCreateSubscription,
  useDeleteCalendar,
  useDeleteEvent,
  useDeleteSubscription,
  useRefreshSubscription,
  useRemoveCalendarShare,
  useToggleCalendarVisibility,
  useUpdateCalendar,
  useUpdateCalendarShare,
  useUpdateEvent,
  useUpdateSubscription,
} from './data';
import { EventFloatingComposer } from './EventFloatingComposer';
import { AnchoredSurface, DayOverflowPopover, EventPopover, type DraftPreviewData } from './EventPopover';
import { MonthView } from './MonthView';
import { ShareCalendarModal } from './ShareCalendarModal';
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

type PopoverState =
  | { kind: 'view'; event: CalendarOccurrence; rect: DOMRect }
  | { kind: 'create'; initial: EventFormValues; rect: DOMRect }
  | { kind: 'edit'; event: CalendarOccurrence; initial: EventFormValues; rect: DOMRect };

export default function CalendarPage() {
  const { data: session } = useSession();
  const refreshSession = useRefreshSession();
  const navigate = useNavigate();
  const toast = useToast();
  const [setupBusy, setSetupBusy] = useState<'enable' | 'disable' | null>(null);
  const calendarUserState = session?.user?.calendarEnabled;
  const calendarGlobalEnabled = session?.calendarGlobalEnabled !== false;
  const weekStart = session?.user?.calendarWeekStart ?? 'monday';
  const timeFormat = session?.user?.calendarTimeFormat ?? '24h';
  const calendarActive = calendarGlobalEnabled && calendarUserState === true;

  const [searchParams, setSearchParams] = useSearchParams();
  const [view, setViewState] = useState<CalendarView>(() => {
    const saved = storageGet<string>(VIEW_KEY, 'month');
    return saved === 'month' || saved === 'week' || saved === 'day' || saved === 'agenda' ? saved : 'month';
  });
  const [anchor, setAnchor] = useState<Date>(() => new Date());
  const [drawer, setDrawer] = useState(false);

  const [popover, setPopover] = useState<PopoverState | null>(null);
  const [draftPreview, setDraftPreview] = useState<DraftPreviewData | null>(null);
  const [overflowPopover, setOverflowPopover] = useState<{ day: Date; events: CalendarOccurrence[]; rect: DOMRect } | null>(null);
  const [floatingComposer, setFloatingComposer] = useState<{ open: boolean; mode: 'create' | 'edit'; eventId: number | null; initial: EventFormValues } | null>(null);
  const [pendingDragScope, setPendingDragScope] = useState<{ ev: CalendarOccurrence; newStartAt: number; newEndAt: number } | null>(null);
  const swallowNextGridClickRef = useRef(0);

  const [calModal, setCalModal] = useState<{ open: boolean; calendar: CalendarRecord | null }>({ open: false, calendar: null });
  const [deletingCal, setDeletingCal] = useState<CalendarRecord | null>(null);
  const [sharingCal, setSharingCal] = useState<CalendarRecord | null>(null);
  const [coloringSharedCal, setColoringSharedCal] = useState<CalendarRecord | null>(null);
  const [leavingSharedCal, setLeavingSharedCal] = useState<CalendarRecord | null>(null);
  const [subModal, setSubModal] = useState<{ open: boolean; subscription: CalendarSubscriptionRecord | null }>({ open: false, subscription: null });
  const [deletingSub, setDeletingSub] = useState<CalendarSubscriptionRecord | null>(null);

  const setView = useCallback((v: CalendarView) => {
    setViewState(v);
    storageSet(VIEW_KEY, v);
    setPopover(null);
    setDraftPreview(null);
    setOverflowPopover(null);
  }, []);

  const range = useMemo(() => viewDateRange(view, anchor, weekStart), [view, anchor, weekStart]);
  const calendarsQuery = useCalendars(calendarActive);
  const eventsQuery = useCalendarEvents(range.startMs, range.endMs, calendarActive);

  const toggleCalendar = useToggleCalendarVisibility();
  const createCalendar = useCreateCalendar();
  const updateCalendar = useUpdateCalendar();
  const deleteCalendar = useDeleteCalendar();
  const createEvent = useCreateEvent();
  const updateEvent = useUpdateEvent();
  const deleteEvent = useDeleteEvent();
  const updateShare = useUpdateCalendarShare();
  const removeShare = useRemoveCalendarShare();
  const createSubscription = useCreateSubscription();
  const updateSubscription = useUpdateSubscription();
  const refreshSubscription = useRefreshSubscription();
  const deleteSubscription = useDeleteSubscription();

  const calendars = useMemo(() => calendarsQuery.data?.calendars ?? [], [calendarsQuery.data]);
  const subscriptions = useMemo(() => calendarsQuery.data?.subscriptions ?? [], [calendarsQuery.data]);
  const events = useMemo(() => eventsQuery.data?.events ?? [], [eventsQuery.data]);

  const writableCalendars = useMemo(
    () => calendars.filter((c) => c.isOwner || c.permission === 'write'),
    [calendars],
  );
  const defaultCalendarId = useMemo(
    () => writableCalendars.find((c) => c.isDefault)?.id ?? writableCalendars[0]?.id ?? 0,
    [writableCalendars],
  );

  const makeDefaultEventForm = useCallback(
    (day?: Date, startHour?: number, startMin = 0, durationMin = 60): EventFormValues => {
      const targetDay = day ?? anchor;
      const dateStr = toLocalDateInput(targetDay);
      const now = new Date();
      const hour = startHour ?? Math.min(22, Math.max(8, now.getHours() + 1));
      const startDateObj = new Date(targetDay.getFullYear(), targetDay.getMonth(), targetDay.getDate(), hour, startMin, 0, 0);
      const endDateObj = new Date(startDateObj.getTime() + durationMin * 60_000);
      return {
        calendarId: defaultCalendarId,
        title: '',
        description: '',
        location: '',
        allDay: false,
        startDate: dateStr,
        startTime: `${pad2(startDateObj.getHours())}:${pad2(startDateObj.getMinutes())}`,
        endDate: toLocalDateInput(endDateObj),
        endTime: `${pad2(endDateObj.getHours())}:${pad2(endDateObj.getMinutes())}`,
        timezone: localTimezone(),
        rrule: null,
        freq: 'NONE',
        endType: 'never',
        untilDate: '',
        count: 10,
      };
    },
    [anchor, defaultCalendarId],
  );

  const closePopover = useCallback(() => {
    setPopover(null);
    setDraftPreview(null);
  }, []);

  // Floating corner composer for "+ New Event" button and `n` shortcut.
  const openFloatingComposer = useCallback(
    (day?: Date) => {
      if (!defaultCalendarId) return;
      closePopover();
      setOverflowPopover(null);
      setPendingDragScope(null);
      setFloatingComposer({ open: true, mode: 'create', eventId: null, initial: makeDefaultEventForm(day) });
    },
    [defaultCalendarId, closePopover, makeDefaultEventForm],
  );

  // Anchored popover for clicking an empty grid slot, dragged time range, or day cell.
  const openCreatePopover = useCallback(
    (day: Date, rect: DOMRect, startHour?: number, startMin = 0, allDay = false) => {
      if (!defaultCalendarId) return;
      setFloatingComposer(null);
      setOverflowPopover(null);
      setPendingDragScope(null);
      const initial = makeDefaultEventForm(day, startHour, startMin);
      if (allDay) initial.allDay = true;
      setPopover({ kind: 'create', initial, rect });
    },
    [defaultCalendarId, makeDefaultEventForm],
  );

  const openCreateRangePopover = useCallback(
    (day: Date, startAt: number, endAt: number, rect: DOMRect) => {
      if (!defaultCalendarId) return;
      setFloatingComposer(null);
      setOverflowPopover(null);
      setPendingDragScope(null);
      const s = new Date(startAt);
      const e = new Date(endAt);
      const initial: EventFormValues = {
        ...makeDefaultEventForm(day),
        allDay: false,
        startDate: toLocalDateInput(s),
        startTime: `${pad2(s.getHours())}:${pad2(s.getMinutes())}`,
        endDate: toLocalDateInput(e),
        endTime: `${pad2(e.getHours())}:${pad2(e.getMinutes())}`,
      };
      setPopover({ kind: 'create', initial, rect });
    },
    [defaultCalendarId, makeDefaultEventForm],
  );

  const handleMoveOrResizeEvent = useCallback(
    (ev: CalendarOccurrence, newStartAt: number, newEndAt: number) => {
      if (ev.isRecurring || ev.rrule || ev.recurrenceParentId != null) {
        setFloatingComposer(null);
        closePopover();
        setPendingDragScope({ ev, newStartAt, newEndAt });
        return;
      }
      updateEvent.mutate({ id: ev.eventId, payload: { startAt: newStartAt, endAt: newEndAt, scope: 'all' } });
    },
    [updateEvent, closePopover],
  );

  const openViewPopover = useCallback((ev: CalendarOccurrence, rect: DOMRect) => {
    setFloatingComposer(null);
    setOverflowPopover(null);
    setPendingDragScope(null);
    setDraftPreview(null);
    setPopover({ kind: 'view', event: ev, rect });
  }, []);

  // Single-window rule: clicking/tapping the grid while any event window is open ONLY dismisses it.
  const hasActiveEventWindow = !!popover || !!(floatingComposer?.open) || !!overflowPopover || !!pendingDragScope;

  const dismissAllEventWindows = useCallback(() => {
    closePopover();
    setFloatingComposer(null);
    setOverflowPopover(null);
    setPendingDragScope(null);
  }, [closePopover]);

  const handleGridPointerDownCapture = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!hasActiveEventWindow) {
        // No window open: never swallow anything.
        swallowNextGridClickRef.current = 0;
        return;
      }
      dismissAllEventWindows();
      swallowNextGridClickRef.current = Date.now() + 500;
      e.stopPropagation();
    },
    [hasActiveEventWindow, dismissAllEventWindows],
  );

  // Only swallow the click that belongs to a pointerdown which just dismissed a window. Must not
  // depend on hasActiveEventWindow: a window opened by this very click's pointerup would otherwise
  // be closed again by the trailing click event.
  const handleGridClickCapture = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (swallowNextGridClickRef.current === 0) return;
    const swallow = Date.now() < swallowNextGridClickRef.current;
    swallowNextGridClickRef.current = 0;
    if (!swallow) return;
    e.stopPropagation();
    e.preventDefault();
  }, []);

  // Support deep-link ?date=YYYY-MM-DD and CommandPalette ?new=1.
  useEffect(() => {
    const dateParam = searchParams.get('date');
    let changed = false;
    const next = new URLSearchParams(searchParams);
    if (dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      const [y, m, d] = dateParam.split('-').map(Number);
      setAnchor(new Date(y, (m || 1) - 1, d || 1));
      next.delete('date');
      changed = true;
    }
    if (searchParams.get('new') === '1' && defaultCalendarId) {
      openFloatingComposer();
      next.delete('new');
      changed = true;
    }
    if (changed) setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, defaultCalendarId, openFloatingComposer]);

  useEffect(() => {
    const onNew = () => openFloatingComposer();
    window.addEventListener('oi:calendar-new', onNew);
    return () => window.removeEventListener('oi:calendar-new', onNew);
  }, [openFloatingComposer]);

  // Keyboard shortcuts (respecting OpenInbox single-key shortcut preference).
  useEffect(() => {
    const anyModal = calModal.open || !!deletingCal || !!sharingCal || !!coloringSharedCal || !!leavingSharedCal || subModal.open || !!deletingSub;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (anyModal) return;
        if (overflowPopover) setOverflowPopover(null);
        else if (popover) closePopover();
        else if (floatingComposer?.open) setFloatingComposer(null);
        else if (drawer) setDrawer(false);
        return;
      }
      if (anyModal || isTyping(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      const letters = singleKeysOn();
      switch (e.key) {
        case 'ArrowLeft':
          setAnchor((d) => addPeriod(view, d, -1));
          break;
        case 'ArrowRight':
          setAnchor((d) => addPeriod(view, d, 1));
          break;
        case '[':
          if (letters) setAnchor((d) => addPeriod(view, d, -1));
          break;
        case ']':
          if (letters) setAnchor((d) => addPeriod(view, d, 1));
          break;
        case 't':
          if (letters) setAnchor(new Date());
          break;
        case 'm':
          if (letters) setView('month');
          break;
        case 'w':
          if (letters) setView('week');
          break;
        case 'd':
          if (letters) setView('day');
          break;
        case 'a':
          if (letters) setView('agenda');
          break;
        case 'n':
          if (letters) {
            e.preventDefault();
            openFloatingComposer();
          }
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    view,
    setView,
    openFloatingComposer,
    closePopover,
    drawer,
    popover,
    overflowPopover,
    floatingComposer,
    calModal.open,
    deletingCal,
    sharingCal,
    coloringSharedCal,
    leavingSharedCal,
    subModal.open,
    deletingSub,
  ]);

  if (!session) return <PageSpinner />;
  if (!calendarGlobalEnabled || calendarUserState === false) {
    return <Navigate to="/mail" replace />;
  }
  if (calendarUserState === null) {
    const handleEnable = async () => {
      setSetupBusy('enable');
      try {
        await post('/calendar/enable');
        await refreshSession();
        toast.success('Calendar enabled');
      } catch (e) {
        toast.error(errorText(e));
      } finally {
        setSetupBusy(null);
      }
    };
    const handleDisable = async () => {
      setSetupBusy('disable');
      try {
        await post('/calendar/disable');
        await refreshSession();
        navigate('/mail', { replace: true });
      } catch (e) {
        toast.error(errorText(e));
      } finally {
        setSetupBusy(null);
      }
    };
    return (
      <div className="flex h-full items-center justify-center bg-bg p-4 pb-[max(2rem,env(safe-area-inset-bottom))]">
        <Card className="w-full max-w-lg p-6 sm:p-8">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary-soft text-primary-text">
            <CalendarIcon className="h-5 w-5" />
          </div>
          <h1 className="mt-4 text-xl font-semibold tracking-[-0.02em] text-fg">Set up Calendar</h1>
          <p className="mt-1.5 text-[13.5px] leading-relaxed text-muted">
            Calendar is opt-in — no calendars or database rows are created until you enable it.
          </p>
          <ul className="mt-5 space-y-3 text-[13px] text-fg">
            <li className="flex items-start gap-2.5">
              <CalendarPlus className="mt-0.5 h-4 w-4 shrink-0 text-primary-text" />
              <span><strong>Multiple calendars & recurrence</strong> — organize events with custom colors, rich notes, and flexible repeating rules.</span>
            </li>
            <li className="flex items-start gap-2.5">
              <Share2 className="mt-0.5 h-4 w-4 shrink-0 text-primary-text" />
              <span><strong>Cross-domain sharing</strong> — share view or edit access with anyone on this OpenInbox instance.</span>
            </li>
            <li className="flex items-start gap-2.5">
              <Globe className="mt-0.5 h-4 w-4 shrink-0 text-primary-text" />
              <span><strong>.ics feeds & subscriptions</strong> — subscribe to external calendars and publish read-only shareable .ics links.</span>
            </li>
            <li className="flex items-start gap-2.5">
              <Repeat className="mt-0.5 h-4 w-4 shrink-0 text-primary-text" />
              <span><strong>Easy to turn off</strong> — disable anytime in Account Settings to hide Calendar and wipe your calendar data.</span>
            </li>
          </ul>
          <div className="mt-6 flex flex-wrap items-center gap-2.5">
            <Button variant="primary" loading={setupBusy === 'enable'} disabled={setupBusy !== null} onClick={handleEnable}>
              Enable Calendar
            </Button>
            <Button variant="secondary" loading={setupBusy === 'disable'} disabled={setupBusy !== null} onClick={handleDisable}>
              Disable Calendar
            </Button>
          </div>
        </Card>
      </div>
    );
  }

  if (calendarsQuery.isLoading) return <PageSpinner />;

  if (calendarsQuery.error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <Alert tone="danger" title="Could not load calendars">
          {errorText(calendarsQuery.error)}
        </Alert>
        <Button onClick={() => calendarsQuery.refetch()}>Try again</Button>
      </div>
    );
  }

  const title = formatToolbarTitle(view, anchor, weekStart);
  const savingEvent = createEvent.isPending || updateEvent.isPending;
  const savingCal = createCalendar.isPending || updateCalendar.isPending;

  const submitEventForm = (
    mode: 'create' | 'edit',
    eventId: number | null,
    values: EventFormValues,
    rrule: string | null,
    onDone: () => void,
    scope: 'single' | 'all' = 'all',
    instanceStartAt?: number,
  ) => {
    const startAt = values.allDay ? parseDateInputUtc(values.startDate) : parseLocalDateTime(values.startDate, values.startTime).getTime();
    const endAt = values.allDay ? parseDateInputUtc(values.endDate) + MS_DAY : parseLocalDateTime(values.endDate, values.endTime).getTime();
    const payload = {
      calendarId: values.calendarId,
      title: values.title,
      description: values.description,
      location: values.location,
      startAt,
      endAt,
      allDay: values.allDay,
      timezone: values.allDay ? 'UTC' : values.timezone,
      rrule,
      ...(mode === 'edit' ? { scope, instanceStartAt } : {}),
    };
    if (mode === 'edit' && eventId != null) {
      updateEvent.mutate({ id: eventId, payload }, { onSuccess: onDone });
    } else {
      createEvent.mutate(payload, { onSuccess: onDone });
    }
  };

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
          'fixed inset-y-0 left-0 z-40 w-[296px] bg-bg pl-[env(safe-area-inset-left)] shadow-pop transition-transform md:static md:z-auto md:w-64 md:shrink-0 md:translate-x-0 md:border-r md:border-border md:pl-0 md:shadow-none',
          drawer ? 'translate-x-0' : '-translate-x-full',
        )}
      >
        <CalendarSidebar
          activeDate={anchor}
          weekStart={weekStart}
          onSelectDate={(d) => setAnchor(d)}
          calendars={calendars}
          subscriptions={subscriptions}
          events={events}
          refreshingSubId={refreshSubscription.isPending ? (refreshSubscription.variables ?? null) : null}
          onNewEvent={() => openFloatingComposer()}
          onToggleCalendar={(cal) => toggleCalendar.mutate({ id: cal.id, isVisible: !cal.isVisible })}
          onNewCalendar={() => setCalModal({ open: true, calendar: null })}
          onEditCalendar={(cal) => setCalModal({ open: true, calendar: cal })}
          onSetDefaultCalendar={(cal) => updateCalendar.mutate({ id: cal.id, data: { isDefault: true } })}
          onShareCalendar={(cal) => setSharingCal(cal)}
          onDeleteCalendar={(cal) => setDeletingCal(cal)}
          onColorSharedCalendar={(cal) => setColoringSharedCal(cal)}
          onLeaveSharedCalendar={(cal) => setLeavingSharedCal(cal)}
          onToggleSubscription={(sub) => updateSubscription.mutate({ id: sub.id, data: { isVisible: !sub.isVisible } })}
          onNewSubscription={() => setSubModal({ open: true, subscription: null })}
          onEditSubscription={(sub) => setSubModal({ open: true, subscription: sub })}
          onRefreshSubscription={(sub) => refreshSubscription.mutate(sub.id)}
          onDeleteSubscription={(sub) => setDeletingSub(sub)}
          onClose={drawer ? () => setDrawer(false) : undefined}
        />
      </aside>

      {/* Main calendar panel */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Toolbar */}
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-bg py-2 pr-[max(0.75rem,env(safe-area-inset-right))] pl-[max(0.75rem,env(safe-area-inset-left))] sm:flex-nowrap sm:gap-3 sm:pr-[max(1rem,env(safe-area-inset-right))] sm:pl-[max(1rem,env(safe-area-inset-left))]">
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
              <IconButton label="Previous" shortcut="←" onClick={() => setAnchor((d) => addPeriod(view, d, -1))}>
                <ChevronLeft />
              </IconButton>
              <IconButton label="Next" shortcut="→" onClick={() => setAnchor((d) => addPeriod(view, d, 1))}>
                <ChevronRight />
              </IconButton>
            </div>
          </div>

          <div className="flex min-w-0 flex-1 items-center gap-2">
            <h1 className="truncate text-[15px] font-semibold tracking-[-0.015em] text-fg sm:text-[17px]">
              {title}
            </h1>
            {eventsQuery.isFetching && <Spinner className="h-3.5 w-3.5 shrink-0" />}
          </div>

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
              data-oi-new-event-trigger="1"
              icon={<CalendarPlus className="h-4 w-4" />}
              onClick={() => openFloatingComposer()}
              disabled={!defaultCalendarId}
              className="shrink-0"
            >
              <span className="hidden sm:inline">New Event</span>
              <span className="sm:hidden">New</span>
            </Button>
          </div>
        </div>

        {/* Active View */}
        <div
          className="relative min-h-0 flex-1 overflow-hidden"
          onPointerDownCapture={handleGridPointerDownCapture}
          onClickCapture={handleGridClickCapture}
        >
          {eventsQuery.error && (
            <div className="border-b border-danger/25 bg-danger-soft px-4 py-2 text-xs text-danger">
              Could not load events: {errorText(eventsQuery.error)}
            </div>
          )}
          {view === 'month' && (
            <MonthView
              anchor={anchor}
              events={events}
              weekStart={weekStart}
              timeFormat={timeFormat}
              draftPreview={popover?.kind === 'create' ? draftPreview : null}
              onSelectEvent={openViewPopover}
              onCreateOnDay={(d, rect) => openCreatePopover(d, rect, 9, 0, true)}
              onMoveEvent={handleMoveOrResizeEvent}
              onOpenOverflow={(day, dayEvents, rect) => {
                closePopover();
                setFloatingComposer(null);
                setPendingDragScope(null);
                setOverflowPopover({ day, events: dayEvents, rect });
              }}
            />
          )}
          {view === 'week' && (
            <TimeGridView
              mode="week"
              anchor={anchor}
              events={events}
              weekStart={weekStart}
              timeFormat={timeFormat}
              draftPreview={popover?.kind === 'create' ? draftPreview : null}
              onSelectEvent={openViewPopover}
              onCreateRange={openCreateRangePopover}
              onMoveOrResizeEvent={handleMoveOrResizeEvent}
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
              events={events}
              weekStart={weekStart}
              timeFormat={timeFormat}
              draftPreview={popover?.kind === 'create' ? draftPreview : null}
              onSelectEvent={openViewPopover}
              onCreateRange={openCreateRangePopover}
              onMoveOrResizeEvent={handleMoveOrResizeEvent}
            />
          )}
          {view === 'agenda' && (
            <AgendaView
              anchor={anchor}
              events={events}
              timeFormat={timeFormat}
              onSelectEvent={openViewPopover}
              onNewEvent={() => openFloatingComposer()}
            />
          )}
        </div>
      </section>

      {/* Non-blocking Anchored Event Popover */}
      <EventPopover
        open={!!popover}
        mode={popover?.kind ?? 'view'}
        anchorRect={popover?.rect ?? null}
        event={popover && (popover.kind === 'view' || popover.kind === 'edit') ? popover.event : null}
        initialForm={popover && (popover.kind === 'create' || popover.kind === 'edit') ? popover.initial : undefined}
        calendars={writableCalendars}
        timeFormat={timeFormat}
        saving={savingEvent}
        deleting={deleteEvent.isPending}
        onDraftChange={popover?.kind === 'create' ? setDraftPreview : undefined}
        onClose={closePopover}
        onSwitchToEdit={(ev) =>
          setPopover((prev) => (prev ? { kind: 'edit', event: ev, initial: occurrenceToFormValues(ev), rect: prev.rect } : prev))
        }
        onPopOut={(form, editingEventId) => {
          closePopover();
          setFloatingComposer({
            open: true,
            mode: editingEventId != null ? 'edit' : 'create',
            eventId: editingEventId,
            initial: form,
          });
        }}
        onSubmit={(values, rrule, scope) => {
          const ev = popover?.kind === 'edit' ? popover.event : null;
          submitEventForm(
            popover?.kind === 'edit' ? 'edit' : 'create',
            ev?.eventId ?? null,
            values,
            rrule,
            closePopover,
            scope ?? 'all',
            ev?.instanceStartAt ?? ev?.startAt,
          );
        }}
        onDelete={(ev, scope) => {
          deleteEvent.mutate(
            { id: ev.eventId, scope: scope ?? 'all', instanceStartAt: ev.instanceStartAt ?? ev.startAt },
            { onSuccess: closePopover },
          );
        }}
      />

      {/* Non-blocking scope prompt after dragging/resizing a recurring event */}
      <AnchoredSurface
        open={!!pendingDragScope}
        anchorRect={null}
        onClose={() => setPendingDragScope(null)}
        width={320}
        ariaLabel="Move recurring event"
      >
        {pendingDragScope && (
          <div className="space-y-3 p-4">
            <div className="text-sm font-semibold text-fg">Move recurring event</div>
            <p className="text-xs text-muted">
              Apply this change to “{pendingDragScope.ev.title}” only, or to the entire series?
            </p>
            <div className="flex flex-col gap-1.5">
              <Button
                variant="primary"
                size="sm"
                className="justify-center"
                onClick={() => {
                  const { ev, newStartAt, newEndAt } = pendingDragScope;
                  setPendingDragScope(null);
                  updateEvent.mutate({
                    id: ev.eventId,
                    payload: { startAt: newStartAt, endAt: newEndAt, scope: 'single', instanceStartAt: ev.instanceStartAt ?? ev.startAt },
                  });
                }}
              >
                This event only
              </Button>
              <Button
                variant="secondary"
                size="sm"
                className="justify-center"
                onClick={() => {
                  const { ev, newStartAt, newEndAt } = pendingDragScope;
                  setPendingDragScope(null);
                  updateEvent.mutate({
                    id: ev.eventId,
                    payload: { startAt: newStartAt, endAt: newEndAt, scope: 'all' },
                  });
                }}
              >
                All events in series
              </Button>
              <Button variant="ghost" size="sm" className="justify-center" onClick={() => setPendingDragScope(null)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </AnchoredSurface>

      {/* Non-blocking "+N more" Overflow Popover */}
      <DayOverflowPopover
        day={overflowPopover?.day ?? null}
        anchorRect={overflowPopover?.rect ?? null}
        events={overflowPopover?.events ?? []}
        timeFormat={timeFormat}
        onClose={() => setOverflowPopover(null)}
        onSelectEvent={openViewPopover}
        onCreateOnDay={(d, rect) => openCreatePopover(d, rect, 9, 0, true)}
      />

      {/* Floating Corner Composer (like Mail's New message window) */}
      {floatingComposer && (
        <EventFloatingComposer
          open={floatingComposer.open}
          mode={floatingComposer.mode}
          initial={floatingComposer.initial}
          calendars={writableCalendars}
          saving={savingEvent}
          onClose={() => setFloatingComposer(null)}
          onSubmit={(values, rrule) => {
            submitEventForm(floatingComposer.mode, floatingComposer.eventId, values, rrule, () => setFloatingComposer(null));
          }}
        />
      )}

      {/* Calendar management dialogs */}
      <CalendarFormModal
        open={calModal.open}
        calendar={calModal.calendar}
        saving={savingCal}
        onClose={() => setCalModal({ open: false, calendar: null })}
        onSubmit={(data) => {
          if (calModal.calendar) {
            updateCalendar.mutate(
              {
                id: calModal.calendar.id,
                data: {
                  name: data.name,
                  description: data.description,
                  color: data.color,
                  ...(data.isDefault && !calModal.calendar.isDefault ? { isDefault: true } : {}),
                },
              },
              { onSuccess: () => setCalModal({ open: false, calendar: null }) },
            );
          } else {
            createCalendar.mutate(data, { onSuccess: () => setCalModal({ open: false, calendar: null }) });
          }
        }}
      />

      <ConfirmDialog
        open={!!deletingCal}
        onClose={() => setDeletingCal(null)}
        loading={deleteCalendar.isPending}
        onConfirm={() => {
          if (!deletingCal) return;
          deleteCalendar.mutate(deletingCal.id, { onSuccess: () => setDeletingCal(null) });
        }}
        title={`Delete “${deletingCal?.name}”?`}
        confirmLabel="Delete"
        danger
      >
        All events in this calendar will be permanently removed.
      </ConfirmDialog>

      <ShareCalendarModal
        open={!!sharingCal}
        calendar={sharingCal ? (calendars.find((c) => c.id === sharingCal.id) ?? sharingCal) : null}
        onClose={() => setSharingCal(null)}
      />

      <SharedColorModal
        open={!!coloringSharedCal}
        calendar={coloringSharedCal}
        saving={updateShare.isPending}
        onClose={() => setColoringSharedCal(null)}
        onSave={(colorOverride) => {
          if (!coloringSharedCal) return;
          updateShare.mutate(
            { calendarId: coloringSharedCal.id, payload: { colorOverride } },
            { onSuccess: () => setColoringSharedCal(null) },
          );
        }}
      />

      <ConfirmDialog
        open={!!leavingSharedCal}
        onClose={() => setLeavingSharedCal(null)}
        loading={removeShare.isPending}
        onConfirm={() => {
          if (!leavingSharedCal) return;
          removeShare.mutate({ calendarId: leavingSharedCal.id }, { onSuccess: () => setLeavingSharedCal(null) });
        }}
        title={`Remove “${leavingSharedCal?.name}” from view?`}
        confirmLabel="Remove"
        danger
      >
        This removes the shared calendar from your list without affecting {leavingSharedCal?.ownerEmail}&apos;s calendar or events.
      </ConfirmDialog>

      <SubscriptionFormModal
        open={subModal.open}
        subscription={subModal.subscription}
        saving={createSubscription.isPending || updateSubscription.isPending}
        onClose={() => setSubModal({ open: false, subscription: null })}
        onSubmit={(data) => {
          if (subModal.subscription) {
            updateSubscription.mutate(
              { id: subModal.subscription.id, data: { name: data.name, color: data.color } },
              { onSuccess: () => setSubModal({ open: false, subscription: null }) },
            );
          } else {
            createSubscription.mutate(data, { onSuccess: () => setSubModal({ open: false, subscription: null }) });
          }
        }}
      />

      <ConfirmDialog
        open={!!deletingSub}
        onClose={() => setDeletingSub(null)}
        loading={deleteSubscription.isPending}
        onConfirm={() => {
          if (!deletingSub) return;
          deleteSubscription.mutate(deletingSub.id, { onSuccess: () => setDeletingSub(null) });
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
