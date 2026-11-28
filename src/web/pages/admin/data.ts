import { useQuery } from '@tanstack/react-query';
import { get } from '../../lib/api';
import type { Overview } from '../../lib/types';

// The overview page polls; the admin layout only reads it once (and whatever the page fetched since).
export function useOverview(poll = false) {
  return useQuery({ queryKey: ['admin', 'overview'], queryFn: () => get<Overview>('/admin/overview'), refetchInterval: poll ? 60_000 : false, staleTime: poll ? 0 : 5 * 60_000 });
}

// What needs attention, each with the page that shows it: the sidebar badges, the status card
// and the Overview's Problems tile all point there, not all to Mail flow.
export interface Problem {
  key: string;
  count: number;
  label: string;
  to: string;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function problemList(p: Overview['problems']): Problem[] {
  const list: (Problem | false)[] = [
    p.domainErrors > 0 && { key: 'receiving', count: p.domainErrors, label: count(p.domainErrors, 'domain not receiving mail', 'domains not receiving mail'), to: '/admin/domains' },
    p.domainSendingErrors > 0 && { key: 'sending', count: p.domainSendingErrors, label: count(p.domainSendingErrors, 'domain with a sending problem', 'domains with a sending problem'), to: '/admin/domains' },
    p.providerErrors > 0 && { key: 'providers', count: p.providerErrors, label: count(p.providerErrors, 'sending provider failing', 'sending providers failing'), to: '/admin/integrations' },
    p.failed > 0 && { key: 'failed', count: p.failed, label: count(p.failed, 'message failed to send', 'messages failed to send'), to: '/admin/mailflow' },
    p.unparsed > 0 && { key: 'unparsed', count: p.unparsed, label: count(p.unparsed, "message couldn't be read", "messages couldn't be read"), to: '/admin/mailflow' },
  ];
  return list.filter((x): x is Problem => !!x);
}

export const problemTotal = (list: Problem[]) => list.reduce((n, x) => n + x.count, 0);
export const problemsAt = (list: Problem[], to: string) => problemTotal(list.filter((x) => x.to === to));
