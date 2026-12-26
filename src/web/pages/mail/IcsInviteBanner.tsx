import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { CalendarCheck, CalendarDays, MapPin, UserRound } from 'lucide-react';
import { parseIcsCalendar } from '../../../shared/ics';
import type { Attachment } from '../../lib/types';
import { useSession } from '../../lib/session';
import { Button } from '../../components/ui/button';
import { Select } from '../../components/ui/form';
import { useCalendars, useImportIcs } from '../calendar/data';
import { formatTimeRange, toLocalDateInput, toUtcDateInput } from '../calendar/date-utils';
import { normalizeHexColor } from '../calendar/types';

export function isIcsAttachment(a: Attachment): boolean {
  if (!a.stored) return false;
  const ct = (a.contentType || '').toLowerCase();
  if (ct.startsWith('text/calendar') || ct.startsWith('application/ics')) return true;
  return (a.filename || '').toLowerCase().endsWith('.ics');
}

export function IcsInviteBanner({ attachment }: { attachment: Attachment }) {
  const { data: session } = useSession();
  const timeFormat = session?.user?.calendarTimeFormat ?? '24h';
  const calendarsQuery = useCalendars(true);
  const importIcs = useImportIcs();
  const [selectedCalId, setSelectedCalId] = useState<number>(0);
  const [addedTo, setAddedTo] = useState<{ calName: string; dateStr: string } | null>(null);

  const rawQuery = useQuery({
    queryKey: ['attachment-ics', attachment.id],
    queryFn: async ({ signal }) => {
      const res = await fetch(`/api/attachments/${attachment.id}`, { signal, credentials: 'same-origin' });
      if (!res.ok) throw new Error('Could not load calendar invite');
      return res.text();
    },
    staleTime: 5 * 60_000,
    retry: false,
  });

  const parsed = useMemo(() => {
    if (!rawQuery.data || !/BEGIN:VCALENDAR/i.test(rawQuery.data)) return null;
    try {
      const cal = parseIcsCalendar(rawQuery.data);
      const masters = cal.events.filter((e) => e.recurrenceIdMs == null);
      return masters.length > 0 ? masters : null;
    } catch {
      return null;
    }
  }, [rawQuery.data]);

  const writable = useMemo(
    () => (calendarsQuery.data?.calendars ?? []).filter((c) => c.isOwner || c.permission === 'write'),
    [calendarsQuery.data],
  );
  const defaultCalId = writable.find((c) => c.isDefault)?.id ?? writable[0]?.id ?? 0;
  const effectiveCalId = writable.some((c) => c.id === selectedCalId) ? selectedCalId : defaultCalId;
  const activeCal = writable.find((c) => c.id === effectiveCalId);

  if (!parsed || !rawQuery.data) return null;

  const first = parsed[0];
  const dateStr = first.allDay ? toUtcDateInput(first.startAt) : toLocalDateInput(new Date(first.startAt));
  const organizerText = first.organizer
    ? first.organizer.name
      ? first.organizer.email
        ? `${first.organizer.name} (${first.organizer.email})`
        : first.organizer.name
      : first.organizer.email
    : '';

  const handleAdd = () => {
    if (!effectiveCalId || !rawQuery.data || !activeCal) return;
    importIcs.mutate(
      { calendarId: effectiveCalId, ics: rawQuery.data },
      {
        onSuccess: () => {
          setAddedTo({ calName: activeCal.name, dateStr });
        },
      },
    );
  };

  return (
    <div className="mb-4 rounded-xl border border-primary/25 bg-primary-soft/35 p-3.5">
      <div className="flex flex-wrap items-start gap-3">
        <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-primary-soft text-primary-text">
          <CalendarDays className="h-[18px] w-[18px]" />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-[13.5px] font-semibold text-fg">{first.title}</span>
            {parsed.length > 1 && (
              <span className="text-xs font-medium text-muted">+{parsed.length - 1} more in invite</span>
            )}
          </div>
          <div className="text-xs font-medium text-muted">
            {formatTimeRange(first.startAt, first.endAt, first.allDay, timeFormat)}
          </div>
          {first.location && (
            <div className="flex items-center gap-1.5 text-xs text-muted">
              <MapPin className="h-3.5 w-3.5 shrink-0 text-faint" />
              <span className="truncate">{first.location}</span>
            </div>
          )}
          {organizerText && (
            <div className="flex items-center gap-1.5 text-xs text-muted">
              <UserRound className="h-3.5 w-3.5 shrink-0 text-faint" />
              <span className="truncate">Organizer: {organizerText}</span>
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {addedTo ? (
            <Link
              to={`/calendar?date=${encodeURIComponent(addedTo.dateStr)}`}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-success/30 bg-success-soft px-3 text-xs font-medium text-success transition-colors hover:opacity-90"
            >
              <CalendarCheck className="h-3.5 w-3.5" />
              Added to {addedTo.calName} — View
            </Link>
          ) : (
            <>
              {writable.length > 1 && (
                <div className="flex items-center gap-1.5">
                  {activeCal && (
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: normalizeHexColor(activeCal.color) }}
                    />
                  )}
                  <Select
                    aria-label="Target calendar"
                    value={effectiveCalId}
                    onChange={(e) => setSelectedCalId(Number(e.target.value))}
                    className="h-8 max-w-[150px] text-xs"
                  >
                    {writable.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </Select>
                </div>
              )}
              <Button
                variant="primary"
                size="sm"
                loading={importIcs.isPending}
                disabled={!effectiveCalId}
                onClick={handleAdd}
              >
                Add to Calendar
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
