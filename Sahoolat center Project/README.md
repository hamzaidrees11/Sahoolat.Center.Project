# Sahoolat Center

A beginner-friendly Node.js and Express starter for Sahoolat Center.
The website uses plain HTML, custom CSS, and vanilla JavaScript.
The app connects to MySQL 8 for its core schema and demo data.

## Folder structure

- `public/` — Browser files: HTML pages, CSS, JavaScript, and images.
- `routes/` — Express route files.
- `config/` — Application configuration.
- `database/` — Database-related files.
- `storage/uploads/` — Uploaded files.
- `storage/generated/` — Generated files.
- `storage/logs/` — Application logs.
- `docs/` — Project documentation.

## Run locally

```bash
npm install
npm run db:setup
npm run dev
```

Set `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, and `DB_PASS` in `.env` first.
Set a private `SESSION_SECRET` before deploying; `OTP_MODE=screen` displays
registration OTPs for local testing only.
The setup command creates the database and rebuilds its demo tables, so running
it again will replace the existing contents. Demo accounts use the password
`Password123`. Check the app at `http://localhost:3000`; database health is
available at `http://localhost:3000/health/db`.

## Authentication smoke test

Open `/` for the Citizen login and registration options. Staff and executives
use the separate link in the page header to choose their role and log in; their
accounts must be provisioned by an Admin. Citizens can register and verify the
displayed demo OTP. The selected role must match the account at login. Five
incorrect password attempts temporarily lock that account for 15 minutes. To
test role protection, log in as a Citizen and request `/api/admin/ping` (403);
log in as an Admin and request the same endpoint (200).
