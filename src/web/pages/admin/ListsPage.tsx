// Admin → Lists: mailing-list addresses (like all@) that pass each message on to every member,
// whether an OpenInbox inbox or an outside address forwarded by Cloudflare.
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, CircleCheck, Clock, Mails, Plus, Trash2, X } from 'lucide-react';
import { del, get, patch, post, errorText } from '../../lib/api';
import { useAction, useInvalidate } from '../../lib/hooks';
import { cn } from '../../lib/utils';
import type { DomainInfo, MailboxAdmin } from '../../lib/types';
import { LIST_MAX_MEMBERS, type ListPostPolicy } from '../../../shared/constants';
import { Button, IconButton } from '../../components/ui/button';
import { AddressInput, ChoiceCards, Field, Input, Tick } from '../../components/ui/form';
import { Alert, Card, CardHeader, EmptyState, PageHeader, PageSpinner } from '../../components/ui/misc';
import { Dialog } from '../../components/ui/overlay';

interface MailingList {
  id: number;
  address: string;
  name: string;
  postPolicy: ListPostPolicy;
  mailboxes: { id: number; address: string; displayName: string }[];
  outside: { address: string; verified: boolean }[];
}

interface Members {
  mailboxIds: number[];
  addresses: string[];
}

const POLICY_OPTIONS: { value: ListPostPolicy; label: string; hint: string }[] = [
  { value: 'members', label: 'Members only', hint: 'Only the people on the list can write to it.' },
  { value: 'domain', label: 'Your domains', hint: 'Anyone with an address on your connected domains.' },
  { value: 'anyone', label: 'Anyone', hint: 'Like a normal address. Mail that fails SPF/DMARC is still refused.' },
];
const POLICY_LABEL: Record<ListPostPolicy, string> = { members: 'Members only', domain: 'Your domains', anyone: 'Anyone' };

const grid = 'grid grid-cols-[minmax(0,1fr)_20px] items-center gap-4 px-5 md:grid-cols-[minmax(0,2fr)_minmax(0,1.6fr)_130px_20px]';

function useLists() {
  return useQuery({ queryKey: ['admin', 'lists'], queryFn: () => get<MailingList[]>('/admin/lists') });
}
function useRefresh() {
  const invalidate = useInvalidate();
  return () => invalidate(['admin', 'lists']);
}

function memberSummary(l: MailingList): string {
  const n = l.mailboxes.length + l.outside.length;
  if (!n) return 'No members yet';
  const names = [...l.mailboxes.map((m) => m.address), ...l.outside.map((o) => o.address)];
  return `${n} ${n === 1 ? 'member' : 'members'}: ${names.slice(0, 3).join(', ')}${n > 3 ? ', …' : ''}`;
}

export function ListsPage() {
  const lists = useLists();
  const domains = useQuery({ queryKey: ['admin', 'domains'], queryFn: () => get<DomainInfo[]>('/admin/domains') });
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const refresh = useRefresh();
  if (lists.isLoading) return <PageSpinner />;
  const rows = lists.data ?? [];
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Lists"
        description="One address that reaches a group, like all@ or team@. Every message is passed on to each member: their own copy in OpenInbox, or forwarded to an outside address."
        actions={
          <Button variant="primary" icon={<Plus className="h-[15px] w-[15px]" />} onClick={() => setCreating(true)} disabled={!domains.data?.length}>
            New list
          </Button>
        }
      />
      {rows.length === 0 ? (
        <Card>
          <EmptyState icon={<Mails />} title="No lists yet">
            {domains.data?.length ? 'Create all@ to write to everyone at once.' : 'Add a domain first, then create lists on it.'}
          </EmptyState>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <div className={cn(grid, 'hidden h-[38px] border-b border-border bg-surface-2 text-xs font-medium text-faint md:grid')}>
            <span>Address</span>
            <span>Members</span>
            <span>Who can post</span>
            <span />
          </div>
          {rows.map((l) => (
            <button key={l.id} type="button" onClick={() => navigate(`/admin/lists/${l.id}`)} className={cn(grid, 'min-h-[58px] w-full border-b border-border py-2 text-left text-[13px] transition-colors last:border-b-0 hover:bg-surface-2')}>
              <div className="flex min-w-0 items-center gap-3">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-surface-2 text-muted">
                  <Mails className="h-[15px] w-[15px]" />
                </span>
                <div className="min-w-0 leading-snug">
                  <div className="truncate font-semibold">{l.address}</div>
                  <div className="truncate text-[12.5px] text-muted">{l.name || 'No name'}</div>
                </div>
              </div>
              <span className="hidden truncate text-[12.5px] text-muted md:block">{memberSummary(l)}</span>
              <span className="hidden text-[12.5px] text-muted md:block">{POLICY_LABEL[l.postPolicy]}</span>
              <ChevronRight className="h-[15px] w-[15px] text-faint" />
            </button>
          ))}
        </Card>
      )}
      {creating && domains.data && (
        <CreateListDialog
          domains={domains.data}
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            refresh();
            navigate(`/admin/lists/${id}`);
          }}
        />
      )}
    </div>
  );
}

