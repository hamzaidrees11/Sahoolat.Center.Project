const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const { pool } = require('../config/db');
const { logAudit } = require('../config/audit');
const { requireAuth } = require('../middleware/auth');
const {
  generateFardPdf,
  formatArea,
  getFardFilePath,
  resolveFardFilePath,
} = require('../utils/fardPdf');

const router = express.Router();
router.use(requireAuth);

const TREASURY_HEAD = 'KP Land Revenue — NBP Demo Treasury (Head: C01201)';
const ALLOWED_PURPOSES = ['Personal Record', 'Sale / Registry', 'Loan / Bank'];
const ALLOWED_CHANNELS = ['JazzCash', 'Easypaisa', 'HBL / Banking App', 'NBP Counter'];
const OFFICER_ROLES = ['Counter Officer', 'Tehsildar', 'Admin'];

function feeFor(purpose) {
  if (purpose === 'Personal Record') return { fee: 500, days: 30 };
  if (purpose === 'Sale / Registry' || purpose === 'Loan / Bank') return { fee: 1000, days: 15 };
  return null;
}

function isPositiveInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function generatePsid() {
  return `100426${crypto.randomInt(100000, 1000000)}`;
}

function generateDocId() {
  const year = new Date().getFullYear();
  return `FARD-${year}-${crypto.randomInt(100000, 1000000)}`;
}

function generateBankRef() {
  return `NBP-REF-${crypto.randomInt(100000, 1000000)}`;
}

async function audit(userId, action, entity, entityId, req, meta) {
  await logAudit(userId, action, entity, entityId, req.ip, meta);
}

router.get('/eligible-parcels', async (req, res) => {
  const user = req.session.user;
  try {
    const params = [];
    let where = '';
    if (user.role === 'Citizen') {
      where = 'WHERE oh.owner_cnic = ? AND oh.to_date IS NULL';
      params.push(user.cnic);
    } else if (OFFICER_ROLES.includes(user.role)) {
      const cnic = typeof req.query.cnic === 'string' ? req.query.cnic.trim() : '';
      const khasra = typeof req.query.khasra_no === 'string' ? req.query.khasra_no.trim() : '';
      if (cnic) {
        where = 'WHERE oh.owner_cnic = ? AND oh.to_date IS NULL';
        params.push(cnic);
      } else if (khasra) {
        where = 'WHERE lr.khasra_no = ?';
        params.push(khasra);
      } else {
        where = 'WHERE 1 = 0';
      }
    } else {
      await audit(user.id, 'access_denied', 'fards', null, req, {
        role: user.role,
        route: 'fards/eligible-parcels',
      });
      return res.status(403).json({ message: 'Fard services are not available for this role.' });
    }

    const [rows] = await pool.execute(
      `SELECT lr.id, lr.khewat_no, lr.khatooni_no, lr.khasra_no, lr.area_sqft,
              lr.land_type, lr.status, lr.is_mortgaged, lr.is_disputed,
              p.name AS province_name, d.name AS district_name, t.name AS tehsil_name, m.name AS moza_name
       FROM land_records lr
       JOIN mozas m ON m.id = lr.moza_id
       JOIN tehsils t ON t.id = m.tehsil_id
       JOIN districts d ON d.id = t.district_id
       JOIN provinces p ON p.id = d.province_id
       LEFT JOIN ownership_history oh ON oh.land_record_id = lr.id
       ${where}
       GROUP BY lr.id, lr.khewat_no, lr.khatooni_no, lr.khasra_no, lr.area_sqft,
                lr.land_type, lr.status, lr.is_mortgaged, lr.is_disputed,
                p.name, d.name, t.name, m.name
       ORDER BY lr.id`,
      params
    );

    const parcels = [];
    for (const row of rows) {
      const [activeFards] = await pool.execute(
        `SELECT doc_id, purpose, issued_at, valid_until
         FROM fards
         WHERE land_record_id = ? AND valid_until >= NOW()
         ORDER BY issued_at DESC`,
        [row.id]
      );
      let pendingRequesterId = user.id;
      if (OFFICER_ROLES.includes(user.role) && typeof req.query.cnic === 'string') {
        const lookupCnic = req.query.cnic.trim();
        const [lookupUsers] = await pool.execute(
          'SELECT id FROM users WHERE cnic = ? LIMIT 1',
          [lookupCnic]
        );
        if (lookupUsers.length) pendingRequesterId = lookupUsers[0].id;
      }
      const [pending] = await pool.execute(
        `SELECT id AS payment_id, psid, purpose, fee_amount, treasury_head, status, created_at
         FROM payments
         WHERE land_record_id = ? AND requester_user_id = ? AND status = 'UNPAID'
         ORDER BY created_at DESC`,
        [row.id, pendingRequesterId]
      );
      parcels.push({
        id: row.id,
        province_name: row.province_name,
        district_name: row.district_name,
        tehsil_name: row.tehsil_name,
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
        active_fards: activeFards,
        pending_unpaid_challans: pending,
      });
    }
    return res.json({ parcels });
  } catch (error) {
    console.error('Eligible parcels lookup failed:', error);
    return res.status(500).json({ message: 'Unable to load eligible parcels.' });
  }
});

