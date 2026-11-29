const express = require('express');
const { pool } = require('../config/db');
const { logAudit } = require('../config/audit');
const { maskCnic } = require('../utils/fardPdf');

const router = express.Router();

router.get('/:docId', async (req, res) => {
  const docId = typeof req.params.docId === 'string' ? req.params.docId.trim().toUpperCase() : '';
  try {
    const [rows] = await pool.execute(
      `SELECT f.*, lr.khewat_no, lr.khatooni_no, lr.khasra_no, lr.area_sqft,
              lr.land_type, lr.status AS parcel_status, lr.is_mortgaged, lr.is_disputed,
              p.name AS province_name, d.name AS district_name, t.name AS tehsil_name, m.name AS moza_name
       FROM fards f
       JOIN land_records lr ON lr.id = f.land_record_id
       JOIN mozas m ON m.id = lr.moza_id
       JOIN tehsils t ON t.id = m.tehsil_id
       JOIN districts d ON d.id = t.district_id
       JOIN provinces p ON p.id = d.province_id
       WHERE f.doc_id = ? LIMIT 1`,
      [docId]
    );
    if (!rows.length) {
      return res.status(404).json({ status: 'Not Found', message: 'No official document matches this ID.' });
    }
    const fard = rows[0];
    const disputed = Number(fard.is_disputed) === 1;
    const mortgaged = Number(fard.is_mortgaged) === 1;
    const parcelLocked = String(fard.parcel_status).toLowerCase() !== 'active';
    const parcelFlagged = disputed || mortgaged || parcelLocked;

    let status = 'Verified';
    let revocationReason = null;
    if (fard.purpose === 'Sale / Registry' && parcelFlagged) {
      status = 'Revoked';
      revocationReason = 'Parcel has been marked disputed, mortgaged, or locked after this Sale Fard was issued. Do NOT proceed with sale or registry.';
    } else if (new Date(fard.valid_until).getTime() < Date.now()) {
      status = 'Expired';
    }

    const [owners] = await pool.execute(
      `SELECT owner_name, owner_cnic, share_numerator, share_denominator
       FROM ownership_history
       WHERE land_record_id = ? AND to_date IS NULL
       ORDER BY id`,
      [fard.land_record_id]
    );
    await logAudit(
      req.session?.user?.id || null,
      'document.verified',
      'fards',
      docId,
      req.ip,
      { status }
    );
    return res.json({
      status,
      revocation_reason: revocationReason,
      parcel_flagged_warning: parcelFlagged,
      doc_id: fard.doc_id,
      purpose: fard.purpose,
      issued_at: fard.issued_at,
      valid_until: fard.valid_until,
      sha256_hash: fard.sha256_hash,
      psid: fard.psid,
      bank_ref: fard.bank_ref,
      payment_channel: fard.payment_channel,
      treasury_head: fard.treasury_head,
      fee_amount: Number(fard.fee_amount),
      location: {
        province: fard.province_name,
        district: fard.district_name,
        tehsil: fard.tehsil_name,
        moza: fard.moza_name,
      },
      parcel: {
        khewat_no: fard.khewat_no,
        khatooni_no: fard.khatooni_no,
        khasra_no: fard.khasra_no,
        area_sqft: Number(fard.area_sqft),
        land_type: fard.land_type,
        status: fard.parcel_status,
        is_mortgaged: Number(fard.is_mortgaged),
        is_disputed: Number(fard.is_disputed),
      },
      owners: owners.map((owner) => ({
        owner_name: owner.owner_name,
        owner_cnic: maskCnic(owner.owner_cnic),
        share_numerator: Number(owner.share_numerator),
        share_denominator: Number(owner.share_denominator),
      })),
    });
  } catch (error) {
    console.error('Public Fard verification failed:', error);
    return res.status(500).json({ message: 'Unable to verify the document right now.' });
  }
});

module.exports = router;
