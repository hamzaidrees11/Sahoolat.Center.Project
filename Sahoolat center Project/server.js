require('dotenv').config();

const express = require('express');
const session = require('express-session');
const path = require('path');
const { pool } = require('./config/db');
const authRoutes = require('./routes/auth');
const landRoutes = require('./routes/lands');
const fardRoutes = require('./routes/fards');
const verifyRoutes = require('./routes/verify');
const { requireAuth, requireRole } = require('./middleware/auth');

const app = express();
const port = process.env.PORT || 3000;

app.disable('x-powered-by');

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  });
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.headers.origin) {
    const origin = req.headers.origin;
    const protocol = req.secure || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    const host = req.headers.host;
    if (host && origin !== `${protocol}://${host}`) {
      return res.status(403).json({ message: 'Cross-origin request rejected.' });
    }
  }
  next();
});

app.use(express.json({ limit: '100kb' }));
app.use(session({
  secret: process.env.SESSION_SECRET || (process.env.NODE_ENV === 'production'
    ? (() => { throw new Error('SESSION_SECRET is required in production.'); })()
    : 'sahoolat-local-development-only'),
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
  },
}));
app.use((req, res, next) => {
  const protectedPages = [
    '/dashboard.html',
    '/smart-card.html',
    '/search-land.html',
    '/my-lands.html',
    '/fard.html',
  ];
  const protectedPage = protectedPages.includes(req.path);
  const authRoute = req.path === '/api/auth' || req.path.startsWith('/api/auth/');
  const landRoute = req.path === '/api/lands' || req.path.startsWith('/api/lands/');
  const fardRoute = req.path === '/api/fards' || req.path.startsWith('/api/fards/');
  if (protectedPage || authRoute || landRoute || fardRoute) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }
  next();
});
app.use('/api/auth', authRoutes);
app.use('/api/lands', landRoutes);
app.use('/api/fards', fardRoutes);
app.use('/api/verify', verifyRoutes);

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.get('/health/db', async (req, res) => {
  try {
    const [rows] = await pool.execute('SELECT COUNT(*) AS land_records FROM land_records');
    res.json({
      status: 'ok',
      db: 'connected',
      land_records: rows[0].land_records,
    });
  } catch (error) {
    console.error('Database health check failed:', error);
    res.status(500).json({
      status: 'error',
      message: 'Database connection failed',
    });
  }
});

app.get('/api/admin/ping', requireAuth, requireRole('Admin'), (req, res) => {
  res.json({ message: 'Admin access confirmed' });
});

app.use('/api', (req, res) => {
  res.status(404).json({ message: 'API endpoint not found' });
});

app.use(express.static(path.join(__dirname, 'public')));

app.use((error, req, res, next) => {
  console.error('Request failed:', error);
  if (res.headersSent) return next(error);
  return res.status(500).json({ message: 'Something went wrong. Please try again.' });
});

app.listen(port, () => {
  console.log(`Sahoolat Center is running at http://localhost:${port}`);
});
