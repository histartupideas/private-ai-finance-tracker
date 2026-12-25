import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse
} from '@simplewebauthn/server';
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransportFuture,
  RegistrationResponseJSON
} from '@simplewebauthn/server';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  consumeAuthChallenge,
  countPasskeys,
  createOwnerUser,
  findPasskeyByCredentialId,
  getOwnerUser,
  listPasskeysForUser,
  saveAuthChallenge,
  savePasskey,
  updatePasskeyCounter
} from '../lib/db';
import { getAuthenticatedUser, getAuthMode, issueSessionCookie, revokeSessionCookie } from '../lib/auth';
import { base64UrlToBytes, bytesToBase64Url, getRpConfig, jsonError } from '../lib/http';
import type { AppVariables, Env } from '../types';

const verifyPayloadSchema = z.object({
  challengeId: z.string().min(1),
  response: z.unknown()
});

export const authRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

authRoutes.get('/status', async (c) => {
  const mode = getAuthMode(c.env);
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  const passkeyCount = mode === 'passkey' ? await countPasskeys(c.env.DB) : 0;

  return c.json({
    authMode: mode,
    needsSetup: mode === 'passkey' && passkeyCount === 0,
    authenticated: Boolean(user),
    user: user
      ? {
          id: user.id,
          currency: user.currency,
          timezone: user.timezone,
          onboarded: Boolean(user.onboarded_at)
        }
      : null
  });
});

authRoutes.post('/register/options', async (c) => {
  if (getAuthMode(c.env) !== 'passkey') {
    return jsonError(c, 400, 'invalid_mode', 'Passkey setup is disabled in Access mode.');
  }

  if ((await countPasskeys(c.env.DB)) > 0) {
    return jsonError(c, 403, 'already_configured', 'Owner passkey is already set up.');
  }

  const { rpName, rpID } = getRpConfig(c.req.raw, c.env.APP_NAME);
  const existingOwner = await getOwnerUser(c.env.DB);
  const encodedUserId = new TextEncoder().encode(existingOwner?.id ?? 'owner-setup');
  const userIdBytes = Uint8Array.from(encodedUserId);

  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: 'owner',
    userDisplayName: 'Owner',
    userID: userIdBytes,
    attestationType: 'none',
    authenticatorSelection: {
      residentKey: 'required',
      userVerification: 'preferred'
    }
  });

  const challengeId = await saveAuthChallenge(c.env.DB, options.challenge, 'register');
  return c.json({ challengeId, options });
});

authRoutes.post('/register/verify', async (c) => {
  if (getAuthMode(c.env) !== 'passkey') {
    return jsonError(c, 400, 'invalid_mode', 'Passkey setup is disabled in Access mode.');
  }

  if ((await countPasskeys(c.env.DB)) > 0) {
    return jsonError(c, 403, 'already_configured', 'Owner passkey is already set up.');
  }

  const parsed = verifyPayloadSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Invalid registration payload.');
  }

  const expectedChallenge = await consumeAuthChallenge(c.env.DB, parsed.data.challengeId, 'register');
  if (!expectedChallenge) {
    return jsonError(c, 400, 'challenge_expired', 'Setup challenge expired. Please try again.');
  }

  const { rpID, origin } = getRpConfig(c.req.raw, c.env.APP_NAME);
  const verification = await verifyRegistrationResponse({
    response: parsed.data.response as RegistrationResponseJSON,
    expectedChallenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: false
  });

  if (!verification.verified || !verification.registrationInfo) {
    return jsonError(c, 401, 'verification_failed', 'Passkey verification failed.');
  }

  if ((await countPasskeys(c.env.DB)) > 0) {
    return jsonError(c, 403, 'already_configured', 'Owner passkey is already set up.');
  }

  const owner = (await getOwnerUser(c.env.DB)) ?? (await createOwnerUser(c.env.DB));
  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;

  await savePasskey(c.env.DB, {
    userId: owner.id,
    credentialId: credential.id,
    publicKey: bytesToBase64Url(credential.publicKey),
    counter: credential.counter,
    deviceType: credentialDeviceType,
    backedUp: credentialBackedUp,
    transports: credential.transports ?? []
  });

  const cookie = await issueSessionCookie(c.req.raw, c.env.DB, owner.id);
  c.header('Set-Cookie', cookie);
  return c.json({ ok: true, user: { id: owner.id, currency: owner.currency, timezone: owner.timezone, onboarded: Boolean(owner.onboarded_at) } });
});

authRoutes.post('/login/options', async (c) => {
  if (getAuthMode(c.env) !== 'passkey') {
    return jsonError(c, 400, 'invalid_mode', 'Passkey login is disabled in Access mode.');
  }

  const owner = await getOwnerUser(c.env.DB);
  if (!owner) {
    return jsonError(c, 400, 'setup_required', 'Set up an owner passkey first.');
  }

  const passkeys = await listPasskeysForUser(c.env.DB, owner.id);
  if (passkeys.length === 0) {
    return jsonError(c, 400, 'setup_required', 'Set up an owner passkey first.');
  }

  const { rpID } = getRpConfig(c.req.raw, c.env.APP_NAME);
  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: 'preferred',
    allowCredentials: passkeys.map((item) => ({
      id: item.credential_id,
      transports: item.transports_json ? (JSON.parse(item.transports_json) as AuthenticatorTransportFuture[]) : undefined
    }))
  });

  const challengeId = await saveAuthChallenge(c.env.DB, options.challenge, 'login');
  return c.json({ challengeId, options });
});

authRoutes.post('/login/verify', async (c) => {
  if (getAuthMode(c.env) !== 'passkey') {
    return jsonError(c, 400, 'invalid_mode', 'Passkey login is disabled in Access mode.');
  }

  const parsed = verifyPayloadSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(c, 400, 'invalid_body', 'Invalid sign-in payload.');
  }

  const expectedChallenge = await consumeAuthChallenge(c.env.DB, parsed.data.challengeId, 'login');
  if (!expectedChallenge) {
    return jsonError(c, 400, 'challenge_expired', 'Sign-in challenge expired. Please try again.');
  }

  const response = parsed.data.response as AuthenticationResponseJSON;
  const passkey = await findPasskeyByCredentialId(c.env.DB, response.id);
  if (!passkey) {
    return jsonError(c, 401, 'unknown_passkey', 'Unrecognized passkey.');
  }

  const { rpID, origin } = getRpConfig(c.req.raw, c.env.APP_NAME);
  const verification = await verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: false,
    credential: {
      id: passkey.credential_id,
      publicKey: base64UrlToBytes(passkey.public_key),
      counter: passkey.counter,
      transports: passkey.transports_json
        ? (JSON.parse(passkey.transports_json) as AuthenticatorTransportFuture[])
        : undefined
    }
  });

  if (!verification.verified) {
    return jsonError(c, 401, 'verification_failed', 'Passkey sign-in failed.');
  }

  await updatePasskeyCounter(c.env.DB, passkey.id, verification.authenticationInfo.newCounter);

  const cookie = await issueSessionCookie(c.req.raw, c.env.DB, passkey.user_id);
  c.header('Set-Cookie', cookie);
  return c.json({ ok: true });
});

authRoutes.post('/logout', async (c) => {
  const cookie = await revokeSessionCookie(c.req.raw, c.env.DB);
  c.header('Set-Cookie', cookie);
  return c.json({ ok: true });
});
