const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { randomBytes, webcrypto } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { pool } = require('../config/db');
const { formatArea, maskCnic } = require('../routes/lands');
const { requireAuth } = require('../middleware/auth');
const { getFardFilePath, resolveFardFilePath } = require('../utils/fardPdf');

const root = path.resolve(__dirname, '..');
const demoCitizens = {
  landowner: { cnic: '1730112345671', password: 'Password123', role: 'Citizen' },
};
const temporaryCnics = new Set();
const temporaryParcelIds = new Set();
const generatedFardFiles = new Set();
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
  for (const filePath of generatedFardFiles) {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }
  generatedFardFiles.clear();
  for (const id of temporaryParcelIds) {
    const [fardFiles] = await pool.execute(
      'SELECT file_path FROM fards WHERE land_record_id = ?',
      [id]
    );
    for (const fardFile of fardFiles) {
      if (typeof fardFile.file_path === 'string' && fs.existsSync(fardFile.file_path)) {
        fs.unlinkSync(fardFile.file_path);
      }
    }
    await pool.execute(
      `DELETE f FROM fards f
       JOIN payments p ON p.id = f.payment_id
       WHERE f.land_record_id = ?`,
      [id]
    );
    await pool.execute('DELETE FROM payments WHERE land_record_id = ?', [id]);
    await pool.execute('DELETE FROM land_records WHERE id = ?', [id]);
  }
  temporaryParcelIds.clear();
}

