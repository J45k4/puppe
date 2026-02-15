# puppyrestaurant

## Run

```bash
bun run index.ts
```

## What the server does

- Runs manager agent: `Puppe the manager` (via `@openai/codex-sdk`)
- Stores data in SQLite (`puppyrestaurant.db` by default)
- Receives Telegram feedback and stores customers + conversation history + feedback
- Every Sunday wakes manager to generate next week menu
- Keeps pages updated:
  - `/menu`
  - `/shoppinglist`
  - `/instructions`

## Endpoints

- `GET /health`
- `GET /menu`
- `GET /shoppinglist`
- `GET /instructions`
- `POST /feedback`
- `POST /menu/regenerate`
- `POST /telegram/webhook` (or custom path from env)

## Environment variables

- `PORT` (default: `3000`)
- `DB_PATH` (default: `puppyrestaurant.db`)
- `CODEX_API_KEY` (required for Codex SDK; `OPENAI_API_KEY` also works)
- `CODEX_MODEL` (optional)
- `CODEX_BASE_URL` (optional)
- `SUNDAY_HOUR` (default: `9`)
- `SUNDAY_MINUTE` (default: `0`)
- `TELEGRAM_BOT_TOKEN` (required to enable Telegram)
- `TELEGRAM_MODE` (`polling` default, or `webhook`)
- `TELEGRAM_WEBHOOK_PATH` (default: `/telegram/webhook`)
- `TELEGRAM_WEBHOOK_SECRET` (optional but recommended)

Example:

```bash
PORT=3000 \
DB_PATH=puppyrestaurant.db \
CODEX_API_KEY=... \
CODEX_MODEL=gpt-5 \
TELEGRAM_BOT_TOKEN=... \
TELEGRAM_WEBHOOK_SECRET=my-secret \
bun run index.ts
```

Register Telegram webhook:

```bash
curl -X POST "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://your-domain/telegram/webhook","secret_token":"my-secret"}'
```

Manual menu regeneration:

```bash
curl -X POST http://localhost:3000/menu/regenerate \
  -H "Content-Type: application/json" \
  -d '{"reason":"Customer asked for lighter Tuesday meals"}'
```
