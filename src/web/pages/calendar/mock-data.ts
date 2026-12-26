import { useCallback, useMemo, useState } from 'react';
import { addDaysLocal, localTimezone, MS_DAY, MS_HOUR, parseDateInputUtc, parseLocalDateTime, startOfDayLocal } from './date-utils';
import type { CalendarOccurrence, CalendarRecord, CalendarSubscriptionRecord, EventFormValues } from './types';

interface MockEvent {
  id: number;
  calendarId: number;
  uid: string;
  title: string;
  description: string;
  location: string;
  startAt: number;
  endAt: number;
  allDay: boolean;
  timezone: string;
  rrule: string | null;
}

function makeInitialState() {
  const now = Date.now();
  const tz = localTimezone();
  const today = startOfDayLocal(new Date());
  const atHour = (dayOffset: number, hour: number, min = 0) => addDaysLocal(today, dayOffset).getTime() + hour * MS_HOUR + min * 60_000;
  const allDayUtc = (dayOffset: number, days = 1) => {
    const d = addDaysLocal(today, dayOffset);
    const startAt = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
    return { startAt, endAt: startAt + days * MS_DAY };
  };

  const calendars: CalendarRecord[] = [
    {
      id: 1,
      ownerUserId: 1,
      ownerEmail: 'you@example.com',
      ownerName: 'You',
      isOwner: true,
      permission: 'owner',
      name: 'Personal',
      description: 'Personal schedule and reminders',
      color: '#4f46e5',
      isDefault: true,
      isVisible: true,
      icsShareEnabled: false,
      icsShareToken: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 2,
      ownerUserId: 1,
      ownerEmail: 'you@example.com',
      ownerName: 'You',
      isOwner: true,
      permission: 'owner',
      name: 'Work',
      description: 'Meetings, sprints, and reviews',
      color: '#0d9488',
      isDefault: false,
      isVisible: true,
      icsShareEnabled: false,
      icsShareToken: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 3,
      ownerUserId: 2,
      ownerEmail: 'maya@example.com',
      ownerName: 'Maya Chen',
      isOwner: false,
      permission: 'read',
      name: 'Product Launches',
      description: 'Shared launch timeline across domains',
      color: '#db2777',
      isDefault: false,
      isVisible: true,
      icsShareEnabled: false,
      icsShareToken: null,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const subscriptions: CalendarSubscriptionRecord[] = [
    {
      id: 101,
      name: 'Public Holidays',
      url: 'https://calendar.example.org/holidays.ics',
      color: '#d97706',
      isVisible: true,
      lastSyncedAt: now - 15 * 60_000,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const releaseAllDay = allDayUtc(3, 1);
  const offsiteAllDay = allDayUtc(9, 2);

  const events: MockEvent[] = [
    {
      id: 1001,
      calendarId: 2,
      uid: 'evt-1001@openinbox',
      title: 'Weekly Team Sync',
      description: 'Quick standup covering inbox priorities and upcoming releases.',
      location: 'Meet Room B',
      startAt: atHour(0, 10, 0),
      endAt: atHour(0, 10, 45),
      allDay: false,
      timezone: tz,
      rrule: 'FREQ=WEEKLY',
    },
    {
      id: 1002,
      calendarId: 1,
      uid: 'evt-1002@openinbox',
      title: 'Design Review (Overlaps)',
      description: 'Review mobile safe-area polish and dark mode contrast.',
      location: 'Figma / Call',
      startAt: atHour(0, 10, 30),
      endAt: atHour(0, 11, 30),
      allDay: false,
      timezone: tz,
      rrule: null,
    },
    {
      id: 1003,
      calendarId: 2,
      uid: 'evt-1003@openinbox',
      title: 'Lunch with Alex',
      description: 'Catch up on Q1 infrastructure roadmap.',
      location: 'Cafe Corner',
      startAt: atHour(0, 12, 30),
      endAt: atHour(0, 13, 30),
      allDay: false,
      timezone: tz,
      rrule: null,
    },
    {
      id: 1004,
      calendarId: 1,
      uid: 'evt-1004@openinbox',
      title: 'Inbox Triage Block',
      description: 'Dedicated quiet hour to clear flagged threads.',
      location: '',
      startAt: atHour(0, 15, 0),
      endAt: atHour(0, 16, 0),
      allDay: false,
      timezone: tz,
      rrule: null,
    },
    {
      id: 1005,
      calendarId: 3,
      uid: 'evt-1005@openinbox',
      title: 'Beta Launch Check-in',
      description: 'Go/no-go checklist with engineering and support.',
      location: 'Launch Bridge',
      startAt: atHour(0, 17, 0),
      endAt: atHour(0, 17, 45),
      allDay: false,
      timezone: tz,
      rrule: null,
    },
    {
      id: 1006,
      calendarId: 2,
      uid: 'evt-1006@openinbox',
      title: 'Customer Onboarding Call',
      description: 'Walk through custom domain DNS setup.',
      location: 'Video Link',
      startAt: atHour(1, 14, 0),
      endAt: atHour(1, 15, 0),
      allDay: false,
      timezone: tz,
      rrule: null,
    },
    {
      id: 1007,
      calendarId: 3,
      uid: 'evt-1007@openinbox',
      title: 'Calendar Release Day',
      description: 'Ship the native calendar tab to everyone.',
      location: '',
      startAt: releaseAllDay.startAt,
      endAt: releaseAllDay.endAt,
      allDay: true,
      timezone: 'UTC',
      rrule: null,
    },
    {
      id: 1008,
      calendarId: 1,
      uid: 'evt-1008@openinbox',
      title: 'Team Offsite',
      description: 'Two-day planning retreat.',
      location: 'Downtown Loft',
      startAt: offsiteAllDay.startAt,
      endAt: offsiteAllDay.endAt,
      allDay: true,
      timezone: 'UTC',
      rrule: null,
    },
  ];

  const holidayDate = addDaysLocal(today, 5);
  const holidayStart = Date.UTC(holidayDate.getFullYear(), holidayDate.getMonth(), holidayDate.getDate());
  const subEvents: CalendarOccurrence[] = [
    {
      id: 'sub-101-1',
      eventId: -101,
      calendarId: -101,
      source: 'subscription',
      subscriptionId: 101,
      uid: 'holiday-1@example.org',
      title: 'Founders Day (Sample Feed)',
      description: 'Sample event from subscribed .ics feed.',
      location: '',
      startAt: holidayStart,
      endAt: holidayStart + MS_DAY,
      allDay: true,
      timezone: 'UTC',
      rrule: null,
      calendarName: 'Public Holidays',
      calendarColor: '#d97706',
      canEdit: false,
    },
  ];

  return { calendars, subscriptions, events, subEvents };
}

function expandMockRecurring(ev: MockEvent, rangeStart: number, rangeEnd: number): { id: string; startAt: number; endAt: number }[] {
  if (!ev.rrule) {
    if (ev.startAt < rangeEnd && ev.endAt > rangeStart) return [{ id: `ev-${ev.id}`, startAt: ev.startAt, endAt: ev.endAt }];
    return [];
  }
  const duration = ev.endAt - ev.startAt;
  const out: { id: string; startAt: number; endAt: number }[] = [];
  const stepMs = ev.rrule.includes('DAILY') ? MS_DAY : ev.rrule.includes('WEEKLY') ? 7 * MS_DAY : ev.rrule.includes('MONTHLY') ? 30 * MS_DAY : 365 * MS_DAY;
  let cur = ev.startAt;
  for (let i = 0; i < 60 && cur <= rangeEnd; i++) {
    if (cur < rangeEnd && cur + duration > rangeStart) {
      out.push({ id: `ev-${ev.id}-${cur}`, startAt: cur, endAt: cur + duration });
    }
    cur += stepMs;
  }
  return out;
}

export function useMockCalendarStore(rangeStart: number, rangeEnd: number) {
  const [initial] = useState(makeInitialState);
  const [calendars, setCalendars] = useState<CalendarRecord[]>(initial.calendars);
  const [subscriptions, setSubscriptions] = useState<CalendarSubscriptionRecord[]>(initial.subscriptions);
  const [rawEvents, setRawEvents] = useState<MockEvent[]>(initial.events);
  const [subEvents] = useState<CalendarOccurrence[]>(initial.subEvents);
  const [refreshingSubId, setRefreshingSubId] = useState<number | null>(null);

  const events = useMemo<CalendarOccurrence[]>(() => {
    const calMap = new Map(calendars.map((c) => [c.id, c]));
    const out: CalendarOccurrence[] = [];
    for (const ev of rawEvents) {
      const cal = calMap.get(ev.calendarId);
      if (!cal || !cal.isVisible) continue;
      for (const occ of expandMockRecurring(ev, rangeStart, rangeEnd)) {
        out.push({
          id: occ.id,
          eventId: ev.id,
          calendarId: cal.id,
          source: 'calendar',
          uid: ev.uid,
          title: ev.title,
          description: ev.description,
          location: ev.location,
          startAt: occ.startAt,
          endAt: occ.endAt,
          allDay: ev.allDay,
          timezone: ev.timezone,
          rrule: ev.rrule,
          calendarName: cal.name,
          calendarColor: cal.color,
          canEdit: cal.isOwner || cal.permission === 'write',
          organizerName: cal.ownerName,
          organizerEmail: cal.ownerEmail,
        });
      }
    }
    const subMap = new Map(subscriptions.map((s) => [s.id, s]));
    for (const se of subEvents) {
      const sub = se.subscriptionId ? subMap.get(se.subscriptionId) : undefined;
      if (!sub || !sub.isVisible) continue;
      if (se.startAt < rangeEnd && se.endAt > rangeStart) {
        out.push({ ...se, calendarName: sub.name, calendarColor: sub.color });
      }
    }
    return out.sort((a, b) => a.startAt - b.startAt);
  }, [calendars, subscriptions, rawEvents, subEvents, rangeStart, rangeEnd]);

  const toggleCalendar = useCallback((id: number) => {
    setCalendars((cs) => cs.map((c) => (c.id === id ? { ...c, isVisible: !c.isVisible } : c)));
  }, []);

  const createCalendar = useCallback((data: { name: string; description: string; color: string; isDefault: boolean }) => {
    const now = Date.now();
    const id = Math.floor(now + Math.random() * 1000);
    setCalendars((cs) => [
      ...(data.isDefault ? cs.map((c) => (c.isOwner ? { ...c, isDefault: false } : c)) : cs),
      {
        id,
        ownerUserId: 1,
        ownerEmail: 'you@example.com',
        ownerName: 'You',
        isOwner: true,
        permission: 'owner',
        name: data.name,
        description: data.description,
        color: data.color,
        isDefault: data.isDefault,
        isVisible: true,
        icsShareEnabled: false,
        icsShareToken: null,
        createdAt: now,
        updatedAt: now,
      },
    ]);
  }, []);

  const updateCalendar = useCallback((id: number, patch: Partial<Pick<CalendarRecord, 'name' | 'description' | 'color' | 'isDefault' | 'isVisible'>>) => {
    setCalendars((cs) =>
      cs.map((c) => {
        if (c.id === id) return { ...c, ...patch, updatedAt: Date.now() };
        if (patch.isDefault && c.isOwner) return { ...c, isDefault: false };
        return c;
      }),
    );
  }, []);

  const deleteCalendar = useCallback((id: number) => {
    setCalendars((cs) => {
      const target = cs.find((c) => c.id === id);
      const next = cs.filter((c) => c.id !== id);
      if (target?.isDefault) {
        const replacement = next.find((c) => c.isOwner);
        if (replacement) return next.map((c) => (c.id === replacement.id ? { ...c, isDefault: true } : c));
      }
      return next;
    });
    setRawEvents((es) => es.filter((e) => e.calendarId !== id));
  }, []);

  const saveEvent = useCallback((editingId: number | null, form: EventFormValues, rrule: string | null) => {
    const startAt = form.allDay ? parseDateInputUtc(form.startDate) : parseLocalDateTime(form.startDate, form.startTime).getTime();
    const endAt = form.allDay ? parseDateInputUtc(form.endDate) + MS_DAY : parseLocalDateTime(form.endDate, form.endTime).getTime();
    if (editingId != null) {
      setRawEvents((es) =>
        es.map((e) =>
          e.id === editingId
            ? { ...e, calendarId: form.calendarId, title: form.title, description: form.description, location: form.location, startAt, endAt, allDay: form.allDay, timezone: form.timezone, rrule }
            : e,
        ),
      );
      return;
    }
    const id = Math.floor(Date.now() + Math.random() * 1000);
    setRawEvents((es) => [
      ...es,
      { id, calendarId: form.calendarId, uid: `evt-${id}@openinbox`, title: form.title, description: form.description, location: form.location, startAt, endAt, allDay: form.allDay, timezone: form.timezone, rrule },
    ]);
  }, []);

  const deleteEvent = useCallback((eventId: number) => {
    setRawEvents((es) => es.filter((e) => e.id !== eventId));
  }, []);

  const toggleSubscription = useCallback((id: number) => {
    setSubscriptions((ss) => ss.map((s) => (s.id === id ? { ...s, isVisible: !s.isVisible } : s)));
  }, []);

  const createSubscription = useCallback((data: { name: string; url: string; color: string }) => {
    const now = Date.now();
    setSubscriptions((ss) => [
      ...ss,
      { id: Math.floor(now + Math.random() * 1000), name: data.name, url: data.url, color: data.color, isVisible: true, lastSyncedAt: now, lastError: null, createdAt: now, updatedAt: now },
    ]);
  }, []);

  const updateSubscription = useCallback((id: number, patch: Partial<Pick<CalendarSubscriptionRecord, 'name' | 'color' | 'isVisible'>>) => {
    setSubscriptions((ss) => ss.map((s) => (s.id === id ? { ...s, ...patch, updatedAt: Date.now() } : s)));
  }, []);

  const deleteSubscription = useCallback((id: number) => {
    setSubscriptions((ss) => ss.filter((s) => s.id !== id));
  }, []);

  const refreshSubscription = useCallback(async (id: number) => {
    setRefreshingSubId(id);
    await new Promise((r) => setTimeout(r, 400));
    setSubscriptions((ss) => ss.map((s) => (s.id === id ? { ...s, lastSyncedAt: Date.now(), lastError: null } : s)));
    setRefreshingSubId(null);
  }, []);

  return {
    calendars,
    subscriptions,
    events,
    refreshingSubId,
    toggleCalendar,
    createCalendar,
    updateCalendar,
    deleteCalendar,
    saveEvent,
    deleteEvent,
    toggleSubscription,
    createSubscription,
    updateSubscription,
    deleteSubscription,
    refreshSubscription,
  };
}
