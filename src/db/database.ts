import { randomBytes } from 'node:crypto';
import { Pool, PoolClient, QueryResultRow } from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';

let pool: Pool | undefined;
let transactionClient: PoolClient | undefined;

function getPool(): Pool {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is not configured. Add it to the Vercel project environment variables.');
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
    const executor = client ?? transactionClient ?? getPool();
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
    throw new Error('The Supabase project has the older UUID schema. Because the project is empty, reset the old app tables and reapply supabase/migrations/001_init.sql before starting the backend.');
  }
  const client = await getPool().connect();
  transactionClient = client;
  try {
    await client.query('BEGIN');
    await seedInitialData();
    await ensureBootstrapAccounts();
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    transactionClient = undefined;
    client.release();
  }
}

interface BootstrapAccountConfig {
  role: 'admin' | 'teacher' | 'student';
  settingKey: string;
  email: string;
  password: string | undefined;
  defaultUserId: string;
  fullName: string;
  designation: string;
  envPasswordKey: string;
}

async function ensureBootstrapRoleAccount(cfg: BootstrapAccountConfig): Promise<void> {
  if (!cfg.password) return;
  if (cfg.password.length < 12) {
    throw new Error(`${cfg.envPasswordKey} must contain at least 12 characters.`);
  }

  const marker = await db.prepare('SELECT value FROM system_settings WHERE key = ?').get(cfg.settingKey) as { value: string } | undefined;
  if (marker?.value === cfg.email) return;

  const hash = bcrypt.hashSync(cfg.password, 10);
  const existing = await db.prepare('SELECT id, role FROM users WHERE lower(email) = ?').get(cfg.email) as { id: string; role: string } | undefined;
  if (existing && existing.role !== cfg.role) {
    throw new Error(`${cfg.email} is already assigned to a "${existing.role}" account, expected "${cfg.role}".`);
  }

  let targetUserId = existing?.id;
  if (existing) {
    await db.prepare('UPDATE users SET password_hash = ?, is_active = 1 WHERE id = ?').run(hash, existing.id);
  } else {
    targetUserId = cfg.defaultUserId;
    await db.prepare('INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)').run(targetUserId, cfg.email, hash, cfg.role);
    await db.prepare('INSERT INTO profiles (user_id, full_name, designation) VALUES (?, ?, ?) ON CONFLICT (user_id) DO NOTHING').run(
      targetUserId, cfg.fullName, cfg.designation
    );
  }

  if (cfg.role === 'teacher' && targetUserId) {
    await db.prepare("UPDATE employees SET user_id = ?, email = ? WHERE id = 'emp-1' AND (user_id IS NULL OR user_id = ?)").run(
      targetUserId, cfg.email, targetUserId
    );
  } else if (cfg.role === 'student' && targetUserId) {
    await db.prepare("UPDATE students SET user_id = ? WHERE id = 'std-1' AND (user_id IS NULL OR user_id = ?)").run(
      targetUserId, targetUserId
    );
  }

  await db.prepare('INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value').run(
    cfg.settingKey, cfg.email
  );
}

async function ensureBootstrapAccounts(): Promise<void> {
  const accounts: BootstrapAccountConfig[] = [
    {
      role: 'admin',
      settingKey: 'admin_bootstrap_email',
      email: (process.env.ADMIN_BOOTSTRAP_EMAIL || 'admin.katol@sos.edu.in').trim().toLowerCase(),
      password: process.env.ADMIN_BOOTSTRAP_PASSWORD,
      defaultUserId: 'usr-admin-1',
      fullName: 'Dr. Rajesh Patil',
      designation: 'Principal & Admin',
      envPasswordKey: 'ADMIN_BOOTSTRAP_PASSWORD'
    },
    {
      role: 'teacher',
      settingKey: 'teacher_bootstrap_email',
      email: (process.env.TEACHER_BOOTSTRAP_EMAIL || 'faculty.katol@sos.edu.in').trim().toLowerCase(),
      password: process.env.TEACHER_BOOTSTRAP_PASSWORD,
      defaultUserId: 'usr-tch-1',
      fullName: 'Mr. Rajesh Verma',
      designation: 'Senior Teacher • Class Teacher X-B',
      envPasswordKey: 'TEACHER_BOOTSTRAP_PASSWORD'
    },
    {
      role: 'student',
      settingKey: 'student_bootstrap_email',
      email: (process.env.STUDENT_BOOTSTRAP_EMAIL || 'student.katol@sos.edu.in').trim().toLowerCase(),
      password: process.env.STUDENT_BOOTSTRAP_PASSWORD,
      defaultUserId: 'usr-std-1',
      fullName: 'Aarav Sharma',
      designation: 'Class X-B • Roll No. 14',
      envPasswordKey: 'STUDENT_BOOTSTRAP_PASSWORD'
    }
  ];

  for (const account of accounts) {
    await ensureBootstrapRoleAccount(account);
  }
}

