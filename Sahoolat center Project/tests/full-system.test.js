const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { pool } = require('../config/db');
const { formatArea, maskCnic } = require('../routes/lands');
const { requireAuth } = require('../middleware/auth');

const root = path.resolve(__dirname, '..');
const demoCitizens = {
  landowner: { cnic: '1730112345671', password: 'Password123', role: 'Citizen' },
};
const temporaryCnics = new Set();
const temporaryParcelIds = new Set();
let appProcess;
let baseUrl;

async function unusedPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startServer(overrides = {}) {
  const port = await unusedPort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), OTP_MODE: 'screen', ...overrides },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const url = `http://127.0.0.1:${port}`;

  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Server exited during startup: ${stderr}`);
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) return { child, url, getStderr: () => stderr };
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  await stopServer(child);
  throw new Error(`Server did not become ready: ${stderr}`);
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await Promise.race([
    exited,
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
}

async function requestJson(pathname, options = {}, url = baseUrl) {
  const response = await fetch(`${url}${pathname}`, options);
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { response, body, text };
}

async function login(account, url = baseUrl) {
  const { response, body } = await requestJson('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(account),
  }, url);
  assert.equal(response.status, 200, JSON.stringify(body));
  const setCookie = response.headers.get('set-cookie');
  assert.ok(setCookie, 'login should set a session cookie');
  return {
    cookie: setCookie.split(';')[0],
    setCookie,
    headers: { Cookie: setCookie.split(';')[0] },
    user: body.user,
  };
}

function uniqueCitizen() {
  const suffix = String(Math.floor(Math.random() * 100000000)).padStart(8, '0');
  const cnic = `17309${suffix}`;
  temporaryCnics.add(cnic);
  return {
    full_name: 'QA Temporary Citizen',
    cnic,
    mobile: `03${String(Math.floor(Math.random() * 1000000000)).padStart(9, '0')}`,
    email: `qa-${cnic}@example.test`,
    password: 'QApassword123',
  };
}

async function registerCitizen(account, url = baseUrl) {
  const { response, body } = await requestJson('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(account),
  }, url);
  assert.equal(response.status, 201, JSON.stringify(body));
  assert.match(body.demo_otp || '', /^\d{6}$/);
  return body.demo_otp;
}

async function cleanupTemporaryUsers() {
  for (const cnic of temporaryCnics) {
    await pool.execute('DELETE FROM users WHERE cnic = ?', [cnic]);
  }
  temporaryCnics.clear();
}

async function cleanupTemporaryParcels() {
  for (const id of temporaryParcelIds) {
    await pool.execute('DELETE FROM land_records WHERE id = ?', [id]);
  }
  temporaryParcelIds.clear();
}

async function createParcelFixture({ ownerCnic, ownerName, isMortgaged = 0, isDisputed = 0 }) {
  const [mozas] = await pool.execute('SELECT id FROM mozas ORDER BY id LIMIT 1');
  assert.ok(mozas.length, 'a seeded moza is required for parcel fixtures');
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  const [result] = await pool.execute(
    `INSERT INTO land_records
      (moza_id, khewat_no, khatooni_no, khasra_no, area_sqft, land_type, is_mortgaged, is_disputed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [mozas[0].id, `QA-K-${suffix}`, `QA-KT-${suffix}`, `QA-KS-${suffix}`, 272.25, 'Residential', isMortgaged, isDisputed]
  );
  temporaryParcelIds.add(result.insertId);
  await pool.execute(
    `INSERT INTO ownership_history
      (land_record_id, owner_name, owner_cnic, from_date, to_date, remarks)
     VALUES (?, ?, ?, '2024-01-01', NULL, 'Temporary QA fixture')`,
    [result.insertId, ownerName, ownerCnic]
  );
  return {
    id: result.insertId,
    khasra: `QA-KS-${suffix}`,
    ownerCnic,
  };
}

test.before(async () => {
  const started = await startServer();
  appProcess = started.child;
  baseUrl = started.url;
});

test.after(async () => {
  await stopServer(appProcess);
  await cleanupTemporaryParcels();
  await cleanupTemporaryUsers();
  await pool.end();
});

test('WB-01 route and config SQL queries use bound parameters', () => {
  for (const directory of ['routes', 'config']) {
    const stack = [path.join(root, directory)];
    while (stack.length) {
      const current = stack.pop();
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const file = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(file);
          continue;
        }
        if (!file.endsWith('.js')) continue;
        const source = fs.readFileSync(file, 'utf8');
        for (const match of source.matchAll(/(?:pool|connection)\.(?:execute|query)\s*\(/g)) {
          const call = source.slice(match.index, match.index + 700);
          assert.doesNotMatch(call, /(?:\$\{(?:req|body|input|value)|\+\s*(?:req|body|input|value)\.)/,
            `${path.relative(root, file)} interpolates request data into a SQL call`);
        }
      }
    }
  }
});