router.post('/challan', async (req, res) => {
  const user = req.session.user;
  const landRecordId = req.body?.land_record_id;
  const purpose = req.body?.purpose;
  const forceNew = req.body?.force_new === true;
  if (!isPositiveInteger(landRecordId) || !ALLOWED_PURPOSES.includes(purpose)) {
    return res.status(400).json({ message: 'A valid parcel and purpose are required.' });
  }
  const rules = feeFor(purpose);

  try {
    if (user.role === 'Citizen') {
      const [owners] = await pool.execute(
        `SELECT id FROM ownership_history
         WHERE land_record_id = ? AND owner_cnic = ? AND to_date IS NULL LIMIT 1`,
        [landRecordId, user.cnic]
      );
      if (!owners.length) {
        await audit(user.id, 'access_denied', 'land_records', landRecordId, req, { route: 'fards/challan' });
        return res.status(403).json({ message: 'You are not an active owner of this parcel.' });
      }
    } else if (!OFFICER_ROLES.includes(user.role)) {
      await audit(user.id, 'access_denied', 'land_records', landRecordId, req, { role: user.role });
      return res.status(403).json({ message: 'Fard challan generation is not available for this role.' });
    }

    const [parcelRows] = await pool.execute(
      'SELECT id, status, is_mortgaged, is_disputed FROM land_records WHERE id = ? LIMIT 1',
      [landRecordId]
    );
    if (!parcelRows.length) return res.status(404).json({ message: 'Land record not found.' });
    const parcel = parcelRows[0];
    if (purpose === 'Sale / Registry' && (
      Number(parcel.is_disputed) === 1 ||
      Number(parcel.is_mortgaged) === 1 ||
      String(parcel.status).toLowerCase() !== 'active'
    )) {
      return res.status(400).json({
        message: 'Sale / Registry Fard blocked: parcel is disputed, mortgaged, or not active.',
      });
    }

    const [pendingRows] = await pool.execute(
      `SELECT id, psid, land_record_id, purpose, fee_amount, treasury_head, status, created_at
       FROM payments
       WHERE land_record_id = ? AND requester_user_id = ? AND purpose = ? AND status = 'UNPAID'
       ORDER BY created_at DESC LIMIT 1`,
      [landRecordId, user.id, purpose]
    );
    if (pendingRows.length) {
      const pending = pendingRows[0];
      return res.status(201).json({
        message: 'Existing unpaid 1Bill challan reused.',
        reused_challan: true,
        challan: {
          payment_id: pending.id,
          psid: pending.psid,
          land_record_id: pending.land_record_id,
          purpose: pending.purpose,
          fee_amount: Number(pending.fee_amount),
          treasury_head: pending.treasury_head,
          status: 'UNPAID',
          created_at: pending.created_at,
        },
      });
    }

    if (!forceNew) {
      const [activeFards] = await pool.execute(
        `SELECT id, doc_id, purpose, issued_at, valid_until, sha256_hash
         FROM fards
         WHERE land_record_id = ? AND purpose = ? AND valid_until >= NOW()
         ORDER BY issued_at DESC LIMIT 1`,
        [landRecordId, purpose]
      );
      if (activeFards.length) {
        return res.status(409).json({
          duplicate_active: true,
          existing_fard: activeFards[0],
          message: 'An active Fard already exists. You may download it without another charge.',
        });
      }
    }

    let psid;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      psid = generatePsid();
      try {
        const [result] = await pool.execute(
          `INSERT INTO payments
           (land_record_id, requester_user_id, requester_cnic, purpose, psid, fee_amount, treasury_head, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'UNPAID')`,
          [landRecordId, user.id, user.cnic, purpose, psid, rules.fee, TREASURY_HEAD]
        );
        await audit(user.id, 'payment.challan_generated', 'payments', result.insertId, req, {
          psid, land_record_id: landRecordId, purpose, fee_amount: rules.fee, treasury_head: TREASURY_HEAD,
        });
        return res.status(201).json({
          message: '1Bill PSID challan generated.',
          challan: {
            payment_id: result.insertId,
            psid,
            land_record_id: landRecordId,
            purpose,
            fee_amount: rules.fee,
            treasury_head: TREASURY_HEAD,
            status: 'UNPAID',
            created_at: new Date(),
          },
        });
      } catch (error) {
        if (error.code !== 'ER_DUP_ENTRY') throw error;
      }
    }
    return res.status(500).json({ message: 'Unable to generate a unique PSID. Please try again.' });
  } catch (error) {
    console.error('Challan generation failed:', error);
    return res.status(500).json({ message: 'Unable to generate the 1Bill challan.' });
  }
});

