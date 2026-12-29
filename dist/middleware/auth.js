import { createHash } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { db } from '../db/database.js';
const JWT_SECRET = process.env.JWT_SECRET || 'sos-katol-erp-unified-jwt-secret-2025-change-in-production';
export function signToken(payload) {
    return jwt.sign(payload, JWT_SECRET, { expiresIn: '24h' });
}
export const passwordVersion = (passwordHash) => createHash('sha256').update(passwordHash).digest('hex').slice(0, 12);
export function verifyToken(token) {
    return jwt.verify(token, JWT_SECRET);
}
export async function requireAuth(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        res.status(401).json({ error: 'Authentication required. Please log in.' });
        return;
    }
    const token = authHeader.slice(7).trim();
    let decoded;
    try {
        decoded = verifyToken(token);
    }
    catch {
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
    }
    catch (error) {
        next(error);
        return;
    }
    req.user = decoded;
    next();
}
export function requireRole(...allowedRoles) {
    return (req, res, next) => {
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