test('WB-02 server serves only public files and keeps application layers modular', () => {
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.match(server, /express\.static\(path\.join\(__dirname,\s*'public'\)\)/);
  assert.doesNotMatch(server, /express\.static\(path\.join\(__dirname,\s*['"]\.[/\\]?['"]\)\)/);
  for (const file of [
    'config/db.js',
    'middleware/auth.js',
    'routes/auth.js',
    'routes/lands.js',
    'public/js/auth.js',
  ]) assert.ok(fs.existsSync(path.join(root, file)), `${file} should exist`);
});

test('WB-03 and UX-05 verify git hygiene and no external CDN tags', () => {
  for (const ignoredPath of ['.env', 'node_modules']) {
    const ignored = spawnSync('git', ['check-ignore', '-q', ignoredPath], { cwd: root });
    assert.equal(ignored.status, 0, `${ignoredPath} should be ignored`);
    const tracked = spawnSync('git', ['ls-files', '--error-unmatch', ignoredPath], { cwd: root });
    assert.notEqual(tracked.status, 0, `${ignoredPath} must not be tracked`);
  }

  const example = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const line of example.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const [key, ...parts] = line.split('=');
    const value = parts.join('=').replace(/^["']|["']$/g, '');
    if (/(?:PASS|SECRET|TOKEN|API_KEY|DB_NAME|DB_USER)/i.test(key)) {
      assert.ok(!value || /^(?:replace|your|change-me|<)/i.test(value),
        `.env.example must use a dummy value for ${key}`);
    }
  }

  const publicRoot = path.join(root, 'public');
  const stack = [publicRoot];
  while (stack.length) {
    const directory = stack.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) stack.push(file);
      else if (/\.(html|js|css)$/.test(file)) {
        const source = fs.readFileSync(file, 'utf8');
        assert.doesNotMatch(source, /<(?:script|link)\b[^>]+(?:src|href)=["']https?:\/\//i,
          `${path.relative(root, file)} references an external CDN`);
      }
    }
  }
});

test('SEC-02 public JavaScript avoids raw HTML injection sinks', () => {
  const directory = path.join(root, 'public', 'js');
  for (const name of fs.readdirSync(directory)) {
    if (!name.endsWith('.js')) continue;
    const source = fs.readFileSync(path.join(directory, name), 'utf8');
    assert.doesNotMatch(source, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
  }
});

test('FN-03 area formatting handles units and boundary values', () => {
  const cases = [
    [0, '0 sq ft (0 sq ft)'],
    [272.25, '1 Marla (272.25 sq ft)'],
    [1361.25, '5 Marla (1,361.25 sq ft)'],
    [5445, '1 Kanal (5,445 sq ft)'],
    [6806.25, '1 Kanal, 5 Marla (6,806.25 sq ft)'],
    [100, '100 sq ft (100 sq ft)'],
    [-1, '0 sq ft'],
    [null, '0 sq ft (0 sq ft)'],
  ];
  for (const [area, expected] of cases) assert.equal(formatArea(area), expected);
  assert.doesNotMatch(formatArea(null), /NaN/);
});

test('SEC-07 requireAuth enforces role-specific idle timeouts and refreshes activity', async () => {
  async function checkExpired(role, idleMs) {
    let destroyed = false;
    let status;
    const req = {
      session: {
        user: { role },
        lastActivity: Date.now() - idleMs,
        destroy(callback) {
          destroyed = true;
          callback(null);
        },
      },
    };
    const res = { status(code) { status = code; return this; }, json() {} };
    await requireAuth(req, res, () => assert.fail('expired session must not call next'));
    assert.equal(destroyed, true);
    assert.equal(status, 401);
  }

  await checkExpired('Citizen', 30 * 60 * 1000 + 1);
  await checkExpired('Counter Officer', 15 * 60 * 1000 + 1);

  let nextCalled = false;
  const session = {
    user: { role: 'Citizen' },
    lastActivity: Date.now() - 1000,
    destroy() { assert.fail('active session must not be destroyed'); },
  };
  const req = { session };
  const statusCalls = [];
  const res = { status(code) { statusCalls.push(code); return this; }, json() {} };
  const previous = session.lastActivity;
  requireAuth(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.ok(session.lastActivity >= previous);
  assert.deepEqual(statusCalls, []);
});

test('FN-01 location endpoints preserve the seeded hierarchy', async () => {
  const citizen = await login(demoCitizens.landowner);
  const headers = citizen.headers;
  const provinces = await requestJson('/api/lands/locations/provinces', { headers });
  assert.equal(provinces.response.status, 200);
  assert.ok(provinces.body.length > 0);

  const province = provinces.body.find((item) => item.name === 'Khyber Pakhtunkhwa');
  assert.ok(province, 'seeded province should exist');
  const districts = await requestJson(`/api/lands/locations/districts?province_id=${province.id}`, { headers });
  assert.equal(districts.response.status, 200);
  assert.ok(districts.body.some((item) => item.name === 'Haripur'));

  const district = districts.body.find((item) => item.name === 'Haripur');
  const tehsils = await requestJson(`/api/lands/locations/tehsils?district_id=${district.id}`, { headers });
  assert.equal(tehsils.response.status, 200);
  assert.ok(tehsils.body.some((item) => item.name === 'Haripur'));

  const tehsil = tehsils.body.find((item) => item.name === 'Haripur');
  const mozas = await requestJson(`/api/lands/locations/mozas?tehsil_id=${tehsil.id}`, { headers });
  assert.equal(mozas.response.status, 200);
  assert.ok(mozas.body.some((item) => item.name === 'Khalabat'));

  const [hierarchy] = await pool.execute(
    `SELECT p.name AS province, d.name AS district, t.name AS tehsil, m.name AS moza
     FROM provinces p
     JOIN districts d ON d.province_id = p.id
     JOIN tehsils t ON t.district_id = d.id
     JOIN mozas m ON m.tehsil_id = t.id
     WHERE p.id = ? AND d.id = ? AND t.id = ? AND m.id = ?`,
    [province.id, district.id, tehsil.id, mozas.body.find((item) => item.name === 'Khalabat').id]
  );
  assert.deepEqual(hierarchy[0], {
    province: 'Khyber Pakhtunkhwa',
    district: 'Haripur',
    tehsil: 'Haripur',
    moza: 'Khalabat',
  });
});

test('FN-02 search supports single, combined, and empty-result filters', async () => {
  const citizen = await login(demoCitizens.landowner);
  const [seed] = await pool.execute(
    `SELECT lr.moza_id, lr.khasra_no, oh.owner_name
     FROM land_records lr JOIN ownership_history oh ON oh.land_record_id = lr.id
     WHERE oh.owner_cnic = ? AND oh.to_date IS NULL LIMIT 1`,
    [demoCitizens.landowner.cnic]
  );
  assert.ok(seed.length);

  const single = await requestJson(`/api/lands/search?moza_id=${seed[0].moza_id}`, {
    headers: citizen.headers,
  });
  assert.equal(single.response.status, 200);
  assert.ok(single.body.records.length > 0);
  assert.ok(single.body.records.every((record) => record.moza_id === seed[0].moza_id));

  const combined = await requestJson(
    `/api/lands/search?khasra_no=${encodeURIComponent(seed[0].khasra_no)}&owner_name=${encodeURIComponent(seed[0].owner_name)}`,
    { headers: citizen.headers }
  );
  assert.equal(combined.response.status, 200);
  assert.ok(combined.body.records.length > 0);
  assert.ok(combined.body.records.every((record) =>
    record.khasra_no === seed[0].khasra_no && record.owner_name === seed[0].owner_name
  ));

  const absent = await requestJson('/api/lands/search?khasra_no=99999', {
    headers: citizen.headers,
  });
  assert.equal(absent.response.status, 200);
  assert.deepEqual(absent.body, { count: 0, records: [] });
});

test('FN-04 history includes full parcel data and current-first ordered ownership', async () => {
  const citizen = await login(demoCitizens.landowner);
  const [rows] = await pool.execute(
    `SELECT lr.id FROM land_records lr
     JOIN ownership_history oh ON oh.land_record_id = lr.id
     WHERE oh.to_date IS NOT NULL AND oh.owner_cnic = ? LIMIT 1`,
    [demoCitizens.landowner.cnic]
  );
  assert.ok(rows.length, 'seeded land history should include a previous owner');

  const result = await requestJson(`/api/lands/${rows[0].id}/history`, {
    headers: citizen.headers,
  });
  assert.equal(result.response.status, 200);
  assert.ok(result.body.parcel);
  for (const field of [
    'id', 'province_name', 'district_name', 'tehsil_name', 'moza_name',
    'khewat_no', 'khatooni_no', 'khasra_no', 'area_sqft', 'formatted_area',
    'land_type', 'status', 'is_mortgaged', 'is_disputed',
  ]) assert.ok(Object.hasOwn(result.body.parcel, field), `parcel missing ${field}`);

  const ownership = result.body.ownership_history;
  assert.ok(ownership.length >= 2);
  assert.equal(ownership[0].is_current, true);
  assert.equal(ownership[0].to_date, null);
  assert.equal(ownership[0].share_numerator, 1);
  assert.equal(ownership[0].share_denominator, 1);
  const previous = ownership.slice(1);
  assert.ok(previous.every((entry) => !entry.is_current && entry.to_date !== null));
  assert.deepEqual(
    previous.map((entry) => entry.from_date),
    [...previous.map((entry) => entry.from_date)].sort((a, b) => b.localeCompare(a))
  );
});

test('FN-05 my lands distinguishes seeded and newly registered citizens', async () => {
  const landowner = await login(demoCitizens.landowner);
  const owned = await requestJson('/api/lands/my', { headers: landowner.headers });
  assert.equal(owned.response.status, 200);
  assert.ok(owned.body.current_parcels.length > 0);
  assert.ok(owned.body.past_parcels.length > 0);

  const account = uniqueCitizen();
  const otp = await registerCitizen(account);
  const verification = await requestJson('/api/auth/verify-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cnic: account.cnic, otp }),
  });
  assert.equal(verification.response.status, 200);
  const newCitizen = await login({ cnic: account.cnic, password: account.password, role: 'Citizen' });
  const empty = await requestJson('/api/lands/my', { headers: newCitizen.headers });
  assert.equal(empty.response.status, 200);
  assert.deepEqual(empty.body, { current_parcels: [], past_parcels: [] });
});

test('FN-06 stats return expected citizen, admin, and officer parcel counts', async () => {
  const landowner = await login(demoCitizens.landowner);
  const citizenStats = await requestJson('/api/lands/stats', { headers: landowner.headers });
  assert.equal(citizenStats.response.status, 200);
  assert.ok(citizenStats.body.my_parcels > 0);

  const account = uniqueCitizen();
  const otp = await registerCitizen(account);
  const verified = await requestJson('/api/auth/verify-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cnic: account.cnic, otp }),
  });
  assert.equal(verified.response.status, 200);
  const noLand = await login({ cnic: account.cnic, password: account.password, role: 'Citizen' });
  const emptyStats = await requestJson('/api/lands/stats', { headers: noLand.headers });
  assert.equal(emptyStats.response.status, 200);
  assert.equal(emptyStats.body.my_parcels, 0);

  const admin = await login({
    cnic: '1730812345678',
    password: 'Password123',
    role: 'Admin',
  });
  const adminStats = await requestJson('/api/lands/stats', { headers: admin.headers });
  const [globalCounts] = await pool.execute(
    `SELECT COUNT(*) AS total_parcels,
       COALESCE(SUM(is_mortgaged = 1 OR is_disputed = 1), 0) AS mortgaged_or_disputed,
       COALESCE(SUM(status = 'Active'), 0) AS active_parcels
     FROM land_records`
  );
  assert.equal(adminStats.response.status, 200);
  for (const key of ['total_parcels', 'active_parcels', 'mortgaged_or_disputed']) {
    assert.equal(adminStats.body[key], Number(globalCounts[0][key]));
  }

  const officer = await login({
    cnic: '1730412345674',
    password: 'Password123',
    role: 'Counter Officer',
  });
  const officerStats = await requestJson('/api/lands/stats', { headers: officer.headers });
  const [officerCounts] = await pool.execute(
    `SELECT COUNT(*) AS total_parcels,
       COALESCE(SUM(lr.is_mortgaged = 1 OR lr.is_disputed = 1), 0) AS mortgaged_or_disputed,
       COALESCE(SUM(lr.status = 'Active'), 0) AS active_parcels
     FROM land_records lr JOIN mozas m ON m.id = lr.moza_id
     WHERE m.tehsil_id = (SELECT tehsil_id FROM users WHERE cnic = ?)`,
    ['1730412345674']
  );
  assert.equal(officerStats.response.status, 200);
  assert.ok(officerStats.body.total_parcels > 0);
  for (const key of ['total_parcels', 'active_parcels', 'mortgaged_or_disputed']) {
    assert.equal(officerStats.body[key], Number(officerCounts[0][key]));
  }
});

test('SEC-01 SQL injection payloads do not bypass auth, leak SQL errors, or alter tables', async () => {
  const payloads = ["' OR '1'='1", '1 UNION SELECT * FROM users--', '1; DROP TABLE land_records;--'];
  const [before] = await pool.execute(
    `SELECT
       (SELECT COUNT(*) FROM users) AS users_count,
       (SELECT COUNT(*) FROM land_records) AS land_records_count`
  );
  for (const payload of payloads) {
    const loginAttempt = await requestJson('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cnic: payload, password: payload, role: 'Citizen' }),
    });
    assert.ok(loginAttempt.response.status < 500);
    assert.doesNotMatch(loginAttempt.text, /SQL syntax|ER_PARSE_ERROR|mysql/i);
    assert.ok(loginAttempt.response.status !== 200);
  }

  const citizen = await login(demoCitizens.landowner);
  for (const parameter of ['khasra_no', 'khewat_no', 'owner_name']) {
    for (const payload of payloads) {
      const result = await requestJson(
        `/api/lands/search?${parameter}=${encodeURIComponent(payload)}`,
        { headers: citizen.headers }
      );
      assert.equal(result.response.status, 200);
      assert.doesNotMatch(result.text, /SQL syntax|ER_PARSE_ERROR|mysql/i);
    }
  }
  for (const payload of payloads) {
    const result = await requestJson(
      `/api/lands/locations/districts?province_id=${encodeURIComponent(payload)}`,
      { headers: citizen.headers }
    );
    assert.equal(result.response.status, 400);
    assert.doesNotMatch(result.text, /SQL syntax|ER_PARSE_ERROR|mysql/i);
  }

  const [tables] = await pool.execute(
    `SELECT
       (SELECT COUNT(*) FROM users) AS users_count,
       (SELECT COUNT(*) FROM land_records) AS land_records_count`
  );
  assert.deepEqual(tables[0], before[0]);
});

test('SEC-02 XSS inputs are handled without executable or reflected markup', async () => {
  const payloads = ["<script>alert('XSS')</script>", '<img src=x onerror=alert(1)>'];
  const citizen = await login(demoCitizens.landowner);
  for (const payload of payloads) {
    const result = await requestJson(`/api/lands/search?owner_name=${encodeURIComponent(payload)}`, {
      headers: citizen.headers,
    });
    assert.equal(result.response.status, 200);
    assert.doesNotMatch(result.text, /<script|<img|onerror=/i);
  }

  for (const payload of payloads) {
    const account = uniqueCitizen();
    account.full_name = payload;
    const result = await requestJson('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(account),
    });
    assert.equal(result.response.status, 201, JSON.stringify(result.body));
    assert.doesNotMatch(result.text, /<script|<img|onerror=/i);
  }
});

test('SEC-03 unauthenticated API routes return JSON 401', async () => {
  for (const pathname of [
    '/api/auth/me',
    '/api/lands/search',
    '/api/lands/my',
    '/api/lands/stats',
    '/api/lands/1/history',
    '/api/admin/ping',
  ]) {
    const result = await requestJson(pathname);
    assert.equal(result.response.status, 401, pathname);
    assert.match(result.response.headers.get('content-type'), /application\/json/);
    assert.equal(typeof result.body, 'object');
    assert.doesNotMatch(result.text, /<!DOCTYPE/i);
  }
});

test('SEC-04 role authorization denies Citizens, audits denial, and permits Admin', async () => {
  const citizen = await login(demoCitizens.landowner);
  const [beforeDenials] = await pool.execute(
    'SELECT COALESCE(MAX(id), 0) AS max_id FROM audit_logs'
  );
  const denied = await requestJson('/api/admin/ping', { headers: citizen.headers });
  assert.equal(denied.response.status, 403);
  assert.match(denied.response.headers.get('content-type'), /application\/json/);

  const admin = await login({ cnic: '1730812345678', password: 'Password123', role: 'Admin' });
  const allowed = await requestJson('/api/admin/ping', { headers: admin.headers });
  assert.equal(allowed.response.status, 200);
  const [afterDenials] = await pool.execute(
    `SELECT id FROM audit_logs
     WHERE id > ? AND action = 'access_denied' AND entity = '/api/admin/ping'`,
    [beforeDenials[0].max_id]
  );
  assert.equal(afterDenials.length, 1);
});

test('SEC-05 IDOR query parameters cannot change the authenticated owner scope', async () => {
  const citizen = await login(demoCitizens.landowner);
  const normal = await requestJson('/api/lands/my', { headers: citizen.headers });
  const tampered = await requestJson('/api/lands/my?cnic=1330200000001&user_id=1', {
    headers: citizen.headers,
  });
  assert.equal(tampered.response.status, 200);
  assert.deepEqual(tampered.body, normal.body);
  assert.ok(tampered.body.current_parcels.every((parcel) =>
    parcel.owner_cnic === citizen.user.cnic
  ));
});

test('SEC-06 session cookies, no-store headers, and logout invalidation', async () => {
  const citizen = await login(demoCitizens.landowner);
  assert.match(citizen.setCookie, /HttpOnly/i);
  assert.match(citizen.setCookie, /SameSite=Lax/i);
  for (const pathname of [
    '/dashboard.html',
    '/smart-card.html',
    '/search-land.html',
    '/my-lands.html',
  ]) {
    const response = await fetch(`${baseUrl}${pathname}`, { headers: citizen.headers });
    assert.equal(response.status, 200, pathname);
    assert.match(response.headers.get('cache-control') || '', /no-store/i);
  }
  for (const pathname of ['/api/auth/me', '/api/lands/stats']) {
    const response = await fetch(`${baseUrl}${pathname}`, { headers: citizen.headers });
    assert.match(response.headers.get('cache-control') || '', /no-store/i);
  }

  const logout = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: citizen.headers,
  });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie') || '', /connect\.sid=;/);
  const afterLogout = await requestJson('/api/auth/me', { headers: citizen.headers });
  assert.equal(afterLogout.response.status, 401);
});

