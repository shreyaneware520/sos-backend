# Supabase PostgreSQL setup

The backend now uses PostgreSQL through `pg`; SQLite is no longer the active database. The connection URL belongs in this backend's local `.env` file and must never be added to frontend `.env` files or committed.

1. Open `unified-backend/.env.example` and copy its `DATABASE_URL` entry into `unified-backend/.env`.
2. Replace `<YOUR_DATABASE_PASSWORD>` with the database password from Supabase. URL-encode reserved characters in the password (for example `@`, `:`, `/`, `?`, `#`, and spaces).
3. Keep `?sslmode=require` on the URL.
4. Set `ADMIN_BOOTSTRAP_EMAIL` and `ADMIN_BOOTSTRAP_PASSWORD` in the same local `.env`. The backend stores only a bcrypt hash and applies the bootstrap password once.
5. Start the backend from `unified-backend` with `npm run dev`. On startup, it applies `supabase/migrations/001_init.sql` and, if the users table is empty, inserts the app's starter records.

For staff camera attendance, configure `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` only in the backend environment. The backend creates or secures a private `teacher-attendance` Storage bucket and returns short lived signed image links after checking the teacher/admin role. Never add the service-role key to either mobile or web app configuration.

If the older UUID-based migration was already applied, the backend will stop with a schema mismatch message. Since you confirmed the Supabase project is empty, reset the old app tables in Supabase and then restart the backend so the updated text-ID schema is created.

The supplied direct database hostname is IPv6-oriented. If the backend reports a network/DNS unreachable error from an IPv4-only connection, copy the **Session pooler** connection URL from the Supabase dashboard instead, retaining `sslmode=require` and the dashboard-provided username/host.

The supplied URI still has a password placeholder, so the real connection cannot be tested until the local `.env` contains the actual password. Do not send the password in chat.
