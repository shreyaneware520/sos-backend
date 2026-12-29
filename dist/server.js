import 'dotenv/config';
import 'express-async-errors';
import express from 'express';
import cors from 'cors';
import { clearPastSubstitutions, initDatabase, db } from './db/database.js';
import { databaseErrorCode, databaseFailureHint, developmentDatabaseStartupProblem, isProductionDatabaseRuntime } from './db/database-config.js';
import { uploadsDir } from './storage.js';
import authRoutes from './routes/auth.js';
import adminRoutes from './routes/admin.js';
import teacherRoutes from './routes/teacher.js';
import studentRoutes from './routes/student.js';
import noticeRoutes from './routes/notices.js';
import { accountWebRoutes, adminWebRoutes, teacherWebRoutes } from './routes/web.js';
const app = express();
const PORT = Number(process.env.PORT || 5000);
const allowedOrigins = (process.env.CORS_ORIGINS || 'http://localhost:5173,http://localhost:5174')
    .split(',')
    .map((s) => s.trim());
const productionDatabaseRuntime = isProductionDatabaseRuntime();
const developmentStartupProblem = developmentDatabaseStartupProblem();
function isDevelopmentLanOrigin(origin) {
    const isDevelopment = process.env.NODE_ENV !== 'production' || process.env.npm_lifecycle_event === 'dev';
    if (!isDevelopment || !origin)
        return false;
    let hostname;
    try {
        const parsedOrigin = new URL(origin);
        if (parsedOrigin.protocol !== 'http:' || parsedOrigin.origin !== origin)
            return false;
        hostname = parsedOrigin.hostname;
    }
    catch {
        return false;
    }
    const octets = hostname.split('.').map(Number);
    if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
        return false;
    }
    const [first, second] = octets;
    return first === 10
        || (first === 192 && second === 168)
        || (first === 172 && second >= 16 && second <= 31);
}
let databaseInitialization;
function initializeDevelopmentDatabase() {
    if (developmentStartupProblem)
        return Promise.reject(new Error(developmentStartupProblem));
    if (!databaseInitialization) {
        databaseInitialization = (async () => {
            await db.prepare('SELECT 1').get();
            await initDatabase();
        })().catch((error) => {
            databaseInitialization = undefined;
            throw error;
        });
    }
    return databaseInitialization;
}
const requiredDatabaseColumns = {
    users: ['id', 'email', 'password_hash', 'role', 'is_active'],
    profiles: ['user_id', 'full_name'],
    employees: ['id', 'user_id', 'employee_id', 'name', 'department'],
    employee_documents: ['id', 'employee_id', 'file_url'],
    classes: ['id', 'name', 'grade_number'],
    sections: ['id', 'class_id', 'name'],
    subjects: ['id', 'code', 'name'],
    students: ['id', 'admission_no', 'class_name', 'section', 'profile_photo_url', 'created_by_teacher_id', 'created_at'],
    teacher_allocations: ['teacher_id', 'class_name', 'section', 'subject_name'],
    timetables: ['day_of_week', 'period_number', 'class_name', 'section', 'subject', 'teacher_id', 'is_absent_slot'],
    attendance: ['id', 'date', 'entity_type', 'class_name', 'section'],
    student_attendance: ['attendance_id', 'student_id', 'status', 'recognition_method', 'confirmation_status', 'confidence_score', 'created_at'],
    teacher_attendance: ['employee_id', 'date', 'status', 'check_in_photo_url', 'check_out_photo_url', 'submitted_at'],
    teacher_attendance_events: ['employee_id', 'user_id', 'photo_url', 'photo_metadata', 'captured_at'],
    leave_applications: ['employee_id', 'from_date', 'to_date', 'status'],
    holidays: ['name', 'date', 'type'],
    assignments: ['title', 'class_name', 'section', 'subject', 'teacher_id'],
    results: ['exam_name', 'class_name', 'section', 'student_id', 'marks_json'],
    notices: ['title', 'content', 'target_audience'],
    uploaded_photos: ['uploaded_by_user_id', 'image_url', 'teacher_id', 'class_name', 'section', 'attendance_id'],
    student_face_templates: ['student_id', 'descriptor_json'],
    attendance_reports: ['report_type', 'date_range', 'row_count'],
    audit_logs: ['actor_user_id', 'action', 'entity_type'],
    system_settings: ['key', 'value']
};
const requiredDatabaseTables = Object.keys(requiredDatabaseColumns);
async function findMissingDatabaseSchema() {
    const tableRows = await db.prepare(`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_name = ANY(?::text[])
  `).all(requiredDatabaseTables);
    const columnRows = await db.prepare(`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = ANY(?::text[])
  `).all(requiredDatabaseTables);
    const tables = new Set(tableRows.map((row) => row.table_name));
    const columns = new Set(columnRows.map((row) => `${row.table_name}.${row.column_name}`));
    const missing = requiredDatabaseTables.filter((name) => !tables.has(name));
    for (const [table, names] of Object.entries(requiredDatabaseColumns)) {
        for (const name of names) {
            if (tables.has(table) && !columns.has(`${table}.${name}`))
                missing.push(`${table}.${name}`);
        }
    }
    return missing;
}
function missingSchemaError(missing) {
    return Object.assign(new Error(`Required database schema is incomplete: ${missing.join(', ')}`), { code: 'SCHEMA_MISSING' });
}
async function initializeDevelopmentDatabaseIfNeeded() {
    if (developmentStartupProblem)
        throw new Error(developmentStartupProblem);
    const missing = await findMissingDatabaseSchema();
    if (missing.length)
        await initDatabase();
    const remaining = await findMissingDatabaseSchema();
    if (remaining.length)
        throw missingSchemaError(remaining);
}
app.use(cors({
    origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin) || origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:') || isDevelopmentLanOrigin(origin)) {
            callback(null, true);
        }
        else {
            callback(new Error('Not allowed by CORS'));
        }
    },
    credentials: true
}));
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use('/uploads', express.static(uploadsDir));
const healthHandler = (_req, res) => {
    res.json({ status: 'ok', service: 'SOS Katol Unified School ERP Backend', timestamp: new Date().toISOString() });
};
// Keep the short health URL used by the Vercel deployment, and the API URL
// used by the web apps. Liveness does not depend on database availability.
app.get('/health', healthHandler);
app.get('/api/health', healthHandler);
app.get('/ready', async (_req, res) => {
    if (!productionDatabaseRuntime && developmentStartupProblem) {
        res.status(503).json({
            status: 'not_ready',
            database: 'disabled',
            hint: developmentStartupProblem
        });
        return;
    }
    try {
        await db.prepare('SELECT 1').get();
        const missingSchema = await findMissingDatabaseSchema();
        if (missingSchema.length) {
            res.status(503).json({
                status: 'not_ready',
                database: 'connected',
                schema: 'incomplete',
                missingSchema,
                hint: databaseFailureHint({ code: 'SCHEMA_MISSING' })
            });
            return;
        }
        res.json({ status: 'ready', database: 'connected', schema: 'ready' });
    }
    catch (error) {
        const code = databaseErrorCode(error);
        console.error('Backend readiness check failed:', { code });
        res.status(503).json({ status: 'not_ready', database: 'unavailable', hint: databaseFailureHint(error) });
    }
});
// Development may initialize only an explicitly designated database. Production
// checks connectivity but never applies schema changes or scheduled data updates.
app.use('/api', (req, res, next) => {
    if (req.path === '/health')
        return next();
    if (!productionDatabaseRuntime && developmentStartupProblem) {
        res.status(503).json({
            error: developmentStartupProblem
        });
        return;
    }
    void (async () => {
        if (productionDatabaseRuntime) {
            await db.prepare('SELECT 1').get();
        }
        else {
            await initializeDevelopmentDatabaseIfNeeded();
            await clearPastSubstitutions();
        }
        next();
    })().catch((error) => {
        console.error('Backend database request check failed:', { code: databaseErrorCode(error) });
        res.status(503).json({ error: databaseFailureHint(error) });
    });
});
app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/teacher', teacherRoutes);
app.use('/api/student', studentRoutes);
app.use('/api/notices', noticeRoutes);
// Additions for the websites. They come last, so existing endpoints always win.
app.use('/api/auth', accountWebRoutes);
app.use('/api/admin', adminWebRoutes);
app.use('/api/teacher', teacherWebRoutes);
app.use((err, _req, res, _next) => {
    console.error('Unhandled backend error:', err);
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});
// Vercel imports the Express app as a serverless function. Local development
// still starts the normal long-running HTTP server and initializes the DB.
if (process.env.VERCEL !== '1') {
    app.listen(PORT, () => {
        console.log(`SOS Katol Unified Backend running on http://localhost:${PORT}`);
        if (!productionDatabaseRuntime && developmentStartupProblem) {
            console.warn(`Database startup is disabled: ${developmentStartupProblem}`);
        }
    });
}
export default app;