test('SEC-08 brute-force password and OTP attempts lock as expected', async () => {
  const [users] = await pool.execute(
    'SELECT id, failed_attempts, locked_until FROM users WHERE cnic = ?',
    [demoCitizens.landowner.cnic]
  );
  assert.equal(users.length, 1);
  const userId = users[0].id;
  await pool.execute('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?', [userId]);

  try {
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const result = await requestJson('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cnic: demoCitizens.landowner.cnic,
          password: 'IncorrectPassword123',
          role: 'Citizen',
        }),
      });
      assert.equal(result.response.status, 401, `wrong attempt ${attempt}`);
    }
    const fifth = await requestJson('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cnic: demoCitizens.landowner.cnic,
        password: 'IncorrectPassword123',
        role: 'Citizen',
      }),
    });
    assert.equal(fifth.response.status, 423);
    const sixth = await requestJson('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...demoCitizens.landowner,
      }),
    });
    assert.equal(sixth.response.status, 423);
  } finally {
    await pool.execute(
      'UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?',
      [users[0].failed_attempts, users[0].locked_until, userId]
    );
  }

  const account = uniqueCitizen();
  const realOtp = await registerCitizen(account);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const wrongOtp = realOtp === '000000' ? '000001' : '000000';
    const result = await requestJson('/api/auth/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cnic: account.cnic, otp: wrongOtp }),
    });
    assert.equal(result.response.status, 400, `wrong OTP attempt ${attempt}`);
  }
  const locked = await requestJson('/api/auth/verify-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cnic: account.cnic, otp: realOtp }),
  });
  assert.equal(locked.response.status, 429);
});

