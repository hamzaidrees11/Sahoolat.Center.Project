const express = require('express');
const { pool } = require('../config/db');
const { logAudit } = require('../config/audit');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

router.use(requireAuth);

function parsePositiveInteger(value) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function formatNumber(value) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(value);
}

function formatArea(sqft) {
  const total = Number(sqft);
  if (!Number.isFinite(total) || total < 0) return '0 sq ft';

  let remainder = Math.round(total * 100) / 100;
  const kanal = Math.floor(remainder / 5445);
  remainder = Number((remainder - kanal * 5445).toFixed(2));
  const marla = Math.floor(remainder / 272.25);
  remainder = Number((remainder - marla * 272.25).toFixed(2));
  const units = [];

  if (kanal) units.push(`${kanal} Kanal`);
  if (marla) units.push(`${marla} Marla`);
  if (remainder >= 0.01) units.push(`${formatNumber(remainder)} sq ft`);
  if (!units.length) units.push('0 sq ft');

  return `${units.join(', ')} (${formatNumber(total)} sq ft)`;
}

function maskCnic(cnic) {
  const digits = String(cnic || '').replace(/\D/g, '');
  if (digits.length !== 13) return '*******';
  return `${digits.slice(0, 5)}-*******-${digits.slice(-1)}`;
}

function visibleCnic(cnic, user) {
  if (!cnic) return null;
  if (user.role === 'Citizen' && String(cnic) !== String(user.cnic)) {
    return maskCnic(cnic);
  }
  return String(cnic);
}

function sendServerError(res, error, action) {
  console.error(`${action} failed:`, error);
  return res.status(500).json({ message: 'Unable to load land records right now.' });
}

function buildParcel(row, user) {
  return {
    id: row.id,
    province_id: row.province_id,
    province_name: row.province_name,
    district_id: row.district_id,
    district_name: row.district_name,
    tehsil_id: row.tehsil_id,
    tehsil_name: row.tehsil_name,
    moza_id: row.moza_id,
    moza_name: row.moza_name,
    khewat_no: row.khewat_no,
    khatooni_no: row.khatooni_no,
    khasra_no: row.khasra_no,
    area_sqft: Number(row.area_sqft),
    formatted_area: formatArea(row.area_sqft),
    land_type: row.land_type,
    status: row.status,
    is_mortgaged: Number(row.is_mortgaged),
    is_disputed: Number(row.is_disputed),
    owner_name: row.owner_name || null,
    owner_cnic: visibleCnic(row.owner_cnic, user),
    share_numerator: row.share_numerator === null || row.share_numerator === undefined
      ? null
      : Number(row.share_numerator),
    share_denominator: row.share_denominator === null || row.share_denominator === undefined
      ? null
      : Number(row.share_denominator),
    from_date: row.from_date || null,
    to_date: row.to_date || null,
    remarks: row.remarks || null,
  };
}

router.get('/locations/provinces', async (req, res) => {
  try {
    const [rows] = await pool.execute(
      'SELECT id, name FROM provinces ORDER BY name'
    );
    return res.json(rows);
  } catch (error) {
    return sendServerError(res, error, 'Province lookup');
  }
});

router.get('/locations/districts', async (req, res) => {
  const provinceId = parsePositiveInteger(req.query.province_id);
  if (!provinceId) return res.status(400).json({ message: 'A valid province_id is required.' });

  try {
    const [rows] = await pool.execute(
      'SELECT id, name FROM districts WHERE province_id = ? ORDER BY name',
      [provinceId]
    );
    return res.json(rows);
  } catch (error) {
    return sendServerError(res, error, 'District lookup');
  }
});

router.get('/locations/tehsils', async (req, res) => {
  const districtId = parsePositiveInteger(req.query.district_id);
  if (!districtId) return res.status(400).json({ message: 'A valid district_id is required.' });

  try {
    const [rows] = await pool.execute(
      'SELECT id, name FROM tehsils WHERE district_id = ? ORDER BY name',
      [districtId]
    );
    return res.json(rows);
  } catch (error) {
    return sendServerError(res, error, 'Tehsil lookup');
  }
});

router.get('/locations/mozas', async (req, res) => {
  const tehsilId = parsePositiveInteger(req.query.tehsil_id);
  if (!tehsilId) return res.status(400).json({ message: 'A valid tehsil_id is required.' });

  try {
    const [rows] = await pool.execute(
      'SELECT id, name FROM mozas WHERE tehsil_id = ? ORDER BY name',
      [tehsilId]
    );
    return res.json(rows);
  } catch (error) {
    return sendServerError(res, error, 'Moza lookup');
  }
});

