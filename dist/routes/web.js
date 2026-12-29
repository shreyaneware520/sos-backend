// Endpoints added for the websites in web-app/. The mobile apps do not call them,
// and nothing here changes the shape of an endpoint they already use.
import { Router } from 'express';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { db, logAudit } from '../db/database.js';
import { withFileLinks } from '../storage.js';
import { passwordVersion, requireAuth, requireRole, signToken } from '../middleware/auth.js';
import { schoolToday } from './admin.js';
import { getEmployee, getTeacherAssignedScope } from './teacher.js';
import { ensureSchoolClass, findSchoolClass, renameEmptySchoolSection, SCHOOL_CLASSES } from '../school-classes.js';
const ATTENDANCE_BUCKET = () => process.env.SUPABASE_ATTENDANCE_BUCKET || 'teacher-attendance';
const ROLL_ORDER = "CAST(NULLIF(regexp_replace(roll_no, '[^0-9]', '', 'g'), '') AS INTEGER) ASC NULLS LAST, roll_no ASC";
const isDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
const text = (value) => (typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');
function attendanceObjectPath(value, bucket) {
    if (typeof value !== 'string' || !value.trim())
        return null;
    const stored = value.trim();
    let pathname = stored;
    if (/^https?:\/\//i.test(stored)) {
        try {
            const url = new URL(stored);
            if (url.origin !== process.env.SUPABASE_URL?.replace(/\/$/, ''))
                return null;
            pathname = url.pathname;
        }
        catch {
            return null;
        }
    }
    const marker = '/storage/v1/object/';
    const objectMarkerIndex = pathname.indexOf(marker);
    if (objectMarkerIndex >= 0) {
        const [access, bucketName, ...segments] = pathname.slice(objectMarkerIndex + marker.length).split('/');
        try {
            if (!['sign', 'public', 'authenticated'].includes(access) || decodeURIComponent(bucketName || '') !== bucket || !segments.length)
                return null;
            return segments.map(decodeURIComponent).join('/');
        }
        catch {
            return null;
        }
    }
    if (pathname.startsWith('/object/')) {
        const [access, bucketName, ...segments] = pathname.slice('/object/'.length).split('/');
        try {
            if (!['sign', 'public', 'authenticated'].includes(access) || decodeURIComponent(bucketName || '') !== bucket || !segments.length)
                return null;
            return segments.map(decodeURIComponent).join('/');
        }
        catch {
            return null;
        }
    }
    const bucketPrefix = `${bucket}/`;
    const objectPath = stored.startsWith(bucketPrefix) ? stored.slice(bucketPrefix.length) : stored;
    return objectPath.startsWith('/') || /^https?:\/\//i.test(objectPath) ? null : objectPath;
}
/** Adds a temporary photo link, the storage path and the upload state to attendance events. */
async function withAttendancePhotos(events) {
    const bucket = ATTENDANCE_BUCKET();
    const photoPaths = events.map((event) => {
        const storedPath = typeof event.photo_url === 'string' ? event.photo_url.trim() : '';
        const objectPath = attendanceObjectPath(storedPath, bucket);
        return {
            storedPath: storedPath || null,
            objectPath,
            photoUrl: objectPath || storedPath || null
        };
    });
    const linked = await withFileLinks(events.map((event, index) => ({ ...event, photo_url: photoPaths[index].photoUrl })), 'photo_url', bucket);
    return linked.map((event, index) => ({
        ...event,
        teacher_email: events[index].teacher_email || null,
        storage_path: photoPaths[index].objectPath ? `${bucket}/${photoPaths[index].objectPath}` : photoPaths[index].storedPath,
        upload_status: photoPaths[index].storedPath ? 'Uploaded' : 'Unavailable',
        photo_link_status: event.photo_url ? 'Available' : photoPaths[index].storedPath ? 'Unavailable' : 'Not stored',
        record_sync_status: 'Synced'
    }));
}
// ==================== ADMIN ====================
export const adminWebRoutes = Router();
adminWebRoutes.use(requireAuth, requireRole('admin'));
adminWebRoutes.post('/classes/sections', async (req, res) => {
    const className = text(req.body?.className);
    const sectionName = text(req.body?.sectionName);
    if (!SCHOOL_CLASSES.includes(className)) {
        res.status(400).json({ error: 'Choose a class from Nursery through Class 10.' });
        return;
    }
    if (!/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,15}$/u.test(sectionName)) {
        res.status(400).json({ error: 'Enter a section name with up to 16 letters, numbers, spaces, hyphens, or underscores.' });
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
        section = { id, className, name: sectionName };
        await client.query('COMMIT');
        transactionOpen = false;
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
        await logAudit(req.user.userId, 'admin', 'CREATE_SECTION', 'sections', section.id, `Added ${className} Section ${sectionName}`);
    }
    catch (error) {
        console.error('Section created, but audit logging failed:', error);
    }
    res.status(201).json({ section });
});
adminWebRoutes.patch('/classes/sections', async (req, res) => {
    const className = text(req.body?.className);
    const sectionName = text(req.body?.sectionName);
    const newName = text(req.body?.newName);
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
        await logAudit(req.user.userId, 'admin', 'RENAME_SECTION', 'sections', section.id, `Renamed ${className} Section ${sectionName} to ${newName}`);
    }
    catch (error) {
        console.error('Section renamed, but audit logging failed:', error);
    }
    res.json({ section });
});
// Letters and digits that cannot be mistaken for one another.
const PASSWORD_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
function temporaryPassword() {
    const group = () => Array.from({ length: 4 }, () => PASSWORD_LETTERS[randomInt(PASSWORD_LETTERS.length)]).join('');
    return `${group()}-${group()}-${group()}`;
}
/** Which employees can sign in. Never includes password data. */
adminWebRoutes.get('/accounts', async (_req, res) => {
    const accounts = await db.prepare(`
    SELECT e.id AS employee_id, u.email AS login_email, u.role, u.is_active
    FROM employees e JOIN users u ON u.id = e.user_id
  `).all();
    res.json({ accounts });
});
/** Creates or resets a teacher's login. The password is returned once and only its hash is stored. */
adminWebRoutes.post('/employees/:id/credentials', async (req, res) => {
    const employee = await db.prepare('SELECT * FROM employees WHERE id = ?').get(String(req.params.id));
    if (!employee) {
        res.status(404).json({ error: 'Employee not found.' });
        return;
    }
    if (employee.department !== 'Teaching') {
        res.status(400).json({ error: 'Only teaching staff can have a Teacher login.' });
        return;
    }
    const password = temporaryPassword();
    const hash = await bcrypt.hash(password, 10);
    let user = employee.user_id ? await db.prepare('SELECT * FROM users WHERE id = ?').get(employee.user_id) : undefined;
    if (user && user.role !== 'teacher') {
        res.status(409).json({ error: 'This employee is linked to an account that is not a teacher account.' });
        return;
    }
    if (user && !user.is_active) {
        res.status(409).json({ error: 'This account is deactivated. Activate it before resetting the password.' });
        return;
    }
    if (user) {
        await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
    }
    else {
        const taken = await db.prepare('SELECT id FROM users WHERE lower(email) = ?').get(employee.email.toLowerCase());
        if (taken) {
            res.status(409).json({ error: `Another account already uses ${employee.email}. Change this teacher's email first.` });
            return;
        }
        const client = await db.connect();
        const id = `usr-${Date.now()}`;
        try {
            await client.query('BEGIN');
            await db.prepare('INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)', client).run(id, employee.email, hash, 'teacher');
            await db.prepare('INSERT INTO profiles (user_id, full_name, phone, designation) VALUES (?, ?, ?, ?)', client).run(id, employee.name, employee.phone, employee.role_title);
            await db.prepare('UPDATE employees SET user_id = ? WHERE id = ?', client).run(id, employee.id);
            await client.query('COMMIT');
        }
        catch (error) {
            await client.query('ROLLBACK');
            throw error;
        }
        finally {
            client.release();
        }
        user = { id, email: employee.email };
    }
    await logAudit(req.user.userId, 'admin', 'RESET_TEACHER_PASSWORD', 'users', user.id, `Issued a temporary password for ${employee.name}`);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ employeeId: employee.employee_id, email: user.email, temporaryPassword: password });
});
adminWebRoutes.patch('/employees/:id/account', async (req, res) => {
    const { active } = req.body;
    if (typeof active !== 'boolean') {
        res.status(400).json({ error: 'Choose whether the account is active.' });
        return;
    }
    const employee = await db.prepare(`
    SELECT e.name, u.id AS user_id FROM employees e JOIN users u ON u.id = e.user_id WHERE e.id = ? AND u.role = 'teacher'
  `).get(String(req.params.id));
    if (!employee) {
        res.status(404).json({ error: 'This employee has no teacher login.' });
        return;
    }
    await db.prepare('UPDATE users SET is_active = ? WHERE id = ?').run(active ? 1 : 0, employee.user_id);
    await logAudit(req.user.userId, 'admin', active ? 'ACTIVATE_ACCOUNT' : 'DEACTIVATE_ACCOUNT', 'users', employee.user_id, `${active ? 'Activated' : 'Deactivated'} the login of ${employee.name}`);
    res.json({ success: true, active });
});
adminWebRoutes.get('/employees/:id/attendance', async (req, res) => {
    const id = String(req.params.id);
    const records = await db.prepare(`
    SELECT id, date, status, method, check_in_time, check_out_time, location_details FROM teacher_attendance WHERE employee_id = ? ORDER BY date DESC LIMIT 366
  `).all(id);
    const events = await db.prepare('SELECT * FROM teacher_attendance_events WHERE employee_id = ? ORDER BY captured_at DESC LIMIT 60').all(id);
    res.json({ records, events: await withAttendancePhotos(events) });
});
/**
 * Live staff attendance. The Admin website polls this and sends back the last version it saw,
 * so an unchanged poll costs two small counts instead of every record and photo link.
 */