test('SEC-09 private files and unknown API routes do not disclose content', async () => {
  for (const pathname of ['/.env', '/server.js']) {
    const response = await fetch(`${baseUrl}${pathname}`);
    assert.equal(response.status, 404, pathname);
  }
  const unknown = await requestJson('/api/nonexistent-test');
  assert.equal(unknown.response.status, 404);
  assert.match(unknown.response.headers.get('content-type'), /application\/json/);
  assert.doesNotMatch(unknown.text, /<!DOCTYPE/i);

  const healthy = await requestJson('/health/db');
  assert.equal(healthy.response.status, 200);
  assert.doesNotMatch(healthy.text, /password|stack|Error:|DB_PASS/i);

  const brokenDb = await startServer({ DB_HOST: '127.0.0.1', DB_PORT: '1' });
  try {
    const failed = await requestJson('/health/db', {}, brokenDb.url);
    assert.equal(failed.response.status, 500);
    assert.deepEqual(failed.body, { status: 'error', message: 'Database connection failed' });
    assert.doesNotMatch(failed.text, /password|stack|Error:|DB_PASS|ECONNREFUSED/i);
    const processHealth = await requestJson('/health', {}, brokenDb.url);
    assert.equal(processHealth.response.status, 200);
  } finally {
    await stopServer(brokenDb.child);
  }
});

