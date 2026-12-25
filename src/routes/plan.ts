import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../lib/auth';
import { getLocalDateParts, getPreviousMonth, isValidMonth, isValidTimezone, normalizeName } from '../lib/format';
import { jsonError } from '../lib/http';
import {
  copyBudgetsToMonth,
  createAccount,
  createBudget,
  createRecurringRule,
  getPersona,
  listAccounts,
  listBudgetsForMonth,
  listRecurringRules,
  setRecurringRuleActive,
  updateAccount,
  updateBudget,
  updateUserSettings,
  upsertPersona
} from '../lib/planDb';
import type { AppVariables, Env } from '../types';

const settingsSchema = z.object({
  currency: z.string().regex(/^[A-Za-z]{3}$/).optional(),
  timezone: z.string().min(1).max(64).optional()
});

const personaSchema = z.object({
  tone: z.string().min(1).max(60),
  styleNotes: z.string().max(300).default(''),
  goals: z.string().max(300).default(''),
  habits: z.string().max(300).default('')
});

const accountCreateSchema = z.object({
  name: z.string().min(1).max(60),
  type: z.enum(['checking', 'savings', 'card', 'cash', 'wallet']),
  balanceMinor: z.number().int(),
  isSavingsTarget: z.boolean().optional()
});

const accountUpdateSchema = accountCreateSchema.partial();

const budgetCreateSchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  name: z.string().min(1).max(60),
  parentId: z.string().uuid().nullable().optional(),
  kind: z.enum(['fixed', 'variable', 'saving']),
  monthlyLimitMinor: z.number().int().min(0)
});

const budgetUpdateSchema = z.object({
  name: z.string().min(1).max(60).optional(),
  kind: z.enum(['fixed', 'variable', 'saving']).optional(),
  monthlyLimitMinor: z.number().int().min(0).optional()
});

const recurringCreateSchema = z.object({
  accountId: z.string().uuid().nullable().optional(),
  budgetId: z.string().uuid().nullable().optional(),
  type: z.enum(['income', 'expense']),
  name: z.string().min(1).max(80),
  amountMinor: z.number().int().positive(),
  frequency: z.enum(['monthly', 'biweekly', 'weekly']),
  dayOfMonth: z.number().int().min(1).max(31).nullable().optional()
});

const recurringUpdateSchema = z.object({
  active: z.boolean()
});

const onboardingSchema = z.object({
  currency: z.string().regex(/^[A-Za-z]{3}$/),
  timezone: z.string().min(1).max(64),
  accounts: z.array(accountCreateSchema).min(1).max(20),
  incomes: z
    .array(
      z.object({
        name: z.string().min(1).max(80),
        amountMinor: z.number().int().positive(),
        frequency: z.enum(['monthly', 'biweekly', 'weekly']),
        dayOfMonth: z.number().int().min(1).max(31),
        accountName: z.string().min(1).max(60).optional(),
        splits: z
          .array(
            z.object({
              accountName: z.string().min(1).max(60),
              amountMinor: z.number().int().positive()
            })
          )
          .optional()
      })
    )
    .max(10),
  budgets: z
    .array(
      z.object({
        name: z.string().min(1).max(60),
        kind: z.enum(['fixed', 'variable', 'saving']),
        monthlyLimitMinor: z.number().int().min(0),
        dayOfMonth: z.number().int().min(1).max(31).optional(),
        accountName: z.string().min(1).max(60).optional(),
        children: z
          .array(
            z.object({
              name: z.string().min(1).max(60),
              monthlyLimitMinor: z.number().int().min(0)
            })
          )
          .optional()
      })
    )
    .max(40),
  persona: personaSchema
});

const rolloverSchema = z.object({
  fromMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  toMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional()
});

export const planRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

planRoutes.use('*', requireAuth);

