import { Router, Response } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { db, logAudit } from '../db/database.js';
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js';

const router = Router();
router.use(requireAuth, requireRole('teacher'));

const photosDir = path.resolve(process.cwd(), 'uploads', 'photos');
const studentPhotosDir = path.resolve(process.cwd(), 'uploads', 'students');
fs.mkdirSync(photosDir, { recursive: true });
fs.mkdirSync(studentPhotosDir, { recursive: true });

const photoStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, photosDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || '.jpg';
    cb(null, `geo-${Date.now()}-${Math.floor(Math.random() * 1000)}${ext}`);
  }
});

const studentPhotoStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, studentPhotosDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || '.jpg';
    cb(null, `stu-${Date.now()}-${Math.floor(Math.random() * 1000)}${ext}`);
  }
});

const uploadPhoto = multer({
  storage: photoStorage,
  limits: { fileSize: 10 * 1024 * 1024 }
});

const uploadStudentPhoto = multer({
  storage: studentPhotoStorage,
  limits: { fileSize: 5 * 1024 * 1024 }
});

async function getEmployee(req: AuthenticatedRequest) {
  let emp = await db.prepare('SELECT * FROM employees WHERE user_id = ?').get(req.user!.userId) as any;
  if (!emp && req.user!.employeeId) {
    emp = await db.prepare('SELECT * FROM employees WHERE id = ?').get(req.user!.employeeId) as any;
  }
  return emp;
}

async function getTeacherAssignedScope(emp: any) {
  const allocRows = await db
    .prepare('SELECT class_name, section, subject_name FROM teacher_allocations WHERE teacher_id = ?')
    .all(emp.id) as Array<{ class_name: string; section: string; subject_name: string }>;

  const ttRows = await db
    .prepare('SELECT DISTINCT class_name, section, subject FROM timetables WHERE teacher_id = ? OR substitute_teacher_id = ?')
    .all(emp.id, emp.id) as Array<{ class_name: string; section: string; subject: string }>;

  const classMap = new Map<string, Set<string>>();
  const pairMap = new Map<string, { className: string; section: string; subjects: Set<string> }>();
  const subjectSet = new Set<string>();

  const registerPair = (className: string, section: string, subject?: string) => {
    if (!className || !section) return;
    if (!classMap.has(className)) classMap.set(className, new Set());
    classMap.get(className)!.add(section);
    const key = `${className}||${section}`;
    if (!pairMap.has(key)) pairMap.set(key, { className, section, subjects: new Set() });
    if (subject) {
      pairMap.get(key)!.subjects.add(subject);
      subjectSet.add(subject);
    }
  };

  for (const r of allocRows) registerPair(r.class_name, r.section, r.subject_name);
  for (const r of ttRows) registerPair(r.class_name, r.section, r.subject);

  return {
    classes: Array.from(classMap.entries()).map(([className, secs]) => ({
      className,
      sections: Array.from(secs).sort()
    })),
    pairs: Array.from(pairMap.values()).map((p) => ({
      className: p.className,
      section: p.section,
      subjects: Array.from(p.subjects).sort()
    })),
    subjects: Array.from(subjectSet).sort(),
    hasAccess(className: string, section: string) {
      return pairMap.has(`${className}||${section}`);
    }
  };
}

function euclideanDistance(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = a[i] - b[i];
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

function isValidDescriptor(arr: unknown): arr is number[] {
  if (!Array.isArray(arr) || arr.length !== 128) return false;
  let normSq = 0;
  for (const v of arr) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return false;
    normSq += v * v;
  }
  return normSq > 0.0001;
}

