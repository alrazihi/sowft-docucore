# Local development setup

## Prerequisites

- **Node.js 24** (the codebase uses `node:sqlite`) and npm.
- Optional, only for PostgreSQL mode/tests: **PostgreSQL 16**.

No native Tesseract binary is required for the default service:
Tesseract.js (WASM) runs in-process and fetches language data
(eng/ara/fra) at runtime. For offline language packs see
`scripts/install-language-packs.js`.

## Install and run

Linux/macOS:

```bash
git clone https://github.com/alrazihi/sowft-docucore.git
cd multilingual-ocr-service
npm ci
cp .env.example .env        # edit values; set API_KEYS
npm start                   # node app.js  (PORT default 5000)
```

Windows (PowerShell):

```powershell
git clone https://github.com/alrazihi/sowft-docucore.git
Set-Location multilingual-ocr-service
npm ci
Copy-Item .env.example .env # edit values; set API_KEYS
$env:API_KEYS = "dev-key"
npm start
```

Scripts: `npm start` (`node app.js`), `npm run dev`
(`node --watch app.js`), `npm test`, `npm run evaluate` (benchmark
corpus harness — see `benchmarks/README.md`).

## Configuration

All configuration is environment-driven; see `.env.example` for the
annotated list and the README configuration table. Key points:

- `API_KEYS` (comma-separated) is required for authenticated API
  access; JWTs are signed with `OAUTH_SECRET`.
- Durable SQLite across restarts requires `DATABASE_PATH`
  (e.g. `./data/ocr.db`); without it (and without
  `PERSISTENCE_ENABLED=true`) persistence is in-memory only.
  `PERSISTENCE_REQUIRED=true` makes startup fail if the database
  cannot be opened.
- PostgreSQL is **opt-in only**: `POSTGRES_ENABLED=true` plus
  `PERSISTENCE_BACKEND=postgres` and a valid `DATABASE_URL`
  (as the `ocr_app` role). `DATABASE_URL` alone never selects it.
  Bootstrap roles with `scripts/postgres-bootstrap-roles.sql`, then
  `node scripts/postgres-migrate.js`. Runbook:
  `docs/phase4c/PHASE4C_1_OPERATIONS.md`.

## Verify

```bash
curl http://localhost:5000/health
npm test
```

Smoke test the OCR endpoint:

```bash
curl -F "file=@image.png" -F "lang=eng" http://localhost:5000/ocr
```

## Using the UI from a phone

On the same Wi-Fi, browse to `http://<your-LAN-IP>:5000/` — the UI is
responsive (off-canvas sidebar below 900px, single-column cards below
560px) and uploads/OCR work over plain HTTP.

One caveat: the in-app **Scan with camera** buttons (Document Inbox,
OCR Studio) use `getUserMedia`, which browsers only allow in a
**secure context** — `https://…` or `http://localhost`. Over a LAN-IP
`http://` address the buttons explain this instead of opening the
camera. Options:

- Use **Select files** on the phone: the mobile picker offers the
  camera directly (Zone Template image inputs also carry
  `capture="environment"`), and photos upload as usual. (Live capture
  encodes PNG, which also avoids HEIC photos some phones produce.)
- Or serve the UI over HTTPS (reverse proxy / tunnel terminating TLS
  in front of the app) and open the `https://` address on the phone —
  then live scanning, including retake/use review, works in-app.

No extra environment variables are needed; scanning is client-side
only and scanned images go through the existing `/ocr` endpoints.

## Alternate entry point

`app.modular.js` (port 5001) is a non-default wiring of the modular
pipeline. It is not started by `npm start`. It serves the same
bundled UI and local-account auth surface as `app.js` (login,
per-user key → RBAC translation, dev-key shim) plus the same
health/version/metrics probes, and refuses to start in production
with missing/placeholder secrets exactly like the default entry
point; the legacy `/ocr` and `/text/*` routes remain `app.js`-only.
See `docs/architecture/application-structure.md`.

## Docker

See `docs/deployment/docker.md`.