async function createParcelFixture({
  ownerCnic,
  ownerName,
  isMortgaged = 0,
  isDisputed = 0,
  areaSqft = 272.25,
  status = 'Active',
}) {
  const [mozas] = await pool.execute('SELECT id FROM mozas ORDER BY id LIMIT 1');
  assert.ok(mozas.length, 'a seeded moza is required for parcel fixtures');
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  const [result] = await pool.execute(
    `INSERT INTO land_records
      (moza_id, khewat_no, khatooni_no, khasra_no, area_sqft, land_type, status, is_mortgaged, is_disputed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [mozas[0].id, `QA-K-${suffix}`, `QA-KT-${suffix}`, `QA-KS-${suffix}`, areaSqft, 'Residential', status, isMortgaged, isDisputed]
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

function trackFardFile(docId) {
  const filePath = path.join(root, 'storage', 'fards', `${docId}.pdf`);
  generatedFardFiles.add(filePath);
  return filePath;
}

function extractPdfText(buffer) {
  const source = buffer.toString('latin1');
  const textParts = [];
  const streamMarker = '\nstream\n';
  let position = 0;
  while ((position = source.indexOf(streamMarker, position)) !== -1) {
    const streamStart = position + streamMarker.length;
    const streamEnd = source.indexOf('\nendstream', streamStart);
    if (streamEnd === -1) break;
    const dictionaryStart = source.lastIndexOf('<<', position);
    const dictionary = source.slice(dictionaryStart, position);
    if (!dictionary.includes('/Subtype /Image')) {
      const content = source.slice(streamStart, streamEnd);
      for (const match of content.matchAll(/<([0-9A-Fa-f]{2,})>/g)) {
        textParts.push(Buffer.from(match[1], 'hex').toString('latin1'));
      }
    }
    position = streamEnd + '\nendstream'.length;
  }
  return textParts.join('');
}

async function generateChallan(session, parcelId, purpose, forceNew = true) {
  return requestJson('/api/fards/challan', {
    method: 'POST',
    headers: { ...session.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ land_record_id: parcelId, purpose, force_new: forceNew }),
  });
}

async function completePayment(session, psid, channel) {
  return requestJson('/api/fards/1bill-callback', {
    method: 'POST',
    headers: { ...session.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ psid, channel }),
  });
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

test('WB5-01 and WB-01 route and config SQL queries use bound parameters', () => {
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
        for (const match of source.matchAll(/\b(?:pool|connection|conn)\.(?:execute|query)\s*\(/g)) {
          const call = source.slice(match.index, match.index + 700);
          assert.doesNotMatch(
            call,
            /(?:\$\{\s*(?:req\.(?:body|query|params)|body|query|params|user|input|value)\b|\+\s*(?:req\.(?:body|query|params)|body|query|params|user|input|value)\b)/,
            `${path.relative(root, file)} interpolates request data into a SQL call`);
        }
      }
    }
  }
});

test('WB5-02 generated and database Fard paths are contained in private storage', () => {
  const expectedDirectory = path.resolve(root, 'storage', 'fards');
  const generatedPath = getFardFilePath('FARD-2026-123456');
  assert.equal(path.dirname(generatedPath), expectedDirectory);
  assert.equal(resolveFardFilePath(generatedPath), generatedPath);
  assert.throws(() => getFardFilePath('../../.env'), /Invalid Fard Document ID/);
  assert.throws(() => resolveFardFilePath(path.resolve(root, '.env')), /outside private storage/);
  assert.throws(
    () => resolveFardFilePath(path.join(expectedDirectory, 'nested', 'document.pdf')),
    /outside private storage/
  );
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

test('WB-03, WB5-03 and UX5-05 verify Git/storage hygiene and zero external CDN tags', () => {
  for (const ignoredPath of [
    '.env',
    'node_modules',
    'storage/fards/__wb5-ignore-probe__.pdf',
  ]) {
    const ignored = spawnSync('git', ['check-ignore', '-q', ignoredPath], { cwd: root });
    assert.equal(ignored.status, 0, `${ignoredPath} should be ignored`);
    const tracked = spawnSync('git', ['ls-files', '--error-unmatch', ignoredPath], { cwd: root });
    assert.notEqual(tracked.status, 0, `${ignoredPath} must not be tracked`);
  }
  const trackedFardFiles = spawnSync('git', ['ls-files', '--', 'storage/fards'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(trackedFardFiles.status, 0);
  assert.equal(trackedFardFiles.stdout.trim(), '', 'private Fard PDFs must not be tracked');
  const stagedFardFiles = spawnSync('git', ['diff', '--cached', '--name-only', '--', 'storage/fards'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(stagedFardFiles.status, 0);
  assert.equal(stagedFardFiles.stdout.trim(), '', 'private Fard PDFs must not be staged');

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
        const resourceTags = source.match(/<(?:script|link)\b[^>]*>/gi) || [];
        assert.doesNotMatch(resourceTags.join('\n'), /\b(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i,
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

test('UX5-01 Fard challan, verification, PDF download, and payment meet latency targets', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const measure = async (operation) => {
    const started = process.hrtime.bigint();
    const result = await operation();
    return {
      result,
      elapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
    };
  };

  const challan = await measure(() => generateChallan(citizen, fixture.id, 'Personal Record'));
  assert.equal(challan.result.response.status, 201, JSON.stringify(challan.result.body));
  assert.ok(challan.elapsedMs < 500, `challan took ${challan.elapsedMs.toFixed(1)}ms`);

  const payment = await measure(() => completePayment(
    citizen,
    challan.result.body.challan.psid,
    'JazzCash'
  ));
  assert.equal(payment.result.response.status, 201, JSON.stringify(payment.result.body));
  assert.ok(payment.elapsedMs < 2000, `payment/PDF generation took ${payment.elapsedMs.toFixed(1)}ms`);
  trackFardFile(payment.result.body.fard.doc_id);

  const verify = await measure(() => requestJson(
    `/api/verify/${encodeURIComponent(payment.result.body.fard.doc_id)}`
  ));
  assert.equal(verify.result.response.status, 200, JSON.stringify(verify.result.body));
  assert.ok(verify.elapsedMs < 500, `verification took ${verify.elapsedMs.toFixed(1)}ms`);

  const download = await measure(async () => {
    const response = await fetch(
      `${baseUrl}/api/fards/${encodeURIComponent(payment.result.body.fard.doc_id)}/download`,
      { headers: citizen.headers }
    );
    const buffer = Buffer.from(await response.arrayBuffer());
    return { response, buffer };
  });
  assert.equal(download.result.response.status, 200);
  assert.match(download.result.response.headers.get('content-type'), /application\/pdf/i);
  assert.ok(download.result.buffer.length > 0);
  assert.ok(download.elapsedMs < 500, `PDF download took ${download.elapsedMs.toFixed(1)}ms`);
});

test('UX5-02 Fard action buttons show loading state and restore after requests', () => {
  const source = fs.readFileSync(path.join(root, 'public', 'js', 'fard.js'), 'utf8');
  assert.match(source, /generateButton\.disabled = true;[\s\S]*?generateButton\.textContent = 'Generating challan\.\.\.'/);
  assert.match(source, /finally\s*\{[\s\S]*?generateButton\.textContent = generateButtonLabel;[\s\S]*?updatePreview\(\);/);
  assert.match(source, /confirmButton\.disabled = true;[\s\S]*?confirmButton\.textContent = 'Confirming payment\.\.\.'/);
  assert.match(source, /finally\s*\{[\s\S]*?confirmButton\.textContent = confirmButtonLabel;[\s\S]*?confirmButton\.disabled = false;/);
});

test('UX5-03 print mode shows only the complete Treasury Receipt', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'fard.html'), 'utf8');
  const script = fs.readFileSync(path.join(root, 'public', 'js', 'fard.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'public', 'css', 'style.css'), 'utf8');
  for (const id of [
    'success-doc-id',
    'success-bank-ref',
    'success-psid',
    'success-fee',
    'success-treasury',
  ]) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(script, /success-fee[\s\S]*?data\.payment\.fee_amount/);
  assert.match(script, /success-treasury[\s\S]*?data\.payment\.treasury_head/);
  const printRules = css.match(/@media print\s*\{([\s\S]*?)\n\}/);
  assert.ok(printRules, 'print stylesheet should exist');
  assert.match(printRules[1], /body \*[\s\S]*?visibility:\s*hidden/);
  assert.match(printRules[1], /\.success-card,[\s\S]*?visibility:\s*visible/);
  assert.match(printRules[1], /\.receipt-actions\s*\{\s*display:\s*none;/);
  assert.match(printRules[1], /\.receipt-validity\s*\{\s*display:\s*none;/);
});

test('UX5-04 v0.5 pages define mobile layout and horizontally scrollable tables', () => {
  const css = fs.readFileSync(path.join(root, 'public', 'css', 'style.css'), 'utf8');
  const appJs = fs.readFileSync(path.join(root, 'public', 'js', 'app.js'), 'utf8');
  assert.match(css, /\.table-wrap\s*\{[^}]*overflow-x:\s*auto/s);
  assert.match(css, /@media\s*\(max-width:\s*767px\)/);
  assert.match(appJs, /menuToggle\.addEventListener\('click'/);
  for (const page of ['fard.html', 'my-lands.html', 'dashboard.html', 'verify.html']) {
    const html = fs.readFileSync(path.join(root, 'public', page), 'utf8');
    assert.match(html, /name="viewport"[^>]+width=device-width/);
    assert.match(html, /\/css\/style\.css/);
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

test('V05-01 1Bill challan and callback issue a private live Fard once', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const [before] = await pool.execute(
    'SELECT COUNT(*) AS count FROM fards WHERE land_record_id = ?',
    [fixture.id]
  );

  const challan = await requestJson('/api/fards/challan', {
    method: 'POST',
    headers: { ...citizen.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ land_record_id: fixture.id, purpose: 'Personal Record', force_new: true }),
  });
  assert.equal(challan.response.status, 201, JSON.stringify(challan.body));
  assert.equal(challan.body.challan.status, 'UNPAID');
  const [unpaid] = await pool.execute(
    'SELECT status FROM payments WHERE psid = ?',
    [challan.body.challan.psid]
  );
  assert.equal(unpaid[0].status, 'UNPAID');
  const [afterChallan] = await pool.execute(
    'SELECT COUNT(*) AS count FROM fards WHERE land_record_id = ?',
    [fixture.id]
  );
  assert.equal(Number(afterChallan[0].count), Number(before[0].count));

  const callback = await requestJson('/api/fards/1bill-callback', {
    method: 'POST',
    headers: { ...citizen.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ psid: challan.body.challan.psid, channel: 'JazzCash' }),
  });
  assert.equal(callback.response.status, 201, JSON.stringify(callback.body));
  assert.equal(callback.body.payment.status, 'PAID');
  assert.ok(callback.body.fard.doc_id);
  assert.ok(fs.existsSync(trackFardFile(callback.body.fard.doc_id)));

  const second = await requestJson('/api/fards/1bill-callback', {
    method: 'POST',
    headers: { ...citizen.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ psid: challan.body.challan.psid, channel: 'JazzCash' }),
  });
  assert.equal(second.response.status, 409);

  const verify = await requestJson(`/api/verify/${encodeURIComponent(callback.body.fard.doc_id)}`);
  assert.equal(verify.response.status, 200);
  assert.equal(verify.body.sha256_hash, callback.body.fard.sha256_hash);
});

test('V05-02 sale revocation, payment fraud guard, and disk integrity are enforced', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const blocked = await requestJson('/api/fards/challan', {
    method: 'POST',
    headers: { ...citizen.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ land_record_id: fixture.id, purpose: 'Sale / Registry', force_new: true }),
  });
  assert.equal(blocked.response.status, 201);

  await pool.execute('UPDATE land_records SET is_disputed = 1 WHERE id = ?', [fixture.id]);
  const rejected = await requestJson('/api/fards/1bill-callback', {
    method: 'POST',
    headers: { ...citizen.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ psid: blocked.body.challan.psid, channel: 'Easypaisa' }),
  });
  assert.equal(rejected.response.status, 400);

  await pool.execute('UPDATE land_records SET is_disputed = 0 WHERE id = ?', [fixture.id]);
  const personal = await requestJson('/api/fards/challan', {
    method: 'POST',
    headers: { ...citizen.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ land_record_id: fixture.id, purpose: 'Personal Record', force_new: true }),
  });
  assert.equal(personal.response.status, 201);
  const issued = await requestJson('/api/fards/1bill-callback', {
    method: 'POST',
    headers: { ...citizen.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ psid: personal.body.challan.psid, channel: 'HBL / Banking App' }),
  });
  assert.equal(issued.response.status, 201);
  trackFardFile(issued.body.fard.doc_id);

  await pool.execute(
    'UPDATE land_records SET status = ?, is_disputed = 1 WHERE id = ?',
    ['Locked', fixture.id]
  );
  const saleFixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  await pool.execute('UPDATE land_records SET status = ? WHERE id = ?', ['Active', fixture.id]);
  const saleChallan = await requestJson('/api/fards/challan', {
    method: 'POST',
    headers: { ...citizen.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ land_record_id: saleFixture.id, purpose: 'Sale / Registry', force_new: true }),
  });
  assert.equal(saleChallan.response.status, 201);
  const saleIssued = await requestJson('/api/fards/1bill-callback', {
    method: 'POST',
    headers: { ...citizen.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ psid: saleChallan.body.challan.psid, channel: 'NBP Counter' }),
  });
  assert.equal(saleIssued.response.status, 201);
  trackFardFile(saleIssued.body.fard.doc_id);
  await pool.execute('UPDATE land_records SET is_disputed = 1 WHERE id = ?', [saleFixture.id]);
  const liveVerify = await requestJson(`/api/verify/${encodeURIComponent(saleIssued.body.fard.doc_id)}`);
  assert.equal(liveVerify.response.status, 200);
  assert.equal(liveVerify.body.status, 'Revoked');
  assert.match(liveVerify.body.revocation_reason, /Do NOT proceed/i);

  const filePath = path.join(root, 'storage', 'fards', `${saleIssued.body.fard.doc_id}.pdf`);
  const original = fs.readFileSync(filePath);
  fs.writeFileSync(filePath, Buffer.from(original.toString('binary') + 'X', 'binary'));
  const tampered = await requestJson(
    `/api/fards/${encodeURIComponent(saleIssued.body.fard.doc_id)}/download`,
    { headers: citizen.headers }
  );
  assert.equal(tampered.response.status, 500);
  fs.writeFileSync(filePath, original);
});

test('F5-01 active owned parcels link to preselected Fard flow', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const lands = await requestJson('/api/lands/my', { headers: citizen.headers });
  assert.ok(lands.body.current_parcels.some((parcel) =>
    parcel.id === fixture.id && String(parcel.status).toLowerCase() === 'active'
  ));
  const html = fs.readFileSync(path.join(root, 'public', 'my-lands.html'), 'utf8');
  const myLandsJs = fs.readFileSync(path.join(root, 'public', 'js', 'my-lands.js'), 'utf8');
  const fardJs = fs.readFileSync(path.join(root, 'public', 'js', 'fard.js'), 'utf8');
  const fardHtml = fs.readFileSync(path.join(root, 'public', 'fard.html'), 'utf8');
  assert.match(html, /\/js\/my-lands\.js/);
  assert.match(myLandsJs, /fardLink\.href = `\/fard\.html\?land_id=\$\{encodeURIComponent\(parcel\.id\)\}`/);
  assert.match(myLandsJs, /fardLink\.textContent = 'Get Fard'/);
  assert.match(fardJs, /new URLSearchParams\(window\.location\.search\)\.get\('land_id'\)/);
  assert.match(fardJs, /parcelSelect\.value = existing/);
  assert.match(fardJs, /updatePreview\(\)/);
  assert.match(fardHtml, /id="fee-preview"/);
});

test('F5-02 server fees and validity match all three purposes and UI preview', async () => {
  const citizen = await login(demoCitizens.landowner);
  const cases = [
    { purpose: 'Personal Record', fee: 500, days: 30 },
    { purpose: 'Sale / Registry', fee: 1000, days: 15 },
    { purpose: 'Loan / Bank', fee: 1000, days: 15 },
  ];
  const psids = new Set();
  for (const item of cases) {
    const fixture = await createParcelFixture({
      ownerCnic: demoCitizens.landowner.cnic,
      ownerName: 'Ayesha Khan',
    });
    const challan = await generateChallan(citizen, fixture.id, item.purpose);
    assert.equal(challan.response.status, 201, JSON.stringify(challan.body));
    assert.equal(challan.body.challan.fee_amount, item.fee);
    assert.ok(!psids.has(challan.body.challan.psid), 'each purpose should receive a unique PSID');
    psids.add(challan.body.challan.psid);
    const issued = await completePayment(citizen, challan.body.challan.psid, 'JazzCash');
    assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
    trackFardFile(issued.body.fard.doc_id);
    const [durations] = await pool.execute(
      `SELECT TIMESTAMPDIFF(SECOND, issued_at, valid_until) AS validity_seconds
       FROM fards WHERE doc_id = ?`,
      [issued.body.fard.doc_id]
    );
    assert.ok(
      Math.abs(Number(durations[0].validity_seconds) - item.days * 24 * 60 * 60) <= 1,
      `${item.purpose} validity should be ${item.days} days`
    );
  }

  const ui = fs.readFileSync(path.join(root, 'public', 'js', 'fard.js'), 'utf8');
  assert.match(ui, /purpose === 'Personal Record'[\s\S]*?fee: 500, days: 30/);
  assert.match(ui, /fee: 1000, days: 15/);
  assert.match(ui, /Fee: Rs\.\s*\$\{rules\.fee\.toLocaleString/);
  const purposeOptions = fs.readFileSync(path.join(root, 'public', 'fard.html'), 'utf8');
  for (const item of cases) assert.ok(purposeOptions.includes(item.purpose));
});

test('F5-03 unpaid PSID is unique, has server treasury, and creates no Fard or PDF', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const directory = path.join(root, 'storage', 'fards');
  const filesBefore = new Set(fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((name) => name.endsWith('.pdf'))
    : []);

  const first = await generateChallan(citizen, fixture.id, 'Personal Record');
  assert.equal(first.response.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.challan.status, 'UNPAID');
  assert.equal(
    first.body.challan.treasury_head,
    'KP Land Revenue — NBP Demo Treasury (Head: C01201)'
  );
  const [paymentRows] = await pool.execute(
    `SELECT status, psid, fee_amount, treasury_head
     FROM payments WHERE id = ?`,
    [first.body.challan.payment_id]
  );
  assert.equal(paymentRows[0].status, 'UNPAID');
  assert.equal(paymentRows[0].psid, first.body.challan.psid);
  assert.equal(Number(paymentRows[0].fee_amount), 500);
  const [duplicatePsid] = await pool.execute(
    'SELECT COUNT(*) AS count FROM payments WHERE psid = ?',
    [first.body.challan.psid]
  );
  assert.equal(Number(duplicatePsid[0].count), 1);
  const [fards] = await pool.execute(
    'SELECT COUNT(*) AS count FROM fards WHERE land_record_id = ?',
    [fixture.id]
  );
  assert.equal(Number(fards[0].count), 0);
  const filesAfter = new Set(fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((name) => name.endsWith('.pdf'))
    : []);
  assert.deepEqual([...filesAfter].sort(), [...filesBefore].sort());
});

test('F5-04 valid payment channels mark PAID and unlock official PDF actions', async () => {
  const citizen = await login(demoCitizens.landowner);
  const channels = ['JazzCash', 'Easypaisa', 'HBL / Banking App', 'NBP Counter'];
  for (const channel of channels) {
    const fixture = await createParcelFixture({
      ownerCnic: demoCitizens.landowner.cnic,
      ownerName: 'Ayesha Khan',
    });
    const challan = await generateChallan(citizen, fixture.id, 'Personal Record');
    assert.equal(challan.response.status, 201, JSON.stringify(challan.body));
    const issued = await completePayment(citizen, challan.body.challan.psid, channel);
    assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
    trackFardFile(issued.body.fard.doc_id);
    assert.equal(issued.body.payment.psid, challan.body.challan.psid);
    assert.equal(issued.body.payment.channel, channel);
    assert.match(issued.body.payment.bank_ref, /^NBP-REF-\d{6}$/);
    assert.match(issued.body.fard.doc_id, /^FARD-\d{4}-\d{6}$/);
    const [stored] = await pool.execute(
      `SELECT p.status, p.bank_ref, p.payment_channel, f.id AS fard_id
       FROM payments p JOIN fards f ON f.payment_id = p.id WHERE p.psid = ?`,
      [challan.body.challan.psid]
    );
    assert.equal(stored[0].status, 'PAID');
    assert.equal(stored[0].payment_channel, channel);
    assert.equal(stored[0].bank_ref, issued.body.payment.bank_ref);
    assert.ok(stored[0].fard_id);
    const pdfPath = trackFardFile(issued.body.fard.doc_id);
    const pdf = fs.readFileSync(pdfPath);
    assert.equal(pdf.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.ok(pdf.length > 1000);
  }

  const fardHtml = fs.readFileSync(path.join(root, 'public', 'fard.html'), 'utf8');
  for (const action of ['download-fard', 'print-receipt', 'verify-fard']) {
    assert.ok(fardHtml.includes(`id="${action}"`), `${action} UI action should exist`);
  }
  const fardJs = fs.readFileSync(path.join(root, 'public', 'js', 'fard.js'), 'utf8');
  assert.match(fardJs, /data\.fard\.doc_id/);
  assert.match(fardJs, /window\.print\(\)/);
});

test('F5-05 generated PDF embeds QR and required official data without full CNIC', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'QA PDF Owner',
    areaSqft: 5989.5,
  });
  const challan = await generateChallan(citizen, fixture.id, 'Personal Record');
  const issued = await completePayment(citizen, challan.body.challan.psid, 'NBP Counter');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  const pdfPath = trackFardFile(issued.body.fard.doc_id);
  const buffer = fs.readFileSync(pdfPath);
  const pdf = buffer.toString('latin1');
  const pdfText = extractPdfText(buffer);
  assert.equal(buffer.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.ok(buffer.length > 1000);
  assert.ok(/\/Subtype\s*\/Image/.test(pdf), 'PDF should contain an embedded QR image');
  assert.ok(/\/XObject/.test(pdf), 'PDF should reference its embedded image object');

  const [locationRows] = await pool.execute(
    `SELECT p.name AS province, d.name AS district, t.name AS tehsil, m.name AS moza
     FROM land_records lr JOIN mozas m ON m.id = lr.moza_id
     JOIN tehsils t ON t.id = m.tehsil_id JOIN districts d ON d.id = t.district_id
     JOIN provinces p ON p.id = d.province_id WHERE lr.id = ?`,
    [fixture.id]
  );
  const expectedText = [
    issued.body.fard.doc_id,
    challan.body.challan.psid,
    issued.body.payment.bank_ref,
    'Fee Paid: Rs. 500',
    'KP Land Revenue',
    'NBP Demo Treasury',
    locationRows[0].province,
    locationRows[0].district,
    locationRows[0].tehsil,
    locationRows[0].moza,
    'Khewat No:',
    'Khatooni No:',
    'Khasra No:',
    '1 Kanal, 2 Marla (5,989.5 sq ft)',
    'QA PDF Owner',
    '17301-*******-1',
  ];
  for (const text of expectedText) {
    assert.ok(pdfText.includes(text), `PDF text should include "${text}"`);
  }
  assert.ok(!pdfText.includes(demoCitizens.landowner.cnic), 'PDF must not include a full CNIC');
});

test('F5-06 officers can look up, issue and audit assisted Fards', async () => {
  const roles = [
    { cnic: '1730412345674', role: 'Counter Officer', lookup: 'cnic' },
    { cnic: '1730612345676', role: 'Tehsildar', lookup: 'khasra_no' },
    { cnic: '1730812345678', role: 'Admin', lookup: 'cnic' },
  ];
  for (const officerAccount of roles) {
    const officer = await login({
      cnic: officerAccount.cnic,
      password: 'Password123',
      role: officerAccount.role,
    });
    const fixture = await createParcelFixture({
      ownerCnic: demoCitizens.landowner.cnic,
      ownerName: 'Ayesha Khan',
    });
    const lookup = officerAccount.lookup === 'cnic'
      ? `?cnic=${encodeURIComponent(demoCitizens.landowner.cnic)}`
      : `?khasra_no=${encodeURIComponent(fixture.khasra)}`;
    const eligible = await requestJson(`/api/fards/eligible-parcels${lookup}`, {
      headers: officer.headers,
    });
    assert.equal(eligible.response.status, 200, JSON.stringify(eligible.body));
    assert.ok(eligible.body.parcels.some((parcel) => parcel.id === fixture.id));

    const challan = await generateChallan(officer, fixture.id, 'Personal Record');
    assert.equal(challan.response.status, 201, JSON.stringify(challan.body));
    const issued = await completePayment(officer, challan.body.challan.psid, 'Easypaisa');
    assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
    trackFardFile(issued.body.fard.doc_id);
    const [auditRows] = await pool.execute(
      `SELECT COUNT(*) AS count FROM audit_logs
       WHERE user_id = ? AND action IN ('payment.challan_generated', 'payment.completed', 'fard.issued')`,
      [officer.user.id]
    );
    assert.ok(Number(auditRows[0].count) >= 3, 'officer actions should be audited to that officer user_id');
  }
});

test('F5-07 dashboard count and My Fards transition from pending to Active', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const statsBefore = await requestJson('/api/lands/stats', { headers: citizen.headers });
  const pending = await generateChallan(citizen, fixture.id, 'Personal Record');
  assert.equal(pending.response.status, 201, JSON.stringify(pending.body));
  const minePending = await requestJson('/api/fards/my', { headers: citizen.headers });
  assert.ok(minePending.body.pending_challans.some((item) =>
    item.psid === pending.body.challan.psid
  ));
  assert.ok(!minePending.body.issued_fards.some((item) => item.psid === pending.body.challan.psid));

  const issued = await completePayment(citizen, pending.body.challan.psid, 'JazzCash');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  trackFardFile(issued.body.fard.doc_id);
  const statsAfter = await requestJson('/api/lands/stats', { headers: citizen.headers });
  assert.equal(statsAfter.body.issued_fards, statsBefore.body.issued_fards + 1);
  const mineIssued = await requestJson('/api/fards/my', { headers: citizen.headers });
  assert.ok(!mineIssued.body.pending_challans.some((item) =>
    item.psid === pending.body.challan.psid
  ));
  const record = mineIssued.body.issued_fards.find((item) =>
    item.doc_id === issued.body.fard.doc_id
  );
  assert.ok(record);
  assert.equal(record.status, 'Active');
});

test('F5-08 public verification returns live data and demo fallback IDs remain wired', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const challan = await generateChallan(citizen, fixture.id, 'Personal Record');
  const issued = await completePayment(citizen, challan.body.challan.psid, 'NBP Counter');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  trackFardFile(issued.body.fard.doc_id);
  const live = await requestJson(`/api/verify/${encodeURIComponent(issued.body.fard.doc_id)}`);
  assert.equal(live.response.status, 200);
  assert.equal(live.body.status, 'Verified');
  assert.equal(live.body.psid, challan.body.challan.psid);
  assert.equal(live.body.sha256_hash, issued.body.fard.sha256_hash);

  const verifyJs = fs.readFileSync(path.join(root, 'public', 'js', 'verify.js'), 'utf8');
  for (const demoId of ['FARD-DEMO-VALID', 'FARD-DEMO-TAMPER', 'FARD-DEMO-EXPIRED']) {
    assert.ok(verifyJs.includes(demoId), `${demoId} fallback should remain supported`);
  }
  assert.match(verifyJs, /'Verified', 'badge-verified'/);
  assert.match(verifyJs, /'Tampered', 'badge-tampered'/);
  assert.match(verifyJs, /'Expired', 'badge-expired'/);
});

test('PAY-01 unpaid challans cannot download a Fard or create a PDF', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const directory = path.join(root, 'storage', 'fards');
  const filesBefore = new Set(fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((name) => name.endsWith('.pdf'))
    : []);
  const challan = await generateChallan(citizen, fixture.id, 'Personal Record');
  assert.equal(challan.response.status, 201, JSON.stringify(challan.body));

  const pendingIdDownload = await requestJson(
    `/api/fards/${encodeURIComponent(challan.body.challan.psid)}/download`,
    { headers: citizen.headers }
  );
  assert.ok([400, 404].includes(pendingIdDownload.response.status));
  assert.equal(pendingIdDownload.response.headers.get('content-type').includes('application/pdf'), false);
  const fakeDownload = await requestJson(
    '/api/fards/FARD-2099-999999/download',
    { headers: citizen.headers }
  );
  assert.equal(fakeDownload.response.status, 404);
  assert.equal(fakeDownload.response.headers.get('content-type').includes('application/pdf'), false);
  const filesAfter = new Set(fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((name) => name.endsWith('.pdf'))
    : []);
  assert.deepEqual([...filesAfter].sort(), [...filesBefore].sort());
});

test('PAY-02 challan ignores client fee, validity, and payment-status overrides', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const challan = await requestJson('/api/fards/challan', {
    method: 'POST',
    headers: { ...citizen.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      land_record_id: fixture.id,
      purpose: 'Sale / Registry',
      fee_amount: 1,
      valid_days: 9999,
      status: 'PAID',
    }),
  });
  assert.equal(challan.response.status, 201, JSON.stringify(challan.body));
  const [storedBeforePayment] = await pool.execute(
    'SELECT fee_amount, status FROM payments WHERE id = ?',
    [challan.body.challan.payment_id]
  );
  assert.equal(Number(storedBeforePayment[0].fee_amount), 1000);
  assert.equal(storedBeforePayment[0].status, 'UNPAID');

  const issued = await completePayment(citizen, challan.body.challan.psid, 'JazzCash');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  trackFardFile(issued.body.fard.doc_id);
  const [storedAfterPayment] = await pool.execute(
    `SELECT TIMESTAMPDIFF(SECOND, issued_at, valid_until) AS validity_seconds
     FROM fards WHERE doc_id = ?`,
    [issued.body.fard.doc_id]
  );
  assert.ok(
    Math.abs(Number(storedAfterPayment[0].validity_seconds) - 15 * 24 * 60 * 60) <= 1,
    'Sale / Registry validity must remain 15 days'
  );
});

test('PAY-03 unpaid PSID is reused and active Fard duplicates are rejected', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const first = await generateChallan(citizen, fixture.id, 'Personal Record');
  assert.equal(first.response.status, 201, JSON.stringify(first.body));
  const reused = await generateChallan(citizen, fixture.id, 'Personal Record');
  assert.equal(reused.response.status, 201, JSON.stringify(reused.body));
  assert.equal(reused.body.reused_challan, true);
  assert.equal(reused.body.challan.payment_id, first.body.challan.payment_id);
  assert.equal(reused.body.challan.psid, first.body.challan.psid);
  const [paymentRows] = await pool.execute(
    `SELECT COUNT(*) AS count FROM payments
     WHERE land_record_id = ? AND requester_user_id = ? AND purpose = ? AND status = 'UNPAID'`,
    [fixture.id, citizen.user.id, 'Personal Record']
  );
  assert.equal(Number(paymentRows[0].count), 1);

  const issued = await completePayment(citizen, first.body.challan.psid, 'Easypaisa');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  trackFardFile(issued.body.fard.doc_id);
  const duplicate = await generateChallan(citizen, fixture.id, 'Personal Record', false);
  assert.equal(duplicate.response.status, 409);
  assert.equal(duplicate.body.duplicate_active, true);
  assert.equal(duplicate.body.existing_fard.doc_id, issued.body.fard.doc_id);
});

test('PAY-04 concurrent double-click callbacks issue exactly one Fard and PDF', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const challan = await generateChallan(citizen, fixture.id, 'Personal Record');
  assert.equal(challan.response.status, 201, JSON.stringify(challan.body));
  const directory = path.join(root, 'storage', 'fards');
  const filesBefore = new Set(fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((name) => name.endsWith('.pdf'))
    : []);

  const results = await Promise.all([
    completePayment(citizen, challan.body.challan.psid, 'JazzCash'),
    completePayment(citizen, challan.body.challan.psid, 'JazzCash'),
    completePayment(citizen, challan.body.challan.psid, 'JazzCash'),
  ]);
  const successful = results.filter((result) => result.response.status === 201);
  const conflicts = results.filter((result) => result.response.status === 409);
  assert.equal(successful.length, 1, JSON.stringify(results.map((result) => result.body)));
  assert.equal(conflicts.length, 2, JSON.stringify(results.map((result) => result.body)));
  const issued = successful[0].body;
  trackFardFile(issued.fard.doc_id);
  const [fards] = await pool.execute(
    'SELECT COUNT(*) AS count FROM fards WHERE payment_id = ?',
    [challan.body.challan.payment_id]
  );
  assert.equal(Number(fards[0].count), 1);
  const filesAfter = new Set(fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((name) => name.endsWith('.pdf'))
    : []);
  const newFiles = [...filesAfter].filter((name) => !filesBefore.has(name));
  assert.deepEqual(newFiles, [`${issued.fard.doc_id}.pdf`]);
  assert.ok(fs.existsSync(trackFardFile(issued.fard.doc_id)));
});

test('PAY-05 failed Fard insert rolls back payment and deletes generated PDF', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const challan = await generateChallan(citizen, fixture.id, 'Personal Record');
  assert.equal(challan.response.status, 201, JSON.stringify(challan.body));
  const directory = path.join(root, 'storage', 'fards');
  const filesBefore = new Set(fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((name) => name.endsWith('.pdf'))
    : []);
  const triggerName = 'trg_qa_fail_fard_insert';
  const routeSource = fs.readFileSync(path.join(root, 'routes', 'fards.js'), 'utf8');
  const callbackSource = routeSource.split("router.post('/1bill-callback'")[1];
  assert.ok(callbackSource);
  assert.match(callbackSource, /SELECT \* FROM payments WHERE psid = \? FOR UPDATE/);
  assert.match(callbackSource, /await conn\.rollback\(\)/);
  assert.match(callbackSource, /fs\.unlinkSync\(resolveFardFilePath\(generatedFilePath\)\)/);
  assert.ok(
    callbackSource.indexOf('generatedFilePath = getFardFilePath(docId)')
      < callbackSource.indexOf('await generateFardPdf'),
    'expected PDF path must be tracked before generation can fail'
  );

  let result;
  try {
    await pool.query(`DROP TRIGGER IF EXISTS ${triggerName}`);
    await pool.query(
      `CREATE TRIGGER ${triggerName}
       BEFORE INSERT ON fards
       FOR EACH ROW
       SIGNAL SQLSTATE '45000'
       SET MESSAGE_TEXT = 'forced QA fards insert failure'`
    );
    result = await completePayment(citizen, challan.body.challan.psid, 'JazzCash');
  } finally {
    await pool.query(`DROP TRIGGER IF EXISTS ${triggerName}`);
  }

  const filesAfter = new Set(fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((name) => name.endsWith('.pdf'))
    : []);
  for (const name of filesAfter) {
    if (!filesBefore.has(name)) generatedFardFiles.add(path.join(directory, name));
  }
  assert.equal(result.response.status, 500, JSON.stringify(result.body));
  const [payments] = await pool.execute(
    'SELECT status FROM payments WHERE id = ?',
    [challan.body.challan.payment_id]
  );
  assert.equal(payments[0].status, 'UNPAID');
  const [fards] = await pool.execute(
    'SELECT COUNT(*) AS count FROM fards WHERE payment_id = ?',
    [challan.body.challan.payment_id]
  );
  assert.equal(Number(fards[0].count), 0);
  assert.deepEqual([...filesAfter].sort(), [...filesBefore].sort());
});

test('PAY-06 invalid channels and unknown PSID return JSON errors without writes', async () => {
  const citizen = await login(demoCitizens.landowner);
  const [before] = await pool.execute(
    `SELECT
       (SELECT COUNT(*) FROM payments) AS payments,
       (SELECT COUNT(*) FROM fards) AS fards,
       (SELECT COUNT(*) FROM audit_logs) AS audit_logs`
  );
  const invalidCases = ['Crypto', ''];
  for (const channel of invalidCases) {
    const invalid = await requestJson('/api/fards/1bill-callback', {
      method: 'POST',
      headers: { ...citizen.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ psid: '999999999999', channel }),
    });
    assert.equal(invalid.response.status, 400);
    assert.match(invalid.response.headers.get('content-type') || '', /application\/json/);
    assert.equal(invalid.body.message, 'A valid PSID and payment channel are required.');
  }
  const missing = await requestJson('/api/fards/1bill-callback', {
    method: 'POST',
    headers: { ...citizen.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ psid: '999999999999', channel: 'JazzCash' }),
  });
  assert.equal(missing.response.status, 404);
  assert.match(missing.response.headers.get('content-type') || '', /application\/json/);
  const [after] = await pool.execute(
    `SELECT
       (SELECT COUNT(*) FROM payments) AS payments,
       (SELECT COUNT(*) FROM fards) AS fards,
       (SELECT COUNT(*) FROM audit_logs) AS audit_logs`
  );
  assert.deepEqual(after[0], before[0]);
});

test('SEC5-01 Fard PDFs and storage directories are never served publicly', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const challan = await generateChallan(citizen, fixture.id, 'Personal Record');
  const issued = await completePayment(citizen, challan.body.challan.psid, 'JazzCash');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  const filePath = trackFardFile(issued.body.fard.doc_id);
  assert.ok(fs.existsSync(filePath));

  const paths = [
    `/storage/fards/${encodeURIComponent(issued.body.fard.doc_id)}.pdf`,
    '/storage/fards/',
  ];
  for (const pathname of paths) {
    const publicResponse = await fetch(`${baseUrl}${pathname}`);
    const authenticatedResponse = await fetch(`${baseUrl}${pathname}`, {
      headers: citizen.headers,
    });
    assert.equal(publicResponse.status, 404, pathname);
    assert.equal(authenticatedResponse.status, 404, pathname);
    assert.doesNotMatch(await publicResponse.text(), /%PDF-|OFFICIAL FARD|Bank Reference:/);
    assert.doesNotMatch(await authenticatedResponse.text(), /%PDF-|OFFICIAL FARD|Bank Reference:/);
  }
});

test('SEC5-02 traversal and malformed document IDs cannot escape private storage', async () => {
  const citizen = await login(demoCitizens.landowner);
  const paths = [
    '/api/fards/..%2F..%2F.env/download',
    '/api/fards/..%2F..%2Fserver.js/download',
    '/api/fards/FARD-2026-123456%2F..%2F..%2Fserver.js/download',
    '/api/fards/%2e%2e%2f%2e%2e%2f.env/download',
  ];
  for (const pathname of paths) {
    const result = await requestJson(pathname, { headers: citizen.headers });
    assert.ok([400, 404].includes(result.response.status), `${pathname}: ${result.text}`);
    assert.match(result.response.headers.get('content-type') || '', /application\/json/);
    assert.doesNotMatch(result.text, /SESSION_SECRET|require\(['"]|module\.exports|DB_PASS/);
  }
});

test('SEC5-03 all Fard APIs require auth and protected page guards no-store and redirect', async () => {
  const endpoints = [
    { path: '/api/fards/eligible-parcels' },
    { path: '/api/fards/challan', method: 'POST' },
    { path: '/api/fards/1bill-callback', method: 'POST' },
    { path: '/api/fards/my' },
    { path: '/api/fards/FARD-2026-123456/download' },
  ];
  for (const endpoint of endpoints) {
    const response = await requestJson(endpoint.path, {
      method: endpoint.method || 'GET',
      headers: endpoint.method ? { 'Content-Type': 'application/json' } : {},
      ...(endpoint.method ? { body: '{}' } : {}),
    });
    assert.equal(response.response.status, 401, endpoint.path);
    assert.match(response.response.headers.get('content-type') || '', /application\/json/);
  }

  const page = await fetch(`${baseUrl}/fard.html`, { redirect: 'manual' });
  assert.equal(page.status, 200);
  assert.match(page.headers.get('cache-control') || '', /no-store/);
  const authJs = fs.readFileSync(path.join(root, 'public', 'js', 'auth.js'), 'utf8');
  const fardJs = fs.readFileSync(path.join(root, 'public', 'js', 'fard.js'), 'utf8');
  assert.match(authJs, /window\.location\.replace\('\/login\.html'\)/);
  assert.match(fardJs, /await window\.loadLandPageSession\(\)/);
  assert.match(fardJs, /if \(!user\) return/);
  assert.match(fardJs, /window\.addEventListener\('pageshow', loadPage\)/);
});

test('SEC5-04 another Citizen cannot challan, pay, or download a Fard', async () => {
  const owner = await login(demoCitizens.landowner);
  const otherCitizen = await login({
    cnic: '1730212345672',
    password: 'Password123',
    role: 'Citizen',
  });
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const challan = await generateChallan(owner, fixture.id, 'Personal Record');
  assert.equal(challan.response.status, 201, JSON.stringify(challan.body));
  const issued = await completePayment(owner, challan.body.challan.psid, 'JazzCash');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  trackFardFile(issued.body.fard.doc_id);

  const foreignChallan = await generateChallan(otherCitizen, fixture.id, 'Personal Record');
  assert.equal(foreignChallan.response.status, 403);
  const foreignPayment = await completePayment(otherCitizen, challan.body.challan.psid, 'JazzCash');
  assert.equal(foreignPayment.response.status, 403);
  const foreignDownload = await requestJson(
    `/api/fards/${encodeURIComponent(issued.body.fard.doc_id)}/download`,
    { headers: otherCitizen.headers }
  );
  assert.equal(foreignDownload.response.status, 403);
  const [denials] = await pool.execute(
    `SELECT COUNT(*) AS count FROM audit_logs
     WHERE user_id = ? AND action = 'access_denied'`,
    [otherCitizen.user.id]
  );
  assert.ok(Number(denials[0].count) >= 3);
});

test('SEC5-05 Patwari Fard privileges are denied and audited; sidebar hides issuance', async () => {
  const patwari = await login({
    cnic: '1730512345675',
    password: 'Password123',
    role: 'Patwari',
  });
  const owner = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const citizenChallan = await generateChallan(owner, fixture.id, 'Personal Record');
  assert.equal(citizenChallan.response.status, 201, JSON.stringify(citizenChallan.body));

  const eligible = await requestJson('/api/fards/eligible-parcels', {
    headers: patwari.headers,
  });
  assert.equal(eligible.response.status, 403);
  const challan = await generateChallan(patwari, fixture.id, 'Personal Record');
  assert.equal(challan.response.status, 403);
  const payment = await completePayment(patwari, citizenChallan.body.challan.psid, 'JazzCash');
  assert.equal(payment.response.status, 403);
  const [denials] = await pool.execute(
    `SELECT COUNT(*) AS count FROM audit_logs
     WHERE user_id = ? AND action = 'access_denied'`,
    [patwari.user.id]
  );
  assert.ok(Number(denials[0].count) >= 3);

  const authJs = fs.readFileSync(path.join(root, 'public', 'js', 'auth.js'), 'utf8');
  const patwariMenu = authJs.match(/Patwari:\s*\[([\s\S]*?)\n\s*\],/);
  assert.ok(patwariMenu);
  assert.doesNotMatch(patwariMenu[1], /Fard Services|Buy Fard|fard\.html/i);
});

test('SEC5-06 Fard and verify SQL injection payloads do not leak data or damage tables', async () => {
  const officer = await login({
    cnic: '1730412345674',
    password: 'Password123',
    role: 'Counter Officer',
  });
  const payloads = ["' OR '1'='1", '1; DROP TABLE fards;--'];
  for (const payload of payloads) {
    const verified = await requestJson(`/api/verify/${encodeURIComponent(payload)}`);
    assert.equal(verified.response.status, 404);
    assert.equal(verified.body.status, 'Not Found');

    const eligible = await requestJson(
      `/api/fards/eligible-parcels?cnic=${encodeURIComponent(payload)}`,
      { headers: officer.headers }
    );
    assert.equal(eligible.response.status, 200, JSON.stringify(eligible.body));
    assert.deepEqual(eligible.body.parcels, []);

    const callback = await requestJson('/api/fards/1bill-callback', {
      method: 'POST',
      headers: { ...officer.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ psid: payload, channel: 'JazzCash' }),
    });
    assert.equal(callback.response.status, 400);
    assert.doesNotMatch(callback.text, /SQL syntax|ER_PARSE_ERROR|SELECT\s/i);
  }
  const [tables] = await pool.execute(
    `SELECT
       (SELECT COUNT(*) FROM fards) AS fards,
       (SELECT COUNT(*) FROM payments) AS payments`
  );
  assert.ok(Number(tables[0].fards) >= 0);
  assert.ok(Number(tables[0].payments) >= 0);
});

test('SEC5-07 foreign Origin is rejected for challan and payment callback', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const foreignOrigin = {
    ...citizen.headers,
    'Content-Type': 'application/json',
    Origin: 'https://evil-site.example',
  };
  const [before] = await pool.execute('SELECT COUNT(*) AS count FROM payments');
  const blockedChallan = await requestJson('/api/fards/challan', {
    method: 'POST',
    headers: foreignOrigin,
    body: JSON.stringify({ land_record_id: fixture.id, purpose: 'Personal Record' }),
  });
  assert.equal(blockedChallan.response.status, 403);
  const [afterChallan] = await pool.execute('SELECT COUNT(*) AS count FROM payments');
  assert.equal(Number(afterChallan[0].count), Number(before[0].count));

  const validChallan = await generateChallan(citizen, fixture.id, 'Personal Record');
  assert.equal(validChallan.response.status, 201, JSON.stringify(validChallan.body));
  const blockedCallback = await requestJson('/api/fards/1bill-callback', {
    method: 'POST',
    headers: foreignOrigin,
    body: JSON.stringify({ psid: validChallan.body.challan.psid, channel: 'JazzCash' }),
  });
  assert.equal(blockedCallback.response.status, 403);
  const [paymentRows] = await pool.execute(
    'SELECT status FROM payments WHERE id = ?',
    [validChallan.body.challan.payment_id]
  );
  assert.equal(paymentRows[0].status, 'UNPAID');
});

test('SEC5-08 private download headers, logout invalidation, and BFCache guard', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const challan = await generateChallan(citizen, fixture.id, 'Personal Record');
  const issued = await completePayment(citizen, challan.body.challan.psid, 'JazzCash');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  trackFardFile(issued.body.fard.doc_id);
  const download = await fetch(
    `${baseUrl}/api/fards/${encodeURIComponent(issued.body.fard.doc_id)}/download`,
    { headers: citizen.headers }
  );
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-type') || '', /application\/pdf/);
  assert.match(download.headers.get('cache-control') || '', /no-store/);
  assert.equal(Buffer.from(await download.arrayBuffer()).subarray(0, 5).toString('ascii'), '%PDF-');

  const logout = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: citizen.headers,
  });
  assert.equal(logout.status, 200);
  const afterLogout = await requestJson('/api/fards/my', { headers: citizen.headers });
  assert.equal(afterLogout.response.status, 401);

  const fardHtml = fs.readFileSync(path.join(root, 'public', 'fard.html'), 'utf8');
  const fardJs = fs.readFileSync(path.join(root, 'public', 'js', 'fard.js'), 'utf8');
  assert.match(fardHtml, /id="logoutBtn"/);
  assert.match(fardJs, /window\.addEventListener\('pageshow', loadPage\)/);
  assert.match(fardJs, /fetch\('\/api\/auth\/logout',\s*\{\s*method:\s*'POST'/);
  assert.match(fardJs, /window\.location\.replace\('\/login\.html'\)/);
});

test('AF5-01 Sale Fard challans are blocked for every flagged parcel state', async () => {
  const citizen = await login(demoCitizens.landowner);
  const cases = [
    { name: 'disputed', flags: { isDisputed: 1 } },
    { name: 'mortgaged', flags: { isMortgaged: 1 } },
    { name: 'inactive', flags: { status: 'Locked' } },
  ];
  for (const item of cases) {
    const fixture = await createParcelFixture({
      ownerCnic: demoCitizens.landowner.cnic,
      ownerName: 'Ayesha Khan',
      ...item.flags,
    });
    const response = await generateChallan(citizen, fixture.id, 'Sale / Registry');
    assert.equal(response.response.status, 400, item.name);
    assert.match(response.body.message, /blocked|disputed|mortgaged|active/i);
    const [payments] = await pool.execute(
      'SELECT COUNT(*) AS count FROM payments WHERE land_record_id = ?',
      [fixture.id]
    );
    assert.equal(Number(payments[0].count), 0);
  }
  const fardJs = fs.readFileSync(path.join(root, 'public', 'js', 'fard.js'), 'utf8');
  assert.match(fardJs, /purpose === 'Sale \/ Registry'[\s\S]*?is_disputed/);
  assert.match(fardJs, /antiFraud\.textContent = blocked/);
  assert.match(fardJs, /Sale \/ Registry blocked: this parcel is disputed, mortgaged, or locked\./);
});

test('AF5-02 parcel flags added after challan reject payment and roll back cleanly', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const directory = path.join(root, 'storage', 'fards');
  const filesBefore = new Set(fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((name) => name.endsWith('.pdf'))
    : []);
  const challan = await generateChallan(citizen, fixture.id, 'Sale / Registry');
  assert.equal(challan.response.status, 201, JSON.stringify(challan.body));
  await pool.execute('UPDATE land_records SET is_disputed = 1 WHERE id = ?', [fixture.id]);

  let callback;
  try {
    callback = await completePayment(citizen, challan.body.challan.psid, 'JazzCash');
  } finally {
    await pool.execute('UPDATE land_records SET is_disputed = 0 WHERE id = ?', [fixture.id]);
  }
  assert.equal(callback.response.status, 400);
  assert.match(callback.body.message, /rejected.*flagged\/locked/i);
  const [payments] = await pool.execute(
    'SELECT status FROM payments WHERE id = ?',
    [challan.body.challan.payment_id]
  );
  assert.equal(payments[0].status, 'UNPAID');
  const [fards] = await pool.execute(
    'SELECT COUNT(*) AS count FROM fards WHERE payment_id = ?',
    [challan.body.challan.payment_id]
  );
  assert.equal(Number(fards[0].count), 0);
  const filesAfter = new Set(fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((name) => name.endsWith('.pdf'))
    : []);
  assert.deepEqual([...filesAfter].sort(), [...filesBefore].sort());
});

test('AF5-03 Sale Fard is live-revoked in verify API and My Fards UI', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const challan = await generateChallan(citizen, fixture.id, 'Sale / Registry');
  const issued = await completePayment(citizen, challan.body.challan.psid, 'JazzCash');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  trackFardFile(issued.body.fard.doc_id);
  const initial = await requestJson(`/api/verify/${encodeURIComponent(issued.body.fard.doc_id)}`);
  assert.equal(initial.body.status, 'Verified');

  try {
    await pool.execute('UPDATE land_records SET is_disputed = 1 WHERE id = ?', [fixture.id]);
    const revoked = await requestJson(`/api/verify/${encodeURIComponent(issued.body.fard.doc_id)}`);
    assert.equal(revoked.response.status, 200);
    assert.equal(revoked.body.status, 'Revoked');
    assert.match(revoked.body.revocation_reason, /Do NOT proceed with sale or registry/i);
    const mine = await requestJson('/api/fards/my', { headers: citizen.headers });
    const record = mine.body.issued_fards.find((item) => item.doc_id === issued.body.fard.doc_id);
    assert.ok(record);
    assert.equal(record.status, 'Revoked');
  } finally {
    await pool.execute('UPDATE land_records SET is_disputed = 0 WHERE id = ?', [fixture.id]);
  }

  const verifyJs = fs.readFileSync(path.join(root, 'public', 'js', 'verify.js'), 'utf8');
  const style = fs.readFileSync(path.join(root, 'public', 'css', 'style.css'), 'utf8');
  assert.match(verifyJs, /data\.status === 'Revoked' \? 'badge-revoked'/);
  assert.match(verifyJs, /revokedWarning\.textContent = data\.status === 'Revoked' \? data\.revocation_reason/);
  assert.match(style, /\.badge-revoked\s*\{[^}]*background:\s*#A50000/is);
  assert.match(fs.readFileSync(path.join(root, 'public', 'verify.html'), 'utf8'), /id="revoked-warning"/);
});

test('AF5-04 non-Sale Fards stay Verified but show a live parcel alert', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const challan = await generateChallan(citizen, fixture.id, 'Personal Record');
  const issued = await completePayment(citizen, challan.body.challan.psid, 'Easypaisa');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  trackFardFile(issued.body.fard.doc_id);

  try {
    await pool.execute('UPDATE land_records SET is_mortgaged = 1 WHERE id = ?', [fixture.id]);
    const verify = await requestJson(`/api/verify/${encodeURIComponent(issued.body.fard.doc_id)}`);
    assert.equal(verify.body.status, 'Verified');
    assert.equal(verify.body.parcel_flagged_warning, true);

    const verifyJs = fs.readFileSync(path.join(root, 'public', 'js', 'verify.js'), 'utf8');
    const verifyHtml = fs.readFileSync(path.join(root, 'public', 'verify.html'), 'utf8');
    assert.match(verifyJs, /parcelLiveWarning\.hidden = !data\.parcel_flagged_warning/);
    assert.match(verifyJs, /Live parcel alert:/);
    assert.match(verifyHtml, /id="parcel-live-warning"/);
  } finally {
    await pool.execute('UPDATE land_records SET is_mortgaged = 0 WHERE id = ?', [fixture.id]);
  }
});

test('AF5-05 appending one byte blocks download and logs integrity failure', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const challan = await generateChallan(citizen, fixture.id, 'Personal Record');
  const issued = await completePayment(citizen, challan.body.challan.psid, 'JazzCash');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  const filePath = trackFardFile(issued.body.fard.doc_id);
  const original = fs.readFileSync(filePath);
  let tampered;
  try {
    fs.appendFileSync(filePath, Buffer.from([0x01]));
    tampered = await requestJson(
      `/api/fards/${encodeURIComponent(issued.body.fard.doc_id)}/download`,
      { headers: citizen.headers }
    );
  } finally {
    fs.writeFileSync(filePath, original);
  }
  assert.equal(tampered.response.status, 500);
  assert.match(tampered.body.message, /Security alert.*integrity/i);
  const [audit] = await pool.execute(
    `SELECT action, entity, entity_id, ip_address, created_at
     FROM audit_logs
     WHERE action = 'fard.integrity_failure' AND entity_id = ?
     ORDER BY id DESC LIMIT 1`,
    [issued.body.fard.doc_id]
  );
  assert.equal(audit[0].action, 'fard.integrity_failure');
  assert.ok(audit[0].entity);
  assert.ok(audit[0].ip_address);
  assert.ok(new Date(audit[0].created_at).getTime() > 0);
});

test('AF5-06 Web Crypto accepts exact PDF bytes and rejects a one-byte edit', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const challan = await generateChallan(citizen, fixture.id, 'Personal Record');
  const issued = await completePayment(citizen, challan.body.challan.psid, 'NBP Counter');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  trackFardFile(issued.body.fard.doc_id);
  const response = await fetch(
    `${baseUrl}/api/fards/${encodeURIComponent(issued.body.fard.doc_id)}/download`,
    { headers: citizen.headers }
  );
  assert.equal(response.status, 200);
  const fileBytes = await response.arrayBuffer();
  const hashBytes = async (bytes) => Array.from(
    new Uint8Array(await webcrypto.subtle.digest('SHA-256', bytes)),
    (byte) => byte.toString(16).padStart(2, '0')
  ).join('');
  assert.equal(await hashBytes(fileBytes), issued.body.fard.sha256_hash);
  const modified = Uint8Array.from(new Uint8Array(fileBytes));
  modified[modified.length - 1] ^= 1;
  assert.notEqual(await hashBytes(modified), issued.body.fard.sha256_hash);

  const verifyJs = fs.readFileSync(path.join(root, 'public', 'js', 'verify.js'), 'utf8');
  const verifyHtml = fs.readFileSync(path.join(root, 'public', 'verify.html'), 'utf8');
  assert.match(verifyJs, /window\.crypto\.subtle\.digest\('SHA-256', fileBytes\)/);
  assert.match(verifyJs, /fingerprint === officialHash/);
  assert.match(verifyJs, /hash-match/);
  assert.match(verifyJs, /hash-mismatch/);
  assert.match(verifyHtml, /id="document-file"/);
});

test('AF5-07 public verification masks CNIC and audit trail records all required events', async () => {
  const officer = await login({
    cnic: '1730612345676',
    password: 'Password123',
    role: 'Tehsildar',
  });
  const fixture = await createParcelFixture({
    ownerCnic: '1330212345671',
    ownerName: 'QA Privacy Owner',
  });
  const challan = await generateChallan(officer, fixture.id, 'Personal Record');
  assert.equal(challan.response.status, 201, JSON.stringify(challan.body));
  const issued = await completePayment(officer, challan.body.challan.psid, 'JazzCash');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  const filePath = trackFardFile(issued.body.fard.doc_id);
  const verify = await requestJson(`/api/verify/${encodeURIComponent(issued.body.fard.doc_id)}`);
  assert.equal(verify.response.status, 200);
  const rawJson = JSON.stringify(verify.body);
  assert.ok(rawJson.includes('13302-*******-1'));
  assert.ok(!rawJson.includes(fixture.ownerCnic));
  assert.ok(verify.body.owners.every((owner) => !/^\d{13}$/.test(owner.owner_cnic)));

  const original = fs.readFileSync(filePath);
  let integrityResponse;
  try {
    fs.appendFileSync(filePath, Buffer.from([0x01]));
    integrityResponse = await requestJson(
      `/api/fards/${encodeURIComponent(issued.body.fard.doc_id)}/download`,
      { headers: officer.headers }
    );
  } finally {
    fs.writeFileSync(filePath, original);
  }
  assert.equal(integrityResponse.response.status, 500);

  const [auditRows] = await pool.execute(
    `SELECT action, entity, entity_id, ip_address, created_at
     FROM audit_logs
     WHERE (action IN ('payment.challan_generated', 'payment.completed') AND entity_id = ?)
        OR (action = 'fard.issued' AND entity_id = ?)
        OR (action IN ('document.verified', 'fard.integrity_failure') AND entity_id = ?)`,
    [
      String(challan.body.challan.payment_id),
      String(issued.body.fard.id),
      issued.body.fard.doc_id,
    ]
  );
  const actions = new Set(auditRows.map((row) => row.action));
  for (const action of [
    'payment.challan_generated',
    'payment.completed',
    'fard.issued',
    'document.verified',
    'fard.integrity_failure',
  ]) assert.ok(actions.has(action), `${action} audit entry should exist`);
  for (const row of auditRows) {
    assert.ok(row.entity);
    assert.ok(row.ip_address);
    assert.ok(new Date(row.created_at).getTime() > 0);
  }
});

test('REL5-01 malformed and extreme Fard inputs return controlled JSON errors', async () => {
  const officer = await login({
    cnic: '1730412345674',
    password: 'Password123',
    role: 'Counter Officer',
  });
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const cases = [
    { land_record_id: 'abc', purpose: 'Personal Record', status: 400 },
    { land_record_id: -1, purpose: 'Personal Record', status: 400 },
    { land_record_id: 999999, purpose: 'Personal Record', status: 404 },
    { land_record_id: fixture.id, purpose: 'InvalidPurpose', status: 400 },
  ];
  for (const item of cases) {
    const response = await requestJson('/api/fards/challan', {
      method: 'POST',
      headers: { ...officer.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        land_record_id: item.land_record_id,
        purpose: item.purpose,
      }),
    });
    assert.equal(response.response.status, item.status, JSON.stringify(response.body));
    assert.match(response.response.headers.get('content-type') || '', /application\/json/);
  }
  const randomId = randomBytes(250).toString('hex');
  const verify = await requestJson(`/api/verify/${randomId}`);
  assert.equal(verify.response.status, 404);
  assert.match(verify.response.headers.get('content-type') || '', /application\/json/);
  assert.equal(verify.body.status, 'Not Found');
});

test('REL5-02 missing private PDF returns a security response and integrity audit', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const challan = await generateChallan(citizen, fixture.id, 'Personal Record');
  const issued = await completePayment(citizen, challan.body.challan.psid, 'JazzCash');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  const filePath = trackFardFile(issued.body.fard.doc_id);
  assert.ok(fs.existsSync(filePath));
  fs.unlinkSync(filePath);

  const missing = await requestJson(
    `/api/fards/${encodeURIComponent(issued.body.fard.doc_id)}/download`,
    { headers: citizen.headers }
  );
  assert.equal(missing.response.status, 500);
  assert.match(missing.body.message, /Security alert.*missing/i);
  const health = await requestJson('/health');
  assert.equal(health.response.status, 200);
  const [audit] = await pool.execute(
    `SELECT action, entity, entity_id, ip_address, created_at
     FROM audit_logs
     WHERE action = 'fard.integrity_failure' AND entity_id = ?
     ORDER BY id DESC LIMIT 1`,
    [issued.body.fard.doc_id]
  );
  assert.equal(audit[0].action, 'fard.integrity_failure');
  assert.ok(audit[0].entity);
  assert.ok(audit[0].ip_address);
  assert.ok(new Date(audit[0].created_at).getTime() > 0);
});

test('REL5-03 expired Fards are detected live by public verify and My Fards', async () => {
  const citizen = await login(demoCitizens.landowner);
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const challan = await generateChallan(citizen, fixture.id, 'Personal Record');
  const issued = await completePayment(citizen, challan.body.challan.psid, 'JazzCash');
  assert.equal(issued.response.status, 201, JSON.stringify(issued.body));
  trackFardFile(issued.body.fard.doc_id);
  const [original] = await pool.execute(
    'SELECT valid_until FROM fards WHERE id = ?',
    [issued.body.fard.id]
  );

  try {
    await pool.execute(
      'UPDATE fards SET valid_until = DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE id = ?',
      [issued.body.fard.id]
    );
    const verify = await requestJson(`/api/verify/${encodeURIComponent(issued.body.fard.doc_id)}`);
    assert.equal(verify.response.status, 200);
    assert.equal(verify.body.status, 'Expired');
    const mine = await requestJson('/api/fards/my', { headers: citizen.headers });
    const record = mine.body.issued_fards.find((item) => item.doc_id === issued.body.fard.doc_id);
    assert.ok(record);
    assert.equal(record.status, 'Expired');
  } finally {
    await pool.execute(
      'UPDATE fards SET valid_until = ? WHERE id = ?',
      [original[0].valid_until, issued.body.fard.id]
    );
  }
});

test('REL5-05 concurrent Citizen, Admin, and public sessions stay isolated', async () => {
  const citizen = await login(demoCitizens.landowner);
  const admin = await login({
    cnic: '1730812345678',
    password: 'Password123',
    role: 'Admin',
  });
  const fixture = await createParcelFixture({
    ownerCnic: demoCitizens.landowner.cnic,
    ownerName: 'Ayesha Khan',
  });
  const challan = await generateChallan(citizen, fixture.id, 'Personal Record');
  assert.equal(challan.response.status, 201, JSON.stringify(challan.body));
  const payment = await completePayment(citizen, challan.body.challan.psid, 'JazzCash');
  assert.equal(payment.response.status, 201, JSON.stringify(payment.body));
  trackFardFile(payment.body.fard.doc_id);

  const [citizenDuringView, adminDuringView, publicDuringView] = await Promise.all([
    requestJson('/api/fards/my', { headers: citizen.headers }),
    requestJson('/api/fards/my', { headers: admin.headers }),
    requestJson(`/api/verify/${encodeURIComponent(payment.body.fard.doc_id)}`),
  ]);
  assert.equal(citizenDuringView.response.status, 200);
  assert.equal(adminDuringView.response.status, 200);
  assert.ok(citizenDuringView.body.issued_fards.some((item) =>
    item.doc_id === payment.body.fard.doc_id
  ));
  assert.ok(adminDuringView.body.issued_fards.some((item) =>
    item.doc_id === payment.body.fard.doc_id
  ));
  assert.equal(publicDuringView.response.status, 200);
  assert.equal(publicDuringView.body.status, 'Verified');

  const [citizenAfter, adminAfter, publicAfter, citizenIdentity, adminIdentity] = await Promise.all([
    requestJson('/api/fards/my', { headers: citizen.headers }),
    requestJson('/api/fards/my', { headers: admin.headers }),
    requestJson(`/api/verify/${encodeURIComponent(payment.body.fard.doc_id)}`),
    requestJson('/api/auth/me', { headers: citizen.headers }),
    requestJson('/api/auth/me', { headers: admin.headers }),
  ]);
  assert.equal(citizenAfter.response.status, 200);
  assert.equal(adminAfter.response.status, 200);
  assert.ok(citizenAfter.body.issued_fards.some((item) =>
    item.doc_id === payment.body.fard.doc_id
  ));
  assert.ok(adminAfter.body.issued_fards.some((item) =>
    item.doc_id === payment.body.fard.doc_id
  ));
  assert.equal(publicAfter.response.status, 200);
  assert.equal(publicAfter.body.status, 'Verified');
  assert.equal(citizenIdentity.body.user.role, 'Citizen');
  assert.equal(citizenIdentity.body.user.cnic, demoCitizens.landowner.cnic);
  assert.equal(adminIdentity.body.user.role, 'Admin');
  assert.equal(adminIdentity.body.user.cnic, admin.user.cnic);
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

test('REL5-04 database setup is idempotent and recreates every Fard table', async () => {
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

  const expectedTables = [
    'audit_logs',
    'districts',
    'fards',
    'land_records',
    'mozas',
    'otp_codes',
    'ownership_history',
    'payments',
    'provinces',
    'roles',
    'tehsils',
    'trusted_contacts',
    'users',
  ];
  const [tableRows] = await pool.query('SHOW TABLES');
  const actualTables = tableRows.map((row) => Object.values(row)[0]).sort();
  assert.deepEqual(actualTables, expectedTables);
  const [counts] = await pool.execute(
    `SELECT
       (SELECT COUNT(*) FROM users) AS users,
       (SELECT COUNT(*) FROM land_records) AS land_records,
       (SELECT COUNT(*) FROM fards) AS fards,
       (SELECT COUNT(*) FROM payments) AS payments`
  );
  assert.equal(Number(counts[0].users), 8);
  assert.equal(Number(counts[0].land_records), 25);
  assert.equal(Number(counts[0].fards), 0);
  assert.equal(Number(counts[0].payments), 0);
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
  await stopServer(appProcess);
  const restarted = await startServer();
  appProcess = restarted.child;
  baseUrl = restarted.url;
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