// GET /api/teacher/dashboard
router.get('/dashboard', async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  if (!emp) {
    res.status(404).json({ error: 'Teacher employee profile not found.' });
    return;
  }

  const today = new Date().toISOString().split('T')[0];
  const dayMap = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const rawDay = dayMap[new Date().getDay()];
  const day = rawDay === 'Sun' ? 'Mon' : rawDay;

  // Classes assigned via allocations or timetables
  const allocations = await db
    .prepare('SELECT DISTINCT class_name, section, subject_name FROM teacher_allocations WHERE teacher_id = ?')
    .all(emp.id) as any[];

  // Today's timetable including substitution slots assigned TO this teacher
  const timetable = await db
    .prepare(`
      SELECT * FROM timetables
      WHERE day_of_week = ? AND (teacher_id = ? OR substitute_teacher_id = ?)
      ORDER BY period_number ASC
    `)
    .all(day, emp.id, emp.id) as any[];

  // Student attendance stats for today across teacher's classes
  const todayStudentAtt = await db
    .prepare('SELECT status FROM student_attendance WHERE date = ? AND marked_by = ?')
    .all(today, emp.name) as { status: string }[];

  const presentToday = todayStudentAtt.filter(a => a.status === 'Present').length;
  const absentToday = todayStudentAtt.filter(a => a.status === 'Absent').length;
  const totalMarked = todayStudentAtt.length;

  const assignments = await db
    .prepare('SELECT * FROM assignments WHERE teacher_id = ? ORDER BY created_at DESC')
    .all(emp.id);

  const notices = await db
    .prepare("SELECT * FROM notices WHERE target_audience IN ('All', 'Teachers') ORDER BY date DESC, created_at DESC LIMIT 5")
    .all();

  const pendingLeaves = (await db
    .prepare("SELECT COUNT(*) as cnt FROM leave_applications WHERE employee_id = ? AND status = 'Pending'")
    .get(emp.id) as { cnt: number }).cnt;

  res.json({
    teacher: {
      ...emp,
      assignedSections: JSON.parse(emp.assigned_sections || '[]'),
      subjects: JSON.parse(emp.subjects || '[]')
    },
    kpis: {
      myClassesCount: allocations.length,
      classLabels: allocations.map(a => `${a.class_name.replace('Class ', '')}-${a.section}`).slice(0, 3).join(', ') || 'No assigned classes',
      presentToday,
      totalRoster: totalMarked,
      absentToday,
      pendingSubmissions: assignments.length,
      pendingLeaves
    },
    todayDay: day,
    timetable,
    notices
  });
});

// GET /api/teacher/profile
router.get('/profile', async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  if (!emp) {
    res.status(404).json({ error: 'Teacher profile not found.' });
    return;
  }
  const profile = await db.prepare('SELECT * FROM profiles WHERE user_id = ?').get(req.user!.userId) as any;
  res.json({
    profile: {
      ...emp,
      assignedSections: JSON.parse(emp.assigned_sections || '[]'),
      subjects: JSON.parse(emp.subjects || '[]'),
      address: profile?.address || 'Civil Lines, Katol',
      designation: profile?.designation || emp.role_title
    }
  });
});

// GET /api/teacher/classes
router.get('/classes', async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  if (!emp) {
    res.status(404).json({ error: 'Teacher not found.' });
    return;
  }
  const allocations = await db
    .prepare('SELECT * FROM teacher_allocations WHERE teacher_id = ?')
    .all(emp.id);
  const classes = await db.prepare('SELECT * FROM classes').all();
  res.json({ allocations, classes });
});

// GET /api/teacher/assigned-options
router.get('/assigned-options', async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  if (!emp) {
    res.status(404).json({ error: 'Teacher not found.' });
    return;
  }
  const scope = await getTeacherAssignedScope(emp);
  res.json({
    classes: scope.classes,
    pairs: scope.pairs,
    subjects: scope.subjects
  });
});

