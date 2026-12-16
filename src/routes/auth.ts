import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { db, logAudit } from '../db/database.js';
import { AuthenticatedRequest, requireAuth, signToken, UserRole } from '../middleware/auth.js';

const router = Router();

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  role: UserRole;
  is_active: number;
}

router.post('/login', async (req: Request, res: Response) => {
  const { identifier, password, role, clientApp } = req.body as {
    identifier?: string;
    password?: string;
    role?: string;
    clientApp?: 'admin-app' | 'teacher-student-app';
  };

  if (!identifier || !password) {
    res.status(400).json({ error: 'Email / User ID and password are required.' });
    return;
  }

  const normalizedId = identifier.trim().toLowerCase();

  // Allow login by email, admission_no, or employee_id
  let user = await db
    .prepare('SELECT * FROM users WHERE lower(email) = ?')
    .get(normalizedId) as UserRow | undefined;

  if (!user) {
    const emp = await db
      .prepare('SELECT user_id FROM employees WHERE lower(employee_id) = ?')
      .get(normalizedId) as { user_id: string | null } | undefined;
    if (emp?.user_id) {
      user = await db.prepare('SELECT * FROM users WHERE id = ?').get(emp.user_id) as UserRow | undefined;
    }
  }

  if (!user) {
    const stu = await db
      .prepare('SELECT user_id FROM students WHERE lower(admission_no) = ?')
      .get(normalizedId) as { user_id: string | null } | undefined;
    if (stu?.user_id) {
      user = await db.prepare('SELECT * FROM users WHERE id = ?').get(stu.user_id) as UserRow | undefined;
    }
  }

  if (!user || !user.is_active) {
    res.status(401).json({ error: 'Invalid credentials or inactive account.' });
    return;
  }

  const passwordValid = bcrypt.compareSync(password, user.password_hash);
  if (!passwordValid) {
    res.status(401).json({ error: 'Invalid email / user ID or password.' });
    return;
  }

  // Strict App Boundary Enforcement
  if (clientApp === 'admin-app' && user.role !== 'admin') {
    res.status(403).json({
      error: 'Access Denied: Admin App accepts Administrator accounts only.'
    });
    return;
  }

  if (clientApp === 'teacher-student-app') {
    if (user.role === 'admin') {
      res.status(403).json({
        error: 'Access Denied: Administrator accounts must sign in using the Admin App.'
      });
      return;
    }
    if (!role || !['teacher', 'student'].includes(role.toLowerCase())) {
      res.status(400).json({ error: 'Please select a valid role (Teacher or Student).' });
      return;
    }
    if (user.role !== role.toLowerCase()) {
      res.status(403).json({
        error: `Role mismatch: This account is registered as "${user.role}", not "${role}".`
      });
      return;
    }
  }

  const profile = await db
    .prepare('SELECT * FROM profiles WHERE user_id = ?')
    .get(user.id) as { full_name: string; phone?: string; designation?: string; avatar_url?: string } | undefined;

  let employeeId: string | undefined;
  let studentId: string | undefined;
  let classAssigned: string | undefined;

  if (user.role === 'teacher') {
    const emp = await db
      .prepare('SELECT id, assigned_class FROM employees WHERE user_id = ?')
      .get(user.id) as { id: string; assigned_class: string } | undefined;
    employeeId = emp?.id;
    classAssigned = emp?.assigned_class;
  } else if (user.role === 'student') {
    const stu = await db
      .prepare('SELECT id, class_name, section FROM students WHERE user_id = ?')
      .get(user.id) as { id: string; class_name: string; section: string } | undefined;
    studentId = stu?.id;
    classAssigned = stu ? `${stu.class_name}-${stu.section}` : undefined;
  }

  const payload = {
    userId: user.id,
    email: user.email,
    role: user.role,
    name: profile?.full_name || user.email,
    employeeId,
    studentId,
    classAssigned
  };

  const token = signToken(payload);

  await logAudit(user.id, user.role, 'LOGIN', 'users', user.id, `Logged in via ${clientApp || 'api'}`);

  res.json({
    token,
    user: {
      ...payload,
      phone: profile?.phone,
      designation: profile?.designation,
      avatarUrl: profile?.avatar_url
    }
  });
});

// Development-only password bypass. It issues a real short-lived token for a seeded user.
router.post('/dev-login', async (req: Request, res: Response) => {
  if (process.env.NODE_ENV === 'production' || process.env.DEV_AUTH_BYPASS !== 'true') {
    res.status(404).json({ error: 'Development login is disabled.' });
    return;
  }
  const { role, clientApp } = req.body as { role?: string; clientApp?: string };
  if (!['admin', 'teacher', 'student'].includes(role || '')) {
    res.status(400).json({ error: 'Select a valid development role.' });
    return;
  }
  if ((clientApp === 'admin-app' && role !== 'admin') || (clientApp === 'teacher-student-app' && role === 'admin')) {
    res.status(403).json({ error: 'Selected role is unavailable in this app.' });
    return;
  }
  const selectedRole = role as UserRole;
  const user = await db.prepare('SELECT * FROM users WHERE role = ? AND is_active = 1 ORDER BY id LIMIT 1').get(selectedRole) as UserRow | undefined;
  if (!user) {
    res.status(404).json({ error: `No active ${role} development account is available.` });
    return;
  }
  const profile = await db.prepare('SELECT * FROM profiles WHERE user_id = ?').get(user.id) as { full_name: string; phone?: string; designation?: string; avatar_url?: string; address?: string } | undefined;
  const employee = role === 'teacher' ? await db.prepare('SELECT id, assigned_class FROM employees WHERE user_id = ?').get(user.id) as { id: string; assigned_class: string } | undefined : undefined;
  const student = role === 'student' ? await db.prepare('SELECT id, class_name, section FROM students WHERE user_id = ?').get(user.id) as { id: string; class_name: string; section: string } | undefined : undefined;
  const payload = {
    userId: user.id, email: user.email, role: selectedRole, name: profile?.full_name || user.email,
    employeeId: employee?.id, studentId: student?.id,
    classAssigned: employee?.assigned_class || (student ? `${student.class_name}-${student.section}` : undefined)
  };
  res.json({ token: signToken(payload), user: { ...payload, phone: profile?.phone, designation: profile?.designation, avatarUrl: profile?.avatar_url, address: profile?.address } });
});

router.get('/me', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const user = req.user!;
  const profile = await db
    .prepare('SELECT * FROM profiles WHERE user_id = ?')
    .get(user.userId) as { full_name: string; phone?: string; designation?: string; address?: string } | undefined;

  res.json({
    user: {
      ...user,
      phone: profile?.phone,
      designation: profile?.designation,
      address: profile?.address
    }
  });
});

export default router;