test('AF-01 CNIC masking boundaries and API role visibility', async () => {
  assert.equal(maskCnic('1330200000001'), '13302-*******-1');
  assert.equal(maskCnic('123'), '*******');
  assert.equal(maskCnic('12345678901234'), '*******');

  const foreignParcel = await createParcelFixture({
    ownerCnic: '1330200000001',
    ownerName: 'QA Privacy Owner',
  });
  const citizen = await login(demoCitizens.landowner);
  const privateSearch = await requestJson(
    `/api/lands/search?khasra_no=${encodeURIComponent(foreignParcel.khasra)}`,
    { headers: citizen.headers }
  );
  assert.equal(privateSearch.response.status, 200);
  assert.equal(privateSearch.body.records[0].owner_cnic, '13302-*******-1');

  const privateHistory = await requestJson(`/api/lands/${foreignParcel.id}/history`, {
    headers: citizen.headers,
  });
  assert.equal(privateHistory.response.status, 200);
  assert.equal(privateHistory.body.ownership_history[0].owner_cnic, '13302-*******-1');

  const ownSearch = await requestJson(
    `/api/lands/search?owner_name=${encodeURIComponent('Ayesha Khan')}`,
    { headers: citizen.headers }
  );
  assert.equal(ownSearch.response.status, 200);
  assert.ok(ownSearch.body.records.some((record) =>
    record.owner_cnic === demoCitizens.landowner.cnic
  ));

  for (const account of [
    { cnic: '1730512345675', password: 'Password123', role: 'Patwari' },
    { cnic: '1730812345678', password: 'Password123', role: 'Admin' },
  ]) {
    const staff = await login(account);
    const result = await requestJson(
      `/api/lands/search?khasra_no=${encodeURIComponent(foreignParcel.khasra)}`,
      { headers: staff.headers }
    );
    assert.equal(result.response.status, 200);
    assert.equal(result.body.records[0].owner_cnic, '1330200000001');
  }
});

test('AF-02 audit logs reject direct UPDATE and DELETE', async () => {
  const [before] = await pool.execute('SELECT action FROM audit_logs WHERE id = 1');
  assert.equal(before.length, 1);
  await assert.rejects(
    pool.execute('DELETE FROM audit_logs WHERE id = 1'),
    /audit_logs is insert-only/
  );
  await assert.rejects(
    pool.execute("UPDATE audit_logs SET action = 'fake' WHERE id = 1"),
    /audit_logs is insert-only/
  );
  const [after] = await pool.execute('SELECT action FROM audit_logs WHERE id = 1');
  assert.equal(after[0].action, before[0].action);
});

