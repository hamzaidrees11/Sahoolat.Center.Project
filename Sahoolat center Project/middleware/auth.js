const { logAudit } = require('../config/audit');

const IDLE_TIMEOUTS = {
  Citizen: 30 * 60 * 1000,
  default: 15 * 60 * 1000,
};

function requireAuth(req, res, next) {
  const user = req.session && req.session.user;
  if (!user) {
    return res.status(401).json({ message: 'Please login first' });
  }

  const timeout = IDLE_TIMEOUTS[user.role] || IDLE_TIMEOUTS.default;
  const lastActivity = req.session.lastActivity;
  if (typeof lastActivity !== 'number' || Date.now() - lastActivity >= timeout) {
    return req.session.destroy((error) => {
      if (error) return next(error);
      return res.status(401).json({ message: 'Please login first' });
    });
  }

  req.session.lastActivity = Date.now();
  return next();
}

function requireRole(...allowedRoles) {
  return async (req, res, next) => {
    const user = req.session && req.session.user;
    if (user && allowedRoles.includes(user.role)) {
      return next();
    }

    try {
      await logAudit(
        user ? user.id : null,
        'access_denied',
        req.path,
        null,
        req.ip,
        { role: user ? user.role : null, allowedRoles }
      );
      return res.status(403).json({ message: 'Access denied for your role' });
    } catch (error) {
      return next(error);
    }
  };
}

module.exports = { requireAuth, requireRole };