router.get('/search', async (req, res) => {
  const idFilters = [
    ['province_id', 'p.id'],
    ['district_id', 'd.id'],
    ['tehsil_id', 't.id'],
    ['moza_id', 'm.id'],
  ];
  const textFilters = [
    ['khewat_no', 'lr.khewat_no', 30],
    ['khatooni_no', 'lr.khatooni_no', 30],
    ['khasra_no', 'lr.khasra_no', 30],
    ['owner_name', 'oh.owner_name', 120],
  ];
  const conditions = [];
  const params = [];
  const filters = {};

  for (const [key, column] of idFilters) {
    const value = req.query[key];
    if (value === undefined || value === '') continue;
    const parsed = parsePositiveInteger(value);
    if (!parsed) return res.status(400).json({ message: `Invalid ${key}.` });
    conditions.push(`${column} = ?`);
    params.push(parsed);
    filters[key] = parsed;
  }

  for (const [key, column, maxLength] of textFilters) {
    const value = req.query[key];
    if (value === undefined || value === '') continue;
    if (typeof value !== 'string' || value.trim().length > maxLength) {
      return res.status(400).json({ message: `Invalid ${key}.` });
    }
    const normalized = value.trim();
    if (!normalized) continue;
    conditions.push(`${column} LIKE ?`);
    params.push(`%${normalized}%`);
    filters[key] = normalized;
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const query = `
    SELECT lr.id, lr.moza_id, m.name AS moza_name,
           t.id AS tehsil_id, t.name AS tehsil_name,
           d.id AS district_id, d.name AS district_name,
           p.id AS province_id, p.name AS province_name,
           lr.khewat_no, lr.khatooni_no, lr.khasra_no, lr.area_sqft,
           lr.land_type, lr.status, lr.is_mortgaged, lr.is_disputed,
           oh.owner_name, oh.owner_cnic, oh.share_numerator, oh.share_denominator,
           DATE_FORMAT(oh.from_date, '%Y-%m-%d') AS from_date,
           CASE WHEN oh.to_date IS NULL THEN NULL
                ELSE DATE_FORMAT(oh.to_date, '%Y-%m-%d')
           END AS to_date,
           oh.remarks
    FROM land_records lr
    JOIN mozas m ON m.id = lr.moza_id
    JOIN tehsils t ON t.id = m.tehsil_id
    JOIN districts d ON d.id = t.district_id
    JOIN provinces p ON p.id = d.province_id
    LEFT JOIN ownership_history oh
      ON oh.land_record_id = lr.id AND oh.to_date IS NULL
    ${whereClause}
    ORDER BY p.name, d.name, t.name, m.name, lr.khasra_no, lr.id
  `;

  try {
    const [rows] = await pool.execute(query, params);
    await logAudit(req.session.user.id, 'land.searched', 'land_records', null, req.ip, { filters });
    const records = rows.map((row) => buildParcel(row, req.session.user));
    return res.json({ count: records.length, records });
  } catch (error) {
    return sendServerError(res, error, 'Land search');
  }
});

router.get('/my', async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT lr.id, lr.moza_id, m.name AS moza_name,
              t.id AS tehsil_id, t.name AS tehsil_name,
              d.id AS district_id, d.name AS district_name,
              p.id AS province_id, p.name AS province_name,
              lr.khewat_no, lr.khatooni_no, lr.khasra_no, lr.area_sqft,
              lr.land_type, lr.status, lr.is_mortgaged, lr.is_disputed,
              oh.owner_name, oh.owner_cnic, oh.share_numerator, oh.share_denominator,
              DATE_FORMAT(oh.from_date, '%Y-%m-%d') AS from_date,
              CASE WHEN oh.to_date IS NULL THEN NULL
                   ELSE DATE_FORMAT(oh.to_date, '%Y-%m-%d')
              END AS to_date,
              oh.remarks
       FROM ownership_history oh
       JOIN land_records lr ON lr.id = oh.land_record_id
       JOIN mozas m ON m.id = lr.moza_id
       JOIN tehsils t ON t.id = m.tehsil_id
       JOIN districts d ON d.id = t.district_id
       JOIN provinces p ON p.id = d.province_id
       WHERE oh.owner_cnic = ?
       ORDER BY (oh.to_date IS NULL) DESC, oh.from_date DESC, lr.id`,
      [req.session.user.cnic]
    );
    const parcels = rows.map((row) => buildParcel(row, req.session.user));
    return res.json({
      current_parcels: parcels.filter((parcel) => parcel.to_date === null),
      past_parcels: parcels.filter((parcel) => parcel.to_date !== null),
    });
  } catch (error) {
    return sendServerError(res, error, 'My lands lookup');
  }
});

router.get('/stats', async (req, res) => {
  const user = req.session.user;
  try {
    if (user.role === 'Citizen') {
      const [rows] = await pool.execute(
        `SELECT COUNT(DISTINCT lr.id) AS my_parcels
         FROM land_records lr
         JOIN ownership_history oh ON oh.land_record_id = lr.id
         WHERE oh.owner_cnic = ? AND oh.to_date IS NULL AND lr.status = 'Active'`,
        [user.cnic]
      );
      const [fardRows] = await pool.execute(
        'SELECT COUNT(*) AS issued_fards FROM fards WHERE requester_user_id = ?',
        [user.id]
      );
      return res.json({
        my_parcels: Number(rows[0].my_parcels),
        pending_applications: 0,
        issued_fards: Number(fardRows[0].issued_fards),
      });
    }

    const isAdmin = user.role === 'Admin';
    const query = isAdmin
      ? `SELECT COUNT(*) AS total_parcels,
                COALESCE(SUM(lr.is_mortgaged = 1 OR lr.is_disputed = 1), 0) AS mortgaged_or_disputed,
                COALESCE(SUM(lr.status = 'Active'), 0) AS active_parcels
         FROM land_records lr`
      : `SELECT COUNT(*) AS total_parcels,
                COALESCE(SUM(lr.is_mortgaged = 1 OR lr.is_disputed = 1), 0) AS mortgaged_or_disputed,
                COALESCE(SUM(lr.status = 'Active'), 0) AS active_parcels
         FROM land_records lr
         JOIN mozas m ON m.id = lr.moza_id
         WHERE m.tehsil_id = ?`;
    const [rows] = await pool.execute(query, isAdmin ? [] : [user.tehsil_id]);
    return res.json({
      total_parcels: Number(rows[0].total_parcels),
      mortgaged_or_disputed: Number(rows[0].mortgaged_or_disputed),
      active_parcels: Number(rows[0].active_parcels),
    });
  } catch (error) {
    return sendServerError(res, error, 'Land statistics');
  }
});

router.get('/:id/history', async (req, res) => {
  const parcelId = parsePositiveInteger(req.params.id);
  if (!parcelId) return res.status(400).json({ message: 'A valid parcel ID is required.' });

  try {
    const [parcels] = await pool.execute(
      `SELECT lr.id, lr.moza_id, m.name AS moza_name,
              t.id AS tehsil_id, t.name AS tehsil_name,
              d.id AS district_id, d.name AS district_name,
              p.id AS province_id, p.name AS province_name,
              lr.khewat_no, lr.khatooni_no, lr.khasra_no, lr.area_sqft,
              lr.land_type, lr.status, lr.is_mortgaged, lr.is_disputed
       FROM land_records lr
       JOIN mozas m ON m.id = lr.moza_id
       JOIN tehsils t ON t.id = m.tehsil_id
       JOIN districts d ON d.id = t.district_id
       JOIN provinces p ON p.id = d.province_id
       WHERE lr.id = ?
       LIMIT 1`,
      [parcelId]
    );
    if (!parcels.length) return res.status(404).json({ message: 'Land record not found.' });

    const [historyRows] = await pool.execute(
      `SELECT owner_name, owner_cnic, share_numerator, share_denominator,
              DATE_FORMAT(from_date, '%Y-%m-%d') AS from_date,
              CASE WHEN to_date IS NULL THEN NULL
                   ELSE DATE_FORMAT(to_date, '%Y-%m-%d')
              END AS to_date,
              remarks
       FROM ownership_history
       WHERE land_record_id = ?
       ORDER BY (to_date IS NULL) DESC, from_date DESC, id DESC`,
      [parcelId]
    );
    const parcel = buildParcel(parcels[0], req.session.user);
    const ownershipHistory = historyRows.map((row) => ({
      owner_name: row.owner_name,
      owner_cnic: visibleCnic(row.owner_cnic, req.session.user),
      share_numerator: Number(row.share_numerator),
      share_denominator: Number(row.share_denominator),
      from_date: row.from_date,
      to_date: row.to_date,
      remarks: row.remarks,
      is_current: row.to_date === null,
    }));

    await logAudit(req.session.user.id, 'land.history_viewed', 'land_records', parcelId, req.ip);
    return res.json({ parcel, ownership_history: ownershipHistory });
  } catch (error) {
    return sendServerError(res, error, 'Ownership history lookup');
  }
});

module.exports = router;
module.exports.formatArea = formatArea;
module.exports.maskCnic = maskCnic;
