import { Router } from 'express';
import { db } from '../db/database.js';
import { withFileLinks } from '../storage.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
const router = Router();
// All routes in /api/student require authenticated student role
router.use(requireAuth, requireRole('student'));
async function getAuthenticatedStudent(req) {
    const userId = req.user.userId;
    let student = await db.prepare('SELECT * FROM students WHERE user_id = ?').get(userId);
    if (!student && req.user.studentId) {
        student = await db.prepare('SELECT * FROM students WHERE id = ?').get(req.user.studentId);
    }
    return student;
}
// GET /api/student/dashboard
router.get('/dashboard', async (req, res) => {
    const student = await getAuthenticatedStudent(req);
    if (!student) {
        res.status(404).json({ error: 'Student profile not found.' });
        return;
    }
    const attendanceRows = await db
        .prepare('SELECT * FROM student_attendance WHERE student_id = ? ORDER BY date DESC')
        .all(student.id);
    const totalMarked = attendanceRows.length;
    const presentUnits = attendanceRows.reduce((acc, r) => {
        if (r.status === 'Present')
            return acc + 1;
        if (r.status === 'Half Day')
            return acc + 0.5;
        return acc;
    }, 0);
    const attendancePct = totalMarked > 0 ? Number(((presentUnits / totalMarked) * 100).toFixed(1)) : null;
    const assignments = await db
        .prepare('SELECT * FROM assignments WHERE class_name = ? AND section = ? ORDER BY due_date ASC')
        .all(student.class_name, student.section);
    const dayMap = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const requestedDay = req.query.day || dayMap[new Date().getDay()];
    const day = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].includes(requestedDay) ? requestedDay : 'Mon';
    const timetable = await db
        .prepare('SELECT * FROM timetables WHERE class_name = ? AND section = ? AND day_of_week = ? ORDER BY period_number ASC')
        .all(student.class_name, student.section, day);
    const { cnt: totalSubjects } = await db
        .prepare('SELECT COUNT(DISTINCT subject)::int AS cnt FROM timetables WHERE class_name = ? AND section = ? AND is_recess = 0')
        .get(student.class_name, student.section);
    const notices = await db
        .prepare("SELECT * FROM notices WHERE target_audience IN ('All', 'Students') ORDER BY date DESC, created_at DESC LIMIT 5")
        .all();
    const resultRows = await db
        .prepare('SELECT * FROM results WHERE student_id = ?')
        .all(student.id);
    const results = resultRows.map((r) => ({ ...r, marks: JSON.parse(r.marks_json) }));
    const [studentWithPhoto] = await withFileLinks([student], 'profile_photo_url');
    res.json({
        student: studentWithPhoto,
        kpis: {
            attendancePercentage: attendancePct,
            totalSubjects,
            pendingTasks: assignments.length,
            // Exam dates are not stored anywhere yet.
            upcomingExam: null,
            upcomingExamDate: null
        },
        todayDay: day,
        timetable,
        assignments,
        notices,
        results
    });
});
// GET /api/student/profile
router.get('/profile', async (req, res) => {
    const student = await getAuthenticatedStudent(req);
    if (!student) {
        res.status(404).json({ error: 'Student profile not found.' });
        return;
    }
    const [studentWithPhoto] = await withFileLinks([student], 'profile_photo_url');
    res.json({ student: studentWithPhoto });
});
// GET /api/student/attendance (own attendance only)
router.get('/attendance', async (req, res) => {
    const student = await getAuthenticatedStudent(req);
    if (!student) {
        res.status(404).json({ error: 'Student record not found.' });
        return;
    }
    const records = await db
        .prepare('SELECT * FROM student_attendance WHERE student_id = ? ORDER BY date DESC, period_number ASC')
        .all(student.id);
    const present = records.filter(r => r.status === 'Present').length;
    const absent = records.filter(r => r.status === 'Absent').length;
    const halfDay = records.filter(r => r.status === 'Half Day').length;
    const total = records.length;
    const percentage = total > 0 ? Number((((present + halfDay * 0.5) / total) * 100).toFixed(1)) : null;
    res.json({
        summary: { present, absent, halfDay, total, percentage },
        records
    });
});
// GET /api/student/assignments (own class & section)
router.get('/assignments', async (req, res) => {
    const student = await getAuthenticatedStudent(req);
    if (!student) {
        res.status(404).json({ error: 'Student record not found.' });
        return;
    }
    const assignments = await db
        .prepare('SELECT * FROM assignments WHERE class_name = ? AND section = ? ORDER BY due_date ASC')
        .all(student.class_name, student.section);
    res.json({ assignments });
});
// GET /api/student/results (own results only)
router.get('/results', async (req, res) => {
    const student = await getAuthenticatedStudent(req);
    if (!student) {
        res.status(404).json({ error: 'Student record not found.' });
        return;
    }
    const resultRows = await db
        .prepare('SELECT * FROM results WHERE student_id = ?')
        .all(student.id);
    const results = resultRows.map((r) => ({ ...r, marks: JSON.parse(r.marks_json) }));
    res.json({ results });
});
// GET /api/student/timetable (reflects live Admin substitutions!)
router.get('/timetable', async (req, res) => {
    const student = await getAuthenticatedStudent(req);
    if (!student) {
        res.status(404).json({ error: 'Student record not found.' });
        return;
    }
    const day = req.query.day;
    const rows = day
        ? await db
            .prepare('SELECT * FROM timetables WHERE class_name = ? AND section = ? AND day_of_week = ? ORDER BY period_number ASC')
            .all(student.class_name, student.section, day)
        : await db
            .prepare('SELECT * FROM timetables WHERE class_name = ? AND section = ? ORDER BY day_of_week, period_number ASC')
            .all(student.class_name, student.section);
    res.json({ timetable: rows });
});
export default router;
