import { useEffect, useMemo, useState } from 'react';
import { NavLink } from 'react-router';
import {
  AlertTriangle,
  CalendarPlus,
  Check,
  ChevronLeft,
  ChevronRight,
  LogOut,
  MoreHorizontal,
  Palette,
  Pencil,
  Plus,
  RefreshCw,
  Settings,
  Share2,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { LogoMark } from '../../components/Logo';
import { useSession } from '../../lib/session';
import { Avatar } from '../../components/ui/misc';
import { Menu, MenuItem, MenuSeparator } from '../../components/ui/overlay';
import { Tooltip } from '../../components/ui/tooltip';
import { eventOccursOnDay, getMonthGridDays, getWeekdayLabels, isSameDayLocal, isTodayLocal, type WeekStart } from './date-utils';
import { normalizeHexColor, type CalendarOccurrence, type CalendarRecord, type CalendarSubscriptionRecord } from './types';

function ColorCheckbox({ color, checked, onToggle, label }: { color: string; checked: boolean; onToggle: () => void; label: string }) {
  const hex = normalizeHexColor(color);
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      className="grid h-[15px] w-[15px] shrink-0 place-items-center rounded-[4px] border-[1.5px] transition-colors"
      style={{
        borderColor: hex,
        backgroundColor: checked ? hex : 'transparent',
      }}
    >
      {checked && <Check className="h-[11px] w-[11px] text-white" strokeWidth={3} />}
    </button>
  );
}

