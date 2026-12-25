import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON
} from '@simplewebauthn/browser';

export interface AuthStatus {
  authMode: 'passkey' | 'access';
  needsSetup: boolean;
  authenticated: boolean;
  user: {
    id: string;
    currency: string;
    timezone: string;
    onboarded: boolean;
  } | null;
}

export interface AccountItem {
  id: string;
  name: string;
  type: 'checking' | 'savings' | 'card' | 'cash' | 'wallet';
  balance_minor: number;
  is_savings_target: number;
}

export interface BudgetItem {
  id: string;
  month: string;
  name: string;
  parent_id: string | null;
  kind: 'fixed' | 'variable' | 'saving';
  monthly_limit_minor: number;
}

export interface RecurringRuleItem {
  id: string;
  type: 'income' | 'expense';
  name: string;
  amount_minor: number;
  frequency: 'monthly' | 'biweekly' | 'weekly';
  day_of_month: number | null;
  active: number;
}

export interface PersonaData {
  tone: string;
  style_notes: string;
  goals: string;
  habits: string;
}

export interface PlanResponse {
  month: string;
  today: string;
  daysLeftInMonth: number;
  needsRollover: boolean;
  previousMonth: string | null;
  user: {
    id: string;
    currency: string;
    timezone: string;
    onboarded: boolean;
  };
  persona: PersonaData;
  accounts: AccountItem[];
  budgets: BudgetItem[];
  recurringRules: RecurringRuleItem[];
}

export interface CheckinItem {
  id: string;
  due_date: string;
  expected_amount_minor: number;
  rule_name: string;
  rule_type: 'income' | 'expense';
  account_name: string | null;
  budget_name: string | null;
}

export interface TransactionItem {
  id: string;
  account_id: string | null;
  budget_id: string | null;
  account_name: string | null;
  budget_name: string | null;
  type: 'income' | 'expense' | 'transfer';
  amount_minor: number;
  merchant: string;
  note: string;
  txn_date: string;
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
  budgets: Array<{
    id: string;
    name: string;
    kind: 'fixed' | 'variable' | 'saving';
    limitMinor: number;
    spentMinor: number;
    remainingMinor: number;
    percentUsed: number;
    children: Array<{ id: string; name: string; limitMinor: number; spentMinor: number }>;
  }>;
}

export interface MessageResponse {
  kind: 'added' | 'affordability' | 'confirm' | 'choose' | 'search' | 'summary' | 'info';
  reply: string;
  pending?: { id: string; action: string; expiresAt: string };
  candidates?: TransactionItem[];
  transactions?: TransactionItem[];
  summary?: MonthlySummary;
}

export interface OnboardingPayload {
  currency: string;
  timezone: string;
  accounts: Array<{
    name: string;
    type: 'checking' | 'savings' | 'card' | 'cash' | 'wallet';
    balanceMinor: number;
    isSavingsTarget?: boolean;
  }>;
  incomes: Array<{
    name: string;
    amountMinor: number;
    frequency: 'monthly' | 'biweekly' | 'weekly';
    dayOfMonth: number;
    accountName?: string;
  }>;
  budgets: Array<{
    name: string;
    kind: 'fixed' | 'variable' | 'saving';
    monthlyLimitMinor: number;
    dayOfMonth?: number;
    children?: Array<{ name: string; monthlyLimitMinor: number }>;
  }>;
  persona: {
    tone: string;
    styleNotes: string;
    goals: string;
    habits: string;
  };
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {})
    }
  });

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const message = data?.error?.message ?? 'Request failed.';
    throw new Error(message);
  }
  return data as T;
}

export function fetchAuthStatus(): Promise<AuthStatus> {
  return requestJson<AuthStatus>('/api/auth/status');
}

export function fetchRegisterOptions(): Promise<{
  challengeId: string;
  options: PublicKeyCredentialCreationOptionsJSON;
}> {
  return requestJson('/api/auth/register/options', { method: 'POST' });
}

