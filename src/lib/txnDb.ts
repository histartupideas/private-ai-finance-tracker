export interface TransactionRow {
  id: string;
  user_id: string;
  account_id: string | null;
  budget_id: string | null;
  type: 'income' | 'expense' | 'transfer';
  amount_minor: number;
  merchant: string;
  note: string;
  txn_date: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface TransactionView extends TransactionRow {
  account_name: string | null;
  budget_name: string | null;
}

export interface AuditRow {
  id: string;
  user_id: string;
  txn_id: string;
  action: 'add' | 'update' | 'delete';
  before_json: string | null;
  undone_at: string | null;
  created_at: string;
}

function balanceDelta(type: TransactionRow['type'], amountMinor: number): number {
  if (type === 'income') {
    return amountMinor;
  }
  if (type === 'expense') {
    return -amountMinor;
  }
  return 0;
}

export async function getTransaction(
  db: D1Database,
  userId: string,
  txnId: string,
  includeDeleted = false
): Promise<TransactionRow | null> {
  const clause = includeDeleted ? '' : 'AND deleted_at IS NULL';
  return db
    .prepare(`SELECT * FROM transactions WHERE id = ? AND user_id = ? ${clause}`)
    .bind(txnId, userId)
    .first<TransactionRow>();
}

export async function searchTransactions(
  db: D1Database,
  userId: string,
  filters: { month?: string; budgetId?: string; accountId?: string; type?: string; query?: string; limit?: number }
): Promise<TransactionView[]> {
  const conditions: string[] = ['t.user_id = ?', 't.deleted_at IS NULL'];
  const values: unknown[] = [userId];

  if (filters.month) {
    conditions.push('t.txn_date LIKE ?');
    values.push(`${filters.month}%`);
  }
  if (filters.budgetId) {
    conditions.push('t.budget_id = ?');
    values.push(filters.budgetId);
  }
  if (filters.accountId) {
    conditions.push('t.account_id = ?');
    values.push(filters.accountId);
  }
  if (filters.type) {
    conditions.push('t.type = ?');
    values.push(filters.type);
  }
  if (filters.query && filters.query.trim()) {
    const like = `%${filters.query.trim().toLowerCase()}%`;
    conditions.push('(LOWER(t.merchant) LIKE ? OR LOWER(t.note) LIKE ? OR LOWER(COALESCE(b.name, \'\')) LIKE ?)');
    values.push(like, like, like);
  }

  const rawLimit = Number(filters.limit ?? 50);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50;
  values.push(limit);

  const result = await db
    .prepare(
      `SELECT t.*, a.name AS account_name, b.name AS budget_name
       FROM transactions t
       LEFT JOIN accounts a ON a.id = t.account_id AND a.user_id = t.user_id
       LEFT JOIN budgets b ON b.id = t.budget_id AND b.user_id = t.user_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY t.txn_date DESC, t.created_at DESC, t.rowid DESC
       LIMIT ?`
    )
    .bind(...values)
    .all<TransactionView>();

  return result.results;
}

export async function addTransaction(
  db: D1Database,
  userId: string,
  input: {
    accountId: string | null;
    budgetId: string | null;
    type: TransactionRow['type'];
    amountMinor: number;
    merchant: string;
    note: string;
    txnDate: string;
  }
): Promise<TransactionRow> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO transactions
          (id, user_id, account_id, budget_id, type, amount_minor, merchant, note, txn_date, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
      )
      .bind(
        id,
        userId,
        input.accountId,
        input.budgetId,
        input.type,
        input.amountMinor,
        input.merchant.trim(),
        input.note.trim(),
        input.txnDate,
        now,
        now
      ),
    db
      .prepare('INSERT INTO audit_log (id, user_id, txn_id, action, before_json, undone_at, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?)')
      .bind(crypto.randomUUID(), userId, id, 'add', now)
  ];

  const delta = balanceDelta(input.type, input.amountMinor);
  if (input.accountId && delta !== 0) {
    statements.push(
      db
        .prepare('UPDATE accounts SET balance_minor = balance_minor + ? WHERE id = ? AND user_id = ?')
        .bind(delta, input.accountId, userId)
    );
  }

  await db.batch(statements);

  return {
    id,
    user_id: userId,
    account_id: input.accountId,
    budget_id: input.budgetId,
    type: input.type,
    amount_minor: input.amountMinor,
    merchant: input.merchant.trim(),
    note: input.note.trim(),
    txn_date: input.txnDate,
    created_at: now,
    updated_at: now,
    deleted_at: null
  };
}

