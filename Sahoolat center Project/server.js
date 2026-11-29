require('dotenv').config();

const express = require('express');
const session = require('express-session');
const path = require('path');
const { pool } = require('./config/db');
const authRoutes = require('./routes/auth');
const { requireAuth, requireRole } = require('./middleware/auth');

const app = express();
const port = process.env.PORT || 3000;

app.use(express.json());
app.use(session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
  },
}));
app.use((req, res, next) => {
  const protectedPage = req.path === '/dashboard.html' || req.path === '/smart-card.html';
  const authRoute = req.path === '/api/auth' || req.path.startsWith('/api/auth/');
  if (protectedPage || authRoute) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }
  next();
});
app.use('/api/auth', authRoutes);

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