export function submitRegisterVerification(challengeId: string, response: unknown): Promise<{ ok: boolean }> {
  return requestJson('/api/auth/register/verify', {
    method: 'POST',
    body: JSON.stringify({ challengeId, response })
  });
}

export function fetchLoginOptions(): Promise<{
  challengeId: string;
  options: PublicKeyCredentialRequestOptionsJSON;
}> {
  return requestJson('/api/auth/login/options', { method: 'POST' });
}

export function submitLoginVerification(challengeId: string, response: unknown): Promise<{ ok: boolean }> {
  return requestJson('/api/auth/login/verify', {
    method: 'POST',
    body: JSON.stringify({ challengeId, response })
  });
}

export function submitLogout(): Promise<{ ok: boolean }> {
  return requestJson('/api/auth/logout', { method: 'POST' });
}

export function fetchPlan(month?: string): Promise<PlanResponse> {
  const query = month ? `?month=${encodeURIComponent(month)}` : '';
  return requestJson<PlanResponse>(`/api/plan${query}`);
}

export function completeOnboarding(payload: OnboardingPayload): Promise<{ ok: boolean }> {
  return requestJson('/api/onboarding/complete', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export function rolloverPlan(fromMonth?: string, toMonth?: string): Promise<{ ok: boolean; copiedCount: number }> {
  return requestJson('/api/plan/rollover', {
    method: 'POST',
    body: JSON.stringify({ fromMonth, toMonth })
  });
}

export function fetchCheckins(): Promise<{ checkins: CheckinItem[] }> {
  return requestJson('/api/checkins');
}

export function confirmCheckin(id: string, amountMinor?: number): Promise<{ ok: boolean }> {
  return requestJson(`/api/checkins/${encodeURIComponent(id)}/confirm`, {
    method: 'POST',
    body: JSON.stringify(amountMinor ? { amountMinor } : {})
  });
}

export function skipCheckin(id: string): Promise<{ ok: boolean }> {
  return requestJson(`/api/checkins/${encodeURIComponent(id)}/skip`, { method: 'POST' });
}

export function fetchSummary(month?: string): Promise<{ summary: MonthlySummary }> {
  const query = month ? `?month=${encodeURIComponent(month)}` : '';
  return requestJson(`/api/summary${query}`);
}

export function fetchTransactions(query?: string): Promise<{ transactions: TransactionItem[] }> {
  const qs = query ? `?q=${encodeURIComponent(query)}` : '';
  return requestJson(`/api/transactions${qs}`);
}

export function createTransaction(input: {
  accountId?: string | null;
  budgetId?: string | null;
  type: 'income' | 'expense' | 'transfer';
  amountMinor: number;
  merchant: string;
  note: string;
}): Promise<{ transaction: TransactionItem }> {
  return requestJson('/api/transactions', {
    method: 'POST',
    body: JSON.stringify(input)
  });
}

export function removeTransaction(id: string): Promise<{ ok: boolean }> {
  return requestJson(`/api/transactions/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function undoLast(): Promise<{ ok: boolean; message?: string }> {
  return requestJson('/api/undo', { method: 'POST' });
}

export function sendMessage(text: string): Promise<MessageResponse> {
  return requestJson('/api/message', {
    method: 'POST',
    body: JSON.stringify({ text })
  });
}

export function confirmPendingAction(id: string): Promise<{ ok: boolean; reply: string }> {
  return requestJson(`/api/confirm/${encodeURIComponent(id)}`, { method: 'POST' });
}

export function cancelPendingAction(id: string): Promise<{ ok: boolean; reply: string }> {
  return requestJson(`/api/cancel/${encodeURIComponent(id)}`, { method: 'POST' });
}

export async function transcribeVoiceBlob(blob: Blob): Promise<string> {
  const response = await fetch('/api/voice', {
    method: 'POST',
    headers: { 'Content-Type': blob.type || 'audio/webm' },
    body: blob
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(data?.error?.message ?? 'Voice transcription failed.');
  }
  return typeof data?.transcript === 'string' ? data.transcript : '';
}