router.post('/1bill-callback', async (req, res) => {
  const user = req.session.user;
  const psid = typeof req.body?.psid === 'string' ? req.body.psid.trim() : '';
  const channel = req.body?.channel;
  if (!/^\d{12,20}$/.test(psid) || !ALLOWED_CHANNELS.includes(channel)) {
    return res.status(400).json({ message: 'A valid PSID and payment channel are required.' });
  }

  const conn = await pool.getConnection();
  let generatedFilePath = null;
  try {
    await conn.beginTransaction();
    const [payments] = await conn.execute('SELECT * FROM payments WHERE psid = ? FOR UPDATE', [psid]);
    if (!payments.length) {
      await conn.rollback();
      return res.status(404).json({ message: 'PSID not found.' });
    }
    const payment = payments[0];
    if (user.role === 'Citizen' && (
      Number(payment.requester_user_id) !== Number(user.id) ||
      String(payment.requester_cnic) !== String(user.cnic)
    )) {
      await conn.rollback();
      await audit(user.id, 'access_denied', 'payments', payment.id, req, { psid });
      return res.status(403).json({ message: 'This challan does not belong to your account.' });
    }
    if (!OFFICER_ROLES.includes(user.role) && user.role !== 'Citizen') {
      await conn.rollback();
      await audit(user.id, 'access_denied', 'payments', payment.id, req, { psid });
      return res.status(403).json({ message: 'Payment confirmation is not available for this role.' });
    }
    if (payment.status === 'PAID') {
      const [existing] = await conn.execute(
        'SELECT id, doc_id, purpose, issued_at, valid_until, sha256_hash FROM fards WHERE payment_id = ? LIMIT 1',
        [payment.id]
      );
      await conn.rollback();
      return res.status(409).json({
        message: 'This payment has already been confirmed.',
        existing_fard: existing[0] || null,
      });
    }

    const [parcelRows] = await conn.execute(
      'SELECT * FROM land_records WHERE id = ? FOR UPDATE',
      [payment.land_record_id]
    );
    if (!parcelRows.length) throw new Error('Land record missing');
    const parcel = parcelRows[0];
    if (payment.purpose === 'Sale / Registry' && (
      Number(parcel.is_disputed) === 1 ||
      Number(parcel.is_mortgaged) === 1 ||
      String(parcel.status).toLowerCase() !== 'active'
    )) {
      await conn.rollback();
      return res.status(400).json({
        message: 'Payment rejected: parcel was flagged/locked after challan generation.',
      });
    }

    const bankRef = generateBankRef();
    await conn.execute(
      `UPDATE payments
       SET status = 'PAID', payment_channel = ?, bank_ref = ?, paid_at = NOW()
       WHERE id = ?`,
      [channel, bankRef, payment.id]
    );

    const [locationRows] = await conn.execute(
      `SELECT p.name AS province_name, d.name AS district_name, t.name AS tehsil_name, m.name AS moza_name
       FROM land_records lr
       JOIN mozas m ON m.id = lr.moza_id
       JOIN tehsils t ON t.id = m.tehsil_id
       JOIN districts d ON d.id = t.district_id
       JOIN provinces p ON p.id = d.province_id
       WHERE lr.id = ? LIMIT 1`,
      [payment.land_record_id]
    );
    const [ownerRows] = await conn.execute(
      `SELECT owner_name, owner_cnic, share_numerator, share_denominator
       FROM ownership_history
       WHERE land_record_id = ? AND to_date IS NULL
       ORDER BY id`,
      [payment.land_record_id]
    );
    const docId = generateDocId();
    const rules = feeFor(payment.purpose);
    const issuedAt = new Date();
    const validUntil = new Date(issuedAt.getTime() + rules.days * 24 * 60 * 60 * 1000);
    const origin = `${req.secure ? 'https' : 'http'}://${req.headers.host}`;
    generatedFilePath = getFardFilePath(docId);
    const pdf = await generateFardPdf({
      docId,
      purpose: payment.purpose,
      psid,
      bankRef,
      channel,
      feeAmount: payment.fee_amount,
      treasuryHead: payment.treasury_head,
      issuedAt: issuedAt.toISOString(),
      validUntil: validUntil.toISOString(),
      verifyUrl: `${origin}/verify.html?id=${encodeURIComponent(docId)}`,
      location: {
        province: locationRows[0]?.province_name,
        district: locationRows[0]?.district_name,
        tehsil: locationRows[0]?.tehsil_name,
        moza: locationRows[0]?.moza_name,
      },
      parcel: {
        khewatNo: parcel.khewat_no,
        khatooniNo: parcel.khatooni_no,
        khasraNo: parcel.khasra_no,
        areaSqft: parcel.area_sqft,
        landType: parcel.land_type,
        status: parcel.status,
        isMortgaged: Number(parcel.is_mortgaged),
        isDisputed: Number(parcel.is_disputed),
      },
      owners: ownerRows.map((owner) => ({
        ownerName: owner.owner_name,
        ownerCnic: owner.owner_cnic,
        shareNumerator: owner.share_numerator,
        shareDenominator: owner.share_denominator,
      })),
    });
    generatedFilePath = pdf.filePath;

    const [fardResult] = await conn.execute(
      `INSERT INTO fards
       (land_record_id, payment_id, requester_user_id, doc_id, purpose, fee_amount, treasury_head,
        psid, bank_ref, payment_channel, file_path, sha256_hash, issued_at, valid_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?)`,
      [
        payment.land_record_id, payment.id, payment.requester_user_id, docId, payment.purpose,
        payment.fee_amount, payment.treasury_head, psid, bankRef, channel,
        pdf.filePath, pdf.sha256Hash, validUntil,
      ]
    );
    await conn.execute(
      `INSERT INTO audit_logs (user_id, action, entity, entity_id, ip_address, meta_json)
       VALUES (?, 'payment.completed', 'payments', ?, ?, ?)`,
      [user.id, payment.id, req.ip, JSON.stringify({ psid, channel, bank_ref: bankRef, treasury_head: payment.treasury_head })]
    );
    await conn.execute(
      `INSERT INTO audit_logs (user_id, action, entity, entity_id, ip_address, meta_json)
       VALUES (?, 'fard.issued', 'fards', ?, ?, ?)`,
      [user.id, fardResult.insertId, req.ip, JSON.stringify({ doc_id: docId, psid, bank_ref: bankRef, treasury_head: payment.treasury_head })]
    );
    await conn.commit();
    return res.status(201).json({
      message: '1Bill payment confirmed and Fard PDF issued.',
      payment: {
        psid,
        bank_ref: bankRef,
        channel,
        treasury_head: payment.treasury_head,
        fee_amount: Number(payment.fee_amount),
        status: 'PAID',
      },
      fard: {
        id: fardResult.insertId,
        doc_id: docId,
        purpose: payment.purpose,
        issued_at: issuedAt,
        valid_until: validUntil,
        sha256_hash: pdf.sha256Hash,
      },
    });
  } catch (error) {
    try { await conn.rollback(); } catch {}
    if (generatedFilePath) {
      try {
        fs.unlinkSync(resolveFardFilePath(generatedFilePath));
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') {
          console.error('Fard PDF cleanup failed:', cleanupError);
        }
      }
    }
    console.error('1Bill callback failed:', error);
    return res.status(500).json({ message: 'Unable to complete the 1Bill payment securely.' });
  } finally {
    conn.release();
  }
});