// Inboxes as tick boxes, plus outside addresses as removable rows.
function MembersEditor({ value, onChange }: { value: Members; onChange: (v: Members) => void }) {
  const mailboxes = useQuery({ queryKey: ['admin', 'mailboxes'], queryFn: () => get<MailboxAdmin[]>('/admin/mailboxes') });
  const [outside, setOutside] = useState('');
  const [error, setError] = useState('');
  const addOutside = () => {
    const a = outside.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a)) return setError('Enter an email address.');
    if (value.addresses.includes(a)) return setError('Already on the list.');
    setError('');
    setOutside('');
    onChange({ ...value, addresses: [...value.addresses, a] });
  };
  const total = value.mailboxIds.length + value.addresses.length;
  return (
    <div className="space-y-4">
      <Field label="OpenInbox inboxes" hint="Each gets its own copy, straight into the inbox.">
        <div className="scroll-thin max-h-56 overflow-y-auto rounded-lg border border-border">
          {(mailboxes.data ?? []).map((m) => {
            const on = value.mailboxIds.includes(m.id);
            const toggle = (v: boolean) => onChange({ ...value, mailboxIds: v ? [...value.mailboxIds, m.id] : value.mailboxIds.filter((x) => x !== m.id) });
            return (
              <div key={m.id} className="flex h-10 cursor-pointer items-center gap-2.5 border-b border-border px-3 text-[13px] last:border-b-0" onClick={() => toggle(!on)}>
                <Tick checked={on} onChange={toggle} label={m.address} />
                <span className="min-w-0 flex-1 truncate">
                  {m.address}
                  {m.displayName && <span className="ml-2 text-xs text-faint">{m.displayName}</span>}
                </span>
              </div>
            );
          })}
          {mailboxes.data && !mailboxes.data.length && <div className="px-3 py-3 text-[13px] text-muted">No inboxes yet.</div>}
        </div>
      </Field>
      <Field label="Outside addresses" hint="Cloudflare emails each new address a link to confirm it. Mail is forwarded once they click it." error={error || undefined}>
        <div className="space-y-2">
          {value.addresses.map((a) => (
            <div key={a} className="flex h-9 items-center gap-2 rounded-lg border border-border pr-1 pl-3 text-[13px]">
              <span className="min-w-0 flex-1 truncate">{a}</span>
              <IconButton label={`Remove ${a}`} icon={<X />} onClick={() => onChange({ ...value, addresses: value.addresses.filter((x) => x !== a) })} className="h-7 w-7 [&>svg]:h-3.5 [&>svg]:w-3.5" />
            </div>
          ))}
          <div className="flex gap-2">
            <Input
              value={outside}
              onChange={(e) => setOutside(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addOutside();
                }
              }}
              placeholder="someone@gmail.com"
              aria-label="Outside address"
            />
            <Button icon={<Plus className="h-3.5 w-3.5" />} onClick={addOutside} disabled={!outside.trim()} className="h-9">
              Add
            </Button>
          </div>
        </div>
      </Field>
      {total > LIST_MAX_MEMBERS && <Alert tone="warning">A list can have up to {LIST_MAX_MEMBERS} members.</Alert>}
    </div>
  );
}

