import { useEffect, useState } from 'react';
import { Link2, RefreshCw, Share2, Trash2, UserPlus } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Field, Input, Select, Switch } from '../../components/ui/form';
import { Avatar, CopyButton, Spinner } from '../../components/ui/misc';
import { Dialog } from '../../components/ui/overlay';
import { errorText } from '../../lib/api';
import { useAddCalendarShare, useCalendarShares, useRemoveCalendarShare, useUpdateCalendarIcsToken, useUpdateCalendarShare } from './data';
import { normalizeHexColor, type CalendarRecord } from './types';

export function ShareCalendarModal({
  open,
  calendar,
  onClose,
}: {
  open: boolean;
  calendar: CalendarRecord | null;
  onClose: () => void;
}) {
  const [email, setEmail] = useState('');
  const [permission, setPermission] = useState<'read' | 'write'>('read');
  const [formError, setFormError] = useState('');

  const sharesQuery = useCalendarShares(open && calendar ? calendar.id : null);
  const addShare = useAddCalendarShare();
  const updateShare = useUpdateCalendarShare();
  const removeShare = useRemoveCalendarShare();
  const updateIcs = useUpdateCalendarIcsToken();

  useEffect(() => {
    if (open) {
      setEmail('');
      setPermission('read');
      setFormError('');
    }
  }, [open, calendar?.id]);

  if (!calendar) return null;
  const shares = sharesQuery.data?.shares ?? [];

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = email.trim();
    if (!trimmed) return;
    setFormError('');
    addShare.mutate(
      { calendarId: calendar.id, email: trimmed, permission },
      {
        onSuccess: () => setEmail(''),
        onError: (err) => setFormError(errorText(err)),
      },
    );
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <span className="h-3 w-3 rounded-full" style={{ backgroundColor: normalizeHexColor(calendar.color) }} />
          <span>Share “{calendar.name}”</span>
        </span>
      }
      description="Share this calendar with any user registered on this OpenInbox instance across any domain."
      icon={<Share2 />}
      tone="primary"
      size="md"
      footer={<Button onClick={onClose}>Done</Button>}
    >
      <div className="space-y-5">
        <form onSubmit={handleAdd} className="space-y-2.5">
          <div className="grid gap-2 sm:grid-cols-[1fr_132px_auto] sm:items-end">
            <Field label="Add user by email" id="share-email">
              <Input
                id="share-email"
                type="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setFormError('');
                }}
                placeholder="colleague@any-domain.com"
                required
                autoFocus
              />
            </Field>
            <Field label="Access" id="share-role">
              <Select id="share-role" value={permission} onChange={(e) => setPermission(e.target.value as 'read' | 'write')}>
                <option value="read">Can view</option>
                <option value="write">Can edit</option>
              </Select>
            </Field>
            <Button type="submit" variant="primary" className="h-9" loading={addShare.isPending} icon={<UserPlus className="h-3.5 w-3.5" />}>
              Add
            </Button>
          </div>
          {formError && <p className="text-xs text-danger">{formError}</p>}
        </form>

        <div className="space-y-2">
          <h3 className="text-xs font-semibold tracking-wide text-faint uppercase">People with access</h3>
          {sharesQuery.isLoading ? (
            <div className="flex items-center justify-center py-6">
              <Spinner />
            </div>
          ) : shares.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border bg-surface-2/40 px-4 py-5 text-center text-xs text-muted">
              Only you have access to this calendar right now.
            </div>
          ) : (
            <div className="divide-y divide-border rounded-lg border border-border bg-surface">
              {shares.map((s) => (
                <div key={s.id} className="flex flex-wrap items-center gap-2.5 px-3 py-2.5 sm:flex-nowrap">
                  <Avatar name={s.name || s.email} address={s.email} size={30} />
                  <div className="min-w-0 flex-1 leading-tight">
                    <div className="truncate text-[13px] font-medium text-fg">{s.name || s.email}</div>
                    {s.name && <div className="truncate text-xs text-muted">{s.email}</div>}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Select
                      aria-label={`Permission for ${s.email}`}
                      value={s.permission}
                      onChange={(e) =>
                        updateShare.mutate({
                          calendarId: calendar.id,
                          payload: { shareId: s.id, permission: e.target.value as 'read' | 'write' },
                        })
                      }
                      className="h-8 w-[112px] text-[12.5px]"
                    >
                      <option value="read">Can view</option>
                      <option value="write">Can edit</option>
                    </Select>
                    <button
                      type="button"
                      aria-label={`Remove ${s.email}`}
                      disabled={removeShare.isPending}
                      onClick={() => removeShare.mutate({ calendarId: calendar.id, shareId: s.id })}
                      className="grid h-8 w-8 place-items-center rounded-md text-faint hover:bg-danger-soft hover:text-danger disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Public read-only .ics feed link */}
        <div className="space-y-3 border-t border-border pt-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <Link2 className="mt-0.5 h-4 w-4 shrink-0 text-faint" />
              <div>
                <div className="text-[13px] font-semibold text-fg">Public .ics feed link</div>
                <div className="text-xs text-muted">
                  Anyone with this link can subscribe (read-only) from Apple Calendar, Google Calendar, or Thunderbird.
                </div>
              </div>
            </div>
            <Switch
              checked={calendar.icsShareEnabled}
              disabled={updateIcs.isPending}
              label="Enable public .ics feed link"
              onChange={(enabled) => updateIcs.mutate({ calendarId: calendar.id, enabled })}
            />
          </div>

          {calendar.icsShareEnabled && calendar.icsShareToken && (() => {
            const feedUrl = `${window.location.origin}/api/calendar/ics/${calendar.icsShareToken}.ics`;
            return (
              <div className="space-y-2 rounded-lg border border-border bg-surface-2/60 p-3">
                <div className="flex items-center gap-2">
                  <Input
                    readOnly
                    value={feedUrl}
                    aria-label="Shareable .ics feed URL"
                    onFocus={(e) => e.currentTarget.select()}
                    className="h-8 font-mono text-xs"
                  />
                  <CopyButton text={feedUrl} label="Copy Link" className="h-8 shrink-0 border border-border bg-surface" />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11.5px] text-faint">Regenerating immediately invalidates the previous link.</span>
                  <Button
                    size="xs"
                    variant="ghost"
                    icon={<RefreshCw className="h-3 w-3" />}
                    loading={updateIcs.isPending}
                    onClick={() => updateIcs.mutate({ calendarId: calendar.id, enabled: true, regenerate: true })}
                  >
                    Regenerate Link
                  </Button>
                </div>
              </div>
            );
          })()}
        </div>
      </div>
    </Dialog>
  );
}
