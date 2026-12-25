import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { MiddlewareHandler } from 'hono';
import type { AppVariables, AuthMode, Env, UserRow } from '../types';
import { createSession, deleteSessionByHash, getOrCreateUserByEmail, getUserById } from './db';
import { generateToken, getCookieValue, isLocalRequest, jsonError, sha256Hex } from './http';

const SESSION_COOKIE_NAME = 'pft_session';
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export function getAuthMode(env: Env): AuthMode {
  return env.AUTH_MODE === 'access' ? 'access' : 'passkey';
}

function getJwks(teamDomain: string) {
  const normalized = teamDomain.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const existing = jwksCache.get(normalized);
  if (existing) {
    return existing;
  }
  const jwks = createRemoteJWKSet(new URL(`https://${normalized}/cdn-cgi/access/certs`));
  jwksCache.set(normalized, jwks);
  return jwks;
}

export async function verifyAccessJwt(request: Request, env: Env): Promise<string | null> {
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token || !env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD) {
    return null;
  }

  try {
    const teamDomain = env.CF_ACCESS_TEAM_DOMAIN.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const { payload } = await jwtVerify(token, getJwks(teamDomain), {
      issuer: `https://${teamDomain}`,
      audience: env.CF_ACCESS_AUD
    });
    return typeof payload.email === 'string' ? payload.email : null;
  } catch {
    return null;
  }
}

export async function getSessionUser(request: Request, db: D1Database): Promise<UserRow | null> {
  const rawToken = getCookieValue(request, SESSION_COOKIE_NAME);
  if (!rawToken) {
    return null;
  }

  const tokenHash = await sha256Hex(rawToken);
  const row = await db
    .prepare('SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(tokenHash, new Date().toISOString())
    .first<{ user_id: string }>();

  if (!row) {
    return null;
  }

  return getUserById(db, row.user_id);
}

export async function issueSessionCookie(request: Request, db: D1Database, userId: string): Promise<string> {
  const rawToken = generateToken();
  const tokenHash = await sha256Hex(rawToken);
  const expiresAt = await createSession(db, userId, tokenHash);
  const secureFlag = isLocalRequest(request) ? '' : '; Secure';
  return `${SESSION_COOKIE_NAME}=${rawToken}; Path=/; HttpOnly; SameSite=Lax; Expires=${expiresAt.toUTCString()}${secureFlag}`;
}

export async function revokeSessionCookie(request: Request, db: D1Database): Promise<string> {
  const rawToken = getCookieValue(request, SESSION_COOKIE_NAME);
  if (rawToken) {
    await deleteSessionByHash(db, await sha256Hex(rawToken));
  }
  const secureFlag = isLocalRequest(request) ? '' : '; Secure';
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`;
}

export async function getAuthenticatedUser(request: Request, env: Env): Promise<UserRow | null> {
  if (getAuthMode(env) === 'access') {
    const email = await verifyAccessJwt(request, env);
    if (!email) {
      return null;
    }
    return getOrCreateUserByEmail(env.DB, email);
  }

  return getSessionUser(request, env.DB);
}

export const requireAuth: MiddlewareHandler<{ Bindings: Env; Variables: AppVariables }> = async (c, next) => {
  const user = await getAuthenticatedUser(c.req.raw, c.env);
  if (!user) {
    return jsonError(c, 401, 'unauthorized', 'Authentication required.');
  }
  c.set('user', user);
  await next();
};
