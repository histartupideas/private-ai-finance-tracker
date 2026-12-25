import type { LocalDateParts } from './format';
import { addTransaction } from './txnDb';

export interface PendingCheckinView {
  id: string;
  rule_id: string;
  due_date: string;
  expected_amount_minor: number;
  status: 'pending' | 'confirmed' | 'skipped';
  rule_name: string;
  rule_type: 'income' | 'expense';
  account_id: string | null;
  account_name: string | null;
  budget_id: string | null;
  budget_name: string | null;
  split_json: string | null;
}

export async function ensureDueCheckinsForMonth(
  db: D1Database,
  userId: string,
  today: LocalDateParts
): Promise<void> {
  const rulesResult = await db
    .prepare('SELECT id, amount_minor, day_of_month FROM recurring_rules WHERE user_id = ? AND active = 1 AND frequency = ?')
    .bind(userId, 'monthly')
    .all<{ id: string; amount_minor: number; day_of_month: number | null }>();

  const now = new Date().toISOString();
  const statements: D1PreparedStatement[] = [];

  for (const rule of rulesResult.results) {
    const targetDay = Math.min(rule.day_of_month ?? 1, today.daysInMonth);
    if (targetDay <= today.day) {
      const dueDate = `${today.month}-${String(targetDay).padStart(2, '0')}`;
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO due_checkins
              (id, user_id, rule_id, due_date, expected_amount_minor, status, resolved_at, created_at)
             VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?)`
          )
          .bind(crypto.randomUUID(), userId, rule.id, dueDate, rule.amount_minor, now)
      );
    }
  }

  if (statements.length > 0) {
    await db.batch(statements);
  }
}

export async function listPendingCheckins(db: D1Database, userId: string): Promise<PendingCheckinView[]> {
  const result = await db
    .prepare(
      `SELECT
         c.id,
         c.rule_id,
         c.due_date,
         c.expected_amount_minor,
         c.status,
         r.name AS rule_name,
         r.type AS rule_type,
         r.account_id,
         a.name AS account_name,
         r.budget_id,
         b.name AS budget_name,
         r.split_json
       FROM due_checkins c
       JOIN recurring_rules r ON r.id = c.rule_id AND r.user_id = c.user_id
       LEFT JOIN accounts a ON a.id = r.account_id AND a.user_id = c.user_id
       LEFT JOIN budgets b ON b.id = r.budget_id AND b.user_id = c.user_id
       WHERE c.user_id = ? AND c.status = 'pending'
       ORDER BY c.due_date ASC, r.type DESC, r.name ASC`
    )
    .bind(userId)
    .all<PendingCheckinView>();

  return result.results;
}

export async function confirmCheckin(
  db: D1Database,
  userId: string,
  checkinId: string,
  overrideAmountMinor?: number
): Promise<PendingCheckinView | null> {
  const row = await db
    .prepare(
      `SELECT
         c.id,
         c.rule_id,
         c.due_date,
         c.expected_amount_minor,
         c.status,
         r.name AS rule_name,
         r.type AS rule_type,
         r.account_id,
         a.name AS account_name,
         r.budget_id,
         b.name AS budget_name,
         r.split_json
       FROM due_checkins c
       JOIN recurring_rules r ON r.id = c.rule_id AND r.user_id = c.user_id
       LEFT JOIN accounts a ON a.id = r.account_id AND a.user_id = c.user_id
       LEFT JOIN budgets b ON b.id = r.budget_id AND b.user_id = c.user_id
       WHERE c.id = ? AND c.user_id = ? AND c.status = 'pending'`
    )
    .bind(checkinId, userId)
    .first<PendingCheckinView>();

  if (!row) {
    return null;
  }

  const updated = await db
    .prepare(
      `UPDATE due_checkins
       SET status = 'confirmed', resolved_at = ?
       WHERE id = ? AND user_id = ? AND status = 'pending'
       RETURNING id`
    )
    .bind(new Date().toISOString(), checkinId, userId)
    .first<{ id: string }>();

  if (!updated) {
    return null;
  }

  const finalAmount = overrideAmountMinor && overrideAmountMinor > 0 ? overrideAmountMinor : row.expected_amount_minor;
  const splits = row.split_json
    ? (JSON.parse(row.split_json) as Array<{ accountId: string | null; amountMinor: number }>)
    : [];

  if (row.rule_type === 'income' && splits.length > 0 && !overrideAmountMinor) {
    for (const split of splits) {
      await addTransaction(db, userId, {
        accountId: split.accountId ?? row.account_id,
        budgetId: null,
        type: 'income',
        amountMinor: split.amountMinor,
        merchant: row.rule_name,
        note: 'Confirmed recurring deposit',
        txnDate: row.due_date
      });
    }
  } else {
    await addTransaction(db, userId, {
      accountId: row.account_id,
      budgetId: row.budget_id,
      type: row.rule_type,
      amountMinor: finalAmount,
      merchant: row.rule_name,
      note: row.rule_type === 'income' ? 'Confirmed recurring deposit' : 'Confirmed recurring charge',
      txnDate: row.due_date
    });
  }

  return row;
}

export async function skipCheckin(db: D1Database, userId: string, checkinId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `UPDATE due_checkins
       SET status = 'skipped', resolved_at = ?
       WHERE id = ? AND user_id = ? AND status = 'pending'
       RETURNING id`
    )
    .bind(new Date().toISOString(), checkinId, userId)
    .first<{ id: string }>();

  return Boolean(row);
}
