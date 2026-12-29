# Supabase PostgreSQL setup

The backend now uses PostgreSQL through `pg`; SQLite is no longer the active database. The connection URL belongs in this backend's local `.env` file and must never be added to frontend `.env` files or committed.

1. Open `unified-backend/.env.example` and copy its `DATABASE_URL` entry into `unified-backend/.env`.
2. Replace `<YOUR_DATABASE_PASSWORD>` with the database password from Supabase. URL-encode reserved characters in the password (for example `@`, `:`, `/`, `?`, `#`, and spaces).
3. Keep `?sslmode=require` on the URL.
4. Start the backend from `unified-backend` with `npm run dev`. Startup applies the schema and additive migrations only; it does not create users or seed demo records.
5. Provision accounts through the approved account-creation workflow. Never put individual login credentials in `.env` files.

## Vercel deployment

The local `.env` is not uploaded to Vercel. In the Vercel project that serves `sos-erp-backend`, add `DATABASE_URL` under **Settings > Environment Variables** for Production (and Preview if you use it). Use the PostgreSQL connection string from the same Supabase project. If Vercel cannot reach the direct database host, use Supabase's **Session pooler** connection string instead; retain `sslmode=require`.

Redeploy after changing environment variables. Verify `https://sos-erp-backend.vercel.app/ready` returns HTTP 200 with `{"status":"ready","database":"connected"}` before testing sign-in. If it still returns 503, inspect the Vercel function logs for the database connection or schema error. Never put `DATABASE_URL` in either frontend's environment or commit it to source control.

For staff camera attendance, configure `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` only in the backend environment. The backend creates or secures a private `teacher-attendance` Storage bucket and returns short lived signed image links after checking the teacher/admin role. Never add the service-role key to either mobile or web app configuration.

If the older UUID-based migration was already applied, the backend will stop with a schema mismatch message. Do not reset existing tables automatically; make and verify a backup, then apply a reviewed migration plan that preserves required data and security policies.

The supplied direct database hostname is IPv6-oriented. If the backend reports a network/DNS unreachable error from an IPv4-only connection, copy the **Session pooler** connection URL from the Supabase dashboard instead, retaining `sslmode=require` and the dashboard-provided username/host.

The checked-in example URI contains a password placeholder. Keep the actual URI only in the ignored backend `.env` and the Vercel environment variable; do not send it in chat.
