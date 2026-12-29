import { Pool, PoolClient, QueryResultRow } from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { developmentDatabaseStartupProblem } from './database-config.js';

let pool: Pool | undefined;

function getPool(): Pool {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is not configured in the backend environment.');
  }

  const parsedConnection = new URL(connectionString);
  if (!parsedConnection.searchParams.has('sslmode')) parsedConnection.searchParams.set('sslmode', 'require');
  const sslMode = parsedConnection.searchParams.get('sslmode');
  const hasCustomRootCert = parsedConnection.searchParams.has('sslrootcert') || Boolean(process.env.PGSSLROOTCERT);
  if (
    !parsedConnection.searchParams.has('uselibpqcompat') &&
    !hasCustomRootCert &&
    process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'true' &&
    (sslMode === 'require' || sslMode === 'prefer')
  ) {
    parsedConnection.searchParams.set('uselibpqcompat', 'true');
  }

  pool = new Pool({
    connectionString: parsedConnection.toString(),
    max: Number(process.env.DB_POOL_MAX || 5),
    idleTimeoutMillis: Number(process.env.DB_IDLE_TIMEOUT_MS || 10000),
    maxLifetimeSeconds: Number(process.env.DB_MAX_LIFETIME_SECONDS || 300),
    connectionTimeoutMillis: 15000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000
  });
  pool.on('error', (err) => {
    if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') {
      console.warn('Postgres closed an idle connection; the pool discarded it and will reconnect on the next query.');
      return;
    }
    console.error('Postgres idle pool client error:', err.message);
  });
  return pool;
}

function postgresPlaceholders(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

export const db = {
  prepare(sql: string, client?: PoolClient) {
    const text = postgresPlaceholders(sql);
    const executor = client ?? getPool();
    return {
      async all<T extends QueryResultRow = any>(...params: unknown[]): Promise<T[]> {
        return (await executor.query<T>(text, params)).rows;
      },
      async get<T extends QueryResultRow = any>(...params: unknown[]): Promise<T | undefined> {
        return (await executor.query<T>(text, params)).rows[0];
      },
      async run(...params: unknown[]): Promise<{ changes: number }> {
        const result = await executor.query(text, params);
        return { changes: result.rowCount ?? 0 };
      }
    };
  },
  async exec(sql: string): Promise<void> {
    await getPool().query(sql);
  },
  connect(): Promise<PoolClient> {
    return getPool().connect();
  },
  close(): Promise<void> {
    return pool?.end() || Promise.resolve();
  }
};

export async function initDatabase(): Promise<void> {
  const startupProblem = developmentDatabaseStartupProblem();
  if (startupProblem) throw new Error(startupProblem);
  await db.prepare('SELECT 1').get();

  const schemaPath = path.resolve(process.cwd(), 'supabase', 'migrations', '001_init.sql');
  const schema = fs.readFileSync(schemaPath, 'utf8');
  await db.exec(schema);
  // Idempotent additive migrations for live Supabase databases already initialized with 001_init.sql
  await db.exec(`
    ALTER TABLE students ADD COLUMN IF NOT EXISTS profile_photo_url TEXT;
    ALTER TABLE students ADD COLUMN IF NOT EXISTS created_by_teacher_id TEXT REFERENCES employees(id) ON DELETE SET NULL;
    ALTER TABLE students ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    ALTER TABLE uploaded_photos ADD COLUMN IF NOT EXISTS teacher_id TEXT REFERENCES employees(id) ON DELETE SET NULL;
    ALTER TABLE uploaded_photos ADD COLUMN IF NOT EXISTS class_name TEXT;
    ALTER TABLE uploaded_photos ADD COLUMN IF NOT EXISTS section TEXT;
    ALTER TABLE uploaded_photos ADD COLUMN IF NOT EXISTS attendance_id TEXT;
    ALTER TABLE teacher_attendance ADD COLUMN IF NOT EXISTS check_in_photo_url TEXT;
    ALTER TABLE teacher_attendance ADD COLUMN IF NOT EXISTS check_out_photo_url TEXT;
    ALTER TABLE teacher_attendance ADD COLUMN IF NOT EXISTS check_in_captured_at TIMESTAMPTZ;
    ALTER TABLE teacher_attendance ADD COLUMN IF NOT EXISTS check_out_captured_at TIMESTAMPTZ;
    ALTER TABLE teacher_attendance ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ;
    ALTER TABLE teacher_attendance ENABLE ROW LEVEL SECURITY;
    CREATE TABLE IF NOT EXISTS teacher_attendance_events (
      id TEXT PRIMARY KEY,
      employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      attendance_type TEXT NOT NULL CHECK (attendance_type IN ('Check-In', 'Check-Out')),
      photo_url TEXT NOT NULL,
      latitude DOUBLE PRECISION NOT NULL CHECK (latitude >= -90 AND latitude <= 90),
      longitude DOUBLE PRECISION NOT NULL CHECK (longitude >= -180 AND longitude <= 180),
      address TEXT NOT NULL,
      photo_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      captured_at TIMESTAMPTZ NOT NULL,
      submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      attendance_status TEXT NOT NULL DEFAULT 'Present' CHECK (attendance_status IN ('Present', 'Absent', 'Half Day')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_teacher_attendance_events_teacher ON teacher_attendance_events(employee_id, captured_at DESC);
    ALTER TABLE teacher_attendance_events ADD COLUMN IF NOT EXISTS photo_metadata JSONB NOT NULL DEFAULT '{}'::jsonb;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_teacher_attendance_event_day ON teacher_attendance_events(employee_id, attendance_type, ((captured_at AT TIME ZONE 'Asia/Kolkata')::date));
    ALTER TABLE teacher_attendance_events ENABLE ROW LEVEL SECURITY;
    ALTER TABLE student_attendance ADD COLUMN IF NOT EXISTS recognition_method TEXT NOT NULL DEFAULT 'Manual';
    ALTER TABLE student_attendance ADD COLUMN IF NOT EXISTS confirmation_status TEXT NOT NULL DEFAULT 'Confirmed';
    ALTER TABLE student_attendance ADD COLUMN IF NOT EXISTS confidence_score NUMERIC(5, 2);
    ALTER TABLE student_attendance ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
  `);
  const idColumn = await db.prepare(`
    SELECT data_type FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = ? AND column_name = ?
  `).get('users', 'id') as { data_type: string } | undefined;
  if (idColumn && idColumn.data_type !== 'text') {
    throw new Error('The Supabase project has the older UUID schema. Startup will not reset existing tables; apply a reviewed, backed-up migration plan before starting the backend.');
  }
}

let substitutionsCheckedOn = '';

/** Absences and substitutes apply to one date. Once it has passed, the regular timetable returns. */
export async function clearPastSubstitutions(): Promise<void> {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  if (substitutionsCheckedOn === today) return;
  await db.prepare(`
    UPDATE timetables SET is_absent_slot = 0, substitute_teacher_id = NULL, substitute_teacher_name = NULL,
      substitute_subject = NULL, substitution_date = NULL
    WHERE substitution_date < ?
  `).run(today);
  substitutionsCheckedOn = today;
}

export async function logAudit(
  actorUserId: string | null,
  actorRole: string,
  action: string,
  entityType: string,
  entityId: string | null,
  details: string
): Promise<void> {
  await db.prepare(
    'INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(`aud-${Date.now()}-${Math.floor(Math.random() * 1000)}`, actorUserId, actorRole, action, entityType, entityId, details);
}
