import { Router, Response } from 'express';
import { db, logAudit } from '../db/database.js';
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js';

const router = Router();

// GET /api/notices - Automatically filtered by caller role
router.get('/', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const role = req.user!.role;
  let query = 'SELECT * FROM notices ORDER BY date DESC, created_at DESC';
  if (role === 'teacher') {
    query = "SELECT * FROM notices WHERE target_audience IN ('All', 'Teachers') ORDER BY date DESC, created_at DESC";
  } else if (role === 'student') {
    query = "SELECT * FROM notices WHERE target_audience IN ('All', 'Students') ORDER BY date DESC, created_at DESC";
  }

  const rows = await db.prepare(query).all();
  res.json({ notices: rows });
});

// POST /api/notices - Admin only
router.post('/', requireAuth, requireRole('admin'), async (req: AuthenticatedRequest, res: Response) => {
  const { title, content, targetAudience, date, category, isUrgent } = req.body as {
    title?: string;
    content?: string;
    targetAudience?: 'All' | 'Teachers' | 'Students';
    date?: string;
    category?: string;
    isUrgent?: boolean;
  };

  if (!title?.trim() || !content?.trim()) {
    res.status(400).json({ error: 'Notice title and description are required.' });
    return;
  }

  const audience = targetAudience && ['All', 'Teachers', 'Students'].includes(targetAudience)
    ? targetAudience
    : 'All';
  const id = `not-${Date.now()}`;
  const publishDate = date || new Date().toISOString().split('T')[0];

  await db.prepare(
    `INSERT INTO notices (id, title, content, date, category, target_audience, published_by, is_urgent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    title.trim(),
    content.trim(),
    publishDate,
    category || 'Circular',
    audience,
    `${req.user!.name} (Principal)`,
    isUrgent ? 1 : 0
  );

  await logAudit(req.user!.userId, req.user!.role, 'CREATE_NOTICE', 'notices', id, `Published "${title}" to ${audience}`);

  const created = await db.prepare('SELECT * FROM notices WHERE id = ?').get(id);
  res.status(201).json({ notice: created });
});

// DELETE /api/notices/:id - Admin only
router.delete('/:id', requireAuth, requireRole('admin'), async (req: AuthenticatedRequest, res: Response) => {
  const id = String(req.params.id);
  const existing = await db.prepare('SELECT * FROM notices WHERE id = ?').get(id);
  if (!existing) {
    res.status(404).json({ error: 'Notice not found.' });
    return;
  }

  await db.prepare('DELETE FROM notices WHERE id = ?').run(id);
  await logAudit(req.user!.userId, req.user!.role, 'DELETE_NOTICE', 'notices', id, `Deleted notice ${id}`);
  res.json({ success: true });
});

export default router;
