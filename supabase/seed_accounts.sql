-- Run this in Supabase Dashboard -> SQL Editor (after 001_init.sql) to create/update
-- the Admin, Teacher, and Student login accounts with verified bcrypt password hashes.

INSERT INTO users (id, email, password_hash, role, is_active)
VALUES
  ('usr-admin-1', 'admin.katol@sos.edu.in', '$2a$10$PFbhe13elwjOHLDlCHPqfOMPNNDW.ai7gwjEeXPYtsYZTcwgWx1DG', 'admin', 1),
  ('usr-tch-1', 'faculty.katol@sos.edu.in', '$2a$10$YrlUzPNJwDoLqENDP1N6bu6Gg9lKsRNShcDtjpZb46j39NE06.clm', 'teacher', 1),
  ('usr-std-1', 'student.katol@sos.edu.in', '$2a$10$tspE9xVLbvAkJ2NmSt6OCOiP5baHI60zKerXtyyKcPD1zH7jIxCYm', 'student', 1)
ON CONFLICT (email) DO UPDATE
SET password_hash = EXCLUDED.password_hash,
    role = EXCLUDED.role,
    is_active = 1;

INSERT INTO profiles (user_id, full_name, phone, address, designation)
VALUES
  ('usr-admin-1', 'Dr. Rajesh Patil', '+91 98220 11001', 'SOS Campus, Katol', 'Principal & Admin'),
  ('usr-tch-1', 'Mr. Rajesh Verma', '+91 98223 99812', 'Civil Lines, Katol', 'Senior Teacher • Class Teacher X-B'),
  ('usr-std-1', 'Aarav Sharma', '+91 94221 55670', 'Near Gandhi Chowk, Katol, Maharashtra', 'Class X-B • Roll No. 14')
ON CONFLICT (user_id) DO NOTHING;

INSERT INTO system_settings (key, value)
VALUES
  ('admin_bootstrap_email', 'admin.katol@sos.edu.in'),
  ('teacher_bootstrap_email', 'faculty.katol@sos.edu.in'),
  ('student_bootstrap_email', 'student.katol@sos.edu.in')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
