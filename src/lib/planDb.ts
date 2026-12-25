import type { UserRow } from '../types';
import { normalizeName } from './format';

export interface PersonaRow {
  user_id: string;
  tone: string;
  style_notes: string;
  goals: string;
  habits: string;
  updated_at: string;
}

export interface AccountRow {
  id: string;
  user_id: string;
  name: string;
  type: 'checking' | 'savings' | 'card' | 'cash' | 'wallet';
  balance_minor: number;
  is_savings_target: number;
  created_at: string;
}

export interface BudgetRow {
  id: string;
  user_id: string;
  month: string;
  name: string;
  parent_id: string | null;
  kind: 'fixed' | 'variable' | 'saving';
  monthly_limit_minor: number;
  created_at: string;
}

export interface RecurringRuleRow {
  id: string;
  user_id: string;
  account_id: string | null;
  budget_id: string | null;
  type: 'income' | 'expense';
  name: string;
  amount_minor: number;
  frequency: 'monthly' | 'biweekly' | 'weekly';
  day_of_month: number | null;
  split_json: string | null;
  active: number;
  created_at: string;
}

export async function updateUserSettings(
  db: D1Database,
  userId: string,
  changes: { currency?: string; timezone?: string; onboardedAt?: string }
): Promise<UserRow | null> {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (changes.currency !== undefined) {
    fields.push('currency = ?');
    values.push(changes.currency.toUpperCase());
  }
  if (changes.timezone !== undefined) {
    fields.push('timezone = ?');
    values.push(changes.timezone);
  }
  if (changes.onboardedAt !== undefined) {
    fields.push('onboarded_at = ?');
    values.push(changes.onboardedAt);
  }

  if (fields.length > 0) {
    values.push(userId);
    await db.prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`).bind(...values).run();
  }

  return db
    .prepare('SELECT id, email, currency, timezone, onboarded_at, created_at FROM users WHERE id = ?')
    .bind(userId)
    .first<UserRow>();
}

export async function getPersona(db: D1Database, userId: string): Promise<PersonaRow> {
  const row = await db.prepare('SELECT * FROM persona WHERE user_id = ?').bind(userId).first<PersonaRow>();
  if (row) {
    return row;
  }
  return {
    user_id: userId,
    tone: 'supportive',
    style_notes: 'gently restrictive like a caring parent, not too strict',
    goals: '',
    habits: '',
    updated_at: new Date().toISOString()
  };
}

export async function upsertPersona(
  db: D1Database,
  userId: string,
  input: { tone: string; styleNotes: string; goals: string; habits: string }
): Promise<PersonaRow> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO persona (user_id, tone, style_notes, goals, habits, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         tone = excluded.tone,
         style_notes = excluded.style_notes,
         goals = excluded.goals,
         habits = excluded.habits,
         updated_at = excluded.updated_at`
    )
    .bind(userId, input.tone.trim(), input.styleNotes.trim(), input.goals.trim(), input.habits.trim(), now)
    .run();

  return {
    user_id: userId,
    tone: input.tone.trim(),
    style_notes: input.styleNotes.trim(),
    goals: input.goals.trim(),
    habits: input.habits.trim(),
    updated_at: now
  };
}

export async function listAccounts(db: D1Database, userId: string): Promise<AccountRow[]> {
  const result = await db
    .prepare('SELECT * FROM accounts WHERE user_id = ? ORDER BY is_savings_target ASC, created_at ASC')
    .bind(userId)
    .all<AccountRow>();
  return result.results;
}

