const express = require('express');
const bcrypt = require('bcryptjs');
const { randomInt } = require('crypto');
const { pool, withTransaction } = require('../config/db');
const { logAudit } = require('../config/audit');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
const loginRoles = ['Citizen', 'Counter Officer', 'Patwari', 'Tehsildar', 'Sub-Registrar', 'Admin'];

function sendServerError(res, error, action) {
  console.error(`${action} failed:`, error);
  return res.status(500).json({ message: 'Something went wrong. Please try again.' });
}

function validateRegistration(body) {
  const errors = {};
  const fullName = typeof body.full_name === 'string' ? body.full_name.trim() : '';
  const cnic = typeof body.cnic === 'string' ? body.cnic.trim() : '';
  const mobile = typeof body.mobile === 'string' ? body.mobile.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';

  if (!fullName) errors.full_name = 'Full name is required.';
  if (fullName.length > 120) errors.full_name = 'Full name must be 120 characters or fewer.';
  if (!/^\d{13}$/.test(cnic)) errors.cnic = 'CNIC must be exactly 13 digits.';
  if (!/^03\d{9}$/.test(mobile)) errors.mobile = 'Mobile must use the format 03XXXXXXXXX.';
  if (mobile.length > 15) errors.mobile = 'Mobile must be 15 characters or fewer.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.email = 'Enter a valid email address.';
  if (email.length > 120) errors.email = 'Email must be 120 characters or fewer.';
  if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    errors.password = 'Password must be at least 8 characters and include a letter and a number.';
  }
  if (password.length > 72) {
    errors.password = 'Password must be 72 characters or fewer.';
  }

  return { errors, fullName, cnic, mobile, email, password };
}

router.post('/register', async (req, res) => {
  const { errors, fullName, cnic, mobile, email, password } = validateRegistration(req.body || {});
  if (Object.keys(errors).length) {
    return res.status(400).json({ message: 'Please correct the highlighted fields.', errors });
  }

  try {
    const normalizedEmail = email.toLowerCase();
    const [existingUsers] = await pool.execute(
      'SELECT cnic, email FROM users WHERE cnic = ? OR email = ? LIMIT 1',
      [cnic, normalizedEmail]
    );
    if (existingUsers.length) {
      const message = existingUsers[0].cnic === cnic
        ? 'An account with this CNIC already exists.'
        : 'An account with this email already exists.';
      return res.status(409).json({ message });
    }

    const [roles] = await pool.execute('SELECT id FROM roles WHERE name = ? LIMIT 1', ['Citizen']);
    if (!roles.length) {
      return res.status(500).json({ message: 'Citizen role is not configured in the database.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const plainOtp = String(randomInt(100000, 1000000));
    const otpHash = await bcrypt.hash(plainOtp, 10);
    const userId = await withTransaction(async (connection) => {
      const [result] = await connection.execute(
        `INSERT INTO users (full_name, cnic, mobile, email, password_hash, role_id, is_verified)
         VALUES (?, ?, ?, ?, ?, ?, 0)`,
        [fullName, cnic, mobile, normalizedEmail, passwordHash, roles[0].id]
      );
      await connection.execute(
        `INSERT INTO otp_codes (user_id, purpose, otp_hash, expires_at)
         VALUES (?, 'register', ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE))`,
        [result.insertId, otpHash]
      );
      return result.insertId;
    });
    await logAudit(userId, 'auth.registered', 'users', userId, req.ip);

    const response = { message: 'Account created. Please verify OTP.', cnic };
    if (process.env.NODE_ENV !== 'production' && process.env.OTP_MODE === 'screen') {
      response.demo_otp = plainOtp;
    }
    return res.status(201).json(response);
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'An account with this CNIC or email already exists.' });
    }
    return sendServerError(res, error, 'Registration');
  }
});

