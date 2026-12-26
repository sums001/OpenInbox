import { useMemo, useState } from 'react';
import { cn } from '../../lib/utils';
import { formatRruleSummary, parseRrule, type RruleFreq } from '../../../shared/rrule';
import { Input, Select } from '../../components/ui/form';

const BYDAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const ORDINAL_NAMES: Record<number, string> = { 1: '1st', 2: '2nd', 3: '3rd', 4: '4th', [-1]: 'last' };

const PILLS_MON = [
  { wd: 1, label: 'Mo', code: 'MO' },
  { wd: 2, label: 'Tu', code: 'TU' },
  { wd: 3, label: 'We', code: 'WE' },
  { wd: 4, label: 'Th', code: 'TH' },
  { wd: 5, label: 'Fr', code: 'FR' },
  { wd: 6, label: 'Sa', code: 'SA' },
  { wd: 0, label: 'Su', code: 'SU' },
];
const PILLS_SUN = [PILLS_MON[6], ...PILLS_MON.slice(0, 6)];

interface CustomState {
  interval: number;
  freq: RruleFreq;
  weekdays: number[]; // 0..6
  monthlyMode: 'monthday' | 'weekday';
  ordinal: number; // 1,2,3,4,-1
  weekday: number; // 0..6
  endType: 'never' | 'until' | 'count';
  untilDate: string; // YYYY-MM-DD
  count: number;
}

function dateParts(dateStr: string): { year: number; month: number; day: number; wd: number; nth: number; isLast: boolean } {
  const [y, m, d] = dateStr.split('-').map(Number);
  const year = y || 2026;
  const month = (m || 1) - 1;
  const day = d || 1;
  const dt = new Date(Date.UTC(year, month, day));
  const wd = dt.getUTCDay();
  const nth = Math.min(4, Math.ceil(day / 7));
  const nextWeek = new Date(Date.UTC(year, month, day + 7));
  const isLast = nextWeek.getUTCMonth() !== month;
  return { year, month, day, wd, nth, isLast };
}

function buildFromCustom(c: CustomState, startDay: number): string {
  const parts: string[] = [`FREQ=${c.freq}`];
  if (c.interval > 1) parts.push(`INTERVAL=${Math.min(99, Math.max(1, Math.round(c.interval)))}`);
  if (c.freq === 'WEEKLY' && c.weekdays.length > 0) {
    const ordered = [...new Set(c.weekdays)].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
    parts.push(`BYDAY=${ordered.map((w) => BYDAY_CODES[w]).join(',')}`);
  } else if (c.freq === 'MONTHLY') {
    if (c.monthlyMode === 'weekday') {
      parts.push(`BYDAY=${c.ordinal}${BYDAY_CODES[c.weekday]}`);
    } else {
      parts.push(`BYMONTHDAY=${startDay}`);
    }
  }
  if (c.endType === 'until' && c.untilDate) {
    parts.push(`UNTIL=${c.untilDate.replaceAll('-', '')}T235959Z`);
  } else if (c.endType === 'count' && c.count > 0) {
    parts.push(`COUNT=${Math.min(999, Math.max(1, Math.round(c.count)))}`);
  }
  return parts.join(';');
}

function parseToCustom(rrule: string | null, startDate: string): CustomState {
  const p = dateParts(startDate);
  const base: CustomState = {
    interval: 1,
    freq: 'WEEKLY',
    weekdays: [p.wd],
    monthlyMode: 'monthday',
    ordinal: p.isLast ? -1 : p.nth,
    weekday: p.wd,
    endType: 'never',
    untilDate: '',
    count: 10,
  };
  const parsed = parseRrule(rrule);
  if (!parsed) return base;
  const endType: CustomState['endType'] = parsed.untilMs !== null ? 'until' : parsed.count !== null ? 'count' : 'never';
  const untilDate = parsed.untilMs !== null ? new Date(parsed.untilMs).toISOString().slice(0, 10) : '';
  const monthlyWeekday = parsed.freq === 'MONTHLY' && parsed.byDay.length === 1 && parsed.byDay[0].ordinal !== null;
  return {
    interval: parsed.interval,
    freq: parsed.freq,
    weekdays: parsed.freq === 'WEEKLY' && parsed.byDay.length > 0 ? parsed.byDay.map((d) => d.weekday) : [p.wd],
    monthlyMode: monthlyWeekday ? 'weekday' : 'monthday',
    ordinal: monthlyWeekday ? (parsed.byDay[0].ordinal ?? 1) : p.isLast ? -1 : p.nth,
    weekday: monthlyWeekday ? parsed.byDay[0].weekday : p.wd,
    endType,
    untilDate,
    count: parsed.count ?? 10,
  };
}

