require('dotenv').config();

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');

const databaseName = process.env.DB_NAME;
const connectionOptions = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASS,
  charset: 'utf8mb4',
};

const tableNames = [
  'fards',
  'payments',
  'audit_logs',
  'ownership_history',
  'land_records',
  'trusted_contacts',
  'otp_codes',
  'users',
  'mozas',
  'tehsils',
  'districts',
  'provinces',
  'roles',
];

function getIdentifier(value) {
  if (!/^[A-Za-z0-9_]+$/.test(value || '')) {
    throw new Error('DB_NAME must contain only letters, numbers, and underscores.');
  }

  return `\`${value}\``;
}

async function seedDemoData(connection) {
  const passwordHash = await bcrypt.hash('Password123', 10);
  const roleNames = [
    'Citizen',
    'Counter Officer',
    'Patwari',
    'Tehsildar',
    'Sub-Registrar',
    'Admin',
  ];

  for (const roleName of roleNames) {
    await connection.execute('INSERT INTO roles (name) VALUES (?)', [roleName]);
  }

  const [roleRows] = await connection.execute('SELECT id, name FROM roles');
  const roleIds = Object.fromEntries(roleRows.map((role) => [role.name, role.id]));

  const [provinceResult] = await connection.execute(
    'INSERT INTO provinces (name) VALUES (?)',
    ['Khyber Pakhtunkhwa']
  );
  const provinceId = provinceResult.insertId;

  const [haripurDistrictResult] = await connection.execute(
    'INSERT INTO districts (province_id, name) VALUES (?, ?)',
    [provinceId, 'Haripur']
  );
  const [abbottabadDistrictResult] = await connection.execute(
    'INSERT INTO districts (province_id, name) VALUES (?, ?)',
    [provinceId, 'Abbottabad']
  );

  const tehsilIds = {};
  for (const [districtId, tehsilName] of [
    [haripurDistrictResult.insertId, 'Haripur'],
    [haripurDistrictResult.insertId, 'Ghazi'],
    [abbottabadDistrictResult.insertId, 'Abbottabad'],
  ]) {
    const [result] = await connection.execute(
      'INSERT INTO tehsils (district_id, name) VALUES (?, ?)',
      [districtId, tehsilName]
    );
    tehsilIds[tehsilName] = result.insertId;
  }

  const mozaRows = [
    ['Khalabat', 'Haripur'],
    ['Panian', 'Haripur'],
    ['Sarai Saleh', 'Haripur'],
    ['Tarbela', 'Ghazi'],
    ['Nawanshehr', 'Abbottabad'],
    ['Jhangi', 'Abbottabad'],
  ];
  const mozaIds = [];
  for (const [mozaName, tehsilName] of mozaRows) {
    const [result] = await connection.execute(
      'INSERT INTO mozas (tehsil_id, name) VALUES (?, ?)',
      [tehsilIds[tehsilName], mozaName]
    );
    mozaIds.push(result.insertId);
  }

  const demoUsers = [
    {
      fullName: 'Ayesha Khan',
      cnic: '1730112345671',
      mobile: '03001234567',
      email: 'ayesha.citizen@example.test',
      role: 'Citizen',
    },
    {
      fullName: 'Imran Shah',
      cnic: '1730212345672',
      mobile: '03011234567',
      email: 'imran.citizen@example.test',
      role: 'Citizen',
    },
    {
      fullName: 'Sana Malik',
      cnic: '1730312345673',
      mobile: '03021234567',
      email: 'sana.citizen@example.test',
      role: 'Citizen',
    },
    {
      fullName: 'Hamid Ali',
      cnic: '1730412345674',
      mobile: '03031234567',
      email: 'hamid.counter@example.test',
      role: 'Counter Officer',
      tehsil: 'Haripur',
    },
    {
      fullName: 'Nadia Bibi',
      cnic: '1730512345675',
      mobile: '03041234567',
      email: 'nadia.patwari@example.test',
      role: 'Patwari',
      tehsil: 'Haripur',
    },
    {
      fullName: 'Rashid Ahmed',
      cnic: '1730612345676',
      mobile: '03051234567',
      email: 'rashid.tehsildar@example.test',
      role: 'Tehsildar',
      tehsil: 'Haripur',
    },
    {
      fullName: 'Farah Noor',
      cnic: '1730712345677',
      mobile: '03061234567',
      email: 'farah.subregistrar@example.test',
      role: 'Sub-Registrar',
      tehsil: 'Haripur',
    },
    {
      fullName: 'Zahid Khan',
      cnic: '1730812345678',
      mobile: '03071234567',
      email: 'zahid.admin@example.test',
      role: 'Admin',
    },
  ];

  for (const user of demoUsers) {
    await connection.execute(
      `INSERT INTO users
        (full_name, cnic, mobile, email, password_hash, role_id, tehsil_id, is_verified)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        user.fullName,
        user.cnic,
        user.mobile,
        user.email,
        passwordHash,
        roleIds[user.role],
        user.tehsil ? tehsilIds[user.tehsil] : null,
      ]
    );
  }

  const parcelSpecs = [
    [0, 1361.25], [1, 2722.50], [2, 5445.00], [3, 1361.25], [4, 2722.50],
    [5, 5445.00], [0, 2722.50], [1, 1361.25], [2, 5445.00], [3, 2722.50],
    [4, 1361.25], [5, 2722.50], [0, 5445.00], [1, 1361.25], [2, 2722.50],
    [3, 5445.00], [4, 2722.50], [5, 1361.25], [0, 2722.50], [1, 5445.00],
    [2, 1361.25], [3, 2722.50], [4, 5445.00], [5, 1361.25], [0, 5445.00],
  ];
  const landTypeByArea = {
    '1361.25': 'Residential',
    '2722.50': 'Residential',
    '5445.00': 'Agricultural',
  };
  const citizenOwners = demoUsers.slice(0, 3);

  for (let index = 0; index < parcelSpecs.length; index += 1) {
    const [mozaIndex, areaSqft] = parcelSpecs[index];
    const [landResult] = await connection.execute(
      `INSERT INTO land_records
        (moza_id, khewat_no, khatooni_no, khasra_no, area_sqft, land_type)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        mozaIds[mozaIndex],
        `KH-${String(index + 1).padStart(3, '0')}`,
        `KT-${String(index + 1).padStart(3, '0')}`,
        `KS-${String(index + 1).padStart(3, '0')}`,
        areaSqft,
        landTypeByArea[areaSqft.toFixed(2)],
      ]
    );

    const currentOwner = citizenOwners[index % citizenOwners.length];
    if (index < 5) {
      const previousOwner = citizenOwners[(index + 1) % citizenOwners.length];
      await connection.execute(
        `INSERT INTO ownership_history
          (land_record_id, owner_name, owner_cnic, from_date, to_date, remarks)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          landResult.insertId,
          previousOwner.fullName,
          previousOwner.cnic,
          '2018-01-01',
          '2022-12-31',
          'Previous registered owner',
        ]
      );
    }

    await connection.execute(
      `INSERT INTO ownership_history
        (land_record_id, owner_name, owner_cnic, from_date, to_date, remarks)
       VALUES (?, ?, ?, ?, NULL, ?)`,
      [
        landResult.insertId,
        currentOwner.fullName,
        currentOwner.cnic,
        index < 5 ? '2023-01-01' : '2020-01-01',
        'Current registered owner',
      ]
    );
  }

  await connection.execute(
    `INSERT INTO audit_logs (action, entity, entity_id, meta_json)
     VALUES (?, ?, ?, ?)`,
    ['system.seeded', 'database', databaseName, JSON.stringify({ demoRecords: 25 })]
  );

  return demoUsers;
}

async function setupDatabase() {
  const quotedDatabaseName = getIdentifier(databaseName);
  const connection = await mysql.createConnection(connectionOptions);

  try {
    await connection.query(
      `CREATE DATABASE IF NOT EXISTS ${quotedDatabaseName}
       CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
    await connection.query(`USE ${quotedDatabaseName}`);

    await connection.query('SET FOREIGN_KEY_CHECKS = 0');
    try {
      for (const tableName of tableNames) {
        await connection.query(`DROP TABLE IF EXISTS \`${tableName}\``);
      }
    } finally {
      await connection.query('SET FOREIGN_KEY_CHECKS = 1');
    }

    const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    for (const statement of schema.split(';').map((part) => part.trim()).filter(Boolean)) {
      await connection.query(statement);
    }

    await connection.beginTransaction();
    try {
      const demoUsers = await seedDemoData(connection);
      await connection.commit();

      console.log('Sahoolat Center demo database is ready.');
      console.table(
        demoUsers.map((user) => ({
          Role: user.role,
          Name: user.fullName,
          CNIC: user.cnic,
          Password: 'Password123',
        }))
      );
    } catch (error) {
      await connection.rollback();
      throw error;
    }
  } finally {
    await connection.end();
  }
}

setupDatabase().catch((error) => {
  console.error('Database setup failed:', error);
  process.exitCode = 1;
});