router.post('/verify-otp', async (req, res) => {
  const cnic = typeof req.body?.cnic === 'string' ? req.body.cnic.trim() : '';
  const otp = typeof req.body?.otp === 'string' ? req.body.otp.trim() : '';
  if (!/^\d{13}$/.test(cnic) || !/^\d{6}$/.test(otp)) {
    return res.status(400).json({ message: 'Enter a valid 13-digit CNIC and 6-digit OTP.' });
  }

  try {
    const [users] = await pool.execute('SELECT id FROM users WHERE cnic = ? LIMIT 1', [cnic]);
    if (!users.length) return res.status(400).json({ message: 'Invalid or expired OTP.' });

    const userId = users[0].id;
    const [codes] = await pool.execute(
      `SELECT id, otp_hash, attempts
       FROM otp_codes
       WHERE user_id = ? AND purpose = 'register' AND used_at IS NULL AND expires_at > NOW()
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [userId]
    );
    if (!codes.length) return res.status(400).json({ message: 'Invalid or expired OTP.' });
    const code = codes[0];
    if (code.attempts >= 3) {
      return res.status(429).json({ message: 'Too many incorrect OTP attempts. Request a new OTP.' });
    }

    if (!(await bcrypt.compare(otp, code.otp_hash))) {
      const [attemptResult] = await pool.execute(
        `UPDATE otp_codes SET attempts = attempts + 1
         WHERE id = ? AND used_at IS NULL AND expires_at > NOW() AND attempts < 3`,
        [code.id]
      );
      if (!attemptResult.affectedRows) {
        return res.status(429).json({ message: 'Too many incorrect OTP attempts. Request a new OTP.' });
      }
      return res.status(400).json({ message: 'Incorrect OTP. Please try again.' });
    }

    await withTransaction(async (connection) => {
      const [updateCode] = await connection.execute(
        `UPDATE otp_codes SET used_at = NOW()
         WHERE id = ? AND used_at IS NULL AND expires_at > NOW() AND attempts < 3`,
        [code.id]
      );
      if (!updateCode.affectedRows) throw new Error('OTP is no longer valid.');
      await connection.execute('UPDATE users SET is_verified = 1 WHERE id = ?', [userId]);
    });

    await logAudit(userId, 'auth.otp_verified', 'users', userId, req.ip);
    return res.json({ message: 'Account verified! You can now login.' });
  } catch (error) {
    if (error.message === 'OTP is no longer valid.') {
      return res.status(400).json({ message: 'Invalid or expired OTP.' });
    }
    return sendServerError(res, error, 'OTP verification');
  }
});

router.post('/login', async (req, res) => {
  const cnic = typeof req.body?.cnic === 'string' ? req.body.cnic.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const selectedRole = typeof req.body?.role === 'string' ? req.body.role : '';
  if (!loginRoles.includes(selectedRole)) {
    return res.status(400).json({ message: 'Please select a valid role before logging in.' });
  }
  if (!/^\d{13}$/.test(cnic) || !password || password.length > 72) {
    return res.status(400).json({ message: 'Enter your 13-digit CNIC and password.' });
  }

  try {
    const [users] = await pool.execute(
      `SELECT u.id, u.full_name, u.cnic, u.password_hash, u.tehsil_id,
              u.is_verified, u.failed_attempts, u.locked_until, r.name AS role
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.cnic = ?
       LIMIT 1`,
      [cnic]
    );
    const user = users[0];
    if (user && user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      return res.status(423).json({ message: 'Account temporarily locked. Try again later.' });
    }

    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      let failedAttempts = 0;
      if (user) {
        await pool.execute(
          `UPDATE users
           SET locked_until = CASE
                 WHEN failed_attempts + 1 >= 5 THEN DATE_ADD(NOW(), INTERVAL 15 MINUTE)
                 ELSE locked_until
               END,
               failed_attempts = failed_attempts + 1
           WHERE id = ?`,
          [user.id]
        );
        const [attemptRows] = await pool.execute(
          'SELECT failed_attempts FROM users WHERE id = ? LIMIT 1',
          [user.id]
        );
        failedAttempts = Number(attemptRows[0]?.failed_attempts || 0);
      }
      await logAudit(user ? user.id : null, 'auth.login_failed', 'users', user ? user.id : null, req.ip);
      if (failedAttempts >= 5) {
        return res.status(423).json({ message: 'Account temporarily locked. Try again later.' });
      }
      return res.status(401).json({ message: 'Invalid CNIC or password' });
    }

    if (user.role !== selectedRole) {
      return res.status(403).json({ message: 'The selected role does not match this account.' });
    }

    if (Number(user.is_verified) === 0) {
      return res.status(403).json({ message: 'Please verify your OTP before logging in' });
    }

    await pool.execute('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?', [user.id]);
    await new Promise((resolve, reject) => {
      req.session.regenerate((error) => (error ? reject(error) : resolve()));
    });
    req.session.user = {
      id: user.id,
      full_name: user.full_name,
      cnic: user.cnic,
      role: user.role,
      tehsil_id: user.tehsil_id,
    };
    req.session.lastActivity = Date.now();
    await new Promise((resolve, reject) => {
      req.session.save((error) => (error ? reject(error) : resolve()));
    });
    await logAudit(user.id, 'auth.login_success', 'users', user.id, req.ip);
    return res.json({ message: 'Login successful', user: req.session.user });
  } catch (error) {
    return sendServerError(res, error, 'Login');
  }
});

router.post('/logout', async (req, res) => {
  const userId = req.session?.user?.id || null;
  try {
    await logAudit(userId, 'auth.logout', 'users', userId, req.ip);
  } catch (error) {
    return sendServerError(res, error, 'Logout audit');
  }

  req.session.user = null;
  return req.session.destroy((error) => {
    res.clearCookie('connect.sid', { path: '/', httpOnly: true, sameSite: 'lax' });
    if (error) return sendServerError(res, error, 'Logout');
    return res.status(200).json({ message: 'Logged out' });
  });
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.session.user });
});

module.exports = router;