planRoutes.get('/plan', async (c) => {
  const user = c.get('user');
  const today = getLocalDateParts(user.timezone);
  const requestedMonth = c.req.query('month');
  const month = requestedMonth && isValidMonth(requestedMonth) ? requestedMonth : today.month;

  const [persona, accounts, budgets, recurringRules] = await Promise.all([
    getPersona(c.env.DB, user.id),
    listAccounts(c.env.DB, user.id),
    listBudgetsForMonth(c.env.DB, user.id, month),
    listRecurringRules(c.env.DB, user.id)
  ]);

  let needsRollover = false;
  let previousMonth: string | null = null;
  if (user.onboarded_at && budgets.length === 0) {
    const prev = getPreviousMonth(month);
    const prevBudgets = await listBudgetsForMonth(c.env.DB, user.id, prev);
    if (prevBudgets.length > 0) {
      needsRollover = true;
      previousMonth = prev;
    }
  }

  return c.json({
    month,
    today: today.date,
    daysLeftInMonth: today.daysLeftInMonth,
    needsRollover,
    previousMonth,
    user: {
      id: user.id,
      currency: user.currency,
      timezone: user.timezone,
      onboarded: Boolean(user.onboarded_at)
    },
    persona,
    accounts,
    budgets,
    recurringRules
  });
});

planRoutes.put('/settings', async (c) => {
  const user = c.get('user');
  const parsed = settingsSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Invalid settings.');
  }
  if (parsed.data.timezone && !isValidTimezone(parsed.data.timezone)) {
    return jsonError(c, 400, 'invalid_timezone', 'Unknown timezone.');
  }

  const updated = await updateUserSettings(c.env.DB, user.id, parsed.data);
  return c.json({ user: updated });
});

planRoutes.put('/persona', async (c) => {
  const user = c.get('user');
  const parsed = personaSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Invalid persona settings.');
  }

  const persona = await upsertPersona(c.env.DB, user.id, parsed.data);
  return c.json({ persona });
});

planRoutes.post('/accounts', async (c) => {
  const user = c.get('user');
  const parsed = accountCreateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Invalid account details.');
  }

  try {
    const account = await createAccount(c.env.DB, user.id, parsed.data);
    return c.json({ account }, 201);
  } catch {
    return jsonError(c, 409, 'duplicate_account', 'An account with that name already exists.');
  }
});

planRoutes.patch('/accounts/:id', async (c) => {
  const user = c.get('user');
  const parsed = accountUpdateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Invalid account update.');
  }

  const account = await updateAccount(c.env.DB, user.id, c.req.param('id'), parsed.data);
  if (!account) {
    return jsonError(c, 404, 'not_found', 'Account not found.');
  }
  return c.json({ account });
});

planRoutes.post('/budgets', async (c) => {
  const user = c.get('user');
  const parsed = budgetCreateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Invalid budget details.');
  }

  const month = parsed.data.month ?? getLocalDateParts(user.timezone).month;
  try {
    const budget = await createBudget(c.env.DB, user.id, { ...parsed.data, month });
    return c.json({ budget }, 201);
  } catch {
    return jsonError(c, 409, 'duplicate_budget', 'A budget with that name already exists for this month.');
  }
});

planRoutes.patch('/budgets/:id', async (c) => {
  const user = c.get('user');
  const parsed = budgetUpdateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Invalid budget update.');
  }

  const budget = await updateBudget(c.env.DB, user.id, c.req.param('id'), parsed.data);
  if (!budget) {
    return jsonError(c, 404, 'not_found', 'Budget not found.');
  }
  return c.json({ budget });
});

planRoutes.post('/recurring', async (c) => {
  const user = c.get('user');
  const parsed = recurringCreateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Invalid recurring rule.');
  }

  const rule = await createRecurringRule(c.env.DB, user.id, parsed.data);
  return c.json({ rule }, 201);
});

planRoutes.patch('/recurring/:id', async (c) => {
  const user = c.get('user');
  const parsed = recurringUpdateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Invalid recurring update.');
  }

  const rule = await setRecurringRuleActive(c.env.DB, user.id, c.req.param('id'), parsed.data.active);
  if (!rule) {
    return jsonError(c, 404, 'not_found', 'Recurring rule not found.');
  }
  return c.json({ rule });
});