export async function updateTransaction(
  db: D1Database,
  userId: string,
  txnId: string,
  changes: {
    accountId?: string | null;
    budgetId?: string | null;
    type?: TransactionRow['type'];
    amountMinor?: number;
    merchant?: string;
    note?: string;
    txnDate?: string;
  }
): Promise<TransactionRow | null> {
  const before = await getTransaction(db, userId, txnId);
  if (!before) {
    return null;
  }

  const nextAccountId = changes.accountId !== undefined ? changes.accountId : before.account_id;
  const nextBudgetId = changes.budgetId !== undefined ? changes.budgetId : before.budget_id;
  const nextType = changes.type ?? before.type;
  const nextAmount = changes.amountMinor ?? before.amount_minor;
  const nextMerchant = changes.merchant !== undefined ? changes.merchant.trim() : before.merchant;
  const nextNote = changes.note !== undefined ? changes.note.trim() : before.note;
  const nextDate = changes.txnDate ?? before.txn_date;
  const now = new Date().toISOString();

  const statements: D1PreparedStatement[] = [
    db
      .prepare('INSERT INTO audit_log (id, user_id, txn_id, action, before_json, undone_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)')
      .bind(crypto.randomUUID(), userId, txnId, 'update', JSON.stringify(before), now),
    db
      .prepare(
        `UPDATE transactions
         SET account_id = ?, budget_id = ?, type = ?, amount_minor = ?, merchant = ?, note = ?, txn_date = ?, updated_at = ?
         WHERE id = ? AND user_id = ? AND deleted_at IS NULL`
      )
      .bind(nextAccountId, nextBudgetId, nextType, nextAmount, nextMerchant, nextNote, nextDate, now, txnId, userId)
  ];

  const oldDelta = balanceDelta(before.type, before.amount_minor);
  const newDelta = balanceDelta(nextType, nextAmount);

  if (before.account_id === nextAccountId) {
    const diff = newDelta - oldDelta;
    if (nextAccountId && diff !== 0) {
      statements.push(
        db
          .prepare('UPDATE accounts SET balance_minor = balance_minor + ? WHERE id = ? AND user_id = ?')
          .bind(diff, nextAccountId, userId)
      );
    }
  } else {
    if (before.account_id && oldDelta !== 0) {
      statements.push(
        db
          .prepare('UPDATE accounts SET balance_minor = balance_minor - ? WHERE id = ? AND user_id = ?')
          .bind(oldDelta, before.account_id, userId)
      );
    }
    if (nextAccountId && newDelta !== 0) {
      statements.push(
        db
          .prepare('UPDATE accounts SET balance_minor = balance_minor + ? WHERE id = ? AND user_id = ?')
          .bind(newDelta, nextAccountId, userId)
      );
    }
  }

  await db.batch(statements);
  return getTransaction(db, userId, txnId);
}

