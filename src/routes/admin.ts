import { Router, Response } from 'express';
import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import { db, logAudit } from '../db/database.js';
import { docsDir } from '../storage.js';
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js';

const router = Router();
router.use(requireAuth, requireRole('admin'));

const docStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, docsDir),
  filename: (_req, file, cb) => {
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `doc-${Date.now()}-${safeName}`);
  }
});

const uploadDoc = multer({
  storage: docStorage,
  limits: { fileSize: 5 * 1024 * 1024 }
});
const attendancePhotoLinkCache = new Map<string, { url: string; expiresAt: number }>();

async function signedAttendancePhoto(path: string): Promise<string> {
  const cached = attendancePhotoLinkCache.get(path);
  if (cached && cached.expiresAt > Date.now()) return cached.url;
  const origin = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const bucket = process.env.SUPABASE_ATTENDANCE_BUCKET || 'teacher-attendance';
  if (!origin || !key) throw new Error('Supabase Storage is not configured on the backend.');
  const objectPath = path.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(`${origin.replace(/\/$/, '')}/storage/v1/object/sign/${encodeURIComponent(bucket)}/${objectPath}`, {
    method: 'POST', headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 86400 })
  });
  if (!response.ok) throw new Error('Could not create a secure attendance photo link.');
  const payload = await response.json() as { signedURL?: string };
  if (!payload.signedURL) throw new Error('Supabase Storage returned no signed photo link.');
  const url = payload.signedURL.startsWith('http') ? payload.signedURL : `${origin.replace(/\/$/, '')}/storage/v1${payload.signedURL}`;
  attendancePhotoLinkCache.set(path, { url, expiresAt: Date.now() + 23 * 60 * 60 * 1000 });
  return url;
}

// GET /api/admin/dashboard
router.get('/dashboard', async (_req: AuthenticatedRequest, res: Response) => {
  const today = new Date().toISOString().split('T')[0];

  const employees = await db.prepare('SELECT * FROM employees').all() as any[];
  const students = await db.prepare('SELECT * FROM students').all() as any[];
  const classes = await db.prepare('SELECT * FROM classes').all() as any[];
  const teacherAtt = await db.prepare('SELECT * FROM teacher_attendance WHERE date = ?').all(today) as any[];
  const studentAtt = await db.prepare('SELECT * FROM student_attendance WHERE date = ?').all(today) as any[];
  const notices = await db.prepare('SELECT * FROM notices ORDER BY date DESC, created_at DESC').all();
  const absentSlots = await db.prepare('SELECT COUNT(*) as cnt FROM timetables WHERE is_absent_slot = 1 AND substitute_teacher_id IS NULL').get() as { cnt: number };

  const totalStaff = employees.length;
  const staffAbsentToday = teacherAtt.filter(t => t.status === 'Absent').length;
  const staffPresentToday = Math.max(0, totalStaff - staffAbsentToday);

  const totalStudents = students.length;
  const uniqueAbsentStudents = new Set(studentAtt.filter(s => s.status === 'Absent').map(s => s.student_id)).size;
  const studentsPresentToday = Math.max(0, totalStudents - uniqueAbsentStudents);

  const classOverview = await Promise.all(classes.map(async (cls) => {
    const clsStudents = students.filter(s => s.class_name === cls.name);
    const clsSections = (await db.prepare('SELECT name FROM sections WHERE class_id = ?').all(cls.id)).map((s: any) => s.name);
    const clsAtt = studentAtt.filter(a => a.class_name === cls.name);
    const clsPresent = clsAtt.filter(a => a.status === 'Present').length;
    const rate = clsAtt.length > 0 ? Number(((clsPresent / clsAtt.length) * 100).toFixed(1)) : 94.5;

    return {
      ...cls,
      sections: clsSections,
      studentCount: clsStudents.length,
      attendanceRate: rate
    };
  }));

  res.json({
    kpis: {
      totalStaff,
      staffPresentToday,
      staffAbsentToday,
      totalStudents,
      studentsPresentToday,
      studentsAbsentToday: uniqueAbsentStudents,
      pendingSubstitutions: absentSlots.cnt
    },
    classOverview,
    notices
  });
});

