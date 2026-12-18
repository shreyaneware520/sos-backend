-- School of Scholars, Katol ERP - Unified PostgreSQL / Supabase Schema
-- Covers all core academic, HR, attendance, geotagging, substitution & audit entities.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'teacher', 'student')),
  is_active SMALLINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  phone TEXT,
  avatar_url TEXT,
  address TEXT,
  designation TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS employees (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  employee_id TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  department TEXT NOT NULL CHECK (department IN ('Teaching', 'Admin', 'Support')),
  role_title TEXT NOT NULL,
  qualification TEXT,
  assigned_class TEXT,
  assigned_sections TEXT NOT NULL DEFAULT '[]',
  subjects TEXT NOT NULL DEFAULT '[]',
  joining_date DATE NOT NULL DEFAULT CURRENT_DATE,
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'On Leave')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS employee_documents (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  doc_type TEXT NOT NULL,
  file_name TEXT NOT NULL,
  file_url TEXT NOT NULL,
  mime_type TEXT,
  size_bytes BIGINT,
  verified SMALLINT NOT NULL DEFAULT 1,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS classes (
  id TEXT PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  grade_number TEXT NOT NULL,
  wing TEXT NOT NULL,
  room_number TEXT,
  class_teacher_name TEXT
);

CREATE TABLE IF NOT EXISTS sections (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  capacity INT NOT NULL DEFAULT 45,
  UNIQUE(class_id, name)
);

CREATE TABLE IF NOT EXISTS subjects (
  id TEXT PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('Core', 'Elective', 'Practical')),
  applicable_classes TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS students (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  admission_no TEXT UNIQUE NOT NULL,
  roll_no TEXT NOT NULL,
  name TEXT NOT NULL,
  gender TEXT NOT NULL CHECK (gender IN ('Male', 'Female', 'Other')),
  class_name TEXT NOT NULL,
  section TEXT NOT NULL,
  parent_name TEXT,
  contact_number TEXT NOT NULL,
  address TEXT,
  dob DATE,
  blood_group TEXT,
  house TEXT DEFAULT 'Nalanda',
  profile_photo_url TEXT,
  created_by_teacher_id TEXT REFERENCES employees(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Inactive')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(class_name, section, roll_no)
);

CREATE TABLE IF NOT EXISTS teacher_allocations (
  id TEXT PRIMARY KEY,
  teacher_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  teacher_name TEXT NOT NULL,
  class_name TEXT NOT NULL,
  section TEXT NOT NULL,
  subject_name TEXT NOT NULL,
  UNIQUE(class_name, section, subject_name)
);

CREATE TABLE IF NOT EXISTS timetables (
  id TEXT PRIMARY KEY,
  day_of_week TEXT NOT NULL CHECK (day_of_week IN ('Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat')),
  period_number INT NOT NULL,
  period_name TEXT NOT NULL,
  time_slot TEXT NOT NULL,
  class_name TEXT NOT NULL,
  section TEXT NOT NULL,
  subject TEXT NOT NULL,
  teacher_id TEXT REFERENCES employees(id) ON DELETE SET NULL,
  teacher_name TEXT NOT NULL,
  room TEXT,
  is_recess SMALLINT NOT NULL DEFAULT 0,
  substitute_teacher_id TEXT REFERENCES employees(id) ON DELETE SET NULL,
  substitute_teacher_name TEXT,
  substitute_subject TEXT,
  substitution_date DATE,
  is_absent_slot SMALLINT NOT NULL DEFAULT 0,
  UNIQUE(day_of_week, period_number, class_name, section)
);

CREATE TABLE IF NOT EXISTS attendance (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('student', 'teacher')),
  date DATE NOT NULL,
  class_name TEXT,
  section TEXT,
  subject TEXT,
  period_number INT,
  marked_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS student_attendance (
  id TEXT PRIMARY KEY,
  attendance_id TEXT REFERENCES attendance(id) ON DELETE CASCADE,
  date DATE NOT NULL,
  class_name TEXT NOT NULL,
  section TEXT NOT NULL,
  subject TEXT NOT NULL,
  period_number INT NOT NULL DEFAULT 1,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  student_name TEXT NOT NULL,
  roll_no TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Present', 'Absent', 'Half Day')),
  recognition_method TEXT NOT NULL DEFAULT 'Manual',
  confirmation_status TEXT NOT NULL DEFAULT 'Confirmed',
  confidence_score NUMERIC(5, 2),
  marked_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(date, class_name, section, subject, period_number, student_id)
);

CREATE TABLE IF NOT EXISTS teacher_attendance (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  employee_name TEXT NOT NULL,
  date DATE NOT NULL,
  check_in_time TEXT,
  check_out_time TEXT,
  status TEXT NOT NULL CHECK (status IN ('Present', 'Absent', 'Half Day')),
  method TEXT NOT NULL DEFAULT 'Selfie+Location',
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  location_details TEXT,
  selfie_url TEXT,
  is_flagged_fraud SMALLINT NOT NULL DEFAULT 0,
  overtime_minutes INT NOT NULL DEFAULT 0,
  fine_amount NUMERIC(10, 2) NOT NULL DEFAULT 0,
  approved SMALLINT NOT NULL DEFAULT 0,
  UNIQUE(employee_id, date)
);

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

CREATE TABLE IF NOT EXISTS leave_applications (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  employee_name TEXT NOT NULL,
  leave_type TEXT NOT NULL,
  from_date DATE NOT NULL,
  to_date DATE NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Approved', 'Rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS holidays (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  date DATE NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('Gazetted', 'School Holiday')),
  created_by TEXT NOT NULL DEFAULT 'Admin'
);

CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  class_name TEXT NOT NULL,
  section TEXT NOT NULL,
  subject TEXT NOT NULL,
  teacher_id TEXT REFERENCES employees(id) ON DELETE SET NULL,
  teacher_name TEXT NOT NULL,
  due_date DATE NOT NULL,
  max_marks INT NOT NULL DEFAULT 25,
  status TEXT NOT NULL DEFAULT 'Active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS results (
  id TEXT PRIMARY KEY,
  exam_name TEXT NOT NULL,
  class_name TEXT NOT NULL,
  section TEXT NOT NULL,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  student_name TEXT NOT NULL,
  roll_no TEXT NOT NULL,
  marks_json TEXT NOT NULL,
  total_obtained NUMERIC(6, 2) NOT NULL,
  total_max NUMERIC(6, 2) NOT NULL,
  percentage NUMERIC(5, 2) NOT NULL,
  grade TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notices (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  date DATE NOT NULL DEFAULT CURRENT_DATE,
  category TEXT NOT NULL DEFAULT 'Circular',
  target_audience TEXT NOT NULL CHECK (target_audience IN ('All', 'Teachers', 'Students')),
  published_by TEXT NOT NULL,
  is_urgent SMALLINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS uploaded_photos (
  id TEXT PRIMARY KEY,
  uploaded_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  uploaded_by_name TEXT NOT NULL,
  teacher_id TEXT REFERENCES employees(id) ON DELETE SET NULL,
  class_name TEXT,
  section TEXT,
  attendance_id TEXT,
  title TEXT NOT NULL,
  image_url TEXT NOT NULL,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  captured_date TEXT NOT NULL,
  captured_time TEXT NOT NULL,
  location_details TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS student_face_templates (
  id TEXT PRIMARY KEY,
  student_id TEXT UNIQUE NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  descriptor_json TEXT NOT NULL,
  model_version TEXT NOT NULL DEFAULT 'vladmandic-face-api-resnet34-128d',
  consent_given SMALLINT NOT NULL DEFAULT 1,
  enrolled_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  enrolled_by_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS attendance_reports (
  id TEXT PRIMARY KEY,
  report_type TEXT NOT NULL,
  date_range TEXT NOT NULL,
  employee_filter TEXT NOT NULL,
  generated_by TEXT NOT NULL,
  file_format TEXT NOT NULL,
  row_count INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  details TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Example Supabase RLS Policies
ALTER TABLE employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE students ENABLE ROW LEVEL SECURITY;
ALTER TABLE student_attendance ENABLE ROW LEVEL SECURITY;
ALTER TABLE student_face_templates ENABLE ROW LEVEL SECURITY;

-- Note: When accessed via Express service role or JWT backend, backend enforces role-based access per endpoint.

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_student_attendance_scope ON student_attendance(student_id, date);
CREATE INDEX IF NOT EXISTS idx_timetable_class ON timetables(class_name, section, day_of_week, period_number);
CREATE INDEX IF NOT EXISTS idx_employee_documents_employee ON employee_documents(employee_id, uploaded_at);
