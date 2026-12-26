// The whole product, in order: setup and claim, dashboard, sending provider, users, receiving,
// reading, replying with correct threading headers, search, and member isolation.
// With OI_SCREENSHOTS=1 it also refreshes the README screenshots in docs/screenshots.
import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

const MOCK = 'http://127.0.0.1:8790';
const APP = 'http://localhost:5174';
const PASSWORD = 'correct horse battery staple';
const shots = process.env.OI_SCREENSHOTS === '1';

function encryptionKey(): string {
  try {
    const vars = readFileSync('.dev.vars', 'utf8').match(/^ENCRYPTION_KEY=(.+)$/m);
    if (vars) return vars[1].trim();
  } catch {
    // no .dev.vars (CI): vite.config.ts provides the e2e key
  }
  return 'e2e-encryption-key-0123456789abcdef0123456789';
}

async function shot(page: Page, name: string) {
  if (!shots) return;
  await page.waitForTimeout(500);
  await page.screenshot({ path: `docs/screenshots/${name}.png` });
}

async function deliver(raw: string, from: string, to: string) {
  const res = await fetch(`${APP}/cdn-cgi/handler/email?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, {
    method: 'POST',
    body: raw.replace(/\r?\n/g, '\r\n'),
  });
  return res.status;
}

function mail(o: { from: string; to: string; subject: string; body: string; id: string; extra?: string }) {
  return [
    `From: ${o.from}`,
    `To: ${o.to}`,
    `Subject: ${o.subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${o.id}>`,
    'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=acme.test; dmarc=pass header.from=acme.test; spf=pass smtp.mailfrom=maya@acme.test',
    ...(o.extra ? [o.extra] : []),
    'Content-Type: text/plain; charset=utf-8',
    '',
    o.body,
    '',
  ].join('\n');
}

test.beforeAll(async () => {
  await fetch(`${MOCK}/__mock/reset`);
});

test('setup, send, receive, reply, search and isolate members', async ({ page, browser }) => {
  // 1. Setup: checks, admin email, domain automation.
  await page.goto('/');
  await expect(page.getByText('Welcome to OpenInbox')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue' })).toBeEnabled({ timeout: 30_000 });
  await shot(page, 'setup-checks');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('example.com does not receive mail yet')).toBeVisible();
  await page.locator('#name').fill('Sam Owner');
  await page.locator('#password').fill(PASSWORD);
  await page.locator('#confirm').fill(PASSWORD);
  await page.locator('#key').fill('wrong key');
  await page.getByRole('button', { name: 'Create and set up' }).click();
  await expect(page.getByText('not the ENCRYPTION_KEY')).toBeVisible();
  await page.locator('#key').fill(encryptionKey());
  await shot(page, 'setup-admin');
  await page.getByRole('button', { name: 'Create and set up' }).click();
  // The other domains the token reaches are set up only when asked.
  await expect(page.getByRole('button', { name: 'Set up my other domains' })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Skip for now' }).click();
  await expect(page.getByText("You're all set")).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Open the dashboard' }).click();
  await expect(page.getByText('Mail traffic')).toBeVisible();
  await expect(page.getByText('Welcome aboard!')).toBeVisible();

  // 2. Connect Resend: domain registered, DNS written, verified.
  await page.goto('/admin/integrations');
  await page.getByRole('button', { name: /Resend/ }).first().click();
  await page.locator('#apiKey').fill('re_e2e_key');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByText('Resend connected')).toBeVisible();
  await expect(page.getByText('Verified', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('Verified for sending')).toBeVisible();

  // The sender logo dialog fixes what keeps mail apps from showing a logo: here the p=none DMARC
  // policy setup added.
  await page.goto('/admin/domains');
  await page.getByRole('button', { name: 'Add a logo' }).click();
  await expect(page.getByText("DMARC isn't enforced")).toBeVisible();
  await page.getByRole('button', { name: 'Fix' }).click();
  await expect(page.getByText('_dmarc.example.com becomes')).toContainText('v=DMARC1; p=quarantine');
  await page.getByRole('button', { name: 'Enforce DMARC' }).click();
  await expect(page.getByText('DMARC is enforced')).toBeVisible();
  // A logo can also come from an address; the server checks it first.
  await page.getByRole('textbox', { name: 'Logo address' }).fill('http://example.com/logo.svg');
  await page.getByRole('button', { name: 'Load' }).click();
  await expect(page.getByText('Use an https:// address.')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();

  // 3. Add a member with their own inbox. The dialog loads the domains itself: while they are on
  // the way it must not submit without one.
  await page.route('**/api/admin/domains', async (route) => {
    await new Promise((r) => setTimeout(r, 1000));
    await route.continue();
  });
  await page.goto('/admin/users');
  await page.getByRole('button', { name: 'Add a user' }).click();
  await page.locator('#name').fill('Bob Member');
  await page.locator('#local').fill('bob');
  await page.getByRole('button', { name: 'Add user', exact: true }).click();
  await expect(page.getByText('Share these sign-in details')).toBeVisible();
  await page.unroute('**/api/admin/domains');
  const bobPassword = (await page.getByRole('dialog').locator('.font-mono').textContent())!.trim();
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('bob@example.com').first()).toBeVisible();

  // A designed signature (#11): a table, a logo and a class styled from a <style> block.
  await page.goto('/settings/signature');
  await page.locator('textarea').first().fill(
    '<style>.role { color: #667788; font-style: italic }</style><table cellpadding="0" cellspacing="0"><tr><td bgcolor="#f5f7fa" style="padding:8px"><img src="https://cdn.example.com/logo.png" width="48" height="48" alt="Acme logo" style="display:block"></td><td style="padding-left:12px"><b>Sam Owner</b><br><span class="role">Founder</span></td></tr></table>',
  );
  await expect(page.locator('.rounded-lg table').getByText('Founder')).toBeVisible();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved')).toBeVisible();

  // Typing in a new message keeps the signature: clicking the body or the signature itself used to
  // select the signature block, and the first key typed replaced it (it was never sent).
  for (const target of ['.ProseMirror', '.ProseMirror div[data-oi-signature] td']) {
    await page.goto('/mail/all/inbox');
    await page.getByRole('button', { name: /Compose/ }).first().click();
    await expect(page.locator('.ProseMirror table img[alt="Acme logo"]')).toBeVisible();
    await page.locator(target).last().click();
    await page.keyboard.type('Typed above the signature');
    await expect(page.locator('.ProseMirror table img[alt="Acme logo"]')).toBeVisible();
    const order = await page.locator('.ProseMirror').innerHTML();
    expect(order.indexOf('Typed above the signature')).toBeGreaterThan(-1);
    expect(order.indexOf('Typed above the signature')).toBeLessThan(order.indexOf('data-oi-signature'));
    await page.getByRole('button', { name: 'Discard draft' }).first().click();
  }

  // 4. Receive mail, read it, reply.
  expect(await deliver(mail({ from: 'Maya Chen <maya@acme.test>', to: 'admin@example.com', subject: 'Q4 planning agenda', body: 'Can we meet Thursday about the budget?', id: 'q4-1@acme.test' }), 'maya@acme.test', 'admin@example.com')).toBe(200);
  expect(await deliver(mail({ from: 'Maya Chen <maya@acme.test>', to: 'bob@example.com', subject: 'For Bob only', body: 'Private note for Bob.', id: 'bob-1@acme.test' }), 'maya@acme.test', 'bob@example.com')).toBe(200);
  expect(await deliver(mail({ from: 'x@acme.test', to: 'nobody@example.com', subject: 'x', body: 'x', id: 'x@acme.test' }), 'x@acme.test', 'nobody@example.com')).toBe(400);

  await page.goto('/mail/all/inbox');
  await expect(page.getByText('Q4 planning agenda')).toBeVisible();
  await expect(page.getByText('For Bob only')).toHaveCount(0);
  await page.getByText('Q4 planning agenda').click();
  await expect(page.getByText('Can we meet Thursday about the budget?')).toBeVisible();
  await page.getByRole('button', { name: 'Reply', exact: true }).last().click();
  await expect(page.locator('.ProseMirror table img[alt="Acme logo"]')).toBeVisible();
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.type('Thursday works. See you then!');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  // Undo window, then it goes out.
  await expect(page.getByText('Message sent')).toBeVisible({ timeout: 20_000 });
  const state = await (await fetch(`${MOCK}/__mock/state`)).json();
  const sent = state.resend.emails.at(-1);
  expect(sent.to).toEqual(['Maya Chen <maya@acme.test>']);
  expect(sent.subject).toBe('Re: Q4 planning agenda');
  expect(sent.headers['In-Reply-To']).toBe('<q4-1@acme.test>');
  expect(sent.headers.References.split(' ').at(-1)).toBe(sent.headers['Message-ID']);
  expect(sent.html).toMatch(/<table[^>]*>.*<td bgcolor="#f5f7fa"[^>]*><img src="https:\/\/cdn\.example\.com\/logo\.png"/s);
  expect(sent.html).toMatch(/<span style="color: rgb\(102, 119, 136\); font-style: italic;?">Founder<\/span>/);
  expect(sent.html.indexOf('Thursday works')).toBeLessThan(sent.html.indexOf('data-oi-signature'));
  expect(sent.html.indexOf('data-oi-signature')).toBeLessThan(sent.html.indexOf('<blockquote'));
  // The Sent list says what became of it: sent, with no delivery report yet.
  await page.goto('/mail/all/sent');
  await expect(page.locator('li').filter({ hasText: 'Q4 planning agenda' }).getByText('Sent', { exact: true })).toBeVisible();
  await page.getByText('Q4 planning agenda').click();

  // 5. The recipient replies (SES replaced our Message-ID; References still carries it).
  await deliver(
    mail({
      from: 'Maya Chen <maya@acme.test>',
      to: 'admin@example.com',
      subject: 'Re: Q4 planning agenda',
      body: 'Great, booked the room.',
      id: 'q4-2@acme.test',
      extra: `In-Reply-To: <ses-xyz@amazonses.com>\nReferences: <q4-1@acme.test> ${sent.headers['Message-ID']}`,
    }),
    'maya@acme.test',
    'admin@example.com',
  );
  await page.goto('/mail/all/inbox');
  await expect(page.locator('li').filter({ hasText: 'Q4 planning agenda' })).toHaveCount(1);
  await expect(page.locator('li').filter({ hasText: 'Q4 planning agenda' }).getByText('3', { exact: true })).toBeVisible();

  // 6. Search.
  await page.getByPlaceholder('Search mail').fill('booked');
  await page.getByPlaceholder('Search mail').press('Enter');
  await expect(page.getByText('Results for “booked”')).toBeVisible();
  await expect(page.locator('li').filter({ hasText: 'Q4 planning agenda' })).toHaveCount(1);
  await page.goto('/mail/all/inbox');

  // 7. Keyboard and screen readers: real focus on named rows, reading starts at the subject,
  // focus comes back to the row, and results are spoken.
  const spoken = page.locator('[aria-live="polite"]');
  const q4 = page.getByRole('option', { name: /Q4 planning agenda.*3 messages/ });
  await expect(q4).toBeVisible();
  await expect(page.getByRole('option').first()).not.toBeFocused();
  await page.keyboard.press('Home');
  await expect(page.getByRole('option').first()).toBeFocused();
  await q4.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Q4 planning agenda' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('button', { name: /^Message 1 of 3, Maya Chen/ })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('article', { name: /^Message 1 of 3, Maya Chen/ })).toBeFocused();
  await page.keyboard.press('End');
  await expect(page.getByRole('article', { name: /^Message 3 of 3/ })).toBeFocused();
  // n / p move between messages too (j / k change conversation, as in Gmail).
  await page.keyboard.press('p');
  await expect(page.locator('[data-message-index="1"]')).toBeFocused();
  await page.keyboard.press('n');
  await expect(page.getByRole('article', { name: /^Message 3 of 3/ })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(spoken).toHaveText('No more messages');
  await page.keyboard.press('u');
  await expect(q4).toBeFocused();
  await page.keyboard.press('x');
  await expect(spoken).toHaveText('1 conversation selected');
  await expect(q4).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
  await expect(spoken).toHaveText('Selection cleared');
  await page.goto('/admin');
  await expect(page.getByText('Mail traffic')).toBeVisible();

  // Start page preference: admins can choose to land on Mail instead of Admin.
  await page.goto('/settings/profile');
  await expect(page.getByText('Currently opens on Admin (/admin)')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Admin', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Mail', exact: true }).click();
  await expect(page.getByText('Currently opens on Mail (/mail/all/inbox)')).toBeVisible();
  await page.goto('/');
  await expect(page).toHaveURL(/\/mail\/all\/inbox$/);
  await expect(page.getByText('Q4 planning agenda')).toBeVisible();
  await page.goto('/settings/profile');
  await page.getByRole('button', { name: 'Admin', exact: true }).click();
  await expect(page.getByText('Currently opens on Admin (/admin)')).toBeVisible();
  await page.goto('/');
  await expect(page).toHaveURL(/\/admin/);
  await expect(page.getByText('Mail traffic')).toBeVisible();

  // 8. Bob signs in: forced password change, only his inbox, no admin.
  const bobCtx = await browser.newContext();
  const bob = await bobCtx.newPage();
  await bob.goto(`${APP}/login`);
  await bob.locator('#email').fill('bob@example.com');
  await bob.locator('#password').fill(bobPassword);
  await bob.getByRole('button', { name: 'Sign in' }).click();
  await expect(bob.getByText('Choose your password')).toBeVisible();
  await bob.locator('#next').fill('bobs own new password');
  await bob.locator('#confirm').fill('bobs own new password');
  await bob.getByRole('button', { name: 'Save password' }).click();
  await expect(bob.getByText('For Bob only')).toBeVisible();
  await expect(bob.getByText('Q4 planning agenda')).toHaveCount(0);
  await expect(bob.getByRole('link', { name: 'Admin' })).toHaveCount(0);
  const adminApi = await bob.request.get(`${APP}/api/admin/overview`);
  expect(adminApi.status()).toBe(403);
  await bobCtx.close();

  // 9. Select all conversations: more than one page, archived in batches on the server.
  for (let i = 0; i < 55; i++) {
    expect(await deliver(mail({ from: 'News <news@acme.test>', to: 'admin@example.com', subject: `Weekly digest ${i}`, body: 'This week.', id: `digest-${i}@acme.test` }), 'news@acme.test', 'admin@example.com')).toBe(200);
  }
  await page.goto('/mail/all/inbox');
  await expect(page.getByText('Weekly digest 54')).toBeVisible();
  await page.getByRole('checkbox', { name: 'Select all' }).click();
  await expect(page.getByText('All 50 loaded conversations are selected.')).toBeVisible();
  await page.getByRole('button', { name: /Select all \d+ conversations in Inbox/ }).click();
  await expect(page.getByText(/All \d+ conversations in Inbox are selected\./)).toBeVisible();
  await page.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(page.getByText(/Archived · \d+ conversations/)).toBeVisible();
  await expect(page.getByText('Inbox zero')).toBeVisible();
});

// Mailing lists: an admin creates all@ with an inbox and an outside member, and a post to it lands
// in the member inbox.
test('create a mailing list and deliver a post to its members', async ({ page }) => {
  await page.goto('/login');
  await page.locator('#email').fill('admin@example.com');
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.goto('/admin/lists');
  await page.getByRole('button', { name: 'New list' }).click();
  await page.locator('#list-name').fill('Everyone');
  await page.getByRole('checkbox', { name: 'admin@example.com' }).click();
  await page.getByLabel('Outside address').fill('pat@outside.test');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByRole('button', { name: 'Create list' }).click();
  await expect(page.getByRole('heading', { name: 'all@example.com' })).toBeVisible();
  await expect(page.getByText('Waiting for them to confirm')).toBeVisible();

  // Members only by default: Maya isn't a member, so her post is refused.
  expect(await deliver(mail({ from: 'Maya Chen <maya@acme.test>', to: 'all@example.com', subject: 'All hands on Friday', body: 'See you there.', id: 'list-1@acme.test' }), 'maya@acme.test', 'all@example.com')).toBe(400);
  // Open the list to anyone, and post again.
  await page.getByText('Anyone', { exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved')).toBeVisible();
  expect(await deliver(mail({ from: 'Maya Chen <maya@acme.test>', to: 'all@example.com', subject: 'All hands on Friday', body: 'See you there.', id: 'list-2@acme.test' }), 'maya@acme.test', 'all@example.com')).toBe(200);
  await page.goto('/mail');
  await expect(page.getByText('All hands on Friday')).toBeVisible();
});