export function RecurrencePicker({
  value,
  startDate,
  weekStart = 'monday',
  onChange,
  compact = false,
}: {
  value: string | null;
  startDate: string;
  weekStart?: 'monday' | 'sunday';
  onChange: (rrule: string | null) => void;
  compact?: boolean;
}) {
  const p = useMemo(() => dateParts(startDate), [startDate]);
  const ordValue = p.isLast && p.day > 21 ? -1 : p.nth;
  const ordLabel = ORDINAL_NAMES[ordValue] ?? `${ordValue}th`;

  const presets = useMemo(() => {
    const wdCode = BYDAY_CODES[p.wd];
    return [
      { key: 'none', label: 'Does not repeat', rrule: null as string | null },
      { key: 'daily', label: 'Daily', rrule: 'FREQ=DAILY' },
      { key: 'weekly', label: `Weekly on ${WEEKDAY_NAMES[p.wd]}`, rrule: `FREQ=WEEKLY;BYDAY=${wdCode}` },
      { key: 'weekdays', label: 'Every weekday (Mon–Fri)', rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' },
      { key: 'monthly_day', label: `Monthly on day ${p.day}`, rrule: `FREQ=MONTHLY;BYMONTHDAY=${p.day}` },
      { key: 'monthly_nth', label: `Monthly on the ${ordLabel} ${WEEKDAY_NAMES[p.wd]}`, rrule: `FREQ=MONTHLY;BYDAY=${ordValue}${wdCode}` },
      { key: 'yearly', label: `Annually on ${MONTH_NAMES[p.month]} ${p.day}`, rrule: 'FREQ=YEARLY' },
    ];
  }, [p, ordValue, ordLabel]);

  const matchedPreset = useMemo(() => {
    const normalized = value ? value.trim().replace(/^RRULE:/i, '').toUpperCase() : null;
    if (!normalized) return 'none';
    if (normalized === 'FREQ=WEEKLY') return 'weekly';
    if (normalized === 'FREQ=MONTHLY') return 'monthly_day';
    const hit = presets.find((pr) => pr.rrule && pr.rrule.toUpperCase() === normalized);
    return hit ? hit.key : 'custom';
  }, [value, presets]);

  const [showCustom, setShowCustom] = useState(matchedPreset === 'custom');
  const [custom, setCustom] = useState<CustomState>(() => parseToCustom(value, startDate));
  const pills = weekStart === 'sunday' ? PILLS_SUN : PILLS_MON;

  const activeKey = showCustom ? 'custom' : matchedPreset;

  const updateCustom = (patch: Partial<CustomState>) => {
    const next = { ...custom, ...patch };
    setCustom(next);
    onChange(buildFromCustom(next, p.day));
  };

  const toggleWeekday = (wd: number) => {
    const exists = custom.weekdays.includes(wd);
    let next: number[];
    if (exists) {
      if (custom.weekdays.length <= 1) return; // keep at least one weekday selected
      next = custom.weekdays.filter((d) => d !== wd);
    } else {
      next = [...custom.weekdays, wd];
    }
    updateCustom({ weekdays: next });
  };

  const handlePresetChange = (key: string) => {
    if (key === 'custom') {
      const next = parseToCustom(value, startDate);
      setCustom(next);
      setShowCustom(true);
      onChange(buildFromCustom(next, p.day));
      return;
    }
    setShowCustom(false);
    const chosen = presets.find((pr) => pr.key === key);
    onChange(chosen?.rrule ?? null);
  };

  return (
    <div className="space-y-2">
      <Select
        aria-label="Recurrence"
        value={activeKey}
        onChange={(e) => handlePresetChange(e.target.value)}
        className={compact ? 'h-8 text-xs' : undefined}
      >
        {presets.map((pr) => (
          <option key={pr.key} value={pr.key}>
            {pr.label}
          </option>
        ))}
        <option value="custom">Custom…</option>
      </Select>

      {activeKey === 'custom' && (
        <div className="space-y-2.5 rounded-lg border border-border bg-surface-2/60 p-2.5 text-xs">
          <div className="flex items-center gap-2">
            <span className="shrink-0 font-medium text-muted">Repeat every</span>
            <Input
              type="number"
              min={1}
              max={99}
              aria-label="Repeat interval"
              value={custom.interval}
              onChange={(e) => updateCustom({ interval: Math.min(99, Math.max(1, Number(e.target.value) || 1)) })}
              className="h-7 w-16 text-center text-xs tabular-nums"
            />
            <Select
              aria-label="Repeat frequency"
              value={custom.freq}
              onChange={(e) => updateCustom({ freq: e.target.value as RruleFreq })}
              className="h-7 flex-1 text-xs"
            >
              <option value="DAILY">{custom.interval === 1 ? 'day' : 'days'}</option>
              <option value="WEEKLY">{custom.interval === 1 ? 'week' : 'weeks'}</option>
              <option value="MONTHLY">{custom.interval === 1 ? 'month' : 'months'}</option>
              <option value="YEARLY">{custom.interval === 1 ? 'year' : 'years'}</option>
            </Select>
          </div>

          {custom.freq === 'WEEKLY' && (
            <div className="space-y-1">
              <div className="font-medium text-muted">Repeat on</div>
              <div className="flex flex-wrap gap-1">
                {pills.map((pl) => {
                  const on = custom.weekdays.includes(pl.wd);
                  return (
                    <button
                      key={pl.code}
                      type="button"
                      aria-pressed={on}
                      onClick={() => toggleWeekday(pl.wd)}
                      className={cn(
                        'grid h-7 w-7 place-items-center rounded-full text-[11px] font-semibold transition-colors',
                        on ? 'bg-primary text-primary-fg' : 'border border-border bg-surface text-muted hover:bg-surface-3 hover:text-fg',
                      )}
                    >
                      {pl.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {custom.freq === 'MONTHLY' && (
            <div className="space-y-1.5">
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="radio"
                  name="monthly-mode"
                  checked={custom.monthlyMode === 'monthday'}
                  onChange={() => updateCustom({ monthlyMode: 'monthday' })}
                  className="accent-[var(--primary)]"
                />
                <span>On day {p.day}</span>
              </label>
              <label className="flex flex-wrap cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="monthly-mode"
                  checked={custom.monthlyMode === 'weekday'}
                  onChange={() => updateCustom({ monthlyMode: 'weekday' })}
                  className="accent-[var(--primary)]"
                />
                <span>On the</span>
                <Select
                  aria-label="Weekday ordinal"
                  value={custom.ordinal}
                  onChange={(e) => updateCustom({ monthlyMode: 'weekday', ordinal: Number(e.target.value) })}
                  className="h-7 w-[76px] text-xs"
                >
                  <option value={1}>1st</option>
                  <option value={2}>2nd</option>
                  <option value={3}>3rd</option>
                  <option value={4}>4th</option>
                  <option value={-1}>last</option>
                </Select>
                <Select
                  aria-label="Weekday"
                  value={custom.weekday}
                  onChange={(e) => updateCustom({ monthlyMode: 'weekday', weekday: Number(e.target.value) })}
                  className="h-7 flex-1 min-w-[100px] text-xs"
                >
                  {WEEKDAY_NAMES.map((name, i) => (
                    <option key={name} value={i}>
                      {name}
                    </option>
                  ))}
                </Select>
              </label>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <span className="shrink-0 font-medium text-muted">Ends</span>
              <Select
                aria-label="Recurrence end"
                value={custom.endType}
                onChange={(e) => updateCustom({ endType: e.target.value as CustomState['endType'] })}
                className="h-7 flex-1 text-xs"
              >
                <option value="never">Never</option>
                <option value="until">On date</option>
                <option value="count">After occurrences</option>
              </Select>
            </div>
            {custom.endType === 'until' && (
              <Input
                type="date"
                aria-label="Repeat until date"
                min={startDate}
                value={custom.untilDate}
                onChange={(e) => updateCustom({ untilDate: e.target.value })}
                className="h-7 text-xs"
                required
              />
            )}
            {custom.endType === 'count' && (
              <div className="flex items-center gap-2">
                <span className="text-muted">After</span>
                <Input
                  type="number"
                  min={1}
                  max={999}
                  aria-label="Occurrences count"
                  value={custom.count}
                  onChange={(e) => updateCustom({ count: Math.max(1, Math.min(999, Number(e.target.value) || 1)) })}
                  className="h-7 w-20 text-center text-xs tabular-nums"
                  required
                />
                <span className="text-muted">occurrences</span>
              </div>
            )}
          </div>

          <div className="border-t border-border/70 pt-1.5 text-[11.5px] font-medium text-primary-text">
            {formatRruleSummary(value)}
          </div>
        </div>
      )}
    </div>
  );
}