function CreateListDialog({ domains, onClose, onCreated }: { domains: DomainInfo[]; onClose: () => void; onCreated: (id: number) => void }) {
  const [localPart, setLocalPart] = useState('all');
  const [domainId, setDomainId] = useState(domains[0]?.id ?? 0);
  const [name, setName] = useState('');
  const [postPolicy, setPostPolicy] = useState<ListPostPolicy>('members');
  const [members, setMembers] = useState<Members>({ mailboxIds: [], addresses: [] });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await post<{ id: number }>('/admin/lists', { localPart, domainId, name, postPolicy, ...members });
      onCreated(r.id);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title="New list"
      description="An address that passes every message on to its members. Replies go to whoever wrote."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="create-list" loading={busy} disabled={!localPart}>
            Create list
          </Button>
        </>
      }
    >
      <form id="create-list" onSubmit={submit} className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        <Field label="Address" id="list-addr">
          <AddressInput id="list-addr" local={localPart} onLocal={setLocalPart} domainId={domainId} onDomain={setDomainId} domains={domains} placeholder="all" autoFocus />
        </Field>
        <Field label="Name" id="list-name" hint="Shown in members' mail clients next to list mail.">
          <Input id="list-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Everyone" />
        </Field>
        <Field label="Who can post">
          <ChoiceCards value={postPolicy} onChange={setPostPolicy} options={POLICY_OPTIONS} />
        </Field>
        <MembersEditor value={members} onChange={setMembers} />
      </form>
    </Dialog>
  );
}

export function ListDetailPage() {
  const { id } = useParams();
  const lists = useLists();
  const list = lists.data?.find((l) => l.id === Number(id));
  if (lists.isLoading) return <PageSpinner />;
  if (!list)
    return (
      <Card>
        <EmptyState icon={<Mails />} title="List not found" action={<Link to="/admin/lists" className="text-[13px] font-medium text-primary-text hover:underline">Back to lists</Link>} />
      </Card>
    );
  return <ListDetail key={list.id} list={list} />;
}

