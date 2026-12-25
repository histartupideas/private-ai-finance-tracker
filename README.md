# Private AI Finance Tracker

Open-source personal finance tracker that deploys to your own Cloudflare account. No bank sync, no third-party AI API keys, and zero servers to manage.

## Stack

- **Cloudflare Workers** (`Hono` + `Zod` + TypeScript)
- **Cloudflare D1** (SQLite database with automatic migrations)
- **Cloudflare Workers AI** (Whisper + LLM intent parsing)
- **Preact + Vite** (mobile-first PWA)
- **Auth**: First-run owner Passkey (WebAuthn), with optional Cloudflare Access mode (`AUTH_MODE=access`)

## Local Development

```bash
npm install
npm run db:migrate:local
npm run dev
```

## Deploy to Your Cloudflare Account

Click below to deploy your own private copy directly to your Cloudflare account:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/histartupideas/private-ai-finance-tracker)

Cloudflare will clone the repo, create the D1 database, bind Workers AI, run migrations, and publish your private web app URL.

## Optional Cloudflare Access Mode

Set these Worker environment variables if you prefer Cloudflare Access instead of passkeys:

- `AUTH_MODE=access`
- `CF_ACCESS_TEAM_DOMAIN=your-team.cloudflareaccess.com`
- `CF_ACCESS_AUD=your-access-aud-tag`
