import { useEffect, useRef, useState } from 'preact/hooks';
import {
  cancelPendingAction,
  confirmCheckin,
  confirmPendingAction,
  createTransaction,
  fetchCheckins,
  fetchSummary,
  fetchTransactions,
  removeTransaction,
  rolloverPlan,
  sendMessage,
  skipCheckin,
  transcribeVoiceBlob,
  undoLast,
  type CheckinItem,
  type MonthlySummary,
  type PlanResponse,
  type TransactionItem
} from './api';

type Tab = 'coach' | 'summary' | 'history';

interface ChatMessage {
  id: string;
  role: 'user' | 'coach';
  text: string;
  pending?: { id: string; action: string };
  candidates?: TransactionItem[];
  candidateAction?: string;
}

function formatMoney(amountMinor: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency,
      maximumFractionDigits: 2
    }).format(amountMinor / 100);
  } catch {
    return `${currency} ${(amountMinor / 100).toFixed(2)}`;
  }
}

export function Dashboard({
  plan,
  authMode,
  onPlanRefresh,
  onSignOut
}: {
  plan: PlanResponse;
  authMode: 'passkey' | 'access';
  onPlanRefresh: () => Promise<void>;
  onSignOut: () => Promise<void>;
}) {
  const [tab, setTab] = useState<Tab>('coach');
  const [summary, setSummary] = useState<MonthlySummary | null>(null);
  const [checkins, setCheckins] = useState<CheckinItem[]>([]);
  const [transactions, setTransactions] = useState<TransactionItem[]>([]);
  const [search, setSearch] = useState('');
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      role: 'coach',
      text: 'Ready when you are. Log an expense like "coffee 20", ask "can I afford shoes for 160?", or tap the mic.'
    }
  ]);

  const [showAddForm, setShowAddForm] = useState(false);
  const [addType, setAddType] = useState<'expense' | 'income'>('expense');
  const [addAmount, setAddAmount] = useState('');
  const [addMerchant, setAddMerchant] = useState('');
  const [addBudgetId, setAddBudgetId] = useState('');
  const [addAccountId, setAddAccountId] = useState(plan.accounts[0]?.id ?? '');

  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const currency = plan.user.currency;

  async function refreshAll(queryText = search) {
    try {
      const [summaryRes, checkinRes, txnRes] = await Promise.all([
        fetchSummary(plan.month),
        fetchCheckins(),
        fetchTransactions(queryText || undefined)
      ]);
      setSummary(summaryRes.summary);
      setCheckins(checkinRes.checkins);
      setTransactions(txnRes.transactions);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to refresh data.');
    }
  }

  useEffect(() => {
    void refreshAll('');
  }, [plan.month]);

  function pushMessage(
    role: 'user' | 'coach',
    text: string,
    extra?: { pending?: { id: string; action: string }; candidates?: TransactionItem[]; candidateAction?: string }
  ) {
    setMessages((prev) => [...prev, { id: crypto.randomUUID(), role, text, ...extra }]);
  }

  async function handleSend(textToSend?: string) {
    const text = (textToSend ?? input).trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    setInput('');
    pushMessage('user', text);

    try {
      const response = await sendMessage(text);
      pushMessage('coach', response.reply, {
        pending: response.pending ? { id: response.pending.id, action: response.pending.action } : undefined,
        candidates: response.candidates,
        candidateAction: response.kind === 'choose' ? 'delete_transaction' : undefined
      });
      await refreshAll();
    } catch (err) {
      pushMessage('coach', err instanceof Error ? err.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmPending(messageId: string, pendingId: string) {
    setBusy(true);
    try {
      const res = await confirmPendingAction(pendingId);
      setMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, pending: undefined } : m)));
      pushMessage('coach', res.reply);
      await refreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Confirmation failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleCancelPending(messageId: string, pendingId: string) {
    setBusy(true);
    try {
      const res = await cancelPendingAction(pendingId);
      setMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, pending: undefined } : m)));
      pushMessage('coach', res.reply);
    } finally {
      setBusy(false);
    }
  }

  async function handleUndo() {
    setBusy(true);
    setError(null);
    try {
      const res = await undoLast();
      pushMessage('coach', res.ok ? 'Undid your last change.' : (res.message ?? 'Nothing left to undo.'));
      await refreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Undo failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleVoice() {
    if (recording && recorderRef.current) {
      recorderRef.current.stop();
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Microphone recording is not supported in this browser.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      chunksRef.current = [];
      recorderRef.current = recorder;

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());
        setRecording(false);
        setBusy(true);
        setError(null);
        try {
          const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
          const transcript = await transcribeVoiceBlob(blob);
          if (transcript) {
            setInput(transcript);
          } else {
            setError('Heard silence—try again.');
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Voice transcription failed.');
        } finally {
          setBusy(false);
        }
      };

      recorder.start();
      setRecording(true);
      setError(null);
    } catch {
      setError('Microphone permission denied.');
    }
  }

  async function handleConfirmCheckin(id: string) {
    setBusy(true);
    setError(null);
    try {
      await confirmCheckin(id);
      await refreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not confirm check-in.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSkipCheckin(id: string) {
    setBusy(true);
    try {
      await skipCheckin(id);
      await refreshAll();
    } finally {
      setBusy(false);
    }
  }

  async function handleManualAdd(event: Event) {
    event.preventDefault();
    const amountMinor = Math.round(Number(addAmount) * 100);
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
      setError('Enter a valid positive amount.');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      await createTransaction({
        accountId: addAccountId || null,
        budgetId: addType === 'expense' ? (addBudgetId || null) : null,
        type: addType,
        amountMinor,
        merchant: addMerchant.trim(),
        note: ''
      });
      setAddAmount('');
      setAddMerchant('');
      setShowAddForm(false);
      await refreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save transaction.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteTxn(id: string) {
    setBusy(true);
    try {
      await removeTransaction(id);
      await refreshAll();
    } finally {
      setBusy(false);
    }
  }

  async function handleCarryPlan() {
    if (!plan.previousMonth) return;
    setBusy(true);
    try {
      await rolloverPlan(plan.previousMonth, plan.month);
      await onPlanRefresh();
      await refreshAll();
    } finally {
      setBusy(false);
    }
  }

  const topBudgets = plan.budgets.filter((b) => !b.parent_id);

  return (
    <main class="shell">
      <header class="topbar">
        <div>
          <h1>Finance Tracker</h1>
          <p class="muted small">
            {plan.month} · {plan.daysLeftInMonth} days left
          </p>
        </div>
        <div class="topbar-actions">
          <button class="ghost" disabled={busy} onClick={handleUndo}>
            Undo
          </button>
          {authMode === 'passkey' && (
            <button class="ghost" disabled={busy} onClick={onSignOut}>
              Sign out
            </button>
          )}
        </div>
      </header>

      <nav class="tab-bar">
        <button class={`tab-btn ${tab === 'coach' ? 'active' : ''}`} onClick={() => setTab('coach')}>
          Coach
        </button>
        <button class={`tab-btn ${tab === 'summary' ? 'active' : ''}`} onClick={() => setTab('summary')}>
          Summary{checkins.length > 0 ? ` (${checkins.length})` : ''}
        </button>
        <button class={`tab-btn ${tab === 'history' ? 'active' : ''}`} onClick={() => setTab('history')}>
          History
        </button>
      </nav>

      {error && <p class="error">{error}</p>}

      {plan.needsRollover && (
        <section class="card highlight">
          <span class="pill">New month</span>
          <h2>Carry over your {plan.previousMonth} plan?</h2>
          <button class="primary" disabled={busy} onClick={handleCarryPlan}>
            Yes, carry plan to {plan.month}
          </button>
        </section>
      )}

      {checkins.length > 0 && (
        <section class="card highlight">
          <span class="pill">Check-in</span>
          {checkins.map((item) => (
            <div class="checkin-row" key={item.id}>
              <div>
                <strong>{item.rule_name}</strong>
                <span class="muted small block">
                  {item.rule_type === 'income' ? 'Deposit due' : 'Charge due'} {item.due_date} ·{' '}
                  {formatMoney(item.expected_amount_minor, currency)}
                  {item.account_name ? ` → ${item.account_name}` : ''}
                </span>
              </div>
              <div class="chip-row">
                <button class="primary small-btn" disabled={busy} onClick={() => handleConfirmCheckin(item.id)}>
                  Yes
                </button>
                <button class="ghost small-btn" disabled={busy} onClick={() => handleSkipCheckin(item.id)}>
                  Skip
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {tab === 'coach' && (
        <section class="card">
          <div class="chat-feed">
            {messages.map((msg) => (
              <div class={`bubble ${msg.role}`} key={msg.id}>
                <p>{msg.text}</p>
                {msg.candidates && msg.candidates.length > 0 && (
                  <div class="stack" style={{ marginTop: '8px' }}>
                    {msg.candidates.map((candidate) => (
                      <button
                        type="button"
                        key={candidate.id}
                        class="secondary small-btn"
                        disabled={busy}
                        onClick={async () => {
                          setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, candidates: undefined } : m)));
                          await handleDeleteTxn(candidate.id);
                          pushMessage('coach', `Removed ${candidate.merchant || 'transaction'} (${formatMoney(candidate.amount_minor, currency)}). Tap Undo if needed.`);
                        }}
                      >
                        {candidate.merchant || candidate.note || candidate.type} · {formatMoney(candidate.amount_minor, currency)} · {candidate.txn_date}
                      </button>
                    ))}
                  </div>
                )}
                {msg.pending && (
                  <div class="chip-row" style={{ marginTop: '8px' }}>
                    <button
                      class="primary small-btn"
                      disabled={busy}
                      onClick={() => handleConfirmPending(msg.id, msg.pending!.id)}
                    >
                      Confirm
                    </button>
                    <button
                      class="ghost small-btn"
                      disabled={busy}
                      onClick={() => handleCancelPending(msg.id, msg.pending!.id)}
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>

          <div class="chip-row">
            <button class="chip" disabled={busy} onClick={() => handleSend('coffee 20')}>
              coffee 20
            </button>
            <button class="chip" disabled={busy} onClick={() => handleSend('Can I afford shoes for 160?')}>
              Can I afford $160 shoes?
            </button>
            <button class="chip" disabled={busy} onClick={() => handleSend('summary')}>
              Summary
            </button>
          </div>

          <form
            class="composer"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSend();
            }}
          >
            <button
              type="button"
              class={`secondary mic-btn ${recording ? 'recording' : ''}`}
              disabled={busy}
              onClick={handleToggleVoice}
            >
              {recording ? 'Stop' : 'Mic'}
            </button>
            <input
              placeholder="Log expense or ask coach..."
              value={input}
              onInput={(e) => setInput(e.currentTarget.value)}
            />
            <button type="submit" class="primary" disabled={busy || !input.trim()}>
              Send
            </button>
          </form>
        </section>
      )}

      {tab === 'summary' && summary && (
        <div class="stack">
          <section class="card">
            <div class="grid-2">
              <div class="metric">
                <span class="muted small">Income</span>
                <strong>{formatMoney(summary.totalIncomeMinor, currency)}</strong>
              </div>
              <div class="metric">
                <span class="muted small">Spent</span>
                <strong>{formatMoney(summary.totalExpenseMinor, currency)}</strong>
              </div>
              <div class="metric">
                <span class="muted small">Fixed / Variable</span>
                <strong class="small-strong">
                  {formatMoney(summary.fixedSpentMinor, currency)} / {formatMoney(summary.variableSpentMinor, currency)}
                </strong>
              </div>
              <div class="metric">
                <span class="muted small">Projected savings</span>
                <strong>{formatMoney(summary.projectedSavingsMinor, currency)}</strong>
              </div>
            </div>
          </section>

          <section class="card">
            <h2>Accounts</h2>
            <div class="stack">
              {summary.accounts.map((account) => (
                <div class="summary-row" key={account.id}>
                  <div>
                    <strong>{account.name}</strong>
                    <span class="muted small block">
                      {account.type}
                      {account.isSavingsTarget ? ' · leftover target' : ''}
                    </span>
                  </div>
                  <strong>{formatMoney(account.balanceMinor, currency)}</strong>
                </div>
              ))}
            </div>
          </section>

          <section class="card">
            <h2>Budgets</h2>
            <div class="stack">
              {summary.budgets.map((budget) => (
                <div class="budget-block" key={budget.id}>
                  <div class="summary-row">
                    <div>
                      <strong>{budget.name}</strong>
                      <span class="muted small block">
                        {formatMoney(budget.spentMinor, currency)} of {formatMoney(budget.limitMinor, currency)}
                      </span>
                    </div>
                    <span class={`small ${budget.remainingMinor < 0 ? 'error' : 'muted'}`}>
                      {budget.remainingMinor >= 0
                        ? `${formatMoney(budget.remainingMinor, currency)} left`
                        : `${formatMoney(Math.abs(budget.remainingMinor), currency)} over`}
                    </span>
                  </div>
                  <div class="bar-track">
                    <div
                      class={`bar-fill ${budget.remainingMinor < 0 ? 'over' : ''}`}
                      style={{ width: `${Math.min(budget.percentUsed, 100)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      )}

      {tab === 'history' && (
        <section class="card">
          <div class="topbar">
            <h2>Transactions</h2>
            <div class="chip-row">
              <a class="ghost link-btn" href="/api/export">
                CSV
              </a>
              <button class="secondary small-btn" onClick={() => setShowAddForm(!showAddForm)}>
                {showAddForm ? 'Close' : '+ Add'}
              </button>
            </div>
          </div>

          {showAddForm && (
            <form class="subcard" onSubmit={handleManualAdd}>
              <div class="grid-2">
                <select value={addType} onChange={(e) => setAddType(e.currentTarget.value as 'expense' | 'income')}>
                  <option value="expense">Expense</option>
                  <option value="income">Income</option>
                </select>
                <input
                  type="number"
                  step="0.01"
                  placeholder="Amount"
                  value={addAmount}
                  onInput={(e) => setAddAmount(e.currentTarget.value)}
                />
              </div>
              <input
                placeholder="Merchant / label"
                value={addMerchant}
                onInput={(e) => setAddMerchant(e.currentTarget.value)}
              />
              <div class="grid-2">
                <select value={addAccountId} onChange={(e) => setAddAccountId(e.currentTarget.value)}>
                  {plan.accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
                {addType === 'expense' && (
                  <select value={addBudgetId} onChange={(e) => setAddBudgetId(e.currentTarget.value)}>
                    <option value="">No category</option>
                    {topBudgets.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <button class="primary" disabled={busy} type="submit">
                Save entry
              </button>
            </form>
          )}

          <div class="inline-add">
            <input
              placeholder="Search merchant or category..."
              value={search}
              onInput={(e) => {
                const value = e.currentTarget.value;
                setSearch(value);
                void refreshAll(value);
              }}
            />
          </div>

          <div class="stack">
            {transactions.length === 0 && <p class="muted small">No transactions yet.</p>}
            {transactions.map((txn) => (
              <div class="summary-row" key={txn.id}>
                <div>
                  <strong>{txn.merchant || txn.note || txn.type}</strong>
                  <span class="muted small block">
                    {txn.txn_date}
                    {txn.budget_name ? ` · ${txn.budget_name}` : ''}
                    {txn.account_name ? ` · ${txn.account_name}` : ''}
                  </span>
                </div>
                <div class="txn-right">
                  <strong class={txn.type === 'income' ? 'income' : ''}>
                    {txn.type === 'income' ? '+' : '-'}
                    {formatMoney(txn.amount_minor, currency)}
                  </strong>
                  <button class="icon-btn" onClick={() => handleDeleteTxn(txn.id)}>
                    ×
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </main>
  );
}
