import { Hono } from 'hono';
import { requireAuth } from './lib/auth';
import { isSameOriginWrite, jsonError } from './lib/http';
import { authRoutes } from './routes/auth';
import { planRoutes } from './routes/plan';
import { trackerRoutes } from './routes/tracker';
import type { AppVariables, Env } from './types';

const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

app.use('/api/*', async (c, next) => {
  if (!isSameOriginWrite(c.req.raw)) {
    return jsonError(c, 403, 'forbidden_origin', 'Cross-origin write rejected.');
  }
  await next();
});

app.get('/api/health', (c) => c.json({ ok: true }));
app.route('/api/auth', authRoutes);
app.route('/api', planRoutes);
app.route('/api', trackerRoutes);

app.get('/api/me', requireAuth, (c) => {
  const user = c.get('user');
  return c.json({
    id: user.id,
    currency: user.currency,
    timezone: user.timezone,
    onboarded: Boolean(user.onboarded_at)
  });
});

app.all('/api/*', (c) => jsonError(c, 404, 'not_found', 'API route not found.'));

app.onError((_err, c) => {
  return jsonError(c, 500, 'internal_error', 'Something went wrong.');
});

export default app;
