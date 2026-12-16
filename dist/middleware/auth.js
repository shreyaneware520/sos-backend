import jwt from 'jsonwebtoken';
const JWT_SECRET = process.env.JWT_SECRET || 'sos-katol-erp-unified-jwt-secret-2025-change-in-production';
export function signToken(payload) {
    return jwt.sign(payload, JWT_SECRET, { expiresIn: '24h' });
}
export function verifyToken(token) {
    return jwt.verify(token, JWT_SECRET);
}
export function requireAuth(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        res.status(401).json({ error: 'Authentication required. Please log in.' });
        return;
    }
    const token = authHeader.slice(7).trim();
    try {
        const decoded = verifyToken(token);
        req.user = decoded;
        next();
    }
    catch {
        res.status(401).json({ error: 'Invalid or expired authentication token.' });
    }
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