planRoutes.post('/onboarding/complete', async (c) => {
  const user = c.get('user');
  const parsed = onboardingSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Please review your setup details and try again.');
  }

  if (!isValidTimezone(parsed.data.timezone)) {
    return jsonError(c, 400, 'invalid_timezone', 'Unknown timezone.');
  }

  const now = new Date().toISOString();
  const today = getLocalDateParts(parsed.data.timezone);
  const accountIdByName = new Map<string, string>();
  const statements: D1PreparedStatement[] = [];

  for (const account of parsed.data.accounts) {
    const id = crypto.randomUUID();
    const name = normalizeName(account.name);
    accountIdByName.set(name.toLowerCase(), id);
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO accounts (id, user_id, name, type, balance_minor, is_savings_target, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, name) DO UPDATE SET
           type = excluded.type,
           balance_minor = excluded.balance_minor,
           is_savings_target = excluded.is_savings_target`
      ).bind(id, user.id, name, account.type, account.balanceMinor, account.isSavingsTarget ? 1 : 0, now)
    );
  }

  if (statements.length > 0) {
    await c.env.DB.batch(statements);
  }

  const savedAccounts = await listAccounts(c.env.DB, user.id);
  for (const account of savedAccounts) {
    accountIdByName.set(account.name.toLowerCase(), account.id);
  }

  const defaultSpendingAccountId =
    savedAccounts.find((account) => account.type === 'checking')?.id ?? savedAccounts[0]?.id ?? null;

  for (const income of parsed.data.incomes) {
    const targetAccountId = income.accountName
      ? (accountIdByName.get(normalizeName(income.accountName).toLowerCase()) ?? defaultSpendingAccountId)
      : defaultSpendingAccountId;

    const splitJson =
      income.splits && income.splits.length > 0
        ? JSON.stringify(
            income.splits.map((split) => ({
              accountId: accountIdByName.get(normalizeName(split.accountName).toLowerCase()) ?? defaultSpendingAccountId,
              accountName: normalizeName(split.accountName),
              amountMinor: split.amountMinor
            }))
          )
        : null;

    await createRecurringRule(c.env.DB, user.id, {
      accountId: targetAccountId,
      type: 'income',
      name: income.name,
      amountMinor: income.amountMinor,
      frequency: income.frequency,
      dayOfMonth: income.dayOfMonth,
      splitJson
    });
  }

  for (const budgetInput of parsed.data.budgets) {
    const childTotal = (budgetInput.children ?? []).reduce((sum, child) => sum + child.monthlyLimitMinor, 0);
    const parentLimit = budgetInput.monthlyLimitMinor > 0 ? budgetInput.monthlyLimitMinor : childTotal;

    const existingMonthBudgets = await listBudgetsForMonth(c.env.DB, user.id, today.month);
    const existingParent = existingMonthBudgets.find(
      (item) => item.name.toLowerCase() === normalizeName(budgetInput.name).toLowerCase()
    );

    const parent =
      existingParent ??
      (await createBudget(c.env.DB, user.id, {
        month: today.month,
        name: budgetInput.name,
        kind: budgetInput.kind,
        monthlyLimitMinor: parentLimit
      }));

    for (const child of budgetInput.children ?? []) {
      const exists = existingMonthBudgets.some(
        (item) => item.name.toLowerCase() === normalizeName(child.name).toLowerCase()
      );
      if (!exists) {
        await createBudget(c.env.DB, user.id, {
          month: today.month,
          name: child.name,
          parentId: parent.id,
          kind: budgetInput.kind,
          monthlyLimitMinor: child.monthlyLimitMinor
        });
      }
    }

    if (budgetInput.kind === 'fixed' && parentLimit > 0) {
      const ruleAccountId = budgetInput.accountName
        ? (accountIdByName.get(normalizeName(budgetInput.accountName).toLowerCase()) ?? defaultSpendingAccountId)
        : defaultSpendingAccountId;

      await createRecurringRule(c.env.DB, user.id, {
        accountId: ruleAccountId,
        budgetId: parent.id,
        type: 'expense',
        name: budgetInput.name,
        amountMinor: parentLimit,
        frequency: 'monthly',
        dayOfMonth: budgetInput.dayOfMonth ?? 1
      });
    }
  }

  await upsertPersona(c.env.DB, user.id, parsed.data.persona);
  const updatedUser = await updateUserSettings(c.env.DB, user.id, {
    currency: parsed.data.currency,
    timezone: parsed.data.timezone,
    onboardedAt: now
  });

  return c.json({ ok: true, user: updatedUser });
});

planRoutes.post('/plan/rollover', async (c) => {
  const user = c.get('user');
  const parsed = rolloverSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Invalid rollover request.');
  }

  const toMonth = parsed.data.toMonth ?? getLocalDateParts(user.timezone).month;
  const fromMonth = parsed.data.fromMonth ?? getPreviousMonth(toMonth);
  const copiedCount = await copyBudgetsToMonth(c.env.DB, user.id, fromMonth, toMonth);

  return c.json({ ok: true, fromMonth, toMonth, copiedCount });
});