export function CalendarSidebar({
  activeDate,
  weekStart = 'monday',
  onSelectDate,
  calendars,
  subscriptions,
  events,
  refreshingSubId,
  onNewEvent,
  onToggleCalendar,
  onNewCalendar,
  onEditCalendar,
  onSetDefaultCalendar,
  onShareCalendar,
  onDeleteCalendar,
  onColorSharedCalendar,
  onLeaveSharedCalendar,
  onToggleSubscription,
  onNewSubscription,
  onEditSubscription,
  onRefreshSubscription,
  onDeleteSubscription,
  onClose,
}: {
  activeDate: Date;
  weekStart?: WeekStart;
  onSelectDate: (d: Date) => void;
  calendars: CalendarRecord[];
  subscriptions: CalendarSubscriptionRecord[];
  events: CalendarOccurrence[];
  refreshingSubId?: number | null;
  onNewEvent: () => void;
  onToggleCalendar: (cal: CalendarRecord) => void;
  onNewCalendar: () => void;
  onEditCalendar: (cal: CalendarRecord) => void;
  onSetDefaultCalendar: (cal: CalendarRecord) => void;
  onShareCalendar?: (cal: CalendarRecord) => void;
  onDeleteCalendar: (cal: CalendarRecord) => void;
  onColorSharedCalendar?: (cal: CalendarRecord) => void;
  onLeaveSharedCalendar?: (cal: CalendarRecord) => void;
  onToggleSubscription: (sub: CalendarSubscriptionRecord) => void;
  onNewSubscription: () => void;
  onEditSubscription: (sub: CalendarSubscriptionRecord) => void;
  onRefreshSubscription: (sub: CalendarSubscriptionRecord) => void;
  onDeleteSubscription: (sub: CalendarSubscriptionRecord) => void;
  onClose?: () => void;
}) {
  const { data: session } = useSession();
  const user = session?.user;
  const [miniMonth, setMiniMonth] = useState(() => new Date(activeDate.getFullYear(), activeDate.getMonth(), 1));

  useEffect(() => {
    setMiniMonth((prev) =>
      prev.getFullYear() === activeDate.getFullYear() && prev.getMonth() === activeDate.getMonth()
        ? prev
        : new Date(activeDate.getFullYear(), activeDate.getMonth(), 1),
    );
  }, [activeDate]);

  const miniDays = useMemo(() => getMonthGridDays(miniMonth, weekStart), [miniMonth, weekStart]);
  const miniWeekdays = useMemo(() => getWeekdayLabels(weekStart, 'narrow'), [weekStart]);
  const owned = useMemo(() => calendars.filter((c) => c.isOwner), [calendars]);
  const shared = useMemo(() => calendars.filter((c) => !c.isOwner), [calendars]);

  return (
    <div className="flex h-full flex-col">
      {onClose && (
        <div className="flex items-center gap-2.5 px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2 md:hidden">
          <LogoMark size={24} />
          <span className="flex-1 truncate text-[15px] font-semibold">{session?.instanceName ?? 'OpenInbox'}</span>
          <button type="button" onClick={onClose} className="grid h-9 w-9 place-items-center rounded-lg text-muted hover:bg-surface-2" aria-label="Close calendar menu">
            <X className="h-[18px] w-[18px]" />
          </button>
        </div>
      )}

      <div className="px-3 pt-3 pb-2 max-md:pt-1.5">
        <button
          type="button"
          data-oi-new-event-trigger="1"
          onClick={() => {
            onClose?.();
            onNewEvent();
          }}
          className="flex h-11 w-full items-center gap-[9px] rounded-[10px] bg-primary pr-2.5 pl-3 text-[15px] font-medium text-primary-fg shadow-[var(--shadow),inset_0_1px_0_rgb(255_255_255/0.12)] transition-colors hover:bg-primary-hover md:h-[38px] md:rounded-[9px] md:text-sm"
        >
          <CalendarPlus className="h-4 w-4" />
          <span className="flex-1 text-left">New event</span>
          <span className="hidden h-[18px] w-[18px] place-items-center rounded bg-white/15 font-mono text-[11px] leading-none font-medium md:grid">N</span>
        </button>
      </div>

      <div className="scroll-thin flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-3 pt-2 pb-3">
        {/* Mini Month Picker */}
        <section aria-label="Mini calendar">
          <div className="mb-2 flex items-center justify-between px-1">
            <span className="text-[12.5px] font-semibold text-fg">
              {miniMonth.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}
            </span>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                aria-label="Previous month"
                onClick={() => setMiniMonth((m) => new Date(m.getFullYear(), m.getMonth() - 1, 1))}
                className="grid h-6 w-6 place-items-center rounded-md text-muted hover:bg-surface-2 hover:text-fg"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label="Next month"
                onClick={() => setMiniMonth((m) => new Date(m.getFullYear(), m.getMonth() + 1, 1))}
                className="grid h-6 w-6 place-items-center rounded-md text-muted hover:bg-surface-2 hover:text-fg"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          <div className="grid grid-cols-7 gap-y-0.5 text-center">
            {miniWeekdays.map((w, i) => (
              <div key={i} className="py-1 text-[10.5px] font-medium text-faint">
                {w}
              </div>
            ))}
            {miniDays.map((d) => {
              const inMonth = d.getMonth() === miniMonth.getMonth();
              const today = isTodayLocal(d);
              const selected = isSameDayLocal(d, activeDate);
              const hasEvent = events.some((e) => eventOccursOnDay(e, d));
              return (
                <button
                  key={d.toISOString()}
                  type="button"
                  onClick={() => {
                    onSelectDate(d);
                    onClose?.();
                  }}
                  aria-label={d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
                  aria-pressed={selected}
                  className={cn(
                    'relative mx-auto flex h-7 w-7 flex-col items-center justify-center rounded-full text-[11.5px] tabular-nums transition-colors',
                    today && 'bg-primary font-semibold text-primary-fg hover:bg-primary-hover',
                    !today && selected && 'bg-primary-soft font-semibold text-primary-text',
                    !today && !selected && inMonth && 'text-fg hover:bg-surface-2',
                    !today && !selected && !inMonth && 'text-faint/70 hover:bg-surface-2',
                  )}
                >
                  <span>{d.getDate()}</span>
                  {hasEvent && !today && <span className="absolute bottom-0.5 h-1 w-1 rounded-full bg-primary" />}
                </button>
              );
            })}
          </div>
        </section>

        {/* My Calendars */}
        <section aria-label="My Calendars">
          <div className="mb-1 flex items-center justify-between px-1">
            <h3 className="text-[11.5px] font-semibold tracking-wide text-faint uppercase">My Calendars</h3>
            <button
              type="button"
              onClick={onNewCalendar}
              aria-label="Create calendar"
              className="grid h-6 w-6 place-items-center rounded-md text-muted hover:bg-surface-2 hover:text-fg"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="space-y-0.5">
            {owned.map((cal) => (
              <div
                key={cal.id}
                onClick={() => onToggleCalendar(cal)}
                className="group flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 transition-colors hover:bg-surface-2 max-md:min-h-10"
              >
                <ColorCheckbox
                  color={cal.color}
                  checked={cal.isVisible}
                  onToggle={() => onToggleCalendar(cal)}
                  label={`Toggle ${cal.name} visibility`}
                />
                <span className={cn('min-w-0 flex-1 truncate text-[13px]', cal.isVisible ? 'text-fg' : 'text-muted')}>{cal.name}</span>
                {cal.isDefault && (
                  <span className="rounded bg-surface-2 px-1 py-px text-[10px] font-medium text-faint group-hover:bg-surface-3">Default</span>
                )}
                <div onClick={(e) => e.stopPropagation()}>
                  <Menu
                    className="w-48"
                    trigger={({ onClick }) => (
                      <button
                        type="button"
                        onClick={onClick}
                        aria-label={`Options for ${cal.name}`}
                        className="grid h-6 w-6 place-items-center rounded text-faint opacity-100 hover:bg-surface-3 hover:text-fg md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
                      >
                        <MoreHorizontal className="h-3.5 w-3.5" />
                      </button>
                    )}
                  >
                    <MenuItem icon={<Pencil />} onClick={() => onEditCalendar(cal)}>
                      Edit calendar
                    </MenuItem>
                    {onShareCalendar && (
                      <MenuItem icon={<Share2 />} onClick={() => onShareCalendar(cal)}>
                        Share &amp; .ics link
                      </MenuItem>
                    )}
                    {!cal.isDefault && (
                      <MenuItem icon={<Star />} onClick={() => onSetDefaultCalendar(cal)}>
                        Set as default
                      </MenuItem>
                    )}
                    {owned.length > 1 && (
                      <>
                        <MenuSeparator />
                        <MenuItem icon={<Trash2 />} danger onClick={() => onDeleteCalendar(cal)}>
                          Delete calendar
                        </MenuItem>
                      </>
                    )}
                  </Menu>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Shared With Me */}
        {shared.length > 0 && (
          <section aria-label="Shared With Me">
            <div className="mb-1 flex items-center justify-between px-1">
              <h3 className="text-[11.5px] font-semibold tracking-wide text-faint uppercase">Shared With Me</h3>
            </div>
            <div className="space-y-0.5">
              {shared.map((cal) => (
                <div
                  key={cal.id}
                  onClick={() => onToggleCalendar(cal)}
                  className="group flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 transition-colors hover:bg-surface-2 max-md:min-h-11"
                >
                  <ColorCheckbox
                    color={cal.color}
                    checked={cal.isVisible}
                    onToggle={() => onToggleCalendar(cal)}
                    label={`Toggle ${cal.name} visibility`}
                  />
                  <div className="min-w-0 flex-1 leading-tight">
                    <div className={cn('truncate text-[13px]', cal.isVisible ? 'text-fg' : 'text-muted')}>{cal.name}</div>
                    <div className="truncate text-[11px] text-faint">
                      {cal.ownerEmail} · {cal.permission === 'write' ? 'Can edit' : 'View only'}
                    </div>
                  </div>
                  <div onClick={(e) => e.stopPropagation()}>
                    <Menu
                      className="w-44"
                      trigger={({ onClick }) => (
                        <button
                          type="button"
                          onClick={onClick}
                          aria-label={`Options for shared calendar ${cal.name}`}
                          className="grid h-6 w-6 place-items-center rounded text-faint opacity-100 hover:bg-surface-3 hover:text-fg md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
                        >
                          <MoreHorizontal className="h-3.5 w-3.5" />
                        </button>
                      )}
                    >
                      {onColorSharedCalendar && (
                        <MenuItem icon={<Palette />} onClick={() => onColorSharedCalendar(cal)}>
                          Change color
                        </MenuItem>
                      )}
                      {onLeaveSharedCalendar && (
                        <>
                          <MenuSeparator />
                          <MenuItem icon={<LogOut />} danger onClick={() => onLeaveSharedCalendar(cal)}>
                            Remove from view
                          </MenuItem>
                        </>
                      )}
                    </Menu>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Subscribed Calendars */}
        <section aria-label="Subscribed Calendars">
          <div className="mb-1 flex items-center justify-between px-1">
            <h3 className="text-[11.5px] font-semibold tracking-wide text-faint uppercase">Subscribed (.ics)</h3>
            <button
              type="button"
              onClick={onNewSubscription}
              aria-label="Subscribe to .ics calendar"
              className="grid h-6 w-6 place-items-center rounded-md text-muted hover:bg-surface-2 hover:text-fg"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
          {subscriptions.length === 0 ? (
            <p className="px-1.5 text-xs text-faint">Add an external .ics URL to view read-only feeds.</p>
          ) : (
            <div className="space-y-0.5">
              {subscriptions.map((sub) => {
                const refreshing = refreshingSubId === sub.id;
                return (
                  <div
                    key={sub.id}
                    onClick={() => onToggleSubscription(sub)}
                    className="group flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 transition-colors hover:bg-surface-2 max-md:min-h-10"
                  >
                    <ColorCheckbox
                      color={sub.color}
                      checked={sub.isVisible}
                      onToggle={() => onToggleSubscription(sub)}
                      label={`Toggle ${sub.name} visibility`}
                    />
                    <span className={cn('min-w-0 flex-1 truncate text-[13px]', sub.isVisible ? 'text-fg' : 'text-muted')}>{sub.name}</span>
                    {sub.lastError && (
                      <Tooltip content={sub.lastError}>
                        <span className="inline-flex text-warning" aria-label={`Sync error: ${sub.lastError}`}>
                          <AlertTriangle className="h-3.5 w-3.5" />
                        </span>
                      </Tooltip>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRefreshSubscription(sub);
                      }}
                      disabled={refreshing}
                      aria-label={`Refresh ${sub.name}`}
                      className="grid h-6 w-6 place-items-center rounded text-faint hover:bg-surface-3 hover:text-fg disabled:opacity-50"
                    >
                      <RefreshCw className={cn('h-3 w-3', refreshing && 'animate-spin text-primary')} />
                    </button>
                    <div onClick={(e) => e.stopPropagation()}>
                      <Menu
                        className="w-44"
                        trigger={({ onClick }) => (
                          <button
                            type="button"
                            onClick={onClick}
                            aria-label={`Options for ${sub.name}`}
                            className="grid h-6 w-6 place-items-center rounded text-faint opacity-100 hover:bg-surface-3 hover:text-fg md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
                          >
                            <MoreHorizontal className="h-3.5 w-3.5" />
                          </button>
                        )}
                      >
                        <MenuItem icon={<Pencil />} onClick={() => onEditSubscription(sub)}>
                          Edit &amp; color
                        </MenuItem>
                        <MenuItem icon={<RefreshCw />} onClick={() => onRefreshSubscription(sub)}>
                          Refresh feed
                        </MenuItem>
                        <MenuSeparator />
                        <MenuItem icon={<Trash2 />} danger onClick={() => onDeleteSubscription(sub)}>
                          Unsubscribe
                        </MenuItem>
                      </Menu>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
      <div className="hidden border-t border-border p-2 md:block">
        <NavLink to="/settings/calendar" onClick={onClose} className="flex h-8 items-center gap-2.5 rounded-md px-2 text-[13px] text-muted hover:bg-surface-2 hover:text-fg">
          <Settings className="h-[15px] w-[15px] text-faint" /> Settings
        </NavLink>
      </div>
      <div className="flex items-center gap-2.5 border-t border-border px-3 pt-2.5 pb-[max(env(safe-area-inset-bottom),12px)] md:hidden">
        <Avatar name={user?.name ?? ''} address={user?.email ?? ''} size={32} />
        <div className="min-w-0 flex-1 leading-tight">
          <div className="truncate text-[13.5px] font-semibold">{user?.name}</div>
          <div className="truncate text-xs text-muted">{user?.email}</div>
        </div>
        <NavLink to="/settings/calendar" onClick={onClose} className="grid h-9 w-9 place-items-center rounded-lg text-muted hover:bg-surface-2" aria-label="Settings">
          <Settings className="h-[18px] w-[18px]" />
        </NavLink>
      </div>
    </div>
  );
}
