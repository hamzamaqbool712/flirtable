import { getSessionUser, csrfMatches } from '../auth/session.js';
export async function requireCsrf(req, res, next) { try {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method))
        return next();
    const user = await getSessionUser(req);
    if (user && !csrfMatches(req, user))
        return res.status(403).json({ error: { code: 'CSRF_INVALID', message: 'Security token invalid' } });
    next();
}
catch (e) {
    next(e);
} }