export async function softDeleteTransaction(db: D1Database, userId: string, txnId: string): Promise<TransactionRow | null> {
  const before = await getTransaction(db, userId, txnId);
  if (!before) {
    return null;
  }

  const now = new Date().toISOString();
  const statements: D1PreparedStatement[] = [
    db
      .prepare('INSERT INTO audit_log (id, user_id, txn_id, action, before_json, undone_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)')
      .bind(crypto.randomUUID(), userId, txnId, 'delete', JSON.stringify(before), now),
    db
      .prepare('UPDATE transactions SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
      .bind(now, now, txnId, userId)
  ];

  const oldDelta = balanceDelta(before.type, before.amount_minor);
  if (before.account_id && oldDelta !== 0) {
    statements.push(
      db
        .prepare('UPDATE accounts SET balance_minor = balance_minor - ? WHERE id = ? AND user_id = ?')
        .bind(oldDelta, before.account_id, userId)
    );
  }

  await db.batch(statements);
  return before;
}

export async function undoLastChange(db: D1Database, userId: string): Promise<{ action: string; txnId: string } | null> {
  const entry = await db
    .prepare(
      'SELECT * FROM audit_log WHERE user_id = ? AND undone_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1'
    )
    .bind(userId)
    .first<AuditRow>();

  if (!entry) {
    return null;
  }

  const now = new Date().toISOString();
  const statements: D1PreparedStatement[] = [
    db.prepare('UPDATE audit_log SET undone_at = ? WHERE id = ? AND user_id = ?').bind(now, entry.id, userId)
  ];

  if (entry.action === 'add') {
    const current = await getTransaction(db, userId, entry.txn_id);
    if (current) {
      statements.push(
        db
          .prepare('UPDATE transactions SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?')
          .bind(now, now, current.id, userId)
      );
      const delta = balanceDelta(current.type, current.amount_minor);
      if (current.account_id && delta !== 0) {
        statements.push(
          db
            .prepare('UPDATE accounts SET balance_minor = balance_minor - ? WHERE id = ? AND user_id = ?')
            .bind(delta, current.account_id, userId)
        );
      }
    }
  } else if (entry.action === 'delete' && entry.before_json) {
    const before = JSON.parse(entry.before_json) as TransactionRow;
    statements.push(
      db
        .prepare('UPDATE transactions SET deleted_at = NULL, updated_at = ? WHERE id = ? AND user_id = ?')
        .bind(now, before.id, userId)
    );
    const delta = balanceDelta(before.type, before.amount_minor);
    if (before.account_id && delta !== 0) {
      statements.push(
        db
          .prepare('UPDATE accounts SET balance_minor = balance_minor + ? WHERE id = ? AND user_id = ?')
          .bind(delta, before.account_id, userId)
      );
    }
  } else if (entry.action === 'update' && entry.before_json) {
    const before = JSON.parse(entry.before_json) as TransactionRow;
    const current = await getTransaction(db, userId, before.id);
    statements.push(
      db
        .prepare(
          `UPDATE transactions
           SET account_id = ?, budget_id = ?, type = ?, amount_minor = ?, merchant = ?, note = ?, txn_date = ?, updated_at = ?
           WHERE id = ? AND user_id = ?`
        )
        .bind(
          before.account_id,
          before.budget_id,
          before.type,
          before.amount_minor,
          before.merchant,
          before.note,
          before.txn_date,
          now,
          before.id,
          userId
        )
    );

    if (current) {
      const currentDelta = balanceDelta(current.type, current.amount_minor);
      const beforeDelta = balanceDelta(before.type, before.amount_minor);
      if (current.account_id === before.account_id) {
        const diff = beforeDelta - currentDelta;
        if (before.account_id && diff !== 0) {
          statements.push(
            db
              .prepare('UPDATE accounts SET balance_minor = balance_minor + ? WHERE id = ? AND user_id = ?')
              .bind(diff, before.account_id, userId)
          );
        }
      } else {
        if (current.account_id && currentDelta !== 0) {
          statements.push(
            db
              .prepare('UPDATE accounts SET balance_minor = balance_minor - ? WHERE id = ? AND user_id = ?')
              .bind(currentDelta, current.account_id, userId)
          );
        }
        if (before.account_id && beforeDelta !== 0) {
          statements.push(
            db
              .prepare('UPDATE accounts SET balance_minor = balance_minor + ? WHERE id = ? AND user_id = ?')
              .bind(beforeDelta, before.account_id, userId)
          );
        }
      }
    }
  }

  await db.batch(statements);
  return { action: entry.action, txnId: entry.txn_id };
}