export async function createAccount(
  db: D1Database,
  userId: string,
  input: {
    name: string;
    type: AccountRow['type'];
    balanceMinor: number;
    isSavingsTarget?: boolean;
  }
): Promise<AccountRow> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const name = normalizeName(input.name);
  const isSavingsTarget = input.isSavingsTarget ? 1 : 0;

  if (isSavingsTarget) {
    await db.prepare('UPDATE accounts SET is_savings_target = 0 WHERE user_id = ?').bind(userId).run();
  }

  await db
    .prepare(
      `INSERT INTO accounts (id, user_id, name, type, balance_minor, is_savings_target, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, userId, name, input.type, input.balanceMinor, isSavingsTarget, now)
    .run();

  return {
    id,
    user_id: userId,
    name,
    type: input.type,
    balance_minor: input.balanceMinor,
    is_savings_target: isSavingsTarget,
    created_at: now
  };
}

export async function updateAccount(
  db: D1Database,
  userId: string,
  accountId: string,
  changes: {
    name?: string;
    type?: AccountRow['type'];
    balanceMinor?: number;
    isSavingsTarget?: boolean;
  }
): Promise<AccountRow | null> {
  if (changes.isSavingsTarget) {
    await db.prepare('UPDATE accounts SET is_savings_target = 0 WHERE user_id = ?').bind(userId).run();
  }

  const fields: string[] = [];
  const values: unknown[] = [];

  if (changes.name !== undefined) {
    fields.push('name = ?');
    values.push(normalizeName(changes.name));
  }
  if (changes.type !== undefined) {
    fields.push('type = ?');
    values.push(changes.type);
  }
  if (changes.balanceMinor !== undefined) {
    fields.push('balance_minor = ?');
    values.push(changes.balanceMinor);
  }
  if (changes.isSavingsTarget !== undefined) {
    fields.push('is_savings_target = ?');
    values.push(changes.isSavingsTarget ? 1 : 0);
  }

  if (fields.length > 0) {
    values.push(accountId, userId);
    await db.prepare(`UPDATE accounts SET ${fields.join(', ')} WHERE id = ? AND user_id = ?`).bind(...values).run();
  }

  return db
    .prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?')
    .bind(accountId, userId)
    .first<AccountRow>();
}

export async function listBudgetsForMonth(db: D1Database, userId: string, month: string): Promise<BudgetRow[]> {
  const result = await db
    .prepare('SELECT * FROM budgets WHERE user_id = ? AND month = ? ORDER BY kind ASC, parent_id IS NOT NULL ASC, name ASC')
    .bind(userId, month)
    .all<BudgetRow>();
  return result.results;
}

export async function createBudget(
  db: D1Database,
  userId: string,
  input: {
    month: string;
    name: string;
    parentId?: string | null;
    kind: BudgetRow['kind'];
    monthlyLimitMinor: number;
  }
): Promise<BudgetRow> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const name = normalizeName(input.name);
  const parentId = input.parentId ?? null;

  await db
    .prepare(
      `INSERT INTO budgets (id, user_id, month, name, parent_id, kind, monthly_limit_minor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, userId, input.month, name, parentId, input.kind, input.monthlyLimitMinor, now)
    .run();

  return {
    id,
    user_id: userId,
    month: input.month,
    name,
    parent_id: parentId,
    kind: input.kind,
    monthly_limit_minor: input.monthlyLimitMinor,
    created_at: now
  };
}

export async function updateBudget(
  db: D1Database,
  userId: string,
  budgetId: string,
  changes: { name?: string; kind?: BudgetRow['kind']; monthlyLimitMinor?: number }
): Promise<BudgetRow | null> {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (changes.name !== undefined) {
    fields.push('name = ?');
    values.push(normalizeName(changes.name));
  }
  if (changes.kind !== undefined) {
    fields.push('kind = ?');
    values.push(changes.kind);
  }
  if (changes.monthlyLimitMinor !== undefined) {
    fields.push('monthly_limit_minor = ?');
    values.push(changes.monthlyLimitMinor);
  }

  if (fields.length > 0) {
    values.push(budgetId, userId);
    await db.prepare(`UPDATE budgets SET ${fields.join(', ')} WHERE id = ? AND user_id = ?`).bind(...values).run();
  }

  return db
    .prepare('SELECT * FROM budgets WHERE id = ? AND user_id = ?')
    .bind(budgetId, userId)
    .first<BudgetRow>();
}

