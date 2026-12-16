import 'dotenv/config';
import 'express-async-errors';
import express from 'express';
import cors from 'cors';
import path from 'node:path';
import { initDatabase } from './db/database.js';
import authRoutes from './routes/auth.js';
import adminRoutes from './routes/admin.js';
import teacherRoutes from './routes/teacher.js';
import studentRoutes from './routes/student.js';
import noticeRoutes from './routes/notices.js';
await initDatabase();
const app = express();
const PORT = Number(process.env.PORT || 5000);
const allowedOrigins = (process.env.CORS_ORIGINS || 'http://localhost:3001,http://localhost:3002')
    .split(',')
    .map(s => s.trim());
app.use(cors({
    origin: (origin, callback) => {
        const developmentLanOrigin = process.env.NODE_ENV !== 'production'
            && /^http:\/\/(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)\d{1,3}\.\d{1,3}(:\d+)?$/.test(origin || '');
        if (!origin || allowedOrigins.includes(origin) || origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:') || developmentLanOrigin) {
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
// Static file serving for uploaded photos & documents
app.use('/uploads', express.static(path.resolve(process.cwd(), 'uploads')));
// Health Check
app.get('/api/health', (_req, res) => {
    res.json({
        status: 'ok',
        service: 'SOS Katol Unified School ERP Backend',
        timestamp: new Date().toISOString()
    });
});
// Unified Route Mounts
app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/teacher', teacherRoutes);
app.use('/api/student', studentRoutes);
app.use('/api/notices', noticeRoutes);
// Global error handler
app.use((err, _req, res, _next) => {
    console.error('Unhandled error:', err);
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});
app.listen(PORT, () => {
    console.log(`SOS Katol Unified Backend running on http://localhost:${PORT}`);
});
