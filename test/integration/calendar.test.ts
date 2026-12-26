import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { useFakeApis } from '../helpers/fake';
import { Client, setupInstance } from '../helpers/client';
import { SUBSCRIPTION_TTL_MS } from '../../src/worker/services/calendar-subscriptions';

interface World {
  admin: Client;
  bob: Client;
  eve: Client;
  anon: Client;
  domain2Id: number;
  bobEmail: string;
  eveEmail: string;
}

async function createUserClient(admin: Client, name: string, localPart: string, domainId: number, domainName: string): Promise<Client> {
  const created = await admin.post('/api/admin/users', { name, role: 'member', newMailbox: { localPart, domainId } });
  const c = new Client();
  await c.init();
  await c.post('/api/auth/login', { email: `${localPart}@${domainName}`, password: created.password });
  await c.post('/api/account/password', { next: `${localPart} secure pass 123` });
  return c;
}

async function buildWorld(autoEnable = true): Promise<World> {
  useFakeApis();
  const admin = new Client();
  const { domainId } = await setupInstance(admin);
  // Add a second domain in the same D1 database for cross-domain sharing tests.
  const added = await admin.post('/api/admin/domains', { zoneId: 'zone_gmail', replaceMx: true });
  const domain2Id = added.id as number;
  const bob = await createUserClient(admin, 'Bob Cross', 'bob', domain2Id, 'workspace.dev');
  const eve = await createUserClient(admin, 'Eve Other', 'eve', domainId, 'example.com');
  if (autoEnable) {
    await admin.post('/api/calendar/enable');
    await bob.post('/api/calendar/enable');
    await eve.post('/api/calendar/enable');
  }
  const anon = new Client();
  await anon.init();
  return { admin, bob, eve, anon, domain2Id, bobEmail: 'bob@workspace.dev', eveEmail: 'eve@example.com' };
}