export async function listRecurringRules(db: D1Database, userId: string): Promise<RecurringRuleRow[]> {
  const result = await db
    .prepare('SELECT * FROM recurring_rules WHERE user_id = ? ORDER BY type DESC, day_of_month ASC, name ASC')
    .bind(userId)
    .all<RecurringRuleRow>();
  return result.results;
}

export async function createRecurringRule(
  db: D1Database,
  userId: string,
  input: {
    accountId?: string | null;
    budgetId?: string | null;
    type: RecurringRuleRow['type'];
    name: string;
    amountMinor: number;
    frequency: RecurringRuleRow['frequency'];
    dayOfMonth?: number | null;
    splitJson?: string | null;
  }
): Promise<RecurringRuleRow> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const name = normalizeName(input.name);

  await db
    .prepare(
      `INSERT INTO recurring_rules
        (id, user_id, account_id, budget_id, type, name, amount_minor, frequency, day_of_month, split_json, active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
    )
    .bind(
      id,
      userId,
      input.accountId ?? null,
      input.budgetId ?? null,
      input.type,
      name,
      input.amountMinor,
      input.frequency,
      input.dayOfMonth ?? null,
      input.splitJson ?? null,
      now
    )
    .run();

  return {
    id,
    user_id: userId,
    account_id: input.accountId ?? null,
    budget_id: input.budgetId ?? null,
    type: input.type,
    name,
    amount_minor: input.amountMinor,
    frequency: input.frequency,
    day_of_month: input.dayOfMonth ?? null,
    split_json: input.splitJson ?? null,
    active: 1,
    created_at: now
  };
}

export async function setRecurringRuleActive(
  db: D1Database,
  userId: string,
  ruleId: string,
  active: boolean
): Promise<RecurringRuleRow | null> {
  await db
    .prepare('UPDATE recurring_rules SET active = ? WHERE id = ? AND user_id = ?')
    .bind(active ? 1 : 0, ruleId, userId)
    .run();

  return db
    .prepare('SELECT * FROM recurring_rules WHERE id = ? AND user_id = ?')
    .bind(ruleId, userId)
    .first<RecurringRuleRow>();
}

export async function copyBudgetsToMonth(
  db: D1Database,
  userId: string,
  fromMonth: string,
  toMonth: string
): Promise<number> {
  const existingTarget = await listBudgetsForMonth(db, userId, toMonth);
  if (existingTarget.length > 0) {
    return 0;
  }

  const source = await listBudgetsForMonth(db, userId, fromMonth);
  if (source.length === 0) {
    return 0;
  }

  const now = new Date().toISOString();
  const idMap = new Map<string, string>();
  const parents = source.filter((item) => !item.parent_id);
  const children = source.filter((item) => item.parent_id);
  const statements: D1PreparedStatement[] = [];

  for (const parent of parents) {
    const newId = crypto.randomUUID();
    idMap.set(parent.id, newId);
    statements.push(
      db
        .prepare(
          `INSERT INTO budgets (id, user_id, month, name, parent_id, kind, monthly_limit_minor, created_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`
        )
        .bind(newId, userId, toMonth, parent.name, parent.kind, parent.monthly_limit_minor, now)
    );
  }

  for (const child of children) {
    const newId = crypto.randomUUID();
    idMap.set(child.id, newId);
    const newParentId = child.parent_id ? (idMap.get(child.parent_id) ?? null) : null;
    statements.push(
      db
        .prepare(
          `INSERT INTO budgets (id, user_id, month, name, parent_id, kind, monthly_limit_minor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(newId, userId, toMonth, child.name, newParentId, child.kind, child.monthly_limit_minor, now)
    );
  }

  for (const [oldBudgetId, newBudgetId] of idMap.entries()) {
    statements.push(
      db
        .prepare('UPDATE recurring_rules SET budget_id = ? WHERE user_id = ? AND budget_id = ?')
        .bind(newBudgetId, userId, oldBudgetId)
    );
  }

  await db.batch(statements);
  return statements.length - idMap.size;
}
