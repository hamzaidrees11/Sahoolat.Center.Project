const { pool } = require('./db');

async function logAudit(userId, action, entity, entityId, ipAddress, meta = {}) {
  await pool.execute(
    `INSERT INTO audit_logs (user_id, action, entity, entity_id, ip_address, meta_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [userId, action, entity, entityId, ipAddress, JSON.stringify(meta)]
  );
}

module.exports = { logAudit };
