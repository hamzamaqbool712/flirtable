import { getSessionUser } from '../auth/session.js';
export async function requireAdmin(req, res, next) { try {
    const user = await getSessionUser(req);
    if (!user)
        return res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Administrator session required' } });
    if (!['admin', 'super_admin'].includes(user.role))
        return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator permission required' } });
    req.admin = { id: user.id, role: user.role };
    next();
}
catch (e) {
    next(e);
} }
