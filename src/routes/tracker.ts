import { Hono } from 'hono';
import { z } from 'zod';
import { findMatchingBudget, formatCoachReply, parseIntentWithAI, quickParse, transcribeAudio } from '../lib/ai';
import { requireAuth, revokeSessionCookie } from '../lib/auth';
import { confirmCheckin, ensureDueCheckinsForMonth, listPendingCheckins, skipCheckin } from '../lib/checkinDb';
import { formatMoney, getLocalDateParts, isValidDate, isValidMonth } from '../lib/format';
import { jsonError } from '../lib/http';
import { cancelPendingAction, consumePendingAction, createPendingAction } from '../lib/pendingDb';
import { getPersona, listAccounts, listBudgetsForMonth } from '../lib/planDb';
import { checkAffordability, getMonthlySummary } from '../lib/summary';
import {
  addTransaction,
  searchTransactions,
  softDeleteTransaction,
  undoLastChange,
  updateTransaction
} from '../lib/txnDb';
import type { AppVariables, Env } from '../types';

const MAX_MESSAGE_LENGTH = 500;
const MAX_AUDIO_BYTES = 5 * 1024 * 1024;

const messageSchema = z.object({
  text: z.string().min(1).max(MAX_MESSAGE_LENGTH)
});

const txnCreateSchema = z.object({
  accountId: z.string().uuid().nullable().optional(),
  budgetId: z.string().uuid().nullable().optional(),
  type: z.enum(['income', 'expense', 'transfer']),
  amountMinor: z.number().int().positive(),
  merchant: z.string().max(80).default(''),
  note: z.string().max(200).default(''),
  txnDate: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/).optional()
});

const txnUpdateSchema = txnCreateSchema.partial();

const confirmCheckinSchema = z.object({
  amountMinor: z.number().int().positive().optional()
});

const deleteAllSchema = z.object({
  confirm: z.literal('DELETE')
});

export function escapeCsvCell(value: string | number | null | undefined): string {
  const str = String(value ?? '');
  const formulaSafe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\n\r]/.test(formulaSafe)) {
    return `"${formulaSafe.replace(/"/g, '""')}"`;
  }
  return formulaSafe;
}

