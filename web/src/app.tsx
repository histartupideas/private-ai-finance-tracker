import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { useEffect, useState } from 'preact/hooks';
import {
  fetchAuthStatus,
  fetchLoginOptions,
  fetchPlan,
  fetchRegisterOptions,
  submitLoginVerification,
  submitLogout,
  submitRegisterVerification,
  type AuthStatus,
  type PlanResponse
} from './api';
import { Dashboard } from './Dashboard';
import { Onboarding } from './Onboarding';

export function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [plan, setPlan] = useState<PlanResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function refreshState() {
    setError(null);
    try {
      const nextStatus = await fetchAuthStatus();
      setStatus(nextStatus);
      if (nextStatus.authenticated && nextStatus.user?.onboarded) {
        setPlan(await fetchPlan());
      } else {
        setPlan(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reach server.');
    }
  }

  useEffect(() => {
    void refreshState();
  }, []);

  async function handleSetupPasskey() {
    setBusy(true);
    setError(null);
    try {
      const { challengeId, options } = await fetchRegisterOptions();
      const credential = await startRegistration({ optionsJSON: options });
      await submitRegisterVerification(challengeId, credential);
      await refreshState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Passkey setup failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSignIn() {
    setBusy(true);
    setError(null);
    try {
      const { challengeId, options } = await fetchLoginOptions();
      const credential = await startAuthentication({ optionsJSON: options });
      await submitLoginVerification(challengeId, credential);
      await refreshState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSignOut() {
    setBusy(true);
    setError(null);
    try {
      await submitLogout();
      await refreshState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-out failed.');
    } finally {
      setBusy(false);
    }
  }

  if (!status) {
    return (
      <main class="shell">
        <section class="card">
          <h1>Private Finance Tracker</h1>
          <p class="muted">{error ?? 'Loading...'}</p>
        </section>
      </main>
    );
  }

  if (status.needsSetup) {
    return (
      <main class="shell">
        <section class="card">
          <span class="pill">One-time setup</span>
          <h1>Lock your tracker</h1>
          <p class="muted">
            Create your owner passkey with Face ID, Touch ID, or device PIN. Registration closes automatically after this step.
          </p>
          {error && <p class="error">{error}</p>}
          <button class="primary" disabled={busy} onClick={handleSetupPasskey}>
            {busy ? 'Setting up...' : 'Create Owner Passkey'}
          </button>
        </section>
      </main>
    );
  }

  if (!status.authenticated) {
    return (
      <main class="shell">
        <section class="card">
          <h1>Private Finance Tracker</h1>
          <p class="muted">
            {status.authMode === 'access'
              ? 'Sign in through Cloudflare Access to continue.'
              : 'Use your passkey to unlock your private finance tracker.'}
          </p>
          {error && <p class="error">{error}</p>}
          {status.authMode === 'passkey' && (
            <button class="primary" disabled={busy} onClick={handleSignIn}>
              {busy ? 'Unlocking...' : 'Sign in with Passkey'}
            </button>
          )}
        </section>
      </main>
    );
  }

  if (!status.user?.onboarded || !plan) {
    return <Onboarding onDone={refreshState} />;
  }

  return (
    <Dashboard
      plan={plan}
      authMode={status.authMode}
      onPlanRefresh={refreshState}
      onSignOut={handleSignOut}
    />
  );
}
