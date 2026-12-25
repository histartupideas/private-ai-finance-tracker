import assert from 'node:assert/strict';
import test from 'node:test';
import { quickParse } from '../src/lib/ai.ts';
import { confirmCheckin, ensureDueCheckinsForMonth, listPendingCheckins, skipCheckin } from '../src/lib/checkinDb.ts';
import { createOwnerUser, getOrCreateUserByEmail } from '../src/lib/db.ts';
import { getLocalDateParts, getPreviousMonth } from '../src/lib/format.ts';
import { isSameOriginWrite } from '../src/lib/http.ts';
import { cancelPendingAction, consumePendingAction, createPendingAction } from '../src/lib/pendingDb.ts';
import { copyBudgetsToMonth, createAccount, createBudget, createRecurringRule, listBudgetsForMonth, listRecurringRules } from '../src/lib/planDb.ts';
import { checkAffordability, getMonthlySummary } from '../src/lib/summary.ts';
import { addTransaction, searchTransactions, softDeleteTransaction, undoLastChange, updateTransaction } from '../src/lib/txnDb.ts';
import { escapeCsvCell } from '../src/routes/tracker.ts';
import { createTestD1 } from './mockD1.ts';

test('user isolation prevents reading, editing, deleting, or confirming another user rows', async () => {
  const db = createTestD1();
  const alice = await getOrCreateUserByEmail(db, 'alice@example.com');
  const bob = await getOrCreateUserByEmail(db, 'bob@example.com');

  const aliceChecking = await createAccount(db, alice.id, {
    name: 'Checking',
    type: 'checking',
    balanceMinor: 500000
  });
  const aliceTxn = await addTransaction(db, alice.id, {
    accountId: aliceChecking.id,
    budgetId: null,
    type: 'expense',
    amountMinor: 2500,
    merchant: 'TodCoffee',
    note: 'latte',
    txnDate: '2026-12-20'
  });

  const bobSearch = await searchTransactions(db, bob.id, { query: 'TodCoffee' });
  assert.equal(bobSearch.length, 0);

  const bobUpdate = await updateTransaction(db, bob.id, aliceTxn.id, { amountMinor: 100 });
  assert.equal(bobUpdate, null);

  const bobDelete = await softDeleteTransaction(db, bob.id, aliceTxn.id);
  assert.equal(bobDelete, null);

  const pending = await createPendingAction(db, alice.id, 'delete_transaction', { txnId: aliceTxn.id });
  const bobConsume = await consumePendingAction(db, bob.id, pending.id);
  assert.equal(bobConsume, null);

  const aliceConsume = await consumePendingAction(db, alice.id, pending.id);
  assert.ok(aliceConsume);
  assert.equal(aliceConsume.id, pending.id);
});

test('pending confirmation executes strictly once and cancel works', async () => {
  const db = createTestD1();
  const user = await createOwnerUser(db);
  const pending = await createPendingAction(db, user.id, 'update_transaction', { txnId: 't1', amountMinor: 30000 });

  const first = await consumePendingAction(db, user.id, pending.id);
  const second = await consumePendingAction(db, user.id, pending.id);
  assert.ok(first);
  assert.equal(second, null);

  const cancelled = await createPendingAction(db, user.id, 'delete_transaction', { txnId: 't2' });
  assert.equal(await cancelPendingAction(db, user.id, cancelled.id), true);
  assert.equal(await consumePendingAction(db, user.id, cancelled.id), null);
});