function getYesterdayDate(todayDate: string): string {
  const date = new Date(`${todayDate}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

export const trackerRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

trackerRoutes.use('*', requireAuth);

trackerRoutes.get('/checkins', async (c) => {
  const user = c.get('user');
  const today = getLocalDateParts(user.timezone);
  await ensureDueCheckinsForMonth(c.env.DB, user.id, today);
  const checkins = await listPendingCheckins(c.env.DB, user.id);
  return c.json({ checkins });
});

trackerRoutes.post('/checkins/:id/confirm', async (c) => {
  const user = c.get('user');
  const parsed = confirmCheckinSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Invalid confirmation amount.');
  }

  const confirmed = await confirmCheckin(c.env.DB, user.id, c.req.param('id'), parsed.data.amountMinor);
  if (!confirmed) {
    return jsonError(c, 404, 'not_found', 'Pending check-in not found or already resolved.');
  }
  return c.json({ ok: true, checkin: confirmed });
});

trackerRoutes.post('/checkins/:id/skip', async (c) => {
  const user = c.get('user');
  const skipped = await skipCheckin(c.env.DB, user.id, c.req.param('id'));
  if (!skipped) {
    return jsonError(c, 404, 'not_found', 'Pending check-in not found or already resolved.');
  }
  const clearedCookie = await revokeSessionCookie(c.req.raw, c.env.DB);
  c.header('Set-Cookie', clearedCookie);
  return c.json({ ok: true });
});

trackerRoutes.get('/summary', async (c) => {
  const user = c.get('user');
  const today = getLocalDateParts(user.timezone);
  const requestedMonth = c.req.query('month');
  const month = requestedMonth && isValidMonth(requestedMonth) ? requestedMonth : today.month;

  await ensureDueCheckinsForMonth(c.env.DB, user.id, today);
  const summary = await getMonthlySummary(c.env.DB, user.id, month, user.timezone);
  return c.json({ summary });
});

trackerRoutes.get('/transactions', async (c) => {
  const user = c.get('user');
  const transactions = await searchTransactions(c.env.DB, user.id, {
    month: c.req.query('month') || undefined,
    budgetId: c.req.query('budgetId') || undefined,
    accountId: c.req.query('accountId') || undefined,
    type: c.req.query('type') || undefined,
    query: c.req.query('q') || undefined,
    limit: c.req.query('limit') ? Number(c.req.query('limit')) : 50
  });
  return c.json({ transactions });
});

trackerRoutes.post('/transactions', async (c) => {
  const user = c.get('user');
  const parsed = txnCreateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Invalid transaction details.');
  }

  const today = getLocalDateParts(user.timezone);
  const accounts = await listAccounts(c.env.DB, user.id);
  const fallbackAccountId = accounts.find((a) => a.type === 'checking')?.id ?? accounts[0]?.id ?? null;

  const transaction = await addTransaction(c.env.DB, user.id, {
    accountId: parsed.data.accountId !== undefined ? parsed.data.accountId : fallbackAccountId,
    budgetId: parsed.data.budgetId ?? null,
    type: parsed.data.type,
    amountMinor: parsed.data.amountMinor,
    merchant: parsed.data.merchant,
    note: parsed.data.note,
    txnDate: parsed.data.txnDate ?? today.date
  });

  return c.json({ transaction }, 201);
});

trackerRoutes.patch('/transactions/:id', async (c) => {
  const user = c.get('user');
  const parsed = txnUpdateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Invalid transaction update.');
  }

  const transaction = await updateTransaction(c.env.DB, user.id, c.req.param('id'), parsed.data);
  if (!transaction) {
    return jsonError(c, 404, 'not_found', 'Transaction not found.');
  }
  return c.json({ transaction });
});

trackerRoutes.delete('/transactions/:id', async (c) => {
  const user = c.get('user');
  const deleted = await softDeleteTransaction(c.env.DB, user.id, c.req.param('id'));
  if (!deleted) {
    return jsonError(c, 404, 'not_found', 'Transaction not found.');
  }
  const clearedCookie = await revokeSessionCookie(c.req.raw, c.env.DB);
  c.header('Set-Cookie', clearedCookie);
  return c.json({ ok: true });
});

trackerRoutes.post('/undo', async (c) => {
  const user = c.get('user');
  const undone = await undoLastChange(c.env.DB, user.id);
  if (!undone) {
    return c.json({ ok: false, message: 'Nothing left to undo.' });
  }
  return c.json({ ok: true, undone });
});

trackerRoutes.post('/message', async (c) => {
  const user = c.get('user');
  const parsed = messageSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Please enter a short message (under 500 characters).');
  }

  const text = parsed.data.text.trim();
  const today = getLocalDateParts(user.timezone);
  const [accounts, budgets, persona] = await Promise.all([
    listAccounts(c.env.DB, user.id),
    listBudgetsForMonth(c.env.DB, user.id, today.month),
    getPersona(c.env.DB, user.id)
  ]);

  const intent =
    quickParse(text, today.date, budgets) ??
    (await parseIntentWithAI(c.env, text, {
      today: today.date,
      yesterday: getYesterdayDate(today.date),
      currency: user.currency,
      budgetNames: budgets.map((b) => b.name)
    }));

  const defaultAccountId = accounts.find((a) => a.type === 'checking')?.id ?? accounts[0]?.id ?? null;

  if (intent.action === 'add_transaction') {
    const matchedBudget = findMatchingBudget(budgets, intent.category, `${intent.merchant} ${intent.note}`);
    const txnDate = intent.txnDate && isValidDate(intent.txnDate) ? intent.txnDate : today.date;
    const transaction = await addTransaction(c.env.DB, user.id, {
      accountId: defaultAccountId,
      budgetId: intent.type === 'expense' ? (matchedBudget?.id ?? null) : null,
      type: intent.type,
      amountMinor: intent.amountMinor,
      merchant: intent.merchant,
      note: intent.note,
      txnDate
    });

    const summary = await getMonthlySummary(c.env.DB, user.id, today.month, user.timezone);
    const budgetStat = matchedBudget ? summary.budgets.find((b) => b.id === matchedBudget.id) : null;
    const budgetLine = budgetStat
      ? ` ${budgetStat.name} has ${formatMoney(budgetStat.remainingMinor, user.currency)} left for ${today.month}.`
      : '';

    const reply = `Logged ${formatMoney(transaction.amount_minor, user.currency)} ${
      transaction.merchant ? `at ${transaction.merchant} ` : ''
    }${matchedBudget ? `under ${matchedBudget.name}` : `as ${transaction.type}`}.${budgetLine}`;

    return c.json({ kind: 'added', reply, transaction, summary });
  }

  if (intent.action === 'check_affordability') {
    const check = await checkAffordability(c.env.DB, user.id, {
      amountMinor: intent.amountMinor,
      budgetName: intent.category,
      month: today.month,
      timezone: user.timezone
    });

    const fallback = check.canAfford
      ? `You can fit ${formatMoney(check.amountMinor, user.currency)} in ${check.categoryName ?? 'your plan'}. You would have ${formatMoney(check.remainingAfterMinor, user.currency)} left for ${check.daysLeftInMonth} days (${formatMoney(check.dailyPaceAfterMinor, user.currency)}/day).`
      : `${formatMoney(check.amountMinor, user.currency)} would exceed ${check.categoryName ?? 'your budget'} by ${formatMoney(Math.abs(check.remainingAfterMinor), user.currency)} with ${check.daysLeftInMonth} days left this month.`;

    const facts = [
      `User asked: ${text}`,
      `Category: ${check.categoryName ?? 'General'}`,
      `Purchase amount: ${formatMoney(check.amountMinor, user.currency)}`,
      `Remaining before: ${formatMoney(check.remainingBeforeMinor, user.currency)}`,
      `Remaining after: ${formatMoney(check.remainingAfterMinor, user.currency)}`,
      `Days left in month: ${check.daysLeftInMonth}`,
      `Safe daily pace after: ${formatMoney(check.dailyPaceAfterMinor, user.currency)}/day`,
      `Upcoming fixed bills: ${formatMoney(check.upcomingFixedMinor, user.currency)}`,
      `Projected savings after: ${formatMoney(check.projectedSavingsAfterMinor, user.currency)}`,
      `Fits budget: ${check.canAfford ? 'yes' : 'no'}`
    ].join('\n');

    const reply = await formatCoachReply(c.env, persona, facts, fallback);
    return c.json({ kind: 'affordability', reply, check });
  }

  if (intent.action === 'update_transaction' || intent.action === 'delete_transaction') {
    const matches = await searchTransactions(c.env.DB, user.id, {
      query: intent.searchQuery || undefined,
      month: intent.txnDate ? intent.txnDate.slice(0, 7) : today.month,
      limit: 5
    });

    const filtered = intent.txnDate ? matches.filter((m) => m.txn_date === intent.txnDate) : matches;
    const candidates = filtered.length > 0 ? filtered : matches;

    if (candidates.length === 0) {
      return c.json({ kind: 'info', reply: 'I could not find a matching transaction.' });
    }

    if (candidates.length > 1) {
      return c.json({
        kind: 'choose',
        reply: 'I found a few matches. Which one did you mean?',
        action: intent.action,
        candidates
      });
    }

    const target = candidates[0];
    const matchedBudget =
      intent.action === 'update_transaction' && intent.newCategory
        ? findMatchingBudget(budgets, intent.newCategory)
        : null;

    const pending = await createPendingAction(c.env.DB, user.id, intent.action, {
      txnId: target.id,
      amountMinor: intent.action === 'update_transaction' ? intent.newAmountMinor : undefined,
      budgetId: matchedBudget?.id,
      note: intent.action === 'update_transaction' ? intent.newNote : undefined
    });

    const reply =
      intent.action === 'delete_transaction'
        ? `Delete ${target.merchant || 'transaction'} (${formatMoney(target.amount_minor, user.currency)} on ${target.txn_date})?`
        : `Update ${target.merchant || 'transaction'} from ${formatMoney(target.amount_minor, user.currency)} to ${formatMoney(intent.newAmountMinor ?? target.amount_minor, user.currency)}?`;

    return c.json({
      kind: 'confirm',
      reply,
      pending: { id: pending.id, action: pending.action, expiresAt: pending.expires_at }
    });
  }

  if (intent.action === 'search_transactions') {
    const transactions = await searchTransactions(c.env.DB, user.id, { query: intent.query, limit: 10 });
    const reply =
      transactions.length === 0
        ? `No transactions found for "${intent.query}".`
        : `Found ${transactions.length} matching transaction(s).`;
    return c.json({ kind: 'search', reply, transactions });
  }

  if (intent.action === 'get_summary') {
    const summary = await getMonthlySummary(c.env.DB, user.id, today.month, user.timezone);
    const reply = `So far in ${summary.month}: ${formatMoney(summary.totalIncomeMinor, user.currency)} in, ${formatMoney(summary.totalExpenseMinor, user.currency)} spent (fixed ${formatMoney(summary.fixedSpentMinor, user.currency)}, variable ${formatMoney(summary.variableSpentMinor, user.currency)}). Projected savings: ${formatMoney(summary.projectedSavingsMinor, user.currency)}.`;
    return c.json({ kind: 'summary', reply, summary });
  }

  return c.json({
    kind: 'info',
    reply: intent.message ?? 'Try "coffee 20", "can I afford shoes for 160?", or "summary".'
  });
});

trackerRoutes.post('/confirm/:id', async (c) => {
  const user = c.get('user');
  const pending = await consumePendingAction(c.env.DB, user.id, c.req.param('id'));
  if (!pending) {
    return jsonError(c, 404, 'pending_expired', 'This action expired or was already handled.');
  }

  const payload = JSON.parse(pending.payload_json) as {
    txnId: string;
    amountMinor?: number;
    budgetId?: string;
    note?: string;
  };

  if (pending.action === 'delete_transaction') {
    const deleted = await softDeleteTransaction(c.env.DB, user.id, payload.txnId);
    if (!deleted) {
      return jsonError(c, 404, 'not_found', 'Transaction not found.');
    }
    return c.json({ ok: true, reply: `Deleted ${deleted.merchant || 'transaction'}.` });
  }

  if (pending.action === 'update_transaction') {
    const updated = await updateTransaction(c.env.DB, user.id, payload.txnId, {
      amountMinor: payload.amountMinor,
      budgetId: payload.budgetId,
      note: payload.note
    });
    if (!updated) {
      return jsonError(c, 404, 'not_found', 'Transaction not found.');
    }
    return c.json({ ok: true, reply: `Updated to ${formatMoney(updated.amount_minor, user.currency)}.` });
  }

  return jsonError(c, 400, 'unsupported_action', 'Unsupported pending action.');
});

trackerRoutes.post('/cancel/:id', async (c) => {
  const user = c.get('user');
  await cancelPendingAction(c.env.DB, user.id, c.req.param('id'));
  return c.json({ ok: true, reply: 'Cancelled.' });
});

trackerRoutes.post('/voice', async (c) => {
  const contentLength = Number(c.req.header('Content-Length') ?? '0');
  if (contentLength > MAX_AUDIO_BYTES) {
    return jsonError(c, 413, 'audio_too_large', 'Voice note is too large (max 5 MB).');
  }

  const buffer = await c.req.arrayBuffer();
  if (buffer.byteLength === 0) {
    return jsonError(c, 400, 'empty_audio', 'No audio received.');
  }
  if (buffer.byteLength > MAX_AUDIO_BYTES) {
    return jsonError(c, 413, 'audio_too_large', 'Voice note is too large (max 5 MB).');
  }

  try {
    const transcript = await transcribeAudio(c.env, new Uint8Array(buffer));
    return c.json({ transcript });
  } catch {
    return jsonError(c, 500, 'transcription_failed', 'Could not transcribe audio right now.');
  }
});

trackerRoutes.get('/export', async (c) => {
  const user = c.get('user');
  const rows = await searchTransactions(c.env.DB, user.id, { limit: 5000 });
  const header = ['date', 'type', 'amount', 'currency', 'budget', 'account', 'merchant', 'note'];
  const lines = [
    header.join(','),
    ...rows.map((row) =>
      [
        row.txn_date,
        row.type,
        (row.amount_minor / 100).toFixed(2),
        user.currency,
        row.budget_name ?? '',
        row.account_name ?? '',
        row.merchant,
        row.note
      ]
        .map(escapeCsvCell)
        .join(',')
    )
  ];

  return new Response(lines.join('\r\n'), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="finance-transactions.csv"'
    }
  });
});

trackerRoutes.delete('/data', async (c) => {
  const user = c.get('user');
  const parsed = deleteAllSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'confirmation_required', 'Send { "confirm": "DELETE" } to erase all data.');
  }

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM audit_log WHERE user_id = ?').bind(user.id),
    c.env.DB.prepare('DELETE FROM pending_actions WHERE user_id = ?').bind(user.id),
    c.env.DB.prepare('DELETE FROM due_checkins WHERE user_id = ?').bind(user.id),
    c.env.DB.prepare('DELETE FROM transactions WHERE user_id = ?').bind(user.id),
    c.env.DB.prepare('DELETE FROM recurring_rules WHERE user_id = ?').bind(user.id),
    c.env.DB.prepare('DELETE FROM budgets WHERE user_id = ?').bind(user.id),
    c.env.DB.prepare('DELETE FROM accounts WHERE user_id = ?').bind(user.id),
    c.env.DB.prepare('DELETE FROM persona WHERE user_id = ?').bind(user.id),
    c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
    c.env.DB.prepare('DELETE FROM passkeys WHERE user_id = ?').bind(user.id),
    c.env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id)
  ]);

  const clearedCookie = await revokeSessionCookie(c.req.raw, c.env.DB);
  c.header('Set-Cookie', clearedCookie);
  return c.json({ ok: true });
});