// GET /api/teacher/students
router.get('/students', async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  if (!emp) {
    res.status(404).json({ error: 'Teacher not found.' });
    return;
  }
  const scope = await getTeacherAssignedScope(emp);
  if (scope.pairs.length === 0) {
    res.json({ students: [] });
    return;
  }
  const { className, section, search } = req.query as {
    className?: string;
    section?: string;
    search?: string;
  };

  let sql = `
    SELECT s.*,
           CASE WHEN f.id IS NOT NULL THEN 1 ELSE 0 END AS face_enrolled,
           f.updated_at AS face_enrolled_at,
           f.model_version AS face_model_version
    FROM students s
    LEFT JOIN student_face_templates f ON f.student_id = s.id
    WHERE 1=1
  `;
  const params: any[] = [];

  if (scope.pairs.length > 0) {
    const pairClauses = scope.pairs.map(() => '(s.class_name = ? AND s.section = ?)').join(' OR ');
    sql += ` AND (${pairClauses})`;
    for (const p of scope.pairs) {
      params.push(p.className, p.section);
    }
  }

  if (className && className !== 'All') {
    sql += ' AND s.class_name = ?';
    params.push(className);
  }
  if (section && section !== 'All') {
    sql += ' AND s.section = ?';
    params.push(section);
  }
  if (search?.trim()) {
    sql += ' AND (lower(s.name) LIKE ? OR lower(s.roll_no) LIKE ? OR lower(s.admission_no) LIKE ?)';
    const q = `%${search.trim().toLowerCase()}%`;
    params.push(q, q, q);
  }
  sql += ' ORDER BY s.class_name, s.section, CAST(NULLIF(regexp_replace(s.roll_no, \'[^0-9]\', \'\', \'g\'), \'\') AS INTEGER) ASC NULLS LAST, s.roll_no ASC';

  const students = await db.prepare(sql).all(...params);
  res.json({ students });
});

// POST /api/teacher/students (Teacher adds student to assigned class & section in shared database)
router.post('/students', uploadStudentPhoto.single('profilePhoto'), async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  if (!emp) {
    res.status(404).json({ error: 'Teacher profile not found.' });
    return;
  }

  const { name, rollNo, studentId, admissionNo, className, section, phone, gender, parentName } = req.body as Record<string, string | undefined>;
  const cleanName = name?.trim() || '';
  const cleanRoll = rollNo?.trim() || '';
  const cleanClass = className?.trim() || '';
  const cleanSection = section?.trim() || '';
  const cleanPhone = phone?.trim() || '';
  const cleanAdmissionNo = (admissionNo || studentId)?.trim();

  if (!cleanName || !cleanRoll || !cleanClass || !cleanSection) {
    res.status(400).json({ error: 'Student Full Name, Roll Number, Class, and Section are required.' });
    return;
  }

  if (cleanPhone && cleanPhone.replace(/\D/g, '').length < 10) {
    res.status(400).json({ error: 'A valid 10-digit mobile number is required.' });
    return;
  }

  const scope = await getTeacherAssignedScope(emp);
  if (!scope.hasAccess(cleanClass, cleanSection)) {
    res.status(403).json({
      error: `Unauthorized: ${cleanClass} Section ${cleanSection} is not assigned to your teaching profile.`
    });
    return;
  }

  const dupRoll = await db
    .prepare('SELECT id FROM students WHERE lower(class_name) = ? AND lower(section) = ? AND roll_no = ?')
    .get(cleanClass.toLowerCase(), cleanSection.toLowerCase(), cleanRoll);
  if (dupRoll) {
    res.status(409).json({
      error: `Roll Number ${cleanRoll} already exists in ${cleanClass} Section ${cleanSection}.`
    });
    return;
  }

  const finalAdmissionNo = cleanAdmissionNo || `SOS-${new Date().getFullYear().toString().slice(-2)}-${Math.floor(1000 + Math.random() * 9000)}`;
  const dupAdmission = await db
    .prepare('SELECT id FROM students WHERE lower(admission_no) = ?')
    .get(finalAdmissionNo.toLowerCase());
  if (dupAdmission) {
    res.status(409).json({
      error: `Student ID / Admission No ${finalAdmissionNo} is already registered.`
    });
    return;
  }

  const id = `std-${Date.now()}`;
  const validGender = gender && ['Male', 'Female', 'Other'].includes(gender) ? gender : 'Male';
  const profilePhotoUrl = req.file ? `/uploads/students/${req.file.filename}` : null;

  await db.prepare(`
    INSERT INTO students (
      id, admission_no, roll_no, name, gender, class_name, section,
      parent_name, contact_number, profile_photo_url, created_by_teacher_id, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active')
  `).run(
    id,
    finalAdmissionNo,
    cleanRoll,
    cleanName,
    validGender,
    cleanClass,
    cleanSection,
    parentName?.trim() || 'Guardian',
    cleanPhone,
    profilePhotoUrl,
    emp.id
  );

  await logAudit(
    req.user!.userId,
    'teacher',
    'CREATE_STUDENT',
    'students',
    id,
    `Teacher ${emp.name} enrolled ${cleanName} (${cleanClass}-${cleanSection}, Roll ${cleanRoll}, ID ${finalAdmissionNo})`
  );

  const created = await db.prepare('SELECT *, 0 AS face_enrolled FROM students WHERE id = ?').get(id);
  res.status(201).json({ student: created });
});

