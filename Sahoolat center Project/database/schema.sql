CREATE TABLE roles (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(50) NOT NULL UNIQUE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE provinces (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL UNIQUE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE districts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  province_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  UNIQUE KEY uq_districts_province_name (province_id, name),
  CONSTRAINT fk_districts_province
    FOREIGN KEY (province_id) REFERENCES provinces (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE tehsils (
  id INT AUTO_INCREMENT PRIMARY KEY,
  district_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  UNIQUE KEY uq_tehsils_district_name (district_id, name),
  CONSTRAINT fk_tehsils_district
    FOREIGN KEY (district_id) REFERENCES districts (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE mozas (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tehsil_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  UNIQUE KEY uq_mozas_tehsil_name (tehsil_id, name),
  CONSTRAINT fk_mozas_tehsil
    FOREIGN KEY (tehsil_id) REFERENCES tehsils (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  full_name VARCHAR(120) NOT NULL,
  cnic CHAR(13) NOT NULL UNIQUE,
  mobile VARCHAR(15) NOT NULL,
  email VARCHAR(120) NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role_id INT NOT NULL,
  tehsil_id INT NULL,
  is_verified TINYINT NOT NULL DEFAULT 0,
  failed_attempts INT NOT NULL DEFAULT 0,
  locked_until DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_users_role (role_id),
  KEY idx_users_tehsil (tehsil_id),
  CONSTRAINT fk_users_role
    FOREIGN KEY (role_id) REFERENCES roles (id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT fk_users_tehsil
    FOREIGN KEY (tehsil_id) REFERENCES tehsils (id)
    ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE otp_codes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  purpose VARCHAR(40) NOT NULL,
  otp_hash VARCHAR(255) NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_otp_codes_user (user_id),
  CONSTRAINT fk_otp_codes_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE trusted_contacts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  mobile VARCHAR(15) NOT NULL,
  email VARCHAR(120) NULL,
  is_verified TINYINT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_trusted_contacts_user (user_id),
  CONSTRAINT fk_trusted_contacts_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE land_records (
  id INT AUTO_INCREMENT PRIMARY KEY,
  moza_id INT NOT NULL,
  khewat_no VARCHAR(30) NOT NULL,
  khatooni_no VARCHAR(30) NOT NULL,
  khasra_no VARCHAR(30) NOT NULL,
  area_sqft DECIMAL(12,2) NOT NULL,
  land_type VARCHAR(50) NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'Active',
  is_mortgaged TINYINT NOT NULL DEFAULT 0,
  is_disputed TINYINT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_land_records_moza (moza_id),
  CONSTRAINT fk_land_records_moza
    FOREIGN KEY (moza_id) REFERENCES mozas (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE ownership_history (
  id INT AUTO_INCREMENT PRIMARY KEY,
  land_record_id INT NOT NULL,
  owner_name VARCHAR(120) NOT NULL,
  owner_cnic CHAR(13) NOT NULL,
  share_numerator INT NOT NULL DEFAULT 1,
  share_denominator INT NOT NULL DEFAULT 1,
  from_date DATE NOT NULL,
  to_date DATE NULL,
  remarks VARCHAR(255) NULL,
  KEY idx_ownership_history_land_record (land_record_id),
  CONSTRAINT fk_ownership_history_land_record
    FOREIGN KEY (land_record_id) REFERENCES land_records (id)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE audit_logs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NULL,
  action VARCHAR(100) NOT NULL,
  entity VARCHAR(100) NULL,
  entity_id VARCHAR(100) NULL,
  ip_address VARCHAR(45) NULL,
  meta_json JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_audit_logs_user (user_id),
  CONSTRAINT fk_audit_logs_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TRIGGER trg_audit_no_update
BEFORE UPDATE ON audit_logs
FOR EACH ROW
SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit_logs is insert-only';

CREATE TRIGGER trg_audit_no_delete
BEFORE DELETE ON audit_logs
FOR EACH ROW
SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit_logs is insert-only';

CREATE TABLE payments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  land_record_id INT NOT NULL,
  requester_user_id INT NOT NULL,
  requester_cnic CHAR(13) NOT NULL,
  purpose VARCHAR(30) NOT NULL,
  psid VARCHAR(20) NOT NULL UNIQUE,
  fee_amount DECIMAL(10,2) NOT NULL,
  treasury_head VARCHAR(160) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'UNPAID',
  payment_channel VARCHAR(40) NULL,
  bank_ref VARCHAR(40) NULL,
  paid_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_payments_land_record (land_record_id),
  KEY idx_payments_requester (requester_user_id),
  CONSTRAINT fk_payments_land_record
    FOREIGN KEY (land_record_id) REFERENCES land_records (id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT fk_payments_requester
    FOREIGN KEY (requester_user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE fards (
  id INT AUTO_INCREMENT PRIMARY KEY,
  land_record_id INT NOT NULL,
  payment_id INT NOT NULL UNIQUE,
  requester_user_id INT NOT NULL,
  doc_id VARCHAR(30) NOT NULL UNIQUE,
  purpose VARCHAR(30) NOT NULL,
  fee_amount DECIMAL(10,2) NOT NULL,
  treasury_head VARCHAR(160) NOT NULL,
  psid VARCHAR(20) NOT NULL,
  bank_ref VARCHAR(40) NOT NULL,
  payment_channel VARCHAR(40) NOT NULL,
  file_path VARCHAR(500) NOT NULL,
  sha256_hash CHAR(64) NOT NULL,
  issued_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  valid_until DATETIME NOT NULL,
  KEY idx_fards_land_record (land_record_id),
  KEY idx_fards_requester (requester_user_id),
  CONSTRAINT fk_fards_land_record
    FOREIGN KEY (land_record_id) REFERENCES land_records (id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT fk_fards_payment
    FOREIGN KEY (payment_id) REFERENCES payments (id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT fk_fards_requester
    FOREIGN KEY (requester_user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
