import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { del, errorText, get, patch, post } from '../../lib/api';
import { useToast } from '../../components/ui/overlay';
import type { CalendarOccurrence, CalendarRecord, CalendarShareRecord, CalendarSubscriptionRecord } from './types';

export const CALENDAR_KEYS = {
  all: ['calendar'] as const,
  calendars: ['calendar', 'calendars'] as const,
  shares: (calendarId: number) => ['calendar', 'shares', calendarId] as const,
  events: (startMs: number, endMs: number) => ['calendar', 'events', startMs, endMs] as const,
};

interface CalendarsResponse {
  calendars: CalendarRecord[];
  subscriptions: CalendarSubscriptionRecord[];
}

export function useCalendars(enabled = true) {
  return useQuery({
    queryKey: CALENDAR_KEYS.calendars,
    queryFn: ({ signal }) => get<CalendarsResponse>('/calendar/calendars', signal),
    staleTime: 2 * 60_000,
    enabled,
  });
}

export function useImportIcs() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ calendarId, ics }: { calendarId: number; ics: string }) =>
      post<{ imported: number; updated: number; total: number }>(`/calendar/calendars/${calendarId}/import`, { ics }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.all });
      const parts: string[] = [];
      if (res.imported > 0) parts.push(`Imported ${res.imported} event${res.imported === 1 ? '' : 's'}`);
      if (res.updated > 0) parts.push(`updated ${res.updated}`);
      toast.success(parts.length > 0 ? parts.join(', ') : 'Calendar is already up to date');
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

export function useCalendarEvents(startMs: number, endMs: number, enabled = true) {
  return useQuery({
    queryKey: CALENDAR_KEYS.events(startMs, endMs),
    queryFn: ({ signal }) =>
      get<{ events: CalendarOccurrence[] }>(`/calendar/events?start=${encodeURIComponent(String(startMs))}&end=${encodeURIComponent(String(endMs))}`, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    enabled,
  });
}

export function useToggleCalendarVisibility() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ id, isVisible }: { id: number; isVisible: boolean }) => patch<CalendarRecord>(`/calendar/calendars/${id}`, { isVisible }),
    onMutate: async ({ id, isVisible }) => {
      await qc.cancelQueries({ queryKey: CALENDAR_KEYS.calendars });
      const prev = qc.getQueryData<CalendarsResponse>(CALENDAR_KEYS.calendars);
      if (prev) {
        qc.setQueryData<CalendarsResponse>(CALENDAR_KEYS.calendars, {
          ...prev,
          calendars: prev.calendars.map((c) => (c.id === id ? { ...c, isVisible } : c)),
        });
      }
      return { prev };
    },
    onError: (err, _vars, ctx) => {
      if (ctx?.prev) qc.setQueryData(CALENDAR_KEYS.calendars, ctx.prev);
      toast.error(errorText(err));
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.calendars });
      qc.invalidateQueries({ queryKey: ['calendar', 'events'] });
    },
  });
}

export function useCreateCalendar() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (data: { name: string; description: string; color: string; isDefault: boolean }) =>
      post<CalendarRecord>('/calendar/calendars', data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.calendars });
      qc.invalidateQueries({ queryKey: ['calendar', 'events'] });
      toast.success('Calendar created');
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

export function useUpdateCalendar() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: Partial<{ name: string; description: string; color: string; isDefault: boolean; isVisible: boolean }> }) =>
      patch<CalendarRecord>(`/calendar/calendars/${id}`, data),
    onSuccess: (_res, vars) => {
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.calendars });
      qc.invalidateQueries({ queryKey: ['calendar', 'events'] });
      if (vars.data.isDefault) toast.success('Default calendar updated');
      else toast.success('Calendar updated');
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

