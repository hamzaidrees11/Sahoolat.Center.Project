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
The setup command creates the database and rebuilds its demo tables, so running
it again will replace the existing contents. Demo accounts use the password
`Password123`. Check the app at `http://localhost:3000`; database health is
available at `http://localhost:3000/health/db`.