describe('Calendar API & cross-domain sharing', () => {
  let w: World;
  beforeEach(async () => {
    w = await buildWorld();
  });

  it('provisions default Personal calendar on opt-in, enforces CRUD rules, and protects last calendar', async () => {
    const firstLoad = await w.admin.get('/api/calendar/calendars');
    expect(firstLoad.calendars).toHaveLength(1);
    expect(firstLoad.calendars[0]).toMatchObject({ name: 'Personal', isDefault: true, isOwner: true, isVisible: true });
    const personalId = firstLoad.calendars[0].id as number;

    // Cannot delete the last remaining calendar.
    expect(await w.admin.status('DELETE', `/api/calendar/calendars/${personalId}`)).toBe(400);

    // Second load does not duplicate Personal.
    const secondLoad = await w.admin.get('/api/calendar/calendars');
    expect(secondLoad.calendars).toHaveLength(1);

    // Create a second calendar and set it as default.
    const work = await w.admin.post('/api/calendar/calendars', {
      name: 'Work',
      description: 'Team meetings',
      color: '#0d9488',
      isDefault: true,
    });
    expect(work.isDefault).toBe(true);

    const afterCreate = await w.admin.get('/api/calendar/calendars');
    const personalAfter = afterCreate.calendars.find((c: { id: number }) => c.id === personalId);
    expect(personalAfter.isDefault).toBe(false);

    // Deleting the default calendar reassigns default to the remaining calendar.
    await w.admin.del(`/api/calendar/calendars/${work.id}`);
    const afterDelete = await w.admin.get('/api/calendar/calendars');
    expect(afterDelete.calendars).toHaveLength(1);
    expect(afterDelete.calendars[0]).toMatchObject({ id: personalId, isDefault: true });
  });

  it('creates, updates, expands recurring events, and deletes events', async () => {
    const cals = await w.admin.get('/api/calendar/calendars');
    const calId = cals.calendars[0].id as number;

    const start = Date.UTC(2026, 4, 4, 9, 0, 0); // Mon May 4 2026
    const end = Date.UTC(2026, 4, 4, 10, 0, 0);
    const created = await w.admin.post('/api/calendar/events', {
      calendarId: calId,
      title: 'Weekly Sync',
      description: 'Sprint check-in',
      location: 'Room 1',
      startAt: start,
      endAt: end,
      allDay: false,
      timezone: 'UTC',
      rrule: 'FREQ=WEEKLY;COUNT=3',
    });
    expect(created.uid).toBeTruthy();

    const allDay = await w.admin.post('/api/calendar/events', {
      calendarId: calId,
      title: 'Launch Day',
      description: '',
      location: '',
      startAt: Date.UTC(2026, 4, 12),
      endAt: Date.UTC(2026, 4, 13),
      allDay: true,
      timezone: 'UTC',
      rrule: null,
    });

    const listed = await w.admin.get(`/api/calendar/events?start=${Date.UTC(2026, 4, 1)}&end=${Date.UTC(2026, 4, 31)}`);
    const syncs = listed.events.filter((e: { eventId: number }) => e.eventId === created.id);
    expect(syncs).toHaveLength(3);
    expect(listed.events.some((e: { eventId: number; allDay: boolean }) => e.eventId === allDay.id && e.allDay)).toBe(true);

    await w.admin.patch(`/api/calendar/events/${created.id}`, { title: 'Weekly Sync Updated' });
    const updated = await w.admin.get(`/api/calendar/events?start=${Date.UTC(2026, 4, 1)}&end=${Date.UTC(2026, 4, 31)}`);
    expect(updated.events.find((e: { eventId: number }) => e.eventId === created.id).title).toBe('Weekly Sync Updated');

    await w.admin.del(`/api/calendar/events/${created.id}`);
    const afterDel = await w.admin.get(`/api/calendar/events?start=${Date.UTC(2026, 4, 1)}&end=${Date.UTC(2026, 4, 31)}`);
    expect(afterDel.events.filter((e: { eventId: number }) => e.eventId === created.id)).toHaveLength(0);
  });

  it('enforces auth, CSRF, isolation, and cross-domain read/write sharing permissions', async () => {
    const adminCals = await w.admin.get('/api/calendar/calendars');
    const adminCalId = adminCals.calendars[0].id as number;
    const ev = await w.admin.post('/api/calendar/events', {
      calendarId: adminCalId,
      title: 'Admin Planning',
      description: '',
      location: '',
      startAt: Date.UTC(2026, 5, 10, 14, 0, 0),
      endAt: Date.UTC(2026, 5, 10, 15, 0, 0),
      allDay: false,
      timezone: 'UTC',
      rrule: null,
    });

    // Anonymous gets 401.
    expect(await w.anon.status('GET', '/api/calendar/calendars')).toBe(401);
    expect(await w.anon.status('GET', `/api/calendar/events?start=0&end=1000`)).toBe(401);

    // Invalid CSRF gets 403.
    const badCsrf = await w.admin.request('POST', '/api/calendar/calendars', { name: 'Bad' }, { 'X-CSRF-Token': 'wrong' });
    expect(badCsrf.status).toBe(403);

    // Unrelated user Eve gets 404.
    expect(await w.eve.status('PATCH', `/api/calendar/calendars/${adminCalId}`, { name: 'Hacked' })).toBe(404);
    expect(await w.eve.status('GET', `/api/calendar/calendars/${adminCalId}/shares`)).toBe(404);
    expect(await w.eve.status('PATCH', `/api/calendar/events/${ev.id}`, { title: 'Hacked' })).toBe(404);

    // Validation errors on sharing without leaking user list.
    expect(await w.admin.status('POST', `/api/calendar/calendars/${adminCalId}/shares`, { email: 'admin@example.com', permission: 'read' })).toBe(400);
    expect(await w.admin.status('POST', `/api/calendar/calendars/${adminCalId}/shares`, { email: 'ghost@nowhere.test', permission: 'read' })).toBe(404);

    // Cross-domain share with bob@workspace.dev as READ.
    const share = await w.admin.post(`/api/calendar/calendars/${adminCalId}/shares`, { email: w.bobEmail, permission: 'read' });
    expect(share.permission).toBe('read');
    // Duplicate share returns 409.
    expect(await w.admin.status('POST', `/api/calendar/calendars/${adminCalId}/shares`, { email: w.bobEmail, permission: 'write' })).toBe(409);

    // Bob sees the shared calendar & event, can recolor/hide his view.
    const bobCals = await w.bob.get('/api/calendar/calendars');
    const sharedCal = bobCals.calendars.find((c: { id: number }) => c.id === adminCalId);
    expect(sharedCal).toMatchObject({ isOwner: false, permission: 'read', ownerEmail: 'admin@example.com' });
    await w.bob.patch(`/api/calendar/calendars/${adminCalId}/shares`, { colorOverride: '#dc2626' });
    const bobEvents = await w.bob.get(`/api/calendar/events?start=${Date.UTC(2026, 5, 1)}&end=${Date.UTC(2026, 5, 30)}`);
    expect(bobEvents.events.find((e: { eventId: number }) => e.eventId === ev.id)).toMatchObject({ canEdit: false, calendarColor: '#dc2626' });

    // Read-only recipient cannot edit/create/delete events, rename/delete calendar, or manage shares.
    expect(await w.bob.status('POST', '/api/calendar/events', { calendarId: adminCalId, title: 'Nope', startAt: 1000, endAt: 2000 })).toBe(403);
    expect(await w.bob.status('PATCH', `/api/calendar/events/${ev.id}`, { title: 'Nope' })).toBe(403);
    expect(await w.bob.status('DELETE', `/api/calendar/events/${ev.id}`)).toBe(403);
    expect(await w.bob.status('PATCH', `/api/calendar/calendars/${adminCalId}`, { name: 'Renamed' })).toBe(403);
    expect(await w.bob.status('DELETE', `/api/calendar/calendars/${adminCalId}`)).toBe(403);
    expect(await w.bob.status('GET', `/api/calendar/calendars/${adminCalId}/shares`)).toBe(403);

    // Upgrade Bob to WRITE.
    await w.admin.patch(`/api/calendar/calendars/${adminCalId}/shares`, { shareId: share.id, permission: 'write' });
    const bobCreated = await w.bob.post('/api/calendar/events', {
      calendarId: adminCalId,
      title: 'Bob Added',
      description: '',
      location: '',
      startAt: Date.UTC(2026, 5, 11, 10, 0, 0),
      endAt: Date.UTC(2026, 5, 11, 11, 0, 0),
      allDay: false,
      timezone: 'UTC',
      rrule: null,
    });
    await w.bob.patch(`/api/calendar/events/${bobCreated.id}`, { title: 'Bob Updated' });

    // Still cannot delete calendar, manage shares, or move event to Eve's calendar.
    const eveCals = await w.eve.get('/api/calendar/calendars');
    expect(await w.bob.status('PATCH', `/api/calendar/events/${bobCreated.id}`, { calendarId: eveCals.calendars[0].id })).toBe(404);
    expect(await w.bob.status('DELETE', `/api/calendar/calendars/${adminCalId}`)).toBe(403);
    expect(await w.bob.status('GET', `/api/calendar/calendars/${adminCalId}/shares`)).toBe(403);

    await w.bob.del(`/api/calendar/events/${bobCreated.id}`);

    // Bob leaves the shared calendar; owner's calendar and event stay intact.
    await w.bob.del(`/api/calendar/calendars/${adminCalId}/shares`);
    const bobAfterLeave = await w.bob.get('/api/calendar/calendars');
    expect(bobAfterLeave.calendars.some((c: { id: number }) => c.id === adminCalId)).toBe(false);
    const adminStillHas = await w.admin.get(`/api/calendar/events?start=${Date.UTC(2026, 5, 1)}&end=${Date.UTC(2026, 5, 30)}`);
    expect(adminStillHas.events.some((e: { eventId: number }) => e.eventId === ev.id)).toBe(true);
  });

  it('supports public .ics feed link enable, disable, and immediate token regeneration', async () => {
    const cals = await w.admin.get('/api/calendar/calendars');
    const calId = cals.calendars[0].id as number;
    await w.admin.post('/api/calendar/events', {
      calendarId: calId,
      title: 'Public Feed Event',
      description: 'Visible via token',
      location: 'Web',
      startAt: Date.UTC(2026, 7, 1, 12, 0, 0),
      endAt: Date.UTC(2026, 7, 1, 13, 0, 0),
      allDay: false,
      timezone: 'UTC',
      rrule: null,
    });

    // Enable feed.
    const enabled = await w.admin.post(`/api/calendar/calendars/${calId}/ics`, { enabled: true });
    expect(enabled.icsShareEnabled).toBe(true);
    const token1 = enabled.icsShareToken as string;
    expect(token1.length).toBeGreaterThanOrEqual(32);

    // Unauthenticated fetch works with and without .ics suffix.
    const res1 = await w.anon.request('GET', `/api/calendar/ics/${token1}.ics`);
    expect(res1.status).toBe(200);
    expect(res1.headers.get('content-type')).toContain('text/calendar');
    const body1 = await res1.text();
    expect(body1).toContain('BEGIN:VCALENDAR');
    expect(body1).toContain('SUMMARY:Public Feed Event');

    const res1Plain = await w.anon.request('GET', `/api/calendar/ics/${token1}`);
    expect(res1Plain.status).toBe(200);

    // Disable feed -> immediately 404.
    await w.admin.post(`/api/calendar/calendars/${calId}/ics`, { enabled: false });
    expect(await w.anon.status('GET', `/api/calendar/ics/${token1}.ics`)).toBe(404);

    // Re-enable and regenerate -> old token 404, new token 200.
    const regen = await w.admin.post(`/api/calendar/calendars/${calId}/ics`, { enabled: true, regenerate: true });
    const token2 = regen.icsShareToken as string;
    expect(token2).not.toBe(token1);
    expect(await w.anon.status('GET', `/api/calendar/ics/${token1}.ics`)).toBe(404);
    expect(await w.anon.status('GET', `/api/calendar/ics/${token2}.ics`)).toBe(200);
  });

  it('subscribes to external .ics feeds, caches/recovers on outages, and blocks SSRF & unsafe redirects', async () => {
    const sampleIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'X-WR-CALNAME:Holidays',
      'BEGIN:VEVENT',
      'UID:hol-1@ics.example.org',
      'DTSTART;VALUE=DATE:20260907',
      'DTEND;VALUE=DATE:20260908',
      'SUMMARY:Labor Day',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    let upstreamMode: 'ok' | 'updated' | 'error' = 'ok';
    const origFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://ics.example.org/holidays.ics') {
        if (upstreamMode === 'error') return new Response('Unavailable', { status: 503 });
        const body = upstreamMode === 'updated' ? sampleIcs.replace('Labor Day', 'Updated Labor Day') : sampleIcs;
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/calendar' } });
      }
      if (url === 'https://ics.example.org/redirect.ics') {
        return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/private.ics' } });
      }
      return origFetch(input as RequestInfo, init);
    });

    // Direct SSRF URLs are rejected immediately with 400.
    expect(await w.admin.status('POST', '/api/calendar/subscriptions', { name: 'Local', url: 'http://127.0.0.1/cal.ics', color: '#0d9488' })).toBe(400);
    expect(await w.admin.status('POST', '/api/calendar/subscriptions', { name: 'Meta', url: 'http://169.254.169.254/latest', color: '#0d9488' })).toBe(400);

    // Subscribe to valid feed.
    const sub = await w.admin.post('/api/calendar/subscriptions', {
      name: 'Public Holidays',
      url: 'https://ics.example.org/holidays.ics',
      color: '#d97706',
    });
    expect(sub.lastError).toBeNull();

    const evs1 = await w.admin.get(`/api/calendar/events?start=${Date.UTC(2026, 8, 1)}&end=${Date.UTC(2026, 8, 30)}`);
    expect(evs1.events.find((e: { uid: string }) => e.uid === 'hol-1@ics.example.org')).toMatchObject({
      title: 'Labor Day',
      allDay: true,
      canEdit: false,
      source: 'subscription',
    });

    // Refresh picks up updated feed.
    upstreamMode = 'updated';
    const refreshed = await w.admin.post(`/api/calendar/subscriptions/${sub.id}/refresh`, {});
    expect(refreshed.lastError).toBeNull();
    const evs2 = await w.admin.get(`/api/calendar/events?start=${Date.UTC(2026, 8, 1)}&end=${Date.UTC(2026, 8, 30)}`);
    expect(evs2.events.find((e: { uid: string }) => e.uid === 'hol-1@ics.example.org').title).toBe('Updated Labor Day');

    // Outage sets lastError while preserving previously cached events and keeping /events 200.
    upstreamMode = 'error';
    await env.DB.prepare('UPDATE calendar_subscriptions SET last_synced_at = ? WHERE id = ?').bind(Date.now() - SUBSCRIPTION_TTL_MS - 10_000, sub.id).run();
    const evs3 = await w.admin.get(`/api/calendar/events?start=${Date.UTC(2026, 8, 1)}&end=${Date.UTC(2026, 8, 30)}`);
    expect(evs3.events.find((e: { uid: string }) => e.uid === 'hol-1@ics.example.org').title).toBe('Updated Labor Day');
    const calsAfterOutage = await w.admin.get('/api/calendar/calendars');
    expect(calsAfterOutage.subscriptions.find((s: { id: number }) => s.id === sub.id).lastError).toContain('503');

    // Redirect to loopback is blocked cleanly during sync.
    const badRedirect = await w.admin.post('/api/calendar/subscriptions', {
      name: 'Evil Redirect',
      url: 'https://ics.example.org/redirect.ics',
      color: '#dc2626',
    });
    expect(badRedirect.lastError).toMatch(/Private or local IP/i);
    fetchSpy.mockRestore();
  });

  it('supports EXDATE single-occurrence delete, single-occurrence override, and series cascade delete', async () => {
    const cals = await w.admin.get('/api/calendar/calendars');
    const calId = cals.calendars[0].id as number;
    const may4 = Date.UTC(2026, 4, 4, 9, 0, 0);
    const may11 = Date.UTC(2026, 4, 11, 9, 0, 0);
    const may18 = Date.UTC(2026, 4, 18, 9, 0, 0);

    const series = await w.admin.post('/api/calendar/events', {
      calendarId: calId,
      title: 'Standup',
      description: '',
      location: '',
      startAt: may4,
      endAt: may4 + 3_600_000,
      allDay: false,
      timezone: 'UTC',
      rrule: 'FREQ=WEEKLY;COUNT=3',
    });

    // Delete single occurrence (May 11) via EXDATE.
    await w.admin.del(`/api/calendar/events/${series.id}?scope=single&instanceStartAt=${may11}`);
    const afterSingleDel = await w.admin.get(`/api/calendar/events?start=${Date.UTC(2026, 4, 1)}&end=${Date.UTC(2026, 4, 31)}`);
    expect(afterSingleDel.events.map((e: { startAt: number }) => e.startAt)).toEqual([may4, may18]);

    // Override single occurrence (May 18 -> moved to 15:00 with custom title).
    const movedStart = Date.UTC(2026, 4, 18, 15, 0, 0);
    const override = await w.admin.patch(`/api/calendar/events/${series.id}`, {
      scope: 'single',
      instanceStartAt: may18,
      title: 'Standup (Afternoon)',
      startAt: movedStart,
      endAt: movedStart + 3_600_000,
    });
    expect(override.id).not.toBe(series.id);
    expect(override.recurrenceParentId).toBe(series.id);

    const afterOverride = await w.admin.get(`/api/calendar/events?start=${Date.UTC(2026, 4, 1)}&end=${Date.UTC(2026, 4, 31)}`);
    expect(afterOverride.events).toHaveLength(2);
    expect(afterOverride.events.find((e: { eventId: number }) => e.eventId === override.id)).toMatchObject({
      title: 'Standup (Afternoon)',
      startAt: movedStart,
      isRecurring: true,
    });

    // Deleting full series removes both master and override rows.
    await w.admin.del(`/api/calendar/events/${series.id}?scope=all`);
    const afterSeriesDel = await w.admin.get(`/api/calendar/events?start=${Date.UTC(2026, 4, 1)}&end=${Date.UTC(2026, 4, 31)}`);
    expect(afterSeriesDel.events).toHaveLength(0);
  });

  it('keeps zero DB rows before opt-in, persists preferences, purges per-user data, and enforces admin global kill switch', async () => {
    // Create a fresh user who has NOT opted into Calendar.
    const fresh = await createUserClient(w.admin, 'New OptIn', 'newbie', w.domain2Id, 'workspace.dev');
    const sessBefore = await fresh.get('/api/auth/session');
    expect(sessBefore.calendarGlobalEnabled).toBe(true);
    expect(sessBefore.user.calendarEnabled).toBeNull();
    expect(sessBefore.user.calendarWeekStart).toBe('monday');
    expect(sessBefore.user.calendarTimeFormat).toBe('24h');

    // Passive GET /calendars must be rejected and create zero rows in D1.
    expect(await fresh.status('GET', '/api/calendar/calendars')).toBe(403);
    const calCountBefore = await env.DB.prepare('SELECT COUNT(*) AS n FROM calendars WHERE owner_user_id = ?').bind(sessBefore.user.id).first<{ n: number }>();
    expect(calCountBefore?.n).toBe(0);

    // Enable Calendar -> provisions Personal calendar.
    await fresh.post('/api/calendar/enable');
    const sessEnabled = await fresh.get('/api/auth/session');
    expect(sessEnabled.user.calendarEnabled).toBe(true);
    const freshCals = await fresh.get('/api/calendar/calendars');
    expect(freshCals.calendars).toHaveLength(1);
    expect(freshCals.calendars[0].name).toBe('Personal');
    const freshCalId = freshCals.calendars[0].id as number;

    // Preferences persist across session reload.
    await fresh.patch('/api/calendar/preferences', { weekStart: 'sunday', timeFormat: '12h' });
    const sessPrefs = await fresh.get('/api/auth/session');
    expect(sessPrefs.user.calendarWeekStart).toBe('sunday');
    expect(sessPrefs.user.calendarTimeFormat).toBe('12h');

    // Populate an event, an outgoing share, an incoming share, and a subscription for fresh user.
    await fresh.post('/api/calendar/events', {
      calendarId: freshCalId,
      title: 'Private Event',
      startAt: Date.UTC(2026, 4, 5, 9, 0, 0),
      endAt: Date.UTC(2026, 4, 5, 10, 0, 0),
      allDay: false,
      timezone: 'UTC',
    });
    await fresh.post(`/api/calendar/calendars/${freshCalId}/shares`, { email: w.bobEmail, permission: 'read' });
    const bobCals = await w.bob.get('/api/calendar/calendars');
    const bobCalId = bobCals.calendars.find((c: { isOwner: boolean }) => c.isOwner).id as number;
    await w.bob.post(`/api/calendar/calendars/${bobCalId}/shares`, { email: 'newbie@workspace.dev', permission: 'read' });
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO calendar_subscriptions (id, user_id, name, url, color, is_visible, last_synced_at, last_error, cached_ics, created_at, updated_at)
       VALUES (?, ?, 'Fresh Sub', 'https://ics.example.org/team.ics', '#0d9488', 1, ?, NULL, '[]', ?, ?)`,
    )
      .bind(990001, sessBefore.user.id, now, now, now)
      .run();

    // Per-user disable purges ALL of fresh user's calendar data without touching Bob's calendar.
    await fresh.post('/api/calendar/disable');
    const sessDisabled = await fresh.get('/api/auth/session');
    expect(sessDisabled.user.calendarEnabled).toBe(false);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM calendars WHERE owner_user_id = ?').bind(sessBefore.user.id).first<{ n: number }>())?.n).toBe(0);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM calendar_shares WHERE shared_with_user_id = ?').bind(sessBefore.user.id).first<{ n: number }>())?.n).toBe(0);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM calendar_subscriptions WHERE user_id = ?').bind(sessBefore.user.id).first<{ n: number }>())?.n).toBe(0);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM calendars WHERE id = ?').bind(bobCalId).first<{ n: number }>())?.n).toBe(1);

    // Re-enabling works cleanly and creates a fresh Personal calendar.
    await fresh.post('/api/calendar/enable');
    const reenabled = await fresh.get('/api/calendar/calendars');
    expect(reenabled.calendars).toHaveLength(1);
    expect(reenabled.calendars[0].name).toBe('Personal');

    // Public ICS token works before global disable.
    const adminCals = await w.admin.get('/api/calendar/calendars');
    const adminCalId = adminCals.calendars[0].id as number;
    const enabledIcs = await w.admin.post(`/api/calendar/calendars/${adminCalId}/ics`, { enabled: true });
    expect(await w.anon.status('GET', `/api/calendar/ics/${enabledIcs.icsShareToken}`)).toBe(200);

    // Admin global disable wipes every calendar table, resets calendar_enabled to NULL, and blocks all routes.
    await w.admin.post('/api/admin/calendar/disable');
    const globalOffSess = await w.admin.get('/api/auth/session');
    expect(globalOffSess.calendarGlobalEnabled).toBe(false);
    expect(globalOffSess.user.calendarEnabled).toBeNull();
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM calendars').first<{ n: number }>())?.n).toBe(0);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM calendar_events').first<{ n: number }>())?.n).toBe(0);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM calendar_shares').first<{ n: number }>())?.n).toBe(0);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM calendar_subscriptions').first<{ n: number }>())?.n).toBe(0);
    expect(await w.admin.status('GET', '/api/calendar/calendars')).toBe(403);
    expect(await w.anon.status('GET', `/api/calendar/ics/${enabledIcs.icsShareToken}`)).toBe(404);

    // Admin can re-enable globally.
    await w.admin.post('/api/admin/calendar/enable');
    expect((await w.admin.get('/api/auth/session')).calendarGlobalEnabled).toBe(true);
  });

  it('imports .ics files in bulk, deduplicates by UID on re-import, and enforces write permissions', async () => {
    const adminCals = await w.admin.get('/api/calendar/calendars');
    const calId = adminCals.calendars[0].id as number;

    const icsV1 = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//EN',
      'BEGIN:VEVENT',
      'UID:imp-1@example.com',
      'DTSTART:20260610T090000Z',
      'DTEND:20260610T100000Z',
      'SUMMARY:Kickoff',
      'LOCATION:Room A',
      'ORGANIZER;CN="Alice":mailto:alice@example.com',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:imp-2@example.com',
      'DTSTART;VALUE=DATE:20260612',
      'DTEND;VALUE=DATE:20260613',
      'SUMMARY:Company Offsite',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const res1 = await w.admin.post(`/api/calendar/calendars/${calId}/import`, { ics: icsV1 });
    expect(res1).toEqual({ imported: 2, updated: 0, total: 2 });

    // Re-importing updates existing UIDs without creating duplicates.
    const icsV2 = icsV1.replace('SUMMARY:Kickoff', 'SUMMARY:Kickoff (Updated)');
    const res2 = await w.admin.post(`/api/calendar/calendars/${calId}/import`, { ics: icsV2 });
    expect(res2).toEqual({ imported: 0, updated: 2, total: 2 });

    const rangeEvents = await w.admin.get(`/api/calendar/events?start=${Date.UTC(2026, 5, 1)}&end=${Date.UTC(2026, 5, 30)}`);
    expect(rangeEvents.events).toHaveLength(2);
    expect(rangeEvents.events.find((e: { uid: string }) => e.uid === 'imp-1@example.com').title).toBe('Kickoff (Updated)');

    // Read-only share cannot import; write share can.
    const share = await w.admin.post(`/api/calendar/calendars/${calId}/shares`, { email: w.bobEmail, permission: 'read' });
    expect(await w.bob.status('POST', `/api/calendar/calendars/${calId}/import`, { ics: icsV1 })).toBe(403);
    await w.admin.patch(`/api/calendar/calendars/${calId}/shares/${share.id}`, { permission: 'write' });
    const res3 = await w.bob.post(`/api/calendar/calendars/${calId}/import`, { ics: icsV2 });
    expect(res3).toEqual({ imported: 0, updated: 2, total: 2 });
  });

  it('supports ETag/304 on public .ics feeds, enforces 10-feed & 1 MB limits, and returns admin usage stats', async () => {
    const adminCals = await w.admin.get('/api/calendar/calendars');
    const calId = adminCals.calendars[0].id as number;
    const enabled = await w.admin.post(`/api/calendar/calendars/${calId}/ics`, { enabled: true });
    const feedPath = `/api/calendar/ics/${enabled.icsShareToken}`;

    const r1 = await w.anon.request('GET', feedPath);
    expect(r1.status).toBe(200);
    expect(r1.headers.get('cache-control')).toBe('public, max-age=300');
    const etag1 = r1.headers.get('etag');
    expect(etag1).toBeTruthy();

    // Matching If-None-Match returns 304 Not Modified without body.
    const r304 = await w.anon.request('GET', feedPath, undefined, { 'If-None-Match': etag1! });
    expect(r304.status).toBe(304);
    expect(r304.headers.get('etag')).toBe(etag1);
    expect(await r304.text()).toBe('');

    // Creating an event changes the ETag.
    await w.admin.post('/api/calendar/events', {
      calendarId: calId,
      title: 'ETag Bust',
      startAt: Date.UTC(2026, 7, 1, 10, 0, 0),
      endAt: Date.UTC(2026, 7, 1, 11, 0, 0),
      allDay: false,
      timezone: 'UTC',
    });
    const r2 = await w.anon.request('GET', feedPath, undefined, { 'If-None-Match': etag1! });
    expect(r2.status).toBe(200);
    expect(r2.headers.get('etag')).not.toBe(etag1);

    // 1 MB limit on external .ics subscriptions.
    const origFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://ics.example.org/huge.ics') {
        return new Response('BEGIN:VCALENDAR\r\n' + 'X'.repeat(1_100_000) + '\r\nEND:VCALENDAR', {
          status: 200,
          headers: { 'Content-Type': 'text/calendar' },
        });
      }
      return origFetch(input as RequestInfo, init);
    });
    const hugeSub = await w.admin.post('/api/calendar/subscriptions', {
      name: 'Too Big',
      url: 'https://ics.example.org/huge.ics',
      color: '#dc2626',
    });
    expect(hugeSub.lastError).toContain('1 MB');
    spy.mockRestore();

    // Enforce max 10 subscriptions per user (1 already created above; insert 9 more directly).
    const now = Date.now();
    await env.DB.batch(
      Array.from({ length: 9 }, (_, i) =>
        env.DB.prepare(
          `INSERT INTO calendar_subscriptions (id, user_id, name, url, color, is_visible, last_synced_at, last_error, cached_ics, created_at, updated_at)
           VALUES (?, ?, ?, ?, '#0d9488', 1, ?, NULL, '[]', ?, ?)`,
        ).bind(980000 + i, adminCals.calendars[0].ownerUserId, `Sub ${i}`, `https://ics.example.org/s${i}.ics`, now, now, now),
      ),
    );
    expect(
      await w.admin.status('POST', '/api/calendar/subscriptions', {
        name: 'Eleventh',
        url: 'https://ics.example.org/s11.ics',
        color: '#0d9488',
      }),
    ).toBe(400);

    // Admin usage stats return accurate live counts.
    const stats = await w.admin.get('/api/admin/calendar/stats');
    expect(stats.enabledUsers).toBe(3);
    expect(stats.calendars).toBe(3);
    expect(stats.events).toBe(1);
    expect(stats.subscriptions).toBe(10);
    expect(typeof stats.cachedIcsBytes).toBe('number');
  });

  it('supports Calendar start page for non-admins (rejecting admin) and authenticated .ics export', async () => {
    // Non-admin Bob can select 'calendar' start page, cannot select 'admin'.
    await w.bob.patch('/api/account', { preferences: { startPage: 'calendar' } });
    expect((await w.bob.get('/api/auth/session')).user.preferences.startPage).toBe('calendar');
    expect(await w.bob.status('PATCH', '/api/account', { preferences: { startPage: 'admin' } })).toBe(403);

    // Authenticated export returns downloadable valid .ics for owned calendars, 404 for unshared.
    const adminCals = await w.admin.get('/api/calendar/calendars');
    const calId = adminCals.calendars[0].id as number;
    await w.admin.post('/api/calendar/events', {
      calendarId: calId,
      title: 'Exported Meeting',
      startAt: Date.UTC(2026, 7, 10, 9, 0, 0),
      endAt: Date.UTC(2026, 7, 10, 10, 0, 0),
      allDay: false,
      timezone: 'UTC',
    });

    const exp = await w.admin.request('GET', `/api/calendar/calendars/${calId}/export`);
    expect(exp.status).toBe(200);
    expect(exp.headers.get('content-type')).toContain('text/calendar');
    expect(exp.headers.get('content-disposition')).toContain('attachment;');
    const body = await exp.text();
    expect(body).toContain('BEGIN:VCALENDAR');
    expect(body).toContain('SUMMARY:Exported Meeting');

    expect(await w.eve.status('GET', `/api/calendar/calendars/${calId}/export`)).toBe(404);
  });

  it('serves /api/v1/caldav with opt-in toggle, password-verified app passwords, and Apple Calendar discovery', async () => {
    const enc = new TextEncoder();
    const basic = (email: string, key: string) => ({ Authorization: `Basic ${btoa(`${email}:${key}`)}` });

    // CalDAV is off by default.
    expect((await w.admin.get('/api/auth/session')).user.caldavEnabled).toBe(false);

    // Wrong account password cannot create a CalDAV app password (403).
    expect(
      await w.admin.status('POST', '/api/calendar/caldav/passwords', {
        name: 'Wrong Pw',
        password: 'not the right password',
      }),
    ).toBe(403);

    // Generate real CalDAV app passwords for admin and bob.
    const adminCreated = await w.admin.post('/api/calendar/caldav/passwords', {
      name: 'iPhone Calendar',
      password: 'correct horse battery',
    });
    expect(adminCreated.password).toMatch(/^oical_/);
    const adminPw = adminCreated.password as string;

    const listed = await w.admin.get('/api/calendar/caldav/passwords');
    expect(listed.passwords).toHaveLength(1);
    expect(listed.passwords[0]).toMatchObject({ id: adminCreated.id, name: 'iPhone Calendar', keyPrefix: adminCreated.keyPrefix });
    expect(listed.passwords[0].password).toBeUndefined();
    expect(listed.passwords[0].key_hash).toBeUndefined();

    const bobCreated = await w.bob.post('/api/calendar/caldav/passwords', {
      name: 'Thunderbird',
      password: 'bob secure pass 123',
    });
    const bobPw = bobCreated.password as string;

    // .well-known: GET/HEAD return 308 Permanent Redirect to /api/v1/caldav/;
    // unauthenticated PROPFIND returns 401 directly (no auth-stripping redirect); old /caldav/ returns 404.
    for (const method of ['GET', 'HEAD'] as const) {
      const wk = await w.anon.request(method, '/.well-known/caldav');
      expect(wk.status).toBe(308);
      expect(wk.headers.get('location')).toBe('/api/v1/caldav/');
    }
    const wkPropfind = await w.anon.request('PROPFIND', '/.well-known/caldav');
    expect(wkPropfind.status).toBe(401);
    expect(wkPropfind.headers.get('www-authenticate')).toBe('Basic realm="OpenInbox CalDAV"');
    expect((await w.anon.request('PROPFIND', '/caldav/')).status).toBe(404);

    // Unauthenticated OPTIONS returns 200 with DAV capabilities on /.well-known/caldav, /, and /api/v1/caldav.
    for (const p of ['/.well-known/caldav', '/', '/api/v1/caldav', '/api/v1/caldav/']) {
      const opts = await w.anon.request('OPTIONS', p);
      expect(opts.status).toBe(200);
      expect(opts.headers.get('dav')).toContain('calendar-access');
      expect(opts.headers.get('allow')).toContain('PROPFIND');
    }

    // Unauthenticated PROPFIND / returns 401 with WWW-Authenticate.
    const rootUnauth = await w.anon.request('PROPFIND', '/');
    expect(rootUnauth.status).toBe(401);
    expect(rootUnauth.headers.get('www-authenticate')).toBe('Basic realm="OpenInbox CalDAV"');

    // Valid app password while CalDAV toggle is OFF -> 403.
    expect((await w.anon.request('PROPFIND', '/api/v1/caldav/', undefined, basic('admin@example.com', adminPw))).status).toBe(403);

    // Enable CalDAV for admin and bob.
    await w.admin.patch('/api/calendar/caldav', { enabled: true });
    await w.bob.patch('/api/calendar/caldav', { enabled: true });
    expect((await w.admin.get('/api/auth/session')).user.caldavEnabled).toBe(true);

    // Authenticated PROPFIND / returns 207 pointing to /api/v1/caldav principal & home.
    const rootDisc = await w.anon.request('PROPFIND', '/', undefined, { ...basic('admin@example.com', adminPw), Depth: '0' });
    expect(rootDisc.status).toBe(207);
    expect(rootDisc.headers.get('dav')).toContain('calendar-access');
    const rootDiscXml = await rootDisc.text();
    expect(rootDiscXml).toContain('<d:href>/</d:href>');
    expect(rootDiscXml).toContain('/api/v1/caldav/principals/admin%40example.com/');
    expect(rootDiscXml).toContain('/api/v1/caldav/calendars/admin%40example.com/');

    // GET /api/v1/caldav returns 401 without auth, 200 with valid auth.
    expect((await w.anon.request('GET', '/api/v1/caldav')).status).toBe(401);
    expect((await w.anon.request('GET', '/api/v1/caldav', undefined, basic('admin@example.com', adminPw))).status).toBe(200);

    // Missing / invalid / mismatched-email auth -> 401 + WWW-Authenticate.
    for (const headers of [
      {},
      basic('admin@example.com', 'oical_invalid_key_0000000000000000000'),
      basic('bob@workspace.dev', adminPw),
    ] as Record<string, string>[]) {
      const r = await w.anon.request('PROPFIND', '/api/v1/caldav/', undefined, headers);
      expect(r.status).toBe(401);
      expect(r.headers.get('www-authenticate')).toBe('Basic realm="OpenInbox CalDAV"');
    }

    // Empty-body PROPFIND discovery (with and without trailing slashes).
    for (const p of ['/api/v1/caldav', '/api/v1/caldav/']) {
      const disc = await w.anon.request('PROPFIND', p, undefined, { ...basic('ADMIN@example.com', adminPw), Depth: '0' });
      expect(disc.status).toBe(207);
      expect(disc.headers.get('dav')).toContain('calendar-access');
      const discXml = await disc.text();
      expect(discXml).toContain('/api/v1/caldav/principals/admin%40example.com/');
      expect(discXml).toContain('/api/v1/caldav/calendars/admin%40example.com/');
    }

    // Principal endpoint accepts both raw @ and encoded %40, with or without trailing slash.
    for (const p of ['/api/v1/caldav/principals/admin@example.com', '/api/v1/caldav/principals/admin%40example.com/']) {
      const pr = await w.anon.request('PROPFIND', p, undefined, { ...basic('admin@example.com', adminPw), Depth: '0' });
      expect(pr.status).toBe(207);
      const prXml = await pr.text();
      expect(prXml).toContain('mailto:admin@example.com');
      expect(prXml).toContain('current-user-privilege-set');
      expect(prXml).toContain('calendar-home-set');
    }

    // Calendar home listing (with and without trailing slash).
    const adminCals = await w.admin.get('/api/calendar/calendars');
    const calId = adminCals.calendars[0].id as number;
    for (const p of ['/api/v1/caldav/calendars/admin%40example.com', '/api/v1/caldav/calendars/admin%40example.com/']) {
      const home = await w.anon.request('PROPFIND', p, undefined, { ...basic('admin@example.com', adminPw), Depth: '1' });
      expect(home.status).toBe(207);
      const homeXml = await home.text();
      expect(homeXml).toContain(`/api/v1/caldav/calendars/admin%40example.com/${calId}/`);
      expect(homeXml).toContain('ic:calendar-color');
      expect(homeXml).toContain('cs:getctag');
      expect(homeXml).toContain('d:sync-token');
      expect(homeXml).toContain('comp name="VEVENT"');
    }

    // PROPPATCH on calendar collection returns 207 cleanly.
    const colPath = `/api/v1/caldav/calendars/admin%40example.com/${calId}/`;
    const pp = await w.anon.request(
      'PROPPATCH',
      colPath,
      enc.encode('<d:propertyupdate xmlns:d="DAV:" xmlns:ic="http://apple.com/ns/ical/"><d:set><d:prop><ic:calendar-color>#0D9488FF</ic:calendar-color></d:prop></d:set></d:propertyupdate>'),
      { ...basic('admin@example.com', adminPw), 'Content-Type': 'application/xml' },
    );
    expect(pp.status).toBe(207);

    // PUT create (201) -> PUT update (204) -> GET (200 + ETag).
    const itemPath = `${colPath}caldav-evt-1.ics`;
    const icsV1 = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//CalDAV Test//EN',
      'BEGIN:VEVENT',
      'UID:caldav-evt-1',
      'DTSTART:20260615T100000Z',
      'DTEND:20260615T110000Z',
      'SUMMARY:CalDAV Created',
      'LOCATION:Lab 1',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const put1 = await w.anon.request('PUT', itemPath, enc.encode(icsV1), {
      ...basic('admin@example.com', adminPw),
      'Content-Type': 'text/calendar; charset=utf-8',
    });
    expect(put1.status).toBe(201);
    expect(put1.headers.get('etag')).toBeTruthy();

    const put2 = await w.anon.request('PUT', itemPath, enc.encode(icsV1.replace('CalDAV Created', 'CalDAV Updated')), {
      ...basic('admin@example.com', adminPw),
      'Content-Type': 'text/calendar; charset=utf-8',
    });
    expect(put2.status).toBe(204);
    const etag2 = put2.headers.get('etag');
    expect(etag2).toBeTruthy();

    const got = await w.anon.request('GET', itemPath, undefined, basic('admin@example.com', adminPw));
    expect(got.status).toBe(200);
    expect(got.headers.get('etag')).toBe(etag2);
    expect(await got.text()).toContain('SUMMARY:CalDAV Updated');

    // REPORT: calendar-query, calendar-multiget, and sync-collection.
    const queryXml = `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
      <d:prop><d:getetag/><c:calendar-data/></d:prop>
      <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">
        <c:time-range start="20260601T000000Z" end="20260630T235959Z"/>
      </c:comp-filter></c:comp-filter></c:filter>
    </c:calendar-query>`;
    const repQ = await w.anon.request('REPORT', colPath, enc.encode(queryXml), {
      ...basic('admin@example.com', adminPw),
      'Content-Type': 'application/xml',
    });
    expect(repQ.status).toBe(207);
    const repQXml = await repQ.text();
    expect(repQXml).toContain('caldav-evt-1.ics');
    expect(repQXml).toContain('CalDAV Updated');

    const mgXml = `<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
      <d:prop><d:getetag/><c:calendar-data/></d:prop>
      <d:href>${itemPath}</d:href>
      <d:href>${colPath}missing.ics</d:href>
    </c:calendar-multiget>`;
    const repM = await w.anon.request('REPORT', colPath, enc.encode(mgXml), {
      ...basic('admin@example.com', adminPw),
      'Content-Type': 'application/xml',
    });
    expect(repM.status).toBe(207);
    const repMXml = await repM.text();
    expect(repMXml).toContain('CalDAV Updated');
    expect(repMXml).toContain('HTTP/1.1 404 Not Found');

    const syncXml = `<d:sync-collection xmlns:d="DAV:"><d:sync-token/><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`;
    const repS = await w.anon.request('REPORT', colPath, enc.encode(syncXml), {
      ...basic('admin@example.com', adminPw),
      'Content-Type': 'application/xml',
    });
    expect(repS.status).toBe(207);
    const repSXml = await repS.text();
    expect(repSXml).toContain('caldav-evt-1.ics');
    expect(repSXml).toContain('<d:sync-token>');

    // Read-only shared calendar: Bob can GET, cannot PUT or DELETE (403).
    await w.admin.post(`/api/calendar/calendars/${calId}/shares`, { email: w.bobEmail, permission: 'read' });
    const bobItemPath = `/api/v1/caldav/calendars/bob%40workspace.dev/${calId}/caldav-evt-1.ics`;
    expect((await w.anon.request('GET', bobItemPath, undefined, basic(w.bobEmail, bobPw))).status).toBe(200);
    expect(
      (await w.anon.request('PUT', bobItemPath, enc.encode(icsV1), { ...basic(w.bobEmail, bobPw), 'Content-Type': 'text/calendar' })).status,
    ).toBe(403);
    expect((await w.anon.request('DELETE', bobItemPath, undefined, basic(w.bobEmail, bobPw))).status).toBe(403);

    // Owner DELETE (204) -> GET (404).
    expect((await w.anon.request('DELETE', itemPath, undefined, basic('admin@example.com', adminPw))).status).toBe(204);
    expect((await w.anon.request('GET', itemPath, undefined, basic('admin@example.com', adminPw))).status).toBe(404);

    // Revoking admin's app password immediately yields 401.
    await w.admin.del(`/api/calendar/caldav/passwords/${adminCreated.id}`);
    expect((await w.anon.request('PROPFIND', '/api/v1/caldav/', undefined, basic('admin@example.com', adminPw))).status).toBe(401);

    // Disabling Bob's Calendar purges bob's caldav_passwords and resets caldav_enabled = 0.
    const bobUserId = (await w.bob.get('/api/auth/session')).user.id as number;
    await w.bob.post('/api/calendar/disable');
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM caldav_passwords WHERE user_id = ?').bind(bobUserId).first<{ n: number }>())?.n).toBe(0);
    expect((await env.DB.prepare('SELECT caldav_enabled FROM users WHERE id = ?').bind(bobUserId).first<{ caldav_enabled: number }>())?.caldav_enabled).toBe(0);
  });

  it('completes full Apple Calendar (iOS & macOS CoreDAV) account verification and sync handshake', async () => {
    const enc = new TextEncoder();
    const basic = (email: string, key: string) => ({ Authorization: `Basic ${btoa(`${email}:${key}`)}` });

    await w.admin.patch('/api/calendar/caldav', { enabled: true });
    const created = await w.admin.post('/api/calendar/caldav/passwords', {
      name: 'Apple CoreDAV',
      password: 'correct horse battery',
    });
    const pw = created.password as string;
    const auth = basic('admin@example.com', pw);
    const xmlHeaders = { 'Content-Type': 'application/xml; charset=utf-8' };

    // 1. Unauthenticated PROPFIND /.well-known/caldav with Apple CoreDAV XML body -> 401 (no redirect).
    const discoveryBody =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<A:propfind xmlns:A="DAV:"><A:prop>' +
      '<A:current-user-principal/><A:principal-URL/><A:resourcetype/>' +
      '</A:prop></A:propfind>';
    const step1 = await w.anon.request('PROPFIND', '/.well-known/caldav', enc.encode(discoveryBody), {
      ...xmlHeaders,
      Depth: '0',
    });
    expect(step1.status).toBe(401);
    expect(step1.headers.get('www-authenticate')).toBe('Basic realm="OpenInbox CalDAV"');

    // 2. Authenticated PROPFIND /.well-known/caldav (Depth: 0) -> 207, collection (NOT principal).
    const step2 = await w.anon.request('PROPFIND', '/.well-known/caldav', enc.encode(discoveryBody), {
      ...auth,
      ...xmlHeaders,
      Depth: '0',
    });
    expect(step2.status).toBe(207);
    const step2Xml = await step2.text();
    expect(step2Xml).toContain('<d:href>/.well-known/caldav</d:href>');
    expect(step2Xml).toContain('<d:collection/>');
    expect(step2Xml).not.toContain('<d:principal/>');
    const principalMatch = /<d:current-user-principal><d:href>([^<]+)<\/d:href><\/d:current-user-principal>/.exec(step2Xml);
    expect(principalMatch).toBeTruthy();
    const principalUrl = principalMatch![1];
    expect(principalUrl).toBe('/api/v1/caldav/principals/admin%40example.com/');

    // 3. Authenticated PROPFIND on principal URL with Apple's 13-property multi-namespace XML.
    const principalBody =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<A:propfind xmlns:A="DAV:"><A:prop>' +
      '<B:calendar-home-set xmlns:B="urn:ietf:params:xml:ns:caldav"/>' +
      '<B:calendar-user-address-set xmlns:B="urn:ietf:params:xml:ns:caldav"/>' +
      '<A:current-user-principal/>' +
      '<A:displayname/>' +
      '<C:dropbox-home-URL xmlns:C="http://calendarserver.org/ns/"/>' +
      '<C:email-address-set xmlns:C="http://calendarserver.org/ns/"/>' +
      '<C:notification-URL xmlns:C="http://calendarserver.org/ns/"/>' +
      '<A:principal-collection-set/>' +
      '<A:principal-URL/>' +
      '<A:resourcetype/>' +
      '<B:schedule-inbox-URL xmlns:B="urn:ietf:params:xml:ns:caldav"/>' +
      '<B:schedule-outbox-URL xmlns:B="urn:ietf:params:xml:ns:caldav"/>' +
      '<A:supported-report-set/>' +
      '</A:prop></A:propfind>';
    const step3 = await w.anon.request('PROPFIND', principalUrl, enc.encode(principalBody), {
      ...auth,
      ...xmlHeaders,
      Depth: '0',
    });
    expect(step3.status).toBe(207);
    const step3Xml = await step3.text();
    const [okPart, notFoundPart] = step3Xml.split('HTTP/1.1 200 OK');
    expect(okPart).toContain('<d:principal/>');
    expect(okPart).toContain('<c:calendar-home-set>');
    expect(okPart).toContain('<cs:email-address-set><cs:email-address>admin@example.com</cs:email-address></cs:email-address-set>');
    expect(okPart).not.toContain('ic:calendar-color');
    expect(notFoundPart).toContain('HTTP/1.1 404 Not Found');
    expect(notFoundPart).toContain('<cs:dropbox-home-URL/>');
    expect(notFoundPart).toContain('<cs:notification-URL/>');
    expect(notFoundPart).toContain('<c:schedule-inbox-URL/>');
    expect(notFoundPart).toContain('<c:schedule-outbox-URL/>');
    const homeMatch = /<c:calendar-home-set><d:href>([^<]+)<\/d:href><\/c:calendar-home-set>/.exec(okPart);
    expect(homeMatch).toBeTruthy();
    const homeUrl = homeMatch![1];

    // 4. OPTIONS on principal URL and calendar-home URL -> 200 OK with DAV headers.
    for (const p of [principalUrl, homeUrl]) {
      const opt = await w.anon.request('OPTIONS', p, undefined, auth);
      expect(opt.status).toBe(200);
      expect(opt.headers.get('dav')).toContain('calendar-access');
      expect(opt.headers.get('allow')).toContain('PROPFIND');
    }

    // 5. Authenticated PROPFIND on calendar-home (Depth: 1) with Apple multi-namespace XML incl. bulk-requests.
    const homeBody =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<A:propfind xmlns:A="DAV:"><A:prop>' +
      '<E:bulk-requests xmlns:E="http://me.com/_namespace/"/>' +
      '<D:calendar-color xmlns:D="http://apple.com/ns/ical/"/>' +
      '<C:getctag xmlns:C="http://calendarserver.org/ns/"/>' +
      '<A:displayname/>' +
      '<A:resourcetype/>' +
      '<B:supported-calendar-component-set xmlns:B="urn:ietf:params:xml:ns:caldav"/>' +
      '<A:sync-token/>' +
      '</A:prop></A:propfind>';
    const step5 = await w.anon.request('PROPFIND', homeUrl, enc.encode(homeBody), {
      ...auth,
      ...xmlHeaders,
      Depth: '1',
    });
    expect(step5.status).toBe(207);
    const step5Xml = await step5.text();
    const responses = step5Xml.split('<d:response>').slice(1);
    expect(responses.length).toBeGreaterThanOrEqual(2);
    // Home response must NOT contain sync-token in its 200 OK propstat.
    const homeOk = responses[0].split('HTTP/1.1 200 OK')[0];
    expect(homeOk).not.toContain('<d:sync-token>');
    // Child calendar collection MUST have calendar-color, getctag, sync-token, VEVENT, and 404 for bulk-requests.
    const calResp = responses[1];
    const calOk = calResp.split('HTTP/1.1 200 OK')[0];
    expect(calOk).toContain('<c:calendar/>');
    expect(calOk).toContain('<ic:calendar-color>');
    expect(calOk).toContain('<cs:getctag>');
    expect(calOk).toContain('<d:sync-token>');
    expect(calOk).toContain('<c:comp name="VEVENT"/>');
    const cal404 = calResp.split('HTTP/1.1 200 OK')[1];
    expect(cal404).toContain('HTTP/1.1 404 Not Found');
    expect(cal404).toContain('xmlns:ns1="http://me.com/_namespace/"');
    expect(cal404).toContain('<ns1:bulk-requests');

    const calHrefMatch = /<d:href>([^<]+)<\/d:href>/.exec(calResp);
    expect(calHrefMatch).toBeTruthy();
    const calUrl = calHrefMatch![1];

    // 6. PUT event -> REPORT sync-collection (empty / matching / stale) -> REPORT multiget (no METHOD:PUBLISH).
    const evtUrl = `${calUrl}apple-handshake-1.ics`;
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Apple Inc.//macOS Calendar//EN',
      'BEGIN:VEVENT',
      'UID:apple-handshake-1',
      'DTSTART:20260901T140000Z',
      'DTEND:20260901T150000Z',
      'SUMMARY:CoreDAV Verified',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    expect(
      (await w.anon.request('PUT', evtUrl, enc.encode(ics), { ...auth, 'Content-Type': 'text/calendar; charset=utf-8' })).status,
    ).toBe(201);

    const syncInitXml =
      '<A:sync-collection xmlns:A="DAV:"><A:sync-token/><A:sync-level>1</A:sync-level><A:prop><A:getetag/></A:prop></A:sync-collection>';
    const sync1 = await w.anon.request('REPORT', calUrl, enc.encode(syncInitXml), { ...auth, ...xmlHeaders });
    expect(sync1.status).toBe(207);
    const sync1Xml = await sync1.text();
    expect(sync1Xml).toContain('apple-handshake-1.ics');
    const tokenMatch = /<d:sync-token>([^<]+)<\/d:sync-token>/.exec(sync1Xml);
    expect(tokenMatch).toBeTruthy();
    const syncToken = tokenMatch![1];

    // Matching sync-token returns 0 <d:response> items + same token.
    const syncSameXml =
      `<A:sync-collection xmlns:A="DAV:"><A:sync-token>${syncToken}</A:sync-token><A:sync-level>1</A:sync-level><A:prop><A:getetag/></A:prop></A:sync-collection>`;
    const sync2 = await w.anon.request('REPORT', calUrl, enc.encode(syncSameXml), { ...auth, ...xmlHeaders });
    expect(sync2.status).toBe(207);
    const sync2Xml = await sync2.text();
    expect(sync2Xml).not.toContain('<d:response>');
    expect(sync2Xml).toContain(`<d:sync-token>${syncToken}</d:sync-token>`);

    // Stale sync-token returns 403 <d:valid-sync-token/>.
    const syncStaleXml =
      '<A:sync-collection xmlns:A="DAV:"><A:sync-token>http://openinbox.local/ns/sync/stale</A:sync-token><A:sync-level>1</A:sync-level><A:prop><A:getetag/></A:prop></A:sync-collection>';
    const sync3 = await w.anon.request('REPORT', calUrl, enc.encode(syncStaleXml), { ...auth, ...xmlHeaders });
    expect(sync3.status).toBe(403);
    expect(await sync3.text()).toContain('<d:valid-sync-token/>');

    // multiget returns <c:calendar-data> WITHOUT METHOD:PUBLISH (RFC 4791 §4.1).
    const mgXml =
      `<B:calendar-multiget xmlns:A="DAV:" xmlns:B="urn:ietf:params:xml:ns:caldav">` +
      `<A:prop><A:getetag/><B:calendar-data/></A:prop>` +
      `<A:href>${evtUrl}</A:href>` +
      `</B:calendar-multiget>`;
    const mg = await w.anon.request('REPORT', calUrl, enc.encode(mgXml), { ...auth, ...xmlHeaders });
    expect(mg.status).toBe(207);
    const mgBody = await mg.text();
    expect(mgBody).toContain('BEGIN:VCALENDAR');
    expect(mgBody).toContain('SUMMARY:CoreDAV Verified');
    expect(mgBody).not.toContain('METHOD:PUBLISH');
  });
});
