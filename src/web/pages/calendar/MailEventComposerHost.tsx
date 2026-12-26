import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { useToast } from '../../components/ui/overlay';
import { useCalendars, useCreateEvent } from './data';
import { localTimezone, MS_DAY, pad2, parseDateInputUtc, parseLocalDateTime, toLocalDateInput } from './date-utils';
import { EventFloatingComposer } from './EventFloatingComposer';
import type { EventFormValues } from './types';

export interface CreateEventFromMailDetail {
  title: string;
  description: string;
}

export const MAIL_CREATE_EVENT_NAME = 'oi:create-event-from-mail';

export function MailEventComposerHost() {
  const navigate = useNavigate();
  const toast = useToast();
  const [draft, setDraft] = useState<CreateEventFromMailDetail | null>(null);
  const calendarsQuery = useCalendars(!!draft);
  const createEvent = useCreateEvent();

  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<CreateEventFromMailDetail>).detail;
      if (!detail) return;
      setDraft({ title: detail.title || '', description: detail.description || '' });
    };
    window.addEventListener(MAIL_CREATE_EVENT_NAME, onOpen);
    return () => window.removeEventListener(MAIL_CREATE_EVENT_NAME, onOpen);
  }, []);

  const writable = useMemo(
    () => (calendarsQuery.data?.calendars ?? []).filter((c) => c.isOwner || c.permission === 'write'),
    [calendarsQuery.data],
  );
  const defaultCalendarId = writable.find((c) => c.isDefault)?.id ?? writable[0]?.id ?? 0;

  const initial = useMemo<EventFormValues | null>(() => {
    if (!draft) return null;
    const now = new Date();
    const hour = Math.min(22, Math.max(8, now.getHours() + 1));
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 0, 0, 0);
    const end = new Date(start.getTime() + 60 * 60_000);
    return {
      calendarId: defaultCalendarId,
      title: draft.title,
      description: draft.description,
      location: '',
      allDay: false,
      startDate: toLocalDateInput(start),
      startTime: `${pad2(start.getHours())}:${pad2(start.getMinutes())}`,
      endDate: toLocalDateInput(end),
      endTime: `${pad2(end.getHours())}:${pad2(end.getMinutes())}`,
      timezone: localTimezone(),
      rrule: null,
      freq: 'NONE',
      endType: 'never',
      untilDate: '',
      count: 10,
    };
  }, [draft, defaultCalendarId]);

  if (!draft || !initial || writable.length === 0) return null;

  return (
    <EventFloatingComposer
      open
      mode="create"
      initial={initial}
      calendars={writable}
      saving={createEvent.isPending}
      onClose={() => setDraft(null)}
      onSubmit={(values, rrule) => {
        const startAt = values.allDay ? parseDateInputUtc(values.startDate) : parseLocalDateTime(values.startDate, values.startTime).getTime();
        const endAt = values.allDay ? parseDateInputUtc(values.endDate) + MS_DAY : parseLocalDateTime(values.endDate, values.endTime).getTime();
        createEvent.mutate(
          {
            calendarId: values.calendarId,
            title: values.title,
            description: values.description,
            location: values.location,
            startAt,
            endAt,
            allDay: values.allDay,
            timezone: values.allDay ? 'UTC' : values.timezone,
            rrule,
          },
          {
            onSuccess: () => {
              const targetDate = values.startDate;
              setDraft(null);
              toast.success('Event created', {
                label: 'View in Calendar',
                onClick: () => navigate(`/calendar?date=${encodeURIComponent(targetDate)}`),
              });
            },
          },
        );
      }}
    />
  );
}
