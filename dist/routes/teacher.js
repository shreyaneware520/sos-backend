import { Router } from 'express';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { db, logAudit } from '../db/database.js';
import { removeFiles, saveFile, withFileLinks } from '../storage.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { canonicalSchoolClassName, ensureSchoolClass, listSchoolClasses, renameEmptySchoolSection, SCHOOL_CLASSES, schoolClassStorageNames } from '../school-classes.js';
const router = Router();
router.use(requireAuth, requireRole('teacher'));
const uploadPhoto = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 }
});
const uploadAttendancePhoto = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024 } });
const attendancePhotoLinkCache = new Map();
async function signedAttendancePhoto(path) {
    const cached = attendancePhotoLinkCache.get(path);
    if (cached && cached.expiresAt > Date.now())
        return cached.url;
    const origin = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const bucket = process.env.SUPABASE_ATTENDANCE_BUCKET || 'teacher-attendance';
    if (!origin || !key)
        throw new Error('Supabase Storage is not configured on the backend.');
    const encodedPath = path.split('/').map(encodeURIComponent).join('/');
    const response = await fetch(`${origin.replace(/\/$/, '')}/storage/v1/object/sign/${encodeURIComponent(bucket)}/${encodedPath}`, {
        method: 'POST', headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 86400 })
    });
    if (!response.ok)
        throw new Error('Could not create a secure attendance photo link.');
    const payload = await response.json();
    if (!payload.signedURL)
        throw new Error('Supabase Storage returned no signed photo link.');
    const url = payload.signedURL.startsWith('http') ? payload.signedURL : `${origin.replace(/\/$/, '')}/storage/v1${payload.signedURL}`;
    attendancePhotoLinkCache.set(path, { url, expiresAt: Date.now() + 23 * 60 * 60 * 1000 });
    return url;
}
/** The status of a Supabase Storage reply. Errors can carry the real code in the body. */
async function storageStatus(response) {
    if (response.ok)
        return response.status;
    const body = await response.clone().json().catch(() => null);
    return Number(body?.statusCode) || response.status;
}
const uploadStudentPhoto = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 }
});
// One unavailable photo must not hide the whole screen.
const attendancePhotoLink = (photoPath) => signedAttendancePhoto(photoPath).catch((error) => {
    console.error('Attendance photo link failed:', error);
    return null;
});
export async function getEmployee(req) {
    let emp = await db.prepare('SELECT * FROM employees WHERE user_id = ?').get(req.user.userId);
    if (!emp && req.user.employeeId) {
        emp = await db.prepare('SELECT * FROM employees WHERE id = ?').get(req.user.employeeId);
    }
    return emp;
}
export async function getTeacherAssignedScope(emp) {
    const allocRows = await db
        .prepare('SELECT class_name, section, subject_name FROM teacher_allocations WHERE teacher_id = ?')
        .all(emp.id);
    const ttRows = await db
        .prepare('SELECT DISTINCT class_name, section, subject FROM timetables WHERE teacher_id = ? OR substitute_teacher_id = ?')
        .all(emp.id, emp.id);
    const classMap = new Map();
    const pairMap = new Map();
    const subjectSet = new Set();
    const registerPair = (className, section, subject) => {
        if (!className || !section)
            return;
        if (!classMap.has(className))
            classMap.set(className, new Set());
        classMap.get(className).add(section);
        const key = `${className}||${section}`;
        if (!pairMap.has(key))
            pairMap.set(key, { className, section, subjects: new Set() });
        if (subject) {
            pairMap.get(key).subjects.add(subject);
            subjectSet.add(subject);
        }
    };
    for (const r of allocRows)
        registerPair(r.class_name, r.section, r.subject_name);
    for (const r of ttRows)
        registerPair(r.class_name, r.section, r.subject);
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
        hasAccess(className, section) {
            return pairMap.has(`${className}||${section}`);
        }
    };
}
function euclideanDistance(a, b) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
        const diff = a[i] - b[i];
        sum += diff * diff;
    }
    return Math.sqrt(sum);
}
function isValidDescriptor(arr) {
    if (!Array.isArray(arr) || arr.length !== 128)
        return false;
    let normSq = 0;
    for (const v of arr) {
        if (typeof v !== 'number' || !Number.isFinite(v))
            return false;
        normSq += v * v;
    }
    return normSq > 0.0001;
}
// GET /api/teacher/dashboard
router.get('/dashboard', async (req, res) => {
    const emp = await getEmployee(req);
    if (!emp) {
        res.status(404).json({ error: 'Teacher employee profile not found.' });
        return;
    }
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const dayMap = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const rawDay = dayMap[new Date().getDay()];
    const day = rawDay === 'Sun' ? 'Mon' : rawDay;
    // Classes assigned via allocations or timetables
    const allocations = await db
        .prepare('SELECT DISTINCT class_name, section, subject_name FROM teacher_allocations WHERE teacher_id = ?')
        .all(emp.id);
    // Today's timetable including substitution slots assigned TO this teacher
    const timetable = await db
        .prepare(`
      SELECT * FROM timetables
      WHERE day_of_week = ? AND (teacher_id = ? OR substitute_teacher_id = ?)
      ORDER BY period_number ASC
    `)
        .all(day, emp.id, emp.id);
    // Student attendance stats for today across teacher's classes
    const todayStudentAtt = await db
        .prepare('SELECT status FROM student_attendance WHERE date = ? AND marked_by = ?')
        .all(today, emp.name);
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
        .get(emp.id)).cnt;
    const attendanceEvents = await db.prepare('SELECT * FROM teacher_attendance_events WHERE employee_id = ? ORDER BY captured_at DESC LIMIT 10').all(emp.id);
    const geotaggedAttendance = await Promise.all(attendanceEvents.map(async (event) => ({ ...event, photo_url: await attendancePhotoLink(event.photo_url) })));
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
        geotaggedAttendance,
        timetable,
        notices
    });
});
// GET /api/teacher/profile
router.get('/profile', async (req, res) => {
    const emp = await getEmployee(req);
    if (!emp) {
        res.status(404).json({ error: 'Teacher profile not found.' });
        return;
    }
    const profile = await db.prepare('SELECT * FROM profiles WHERE user_id = ?').get(req.user.userId);
    res.json({
        profile: {
            ...emp,
            assignedSections: JSON.parse(emp.assigned_sections || '[]'),
            subjects: JSON.parse(emp.subjects || '[]'),
            address: profile?.address ?? null,
            designation: profile?.designation || emp.role_title
        }
    });
});
// GET /api/teacher/classes
router.get('/classes', async (req, res) => {
    const emp = await getEmployee(req);
    if (!emp) {
        res.status(404).json({ error: 'Teacher not found.' });
        return;
    }
    const allocations = await db
        .prepare('SELECT * FROM teacher_allocations WHERE teacher_id = ?')
        .all(emp.id);
    const classes = await listSchoolClasses();
    const managedClassNames = [...new Set(allocations
            .map((allocation) => canonicalSchoolClassName(allocation.class_name))
            .filter((name) => !!name))];
    const managedPairs = allocations.map((allocation) => ({
        className: canonicalSchoolClassName(allocation.class_name),
        section: allocation.section
    })).filter((pair) => !!pair.className);
    res.json({ allocations, classes, managedClassNames, managedPairs });
});
router.post('/sections', async (req, res) => {
    const emp = await getEmployee(req);
    if (!emp) {
        res.status(404).json({ error: 'Teacher profile not found.' });
        return;
    }
    const className = typeof req.body?.className === 'string' ? req.body.className.trim() : '';
    const sectionName = typeof req.body?.sectionName === 'string' ? req.body.sectionName.trim() : '';
    if (!SCHOOL_CLASSES.includes(className)) {
        res.status(400).json({ error: 'Choose a class from Nursery through Class 10.' });
        return;
    }
    if (!/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,15}$/u.test(sectionName)) {
        res.status(400).json({ error: 'Enter a section name with up to 16 letters, numbers, spaces, hyphens, or underscores.' });
        return;
    }
    const storageNames = schoolClassStorageNames(className);
    const sourceAllocations = await db.prepare(`
    SELECT subject_name FROM teacher_allocations WHERE teacher_id = ? AND class_name IN (${storageNames.map(() => '?').join(', ')})
  `).all(emp.id, ...storageNames);
    if (!sourceAllocations.length) {
        res.status(403).json({ error: 'You may add sections only to a class currently assigned to you.' });
        return;
    }
    const client = await db.connect();
    let transactionOpen = false;
    let section;
    try {
        await client.query('BEGIN');
        transactionOpen = true;
        const schoolClass = await ensureSchoolClass(className, client);
        await db.prepare('SELECT id FROM classes WHERE id = ? FOR UPDATE', client).get(schoolClass.id);
        const duplicate = await db.prepare('SELECT id FROM sections WHERE class_id = ? AND lower(name) = lower(?)', client)
            .get(schoolClass.id, sectionName);
        if (duplicate) {
            await client.query('ROLLBACK');
            transactionOpen = false;
            res.status(409).json({ error: `${className} already has a section named ${sectionName}.` });
            return;
        }
        const id = `sec-${randomUUID()}`;
        await db.prepare('INSERT INTO sections (id, class_id, name) VALUES (?, ?, ?)', client).run(id, schoolClass.id, sectionName);
        for (const allocation of sourceAllocations) {
            await db.prepare(`
        INSERT INTO teacher_allocations (id, teacher_id, teacher_name, class_name, section, subject_name)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (class_name, section, subject_name) DO NOTHING
      `, client).run(`alloc-${randomUUID()}`, emp.id, emp.name, schoolClass.name, sectionName, allocation.subject_name);
        }
        await client.query('COMMIT');
        transactionOpen = false;
        section = { id, className, name: sectionName };
    }
    catch (error) {
        if (transactionOpen)
            await client.query('ROLLBACK');
        if (error?.code === '23505') {
            res.status(409).json({ error: `${className} already has a section named ${sectionName}.` });
            return;
        }
        throw error;
    }
    finally {
        client.release();
    }
    try {
        await logAudit(req.user.userId, 'teacher', 'CREATE_SECTION', 'sections', section.id, `Added ${className} Section ${sectionName}`);
    }
    catch (error) {
        console.error('Section created, but audit logging failed:', error);
    }
    res.status(201).json({ section });
});
router.patch('/sections', async (req, res) => {
    const emp = await getEmployee(req);
    if (!emp) {
        res.status(404).json({ error: 'Teacher profile not found.' });
        return;
    }
    const className = typeof req.body?.className === 'string' ? req.body.className.trim() : '';
    const sectionName = typeof req.body?.sectionName === 'string' ? req.body.sectionName.trim() : '';
    const newName = typeof req.body?.newName === 'string' ? req.body.newName.trim() : '';
    if (!SCHOOL_CLASSES.includes(className)) {
        res.status(400).json({ error: 'Choose a class from Nursery through Class 10.' });
        return;
    }
    if (!/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,15}$/u.test(sectionName) || !/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,15}$/u.test(newName)) {
        res.status(400).json({ error: 'Enter valid section names with up to 16 letters, numbers, spaces, hyphens, or underscores.' });
        return;
    }
    if (sectionName.toLocaleLowerCase() === newName.toLocaleLowerCase()) {
        res.status(400).json({ error: 'Choose a different section name.' });
        return;
    }
    const client = await db.connect();
    let transactionOpen = false;
    let section;
    try {
        await client.query('BEGIN');
        transactionOpen = true;
        const storageNames = schoolClassStorageNames(className);
        const assigned = await db.prepare(`
      SELECT id FROM teacher_allocations
      WHERE teacher_id = ? AND class_name IN (${storageNames.map(() => '?').join(', ')}) AND lower(section) = lower(?)
    `, client).get(emp.id, ...storageNames, sectionName);
        if (!assigned) {
            await client.query('ROLLBACK');
            transactionOpen = false;
            res.status(403).json({ error: 'You may rename only sections assigned to you.' });
            return;
        }
        const result = await renameEmptySchoolSection(className, sectionName, newName, client);
        if (!result.ok) {
            await client.query('ROLLBACK');
            transactionOpen = false;
            res.status(result.status).json({ error: result.error });
            return;
        }
        section = result.section;
        await client.query('COMMIT');
        transactionOpen = false;
    }
    catch (error) {
        if (transactionOpen)
            await client.query('ROLLBACK');
        throw error;
    }
    finally {
        client.release();
    }
    try {
        await logAudit(req.user.userId, 'teacher', 'RENAME_SECTION', 'sections', section.id, `Renamed ${className} Section ${sectionName} to ${newName}`);
    }
    catch (error) {
        console.error('Section renamed, but audit logging failed:', error);
    }
    res.json({ section });
});
// GET /api/teacher/assigned-options
router.get('/assigned-options', async (req, res) => {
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
router.get('/students', async (req, res) => {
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
    const { className, section, search } = req.query;
    let sql = `
    SELECT s.*,
           CASE WHEN f.id IS NOT NULL THEN 1 ELSE 0 END AS face_enrolled,
           f.updated_at AS face_enrolled_at,
           f.model_version AS face_model_version
    FROM students s
    LEFT JOIN student_face_templates f ON f.student_id = s.id
    WHERE 1=1
  `;
    const params = [];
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
router.post('/students', uploadStudentPhoto.single('profilePhoto'), async (req, res) => {
    const emp = await getEmployee(req);
    if (!emp) {
        res.status(404).json({ error: 'Teacher profile not found.' });
        return;
    }
    const { name, rollNo, studentId, admissionNo, className, section, phone, gender, parentName } = req.body;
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
    if (!gender || !['Male', 'Female', 'Other'].includes(gender)) {
        res.status(400).json({ error: 'Choose a valid student gender.' });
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
    const validSection = await db.prepare(`
    SELECT s.id FROM sections s JOIN classes c ON c.id = s.class_id
    WHERE c.name = ? AND lower(s.name) = lower(?)
  `).get(cleanClass, cleanSection);
    if (!validSection) {
        res.status(400).json({ error: `Section ${cleanSection} does not exist in ${cleanClass}.` });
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
    const profilePhotoUrl = req.file
        ? await saveFile(`students/${id}${path.extname(req.file.originalname) || '.jpg'}`, req.file.buffer, req.file.mimetype)
        : null;
    await db.prepare(`
    INSERT INTO students (
      id, admission_no, roll_no, name, gender, class_name, section,
      parent_name, contact_number, profile_photo_url, created_by_teacher_id, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active')
  `).run(id, finalAdmissionNo, cleanRoll, cleanName, gender, cleanClass, cleanSection, parentName?.trim() || null, cleanPhone, profilePhotoUrl, emp.id);
    await logAudit(req.user.userId, 'teacher', 'CREATE_STUDENT', 'students', id, `Teacher ${emp.name} enrolled ${cleanName} (${cleanClass}-${cleanSection}, Roll ${cleanRoll}, ID ${finalAdmissionNo})`);
    const [created] = await withFileLinks(await db.prepare('SELECT *, 0 AS face_enrolled FROM students WHERE id = ?').all(id), 'profile_photo_url');
    res.status(201).json({ student: created });
});
// POST /api/teacher/attendance/mark
router.post('/attendance/mark', async (req, res) => {
    const emp = await getEmployee(req);
    const { date, className, section, subject, periodNumber, entries } = req.body;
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
    const markerName = emp?.name || req.user.name;
    const client = await db.connect();
    const insertHeader = db.prepare('INSERT INTO attendance (id, entity_type, date, class_name, section, subject, period_number, marked_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', client);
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
            const stu = await db.prepare('SELECT id, name, roll_no FROM students WHERE id = ?', client).get(entry.studentId);
            if (!stu)
                throw new Error(`Student ${entry.studentId} was not found.`);
            const enrolled = await db.prepare('SELECT id FROM students WHERE id = ? AND class_name = ? AND section = ?', client)
                .get(stu.id, className, section);
            if (!enrolled)
                throw new Error(`Student ${stu.name} does not belong to ${className}-${section}.`);
            const previous = await db.prepare('SELECT status FROM student_attendance WHERE date = ? AND class_name = ? AND section = ? AND subject = ? AND period_number = ? AND student_id = ?', client)
                .get(date, className, section, subject, period, stu.id);
            if (previous && previous.status !== entry.status) {
                await db.prepare(`INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, details) VALUES (?, ?, 'teacher', 'CORRECT_ATTENDANCE', 'student_attendance', ?, ?)`, client)
                    .run(`aud-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, req.user.userId, stu.id, `${date} ${className}-${section} ${subject} period ${period}: ${previous.status} → ${entry.status}`);
            }
            await upsertEntry.run(`sa-${date}-${className}-${section}-${period}-${stu.id}`, attHeaderId, date, className, section, subject, period, stu.id, stu.name, stu.roll_no, entry.status, markerName);
            const recognition = req.body.recognitionMethod === 'Face Recognition' ? 'Face Recognition' : 'Manual';
            await db.prepare('UPDATE student_attendance SET recognition_method = ?, confirmation_status = ? WHERE date = ? AND class_name = ? AND section = ? AND subject = ? AND period_number = ? AND student_id = ?', client)
                .run(recognition, 'Confirmed', date, className, section, subject, period, stu.id);
        }
        await client.query('COMMIT');
    }
    catch (err) {
        await client.query('ROLLBACK');
        res.status(400).json({ error: err.message || 'Failed to save attendance.' });
        return;
    }
    finally {
        client.release();
    }
    await logAudit(req.user.userId, 'teacher', 'MARK_ATTENDANCE', 'student_attendance', attHeaderId, `${className}-${section} ${subject} (${entries.length} students)`);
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
router.get('/attendance/history', async (req, res) => {
    const emp = await getEmployee(req);
    if (!emp) {
        res.status(404).json({ error: 'Teacher not found.' });
        return;
    }
    const scope = await getTeacherAssignedScope(emp);
    if (scope.pairs.length === 0) {
        res.json({ records: [] });
        return;
    }
    const { date, className, section, subject } = req.query;
    let sql = 'SELECT * FROM student_attendance WHERE 1=1';
    const params = [];
    const pairClauses = scope.pairs.map(() => '(class_name = ? AND section = ?)').join(' OR ');
    sql += ` AND (${pairClauses})`;
    for (const pair of scope.pairs)
        params.push(pair.className, pair.section);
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
    sql += " ORDER BY date DESC, period_number ASC, CAST(NULLIF(regexp_replace(roll_no, '[^0-9]', '', 'g'), '') AS INTEGER) ASC NULLS LAST, roll_no ASC";
    const records = await db.prepare(sql).all(...params);
    res.json({ records });
});
// GET /api/teacher/attendance/subject-wise
router.get('/attendance/subject-wise', async (req, res) => {
    const { className, section, subject } = req.query;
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
    const params = [];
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
    const summary = summaryRows.map((row) => ({
        ...row,
        percentage: row.total_sessions > 0
            ? Number((((row.present_count + row.half_day_count * 0.5) / row.total_sessions) * 100).toFixed(1))
            : 0
    }));
    res.json({ summary });
});
// Assignments CRUD
router.get('/assignments', async (_req, res) => {
    const assignments = await db.prepare('SELECT * FROM assignments ORDER BY created_at DESC').all();
    res.json({ assignments });
});
router.post('/assignments', async (req, res) => {
    const emp = await getEmployee(req);
    const { title, description, className, section, subject, dueDate, maxMarks } = req.body;
    if (!title?.trim() || !description?.trim() || !className || !section || !subject || !dueDate) {
        res.status(400).json({ error: 'All assignment fields are required.' });
        return;
    }
    const id = `asg-${Date.now()}`;
    await db.prepare(`
    INSERT INTO assignments (id, title, description, class_name, section, subject, teacher_id, teacher_name, due_date, max_marks, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, title.trim(), description.trim(), className, section, subject, emp?.id || null, emp?.name || req.user.name, dueDate, Number(maxMarks || 25), 'Active');
    const assignment = await db.prepare('SELECT * FROM assignments WHERE id = ?').get(id);
    res.status(201).json({ assignment });
});
// Results / Marks Entry
router.get('/results', async (_req, res) => {
    const resultRows = await db.prepare("SELECT * FROM results ORDER BY class_name, section, CAST(NULLIF(regexp_replace(roll_no, '[^0-9]', '', 'g'), '') AS INTEGER) ASC NULLS LAST, roll_no ASC").all();
    const results = resultRows.map((r) => ({ ...r, marks: JSON.parse(r.marks_json) }));
    res.json({ results });
});
router.post('/results', async (req, res) => {
    const { examName, className, section, studentId, subject, obtained, total } = req.body;
    if (!examName || !className || !section || !studentId || !subject || obtained === undefined || !total) {
        res.status(400).json({ error: 'Exam, class, student, subject, and marks are required.' });
        return;
    }
    const stu = await db.prepare('SELECT * FROM students WHERE id = ?').get(studentId);
    if (!stu) {
        res.status(404).json({ error: 'Student not found.' });
        return;
    }
    const emp = await getEmployee(req);
    if (!emp || !(await getTeacherAssignedScope(emp)).hasAccess(stu.class_name, stu.section)) {
        res.status(403).json({ error: 'This student is not in a class assigned to you.' });
        return;
    }
    const existing = await db
        .prepare('SELECT * FROM results WHERE exam_name = ? AND student_id = ?')
        .get(examName, studentId);
    let marksArr = existing
        ? JSON.parse(existing.marks_json)
        : [];
    const idx = marksArr.findIndex(m => m.subject === subject);
    if (idx >= 0) {
        marksArr[idx] = { subject, obtained: Number(obtained), total: Number(total) };
    }
    else {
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
        const updated = await db.prepare('SELECT * FROM results WHERE id = ?').get(existing.id);
        res.json({ result: { ...updated, marks: marksArr } });
    }
    else {
        const id = `res-${Date.now()}`;
        await db.prepare(`
      INSERT INTO results (id, exam_name, class_name, section, student_id, student_name, roll_no, marks_json, total_obtained, total_max, percentage, grade)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, examName, className, section, stu.id, stu.name, stu.roll_no, JSON.stringify(marksArr), totalObtained, totalMax, percentage, grade);
        const created = await db.prepare('SELECT * FROM results WHERE id = ?').get(id);
        res.status(201).json({ result: { ...created, marks: marksArr } });
    }
});
// GET /api/teacher/timetable (shows assigned periods AND substitute duties!)
router.get('/timetable', async (req, res) => {
    const emp = await getEmployee(req);
    if (!emp) {
        res.status(404).json({ error: 'Teacher not found.' });
        return;
    }
    const day = req.query.day;
    let sql = `
    SELECT * FROM timetables
    WHERE (teacher_id = ? OR substitute_teacher_id = ?)
  `;
    const params = [emp.id, emp.id];
    if (day && day !== 'All') {
        sql += ' AND day_of_week = ?';
        params.push(day);
    }
    sql += ' ORDER BY day_of_week, period_number ASC';
    const rows = await db.prepare(sql).all(...params);
    res.json({ timetable: rows });
});
// Geotagged Photos
router.get('/photos', async (req, res) => {
    const photos = await db
        .prepare('SELECT * FROM uploaded_photos WHERE uploaded_by_user_id = ? ORDER BY created_at DESC')
        .all(req.user.userId);
    res.json({ photos: await withFileLinks(photos, 'image_url') });
});
router.post('/photos', uploadPhoto.single('photo'), async (req, res) => {
    const { title, latitude, longitude, capturedDate, capturedTime, locationDetails } = req.body;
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
    const id = `pho-${Date.now()}`;
    const now = new Date();
    if (!capturedDate || !capturedTime) {
        res.status(400).json({ error: 'Capture date and time are required with the photo.' });
        return;
    }
    const cDate = capturedDate;
    const cTime = capturedTime;
    const ext = path.extname(req.file.originalname) || '.jpg';
    const photoPath = await saveFile(`photos/${req.user.userId}/${id}-${Math.floor(Math.random() * 1000)}${ext}`, req.file.buffer, req.file.mimetype);
    await db.prepare(`
    INSERT INTO uploaded_photos (id, uploaded_by_user_id, uploaded_by_name, teacher_id, class_name, section, attendance_id, title, image_url, latitude, longitude, captured_date, captured_time, location_details)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, req.user.userId, req.user.name, (await getEmployee(req))?.id || null, req.body.className?.trim() || null, req.body.section?.trim() || null, req.body.attendanceId?.trim() || null, title?.trim() || 'Campus Activity Photo', photoPath, lat, lng, cDate, cTime, locationDetails?.trim() || `GPS ${lat}, ${lng}`);
    await logAudit(req.user.userId, 'teacher', 'UPLOAD_GEOTAG_PHOTO', 'uploaded_photos', id, `Lat:${lat}, Lng:${lng}`);
    const [created] = await withFileLinks(await db.prepare('SELECT * FROM uploaded_photos WHERE id = ?').all(id), 'image_url');
    res.status(201).json({ photo: created });
});
// Employee Self-Service: Selfie & Location Check-In / Check-Out
router.get('/self-service/status', async (req, res) => {
    const emp = await getEmployee(req);
    if (!emp) {
        res.status(404).json({ error: 'Teacher not found.' });
        return;
    }
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const record = await db
        .prepare('SELECT * FROM teacher_attendance WHERE employee_id = ? AND date = ?')
        .get(emp.id, today);
    const events = await db.prepare('SELECT * FROM teacher_attendance_events WHERE employee_id = ? ORDER BY captured_at DESC LIMIT 60').all(emp.id);
    const signedEvents = await Promise.all(events.map(async (event) => ({ ...event, photo_url: await attendancePhotoLink(event.photo_url) })));
    res.json({ record: record || null, events: signedEvents });
});
router.post('/self-service/geotagged', uploadAttendancePhoto.single('photo'), async (req, res) => {
    const emp = await getEmployee(req);
    if (!emp) {
        res.status(404).json({ error: 'Teacher not found.' });
        return;
    }
    const { attendanceType, latitude: rawLat, longitude: rawLng, address, capturedAt, photoMetadata } = req.body;
    const latitude = Number(rawLat), longitude = Number(rawLng), captured = new Date(capturedAt);
    if (!['Check-In', 'Check-Out'].includes(attendanceType)) {
        res.status(400).json({ error: 'Attendance type must be Check-In or Check-Out.' });
        return;
    }
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
        res.status(400).json({ error: 'A valid device GPS position is required.' });
        return;
    }
    if (!address?.trim() || !capturedAt || Number.isNaN(captured.getTime())) {
        res.status(400).json({ error: 'Location address and capture timestamp are required.' });
        return;
    }
    if (!req.file || !req.file.mimetype.startsWith('image/')) {
        res.status(400).json({ error: 'A captured, geotagged photograph is required.' });
        return;
    }
    const supabaseUrl = process.env.SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceKey) {
        res.status(503).json({ error: 'Supabase Storage is not configured on the backend.' });
        return;
    }
    const day = captured.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const priorEvent = await db.prepare(`SELECT id FROM teacher_attendance_events
    WHERE employee_id = ? AND attendance_type = ?
      AND (captured_at AT TIME ZONE 'Asia/Kolkata')::date = ?::date`).get(emp.id, attendanceType, day);
    if (priorEvent) {
        res.status(409).json({ error: attendanceType === 'Check-In' ? 'Check-In has already been submitted today.' : 'This attendance type has already been submitted today.' });
        return;
    }
    const id = `tae-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const bucket = process.env.SUPABASE_ATTENDANCE_BUCKET || 'teacher-attendance';
    const ext = req.file.mimetype === 'image/png' ? 'png' : 'jpg';
    const objectPath = `${emp.id}/${captured.toISOString().slice(0, 10)}/${id}.${ext}`;
    const photoUrl = objectPath;
    const storageHeaders = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
    const base = `${supabaseUrl.replace(/\/$/, '')}/storage/v1`;
    const bucketCheck = await fetch(`${base}/bucket/${encodeURIComponent(bucket)}`, { headers: storageHeaders });
    // Supabase reports a missing bucket as HTTP 400 with statusCode "404" in the body.
    if (await storageStatus(bucketCheck) === 404) {
        const create = await fetch(`${base}/bucket`, { method: 'POST', headers: { ...storageHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: bucket, name: bucket, public: false, file_size_limit: 12582912, allowed_mime_types: ['image/jpeg', 'image/png'] }) });
        if (!create.ok && await storageStatus(create) !== 409) {
            res.status(502).json({ error: 'Could not prepare Supabase attendance photo storage.' });
            return;
        }
    }
    else if (!bucketCheck.ok) {
        res.status(502).json({ error: 'Supabase Storage is unavailable.' });
        return;
    }
    else {
        const bucketInfo = await bucketCheck.json();
        if (bucketInfo.public) {
            const secure = await fetch(`${base}/bucket/${encodeURIComponent(bucket)}`, { method: 'PUT', headers: { ...storageHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ public: false }) });
            if (!secure.ok) {
                res.status(502).json({ error: 'Attendance photo storage must be private. Update the Supabase bucket permissions and retry.' });
                return;
            }
        }
    }
    const stored = await fetch(`${base}/object/${encodeURIComponent(bucket)}/${objectPath.split('/').map(encodeURIComponent).join('/')}`, {
        method: 'POST', headers: { ...storageHeaders, 'Content-Type': req.file.mimetype, 'x-upsert': 'false' }, body: new Blob([new Uint8Array(req.file.buffer)])
    });
    if (!stored.ok) {
        res.status(502).json({ error: 'Photo upload to Supabase Storage failed. Retry with the same captured photo.' });
        return;
    }
    let client;
    let transactionOpen = false;
    let commitStarted = false;
    try {
        client = await db.connect();
        await client.query('BEGIN');
        transactionOpen = true;
        const events = await client.query('SELECT attendance_type FROM teacher_attendance_events WHERE employee_id = $1 AND (captured_at AT TIME ZONE \'Asia/Kolkata\')::date = ($2::timestamptz AT TIME ZONE \'Asia/Kolkata\')::date FOR UPDATE', [emp.id, captured.toISOString()]);
        const hasIn = events.rows.some((row) => row.attendance_type === 'Check-In');
        const hasOut = events.rows.some((row) => row.attendance_type === 'Check-Out');
        if ((attendanceType === 'Check-In' && hasIn) || (attendanceType === 'Check-Out' && (!hasIn || hasOut))) {
            await client.query('ROLLBACK');
            transactionOpen = false;
            await removeFiles([photoUrl], bucket);
            res.status(409).json({ error: attendanceType === 'Check-In' ? 'Check-In has already been submitted today.' : hasOut ? 'Check-Out has already been submitted today.' : 'Check in before submitting Check-Out.' });
            return;
        }
        const addressValue = address.trim().slice(0, 1000);
        await client.query(`INSERT INTO teacher_attendance_events (id, employee_id, user_id, attendance_type, photo_url, latitude, longitude, address, photo_metadata, captured_at, attendance_status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,'Present')`, [id, emp.id, req.user.userId, attendanceType, photoUrl, latitude, longitude, addressValue, (() => { try {
                const parsed = JSON.parse(photoMetadata || '{}');
                return JSON.stringify(parsed && typeof parsed === 'object' ? parsed : {});
            }
            catch {
                return '{}';
            } })(), captured.toISOString()]);
        const time = captured.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });
        const photoColumn = attendanceType === 'Check-In' ? 'check_in_photo_url' : 'check_out_photo_url';
        const capturedColumn = attendanceType === 'Check-In' ? 'check_in_captured_at' : 'check_out_captured_at';
        const timeColumn = attendanceType === 'Check-In' ? 'check_in_time' : 'check_out_time';
        if (attendanceType === 'Check-In') {
            await client.query(`INSERT INTO teacher_attendance (id, employee_id, employee_name, date, check_in_time, status, method, latitude, longitude, location_details, selfie_url, ${photoColumn}, ${capturedColumn}, submitted_at)
        VALUES ($1,$2,$3,$4,$5,'Present','Geotagged Camera',$6,$7,$8,$9,$9,$10,NOW()) ON CONFLICT(employee_id,date) DO UPDATE SET check_in_time=EXCLUDED.check_in_time,status='Present',method='Geotagged Camera',latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,location_details=EXCLUDED.location_details,selfie_url=EXCLUDED.selfie_url,${photoColumn}=EXCLUDED.${photoColumn},${capturedColumn}=EXCLUDED.${capturedColumn},submitted_at=NOW()`, [`ta-${emp.id}-${day}`, emp.id, emp.name, day, time, latitude, longitude, addressValue, photoUrl, captured.toISOString()]);
        }
        else {
            await client.query(`UPDATE teacher_attendance SET ${timeColumn}=$1,latitude=$2,longitude=$3,location_details=$4,${photoColumn}=$5,${capturedColumn}=$6,submitted_at=NOW() WHERE employee_id=$7 AND date=$8`, [time, latitude, longitude, addressValue, photoUrl, captured.toISOString(), emp.id, day]);
        }
        commitStarted = true;
        await client.query('COMMIT');
        transactionOpen = false;
        try {
            await logAudit(req.user.userId, 'teacher', 'SUBMIT_GEOTAGGED_ATTENDANCE', 'teacher_attendance_events', id, `${attendanceType} at ${latitude}, ${longitude}`);
        }
        catch (auditError) {
            console.error('Attendance saved, but audit logging failed:', auditError);
        }
    }
    catch (error) {
        if (transactionOpen && client)
            await client.query('ROLLBACK');
        if (!commitStarted)
            await removeFiles([photoUrl], bucket);
        if (error?.code === '23505') {
            res.status(409).json({ error: 'This attendance type has already been submitted today.' });
            return;
        }
        throw error;
    }
    finally {
        client?.release();
    }
    const previewUrl = await attendancePhotoLink(photoUrl);
    res.status(201).json({ event: { id, attendance_type: attendanceType, photo_url: previewUrl, latitude, longitude, address: address.trim().slice(0, 1000), captured_at: captured.toISOString(), submitted_at: new Date().toISOString(), attendance_status: 'Present' } });
});
router.post('/self-service/check-in', async (req, res) => {
    res.status(410).json({ error: 'This legacy endpoint has been retired. Submit attendance through the live geotagged camera flow.' });
});
// Leave Applications
router.get('/leaves', async (req, res) => {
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
router.post('/leaves', async (req, res) => {
    const emp = await getEmployee(req);
    if (!emp) {
        res.status(404).json({ error: 'Employee not found.' });
        return;
    }
    const { leaveType, fromDate, toDate, reason } = req.body;
    if (!leaveType || !fromDate || !toDate || !reason?.trim()) {
        res.status(400).json({ error: 'Leave type, dates, and reason are required.' });
        return;
    }
    const id = `lv-${Date.now()}`;
    await db.prepare(`
    INSERT INTO leave_applications (id, employee_id, employee_name, leave_type, from_date, to_date, reason, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending')
  `).run(id, emp.id, emp.name, leaveType, fromDate, toDate, reason.trim());
    await logAudit(req.user.userId, 'teacher', 'REQUEST_LEAVE', 'leave_applications', id, `${leaveType} (${fromDate} to ${toDate})`);
    const leave = await db.prepare('SELECT * FROM leave_applications WHERE id = ?').get(id);
    res.status(201).json({ leave });
});
router.delete('/leaves/:id', async (req, res) => {
    const emp = await getEmployee(req);
    if (!emp) {
        res.status(404).json({ error: 'Employee not found.' });
        return;
    }
    const leaveId = String(req.params.id);
    const leave = await db.prepare('SELECT * FROM leave_applications WHERE id = ?').get(leaveId);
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
    await logAudit(req.user.userId, 'teacher', 'DELETE_LEAVE', 'leave_applications', leaveId, 'Deleted pending leave application');
    res.json({ success: true });
});
// Holidays (Read-only for teachers)
router.get('/holidays', async (_req, res) => {
    const holidays = await db.prepare('SELECT * FROM holidays ORDER BY date ASC').all();
    res.json({ holidays });
});
export default router;