adminWebRoutes.get('/attendance/live', async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const date = isDate(req.query.date) ? req.query.date : null;
    const today = schoolToday();
    const events = await db.prepare(`SELECT COUNT(*)::int AS count, MAX(submitted_at) AS latest FROM teacher_attendance_events`).get();
    const teachers = await db.prepare(`
    SELECT e.id, e.name, e.employee_id, a.status, a.check_in_time, a.check_out_time, a.method
    FROM employees e LEFT JOIN teacher_attendance a ON a.employee_id = e.id AND a.date = ?
    WHERE e.department = 'Teaching' ORDER BY e.name
  `).all(today);
    const version = createHash('sha1').update(JSON.stringify([events, teachers, limit, date, today])).digest('hex').slice(0, 16);
    const serverTime = new Date().toISOString();
    if (req.query.version === version) {
        res.json({ unchanged: true, version, serverTime });
        return;
    }
    const rows = await db.prepare(`
    SELECT e.id, e.employee_id AS teacher_key, e.attendance_type, e.photo_url, e.latitude, e.longitude, e.address,
      e.captured_at, e.submitted_at, e.attendance_status, p.name AS teacher_name, p.employee_id AS teacher_id, p.email AS teacher_email
    FROM teacher_attendance_events e JOIN employees p ON p.id = e.employee_id
    ${date ? "WHERE (e.captured_at AT TIME ZONE 'Asia/Kolkata')::date = ?::date" : ''}
    ORDER BY e.captured_at DESC LIMIT ${limit}
  `).all(...(date ? [date] : []));
    const absent = teachers.filter((teacher) => teacher.status === 'Absent').length;
    const present = teachers.filter((teacher) => teacher.status && teacher.status !== 'Absent').length;
    res.json({
        version, serverTime, date: today,
        summary: { totalTeachers: teachers.length, present, absent, notMarked: teachers.length - present - absent },
        teachers,
        events: await withAttendancePhotos(rows)
    });
});
adminWebRoutes.put('/students/:id', async (req, res) => {
    const id = String(req.params.id);
    const student = await db.prepare('SELECT * FROM students WHERE id = ?').get(id);
    if (!student) {
        res.status(404).json({ error: 'Student not found.' });
        return;
    }
    const body = req.body;
    const required = (key, current) => (body[key] === undefined ? current : text(body[key]));
    const optional = (key, current) => (body[key] === undefined ? current : text(body[key]) || null);
    const name = required('name', student.name);
    const className = required('className', student.class_name);
    const section = required('section', student.section);
    const rollNo = required('rollNo', student.roll_no);
    const phone = required('phone', student.contact_number);
    const gender = required('gender', student.gender);
    const status = required('status', student.status);
    if (!name || !className || !section || !rollNo || phone.replace(/\D/g, '').length < 10) {
        res.status(400).json({ error: 'Name, class, section, roll number, and a 10-digit mobile number are required.' });
        return;
    }
    if (!['Male', 'Female', 'Other'].includes(gender) || !['Active', 'Inactive'].includes(status)) {
        res.status(400).json({ error: 'Choose a valid gender and status.' });
        return;
    }
    if (body.dob && !isDate(body.dob)) {
        res.status(400).json({ error: 'Enter a valid date of birth.' });
        return;
    }
    const storedClass = await findSchoolClass(className);
    const validClass = storedClass && await db.prepare('SELECT id FROM sections WHERE class_id = ? AND lower(name) = lower(?)')
        .get(storedClass.id, section);
    if (!validClass && (className !== student.class_name || section !== student.section)) {
        res.status(400).json({ error: `${className} Section ${section} does not exist.` });
        return;
    }
    const storedClassName = storedClass?.name || className;
    const duplicate = await db.prepare('SELECT id FROM students WHERE class_name = ? AND section = ? AND roll_no = ? AND id != ?')
        .get(storedClassName, section, rollNo, id);
    if (duplicate) {
        res.status(409).json({ error: `Roll Number ${rollNo} is already assigned in ${className} Section ${section}.` });
        return;
    }
    await db.prepare(`
    UPDATE students SET name = ?, class_name = ?, section = ?, roll_no = ?, contact_number = ?, gender = ?, status = ?,
      parent_name = ?, address = ?, blood_group = ?, house = ?, dob = COALESCE(?::date, dob)
    WHERE id = ?
  `).run(name, storedClassName, section, rollNo, phone, gender, status, optional('parentName', student.parent_name), optional('address', student.address), optional('bloodGroup', student.blood_group), optional('house', student.house), body.dob || null, id);
    if (name !== student.name) {
        await db.prepare('UPDATE profiles SET full_name = ? WHERE user_id = ?').run(name, student.user_id);
    }
    await logAudit(req.user.userId, 'admin', 'UPDATE_STUDENT', 'students', id, `Updated ${name} (${className}-${section}, Roll ${rollNo})`);
    res.json({ student: await db.prepare('SELECT * FROM students WHERE id = ?').get(id) });
});
adminWebRoutes.get('/students/:id/record', async (req, res) => {
    const id = String(req.params.id);
    const found = await db.prepare('SELECT * FROM students WHERE id = ?').all(id);
    if (!found.length) {
        res.status(404).json({ error: 'Student not found.' });
        return;
    }
    const [student] = await withFileLinks(found, 'profile_photo_url');
    const records = await db.prepare('SELECT * FROM student_attendance WHERE student_id = ? ORDER BY date DESC, period_number ASC').all(id);
    const results = (await db.prepare('SELECT * FROM results WHERE student_id = ?').all(id)).map((row) => ({ ...row, marks: JSON.parse(row.marks_json) }));
    const assignments = await db.prepare('SELECT * FROM assignments WHERE class_name = ? AND section = ? ORDER BY due_date DESC').all(student.class_name, student.section);
    const count = (status) => records.filter((record) => record.status === status).length;
    const present = count('Present'), absent = count('Absent'), halfDay = count('Half Day');
    res.json({
        student, records, results, assignments,
        summary: {
            present, absent, halfDay, total: records.length,
            percentage: records.length ? Number((((present + halfDay * 0.5) / records.length) * 100).toFixed(1)) : null
        }
    });
});
adminWebRoutes.delete('/allocations/:id', async (req, res) => {
    const [removed] = await db.prepare('DELETE FROM teacher_allocations WHERE id = ? RETURNING *').all(String(req.params.id));
    if (!removed) {
        res.status(404).json({ error: 'Allocation not found.' });
        return;
    }
    await logAudit(req.user.userId, 'admin', 'DELETE_ALLOCATION', 'teacher_allocations', removed.id, `Removed ${removed.teacher_name} from ${removed.class_name}-${removed.section} ${removed.subject_name}`);
    res.json({ success: true });
});
// ---- Timetable periods ----
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** Validates a period and answers with an error itself when it cannot be saved. */
async function readPeriod(req, res, existing) {
    const body = req.body;
    const day = text(body.dayOfWeek) || existing?.day_of_week;
    const period = Number(body.periodNumber ?? existing?.period_number);
    const className = text(body.className) || existing?.class_name;
    const section = text(body.section) || existing?.section;
    const subject = text(body.subject) || existing?.subject;
    const timeSlot = text(body.timeSlot) || existing?.time_slot;
    const room = body.room === undefined ? existing?.room ?? null : text(body.room) || null;
    const teacherId = text(body.teacherId) || existing?.teacher_id;
    const fail = (status, error) => { res.status(status).json({ error }); return undefined; };
    if (!DAYS.includes(day) || !Number.isInteger(period) || period < 1 || period > 12)
        return fail(400, 'Choose a day and a period from 1 to 12.');
    if (!className || !section || !subject || !timeSlot || !teacherId)
        return fail(400, 'Class, section, subject, time, and teacher are required.');
    const teacher = await db.prepare("SELECT id, name FROM employees WHERE id = ? AND department = 'Teaching'").get(teacherId);
    if (!teacher)
        return fail(400, 'Choose a teacher from the teaching staff.');
    const id = existing?.id ?? '';
    const taken = await db.prepare('SELECT subject FROM timetables WHERE day_of_week = ? AND period_number = ? AND class_name = ? AND section = ? AND id != ?').get(day, period, className, section, id);
    if (taken)
        return fail(409, `${className}-${section} already has ${taken.subject} in Period ${period} on ${day}.`);
    const busy = await db.prepare(`
    SELECT class_name, section FROM timetables
    WHERE day_of_week = ? AND period_number = ? AND id != ? AND ((teacher_id = ? AND is_absent_slot = 0) OR substitute_teacher_id = ?)
  `).get(day, period, id, teacher.id, teacher.id);
    if (busy)
        return fail(409, `${teacher.name} already teaches ${busy.class_name}-${busy.section} in Period ${period} on ${day}.`);
    return { day, period, className, section, subject, timeSlot, room, teacher };
}
adminWebRoutes.post('/timetables', async (req, res) => {
    const slot = await readPeriod(req, res);
    if (!slot)
        return;
    const id = `tt-${Date.now()}-${randomInt(10000)}`;
    await db.prepare(`
    INSERT INTO timetables (id, day_of_week, period_number, period_name, time_slot, class_name, section, subject, teacher_id, teacher_name, room)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, slot.day, slot.period, `Period ${slot.period}`, slot.timeSlot, slot.className, slot.section, slot.subject, slot.teacher.id, slot.teacher.name, slot.room);
    await logAudit(req.user.userId, 'admin', 'CREATE_PERIOD', 'timetables', id, `${slot.className}-${slot.section} ${slot.day} Period ${slot.period}: ${slot.subject}`);
    res.status(201).json({ slot: await db.prepare('SELECT * FROM timetables WHERE id = ?').get(id) });
});
adminWebRoutes.put('/timetables/:id', async (req, res) => {
    const existing = await db.prepare('SELECT * FROM timetables WHERE id = ?').get(String(req.params.id));
    if (!existing) {
        res.status(404).json({ error: 'Timetable period not found.' });
        return;
    }
    const slot = await readPeriod(req, res, existing);
    if (!slot)
        return;
    // An absence belongs to the teacher and day it was recorded for, so it does not follow a changed period.
    const moved = slot.teacher.id !== existing.teacher_id || slot.day !== existing.day_of_week || slot.period !== existing.period_number;
    await db.prepare(`
    UPDATE timetables SET day_of_week = ?, period_number = ?, period_name = ?, time_slot = ?, class_name = ?, section = ?, subject = ?, teacher_id = ?, teacher_name = ?, room = ?
      ${moved ? ', is_absent_slot = 0, substitute_teacher_id = NULL, substitute_teacher_name = NULL, substitute_subject = NULL, substitution_date = NULL' : ''}
    WHERE id = ?
  `).run(slot.day, slot.period, slot.period === existing.period_number ? existing.period_name : `Period ${slot.period}`, slot.timeSlot, slot.className, slot.section, slot.subject, slot.teacher.id, slot.teacher.name, slot.room, existing.id);
    await logAudit(req.user.userId, 'admin', 'UPDATE_PERIOD', 'timetables', existing.id, `${slot.className}-${slot.section} ${slot.day} Period ${slot.period}: ${slot.subject}`);
    res.json({ slot: await db.prepare('SELECT * FROM timetables WHERE id = ?').get(existing.id) });
});
adminWebRoutes.delete('/timetables/:id', async (req, res) => {
    const [removed] = await db.prepare('DELETE FROM timetables WHERE id = ? RETURNING *').all(String(req.params.id));
    if (!removed) {
        res.status(404).json({ error: 'Timetable period not found.' });
        return;
    }
    await logAudit(req.user.userId, 'admin', 'DELETE_PERIOD', 'timetables', removed.id, `${removed.class_name}-${removed.section} ${removed.day_of_week} Period ${removed.period_number}`);
    res.json({ success: true });
});
// ---- Reports: each type reads its own records ----
const REPORT_LIMIT = 5000;
const REPORTS = {
    'staff-attendance': { dated: true, sql: `
    SELECT a.date, e.employee_id, a.employee_name AS name, e.department, a.status, a.check_in_time, a.check_out_time, a.method, a.location_details
    FROM teacher_attendance a JOIN employees e ON e.id = a.employee_id WHERE a.date BETWEEN ? AND ? ORDER BY a.date DESC, a.employee_name` },
    'student-attendance': { dated: true, sql: `
    SELECT date, class_name, section, period_number, subject, roll_no, student_name, status, marked_by
    FROM student_attendance WHERE date BETWEEN ? AND ? ORDER BY date DESC, class_name, section, period_number, ${ROLL_ORDER}` },
    leave: { dated: true, sql: `
    SELECT employee_name, leave_type, from_date, to_date, reason, status
    FROM leave_applications WHERE to_date >= ? AND from_date <= ? ORDER BY from_date DESC` },
    results: { dated: false, sql: `
    SELECT exam_name, class_name, section, roll_no, student_name, total_obtained, total_max, percentage, grade
    FROM results ORDER BY exam_name, class_name, section, ${ROLL_ORDER}` },
    staff: { dated: false, sql: 'SELECT employee_id, name, department, role_title, email, phone, joining_date, status FROM employees ORDER BY department, name' },
    students: { dated: false, sql: `
    SELECT admission_no, name, class_name, section, roll_no, gender, parent_name, contact_number, status
    FROM students ORDER BY class_name, section, ${ROLL_ORDER}` }
};
adminWebRoutes.get('/reports/data', async (req, res) => {
    const { type, from, to } = req.query;
    const report = Object.prototype.hasOwnProperty.call(REPORTS, type) ? REPORTS[type] : undefined;
    if (!report) {
        res.status(400).json({ error: 'Choose a report.' });
        return;
    }
    if (report.dated && (!isDate(from) || !isDate(to) || from > to)) {
        res.status(400).json({ error: 'Choose a valid date range.' });
        return;
    }
    const rows = await db.prepare(`${report.sql} LIMIT ${REPORT_LIMIT + 1}`).all(...(report.dated ? [from, to] : []));
    res.json({ type, rows: rows.slice(0, REPORT_LIMIT), truncated: rows.length > REPORT_LIMIT });
});
// ==================== TEACHER ====================
export const teacherWebRoutes = Router();
teacherWebRoutes.use(requireAuth, requireRole('teacher'));
/** Assignments and scorecards of the signed-in teacher's own classes only. */
teacherWebRoutes.get('/my-academics', async (req, res) => {
    const employee = await getEmployee(req);
    if (!employee) {
        res.status(404).json({ error: 'Teacher profile not found.' });
        return;
    }
    const scope = await getTeacherAssignedScope(employee);
    const assignments = (await db.prepare('SELECT * FROM assignments ORDER BY created_at DESC').all())
        .filter((row) => row.teacher_id === employee.id || scope.hasAccess(row.class_name, row.section));
    const results = (await db.prepare(`SELECT * FROM results ORDER BY class_name, section, ${ROLL_ORDER}`).all())
        .filter((row) => scope.hasAccess(row.class_name, row.section))
        .map((row) => ({ ...row, marks: JSON.parse(row.marks_json) }));
    res.json({ assignments, results });
});
// ==================== ANY SIGNED-IN USER ====================
export const accountWebRoutes = Router();
accountWebRoutes.post('/change-password', requireAuth, async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
        res.status(400).json({ error: 'Enter your current and new password.' });
        return;
    }
    // bcrypt ignores everything after 72 bytes.
    if (newPassword.length < 10 || Buffer.byteLength(newPassword) > 72) {
        res.status(400).json({ error: 'The new password must have 10 to 72 characters.' });
        return;
    }
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.userId);
    if (!user || !await bcrypt.compare(currentPassword, user.password_hash)) {
        res.status(400).json({ error: 'The current password is not correct.' });
        return;
    }
    if (currentPassword === newPassword) {
        res.status(400).json({ error: 'Choose a password different from the current one.' });
        return;
    }
    const hash = await bcrypt.hash(newPassword, 10);
    await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
    await logAudit(user.id, user.role, 'CHANGE_PASSWORD', 'users', user.id, 'Changed their own password');
    const { iat: _iat, exp: _exp, ...payload } = req.user;
    res.setHeader('Cache-Control', 'no-store');
    // Other devices are signed out. This one continues with a new token.
    res.json({ success: true, token: signToken({ ...payload, pv: passwordVersion(hash) }) });
});