test('AF-03 required audit actions contain valid entity, IP, and timestamps', async () => {
  const account = uniqueCitizen();
  const otp = await registerCitizen(account);
  const [users] = await pool.execute('SELECT id FROM users WHERE cnic = ?', [account.cnic]);
  assert.equal(users.length, 1);
  const userId = users[0].id;

  const wrongLogin = await requestJson('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cnic: account.cnic, password: 'WrongPassword1', role: 'Citizen' }),
  });
  assert.equal(wrongLogin.response.status, 401);
  const verified = await requestJson('/api/auth/verify-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cnic: account.cnic, otp }),
  });
  assert.equal(verified.response.status, 200);

  const session = await login({ cnic: account.cnic, password: account.password, role: 'Citizen' });
  const searched = await requestJson('/api/lands/search', { headers: session.headers });
  assert.equal(searched.response.status, 200);
  const [parcel] = await pool.execute('SELECT id FROM land_records ORDER BY id LIMIT 1');
  const history = await requestJson(`/api/lands/${parcel[0].id}/history`, {
    headers: session.headers,
  });
  assert.equal(history.response.status, 200);
  const denied = await requestJson('/api/admin/ping', { headers: session.headers });
  assert.equal(denied.response.status, 403);
  const logout = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: session.headers,
  });
  assert.equal(logout.status, 200);

  const [events] = await pool.execute(
    `SELECT action, entity, ip_address, created_at
     FROM audit_logs WHERE user_id = ?
       AND action IN (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      userId,
      'auth.registered',
      'auth.otp_verified',
      'auth.login_failed',
      'auth.login_success',
      'auth.logout',
      'access_denied',
      'land.searched',
      'land.history_viewed',
    ]
  );
  const byAction = new Map(events.map((event) => [event.action, event]));
  for (const action of [
    'auth.registered',
    'auth.otp_verified',
    'auth.login_failed',
    'auth.login_success',
    'auth.logout',
    'access_denied',
    'land.searched',
    'land.history_viewed',
  ]) {
    const event = byAction.get(action);
    assert.ok(event, `missing audit action ${action}`);
    assert.ok(event.entity, `${action} must include an entity`);
    assert.ok(event.ip_address, `${action} must include an IP address`);
    assert.ok(event.created_at instanceof Date && Number.isFinite(event.created_at.getTime()),
      `${action} must have a valid timestamp`);
  }
});

test('AF-06 search and history explicitly return mortgage and dispute flags', async () => {
  const fixtures = [
    await createParcelFixture({
      ownerCnic: demoCitizens.landowner.cnic,
      ownerName: 'Ayesha Khan',
      isMortgaged: 1,
    }),
    await createParcelFixture({
      ownerCnic: demoCitizens.landowner.cnic,
      ownerName: 'Ayesha Khan',
      isDisputed: 1,
    }),
  ];
  const citizen = await login(demoCitizens.landowner);
  for (const [index, fixture] of fixtures.entries()) {
    const search = await requestJson(
      `/api/lands/search?khasra_no=${encodeURIComponent(fixture.khasra)}`,
      { headers: citizen.headers }
    );
    assert.equal(search.response.status, 200);
    assert.equal(search.body.records.length, 1);
    assert.equal(search.body.records[0].is_mortgaged, index === 0 ? 1 : 0);
    assert.equal(search.body.records[0].is_disputed, index === 1 ? 1 : 0);

    const history = await requestJson(`/api/lands/${fixture.id}/history`, {
      headers: citizen.headers,
    });
    assert.equal(history.response.status, 200);
    assert.equal(history.body.parcel.is_mortgaged, index === 0 ? 1 : 0);
    assert.equal(history.body.parcel.is_disputed, index === 1 ? 1 : 0);
  }
});

test('AF-07 stored user passwords and OTPs are bcrypt hashes with cost 10 or higher', async () => {
  const [passwords] = await pool.execute('SELECT password_hash FROM users');
  const [otps] = await pool.execute('SELECT otp_hash FROM otp_codes');
  assert.ok(passwords.length > 0);
  assert.ok(otps.length > 0);
  const hashPattern = /^\$2[ab]\$(\d{2})\$[./A-Za-z0-9]{53}$/;
  for (const row of passwords) {
    const match = row.password_hash.match(hashPattern);
    assert.ok(match, 'every password_hash must be a bcrypt hash');
    assert.ok(Number(match[1]) >= 10);
  }
  for (const row of otps) {
    const match = row.otp_hash.match(hashPattern);
    assert.ok(match, 'every otp_hash must be a bcrypt hash');
    assert.ok(Number(match[1]) >= 10);
  }
});

test('REL-01 malformed, oversized, and extreme request inputs are handled safely', async () => {
  const citizen = await login(demoCitizens.landowner);
  for (const [id, status] of [['abc', 400], ['-5', 400], ['9999999', 404]]) {
    const result = await requestJson(`/api/lands/${id}/history`, { headers: citizen.headers });
    assert.equal(result.response.status, status);
  }
  const districts = await requestJson('/api/lands/locations/districts?province_id=xyz', {
    headers: citizen.headers,
  });
  assert.equal(districts.response.status, 400);

  const longOwner = await requestJson(`/api/lands/search?owner_name=${'x'.repeat(5000)}`, {
    headers: citizen.headers,
  });
  assert.notEqual(longOwner.response.status, 500);
});

test('REL-02 registration rejects boundary inputs and duplicate identifiers', async () => {
  const invalidCases = [
    ['CNIC 12 digits', { cnic: '123456789012' }],
    ['CNIC 14 digits', { cnic: '12345678901234' }],
    ['dashed CNIC', { cnic: '17301-1234567-1' }],
    ['unsupported mobile prefix', { mobile: '02001234567' }],
    ['10-digit mobile', { mobile: '0301234567' }],
    ['7-character password', { password: 'Abc1234' }],
    ['letters-only password', { password: 'Abcdefgh' }],
    ['digits-only password', { password: '12345678' }],
  ];
  for (const [label, change] of invalidCases) {
    const account = { ...uniqueCitizen(), ...change };
    const result = await requestJson('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(account),
    });
    assert.equal(result.response.status, 400, label);
  }

  const duplicateCnic = uniqueCitizen();
  duplicateCnic.cnic = demoCitizens.landowner.cnic;
  const cnicConflict = await requestJson('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(duplicateCnic),
  });
  assert.equal(cnicConflict.response.status, 409);

  const duplicateEmail = uniqueCitizen();
  duplicateEmail.email = 'ayesha.citizen@example.test';
  const emailConflict = await requestJson('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(duplicateEmail),
  });
  assert.equal(emailConflict.response.status, 409);
});

test('AF-04 and UX-02 public pages render with all local assets available', async () => {
  const pages = [
    '/index.html',
    '/verify.html',
    '/login.html',
    '/register.html',
    '/dashboard.html',
    '/smart-card.html',
    '/search-land.html',
    '/my-lands.html',
  ];
  for (const pathname of pages) {
    const response = await fetch(`${baseUrl}${pathname}`);
    assert.equal(response.status, 200, pathname);
    const html = await response.text();
    const assets = [...html.matchAll(/(?:src|href)=["'](\/[^"'#?]+)["']/g)]
      .map((match) => match[1])
      .filter((asset) => asset.endsWith('.js') || asset.endsWith('.css'));
    const jsSources = [];
    for (const asset of assets) {
      const assetResponse = await fetch(`${baseUrl}${asset}`);
      assert.equal(assetResponse.status, 200, `${pathname} missing ${asset}`);
      if (asset.endsWith('.js')) jsSources.push(await assetResponse.text());
    }
    if (pathname === '/verify.html') {
      assert.match(html, /id="official-record"/);
      assert.match(html, /Anti-Fraud Visual Match Checklist/);
    }
    if (['/dashboard.html', '/smart-card.html', '/search-land.html', '/my-lands.html'].includes(pathname)) {
      assert.ok(jsSources.some((source) => /pageshow/.test(source)), `${pathname} must refresh on pageshow`);
    }
  }

  const smartCardJs = fs.readFileSync(path.join(root, 'public', 'js', 'smart-card.js'), 'utf8');
  assert.match(smartCardJs, /templateByRole\[user\.role\]\s*\|\|\s*'unauthorized-card-template'/);
  assert.doesNotMatch(smartCardJs, /Patwari:\s*['"](?:citizen|admin|officer)-card-template/);
});

test('AF-05 genuine demo hash matches while a one-character edit is detected', async () => {
  const { createHash } = require('node:crypto');
  const sample = 'SAHOOLAT CENTER DEMO FARD\nDocument ID: FARD-DEMO-VALID\nStatus: Verified\n';
  const expected = 'ba954a45a37f27c16e0764509f0f1955afd3677d4438f19c07608877fc187205';
  const digest = (content) => createHash('sha256').update(content).digest('hex');
  assert.equal(digest(sample), expected);
  assert.notEqual(digest(sample.replace('Verified', 'Verified!')), expected);

  const source = fs.readFileSync(path.join(root, 'public', 'js', 'verify.js'), 'utf8');
  assert.match(source, /crypto\.subtle\.digest\('SHA-256'/);
  assert.match(source, /TAMPERED \/ FORGED FILE/);
});

test('UX-01 land API requests complete below 500ms', async () => {
  const citizen = await login(demoCitizens.landowner);
  const endpoints = [
    '/api/lands/search',
    '/api/lands/1/history',
    '/api/lands/my',
    '/api/lands/stats',
  ];
  for (const endpoint of endpoints) {
    const started = process.hrtime.bigint();
    const response = await fetch(`${baseUrl}${endpoint}`, { headers: citizen.headers });
    await response.arrayBuffer();
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(response.status, 200, endpoint);
    assert.ok(elapsedMs < 500, `${endpoint} took ${elapsedMs.toFixed(1)}ms`);
  }
});

test('E2E-01 public landing and document verification journey', async () => {
  const landing = await fetch(`${baseUrl}/`);
  assert.equal(landing.status, 200);
  const verification = await fetch(`${baseUrl}/verify.html?id=FARD-DEMO-VALID`);
  assert.equal(verification.status, 200);
  const html = await verification.text();
  assert.match(html, /official-record/);
  assert.match(html, /Anti-Fraud Visual Match Checklist/);
});

test('E2E-02 new Citizen completes registration, land search, history, and logout journey', async () => {
  const account = uniqueCitizen();
  const otp = await registerCitizen(account);
  const verified = await requestJson('/api/auth/verify-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cnic: account.cnic, otp }),
  });
  assert.equal(verified.response.status, 200);
  const citizen = await login({ cnic: account.cnic, password: account.password, role: 'Citizen' });
  const stats = await requestJson('/api/lands/stats', { headers: citizen.headers });
  assert.equal(stats.body.my_parcels, 0);
  const myLands = await requestJson('/api/lands/my', { headers: citizen.headers });
  assert.deepEqual(myLands.body, { current_parcels: [], past_parcels: [] });

  const provinces = await requestJson('/api/lands/locations/provinces', { headers: citizen.headers });
  const province = provinces.body.find((item) => item.name === 'Khyber Pakhtunkhwa');
  const districts = await requestJson(`/api/lands/locations/districts?province_id=${province.id}`, {
    headers: citizen.headers,
  });
  const district = districts.body.find((item) => item.name === 'Haripur');
  const tehsils = await requestJson(`/api/lands/locations/tehsils?district_id=${district.id}`, {
    headers: citizen.headers,
  });
  const tehsil = tehsils.body.find((item) => item.name === 'Haripur');
  const mozas = await requestJson(`/api/lands/locations/mozas?tehsil_id=${tehsil.id}`, {
    headers: citizen.headers,
  });
  const moza = mozas.body.find((item) => item.name === 'Khalabat');
  const search = await requestJson(`/api/lands/search?moza_id=${moza.id}`, {
    headers: citizen.headers,
  });
  assert.ok(search.body.records.length > 0);
  const history = await requestJson(`/api/lands/${search.body.records[0].id}/history`, {
    headers: citizen.headers,
  });
  assert.equal(history.response.status, 200);

  const logout = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: citizen.headers,
  });
  assert.equal(logout.status, 200);
  const unauthenticated = await requestJson('/api/auth/me', { headers: citizen.headers });
  assert.equal(unauthenticated.response.status, 401);
});

test('E2E-03 seeded Citizen completes owned-land journey', async () => {
  const citizen = await login(demoCitizens.landowner);
  const stats = await requestJson('/api/lands/stats', { headers: citizen.headers });
  assert.ok(stats.body.my_parcels > 0);
  const myLands = await requestJson('/api/lands/my', { headers: citizen.headers });
  assert.ok(myLands.body.current_parcels.length > 0);
  const parcelId = myLands.body.current_parcels[0].id;
  const history = await requestJson(`/api/lands/${parcelId}/history`, { headers: citizen.headers });
  assert.equal(history.response.status, 200);
  assert.ok(history.body.ownership_history.length > 0);
  const logout = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: citizen.headers,
  });
  assert.equal(logout.status, 200);
});

test('E2E-04 Admin, Tehsildar, Counter Officer, and Patwari role flows stay isolated', async () => {
  const roles = [
    { cnic: '1730812345678', password: 'Password123', role: 'Admin', canAdmin: true },
    { cnic: '1730612345676', password: 'Password123', role: 'Tehsildar' },
    { cnic: '1730412345674', password: 'Password123', role: 'Counter Officer' },
    { cnic: '1730512345675', password: 'Password123', role: 'Patwari' },
  ];
  for (const { canAdmin, ...account } of roles) {
    const session = await login(account);
    const me = await requestJson('/api/auth/me', { headers: session.headers });
    assert.equal(me.body.user.role, account.role);
    const stats = await requestJson('/api/lands/stats', { headers: session.headers });
    assert.equal(stats.response.status, 200);
    const search = await requestJson('/api/lands/search', { headers: session.headers });
    assert.equal(search.response.status, 200);
    const adminEndpoint = await requestJson('/api/admin/ping', { headers: session.headers });
    assert.equal(adminEndpoint.response.status, canAdmin ? 200 : 403);
    const logout = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: session.headers,
    });
    assert.equal(logout.status, 200);
  }
});

test('REL-05 concurrent Citizen and Admin sessions do not share identity or CNIC visibility', async () => {
  const [foreign] = await pool.execute(
    `SELECT lr.id, lr.khasra_no FROM land_records lr
     JOIN ownership_history oh ON oh.land_record_id = lr.id
     WHERE oh.owner_cnic <> ? AND oh.to_date IS NULL LIMIT 1`,
    [demoCitizens.landowner.cnic]
  );
  assert.ok(foreign.length);
  const [owner] = await pool.execute(
    `SELECT owner_cnic FROM ownership_history WHERE land_record_id = ? AND to_date IS NULL LIMIT 1`,
    [foreign[0].id]
  );
  const [citizen, admin] = await Promise.all([
    login(demoCitizens.landowner),
    login({ cnic: '1730812345678', password: 'Password123', role: 'Admin' }),
  ]);
  const requests = await Promise.all([
    requestJson('/api/auth/me', { headers: citizen.headers }),
    requestJson('/api/auth/me', { headers: admin.headers }),
    requestJson(`/api/lands/search?khasra_no=${encodeURIComponent(foreign[0].khasra_no)}`, { headers: citizen.headers }),
    requestJson(`/api/lands/search?khasra_no=${encodeURIComponent(foreign[0].khasra_no)}`, { headers: admin.headers }),
  ]);
  assert.equal(requests[0].body.user.role, 'Citizen');
  assert.equal(requests[1].body.user.role, 'Admin');
  assert.equal(requests[2].body.records[0].owner_cnic, maskCnic(owner[0].owner_cnic));
  assert.equal(requests[3].body.records[0].owner_cnic, owner[0].owner_cnic);
});

test('UX-04 history modal and UX-03 mobile menu behavior are wired in frontend scripts', () => {
  const historySource = fs.readFileSync(path.join(root, 'public', 'js', 'land-history.js'), 'utf8');
  assert.match(historySource, /addEventListener\('keydown'/);
  assert.match(historySource, /event\.key === 'Escape'/);
  assert.match(historySource, /close-history-modal/);
  const appSource = fs.readFileSync(path.join(root, 'public', 'js', 'app.js'), 'utf8');
  assert.match(appSource, /menuToggle\.addEventListener\('click'/);
  assert.match(appSource, /sidebarOverlay\.addEventListener\('click'/);
  assert.match(appSource, /aria-expanded/);
});

test('REL-03 database query paths handle errors and health reports outages', () => {
  for (const filename of ['routes/auth.js', 'routes/lands.js']) {
    const source = fs.readFileSync(path.join(root, filename), 'utf8');
    assert.match(source, /catch\s*\(error\)/, `${filename} should handle database errors`);
    assert.match(source, /pool\.execute/);
  }
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.match(server, /Database health check failed/);
  assert.match(server, /status: 'error'/);
});

test('REL-04 database setup is repeatable and restores the demo baseline', async () => {
  for (let run = 1; run <= 2; run += 1) {
    const setup = spawnSync(process.env.ComSpec || 'cmd.exe', [
      '/d', '/s', '/c', 'npm run db:setup',
    ], {
      cwd: root,
      env: process.env,
      encoding: 'utf8',
      timeout: 120000,
    });
    assert.equal(setup.status, 0, `db:setup run ${run} failed:\n${setup.stdout}\n${setup.stderr}`);
    assert.match(setup.stdout, /demo database is ready/i);
    assert.doesNotMatch(`${setup.stdout}\n${setup.stderr}`, /Database setup failed|Error:/i);
  }
  const health = await requestJson('/health/db');
  assert.equal(health.response.status, 200);
  assert.deepEqual(health.body, {
    status: 'ok',
    db: 'connected',
    land_records: 25,
  });
  const [users] = await pool.execute('SELECT COUNT(*) AS count FROM users');
  assert.equal(Number(users[0].count), 8);
});