async function seedInitialData(): Promise<void> {
  const userCount = (await db.prepare('SELECT COUNT(*) as cnt FROM users').get() as { cnt: number }).cnt;
  if (userCount > 0) return;

  const defaultPassHash = bcrypt.hashSync(randomBytes(32).toString('hex'), 10);

  // 1. Seed Users
  const insertUser = db.prepare(
    'INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)'
  );
  const insertProfile = db.prepare(
    'INSERT INTO profiles (user_id, full_name, phone, address, designation) VALUES (?, ?, ?, ?, ?)'
  );

  // Primary Admin
  await insertUser.run('usr-admin-1', 'admin.katol@sos.edu.in', defaultPassHash, 'admin');
  await insertProfile.run('usr-admin-1', 'Dr. Rajesh Patil', '+91 98220 11001', 'SOS Campus, Katol', 'Principal & Admin');

  // Primary Teacher (Mr. Rajesh Verma)
  await insertUser.run('usr-tch-1', 'faculty.katol@sos.edu.in', defaultPassHash, 'teacher');
  await insertProfile.run('usr-tch-1', 'Mr. Rajesh Verma', '+91 98223 99812', 'Civil Lines, Katol', 'Senior Teacher • Class Teacher X-B');

  // Secondary Teachers (for substitution testing)
  await insertUser.run('usr-tch-2', 'kavita.kulkarni@sos.edu.in', defaultPassHash, 'teacher');
  await insertProfile.run('usr-tch-2', 'Mrs. Kavita Kulkarni', '+91 98231 66540', 'Station Road, Katol', 'PGT Mathematics & Science');

  await insertUser.run('usr-tch-3', 'prakash.patil@sos.edu.in', defaultPassHash, 'teacher');
  await insertProfile.run('usr-tch-3', 'Mr. Prakash Patil', '+91 94221 88765', 'Shivaji Nagar, Katol', 'TGT General Science');

  await insertUser.run('usr-tch-4', 'neha.sharma@sos.edu.in', defaultPassHash, 'teacher');
  await insertProfile.run('usr-tch-4', 'Ms. Neha Sharma', '+91 98901 55432', 'Gandhi Chowk, Katol', 'Computer Science Faculty');

  // Primary Student (Aarav Sharma / Roll 14, Class X-B)
  await insertUser.run('usr-std-1', 'student.katol@sos.edu.in', defaultPassHash, 'student');
  await insertProfile.run('usr-std-1', 'Aarav Sharma', '+91 94221 55670', 'Near Gandhi Chowk, Katol, Maharashtra', 'Class X-B • Roll No. 14');

  // 2. Seed Employees (Teaching, Admin, Support)
  const insertEmp = db.prepare(`
    INSERT INTO employees (
      id, user_id, employee_id, name, email, phone, department, role_title,
      qualification, assigned_class, assigned_sections, subjects, joining_date, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  await insertEmp.run(
    'emp-1', 'usr-tch-1', 'EMP-1043', 'Mr. Rajesh Verma', 'faculty.katol@sos.edu.in',
    '+91 98223 99812', 'Teaching', 'Senior Mathematics Faculty', 'M.Sc. Mathematics, B.Ed.',
    'Class X-B', JSON.stringify(['A', 'B', 'C']), JSON.stringify(['Mathematics', 'Physics']),
    '2018-06-15', 'Active'
  );
  await insertEmp.run(
    'emp-2', 'usr-tch-2', 'EMP-1044', 'Mrs. Kavita Kulkarni', 'kavita.kulkarni@sos.edu.in',
    '+91 98231 66540', 'Teaching', 'PGT Mathematics', 'M.Sc., B.Ed.',
    'Class XII-A', JSON.stringify(['A', 'B']), JSON.stringify(['Mathematics', 'Physics & Science']),
    '2019-07-01', 'Active'
  );
  await insertEmp.run(
    'emp-3', 'usr-tch-3', 'EMP-1045', 'Mr. Prakash Patil', 'prakash.patil@sos.edu.in',
    '+91 94221 88765', 'Teaching', 'TGT Science', 'B.Sc., B.Ed.',
    'Class IX-A', JSON.stringify(['A', 'C']), JSON.stringify(['Science (Physics)', 'General Science']),
    '2020-08-10', 'Active'
  );
  await insertEmp.run(
    'emp-4', 'usr-tch-4', 'EMP-1046', 'Ms. Neha Sharma', 'neha.sharma@sos.edu.in',
    '+91 98901 55432', 'Teaching', 'Computer Science Faculty', 'MCA, B.Ed.',
    'Class VIII-A', JSON.stringify(['A', 'B']), JSON.stringify(['Computer Applications', 'English Literature']),
    '2021-06-20', 'Active'
  );
  await insertEmp.run(
    'emp-5', 'usr-admin-1', 'EMP-1001', 'Dr. Rajesh Patil', 'admin.katol@sos.edu.in',
    '+91 98220 11001', 'Admin', 'Principal & Administrator', 'Ph.D. Education',
    'All Campus', JSON.stringify(['A', 'B', 'C']), JSON.stringify([]),
    '2015-04-01', 'Active'
  );
  await insertEmp.run(
    'emp-6', null, 'EMP-1118', 'Prakash Wankhede', 'prakash.wankhede@sos.edu.in',
    '+91 98901 55499', 'Support', 'Lab & IT Support', 'B.E. IT',
    'IT Lab', JSON.stringify([]), JSON.stringify([]),
    '2020-08-20', 'Active'
  );

  // Employee Documents
  const insertDoc = db.prepare(`
    INSERT INTO employee_documents (id, employee_id, doc_type, file_name, file_url, mime_type, size_bytes, verified, uploaded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  await insertDoc.run('doc-1', 'emp-1', 'ID Proof', 'Aadhaar_Rajesh_Verma.pdf', '/uploads/docs/sample-id.pdf', 'application/pdf', 245000, 1, '15 Jun 2018');
  await insertDoc.run('doc-2', 'emp-1', 'Qualification', 'MSc_BEd_Certificate.pdf', '/uploads/docs/sample-deg.pdf', 'application/pdf', 512000, 1, '15 Jun 2018');
  await insertDoc.run('doc-3', 'emp-2', 'Joining Letter', 'Joining_Letter_1044.pdf', '/uploads/docs/sample-join.pdf', 'application/pdf', 180000, 1, '01 Jul 2019');

  // 3. Seed Classes & Sections
  const insertClass = db.prepare('INSERT INTO classes (id, name, grade_number, wing, room_number, class_teacher_name) VALUES (?, ?, ?, ?, ?, ?)');
  const insertSection = db.prepare('INSERT INTO sections (id, class_id, name, capacity) VALUES (?, ?, ?, ?)');

  const classesData = [
    ['cls-10', 'Class X', '10', 'Secondary', 'Room 204', 'Mr. Rajesh Verma', ['A', 'B']],
    ['cls-9', 'Class IX', '09', 'Secondary', 'Room 104', 'Mr. Prakash Patil', ['A', 'B']],
    ['cls-7', 'Class VII', '07', 'Middle', 'Room 301', 'Ms. Neha Sharma', ['A', 'C']],
    ['cls-12', 'Class XII', '12', 'Senior Secondary', 'Room 302', 'Mrs. Kavita Kulkarni', ['A', 'B']]
  ] as const;

  for (const [cid, cname, grade, wing, room, cteacher, secs] of classesData) {
    await insertClass.run(cid, cname, grade, wing, room, cteacher);
    for (const sec of secs) {
      await insertSection.run(`${cid}-${sec}`, cid, sec, 45);
    }
  }

  // 4. Seed Subjects
  const insertSubject = db.prepare('INSERT INTO subjects (id, code, name, type, applicable_classes) VALUES (?, ?, ?, ?, ?)');
  await insertSubject.run('sub-math', 'MAT-101', 'Mathematics', 'Core', JSON.stringify(['Class VII', 'Class IX', 'Class X', 'Class XII']));
  await insertSubject.run('sub-sci', 'SCI-102', 'Science (Physics)', 'Core', JSON.stringify(['Class VII', 'Class IX', 'Class X']));
  await insertSubject.run('sub-eng', 'ENG-103', 'English Literature', 'Core', JSON.stringify(['Class VII', 'Class IX', 'Class X', 'Class XII']));
  await insertSubject.run('sub-sst', 'SST-104', 'Social Studies', 'Core', JSON.stringify(['Class IX', 'Class X']));
  await insertSubject.run('sub-cs', 'CS-105', 'Computer Applications', 'Elective', JSON.stringify(['Class IX', 'Class X', 'Class XII']));
  await insertSubject.run('sub-hin', 'HIN-106', 'Hindi Language', 'Core', JSON.stringify(['Class VII', 'Class IX', 'Class X']));

  // 5. Seed Teacher Allocations
  const insertAlloc = db.prepare('INSERT INTO teacher_allocations (id, teacher_id, teacher_name, class_name, section, subject_name) VALUES (?, ?, ?, ?, ?, ?)');
  await insertAlloc.run('alloc-1', 'emp-1', 'Mr. Rajesh Verma', 'Class X', 'B', 'Mathematics');
  await insertAlloc.run('alloc-2', 'emp-1', 'Mr. Rajesh Verma', 'Class X', 'A', 'Mathematics');
  await insertAlloc.run('alloc-3', 'emp-1', 'Mr. Rajesh Verma', 'Class IX', 'A', 'Mathematics');
  await insertAlloc.run('alloc-4', 'emp-3', 'Mr. Prakash Patil', 'Class X', 'B', 'Science (Physics)');
  await insertAlloc.run('alloc-5', 'emp-4', 'Ms. Neha Sharma', 'Class X', 'B', 'Computer Applications');

  // 6. Seed Students
  const insertStudent = db.prepare(`
    INSERT INTO students (id, user_id, admission_no, roll_no, name, gender, class_name, section, parent_name, contact_number, address, dob, blood_group, house, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const seedStudents = [
    ['std-1', 'usr-std-1', 'SOS-24-1014', '14', 'Aarav Sharma', 'Male', 'Class X', 'B', 'Vikas Sharma', '+91 94221 55670', 'Near Gandhi Chowk, Katol', '2009-04-12', 'B+', 'Nalanda'],
    ['std-2', null, 'SOS-24-1001', '01', 'Aaditya Joshi', 'Male', 'Class X', 'B', 'Ramesh Joshi', '+91 94221 55671', 'Station Road, Katol', '2009-02-18', 'O+', 'Takshashila'],
    ['std-3', null, 'SOS-24-1002', '02', 'Ananya Kulkarni', 'Female', 'Class X', 'B', 'Sanjay Kulkarni', '+91 94221 55672', 'Shivaji Nagar, Katol', '2009-06-25', 'A+', 'Nalanda'],
    ['std-4', null, 'SOS-24-1003', '03', 'Ayush Bondre', 'Male', 'Class X', 'B', 'Prashant Bondre', '+91 94221 55673', 'Ram Mandir Ward, Katol', '2009-08-14', 'AB+', 'Vikramshila'],
    ['std-5', null, 'SOS-24-1004', '04', 'Bhavika Raut', 'Female', 'Class X', 'B', 'Gajanan Raut', '+91 94221 55674', 'Civil Lines, Katol', '2009-09-02', 'O+', 'Nalanda'],
    ['std-6', null, 'SOS-24-1005', '05', 'Chetan Wankhede', 'Male', 'Class X', 'B', 'Dilip Wankhede', '+91 94221 55675', 'Jamgaon Road, Katol', '2009-11-11', 'B+', 'Takshashila'],
    ['std-7', null, 'SOS-24-1006', '06', 'Divya Thakre', 'Female', 'Class X', 'A', 'Sunil Thakre', '+91 94221 55676', 'Katol Campus Road', '2009-03-15', 'A+', 'Nalanda'],
    ['std-8', null, 'SOS-24-1007', '07', 'Gaurav Mohite', 'Male', 'Class X', 'A', 'Anil Mohite', '+91 94221 55677', 'Main Market, Katol', '2009-07-22', 'B-', 'Vikramshila'],
    ['std-9', null, 'SOS-24-1008', '01', 'Tanmay Raut', 'Male', 'Class IX', 'A', 'Rajendra Raut', '+91 98902 33412', 'Katol Ward 4', '2010-05-19', 'O+', 'Nalanda'],
    ['std-10', null, 'SOS-24-1009', '02', 'Isha Deshpande', 'Female', 'Class VII', 'C', 'Nitin Deshpande', '+91 94221 88721', 'Civil Lines, Katol', '2012-01-30', 'A+', 'Takshashila']
  ] as const;

  for (const s of seedStudents) {
    await insertStudent.run(s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7], s[8], s[9], s[10], s[11], s[12], s[13], 'Active');
  }

  // 7. Seed Timetables (Mon-Sat for Class X-A, X-B, IX-A, VII-C so substitution checks work realistically)
  const insertTT = db.prepare(`
    INSERT INTO timetables (
      id, day_of_week, period_number, period_name, time_slot, class_name, section,
      subject, teacher_id, teacher_name, room, is_recess
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
  for (const day of days) {
    // Class X-A
    await insertTT.run(`tt-${day}-XA-1`, day, 1, 'Period 1', '08:30 AM – 09:15 AM', 'Class X', 'A', 'English Literature', 'emp-4', 'Ms. Neha Sharma', 'Room 201', 0);
    await insertTT.run(`tt-${day}-XA-2`, day, 2, 'Period 2', '09:15 AM – 10:00 AM', 'Class X', 'A', 'Mathematics', 'emp-1', 'Mr. Rajesh Verma', 'Room 201', 0);
    await insertTT.run(`tt-${day}-XA-3`, day, 3, 'Period 3', '10:00 AM – 10:45 AM', 'Class X', 'A', 'Science (Physics)', 'emp-3', 'Mr. Prakash Patil', 'Physics Lab', 0);

    // Class X-B (Aarav Sharma's class!)
    await insertTT.run(`tt-${day}-XB-1`, day, 1, 'Period 1', '08:30 AM – 09:15 AM', 'Class X', 'B', 'Mathematics', 'emp-1', 'Mr. Rajesh Verma', 'Room 204', 0);
    await insertTT.run(`tt-${day}-XB-2`, day, 2, 'Period 2', '09:15 AM – 10:00 AM', 'Class X', 'B', 'Science (Physics)', 'emp-3', 'Mr. Prakash Patil', 'Physics Lab 1', 0);
    await insertTT.run(`tt-${day}-XB-3`, day, 3, 'Period 3', '10:00 AM – 10:45 AM', 'Class X', 'B', 'English Literature', 'emp-2', 'Mrs. Kavita Kulkarni', 'Room 204', 0);
    await insertTT.run(`tt-${day}-XB-4`, day, 4, 'Period 4', '11:00 AM – 11:45 AM', 'Class X', 'B', 'Computer Applications', 'emp-4', 'Ms. Neha Sharma', 'IT Lab', 0);

    // Class IX-A
    await insertTT.run(`tt-${day}-IXA-1`, day, 1, 'Period 1', '08:30 AM – 09:15 AM', 'Class IX', 'A', 'Science (Physics)', 'emp-3', 'Mr. Prakash Patil', 'Room 104', 0);
    await insertTT.run(`tt-${day}-IXA-4`, day, 4, 'Period 4', '11:00 AM – 11:45 AM', 'Class IX', 'A', 'Mathematics', 'emp-1', 'Mr. Rajesh Verma', 'Room 104', 0);

    // Class VII-C
    await insertTT.run(`tt-${day}-VIIC-3`, day, 3, 'Period 3', '10:00 AM – 10:45 AM', 'Class VII', 'C', 'Mathematics', 'emp-1', 'Mr. Rajesh Verma', 'Room 301', 0);
  }

  // 8. Seed Sample Student Attendance
  const today = new Date().toISOString().split('T')[0];
  const insertAttHeader = db.prepare('INSERT INTO attendance (id, entity_type, date, class_name, section, subject, period_number, marked_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insertStdAtt = db.prepare('INSERT INTO student_attendance (id, attendance_id, date, class_name, section, subject, period_number, student_id, student_name, roll_no, status, marked_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');

  await insertAttHeader.run('att-seed-1', 'student', today, 'Class X', 'B', 'Mathematics', 1, 'Mr. Rajesh Verma');
  await insertStdAtt.run('sa-1', 'att-seed-1', today, 'Class X', 'B', 'Mathematics', 1, 'std-1', 'Aarav Sharma', '14', 'Present', 'Mr. Rajesh Verma');
  await insertStdAtt.run('sa-2', 'att-seed-1', today, 'Class X', 'B', 'Mathematics', 1, 'std-2', 'Aaditya Joshi', '01', 'Present', 'Mr. Rajesh Verma');
  await insertStdAtt.run('sa-3', 'att-seed-1', today, 'Class X', 'B', 'Mathematics', 1, 'std-3', 'Ananya Kulkarni', '02', 'Present', 'Mr. Rajesh Verma');
  await insertStdAtt.run('sa-4', 'att-seed-1', today, 'Class X', 'B', 'Mathematics', 1, 'std-4', 'Ayush Bondre', '03', 'Absent', 'Mr. Rajesh Verma');
  await insertStdAtt.run('sa-5', 'att-seed-1', today, 'Class X', 'B', 'Mathematics', 1, 'std-5', 'Bhavika Raut', '04', 'Half Day', 'Mr. Rajesh Verma');
  await insertStdAtt.run('sa-6', 'att-seed-1', today, 'Class X', 'B', 'Mathematics', 1, 'std-6', 'Chetan Wankhede', '05', 'Present', 'Mr. Rajesh Verma');

  // 9. Seed Teacher Attendance Logs
  const insertTchAtt = db.prepare(`
    INSERT INTO teacher_attendance (id, employee_id, employee_name, date, check_in_time, check_out_time, status, method, latitude, longitude, location_details, is_flagged_fraud, overtime_minutes, fine_amount, approved)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  await insertTchAtt.run('ta-1', 'emp-1', 'Mr. Rajesh Verma', today, '08:05 AM', null, 'Present', 'AI Face', 21.2724, 78.5871, 'SOS Campus, Katol', 0, 30, 0, 0);
  await insertTchAtt.run('ta-2', 'emp-2', 'Mrs. Kavita Kulkarni', today, '08:14 AM', null, 'Present', 'AI Face', 21.2724, 78.5871, 'SOS Campus, Katol', 0, 0, 0, 1);
  await insertTchAtt.run('ta-3', 'emp-3', 'Mr. Prakash Patil', today, '08:19 AM', null, 'Present', 'Selfie+Location', 21.2726, 78.5873, 'Main Gate, SOS Katol', 0, 0, 0, 1);
  await insertTchAtt.run('ta-4', 'emp-4', 'Ms. Neha Sharma', today, '08:42 AM', null, 'Present', 'Selfie+Location', 21.2724, 78.5871, 'Main Gate, SOS Katol', 1, 0, 200, 0);

  // 10. Seed Leave Applications
  const insertLeave = db.prepare('INSERT INTO leave_applications (id, employee_id, employee_name, leave_type, from_date, to_date, reason, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  await insertLeave.run('lv-1', 'emp-1', 'Mr. Rajesh Verma', 'Casual Leave (CL)', '2026-12-18', '2026-12-19', 'Family function in Nagpur', 'Pending');
  await insertLeave.run('lv-2', 'emp-1', 'Mr. Rajesh Verma', 'Sick Leave (SL)', '2026-11-04', '2026-11-04', 'Viral fever & rest advised', 'Approved');
  await insertLeave.run('lv-3', 'emp-1', 'Mr. Rajesh Verma', 'Earned Leave (EL)', '2026-10-25', '2026-10-27', 'Personal travel during exam week', 'Rejected');

  // 11. Seed Holidays
  const insertHoliday = db.prepare('INSERT INTO holidays (id, name, date, type, created_by) VALUES (?, ?, ?, ?, ?)');
  await insertHoliday.run('hol-1', 'Republic Day', '2026-01-26', 'Gazetted', 'Admin');
  await insertHoliday.run('hol-2', 'Mahashivratri', '2026-02-15', 'Gazetted', 'Admin');
  await insertHoliday.run('hol-3', 'Holi (Dhulivandan)', '2026-03-04', 'School Holiday', 'Admin');
  await insertHoliday.run('hol-4', 'Independence Day', '2026-08-15', 'Gazetted', 'Admin');
  await insertHoliday.run('hol-5', 'Gandhi Jayanti', '2026-10-02', 'Gazetted', 'Admin');
  await insertHoliday.run('hol-6', 'Diwali Vacation', '2026-11-08', 'School Holiday', 'Admin');
  await insertHoliday.run('hol-7', 'Christmas Day', '2026-12-25', 'Gazetted', 'Admin');

  // 12. Seed Assignments
  const insertAsg = db.prepare('INSERT INTO assignments (id, title, description, class_name, section, subject, teacher_id, teacher_name, due_date, max_marks, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  await insertAsg.run('asg-1', 'Quadratic Equations Problem Set 4.2', 'Solve NCERT Exercise 4.2 questions 1-6 with step-by-step factorization.', 'Class X', 'B', 'Mathematics', 'emp-1', 'Mr. Rajesh Verma', '2026-12-12', 25, 'Active');
  await insertAsg.run('asg-2', 'Ray Optics Lab Report', 'Submit ray diagrams and focal length calculations for convex lens experiment.', 'Class X', 'B', 'Science (Physics)', 'emp-3', 'Mr. Prakash Patil', '2026-12-14', 20, 'Due Soon');

  // 13. Seed Results
  const insertRes = db.prepare('INSERT INTO results (id, exam_name, class_name, section, student_id, student_name, roll_no, marks_json, total_obtained, total_max, percentage, grade) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const marksAarav = [
    { subject: 'Mathematics', obtained: 24, total: 25 },
    { subject: 'Science (Physics)', obtained: 23, total: 25 },
    { subject: 'English Literature', obtained: 22, total: 25 },
    { subject: 'Social Studies', obtained: 23.5, total: 25 },
    { subject: 'Computer Applications', obtained: 24, total: 25 }
  ];
  await insertRes.run('res-1', 'Unit Test II', 'Class X', 'B', 'std-1', 'Aarav Sharma', '14', JSON.stringify(marksAarav), 116.5, 125, 93.2, 'A1');

  // 14. Seed Notices
  const insertNotice = db.prepare('INSERT INTO notices (id, title, content, date, category, target_audience, published_by, is_urgent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  await insertNotice.run('not-1', 'CBSE Curriculum Sync Meeting', 'Mandatory staff assembly regarding the latest revised 2025-26 evaluation guidelines for Secondary board exams in Audio-Visual Hall 1.', '2026-12-06', 'Academic', 'Teachers', 'Dr. Rajesh Patil (Principal)', 1);
  await insertNotice.run('not-2', 'Annual Athletic Meet Trials', 'House registrations open for track and field events (U-14, U-17, U-19). Submit eligibility tokens to House Masters by Wednesday evening.', '2026-12-05', 'Circular', 'Students', 'Sports Dept • SOS Katol', 0);
  await insertNotice.run('not-3', 'Winter Schedule & Assembly Timings', 'Campus assembly begins at 08:15 AM starting Monday. All students and staff must report 10 minutes prior.', '2026-12-04', 'General', 'All', 'Dr. Rajesh Patil (Principal)', 0);

  // 15. Seed Geotagged Photos
  const insertPhoto = db.prepare('INSERT INTO uploaded_photos (id, uploaded_by_user_id, uploaded_by_name, title, image_url, latitude, longitude, captured_date, captured_time, location_details) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  await insertPhoto.run('pho-1', 'usr-tch-1', 'Mr. Rajesh Verma', 'Science Lab Activity', 'https://images.unsplash.com/photo-1532094349884-543bc11b234d?auto=format&fit=crop&w=400&q=80', 21.2724, 78.5871, '04 Dec 2026', '09:15 AM', 'Katol, Nagpur District, Maharashtra 441302');
  await insertPhoto.run('pho-2', 'usr-tch-1', 'Mr. Rajesh Verma', 'Morning Assembly Inspection', 'https://images.unsplash.com/photo-1509062522246-3755977927d7?auto=format&fit=crop&w=400&q=80', 21.2726, 78.5873, '03 Dec 2026', '08:05 AM', 'SOS Campus Courtyard, Katol');

  // 16. System Settings
  const insertSetting = db.prepare('INSERT INTO system_settings (key, value) VALUES (?, ?)');
  await insertSetting.run('manual_attendance_override', 'true');
  await insertSetting.run('attendance_on_holidays', 'false');
  await insertSetting.run('academic_session', 'AY 2024-25');
  await insertSetting.run('campus_name', 'School of Scholars, Katol');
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