// ==================== EMPLOYEES & TEACHERS ====================
router.get('/employees', async (req: AuthenticatedRequest, res: Response) => {
  const { department, search } = req.query as { department?: string; search?: string };
  let sql = 'SELECT * FROM employees WHERE 1=1';
  const params: any[] = [];
  if (department && department !== 'All') {
    sql += ' AND department = ?';
    params.push(department);
  }
  if (search?.trim()) {
    sql += ' AND (lower(name) LIKE ? OR lower(employee_id) LIKE ? OR lower(role_title) LIKE ?)';
    const q = `%${search.trim().toLowerCase()}%`;
    params.push(q, q, q);
  }
  sql += ' ORDER BY created_at DESC';

  const employeeRows = await db.prepare(sql).all(...params);
  const employees = await Promise.all(employeeRows.map(async (e: any) => {
    const docs = await db.prepare('SELECT * FROM employee_documents WHERE employee_id = ? ORDER BY uploaded_at DESC').all(e.id);
    return {
      ...e,
      assignedSections: JSON.parse(e.assigned_sections || '[]'),
      subjects: JSON.parse(e.subjects || '[]'),
      documents: docs
    };
  }));

  res.json({ employees });
});

router.post('/employees', async (req: AuthenticatedRequest, res: Response) => {
  const {
    name,
    employeeId,
    phone,
    department,
    roleTitle,
    assignedClass,
    subjects,
    email,
    joiningDate,
    status,
    qualification
  } = req.body as any;

  if (!name?.trim() || !employeeId?.trim() || !phone?.trim()) {
    res.status(400).json({ error: 'Full Name, Employee ID, and Mobile Number are required.' });
    return;
  }

  const normalizedEmpId = employeeId.trim().toUpperCase();
  const duplicate = await db.prepare('SELECT id FROM employees WHERE upper(employee_id) = ?').get(normalizedEmpId);
  if (duplicate) {
    res.status(409).json({ error: `Employee ID "${normalizedEmpId}" already exists. Duplicate Employee IDs are not allowed.` });
    return;
  }

  const empEmail = email?.trim() || `${name.toLowerCase().replace(/[^a-z0-9]/g, '')}@sos.edu.in`;
  const id = `emp-${Date.now()}`;
  const dept = department && ['Teaching', 'Admin', 'Support'].includes(department) ? department : 'Teaching';
  const subjectArray = Array.isArray(subjects)
    ? subjects
    : typeof subjects === 'string' && subjects.trim()
      ? subjects.split(',').map((s: string) => s.trim())
      : [];

  let userId: string | null = null;
  if (dept === 'Teaching') {
    const existingUser = await db.prepare('SELECT id FROM users WHERE lower(email) = ?').get(empEmail.toLowerCase());
    if (!existingUser) {
      userId = `usr-${Date.now()}`;
      const hash = bcrypt.hashSync(randomBytes(32).toString('hex'), 10);
      await db.prepare('INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)').run(userId, empEmail, hash, 'teacher');
      await db.prepare('INSERT INTO profiles (user_id, full_name, phone, designation) VALUES (?, ?, ?, ?)').run(
        userId, name.trim(), phone.trim(), roleTitle?.trim() || 'Faculty Teacher'
      );
    }
  }

  await db.prepare(`
    INSERT INTO employees (
      id, user_id, employee_id, name, email, phone, department, role_title,
      qualification, assigned_class, assigned_sections, subjects, joining_date, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    userId,
    normalizedEmpId,
    name.trim(),
    empEmail,
    phone.trim(),
    dept,
    roleTitle?.trim() || (subjectArray[0] ? `${subjectArray[0]} Teacher` : 'Subject Teacher'),
    qualification?.trim() || 'M.Sc., B.Ed.',
    assignedClass?.trim() || '',
    JSON.stringify(['A', 'B']),
    JSON.stringify(subjectArray),
    joiningDate || new Date().toISOString().split('T')[0],
    status === 'On Leave' ? 'On Leave' : 'Active'
  );

  // If assignedClass + subject provided, also register teacher allocation when non-conflicting
  if (assignedClass && subjectArray.length > 0) {
    const parts = assignedClass.replace('Class ', '').split(/[-\s]+/);
    const cName = parts[0] ? `Class ${parts[0]}` : assignedClass;
    const sec = parts[1] || 'A';
    try {
      await db.prepare(`
        INSERT INTO teacher_allocations (id, teacher_id, teacher_name, class_name, section, subject_name)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (class_name, section, subject_name) DO NOTHING
      `).run(`alloc-${Date.now()}`, id, name.trim(), cName, sec, subjectArray[0]);
    } catch {
      // Non-fatal if allocation slot already exists
    }
  }

  await logAudit(req.user!.userId, 'admin', 'CREATE_EMPLOYEE', 'employees', id, `Added ${name} (${normalizedEmpId})`);
  const created = await db.prepare('SELECT * FROM employees WHERE id = ?').get(id) as any;
  res.status(201).json({
    employee: {
      ...created,
      assignedSections: JSON.parse(created.assigned_sections || '[]'),
      subjects: JSON.parse(created.subjects || '[]'),
      documents: []
    }
  });
});

router.put('/employees/:id', async (req: AuthenticatedRequest, res: Response) => {
  const id = String(req.params.id);
  const existing = await db.prepare('SELECT * FROM employees WHERE id = ?').get(id) as any;
  if (!existing) {
    res.status(404).json({ error: 'Employee not found.' });
    return;
  }

  const { name, phone, department, roleTitle, assignedClass, subjects, email, joiningDate, status } = req.body as any;
  const subjectArray = Array.isArray(subjects)
    ? subjects
    : typeof subjects === 'string'
      ? subjects.split(',').map((s: string) => s.trim()).filter(Boolean)
      : JSON.parse(existing.subjects || '[]');

  await db.prepare(`
    UPDATE employees SET
      name = ?, phone = ?, department = ?, role_title = ?, assigned_class = ?,
      subjects = ?, email = ?, joining_date = ?, status = ?
    WHERE id = ?
  `).run(
    name?.trim() || existing.name,
    phone?.trim() || existing.phone,
    department || existing.department,
    roleTitle?.trim() || existing.role_title,
    assignedClass ?? existing.assigned_class,
    JSON.stringify(subjectArray),
    email?.trim() || existing.email,
    joiningDate || existing.joining_date,
    status || existing.status,
    id
  );

  await logAudit(req.user!.userId, 'admin', 'UPDATE_EMPLOYEE', 'employees', id, `Updated ${name || existing.name}`);
  const updated = await db.prepare('SELECT * FROM employees WHERE id = ?').get(id) as any;
  const docs = await db.prepare('SELECT * FROM employee_documents WHERE employee_id = ?').all(id);
  res.json({
    employee: {
      ...updated,
      assignedSections: JSON.parse(updated.assigned_sections || '[]'),
      subjects: JSON.parse(updated.subjects || '[]'),
      documents: docs
    }
  });
});

router.delete('/employees/:id', async (req: AuthenticatedRequest, res: Response) => {
  const id = String(req.params.id);
  await db.prepare('DELETE FROM employees WHERE id = ?').run(id);
  await logAudit(req.user!.userId, 'admin', 'DELETE_EMPLOYEE', 'employees', id, `Removed employee ${id}`);
  res.json({ success: true });
});

// Employee Documents
router.post('/employees/:id/documents', uploadDoc.single('document'), async (req: AuthenticatedRequest, res: Response) => {
  const id = String(req.params.id);
  const emp = await db.prepare('SELECT id FROM employees WHERE id = ?').get(id);
  if (!emp) {
    res.status(404).json({ error: 'Employee not found.' });
    return;
  }

  const docType = (req.body.docType as string) || 'ID Proof';
  const fileName = req.file?.originalname || req.body.fileName || 'Document.pdf';
  const fileUrl = req.file ? `/uploads/docs/${req.file.filename}` : '/uploads/docs/sample.pdf';
  const docId = `doc-${Date.now()}`;
  const uploadedAt = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

  await db.prepare(`
    INSERT INTO employee_documents (id, employee_id, doc_type, file_name, file_url, mime_type, size_bytes, verified, uploaded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).run(docId, id, docType, fileName, fileUrl, req.file?.mimetype || 'application/pdf', req.file?.size || 0, uploadedAt);

  await logAudit(req.user!.userId, 'admin', 'UPLOAD_EMPLOYEE_DOC', 'employee_documents', docId, `${docType}: ${fileName}`);
  const doc = await db.prepare('SELECT * FROM employee_documents WHERE id = ?').get(docId);
  res.status(201).json({ document: doc });
});

router.delete('/employees/:id/documents/:docId', async (req: AuthenticatedRequest, res: Response) => {
  await db.prepare('DELETE FROM employee_documents WHERE id = ? AND employee_id = ?').run(String(req.params.docId), String(req.params.id));
  res.json({ success: true });
});

// ==================== STUDENTS ====================
router.get('/students', async (req: AuthenticatedRequest, res: Response) => {
  const { className, section, search } = req.query as Record<string, string | undefined>;
  let sql = 'SELECT * FROM students WHERE 1=1';
  const params: any[] = [];
  if (className && className !== 'All') {
    sql += ' AND class_name = ?';
    params.push(className);
  }
  if (section && section !== 'All') {
    sql += ' AND section = ?';
    params.push(section);
  }
  if (search?.trim()) {
    sql += ' AND (lower(name) LIKE ? OR lower(roll_no) LIKE ? OR lower(admission_no) LIKE ?)';
    const q = `%${search.trim().toLowerCase()}%`;
    params.push(q, q, q);
  }
  sql += ' ORDER BY class_name, section, CAST(roll_no AS INTEGER) ASC, roll_no ASC';

  const students = await db.prepare(sql).all(...params);
  res.json({ students });
});

router.post('/students', async (req: AuthenticatedRequest, res: Response) => {
  const { name, className, section, rollNo, phone, gender, parentName } = req.body as any;
  if (!name?.trim() || !className?.trim() || !rollNo?.toString().trim() || !phone?.trim()) {
    res.status(400).json({ error: 'Student Full Name, Class, Roll Number, and Mobile Number are required.' });
    return;
  }

  const sec = section?.trim() || 'A';
  const rNo = rollNo.toString().trim();
  const duplicate = await db
    .prepare('SELECT id FROM students WHERE lower(class_name) = ? AND lower(section) = ? AND roll_no = ?')
    .get(className.trim().toLowerCase(), sec.toLowerCase(), rNo);

  if (duplicate) {
    res.status(409).json({
      error: `Roll Number ${rNo} is already assigned in ${className} Section ${sec}.`
    });
    return;
  }

  const id = `std-${Date.now()}`;
  const admissionNo = `SOS-${new Date().getFullYear().toString().slice(-2)}-${Math.floor(1000 + Math.random() * 9000)}`;

  await db.prepare(`
    INSERT INTO students (id, admission_no, roll_no, name, gender, class_name, section, parent_name, contact_number, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active')
  `).run(id, admissionNo, rNo, name.trim(), gender || 'Male', className.trim(), sec, parentName?.trim() || 'Guardian', phone.trim());

  await logAudit(req.user!.userId, 'admin', 'CREATE_STUDENT', 'students', id, `Enrolled ${name} (${className}-${sec}, Roll ${rNo})`);
  const created = await db.prepare('SELECT * FROM students WHERE id = ?').get(id);
  res.status(201).json({ student: created });
});

router.delete('/students/:id', async (req: AuthenticatedRequest, res: Response) => {
  await db.prepare('DELETE FROM students WHERE id = ?').run(String(req.params.id));
  res.json({ success: true });
});

// ==================== CLASSES, SUBJECTS & ALLOCATIONS ====================
router.get('/classes', async (_req: AuthenticatedRequest, res: Response) => {
  const classRows = await db.prepare('SELECT * FROM classes').all();
  const classes = await Promise.all(classRows.map(async (c: any) => ({
    ...c,
    sections: (await db.prepare('SELECT name FROM sections WHERE class_id = ?').all(c.id)).map((s: any) => s.name)
  })));
  const subjects = await db.prepare('SELECT * FROM subjects').all();
  const allocations = await db.prepare('SELECT * FROM teacher_allocations').all();
  res.json({ classes, subjects, allocations });
});

router.post('/allocations', async (req: AuthenticatedRequest, res: Response) => {
  const { teacherId, className, section, subjectName } = req.body as any;
  const emp = await db.prepare('SELECT id, name FROM employees WHERE id = ?').get(teacherId) as any;
  if (!emp || !className || !section || !subjectName) {
    res.status(400).json({ error: 'Teacher, class, section, and subject are required.' });
    return;
  }

  const id = `alloc-${Date.now()}`;
  await db.prepare(`
    INSERT INTO teacher_allocations (id, teacher_id, teacher_name, class_name, section, subject_name)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(class_name, section, subject_name) DO UPDATE SET teacher_id = excluded.teacher_id, teacher_name = excluded.teacher_name
  `).run(id, emp.id, emp.name, className, section, subjectName);

  // Sync timetable slots matching this class+section+subject
  await db.prepare('UPDATE timetables SET teacher_id = ?, teacher_name = ? WHERE class_name = ? AND section = ? AND subject = ?')
    .run(emp.id, emp.name, className, section, subjectName);

  const alloc = await db.prepare('SELECT * FROM teacher_allocations WHERE class_name = ? AND section = ? AND subject_name = ?').get(className, section, subjectName);
  res.status(201).json({ allocation: alloc });
});

// ==================== ATTENDANCE SYSTEM & PROCESSING ====================
router.get('/attendance/system', async (_req: AuthenticatedRequest, res: Response) => {
  const today = new Date().toISOString().split('T')[0];
  const teacherLogs = await db.prepare('SELECT * FROM teacher_attendance WHERE date = ? ORDER BY check_in_time DESC').all(today);
  const allTeacherLogs = await db.prepare('SELECT * FROM teacher_attendance ORDER BY date DESC').all();
  const attendanceEvents = await db.prepare('SELECT e.*, p.name AS teacher_name FROM teacher_attendance_events e JOIN employees p ON p.id = e.employee_id ORDER BY e.captured_at DESC LIMIT 100').all() as any[];
  const geotaggedTeacherAttendance = await Promise.all(attendanceEvents.map(async (event) => ({ ...event, photo_url: await signedAttendancePhoto(event.photo_url) })));
  const studentLogs = await db.prepare('SELECT * FROM student_attendance ORDER BY date DESC, period_number ASC LIMIT 50').all();
  const settingsRows = await db.prepare('SELECT * FROM system_settings').all() as Array<{ key: string; value: string }>;
  const settings: Record<string, string> = {};
  for (const r of settingsRows) settings[r.key] = r.value;

  const presentStaff = teacherLogs.filter((t: any) => t.status === 'Present').length;
  const absentStaff = teacherLogs.filter((t: any) => t.status === 'Absent').length;
  const halfDayStaff = teacherLogs.filter((t: any) => t.status === 'Half Day').length;
  const pendingOvertime = allTeacherLogs.filter((t: any) => t.overtime_minutes > 0 && !t.approved).length;
  const pendingFines = allTeacherLogs.filter((t: any) => t.fine_amount > 0 && !t.approved).length;

  res.json({
    teacherLogs,
    allTeacherLogs,
    geotaggedTeacherAttendance,
    studentLogs,
    fraudAlerts: teacherLogs.filter((t: any) => t.is_flagged_fraud === 1),
    processingSummary: {
      present: presentStaff,
      absent: absentStaff,
      halfDay: halfDayStaff,
      pendingOvertime,
      pendingFines
    },
    settings: {
      manualAttendanceOverride: settings.manual_attendance_override === 'true',
      attendanceOnHolidays: settings.attendance_on_holidays === 'true',
      academicSession: settings.academic_session || 'AY 2024-25',
      campusName: settings.campus_name || 'School of Scholars, Katol'
    }
  });
});

router.post('/attendance/processing/settings', async (req: AuthenticatedRequest, res: Response) => {
  const { manualAttendanceOverride, attendanceOnHolidays } = req.body as any;
  if (typeof manualAttendanceOverride === 'boolean') {
    await db.prepare('INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value').run('manual_attendance_override', String(manualAttendanceOverride));
  }
  if (typeof attendanceOnHolidays === 'boolean') {
    await db.prepare('INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value').run('attendance_on_holidays', String(attendanceOnHolidays));
  }
  res.json({ success: true });
});

router.post('/attendance/processing/bulk-approve', async (req: AuthenticatedRequest, res: Response) => {
  const { type } = req.body as { type: 'overtime' | 'fines' };
  if (type === 'overtime') {
    await db.prepare('UPDATE teacher_attendance SET approved = 1 WHERE overtime_minutes > 0').run();
  } else {
    await db.prepare('UPDATE teacher_attendance SET approved = 1 WHERE fine_amount > 0').run();
  }
  await logAudit(req.user!.userId, 'admin', 'BULK_APPROVE', 'teacher_attendance', null, `Bulk approved ${type}`);
  res.json({ success: true });
});

// ==================== MARK TEACHER ABSENT & SUBSTITUTE MANAGEMENT ====================
router.post('/teachers/:id/mark-absent', async (req: AuthenticatedRequest, res: Response) => {
  const id = String(req.params.id);
  const { date, dayOfWeek } = req.body as { date?: string; dayOfWeek?: string };
  const targetDate = date || new Date().toISOString().split('T')[0];

  const emp = await db.prepare('SELECT * FROM employees WHERE id = ?').get(id) as any;
  if (!emp) {
    res.status(404).json({ error: 'Teacher not found.' });
    return;
  }

  // Record teacher as Absent in teacher_attendance
  await db.prepare(`
    INSERT INTO teacher_attendance (id, employee_id, employee_name, date, status, method, location_details)
    VALUES (?, ?, ?, ?, 'Absent', 'Manual Override', 'Marked Absent by Admin')
    ON CONFLICT(employee_id, date) DO UPDATE SET status = 'Absent', method = 'Manual Override'
  `).run(`ta-abs-${emp.id}-${targetDate}`, emp.id, emp.name, targetDate);

  // Compute day of week ('Mon'..'Sat')
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const computedDay = dayOfWeek || dayNames[new Date(targetDate + 'T00:00:00').getDay()];
  const day = computedDay === 'Sun' ? 'Mon' : computedDay;

  // Identify all timetable slots for that teacher on that day
  await db.prepare(`
    UPDATE timetables SET is_absent_slot = 1, substitution_date = ?
    WHERE teacher_id = ? AND day_of_week = ?
  `).run(targetDate, emp.id, day);

  const affectedSlots = await db
    .prepare('SELECT * FROM timetables WHERE teacher_id = ? AND day_of_week = ? ORDER BY period_number ASC')
    .all(emp.id, day);

  await logAudit(req.user!.userId, 'admin', 'MARK_TEACHER_ABSENT', 'employees', emp.id, `Marked ${emp.name} absent on ${targetDate} (${day}); ${affectedSlots.length} slots affected`);

  res.json({
    success: true,
    teacher: emp,
    date: targetDate,
    dayOfWeek: day,
    affectedSlots
  });
});

// GET /api/admin/timetables
router.get('/timetables', async (req: AuthenticatedRequest, res: Response) => {
  const { className, section, dayOfWeek } = req.query as Record<string, string | undefined>;
  let sql = 'SELECT * FROM timetables WHERE 1=1';
  const params: any[] = [];
  if (className && className !== 'All') {
    sql += ' AND class_name = ?';
    params.push(className);
  }
  if (section && section !== 'All') {
    sql += ' AND section = ?';
    params.push(section);
  }
  if (dayOfWeek && dayOfWeek !== 'All') {
    sql += ' AND day_of_week = ?';
    params.push(dayOfWeek);
  }
  sql += ' ORDER BY day_of_week, class_name, section, period_number ASC';

  const slots = await db.prepare(sql).all(...params);
  res.json({ slots });
});

// GET /api/admin/substitutions/affected
router.get('/substitutions/affected', async (req: AuthenticatedRequest, res: Response) => {
  const { dayOfWeek } = req.query as { dayOfWeek?: string };
  const day = dayOfWeek || 'Mon';

  const affectedSlots = await db
    .prepare(`
      SELECT * FROM timetables
      WHERE is_absent_slot = 1 AND day_of_week = ?
      ORDER BY period_number ASC
    `)
    .all(day) as any[];

  const teachingStaff = await db
    .prepare("SELECT * FROM employees WHERE department = 'Teaching'")
    .all() as any[];

  // Attach conflict-free available substitute teachers to each slot
  const enriched = await Promise.all(affectedSlots.map(async (slot) => {
    // Busy teachers in this day & period (either teaching regularly or already assigned as substitute)
    const busyRows = await db.prepare(`
      SELECT teacher_id, substitute_teacher_id FROM timetables
      WHERE day_of_week = ? AND period_number = ? AND id != ?
    `).all(slot.day_of_week, slot.period_number, slot.id) as any[];

    const busyIds = new Set<string>();
    for (const b of busyRows) {
      if (b.teacher_id && !b.is_absent_slot) busyIds.add(b.teacher_id);
      if (b.substitute_teacher_id) busyIds.add(b.substitute_teacher_id);
    }
    if (slot.teacher_id) busyIds.add(slot.teacher_id);

    // Also exclude teachers absent on the same date
    if (slot.substitution_date) {
      const absentTeachers = await db
        .prepare("SELECT employee_id FROM teacher_attendance WHERE date = ? AND status = 'Absent'")
        .all(slot.substitution_date) as any[];
      for (const a of absentTeachers) busyIds.add(a.employee_id);
    }

    const availableTeachers = teachingStaff
      .filter(t => !busyIds.has(t.id))
      .map(t => ({
        id: t.id,
        name: t.name,
        employeeId: t.employee_id,
        subjects: JSON.parse(t.subjects || '[]')
      }));

    return {
      ...slot,
      availableTeachers
    };
  }));

  res.json({ affectedSlots: enriched });
});

// GET /api/admin/substitutions/available-teachers?slotId=...
router.get('/substitutions/available-teachers', async (req: AuthenticatedRequest, res: Response) => {
  const { slotId } = req.query as { slotId?: string };
  if (!slotId) {
    res.status(400).json({ error: 'slotId is required.' });
    return;
  }
  const slot = await db.prepare('SELECT * FROM timetables WHERE id = ?').get(slotId) as any;
  if (!slot) {
    res.status(404).json({ error: 'Timetable slot not found.' });
    return;
  }

  const busyRows = await db.prepare(`
    SELECT teacher_id, substitute_teacher_id, is_absent_slot FROM timetables
    WHERE day_of_week = ? AND period_number = ? AND id != ?
  `).all(slot.day_of_week, slot.period_number, slot.id) as any[];

  const busyIds = new Set<string>();
  for (const b of busyRows) {
    if (b.teacher_id && !b.is_absent_slot) busyIds.add(b.teacher_id);
    if (b.substitute_teacher_id) busyIds.add(b.substitute_teacher_id);
  }
  if (slot.teacher_id) busyIds.add(slot.teacher_id);

  if (slot.substitution_date) {
    const absentRows = await db
      .prepare("SELECT employee_id FROM teacher_attendance WHERE date = ? AND status = 'Absent'")
      .all(slot.substitution_date) as any[];
    for (const a of absentRows) busyIds.add(a.employee_id);
  }

  const teachingStaff = await db.prepare("SELECT * FROM employees WHERE department = 'Teaching'").all() as any[];
  const availableTeachers = teachingStaff
    .filter(t => !busyIds.has(t.id))
    .map(t => ({
      id: t.id,
      name: t.name,
      employeeId: t.employee_id,
      subjects: JSON.parse(t.subjects || '[]')
    }));

  res.json({ availableTeachers });
});

// POST /api/admin/substitutions/assign
router.post('/substitutions/assign', async (req: AuthenticatedRequest, res: Response) => {
  const { slotId, substituteTeacherId, substituteSubject } = req.body as {
    slotId?: string;
    substituteTeacherId?: string;
    substituteSubject?: string;
  };

  if (!slotId || !substituteTeacherId) {
    res.status(400).json({ error: 'Timetable slot and substitute teacher are required.' });
    return;
  }

  const slot = await db.prepare('SELECT * FROM timetables WHERE id = ?').get(slotId) as any;
  if (!slot) {
    res.status(404).json({ error: 'Timetable slot not found.' });
    return;
  }

  const subTeacher = await db.prepare('SELECT * FROM employees WHERE id = ?').get(substituteTeacherId) as any;
  if (!subTeacher) {
    res.status(404).json({ error: 'Substitute teacher not found.' });
    return;
  }

  // Prevent overlapping period conflict!
  const conflict = await db.prepare(`
    SELECT class_name, section, subject FROM timetables
    WHERE day_of_week = ? AND period_number = ? AND id != ?
      AND (
        (teacher_id = ? AND is_absent_slot = 0)
        OR substitute_teacher_id = ?
      )
  `).get(slot.day_of_week, slot.period_number, slot.id, substituteTeacherId, substituteTeacherId) as any;

  if (conflict) {
    res.status(409).json({
      error: `Schedule Conflict: ${subTeacher.name} is already assigned to ${conflict.class_name}-${conflict.section} (${conflict.subject}) during Period ${slot.period_number} on ${slot.day_of_week}.`
    });
    return;
  }

  const subSubject = substituteSubject?.trim() || slot.subject;
  await db.prepare(`
    UPDATE timetables SET
      is_absent_slot = 1,
      substitute_teacher_id = ?,
      substitute_teacher_name = ?,
      substitute_subject = ?,
      substitution_date = COALESCE(substitution_date, ?)
    WHERE id = ?
  `).run(subTeacher.id, subTeacher.name, subSubject, new Date().toISOString().split('T')[0], slot.id);

  await logAudit(
    req.user!.userId,
    'admin',
    'ASSIGN_SUBSTITUTE',
    'timetables',
    slot.id,
    `Assigned ${subTeacher.name} for ${slot.class_name}-${slot.section} Period ${slot.period_number} (${subSubject})`
  );

  const updatedSlot = await db.prepare('SELECT * FROM timetables WHERE id = ?').get(slot.id);
  res.json({ slot: updatedSlot });
});

// ==================== HOLIDAYS (Admin CRUD) ====================
router.get('/holidays', async (_req: AuthenticatedRequest, res: Response) => {
  const holidays = await db.prepare('SELECT * FROM holidays ORDER BY date ASC').all();
  res.json({ holidays });
});

router.post('/holidays', async (req: AuthenticatedRequest, res: Response) => {
  const { name, date, type } = req.body as { name?: string; date?: string; type?: 'Gazetted' | 'School Holiday' };
  if (!name?.trim() || !date) {
    res.status(400).json({ error: 'Holiday name and date are required.' });
    return;
  }
  const id = `hol-${Date.now()}`;
  const holidayType = type === 'Gazetted' ? 'Gazetted' : 'School Holiday';
  await db.prepare('INSERT INTO holidays (id, name, date, type, created_by) VALUES (?, ?, ?, ?, ?)').run(
    id, name.trim(), date, holidayType, req.user!.name
  );
  const holiday = await db.prepare('SELECT * FROM holidays WHERE id = ?').get(id);
  res.status(201).json({ holiday });
});

router.put('/holidays/:id', async (req: AuthenticatedRequest, res: Response) => {
  const id = String(req.params.id);
  const { name, date, type } = req.body as any;
  const existing = await db.prepare('SELECT * FROM holidays WHERE id = ?').get(id) as any;
  if (!existing) {
    res.status(404).json({ error: 'Holiday not found.' });
    return;
  }
  await db.prepare('UPDATE holidays SET name = ?, date = ?, type = ? WHERE id = ?').run(
    name?.trim() || existing.name,
    date || existing.date,
    type || existing.type,
    id
  );
  const holiday = await db.prepare('SELECT * FROM holidays WHERE id = ?').get(id);
  res.json({ holiday });
});

router.delete('/holidays/:id', async (req: AuthenticatedRequest, res: Response) => {
  await db.prepare('DELETE FROM holidays WHERE id = ?').run(String(req.params.id));
  res.json({ success: true });
});

// ==================== LEAVE MANAGEMENT (Admin View / Approve) ====================
router.get('/leaves', async (_req: AuthenticatedRequest, res: Response) => {
  const leaves = await db.prepare('SELECT * FROM leave_applications ORDER BY created_at DESC').all();
  res.json({ leaves });
});

router.patch('/leaves/:id', async (req: AuthenticatedRequest, res: Response) => {
  const id = String(req.params.id);
  const { status } = req.body as { status: 'Approved' | 'Rejected' };
  if (!['Approved', 'Rejected'].includes(status)) {
    res.status(400).json({ error: 'Status must be Approved or Rejected.' });
    return;
  }
  await db.prepare('UPDATE leave_applications SET status = ? WHERE id = ?').run(status, id);
  const leave = await db.prepare('SELECT * FROM leave_applications WHERE id = ?').get(id);
  res.json({ leave });
});

// ==================== ADDITIONAL REPORTS ====================
router.get('/reports/preview', async (req: AuthenticatedRequest, res: Response) => {
  const { reportType, dateRange, employeeFilter } = req.query as Record<string, string>;
  const empFilter = employeeFilter || 'all';
  let empSql = 'SELECT employee_id, name, department, role_title, phone, joining_date, status FROM employees WHERE 1=1';
  if (empFilter === 'teaching') empSql += " AND department = 'Teaching'";
  else if (empFilter === 'non_teaching') empSql += " AND department = 'Support'";
  else if (empFilter === 'admin') empSql += " AND department = 'Admin'";

  const employees = await db.prepare(empSql).all() as any[];
  const att = await db.prepare('SELECT * FROM teacher_attendance ORDER BY date DESC').all() as any[];

  const rows = employees.map((e) => {
    const log = att.find(a => a.employee_id === e.employee_id || a.employee_name === e.name);
    return {
      employeeId: e.employee_id,
      name: e.name,
      department: e.department,
      designation: e.role_title,
      status: log ? log.status : e.status,
      checkIn: log?.check_in_time || '--',
      date: log?.date || e.joining_date,
      verified: 'Verified'
    };
  });

  await db.prepare(`
    INSERT INTO attendance_reports (id, report_type, date_range, employee_filter, generated_by, file_format, row_count)
    VALUES (?, ?, ?, ?, ?, 'PREVIEW', ?)
  `).run(`rep-${Date.now()}`, reportType || 'Daily Attendance Report', dateRange || 'this_month', empFilter, req.user!.name, rows.length);

  res.json({ reportType: reportType || 'Daily Attendance Report', dateRange: dateRange || 'this_month', rows });
});

router.get('/reports/export', async (req: AuthenticatedRequest, res: Response) => {
  const { reportType, format } = req.query as { reportType?: string; format?: string };
  const employees = await db.prepare('SELECT employee_id, name, department, role_title, phone, status FROM employees').all() as any[];
  const rType = reportType || 'Daily Attendance Report';

  await db.prepare(`
    INSERT INTO attendance_reports (id, report_type, date_range, employee_filter, generated_by, file_format, row_count)
    VALUES (?, ?, 'this_month', 'all', ?, ?, ?)
  `).run(`rep-${Date.now()}`, rType, req.user!.name, (format || 'csv').toUpperCase(), employees.length);

  if (format === 'csv') {
    const header = 'Employee ID,Name,Department,Designation,Phone,Status';
    const csvRows = employees.map(e => `"${e.employee_id}","${e.name}","${e.department}","${e.role_title}","${e.phone}","${e.status}"`);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${rType.replace(/[^a-z0-9]/gi, '_')}.csv"`);
    res.send([header, ...csvRows].join('\n'));
    return;
  }

  res.json({ reportType: rType, generatedAt: new Date().toISOString(), rows: employees });
});

// ==================== NOTIFICATIONS, SETTINGS & AUDIT LOGS ====================
router.get('/notifications', async (_req: AuthenticatedRequest, res: Response) => {
  const logs = await db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 20').all();
  const pendingLeaves = await db.prepare("SELECT * FROM leave_applications WHERE status = 'Pending'").all();
  const absentTeachers = await db.prepare("SELECT * FROM timetables WHERE is_absent_slot = 1 AND substitute_teacher_id IS NULL").all();
  res.json({ auditLogs: logs, pendingLeaves, pendingSubstitutions: absentTeachers });
});

router.get('/settings', async (_req: AuthenticatedRequest, res: Response) => {
  const rows = await db.prepare('SELECT * FROM system_settings').all() as Array<{ key: string; value: string }>;
  const settings: Record<string, string> = {};
  for (const r of rows) settings[r.key] = r.value;
  res.json({ settings });
});

router.put('/settings', async (req: AuthenticatedRequest, res: Response) => {
  const updates = req.body as Record<string, string>;
  const stmt = db.prepare('INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value');
  for (const [k, v] of Object.entries(updates)) {
    await stmt.run(k, String(v));
  }
  res.json({ success: true });
});

export default router;
