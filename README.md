# YourMiniDB

Lightweight cross-platform desktop database client built with **Tauri v2 (Rust)** and **React + TypeScript + Tailwind CSS**.

Inspired by DBeaver's core workflow:

- **Multiple DB connections** — PostgreSQL, MySQL/MariaDB, SQLite side by side
- **Fast data viewer** — virtualized table, custom pagination (default 200, no upper cap, All Rows mode), server-side sort & WHERE filter
- **Backup & Restore** — full native CLI option surface for `pg_dump` / `pg_restore` / `mysqldump` / `mysql`, plus native SQLite online backup, with live command preview, streaming console, and cancel

## Develop

```bash
npm install
npm run tauri dev
```

## Build

```bash
npm run build
cd src-tauri && cargo check
npm run tauri build
```

## Releases

Pushing to `main` triggers `.github/workflows/release.yml`, which builds installers on Linux/Windows/macOS and publishes them to the GitHub Release tagged `latest`.

## Settings

CLI binary paths (`pg_dump`, `pg_restore`, `mysqldump`, `mysql`, `sqlite3`) auto-detect from `PATH` and can be overridden in **Settings**. Passwords are stored in the OS credential manager via `keyring`.

## License

[MIT](LICENSE) © DamarKusumo

Free to use, modify, and fork. Redistributions must keep the copyright notice and license (credit to the original author).
