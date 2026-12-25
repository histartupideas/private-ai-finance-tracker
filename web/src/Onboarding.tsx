import { useState } from 'preact/hooks';
import { completeOnboarding } from './api';

interface DraftAccount {
  name: string;
  type: 'checking' | 'savings' | 'card' | 'cash' | 'wallet';
  balance: string;
  isSavingsTarget: boolean;
}

interface DraftIncome {
  name: string;
  amount: string;
  dayOfMonth: string;
  accountName: string;
}

interface DraftBudget {
  name: string;
  kind: 'fixed' | 'variable' | 'saving';
  amount: string;
  dayOfMonth: string;
  children: Array<{ name: string; amount: string }>;
}

const CURRENCIES = ['USD', 'INR', 'EUR', 'GBP', 'CAD', 'AUD'];

const PERSONA_PRESETS = [
  {
    label: 'Caring parent',
    tone: 'supportive',
    styleNotes: 'gently restrictive like a caring parent, not too strict'
  },
  {
    label: 'Direct coach',
    tone: 'direct',
    styleNotes: 'brief, honest, and focused on hitting savings targets'
  },
  {
    label: 'Chill friend',
    tone: 'friendly',
    styleNotes: 'warm, casual, and encouraging without guilt-tripping'
  }
];

function toMinor(value: string): number {
  const num = Number(value.replace(/[^0-9.-]/g, ''));
  return Number.isFinite(num) ? Math.round(num * 100) : 0;
}

