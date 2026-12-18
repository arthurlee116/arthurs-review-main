# Arthur's Review

Arthur's Review is a single-user Next.js publication app for Arthur's writing. Public content is read from SQLite metadata plus Markdown body files under `DATA_DIR`; editing happens in the private `/studio` backend.

## Local Setup

```bash
pnpm install
pnpm db:migrate
pnpm seed
pnpm dev
```

Required environment variables:

- `DATA_DIR`: persistent app data directory, for example `./data`
- `SITE_URL`: canonical public URL, for example `https://blog.leesaitool.com`
- `ADMIN_PASSWORD_HASH`: generated with `pnpm hash-password`
- `SESSION_SECRET`: 32+ random characters

See `.env.example` and `deploy/production.env.example`.

## Web Analytics

Cloudflare Web Analytics uses the official script on public pages only. Studio
pages and the `studio.*` hostname are excluded. SPA tracking is provided by the
beacon itself; no cookies or custom event collector are added.

Set the optional `NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_TOKEN` before `pnpm build`.
For production, set the GitHub repository variable with the same name; Deploy
passes it into the image build. This is a public site identifier, not an API key.
Leave it blank to disable analytics, then rebuild and deploy. Runtime container
environment changes alone cannot change a token baked into the frontend.
Use manual snippet installation in Cloudflare and keep automatic injection off.

Playwright intercepts beacon scripts and uploads across the suite. The analytics
tests load the current official script but intercept every upload. If a local
network blocks the script download, `E2E_CLOUDFLARE_BEACON_PATH` can point to an
official script downloaded through an accessible connection.

## Verification

```bash
pnpm verify          # the gate: lint + unit + Playwright against locally built production images
pnpm verify --skip-e2e
pnpm test:e2e        # Playwright against `next dev` instead of the production image
```

The deploy workflow runs no tests. Pull requests run the same gate in `dependencies.yml` (with Docker), and Dependabot minor/patch updates merge and deploy once it passes. `pnpm verify` (`scripts/verify-local.sh`) is also the `.githooks/pre-push` hook for pushes to `main` (installed by `pnpm install`; bypass with `SKIP_VERIFY=1`). It needs Apple `container` on macOS.

## Deployment

Production is designed for Docker Compose on the VPS behind Caddy:

```bash
ssh arthurs-review-vps 'bash -s' < scripts/server-bootstrap.sh
REMOTE=arthurs-review-vps ./scripts/deploy.sh
```

Runtime data is mounted at `/var/www/arthurs-review/data` on the host and `/data` in the app container. Caddy serves `blog.leesaitool.com` with automatic HTTPS.

Pushes to `main` deploy through GitHub Actions (build → push → deploy; no tests, see Verification). Required repository secrets:

- `DEPLOY_SSH_PRIVATE_KEY`: private key allowed to SSH into the VPS
- `PRODUCTION_ENV`: contents of `deploy/production.env`
- `ADMIN_PASSWORD_HASH`, `SESSION_SECRET`, `WORKER_REVALIDATE_SECRET`

Optional repository variables: `DEPLOY_HOST`, `DEPLOY_REMOTE`, `DEPLOY_APP_DIR`.

## Backups

`scripts/server-bootstrap.sh` installs a daily cron job named `arthurs-review-backup`.

Manual backup:

```bash
DATA_DIR=/var/www/arthurs-review/data BACKUP_DIR=/var/www/arthurs-review/backups APP_DIR=/opt/arthurs-review scripts/backup-data.sh
```

Each archive contains an online SQLite snapshot plus `markdown/`, `uploads/`, `proofs/`, and a SHA-256 manifest. Verify one without restoring it:

```bash
scripts/verify-backup.sh /var/www/arthurs-review/backups/arthurs-review-YYYYMMDDTHHMMSSZ.tar.gz
```

The VPS keeps 30 days of daily archives. `.github/workflows/backup.yml` also downloads, verifies, and stores the latest archive as a 14-day GitHub Actions artifact so a server loss does not take the only backup with it.

### Public languages

Public pages use `/zh` and `/en`. Unprefixed reader URLs redirect with a manual language cookie taking precedence over the visitor IP (CN/HK/MO/TW use Chinese; other or unknown addresses use English). Explicit language URLs stay in that language. A complete English title and body enable English article display; otherwise the public UI keeps its chosen language and the article falls back to Chinese. Studio and proof downloads retain their existing URLs.

Country lookup uses the local DB-IP Country Lite database at `DATA_DIR/geoip/country.mmdb` (optional `GEOIP_DATABASE_PATH` override). Run `pnpm geoip:update` for local development. Deployment prepares it before starting the app and installs a daily check that fetches each new monthly edition. Downloads verify the decompressed database against the SHA-1 checksum published on DB-IP's official download page and require a valid country MMDB; failures keep the previous database. Attribution appears in the footer. Production accepts the `X-Real-IP` set by Caddy; do not expose the app port directly to the internet.

Public RSS feeds: `/zh/feed.xml`, `/en/feed.xml`; `/feed.xml` remains the legacy Chinese feed with stable item GUIDs. `about` and `rssDescription` are the existing English settings; `aboutZh` and `rssDescriptionZh` provide Chinese text.