test('full finance flow: onboarding plan, coffee spend, shoe affordability, sub-categories, and undo', async () => {
  const db = createTestD1();
  const user = await createOwnerUser(db);

  const checking = await createAccount(db, user.id, {
    name: 'Checking',
    type: 'checking',
    balanceMinor: 0
  });
  await createAccount(db, user.id, {
    name: 'Savings',
    type: 'savings',
    balanceMinor: 0,
    isSavingsTarget: true
  });

  const utilities = await createBudget(db, user.id, {
    month: '2026-12',
    name: 'Utilities',
    kind: 'fixed',
    monthlyLimitMinor: 10000
  });
  const electricity = await createBudget(db, user.id, {
    month: '2026-12',
    name: 'Electricity',
    parentId: utilities.id,
    kind: 'fixed',
    monthlyLimitMinor: 2500
  });
  const personal = await createBudget(db, user.id, {
    month: '2026-12',
    name: 'Personal',
    kind: 'variable',
    monthlyLimitMinor: 30000
  });

  await addTransaction(db, user.id, {
    accountId: checking.id,
    budgetId: null,
    type: 'income',
    amountMinor: 1000000,
    merchant: 'Salary',
    note: '',
    txnDate: '2026-12-01'
  });

  await addTransaction(db, user.id, {
    accountId: checking.id,
    budgetId: electricity.id,
    type: 'expense',
    amountMinor: 2500,
    merchant: 'Power Co',
    note: '',
    txnDate: '2026-12-05'
  });

  await addTransaction(db, user.id, {
    accountId: checking.id,
    budgetId: personal.id,
    type: 'expense',
    amountMinor: 2000,
    merchant: 'TodCoffee',
    note: '',
    txnDate: '2026-12-10'
  });

  const summary = await getMonthlySummary(db, user.id, '2026-12', 'UTC');
  const utilitiesSummary = summary.budgets.find((b) => b.name === 'Utilities');
  assert.equal(utilitiesSummary?.spentMinor, 2500);
  assert.equal(utilitiesSummary?.remainingMinor, 7500);

  const personalSummary = summary.budgets.find((b) => b.name === 'Personal');
  assert.equal(personalSummary?.remainingMinor, 28000);

  const shoeCheck = await checkAffordability(db, user.id, {
    amountMinor: 16000,
    budgetName: 'Personal',
    month: '2026-12',
    timezone: 'UTC'
  });
  assert.equal(shoeCheck.canAfford, true);
  assert.equal(shoeCheck.remainingBeforeMinor, 28000);
  assert.equal(shoeCheck.remainingAfterMinor, 12000);

  const undone = await undoLastChange(db, user.id);
  assert.equal(undone?.action, 'add');

  const afterUndo = await getMonthlySummary(db, user.id, '2026-12', 'UTC');
  assert.equal(afterUndo.budgets.find((b) => b.name === 'Personal')?.remainingMinor, 30000);
  assert.equal(afterUndo.accounts.find((a) => a.name === 'Checking')?.balanceMinor, 997500);
});

test('due-date check-ins create once, confirm with split income, and skip cleanly', async () => {
  const db = createTestD1();
  const user = await createOwnerUser(db);
  const checking = await createAccount(db, user.id, { name: 'Checking', type: 'checking', balanceMinor: 0 });
  const savings = await createAccount(db, user.id, { name: 'Savings', type: 'savings', balanceMinor: 0 });

  await createRecurringRule(db, user.id, {
    accountId: checking.id,
    type: 'income',
    name: 'Salary',
    amountMinor: 1000000,
    frequency: 'monthly',
    dayOfMonth: 1,
    splitJson: JSON.stringify([
      { accountId: checking.id, amountMinor: 800000 },
      { accountId: savings.id, amountMinor: 200000 }
    ])
  });

  await createRecurringRule(db, user.id, {
    accountId: checking.id,
    type: 'expense',
    name: 'Loan',
    amountMinor: 50000,
    frequency: 'monthly',
    dayOfMonth: 5
  });

  const today = {
    date: '2026-12-10',
    month: '2026-12',
    day: 10,
    year: 2026,
    monthNumber: 12,
    daysInMonth: 31,
    daysLeftInMonth: 22
  };

  await ensureDueCheckinsForMonth(db, user.id, today);
  await ensureDueCheckinsForMonth(db, user.id, today);

  const pending = await listPendingCheckins(db, user.id);
  assert.equal(pending.length, 2);

  const salaryCheckin = pending.find((p) => p.rule_name === 'Salary')!;
  const loanCheckin = pending.find((p) => p.rule_name === 'Loan')!;

  await confirmCheckin(db, user.id, salaryCheckin.id);
  assert.equal(await confirmCheckin(db, user.id, salaryCheckin.id), null);
  assert.equal(await skipCheckin(db, user.id, loanCheckin.id), true);

  const summary = await getMonthlySummary(db, user.id, '2026-12', 'UTC');
  assert.equal(summary.accounts.find((a) => a.name === 'Checking')?.balanceMinor, 800000);
  assert.equal(summary.accounts.find((a) => a.name === 'Savings')?.balanceMinor, 200000);
});