router.get('/my', async (req, res) => {
  const user = req.session.user;
  try {
    const pendingClause = OFFICER_ROLES.includes(user.role)
      ? 'WHERE p.status = \'UNPAID\''
      : 'WHERE p.requester_user_id = ? AND p.status = \'UNPAID\'';
    const [pending] = await pool.execute(
      `SELECT p.id AS payment_id, p.psid, p.land_record_id, p.purpose, p.fee_amount,
              p.treasury_head, p.status, p.created_at
       FROM payments p
       ${pendingClause}
       ORDER BY p.created_at DESC`,
      OFFICER_ROLES.includes(user.role) ? [] : [user.id]
    );
    const [fards] = await pool.execute(
      `SELECT f.id, f.doc_id, f.purpose, f.psid, f.bank_ref, f.payment_channel,
              f.issued_at, f.valid_until, f.sha256_hash, f.land_record_id,
              lr.status AS parcel_status, lr.is_mortgaged, lr.is_disputed
       FROM fards f
       JOIN land_records lr ON lr.id = f.land_record_id
       ${OFFICER_ROLES.includes(user.role) ? '' : 'WHERE f.requester_user_id = ?'}
       ORDER BY f.issued_at DESC`,
      OFFICER_ROLES.includes(user.role) ? [] : [user.id]
    );
    const issued = fards.map((fard) => {
      let status = 'Active';
      if (fard.purpose === 'Sale / Registry' && (
        Number(fard.is_disputed) === 1 || Number(fard.is_mortgaged) === 1 ||
        String(fard.parcel_status).toLowerCase() !== 'active'
      )) status = 'Revoked';
      else if (new Date(fard.valid_until).getTime() < Date.now()) status = 'Expired';
      return { ...fard, status };
    });
    return res.json({ pending_challans: pending, issued_fards: issued });
  } catch (error) {
    console.error('Fard list failed:', error);
    return res.status(500).json({ message: 'Unable to load Fard records.' });
  }
});

