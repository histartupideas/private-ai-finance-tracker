import { getLocalDateParts } from './format';
import { listAccounts, listBudgetsForMonth, listRecurringRules } from './planDb';

export interface BudgetSummaryItem {
  id: string;
  name: string;
  kind: 'fixed' | 'variable' | 'saving';
  limitMinor: number;
  spentMinor: number;
  remainingMinor: number;
  percentUsed: number;
  children: Array<{
    id: string;
    name: string;
    limitMinor: number;
    spentMinor: number;
  }>;
}

export interface MonthlySummary {
  month: string;
  daysLeftInMonth: number;
  totalIncomeMinor: number;
  totalExpenseMinor: number;
  netMinor: number;
  fixedSpentMinor: number;
  variableSpentMinor: number;
  upcomingIncomeMinor: number;
  upcomingFixedMinor: number;
  projectedSavingsMinor: number;
  savingsTargetAccountName: string | null;
  accounts: Array<{
    id: string;
    name: string;
    type: string;
    balanceMinor: number;
    isSavingsTarget: boolean;
  }>;
  budgets: BudgetSummaryItem[];
}

export interface AffordabilityResult {
  canAfford: boolean;
  amountMinor: number;
  categoryName: string | null;
  remainingBeforeMinor: number;
  remainingAfterMinor: number;
  daysLeftInMonth: number;
  dailyPaceAfterMinor: number;
  upcomingFixedMinor: number;
  projectedSavingsAfterMinor: number;
}

