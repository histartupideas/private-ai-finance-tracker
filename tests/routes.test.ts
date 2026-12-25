import assert from 'node:assert/strict';
import test from 'node:test';
import app from '../src/index.ts';
import { createOwnerUser, createSession } from '../src/lib/db.ts';
import { sha256Hex } from '../src/lib/http.ts';
import type { Env } from '../src/types.ts';
import { createTestD1 } from './mockD1.ts';

function createTestEnv(db: D1Database): Env {
  const aiMock = {
    async run(model: string, input: Record<string, unknown>) {
      if (model.includes('whisper')) {
        return { text: 'coffee at TodCoffee 20' };
      }
      if (typeof input?.messages === 'object') {
        return { response: 'You can comfortably fit this purchase and still keep your savings goal on track.' };
      }
      return { response: '' };
    }
  };

  return {
    DB: db,
    AI: aiMock as unknown as Ai,
    ASSETS: { fetch: async () => new Response('ok') } as unknown as Fetcher,
    AUTH_MODE: 'passkey',
    APP_NAME: 'Private Finance Tracker'
  };
}

async function createAuthedCookie(db: D1Database): Promise<{ userId: string; cookie: string }> {
  const user = await createOwnerUser(db);
  const rawToken = 'test-session-token-12345';
  const hash = await sha256Hex(rawToken);
  await createSession(db, user.id, hash);
  return { userId: user.id, cookie: `pft_session=${rawToken}` };
}

test('HTTP security: health, 401 on protected routes, 403 cross-origin, 404 unknown route', async () => {
  const db = createTestD1();
  const env = createTestEnv(db);

  const health = await app.request('/api/health', {}, env);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const protectedPaths = [
    ['GET', '/api/me'],
    ['GET', '/api/plan'],
    ['GET', '/api/summary'],
    ['GET', '/api/checkins'],
    ['GET', '/api/transactions'],
    ['GET', '/api/export'],
    ['POST', '/api/message'],
    ['POST', '/api/voice'],
    ['POST', '/api/undo'],
    ['DELETE', '/api/data']
  ];

  for (const [method, path] of protectedPaths) {
    const res = await app.request(path, { method }, env);
    assert.equal(res.status, 401, `${method} ${path} should return 401`);
  }

  const crossOrigin = await app.request(
    'https://app.example.com/api/message',
    {
      method: 'POST',
      headers: { Origin: 'https://evil.example.com', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'coffee 20' })
    },
    env
  );
  assert.equal(crossOrigin.status, 403);

  const unauthNotFound = await app.request('/api/does-not-exist', {}, env);
  assert.equal(unauthNotFound.status, 401);

  const { cookie } = await createAuthedCookie(db);
  const authNotFound = await app.request('/api/does-not-exist', { headers: { Cookie: cookie } }, env);
  assert.equal(authNotFound.status, 404);
});

test('HTTP end-to-end: onboarding, message logging, affordability, voice limits, export CSV, undo, and delete-all', async () => {
  const db = createTestD1();
  const env = createTestEnv(db);
  const { cookie } = await createAuthedCookie(db);
  const authHeaders = { Cookie: cookie, 'Content-Type': 'application/json' };

  const onboardRes = await app.request(
    '/api/onboarding/complete',
    {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        currency: 'USD',
        timezone: 'UTC',
        accounts: [
          { name: 'Checking', type: 'checking', balanceMinor: 1000000 },
          { name: 'Savings', type: 'savings', balanceMinor: 0, isSavingsTarget: true }
        ],
        incomes: [{ name: 'Salary', amountMinor: 1000000, frequency: 'monthly', dayOfMonth: 1, accountName: 'Checking' }],
        budgets: [
          {
            name: 'Utilities',
            kind: 'fixed',
            monthlyLimitMinor: 10000,
            dayOfMonth: 10,
            children: [
              { name: 'Electricity', monthlyLimitMinor: 2500 },
              { name: 'Water', monthlyLimitMinor: 2500 },
              { name: 'Wifi', monthlyLimitMinor: 5000 }
            ]
          },
          { name: 'Personal', kind: 'variable', monthlyLimitMinor: 30000 }
        ],
        persona: {
          tone: 'supportive',
          styleNotes: 'gently restrictive like a caring parent',
          goals: 'Save every month',
          habits: ''
        }
      })
    },
    env
  );
  assert.equal(onboardRes.status, 200);

  const invalidTxn = await app.request(
    '/api/transactions',
    {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ type: 'expense', amountMinor: -50, merchant: 'Bad' })
    },
    env
  );
  assert.equal(invalidTxn.status, 400);

  const logRes = await app.request(
    '/api/message',
    {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'coffee 20' })
    },
    env
  );
  assert.equal(logRes.status, 200);
  const logJson = (await logRes.json()) as { kind: string; reply: string };
  assert.equal(logJson.kind, 'added');
  assert.match(logJson.reply, /Personal/);

  const affordRes = await app.request(
    '/api/message',
    {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'Can I buy shoes for 160?' })
    },
    env
  );
  assert.equal(affordRes.status, 200);
  const affordJson = (await affordRes.json()) as { kind: string; check: { canAfford: boolean; remainingAfterMinor: number } };
  assert.equal(affordJson.kind, 'affordability');
  assert.equal(affordJson.check.canAfford, true);
  assert.equal(affordJson.check.remainingAfterMinor, 12000);

  const formulaTxn = await app.request(
    '/api/transactions',
    {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ type: 'expense', amountMinor: 500, merchant: '=SUM(A1)', note: 'test' })
    },
    env
  );
  assert.equal(formulaTxn.status, 201);

  const csvRes = await app.request('/api/export', { headers: { Cookie: cookie } }, env);
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get('Content-Type') ?? '', /text\/csv/);
  const csvText = await csvRes.text();
  assert.match(csvText, /'=SUM\(A1\)/);

  const emptyVoice = await app.request('/api/voice', { method: 'POST', headers: { Cookie: cookie } }, env);
  assert.equal(emptyVoice.status, 400);

  const largeVoice = await app.request(
    '/api/voice',
    {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Length': String(6 * 1024 * 1024) },
      body: new Uint8Array(10)
    },
    env
  );
  assert.equal(largeVoice.status, 413);

  const okVoice = await app.request(
    '/api/voice',
    { method: 'POST', headers: { Cookie: cookie }, body: new Uint8Array([1, 2, 3, 4]) },
    env
  );
  assert.equal(okVoice.status, 200);
  assert.deepEqual(await okVoice.json(), { transcript: 'coffee at TodCoffee 20' });

  const undoRes = await app.request('/api/undo', { method: 'POST', headers: authHeaders }, env);
  assert.equal(undoRes.status, 200);
  assert.equal(((await undoRes.json()) as { ok: boolean }).ok, true);

  const refuseDelete = await app.request(
    '/api/data',
    { method: 'DELETE', headers: authHeaders, body: JSON.stringify({ confirm: 'nope' }) },
    env
  );
  assert.equal(refuseDelete.status, 400);

  const confirmDelete = await app.request(
    '/api/data',
    { method: 'DELETE', headers: authHeaders, body: JSON.stringify({ confirm: 'DELETE' }) },
    env
  );
  assert.equal(confirmDelete.status, 200);
  assert.match(confirmDelete.headers.get('Set-Cookie') ?? '', /Max-Age=0/);

  const afterStatus = await app.request('/api/auth/status', {}, env);
  const afterJson = (await afterStatus.json()) as { needsSetup: boolean; authenticated: boolean };
  assert.equal(afterJson.needsSetup, true);
  assert.equal(afterJson.authenticated, false);
});
