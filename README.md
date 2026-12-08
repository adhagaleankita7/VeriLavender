# VeriLavender — Apify Email Verification Dashboard

A standalone, premium lavender-themed web app for verifying business lead emails
through an Apify Email Verification Actor. Upload a CSV, auto-detect the email
column, verify every address, watch live progress, and export clean results —
all powered by real Apify API responses (no mock data).

## Features

- **Lavender dashboard** — totals for uploaded, verified, valid, invalid, risky
  and unknown emails, plus live Apify account balance.
- **CSV upload** — automatic email-column detection with manual override,
  full original-column preservation, and a data preview.
- **Real Apify integration** — token kept server-side; test-connection and
  live balance from `GET /users/me/limits`; errors surfaced clearly.
- **Email verification** — runs the configured Actor, polls run status,
  streams interim results, de-duplicates jobs, and handles timeouts/failures.
- **Live progress** — total, processed, remaining, per-status counts and %.
- **Searchable results** — filter by status, search across all columns, and
  download Complete / Valid / Invalid / Risky CSVs (original data + result
  columns, correctly joined by email).
- **History** — every job saved to disk with summary and downloadable exports.

## Tech stack

- Node.js (>= 18.17, ESM) + Express
- `multer` (uploads), `csv-parse` / `csv-stringify` (CSV), `dotenv` (config)
- Vanilla HTML/CSS/JS frontend (no build step)
- File-based job/upload store under `data/`

## Project structure

```
server/
  index.js     Express API + static hosting
  config.js    Environment config
  apify.js     Apify API client (connection, balance, Actor runs, datasets)
  csv.js       CSV parse / email detection / export
  store.js     File-based persistence (uploads, jobs, stats)
  verify.js    Verification runner, status normalisation, result join
public/
  index.html   Dashboard shell
  styles.css   Lavender theme
  app.js       Frontend logic
.env.example   Configuration template
```

## Setup

1. **Install dependencies**

   ```bash
   npm install
   ```

2. **Configure environment**

   ```bash
   cp .env.example .env
   ```

   Then edit `.env` and set at minimum:

   ```ini
   APIFY_TOKEN=your_apify_api_token
   ```

   Get a token from **Apify Console → Settings → Integrations → API tokens**
   (<https://console.apify.com/account/integrations>).

3. **Choose an email verification Actor**

   The default is a public email verifier:

   ```ini
   APIFY_ACTOR_ID=michael.g/email-verifier-validator
   APIFY_INPUT_EMAIL_FIELD=emails
   APIFY_INPUT_EMAIL_AS_STRING=false
   ```

   To use a different Actor, set `APIFY_ACTOR_ID` (format
   `username/actor-name` or `username~actor-name`) and set
   `APIFY_INPUT_EMAIL_FIELD` to the input field it expects. If it wants the
   emails as one newline-joined string, set `APIFY_INPUT_EMAIL_AS_STRING=true`.

4. **Run**

   ```bash
   npm start        # production
   npm run dev      # auto-reload on file changes
   ```

   Open <http://localhost:3000>.

## Deploy to Render

This app needs a long-running server (Apify run polling) and a persistent disk
to store uploads/jobs, so it is **not suitable for serverless platforms like
Vercel**. `render.yaml` is included for one-click Blueprint deploys.

1. Push this repository to GitHub.
2. On [Render](https://render.com): **New → Blueprint**, pick this repo.
3. When prompted, set `APIFY_TOKEN` (marked `sync: false`).
4. Deploy. A persistent disk is mounted at `/var/data` (`DATA_DIR`).

Alternatively create a **Web Service** with build `npm install`, start
`node server/index.js`, and add a disk mounted at the `DATA_DIR` path.

## Workflow

CSV Upload → Email Detection → Apify Connection → Balance Display →
Email Verification → Live Results → CSV Download.

1. **Upload CSV** — click or drag a `.csv` file. The app detects the email
   column and shows total rows, valid entries and a preview. Override the
   column with the dropdown if needed.
2. **Test Connection** — confirms your token and shows the connected account.
3. **Balance** — the dashboard shows remaining monthly usage budget from Apify.
4. **Start Verification** — sends unique emails to the Actor and begins polling.
5. **Live progress** — status updates every few seconds.
6. **Results** — search, filter by Valid / Invalid / Risky / Unknown, and export.

## Configuration reference

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `APIFY_TOKEN` | — | **Required.** Apify API token |
| `APIFY_API_BASE_URL` | `https://api.apify.com/v2` | API base URL |
| `APIFY_ACTOR_ID` | `michael.g/email-verifier-validator` | Verification Actor |
| `APIFY_INPUT_EMAIL_FIELD` | `emails` | Actor input field for emails |
| `APIFY_INPUT_EMAIL_AS_STRING` | `false` | Send emails as string vs array |
| `APIFY_MAX_EMAILS_PER_JOB` | `250000` | Max unique emails per job |
| `APIFY_MAX_CHARGE_USD` | — | Optional per-run spend cap |
| `APIFY_RUN_TIMEOUT_SECS` | `1800` | Actor run timeout |
| `POLL_INTERVAL_MS` | `3000` | Status poll interval |
| `MAX_UPLOAD_MB` | `40` | Max CSV upload size |
| `DATA_DIR` | `data` | Storage directory |

## Security notes

- The Apify token lives only in `.env` on the server and is **never** sent to
  the browser or logged.
- `.env` and `data/` are git-ignored.
- Uploads are validated (CSV only, size-limited) and filenames are not trusted
  for paths.
- Exported CSV cells are sanitised against spreadsheet formula injection.
- Jobs are de-duplicated: a second start for the same file + column while one
  is running returns HTTP 409.

## Troubleshooting

- **"Apify is not configured"** — `APIFY_TOKEN` is missing in `.env`; restart
  the server after adding it.
- **"Could not reach Apify"** — check network/API base URL; the message from
  Apify is shown in the dashboard.
- **Actor returns no results** — verify `APIFY_ACTOR_ID` and
  `APIFY_INPUT_EMAIL_FIELD` match the Actor's input schema.
- **Balance shows `—`** — the token may lack permission or the limit endpoint
  changed; the error message is displayed on the balance card.