function ListDetail({ list }: { list: MailingList }) {
  const navigate = useNavigate();
  const refresh = useRefresh();
  const [name, setName] = useState(list.name);
  const [postPolicy, setPostPolicy] = useState(list.postPolicy);
  const [editMembers, setEditMembers] = useState(false);
  const [members, setMembers] = useState<Members>({ mailboxIds: list.mailboxes.map((m) => m.id), addresses: list.outside.map((o) => o.address) });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { run, busy } = useAction();
  const saveMembers = (next: Members) => run('members', () => patch(`/admin/lists/${list.id}`, next).then(refresh), 'Members saved');
  const count = list.mailboxes.length + list.outside.length;
  const waiting = list.outside.filter((o) => !o.verified).length;

  return (
    <div className="flex flex-col gap-5">
      <Link to="/admin/lists" className="-mb-3 flex w-fit items-center gap-1.5 text-[13px] text-muted hover:text-fg">
        <ArrowLeft className="h-3.5 w-3.5" />
        Lists
      </Link>
      <PageHeader title={list.address} description={`Mailing list · ${count} ${count === 1 ? 'member' : 'members'}`} />
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader title="General" />
            <div className="grid gap-x-5 gap-y-4 px-5 py-[18px] sm:grid-cols-2">
              <Field label="Address">
                <Input value={list.address} disabled />
              </Field>
              <Field label="Name" id="ln" hint="Shown next to list mail.">
                <Input id="ln" value={name} onChange={(e) => setName(e.target.value)} placeholder="Everyone" />
              </Field>
              <Field label="Who can post" className="sm:col-span-2">
                <ChoiceCards value={postPolicy} onChange={setPostPolicy} options={POLICY_OPTIONS} />
              </Field>
            </div>
            <div className="flex justify-end border-t border-border px-5 py-3">
              <Button variant="primary" size="sm" loading={busy === 'general'} onClick={() => run('general', () => patch(`/admin/lists/${list.id}`, { name, postPolicy }).then(refresh), 'Saved')}>
                Save
              </Button>
            </div>
          </Card>
          <div className="flex flex-wrap items-center gap-4 rounded-xl border border-[color-mix(in_oklch,var(--danger)_30%,var(--border))] bg-surface px-5 py-4">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-danger">Delete this list</div>
              <div className="text-[12.5px] text-muted text-pretty">Mail to {list.address} will bounce. Copies already in members' inboxes stay.</div>
            </div>
            <Button variant="danger" onClick={() => setConfirmDelete(true)}>
              Delete list
            </Button>
          </div>
        </div>

        <Card>
          <CardHeader
            title={
              <>
                Members <span className="font-normal text-faint">{count}</span>
              </>
            }
            action={
              <button type="button" className="text-[12.5px] font-medium text-primary-text hover:underline" onClick={() => setEditMembers(true)}>
                {count ? 'Edit' : 'Add'}
              </button>
            }
          />
          {count === 0 && <div className="px-5 py-5 text-[13px] text-muted">No members: mail to this list goes nowhere yet.</div>}
          {list.mailboxes.map((m) => (
            <div key={`m${m.id}`} className="flex items-center gap-2.5 border-b border-border py-2.5 pr-3 pl-5">
              <div className="min-w-0 flex-1 leading-snug">
                <div className="truncate text-[13px] font-medium">{m.address}</div>
                <div className="truncate text-xs text-faint">{m.displayName ? `${m.displayName} · ` : ''}OpenInbox inbox</div>
              </div>
              <IconButton label="Remove member" icon={<X />} onClick={() => saveMembers({ mailboxIds: list.mailboxes.filter((x) => x.id !== m.id).map((x) => x.id), addresses: list.outside.map((o) => o.address) })} className="h-7 w-7 [&>svg]:h-3.5 [&>svg]:w-3.5" />
            </div>
          ))}
          {list.outside.map((o) => (
            <div key={o.address} className="flex items-center gap-2.5 border-b border-border py-2.5 pr-3 pl-5">
              <div className="min-w-0 flex-1 leading-snug">
                <div className="truncate text-[13px] font-medium">{o.address}</div>
                <div className={cn('flex items-center gap-1 text-xs', o.verified ? 'text-faint' : 'text-warning')}>
                  {o.verified ? <CircleCheck className="h-3 w-3" /> : <Clock className="h-3 w-3" />}
                  {o.verified ? 'Forwarded' : 'Waiting for them to confirm'}
                </div>
              </div>
              <IconButton label="Remove member" icon={<X />} onClick={() => saveMembers({ mailboxIds: list.mailboxes.map((x) => x.id), addresses: list.outside.filter((x) => x.address !== o.address).map((x) => x.address) })} className="h-7 w-7 [&>svg]:h-3.5 [&>svg]:w-3.5" />
            </div>
          ))}
          <p className="px-5 pt-3 pb-4 text-xs text-faint text-pretty">
            {waiting
              ? `${waiting} outside ${waiting === 1 ? 'address hasn’t' : 'addresses haven’t'} confirmed yet. Cloudflare sent them a link; ask them to check their inbox and spam folder.`
              : "Whoever posts doesn't get their own message back. Replies go to the sender; Reply all includes the list."}
          </p>
        </Card>
      </div>

      <Dialog
        open={editMembers}
        onClose={() => setEditMembers(false)}
        title="Members"
        footer={
          <>
            <Button onClick={() => setEditMembers(false)}>Cancel</Button>
            <Button
              variant="primary"
              loading={busy === 'members'}
              onClick={async () => {
                await saveMembers(members);
                setEditMembers(false);
              }}
            >
              Save members
            </Button>
          </>
        }
      >
        <MembersEditor value={members} onChange={setMembers} />
      </Dialog>
      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        size="sm"
        icon={<Trash2 />}
        tone="danger"
        title={`Delete ${list.address}?`}
        description="Mail sent to it afterwards bounces. Members keep the copies they already have."
        footer={
          <>
            <Button onClick={() => setConfirmDelete(false)}>Cancel</Button>
            <Button
              variant="danger"
              loading={busy === 'delete'}
              onClick={() =>
                run(
                  'delete',
                  () =>
                    del(`/admin/lists/${list.id}`).then(() => {
                      refresh();
                      navigate('/admin/lists');
                    }),
                  'List deleted',
                )
              }
            >
              Delete list
            </Button>
          </>
        }
      />
    </div>
  );
}
