require('dotenv').config();

const express = require('express');
const path = require('path');
const { pool } = require('./config/db');

const app = express();
const port = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, 'public')));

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

app.listen(port, () => {
  console.log(`Sahoolat Center is running at http://localhost:${port}`);
});