router.get('/:docId/download', async (req, res) => {
  const docId = req.params.docId;
  if (!/^FARD-\d{4}-\d{6}$/.test(docId)) {
    return res.status(400).json({ message: 'Invalid Fard Document ID format.' });
  }
  const user = req.session.user;
  try {
    const [rows] = await pool.execute(
      `SELECT f.*, p.status AS payment_status
       FROM fards f JOIN payments p ON p.id = f.payment_id
       WHERE f.doc_id = ? LIMIT 1`,
      [docId]
    );
    if (!rows.length) return res.status(404).json({ message: 'Fard not found.' });
    const fard = rows[0];
    if (user.role === 'Citizen') {
      if (Number(fard.requester_user_id) !== Number(user.id)) {
        await audit(user.id, 'access_denied', 'fards', docId, req, { reason: 'idor' });
        return res.status(403).json({ message: 'This Fard does not belong to your account.' });
      }
    } else if (!OFFICER_ROLES.includes(user.role)) {
      await audit(user.id, 'access_denied', 'fards', docId, req, { role: user.role });
      return res.status(403).json({ message: 'This role cannot download Fard PDFs.' });
    }
    if (fard.payment_status !== 'PAID') {
      return res.status(402).json({ message: 'PDF is locked until 1Bill payment is confirmed.' });
    }

    let resolvedPath;
    try {
      resolvedPath = resolveFardFilePath(fard.file_path);
    } catch (error) {
      await audit(user.id, 'fard.integrity_failure', 'fards', docId, req, { reason: 'path_traversal' });
      return res.status(500).json({ message: 'Security alert: invalid Fard file path.' });
    }
    if (!fs.existsSync(resolvedPath)) {
      await audit(user.id, 'fard.integrity_failure', 'fards', docId, req, { reason: 'missing_file' });
      return res.status(500).json({ message: 'Security alert: Fard file is missing.' });
    }
    const actualHash = crypto.createHash('sha256').update(fs.readFileSync(resolvedPath)).digest('hex');
    if (actualHash !== fard.sha256_hash) {
      await audit(user.id, 'fard.integrity_failure', 'fards', docId, req, { reason: 'hash_mismatch' });
      return res.status(500).json({ message: 'Security alert: Fard file integrity check failed.' });
    }

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${docId}.pdf"`,
      'Cache-Control': 'no-store, no-cache, must-revalidate, private',
      'Pragma': 'no-cache',
    });
    return fs.createReadStream(resolvedPath).pipe(res);
  } catch (error) {
    console.error('Fard download failed:', error);
    return res.status(500).json({ message: 'Unable to download the Fard securely.' });
  }
});

module.exports = router;
