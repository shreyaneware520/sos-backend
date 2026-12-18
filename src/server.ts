import 'dotenv/config';
import 'express-async-errors';
import express from 'express';
import cors from 'cors';
import { initDatabase, db } from './db/database.js';
import { uploadsDir } from './storage.js';
import authRoutes from './routes/auth.js';
import adminRoutes from './routes/admin.js';
import teacherRoutes from './routes/teacher.js';
import studentRoutes from './routes/student.js';
import noticeRoutes from './routes/notices.js';

const app = express();
const PORT = Number(process.env.PORT || 5000);
const allowedOrigins = (process.env.CORS_ORIGINS || 'http://localhost:3001,http://localhost:3002')
  .split(',')
  .map((s) => s.trim());

function isDevelopmentLanOrigin(origin: string | undefined): boolean {
  const isDevelopment = process.env.NODE_ENV !== 'production' || process.env.npm_lifecycle_event === 'dev';
  if (!isDevelopment || !origin) return false;

  let hostname: string;
  try {
    const parsedOrigin = new URL(origin);
    if (parsedOrigin.protocol !== 'http:' || parsedOrigin.origin !== origin) return false;
    hostname = parsedOrigin.hostname;
  } catch {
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

let databaseInitialization: Promise<void> | undefined;
function ensureDatabase(): Promise<void> {
  if (!databaseInitialization) {
    databaseInitialization = initDatabase().catch((error) => {
      databaseInitialization = undefined;
      throw error;
    });
  }
  return databaseInitialization;
}

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin) || origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:') || isDevelopmentLanOrigin(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true
}));

app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use('/uploads', express.static(uploadsDir));

const healthHandler: express.RequestHandler = (_req, res) => {
  res.json({ status: 'ok', service: 'SOS Katol Unified School ERP Backend', timestamp: new Date().toISOString() });
};
// Keep the short health URL used by the Vercel deployment, and the API URL
// used by the web apps. Liveness does not depend on database availability.
app.get('/health', healthHandler);
app.get('/api/health', healthHandler);

app.get('/ready', async (_req, res) => {
  try {
    await ensureDatabase();
    await db.prepare('SELECT 1').get();
    res.json({ status: 'ready', database: 'connected' });
  } catch (error) {
    console.error('Backend readiness check failed:', error);
    res.status(503).json({ status: 'not_ready', database: 'unavailable', hint: 'Check DATABASE_URL and the database schema in Vercel.' });
  }
});

// Initialize the shared database once per warm function instance before API
// routes run. Health remains available when the database is misconfigured.
app.use('/api', (req, res, next) => {
  if (req.path === '/health') return next();
  ensureDatabase().then(() => next()).catch((error) => {
    console.error('Backend database initialization failed:', error);
    res.status(503).json({ error: 'Database unavailable. Check DATABASE_URL and the database schema in Vercel.' });
  });
});

app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/teacher', teacherRoutes);
app.use('/api/student', studentRoutes);
app.use('/api/notices', noticeRoutes);

app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Unhandled backend error:', err);
  res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});

// Vercel imports the Express app as a serverless function. Local development
// still starts the normal long-running HTTP server and initializes the DB.
if (process.env.VERCEL !== '1') {
  ensureDatabase()
    .then(() => app.listen(PORT, () => console.log(`SOS Katol Unified Backend running on http://localhost:${PORT}`)))
    .catch((error) => {
      console.error('Backend startup failed:', error);
      process.exitCode = 1;
    });
}

export default app;
