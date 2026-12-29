import { Request, Response, NextFunction } from 'express';
import { createHash } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { db } from '../db/database.js';

export type UserRole = 'admin' | 'teacher' | 'student';

export interface AuthPayload {
  userId: string;
  email: string;
  role: UserRole;
  name: string;
  employeeId?: string;
  studentId?: string;
  classAssigned?: string;
  /** Changes with the password, so a password reset ends older sessions. */
  pv?: string;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthPayload;
}

const JWT_SECRET = process.env.JWT_SECRET || 'sos-katol-erp-unified-jwt-secret-2025-change-in-production';

export function signToken(payload: AuthPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '24h' });
}

export const passwordVersion = (passwordHash: string) =>
  createHash('sha256').update(passwordHash).digest('hex').slice(0, 12);

export function verifyToken(token: string): AuthPayload {
  return jwt.verify(token, JWT_SECRET) as AuthPayload;
}

export async function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required. Please log in.' });
    return;
  }

  const token = authHeader.slice(7).trim();
  let decoded: AuthPayload;
  try {
    decoded = verifyToken(token);
  } catch {
    res.status(401).json({ error: 'Invalid or expired authentication token.' });
    return;
  }
  try {
    // A deactivated account, or one whose password was reset, is signed out at once.
    const account = await db.prepare('SELECT is_active, password_hash FROM users WHERE id = ?').get(decoded.userId);
    if (!account?.is_active || (decoded.pv && decoded.pv !== passwordVersion(account.password_hash))) {
      res.status(401).json({ error: 'Your session has ended. Please sign in again.' });
      return;
    }
  } catch (error) {
    next(error);
    return;
  }
  req.user = decoded;
  next();
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      res.status(403).json({
        error: `Access denied. Required role: ${allowedRoles.join(' or ')}.`
      });
      return;
    }

    next();
  };
}