test('month rollover copies parent/child budgets and remaps recurring rules', async () => {
  const db = createTestD1();
  const user = await createOwnerUser(db);

  const rent = await createBudget(db, user.id, {
    month: '2026-12',
    name: 'Rent',
    kind: 'fixed',
    monthlyLimitMinor: 100000
  });
  await createRecurringRule(db, user.id, {
    budgetId: rent.id,
    type: 'expense',
    name: 'Rent',
    amountMinor: 100000,
    frequency: 'monthly',
    dayOfMonth: 1
  });

  const utilities = await createBudget(db, user.id, {
    month: '2026-12',
    name: 'Utilities',
    kind: 'fixed',
    monthlyLimitMinor: 10000
  });
  await createBudget(db, user.id, {
    month: '2026-12',
    name: 'Wifi',
    parentId: utilities.id,
    kind: 'fixed',
    monthlyLimitMinor: 5000
  });

  const copied = await copyBudgetsToMonth(db, user.id, '2026-12', '2027-01');
  assert.equal(copied, 3);

  const janBudgets = await listBudgetsForMonth(db, user.id, '2027-01');
  const janRent = janBudgets.find((b) => b.name === 'Rent')!;
  const janUtilities = janBudgets.find((b) => b.name === 'Utilities')!;
  const janWifi = janBudgets.find((b) => b.name === 'Wifi')!;
  assert.equal(janWifi.parent_id, janUtilities.id);

  const rules = await listRecurringRules(db, user.id);
  assert.equal(rules[0].budget_id, janRent.id);
});

test('quickParse, timezone boundaries, CSV escaping, and origin checks', () => {
  const budgets = [
    { id: '1', user_id: 'u', month: '2026-12', name: 'Personal', parent_id: null, kind: 'variable' as const, monthly_limit_minor: 30000, created_at: '' },
    { id: '2', user_id: 'u', month: '2026-12', name: 'Food', parent_id: null, kind: 'variable' as const, monthly_limit_minor: 50000, created_at: '' }
  ];

  const coffee = quickParse('coffee 20', '2026-12-24', budgets);
  assert.equal(coffee?.action, 'add_transaction');
  if (coffee?.action === 'add_transaction') {
    assert.equal(coffee.amountMinor, 2000);
    assert.equal(coffee.category, 'Personal');
  }

  const shoe = quickParse('Can I buy shoes for 160?', '2026-12-24', budgets);
  assert.equal(shoe?.action, 'check_affordability');
  if (shoe?.action === 'check_affordability') {
    assert.equal(shoe.amountMinor, 16000);
  }

  assert.equal(getPreviousMonth('2027-01'), '2026-12');
  const instant = new Date('2026-12-31T22:00:00Z');
  assert.equal(getLocalDateParts('UTC', instant).date, '2026-12-31');
  assert.equal(getLocalDateParts('Asia/Kolkata', instant).date, '2027-01-01');

  assert.equal(escapeCsvCell('=CMD("calc")'), `"'=CMD(""calc"")"`);
  assert.equal(escapeCsvCell('+1+1'), "'+1+1");
  assert.equal(escapeCsvCell('-100'), "'-100");
  assert.equal(escapeCsvCell('@SUM(A1)'), "'@SUM(A1)");

  const sameOriginReq = new Request('https://app.example.com/api/message', {
    method: 'POST',
    headers: { Origin: 'https://app.example.com' }
  });
  const crossOriginReq = new Request('https://app.example.com/api/message', {
    method: 'POST',
    headers: { Origin: 'https://evil.example.com' }
  });
  assert.equal(isSameOriginWrite(sameOriginReq), true);
  assert.equal(isSameOriginWrite(crossOriginReq), false);
});