// POST /api/teacher/attendance/mark
router.post('/attendance/mark', async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  const { date, className, section, subject, periodNumber, entries } = req.body as {
    date?: string;
    className?: string;
    section?: string;
    subject?: string;
    periodNumber?: number;
    recognitionMethod?: string;
    entries?: Array<{ studentId: string; status: 'Present' | 'Absent' | 'Half Day' }>;
  };

  if (!date || !className || !section || !subject || !Array.isArray(entries) || entries.length === 0) {
    res.status(400).json({ error: 'Date, class, section, subject, and student entries are required.' });
    return;
  }

  const period = Number(periodNumber || 1);
  if (!Number.isInteger(period) || period < 1 || period > 20) {
    res.status(400).json({ error: 'Period must be a valid positive period number.' });
    return;
  }
  if (!emp) {
    res.status(404).json({ error: 'Teacher profile not found.' });
    return;
  }
  const scope = await getTeacherAssignedScope(emp);
  if (!scope.hasAccess(className, section)) {
    res.status(403).json({ error: 'This class and section are not assigned to you.' });
    return;
  }
  if (scope.subjects.length && !scope.subjects.includes(subject)) {
    res.status(403).json({ error: 'This subject is not assigned to you.' });
    return;
  }
  const attHeaderId = `att-${date}-${className}-${section}-${period}-${Date.now()}`;
  const markerName = emp?.name || req.user!.name;

  const client = await db.connect();
  const insertHeader = db.prepare(
    'INSERT INTO attendance (id, entity_type, date, class_name, section, subject, period_number, marked_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  , client);
  const upsertEntry = db.prepare(`
    INSERT INTO student_attendance (id, attendance_id, date, class_name, section, subject, period_number, student_id, student_name, roll_no, status, marked_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(date, class_name, section, subject, period_number, student_id)
    DO UPDATE SET status = excluded.status, marked_by = excluded.marked_by, attendance_id = excluded.attendance_id
  `, client);

  try {
    await client.query('BEGIN');
    await insertHeader.run(attHeaderId, 'student', date, className, section, subject, period, markerName);

    for (const entry of entries) {
      if (!['Present', 'Absent', 'Half Day'].includes(entry.status)) {
        throw new Error(`Invalid attendance status "${entry.status}". Only Present, Absent, or Half Day allowed.`);
      }
      const stu = await db.prepare('SELECT id, name, roll_no FROM students WHERE id = ?', client).get(entry.studentId) as any;
      if (!stu) throw new Error(`Student ${entry.studentId} was not found.`);
      const enrolled = await db.prepare('SELECT id FROM students WHERE id = ? AND class_name = ? AND section = ?', client)
        .get(stu.id, className, section);
      if (!enrolled) throw new Error(`Student ${stu.name} does not belong to ${className}-${section}.`);
      const previous = await db.prepare('SELECT status FROM student_attendance WHERE date = ? AND class_name = ? AND section = ? AND subject = ? AND period_number = ? AND student_id = ?', client)
        .get(date, className, section, subject, period, stu.id) as { status: string } | undefined;
      if (previous && previous.status !== entry.status) {
        await db.prepare(`INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, details) VALUES (?, ?, 'teacher', 'CORRECT_ATTENDANCE', 'student_attendance', ?, ?)`, client)
          .run(`aud-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, req.user!.userId, stu.id, `${date} ${className}-${section} ${subject} period ${period}: ${previous.status} → ${entry.status}`);
      }
      await upsertEntry.run(
        `sa-${date}-${className}-${section}-${period}-${stu.id}`,
        attHeaderId,
        date,
        className,
        section,
        subject,
        period,
        stu.id,
        stu.name,
        stu.roll_no,
        entry.status,
        markerName
      );
      const recognition = req.body.recognitionMethod === 'Face Recognition' ? 'Face Recognition' : 'Manual';
      await db.prepare('UPDATE student_attendance SET recognition_method = ?, confirmation_status = ? WHERE date = ? AND class_name = ? AND section = ? AND subject = ? AND period_number = ? AND student_id = ?', client)
        .run(recognition, 'Confirmed', date, className, section, subject, period, stu.id);
    }

    await client.query('COMMIT');
  } catch (err: any) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: err.message || 'Failed to save attendance.' });
    return;
  } finally {
    client.release();
  }

  await logAudit(req.user!.userId, 'teacher', 'MARK_ATTENDANCE', 'student_attendance', attHeaderId, `${className}-${section} ${subject} (${entries.length} students)`);

  res.status(201).json({
    success: true,
    message: `Attendance saved for ${className}-${section} (${subject}, Period ${period}).`,
    summary: {
      total: entries.length,
      present: entries.filter(e => e.status === 'Present').length,
      absent: entries.filter(e => e.status === 'Absent').length,
      halfDay: entries.filter(e => e.status === 'Half Day').length
    }
  });
});

// GET /api/teacher/attendance/history
router.get('/attendance/history', async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  if (!emp) { res.status(404).json({ error: 'Teacher not found.' }); return; }
  const scope = await getTeacherAssignedScope(emp);
  if (scope.pairs.length === 0) { res.json({ records: [] }); return; }
  const { date, className, section, subject } = req.query as Record<string, string | undefined>;
  let sql = 'SELECT * FROM student_attendance WHERE 1=1';
  const params: any[] = [];

  const pairClauses = scope.pairs.map(() => '(class_name = ? AND section = ?)').join(' OR ');
  sql += ` AND (${pairClauses})`;
  for (const pair of scope.pairs) params.push(pair.className, pair.section);

  if (date) {
    sql += ' AND date = ?';
    params.push(date);
  }
  if (className && className !== 'All') {
    sql += ' AND class_name = ?';
    params.push(className);
  }
  if (section && section !== 'All') {
    sql += ' AND section = ?';
    params.push(section);
  }
  if (subject && subject !== 'All') {
    sql += ' AND subject = ?';
    params.push(subject);
  }

  sql += ' ORDER BY date DESC, period_number ASC, CAST(roll_no AS INTEGER) ASC';
  const records = await db.prepare(sql).all(...params);
  res.json({ records });
});

// GET /api/teacher/attendance/subject-wise
router.get('/attendance/subject-wise', async (req: AuthenticatedRequest, res: Response) => {
  const { className, section, subject } = req.query as Record<string, string | undefined>;
  let sql = `
    SELECT
      subject,
      class_name,
      section,
      student_id,
      student_name,
      roll_no,
      COUNT(*) as total_sessions,
      SUM(CASE WHEN status = 'Present' THEN 1 ELSE 0 END) as present_count,
      SUM(CASE WHEN status = 'Absent' THEN 1 ELSE 0 END) as absent_count,
      SUM(CASE WHEN status = 'Half Day' THEN 1 ELSE 0 END) as half_day_count
    FROM student_attendance
    WHERE 1=1
  `;
  const params: any[] = [];
  if (className && className !== 'All') {
    sql += ' AND class_name = ?';
    params.push(className);
  }
  if (section && section !== 'All') {
    sql += ' AND section = ?';
    params.push(section);
  }
  if (subject && subject !== 'All') {
    sql += ' AND subject = ?';
    params.push(subject);
  }
  sql += ' GROUP BY subject, class_name, section, student_id, student_name, roll_no ORDER BY subject, roll_no ASC';

  const summaryRows = await db.prepare(sql).all(...params);
  const summary = summaryRows.map((row: any) => ({
    ...row,
    percentage: row.total_sessions > 0
      ? Number((((row.present_count + row.half_day_count * 0.5) / row.total_sessions) * 100).toFixed(1))
      : 0
  }));

  res.json({ summary });
});

// Assignments CRUD
router.get('/assignments', async (_req: AuthenticatedRequest, res: Response) => {
  const assignments = await db.prepare('SELECT * FROM assignments ORDER BY created_at DESC').all();
  res.json({ assignments });
});

router.post('/assignments', async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  const { title, description, className, section, subject, dueDate, maxMarks } = req.body as any;
  if (!title?.trim() || !description?.trim() || !className || !section || !subject || !dueDate) {
    res.status(400).json({ error: 'All assignment fields are required.' });
    return;
  }

  const id = `asg-${Date.now()}`;
  await db.prepare(`
    INSERT INTO assignments (id, title, description, class_name, section, subject, teacher_id, teacher_name, due_date, max_marks, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, title.trim(), description.trim(), className, section, subject, emp?.id || null, emp?.name || req.user!.name, dueDate, Number(maxMarks || 25), 'Active');

  const assignment = await db.prepare('SELECT * FROM assignments WHERE id = ?').get(id);
  res.status(201).json({ assignment });
});

// Results / Marks Entry
router.get('/results', async (_req: AuthenticatedRequest, res: Response) => {
  const resultRows = await db.prepare('SELECT * FROM results ORDER BY class_name, section, CAST(roll_no AS INTEGER) ASC').all();
  const results = resultRows.map((r: any) => ({ ...r, marks: JSON.parse(r.marks_json) }));
  res.json({ results });
});

router.post('/results', async (req: AuthenticatedRequest, res: Response) => {
  const { examName, className, section, studentId, subject, obtained, total } = req.body as any;
  if (!examName || !className || !section || !studentId || !subject || obtained === undefined || !total) {
    res.status(400).json({ error: 'Exam, class, student, subject, and marks are required.' });
    return;
  }

  const stu = await db.prepare('SELECT * FROM students WHERE id = ?').get(studentId) as any;
  if (!stu) {
    res.status(404).json({ error: 'Student not found.' });
    return;
  }

  const existing = await db
    .prepare('SELECT * FROM results WHERE exam_name = ? AND student_id = ?')
    .get(examName, studentId) as any;

  let marksArr: Array<{ subject: string; obtained: number; total: number }> = existing
    ? JSON.parse(existing.marks_json)
    : [];

  const idx = marksArr.findIndex(m => m.subject === subject);
  if (idx >= 0) {
    marksArr[idx] = { subject, obtained: Number(obtained), total: Number(total) };
  } else {
    marksArr.push({ subject, obtained: Number(obtained), total: Number(total) });
  }

  const totalObtained = marksArr.reduce((acc, m) => acc + m.obtained, 0);
  const totalMax = marksArr.reduce((acc, m) => acc + m.total, 0);
  const percentage = totalMax > 0 ? Number(((totalObtained / totalMax) * 100).toFixed(1)) : 0;
  const grade = percentage >= 90 ? 'A1' : percentage >= 80 ? 'A2' : percentage >= 70 ? 'B1' : percentage >= 60 ? 'B2' : percentage >= 50 ? 'C1' : 'D';

  if (existing) {
    await db.prepare(`
      UPDATE results SET marks_json = ?, total_obtained = ?, total_max = ?, percentage = ?, grade = ? WHERE id = ?
    `).run(JSON.stringify(marksArr), totalObtained, totalMax, percentage, grade, existing.id);
    const updated = await db.prepare('SELECT * FROM results WHERE id = ?').get(existing.id) as any;
    res.json({ result: { ...updated, marks: marksArr } });
  } else {
    const id = `res-${Date.now()}`;
    await db.prepare(`
      INSERT INTO results (id, exam_name, class_name, section, student_id, student_name, roll_no, marks_json, total_obtained, total_max, percentage, grade)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, examName, className, section, stu.id, stu.name, stu.roll_no, JSON.stringify(marksArr), totalObtained, totalMax, percentage, grade);
    const created = await db.prepare('SELECT * FROM results WHERE id = ?').get(id) as any;
    res.status(201).json({ result: { ...created, marks: marksArr } });
  }
});

// GET /api/teacher/timetable (shows assigned periods AND substitute duties!)
router.get('/timetable', async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  if (!emp) {
    res.status(404).json({ error: 'Teacher not found.' });
    return;
  }

  const day = req.query.day as string | undefined;
  let sql = `
    SELECT * FROM timetables
    WHERE (teacher_id = ? OR substitute_teacher_id = ?)
  `;
  const params: any[] = [emp.id, emp.id];
  if (day && day !== 'All') {
    sql += ' AND day_of_week = ?';
    params.push(day);
  }
  sql += ' ORDER BY day_of_week, period_number ASC';

  const rows = await db.prepare(sql).all(...params);
  res.json({ timetable: rows });
});

// Geotagged Photos
router.get('/photos', async (req: AuthenticatedRequest, res: Response) => {
  const photos = await db
    .prepare('SELECT * FROM uploaded_photos WHERE uploaded_by_user_id = ? ORDER BY created_at DESC')
    .all(req.user!.userId);
  res.json({ photos });
});

router.post('/photos', uploadPhoto.single('photo'), async (req: AuthenticatedRequest, res: Response) => {
  const { title, latitude, longitude, capturedDate, capturedTime, locationDetails } = req.body as Record<string, string>;

  if (latitude === undefined || longitude === undefined) {
    res.status(400).json({ error: 'GPS Latitude and Longitude are required for geotagged photo upload.' });
    return;
  }

  const lat = Number(latitude);
  const lng = Number(longitude);
  if (Number.isNaN(lat) || Number.isNaN(lng)) {
    res.status(400).json({ error: 'Invalid GPS coordinates.' });
    return;
  }

  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    res.status(400).json({ error: 'GPS coordinates are outside the valid latitude/longitude range.' });
    return;
  }

  if (!req.file) {
    res.status(400).json({ error: 'A photo file is required. Photos cannot be saved without an uploaded image.' });
    return;
  }

  const fileUrl = `/uploads/photos/${req.file.filename}`;

  const id = `pho-${Date.now()}`;
  const now = new Date();
  if (!capturedDate || !capturedTime) {
    res.status(400).json({ error: 'Capture date and time are required with the photo.' });
    return;
  }
  const cDate = capturedDate;
  const cTime = capturedTime;

  await db.prepare(`
    INSERT INTO uploaded_photos (id, uploaded_by_user_id, uploaded_by_name, teacher_id, class_name, section, attendance_id, title, image_url, latitude, longitude, captured_date, captured_time, location_details)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    req.user!.userId,
    req.user!.name,
    (await getEmployee(req))?.id || null,
    req.body.className?.trim() || null,
    req.body.section?.trim() || null,
    req.body.attendanceId?.trim() || null,
    title?.trim() || 'Campus Activity Photo',
    fileUrl,
    lat,
    lng,
    cDate,
    cTime,
    locationDetails?.trim() || `GPS ${lat}, ${lng}`
  );

  await logAudit(req.user!.userId, 'teacher', 'UPLOAD_GEOTAG_PHOTO', 'uploaded_photos', id, `Lat:${lat}, Lng:${lng}`);
  const created = await db.prepare('SELECT * FROM uploaded_photos WHERE id = ?').get(id);
  res.status(201).json({ photo: created });
});

// Employee Self-Service: Selfie & Location Check-In / Check-Out
router.get('/self-service/status', async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  if (!emp) {
    res.status(404).json({ error: 'Teacher not found.' });
    return;
  }
  const today = new Date().toISOString().split('T')[0];
  const record = await db
    .prepare('SELECT * FROM teacher_attendance WHERE employee_id = ? AND date = ?')
    .get(emp.id, today);
  res.json({ record: record || null });
});

router.post('/self-service/check-in', async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  if (!emp) {
    res.status(404).json({ error: 'Teacher not found.' });
    return;
  }
  const { action, latitude, longitude, locationDetails } = req.body as {
    action: 'check_in' | 'check_out';
    latitude?: number;
    longitude?: number;
    locationDetails?: string;
  };

  const today = new Date().toISOString().split('T')[0];
  const nowTime = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const existing = await db
    .prepare('SELECT * FROM teacher_attendance WHERE employee_id = ? AND date = ?')
    .get(emp.id, today) as any;

  if (action === 'check_in') {
    if (existing) {
      await db.prepare(`
        UPDATE teacher_attendance SET check_in_time = ?, status = 'Present', method = 'Selfie+Location', latitude = ?, longitude = ?, location_details = ?
        WHERE id = ?
      `).run(nowTime, latitude ?? 21.2724, longitude ?? 78.5871, locationDetails || 'SOS Katol Campus', existing.id);
    } else {
      await db.prepare(`
        INSERT INTO teacher_attendance (id, employee_id, employee_name, date, check_in_time, status, method, latitude, longitude, location_details)
        VALUES (?, ?, ?, ?, ?, 'Present', 'Selfie+Location', ?, ?, ?)
      `).run(`ta-${Date.now()}`, emp.id, emp.name, today, nowTime, latitude ?? 21.2724, longitude ?? 78.5871, locationDetails || 'SOS Katol Campus');
    }
  } else {
    if (existing) {
      await db.prepare('UPDATE teacher_attendance SET check_out_time = ? WHERE id = ?').run(nowTime, existing.id);
    } else {
      await db.prepare(`
        INSERT INTO teacher_attendance (id, employee_id, employee_name, date, check_out_time, status, method, latitude, longitude, location_details)
        VALUES (?, ?, ?, ?, ?, 'Present', 'Selfie+Location', ?, ?, ?)
      `).run(`ta-${Date.now()}`, emp.id, emp.name, today, nowTime, latitude ?? 21.2724, longitude ?? 78.5871, locationDetails || 'SOS Katol Campus');
    }
  }

  const updated = await db.prepare('SELECT * FROM teacher_attendance WHERE employee_id = ? AND date = ?').get(emp.id, today);
  res.json({ record: updated });
});

// Leave Applications
router.get('/leaves', async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  if (!emp) {
    res.status(404).json({ error: 'Employee not found.' });
    return;
  }
  const leaves = await db
    .prepare('SELECT * FROM leave_applications WHERE employee_id = ? ORDER BY created_at DESC')
    .all(emp.id);
  res.json({ leaves });
});

router.post('/leaves', async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  if (!emp) {
    res.status(404).json({ error: 'Employee not found.' });
    return;
  }
  const { leaveType, fromDate, toDate, reason } = req.body as any;
  if (!leaveType || !fromDate || !toDate || !reason?.trim()) {
    res.status(400).json({ error: 'Leave type, dates, and reason are required.' });
    return;
  }

  const id = `lv-${Date.now()}`;
  await db.prepare(`
    INSERT INTO leave_applications (id, employee_id, employee_name, leave_type, from_date, to_date, reason, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending')
  `).run(id, emp.id, emp.name, leaveType, fromDate, toDate, reason.trim());

  await logAudit(req.user!.userId, 'teacher', 'REQUEST_LEAVE', 'leave_applications', id, `${leaveType} (${fromDate} to ${toDate})`);
  const leave = await db.prepare('SELECT * FROM leave_applications WHERE id = ?').get(id);
  res.status(201).json({ leave });
});

router.delete('/leaves/:id', async (req: AuthenticatedRequest, res: Response) => {
  const emp = await getEmployee(req);
  if (!emp) {
    res.status(404).json({ error: 'Employee not found.' });
    return;
  }
  const leaveId = String(req.params.id);
  const leave = await db.prepare('SELECT * FROM leave_applications WHERE id = ?').get(leaveId) as any;
  if (!leave) {
    res.status(404).json({ error: 'Leave application not found.' });
    return;
  }
  if (leave.employee_id !== emp.id) {
    res.status(403).json({ error: 'You can only delete your own leave applications.' });
    return;
  }
  if (leave.status !== 'Pending') {
    res.status(400).json({ error: 'Only Pending leave applications can be deleted.' });
    return;
  }

  await db.prepare('DELETE FROM leave_applications WHERE id = ?').run(leaveId);
  await logAudit(req.user!.userId, 'teacher', 'DELETE_LEAVE', 'leave_applications', leaveId, 'Deleted pending leave application');
  res.json({ success: true });
});

// Holidays (Read-only for teachers)
router.get('/holidays', async (_req: AuthenticatedRequest, res: Response) => {
  const holidays = await db.prepare('SELECT * FROM holidays ORDER BY date ASC').all();
  res.json({ holidays });
});

export default router;