export function Onboarding({ onDone }: { onDone: () => Promise<void> }) {
  const detectedTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const [step, setStep] = useState(0);
  const [currency, setCurrency] = useState('USD');
  const [timezone, setTimezone] = useState(detectedTz);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [accounts, setAccounts] = useState<DraftAccount[]>([
    { name: 'Checking', type: 'checking', balance: '0', isSavingsTarget: false },
    { name: 'Savings', type: 'savings', balance: '0', isSavingsTarget: true }
  ]);
  const [newAccountName, setNewAccountName] = useState('');
  const [newAccountType, setNewAccountType] = useState<DraftAccount['type']>('card');
  const [newAccountBalance, setNewAccountBalance] = useState('0');

  const [incomes, setIncomes] = useState<DraftIncome[]>([
    { name: 'Salary', amount: '10000', dayOfMonth: '1', accountName: 'Checking' }
  ]);

  const [budgets, setBudgets] = useState<DraftBudget[]>([
    { name: 'Rent', kind: 'fixed', amount: '1000', dayOfMonth: '1', children: [] },
    { name: 'Loan', kind: 'fixed', amount: '500', dayOfMonth: '5', children: [] },
    {
      name: 'Utilities',
      kind: 'fixed',
      amount: '100',
      dayOfMonth: '10',
      children: [
        { name: 'Electricity', amount: '25' },
        { name: 'Water', amount: '25' },
        { name: 'Wifi', amount: '50' }
      ]
    },
    { name: 'Food', kind: 'variable', amount: '500', dayOfMonth: '', children: [] },
    { name: 'Personal', kind: 'variable', amount: '300', dayOfMonth: '', children: [] }
  ]);
  const [newBudgetName, setNewBudgetName] = useState('');
  const [newBudgetAmount, setNewBudgetAmount] = useState('');
  const [newBudgetKind, setNewBudgetKind] = useState<'fixed' | 'variable'>('fixed');
  const [newBudgetDay, setNewBudgetDay] = useState('1');

  const [tone, setTone] = useState(PERSONA_PRESETS[0].tone);
  const [styleNotes, setStyleNotes] = useState(PERSONA_PRESETS[0].styleNotes);
  const [goals, setGoals] = useState('Save leftover money every month');

  function addAccount() {
    const trimmed = newAccountName.trim();
    if (!trimmed) return;
    setAccounts([...accounts, { name: trimmed, type: newAccountType, balance: newAccountBalance || '0', isSavingsTarget: false }]);
    setNewAccountName('');
    setNewAccountBalance('0');
  }

  function addBudget() {
    const trimmed = newBudgetName.trim();
    if (!trimmed || toMinor(newBudgetAmount) <= 0) return;
    setBudgets([
      ...budgets,
      {
        name: trimmed,
        kind: newBudgetKind,
        amount: newBudgetAmount,
        dayOfMonth: newBudgetKind === 'fixed' ? newBudgetDay : '',
        children: []
      }
    ]);
    setNewBudgetName('');
    setNewBudgetAmount('');
  }

  async function handleFinish() {
    setBusy(true);
    setError(null);
    try {
      await completeOnboarding({
        currency,
        timezone,
        accounts: accounts.map((a) => ({
          name: a.name,
          type: a.type,
          balanceMinor: toMinor(a.balance),
          isSavingsTarget: a.isSavingsTarget
        })),
        incomes: incomes
          .filter((i) => i.name.trim() && toMinor(i.amount) > 0)
          .map((i) => ({
            name: i.name.trim(),
            amountMinor: toMinor(i.amount),
            frequency: 'monthly',
            dayOfMonth: Math.min(Math.max(Number(i.dayOfMonth) || 1, 1), 31),
            accountName: i.accountName || undefined
          })),
        budgets: budgets
          .filter((b) => b.name.trim() && toMinor(b.amount) >= 0)
          .map((b) => ({
            name: b.name.trim(),
            kind: b.kind,
            monthlyLimitMinor: toMinor(b.amount),
            dayOfMonth: b.kind === 'fixed' ? Math.min(Math.max(Number(b.dayOfMonth) || 1, 1), 31) : undefined,
            children: b.children
              .filter((c) => c.name.trim())
              .map((c) => ({ name: c.name.trim(), monthlyLimitMinor: toMinor(c.amount) }))
          })),
        persona: {
          tone,
          styleNotes,
          goals,
          habits: ''
        }
      });
      await onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save setup.');
    } finally {
      setBusy(false);
    }
  }

  const stepLabels = ['Basics', 'Accounts', 'Income', 'Monthly plan', 'Coach style'];

  return (
    <main class="shell">
      <div class="progress-row">
        {stepLabels.map((label, index) => (
          <span key={label} class={`step-dot ${index === step ? 'active' : index < step ? 'done' : ''}`}>
            {index + 1}
          </span>
        ))}
      </div>

      <section class="card">
        <span class="pill">Step {step + 1} of {stepLabels.length} · {stepLabels[step]}</span>

        {step === 0 && (
          <>
            <h1>Let’s set up your money plan</h1>
            <p class="muted">We’ll do this in 5 quick steps. You can change anything later just by chatting.</p>
            <label class="field">
              <span>Currency</span>
              <div class="chip-row">
                {CURRENCIES.map((code) => (
                  <button
                    type="button"
                    key={code}
                    class={`chip ${currency === code ? 'selected' : ''}`}
                    onClick={() => setCurrency(code)}
                  >
                    {code}
                  </button>
                ))}
              </div>
            </label>
            <label class="field">
              <span>Timezone (for due dates & "today")</span>
              <input value={timezone} onInput={(e) => setTimezone(e.currentTarget.value)} />
            </label>
          </>
        )}

        {step === 1 && (
          <>
            <h1>Which accounts do you use?</h1>
            <p class="muted">Add your current balances so we know where your money sits. No bank login required.</p>
            <div class="stack">
              {accounts.map((account, index) => (
                <div class="row-card" key={`${account.name}-${index}`}>
                  <div class="row-main">
                    <strong>{account.name}</strong>
                    <span class="muted small">{account.type}{account.isSavingsTarget ? ' · leftover target' : ''}</span>
                  </div>
                  <input
                    class="amount-input"
                    type="number"
                    step="0.01"
                    value={account.balance}
                    onInput={(e) => {
                      const next = [...accounts];
                      next[index] = { ...account, balance: e.currentTarget.value };
                      setAccounts(next);
                    }}
                  />
                  {accounts.length > 1 && (
                    <button
                      type="button"
                      class="icon-btn"
                      onClick={() => setAccounts(accounts.filter((_, i) => i !== index))}
                    >
                      ×
                    </button>
                  )}
                </div>
              ))}
            </div>
            <div class="inline-add">
              <input placeholder="Credit card, Cash..." value={newAccountName} onInput={(e) => setNewAccountName(e.currentTarget.value)} />
              <select value={newAccountType} onChange={(e) => setNewAccountType(e.currentTarget.value as DraftAccount['type'])}>
                <option value="checking">Checking</option>
                <option value="savings">Savings</option>
                <option value="card">Card</option>
                <option value="cash">Cash</option>
                <option value="wallet">Wallet</option>
              </select>
              <button type="button" class="secondary" onClick={addAccount}>Add</button>
            </div>
          </>
        )}

        {step === 2 && (
          <>
            <h1>When does your income arrive?</h1>
            <p class="muted">We’ll ask you to confirm each deposit on its date instead of guessing.</p>
            <div class="stack">
              {incomes.map((income, index) => (
                <div class="subcard" key={index}>
                  <div class="grid-2">
                    <label class="field">
                      <span>Name</span>
                      <input
                        value={income.name}
                        onInput={(e) => {
                          const next = [...incomes];
                          next[index] = { ...income, name: e.currentTarget.value };
                          setIncomes(next);
                        }}
                      />
                    </label>
                    <label class="field">
                      <span>Amount ({currency})</span>
                      <input
                        type="number"
                        step="0.01"
                        value={income.amount}
                        onInput={(e) => {
                          const next = [...incomes];
                          next[index] = { ...income, amount: e.currentTarget.value };
                          setIncomes(next);
                        }}
                      />
                    </label>
                  </div>
                  <div class="grid-2">
                    <label class="field">
                      <span>Day of month</span>
                      <input
                        type="number"
                        min="1"
                        max="31"
                        value={income.dayOfMonth}
                        onInput={(e) => {
                          const next = [...incomes];
                          next[index] = { ...income, dayOfMonth: e.currentTarget.value };
                          setIncomes(next);
                        }}
                      />
                    </label>
                    <label class="field">
                      <span>Deposits into</span>
                      <select
                        value={income.accountName}
                        onChange={(e) => {
                          const next = [...incomes];
                          next[index] = { ...income, accountName: e.currentTarget.value };
                          setIncomes(next);
                        }}
                      >
                        {accounts.map((a) => (
                          <option key={a.name} value={a.name}>{a.name}</option>
                        ))}
                      </select>
                    </label>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        {step === 3 && (
          <>
            <h1>Your monthly plan</h1>
            <p class="muted">Fixed bills get due-date check-ins. Variable buckets track what’s left for the rest of the month.</p>
            <div class="stack">
              {budgets.map((budget, index) => (
                <div class="row-card" key={`${budget.name}-${index}`}>
                  <div class="row-main">
                    <strong>{budget.name}</strong>
                    <span class="muted small">
                      {budget.kind === 'fixed' ? `Fixed · day ${budget.dayOfMonth || 1}` : 'Variable bucket'}
                      {budget.children.length > 0 ? ` · ${budget.children.map((c) => c.name).join(', ')}` : ''}
                    </span>
                  </div>
                  <input
                    class="amount-input"
                    type="number"
                    step="0.01"
                    value={budget.amount}
                    onInput={(e) => {
                      const next = [...budgets];
                      next[index] = { ...budget, amount: e.currentTarget.value };
                      setBudgets(next);
                    }}
                  />
                  <button
                    type="button"
                    class="icon-btn"
                    onClick={() => setBudgets(budgets.filter((_, i) => i !== index))}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
            <div class="inline-add">
              <input placeholder="Add item (Chit, Gold...)" value={newBudgetName} onInput={(e) => setNewBudgetName(e.currentTarget.value)} />
              <input class="amount-input" type="number" placeholder="Amt" value={newBudgetAmount} onInput={(e) => setNewBudgetAmount(e.currentTarget.value)} />
              <select value={newBudgetKind} onChange={(e) => setNewBudgetKind(e.currentTarget.value as 'fixed' | 'variable')}>
                <option value="fixed">Fixed</option>
                <option value="variable">Variable</option>
              </select>
              {newBudgetKind === 'fixed' && (
                <input class="day-input" type="number" min="1" max="31" value={newBudgetDay} onInput={(e) => setNewBudgetDay(e.currentTarget.value)} />
              )}
              <button type="button" class="secondary" onClick={addBudget}>Add</button>
            </div>
          </>
        )}

        {step === 4 && (
          <>
            <h1>How should I coach you?</h1>
            <p class="muted">When you ask “can I buy this?”, I’ll check the real math first and reply in this style.</p>
            <div class="chip-row">
              {PERSONA_PRESETS.map((preset) => (
                <button
                  type="button"
                  key={preset.label}
                  class={`chip ${styleNotes === preset.styleNotes ? 'selected' : ''}`}
                  onClick={() => {
                    setTone(preset.tone);
                    setStyleNotes(preset.styleNotes);
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <label class="field">
              <span>Style notes</span>
              <textarea rows={2} value={styleNotes} onInput={(e) => setStyleNotes(e.currentTarget.value)} />
            </label>
            <label class="field">
              <span>Main goal</span>
              <input value={goals} onInput={(e) => setGoals(e.currentTarget.value)} />
            </label>
          </>
        )}

        {error && <p class="error">{error}</p>}

        <div class="nav-row">
          {step > 0 ? (
            <button type="button" class="ghost" disabled={busy} onClick={() => setStep(step - 1)}>
              Back
            </button>
          ) : (
            <span />
          )}

          {step < stepLabels.length - 1 ? (
            <button type="button" class="primary" onClick={() => setStep(step + 1)}>
              Continue
            </button>
          ) : (
            <button type="button" class="primary" disabled={busy} onClick={handleFinish}>
              {busy ? 'Saving plan...' : 'Save my plan'}
            </button>
          )}
        </div>
      </section>
    </main>
  );
}