export async function getMonthlySummary(
  db: D1Database,
  userId: string,
  month: string,
  timezone: string
): Promise<MonthlySummary> {
  const today = getLocalDateParts(timezone);
  const [accounts, budgets, rules, totalsRow, spendByBudgetResult, pendingCheckinsResult] = await Promise.all([
    listAccounts(db, userId),
    listBudgetsForMonth(db, userId, month),
    listRecurringRules(db, userId),
    db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN type = 'income' THEN amount_minor ELSE 0 END), 0) AS total_income,
           COALESCE(SUM(CASE WHEN type = 'expense' THEN amount_minor ELSE 0 END), 0) AS total_expense
         FROM transactions
         WHERE user_id = ? AND deleted_at IS NULL AND txn_date LIKE ?`
      )
      .bind(userId, `${month}%`)
      .first<{ total_income: number; total_expense: number }>(),
    db
      .prepare(
        `SELECT budget_id, COALESCE(SUM(amount_minor), 0) AS spent
         FROM transactions
         WHERE user_id = ? AND deleted_at IS NULL AND type = 'expense' AND txn_date LIKE ? AND budget_id IS NOT NULL
         GROUP BY budget_id`
      )
      .bind(userId, `${month}%`)
      .all<{ budget_id: string; spent: number }>(),
    db
      .prepare(
        `SELECT r.type, r.amount_minor
         FROM due_checkins c
         JOIN recurring_rules r ON r.id = c.rule_id AND r.user_id = c.user_id
         WHERE c.user_id = ? AND c.status = 'pending' AND c.due_date LIKE ?`
      )
      .bind(userId, `${month}%`)
      .all<{ type: 'income' | 'expense'; amount_minor: number }>()
  ]);

  const spentMap = new Map<string, number>();
  for (const row of spendByBudgetResult.results) {
    spentMap.set(row.budget_id, row.spent);
  }

  const parents = budgets.filter((b) => !b.parent_id);
  const childrenByParent = new Map<string, typeof budgets>();
  for (const budget of budgets) {
    if (budget.parent_id) {
      const list = childrenByParent.get(budget.parent_id) ?? [];
      list.push(budget);
      childrenByParent.set(budget.parent_id, list);
    }
  }

  let fixedSpentMinor = 0;
  let variableSpentMinor = 0;
  let remainingVariableBudgetMinor = 0;

  const budgetSummaries: BudgetSummaryItem[] = parents.map((parent) => {
    const childRows = childrenByParent.get(parent.id) ?? [];
    const childSummaries = childRows.map((child) => ({
      id: child.id,
      name: child.name,
      limitMinor: child.monthly_limit_minor,
      spentMinor: spentMap.get(child.id) ?? 0
    }));

    const childSpentTotal = childSummaries.reduce((sum, child) => sum + child.spentMinor, 0);
    const spentMinor = (spentMap.get(parent.id) ?? 0) + childSpentTotal;
    const remainingMinor = parent.monthly_limit_minor - spentMinor;
    const percentUsed =
      parent.monthly_limit_minor > 0 ? Math.min(Math.round((spentMinor / parent.monthly_limit_minor) * 100), 999) : 0;

    if (parent.kind === 'fixed') {
      fixedSpentMinor += spentMinor;
    } else if (parent.kind === 'variable') {
      variableSpentMinor += spentMinor;
      remainingVariableBudgetMinor += Math.max(remainingMinor, 0);
    }

    return {
      id: parent.id,
      name: parent.name,
      kind: parent.kind,
      limitMinor: parent.monthly_limit_minor,
      spentMinor,
      remainingMinor,
      percentUsed,
      children: childSummaries
    };
  });

  let upcomingIncomeMinor = 0;
  let upcomingFixedMinor = 0;
  for (const pending of pendingCheckinsResult.results) {
    if (pending.type === 'income') {
      upcomingIncomeMinor += pending.amount_minor;
    } else {
      upcomingFixedMinor += pending.amount_minor;
    }
  }

  if (month === today.month) {
    for (const rule of rules) {
      if (!rule.active || rule.frequency !== 'monthly') continue;
      const targetDay = Math.min(rule.day_of_month ?? 1, today.daysInMonth);
      if (targetDay > today.day) {
        if (rule.type === 'income') {
          upcomingIncomeMinor += rule.amount_minor;
        } else {
          upcomingFixedMinor += rule.amount_minor;
        }
      }
    }
  }

  const totalIncomeMinor = totalsRow?.total_income ?? 0;
  const totalExpenseMinor = totalsRow?.total_expense ?? 0;
  const netMinor = totalIncomeMinor - totalExpenseMinor;
  const projectedSavingsMinor =
    netMinor + upcomingIncomeMinor - upcomingFixedMinor - remainingVariableBudgetMinor;
  const savingsTarget = accounts.find((account) => account.is_savings_target === 1) ?? null;

  return {
    month,
    daysLeftInMonth: month === today.month ? today.daysLeftInMonth : 0,
    totalIncomeMinor,
    totalExpenseMinor,
    netMinor,
    fixedSpentMinor,
    variableSpentMinor,
    upcomingIncomeMinor,
    upcomingFixedMinor,
    projectedSavingsMinor,
    savingsTargetAccountName: savingsTarget?.name ?? null,
    accounts: accounts.map((a) => ({
      id: a.id,
      name: a.name,
      type: a.type,
      balanceMinor: a.balance_minor,
      isSavingsTarget: a.is_savings_target === 1
    })),
    budgets: budgetSummaries
  };
}

export async function checkAffordability(
  db: D1Database,
  userId: string,
  input: { amountMinor: number; budgetName?: string | null; month: string; timezone: string }
): Promise<AffordabilityResult> {
  const summary = await getMonthlySummary(db, userId, input.month, input.timezone);
  const query = input.budgetName?.trim().toLowerCase() ?? '';

  let matchedBudget: BudgetSummaryItem | undefined;
  if (query) {
    matchedBudget = summary.budgets.find(
      (budget) =>
        budget.name.toLowerCase() === query ||
        budget.name.toLowerCase().includes(query) ||
        budget.children.some((child) => child.name.toLowerCase().includes(query))
    );
  }

  if (!matchedBudget) {
    matchedBudget =
      summary.budgets.find((budget) => budget.name.toLowerCase().includes('personal')) ??
      summary.budgets.find((budget) => budget.kind === 'variable');
  }

  const remainingBeforeMinor = matchedBudget ? matchedBudget.remainingMinor : summary.projectedSavingsMinor;
  const remainingAfterMinor = remainingBeforeMinor - input.amountMinor;
  const daysLeft = Math.max(summary.daysLeftInMonth, 1);
  const dailyPaceAfterMinor = Math.floor(Math.max(remainingAfterMinor, 0) / daysLeft);
  const projectedSavingsAfterMinor = matchedBudget
    ? summary.projectedSavingsMinor - Math.max(input.amountMinor - Math.max(matchedBudget.remainingMinor, 0), 0)
    : summary.projectedSavingsMinor - input.amountMinor;

  return {
    canAfford: remainingAfterMinor >= 0,
    amountMinor: input.amountMinor,
    categoryName: matchedBudget?.name ?? null,
    remainingBeforeMinor,
    remainingAfterMinor,
    daysLeftInMonth: summary.daysLeftInMonth,
    dailyPaceAfterMinor,
    upcomingFixedMinor: summary.upcomingFixedMinor,
    projectedSavingsAfterMinor
  };
}