export function useDeleteCalendar() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (id: number) => del(`/calendar/calendars/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.calendars });
      qc.invalidateQueries({ queryKey: ['calendar', 'events'] });
      toast.success('Calendar deleted');
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

export interface SaveEventPayload {
  calendarId: number;
  title: string;
  description: string;
  location: string;
  startAt: number;
  endAt: number;
  allDay: boolean;
  timezone: string;
  rrule: string | null;
  scope?: 'single' | 'all';
  instanceStartAt?: number;
}

export function useCreateEvent() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (payload: SaveEventPayload) => post('/calendar/events', payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['calendar', 'events'] });
      toast.success('Event created');
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

export function useUpdateEvent() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Partial<SaveEventPayload> }) => patch(`/calendar/events/${id}`, payload),
    onMutate: async ({ id, payload }) => {
      await qc.cancelQueries({ queryKey: ['calendar', 'events'] });
      const previous = qc.getQueriesData<{ events: CalendarOccurrence[] }>({ queryKey: ['calendar', 'events'] });
      for (const [key, data] of previous) {
        if (!data?.events) continue;
        qc.setQueryData<{ events: CalendarOccurrence[] }>(key, {
          events: data.events.map((ev) => {
            if (ev.eventId !== id) return ev;
            if (payload.scope === 'single' && payload.instanceStartAt !== undefined && ev.instanceStartAt !== payload.instanceStartAt) {
              return ev;
            }
            const nextStart = payload.startAt ?? ev.startAt;
            const nextEnd = payload.endAt ?? ev.endAt;
            return {
              ...ev,
              title: payload.title ?? ev.title,
              description: payload.description ?? ev.description,
              location: payload.location ?? ev.location,
              startAt: payload.scope === 'single' || !ev.rrule ? nextStart : ev.startAt,
              endAt: payload.scope === 'single' || !ev.rrule ? nextEnd : ev.endAt,
              calendarId: payload.calendarId ?? ev.calendarId,
              allDay: payload.allDay ?? ev.allDay,
              timezone: payload.timezone ?? ev.timezone,
            };
          }),
        });
      }
      return { previous };
    },
    onError: (e, _vars, ctx) => {
      if (ctx?.previous) {
        for (const [key, data] of ctx.previous) {
          qc.setQueryData(key, data);
        }
      }
      toast.error(errorText(e));
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['calendar', 'events'] });
    },
    onSuccess: () => {
      toast.success('Event updated');
    },
  });
}

export function useDeleteEvent() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (vars: number | { id: number; scope?: 'single' | 'all'; instanceStartAt?: number }) => {
      if (typeof vars === 'number') return del(`/calendar/events/${vars}`);
      const params = new URLSearchParams();
      if (vars.scope) params.set('scope', vars.scope);
      if (vars.instanceStartAt !== undefined) params.set('instanceStartAt', String(vars.instanceStartAt));
      const qs = params.toString();
      return del(`/calendar/events/${vars.id}${qs ? `?${qs}` : ''}`);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['calendar', 'events'] });
      toast.success('Event deleted');
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

export function useCalendarShares(calendarId: number | null) {
  return useQuery({
    queryKey: CALENDAR_KEYS.shares(calendarId ?? 0),
    queryFn: ({ signal }) => get<{ shares: CalendarShareRecord[] }>(`/calendar/calendars/${calendarId}/shares`, signal),
    enabled: !!calendarId,
  });
}

export function useAddCalendarShare() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ calendarId, email, permission }: { calendarId: number; email: string; permission: 'read' | 'write' }) =>
      post<CalendarShareRecord>(`/calendar/calendars/${calendarId}/shares`, { email, permission }),
    onSuccess: (_res, vars) => {
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.shares(vars.calendarId) });
      toast.success('Calendar shared');
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

export function useUpdateCalendarShare() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({
      calendarId,
      payload,
    }: {
      calendarId: number;
      payload: { shareId?: number; permission?: 'read' | 'write'; isVisible?: boolean; colorOverride?: string | null };
    }) => patch(`/calendar/calendars/${calendarId}/shares`, payload),
    onSuccess: (_res, vars) => {
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.shares(vars.calendarId) });
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.calendars });
      qc.invalidateQueries({ queryKey: ['calendar', 'events'] });
      if (vars.payload.permission) toast.success('Permission updated');
      else if (vars.payload.colorOverride !== undefined) toast.success('Color updated');
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

export function useRemoveCalendarShare() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ calendarId, shareId }: { calendarId: number; shareId?: number }) =>
      del(shareId ? `/calendar/calendars/${calendarId}/shares/${shareId}` : `/calendar/calendars/${calendarId}/shares`),
    onSuccess: (_res, vars) => {
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.shares(vars.calendarId) });
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.calendars });
      qc.invalidateQueries({ queryKey: ['calendar', 'events'] });
      toast.success(vars.shareId ? 'Collaborator removed' : 'Shared calendar removed');
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

export function useUpdateCalendarIcsToken() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ calendarId, enabled, regenerate }: { calendarId: number; enabled: boolean; regenerate?: boolean }) =>
      post<CalendarRecord>(`/calendar/calendars/${calendarId}/ics`, { enabled, regenerate: !!regenerate }),
    onSuccess: (_res, vars) => {
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.calendars });
      if (vars.regenerate) toast.success('Feed link regenerated — previous link invalidated');
      else if (vars.enabled) toast.success('Public .ics feed enabled');
      else toast.success('Public .ics feed disabled');
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

export function useCreateSubscription() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (data: { name: string; url: string; color: string }) =>
      post<CalendarSubscriptionRecord>('/calendar/subscriptions', data),
    onSuccess: (sub) => {
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.calendars });
      qc.invalidateQueries({ queryKey: ['calendar', 'events'] });
      if (sub.lastError) toast.error(`Subscribed, but initial sync failed: ${sub.lastError}`);
      else toast.success(`Subscribed to ${sub.name}`);
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

export function useUpdateSubscription() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: Partial<{ name: string; color: string; isVisible: boolean }> }) =>
      patch<CalendarSubscriptionRecord>(`/calendar/subscriptions/${id}`, data),
    onSuccess: (_res, vars) => {
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.calendars });
      qc.invalidateQueries({ queryKey: ['calendar', 'events'] });
      if (vars.data.name !== undefined || vars.data.color !== undefined) toast.success('Subscription updated');
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

export function useRefreshSubscription() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (id: number) => post<CalendarSubscriptionRecord>(`/calendar/subscriptions/${id}/refresh`, {}),
    onSuccess: (sub) => {
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.calendars });
      qc.invalidateQueries({ queryKey: ['calendar', 'events'] });
      if (sub.lastError) toast.error(`${sub.name}: ${sub.lastError}`);
      else toast.success(`Refreshed ${sub.name}`);
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

export function useDeleteSubscription() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (id: number) => del(`/calendar/subscriptions/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: CALENDAR_KEYS.calendars });
      qc.invalidateQueries({ queryKey: ['calendar', 'events'] });
      toast.success('Subscription removed');
    },
    onError: (e) => toast.error(errorText(e)),
  });
}
