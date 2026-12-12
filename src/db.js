const { Pool, Client, types } = require('pg');
const crypto = require('crypto');

// Return BIGINT (OID 20) as JS Number so timestamps & COUNT(*) behave like SQLite integers
types.setTypeParser(20, (val) => (val === null ? null : Number(val)));

let pool = null;

function getPool() {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL ortam değişkeni tanımlı değil.');
  }
  pool = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  });
  pool.on('error', (err) => {
    console.error('PostgreSQL pool hatası:', err);
  });
  return pool;
}

async function query(text, params = []) {
  return getPool().query(text, params);
}

/**
 * Initialize schema using direct connection (DATABASE_URL_UNPOOLED) when available,
 * falling back to DATABASE_URL.
 */
async function initDb() {
  const migrationUrl = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  if (!migrationUrl) {
    throw new Error('DATABASE_URL ortam değişkeni tanımlı değil.');
  }

  const client = new Client({
    connectionString: migrationUrl,
    connectionTimeoutMillis: 15000
  });
  await client.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        is_verified INTEGER NOT NULL DEFAULT 0,
        is_disabled INTEGER NOT NULL DEFAULT 0,
        verification_code TEXT,
        verification_expires_at BIGINT,
        reset_token TEXT,
        reset_expires_at BIGINT,
        created_at BIGINT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (LOWER(email));

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at BIGINT NOT NULL,
        created_at BIGINT NOT NULL,
        impersonator_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

      CREATE TABLE IF NOT EXISTS boards (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        operator_token TEXT NOT NULL,
        state_json TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_boards_user ON boards(user_id);
      CREATE INDEX IF NOT EXISTS idx_boards_operator ON boards(operator_token);

      CREATE TABLE IF NOT EXISTS logos (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        short_name TEXT,
        url TEXT NOT NULL,
        color TEXT,
        color2 TEXT,
        text_color TEXT,
        filename TEXT,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_logos_user ON logos(user_id);
    `);

    // Ensure any legacy boards without operator_token get one
    const missing = await client.query(
      "SELECT id FROM boards WHERE operator_token IS NULL OR operator_token = ''"
    );
    for (const row of missing.rows) {
      const code = crypto.randomBytes(3).toString('hex').slice(0, 4);
      await client.query('UPDATE boards SET operator_token = $1 WHERE id = $2', [code, row.id]);
    }
  } finally {
    await client.end();
  }

  // Warm up app pool
  await getPool().query('SELECT 1');
}

async function pingDb() {
  await query('SELECT 1');
  return true;
}

async function closeDb() {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end();
  }
}

// --- Users DB Functions ---
async function createUser({ id, email, passwordHash, salt, verificationCode, verificationExpiresAt }) {
  await query(
    `INSERT INTO users (id, email, password_hash, salt, is_verified, verification_code, verification_expires_at, created_at)
     VALUES ($1, $2, $3, $4, 0, $5, $6, $7)`,
    [id, email.toLowerCase().trim(), passwordHash, salt, verificationCode, verificationExpiresAt, Date.now()]
  );
  return getUserById(id);
}

async function getUserById(id) {
  const res = await query('SELECT * FROM users WHERE id = $1', [id]);
  return res.rows[0] || null;
}

async function getUserByEmail(email) {
  const res = await query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email.toLowerCase().trim()]);
  return res.rows[0] || null;
}

async function getUserCount() {
  const res = await query('SELECT COUNT(*) AS count FROM users');
  return res.rows[0] ? res.rows[0].count : 0;
}

async function verifyUser(id) {
  await query(
    `UPDATE users
     SET is_verified = 1, verification_code = NULL, verification_expires_at = NULL
     WHERE id = $1`,
    [id]
  );
  return getUserById(id);
}

async function updateVerificationCode(id, code, expiresAt) {
  await query(
    `UPDATE users
     SET verification_code = $1, verification_expires_at = $2
     WHERE id = $3`,
    [code, expiresAt, id]
  );
}

// --- Sessions DB Functions ---
async function createSession(userId, daysValid = 30, impersonatorId = null) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const expiresAt = now + Math.round(daysValid * 24 * 60 * 60 * 1000);
  await query(
    `INSERT INTO sessions (token, user_id, expires_at, created_at, impersonator_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [token, userId, expiresAt, now, impersonatorId]
  );
  return { token, expiresAt };
}

async function getSessionUser(token) {
  if (!token) return null;
  const res = await query(
    `SELECT u.id, u.email, u.is_verified, u.created_at, s.impersonator_id,
      (SELECT a.email FROM users a WHERE a.id = s.impersonator_id) AS impersonator_email
     FROM sessions s
     JOIN users u ON s.user_id = u.id
     WHERE s.token = $1 AND s.expires_at > $2 AND COALESCE(u.is_disabled, 0) = 0`,
    [token, Date.now()]
  );
  return res.rows[0] || null;
}

async function deleteSession(token) {
  await query('DELETE FROM sessions WHERE token = $1', [token]);
}

async function cleanExpiredSessions() {
  await query('DELETE FROM sessions WHERE expires_at <= $1', [Date.now()]);
}

// --- Admin: User Management ---
async function listUsersWithStats() {
  const now = Date.now();
  const res = await query(
    `SELECT u.id, u.email, u.is_verified, COALESCE(u.is_disabled, 0) AS is_disabled, u.created_at,
      (SELECT COUNT(*) FROM boards b WHERE b.user_id = u.id) AS board_count,
      (SELECT COUNT(*) FROM logos l WHERE l.user_id = u.id AND l.is_default = 0) AS team_count,
      (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > $1 AND s.impersonator_id IS NULL) AS session_count,
      (SELECT MAX(s.created_at) FROM sessions s WHERE s.user_id = u.id AND s.impersonator_id IS NULL) AS last_login_at
     FROM users u
     ORDER BY u.created_at DESC`,
    [now]
  );
  return res.rows;
}

async function setUserVerified(id, verified) {
  await query(
    'UPDATE users SET is_verified = $1, verification_code = NULL, verification_expires_at = NULL WHERE id = $2',
    [verified ? 1 : 0, id]
  );
}

async function setUserDisabled(id, disabled) {
  await query('UPDATE users SET is_disabled = $1 WHERE id = $2', [disabled ? 1 : 0, id]);
  if (disabled) await deleteUserSessions(id);
}

async function setUserPassword(id, passwordHash, salt) {
  await query('UPDATE users SET password_hash = $1, salt = $2 WHERE id = $3', [passwordHash, salt, id]);
}

async function deleteUserSessions(id) {
  await query('DELETE FROM sessions WHERE user_id = $1', [id]);
}

async function transferBoardsInDb(boardIds, toUserId) {
  const client = await getPool().connect();
  let moved = 0;
  try {
    await client.query('BEGIN');
    for (const id of boardIds) {
      const sel = await client.query('SELECT state_json FROM boards WHERE id = $1', [id]);
      const row = sel.rows[0];
      if (!row) continue;
      let state;
      try { state = JSON.parse(row.state_json); } catch (e) { state = {}; }
      state.userId = toUserId;
      await client.query(
        'UPDATE boards SET user_id = $1, state_json = $2, updated_at = $3 WHERE id = $4',
        [toUserId, JSON.stringify(state), Date.now(), id]
      );
      moved++;
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  return moved;
}

async function deleteUserCascade(id) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM sessions WHERE user_id = $1', [id]);
    await client.query('DELETE FROM boards WHERE user_id = $1', [id]);
    await client.query('DELETE FROM logos WHERE user_id = $1 AND is_default = 0', [id]);
    await client.query('UPDATE logos SET user_id = NULL WHERE user_id = $1', [id]);
    await client.query('DELETE FROM users WHERE id = $1', [id]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// --- Boards DB Functions ---
async function saveBoardToDb(board) {
  const existingRes = await query('SELECT id, operator_token, user_id FROM boards WHERE id = $1', [board.id]);
  const existing = existingRes.rows[0];
  const now = Date.now();

  if (!board.operatorToken) {
    board.operatorToken = (existing && existing.operator_token)
      ? existing.operator_token
      : crypto.randomBytes(3).toString('hex').slice(0, 4);
  }
  const stateJson = JSON.stringify(board);
  const name = board.title || board.id;

  if (existing) {
    await query(
      `UPDATE boards
       SET name = $1, user_id = COALESCE($2, user_id), operator_token = $3, state_json = $4, updated_at = $5
       WHERE id = $6`,
      [name, board.userId || null, board.operatorToken, stateJson, now, board.id]
    );
  } else {
    const opToken = board.operatorToken || crypto.randomBytes(3).toString('hex').slice(0, 4);
    board.operatorToken = opToken;
    await query(
      `INSERT INTO boards (id, user_id, name, operator_token, state_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         user_id = COALESCE(EXCLUDED.user_id, boards.user_id),
         operator_token = EXCLUDED.operator_token,
         state_json = EXCLUDED.state_json,
         updated_at = EXCLUDED.updated_at`,
      [board.id, board.userId || null, name, opToken, JSON.stringify(board), board.createdAt || now, now]
    );
  }
}

function hydrateBoardRow(row) {
  if (!row) return null;
  try {
    const board = JSON.parse(row.state_json);
    board.id = row.id;
    board.userId = row.user_id;
    board.operatorToken = row.operator_token;
    return board;
  } catch (e) {
    return null;
  }
}

async function getBoardFromDb(id) {
  if (!id) return null;
  const clean = String(id).trim().toLowerCase();
  const res = await query(
    'SELECT * FROM boards WHERE LOWER(id) = $1 OR LOWER(operator_token) = $1 LIMIT 1',
    [clean]
  );
  return hydrateBoardRow(res.rows[0]);
}

async function getBoardByOperatorToken(token) {
  if (!token) return null;
  const clean = String(token).trim().toLowerCase();
  const res = await query(
    'SELECT * FROM boards WHERE LOWER(operator_token) = $1 OR LOWER(id) = $1 LIMIT 1',
    [clean]
  );
  return hydrateBoardRow(res.rows[0]);
}

async function getBoardsByUser(userId) {
  const res = await query(
    'SELECT id, user_id, name, operator_token, state_json, created_at, updated_at FROM boards WHERE user_id = $1 ORDER BY created_at DESC',
    [userId]
  );
  return res.rows.map((r) => {
    try {
      const parsed = JSON.parse(r.state_json);
      return {
        id: r.id,
        name: r.name,
        operatorToken: r.operator_token,
        title: parsed.title,
        subtitle: parsed.subtitle,
        teamA: parsed.teamA,
        teamB: parsed.teamB,
        currentSet: parsed.currentSet,
        status: parsed.status,
        rules: parsed.rules,
        createdAt: r.created_at || (parsed && parsed.createdAt) || 0,
        updatedAt: r.updated_at || (parsed && parsed.updatedAt) || 0
      };
    } catch (e) {
      return {
        id: r.id,
        name: r.name,
        operatorToken: r.operator_token,
        createdAt: r.created_at || 0,
        updatedAt: r.updated_at || 0
      };
    }
  });
}

async function deleteBoardFromDb(id, userId) {
  await query('DELETE FROM boards WHERE id = $1 AND user_id = $2', [id, userId]);
}

async function renameBoardInDb(oldId, newId, userId) {
  const sel = await query('SELECT state_json FROM boards WHERE id = $1 AND user_id = $2', [oldId, userId]);
  const row = sel.rows[0];
  if (!row) return false;
  let state;
  try { state = JSON.parse(row.state_json); } catch (e) { state = {}; }
  state.id = newId;
  await query(
    'UPDATE boards SET id = $1, state_json = $2, updated_at = $3 WHERE id = $4 AND user_id = $5',
    [newId, JSON.stringify(state), Date.now(), oldId, userId]
  );
  return true;
}

async function findBoardUsingCode(code, excludeId = null) {
  const clean = String(code).trim().toLowerCase();
  const res = await query(
    'SELECT id FROM boards WHERE (LOWER(id) = $1 OR LOWER(operator_token) = $1) AND LOWER(id) != $2 LIMIT 1',
    [clean, String(excludeId || '').toLowerCase()]
  );
  return res.rows[0] ? res.rows[0].id : null;
}

async function getAllBoardsFromDb() {
  const res = await query('SELECT * FROM boards');
  return res.rows.map(hydrateBoardRow).filter(Boolean);
}

async function assignLegacyDataToUser(userId) {
  await query('UPDATE boards SET user_id = $1 WHERE user_id IS NULL', [userId]);
  await query('UPDATE logos SET user_id = $1 WHERE user_id IS NULL AND is_default = 0', [userId]);
}

// --- Teams & Logos DB Functions ---
function mapLogoRow(r) {
  return {
    id: r.id,
    userId: r.user_id,
    name: r.name,
    shortName: r.short_name || (r.name ? r.name.replace(/[^a-zA-Z0-9çÇğĞıİöÖşŞüÜ]/g, '').slice(0, 3).toUpperCase() : ''),
    logo: r.url || '',
    url: r.url || '',
    color: r.color || '#ffed00',
    color2: r.color2 || '#002d72',
    textColor: r.text_color || '#ffffff',
    filename: r.filename,
    isDefault: Boolean(r.is_default),
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

async function getLogoCount() {
  const res = await query('SELECT COUNT(*) AS cnt FROM logos');
  return res.rows[0] ? res.rows[0].cnt : 0;
}

async function getTeamsForUser(userId) {
  const res = await query(
    `SELECT * FROM logos
     WHERE user_id = $1 OR is_default = 1 OR user_id IS NULL
     ORDER BY created_at DESC`,
    [userId || '']
  );
  return res.rows.map(mapLogoRow);
}

async function getLogosForUser(userId) {
  return getTeamsForUser(userId);
}

async function saveTeamToDb({ id, userId, name, shortName, logo, color, color2, textColor, filename, isDefault = 0 }) {
  const now = Date.now();
  await query(
    `INSERT INTO logos (id, user_id, name, short_name, url, color, color2, text_color, filename, is_default, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      id,
      userId || null,
      name,
      shortName || '',
      logo || '',
      color || '#ffed00',
      color2 || '#002d72',
      textColor || '#ffffff',
      filename || null,
      isDefault ? 1 : 0,
      now,
      now
    ]
  );
}

async function saveLogoToDb({ id, userId, name, url, filename, isDefault = 0, shortName, color, color2, textColor }) {
  return saveTeamToDb({ id, userId, name, shortName, logo: url, color, color2, textColor, filename, isDefault });
}

async function updateTeamInDb(id, userId, { name, shortName, logo, color, color2, textColor, filename }) {
  const now = Date.now();
  const existing = await getTeamById(id);
  if (!existing) return;

  const newName = name !== undefined ? name : existing.name;
  const newShort = shortName !== undefined ? shortName : existing.shortName;
  const newLogo = logo !== undefined ? logo : existing.logo;
  const newColor = color !== undefined ? color : existing.color;
  const newColor2 = color2 !== undefined ? color2 : existing.color2;
  const newTextColor = textColor !== undefined ? textColor : existing.textColor;
  const newFilename = filename !== undefined ? filename : existing.filename;

  await query(
    `UPDATE logos
     SET name = $1,
         short_name = $2,
         url = $3,
         color = $4,
         color2 = $5,
         text_color = $6,
         filename = $7,
         updated_at = $8
     WHERE id = $9 AND (user_id = $10 OR is_default = 1 OR user_id IS NULL)`,
    [newName, newShort, newLogo, newColor, newColor2, newTextColor, newFilename, now, id, userId || '']
  );
}

async function updateLogoInDb(id, userId, { name, url, shortName, color, color2, textColor }) {
  return updateTeamInDb(id, userId, { name, logo: url, shortName, color, color2, textColor });
}

async function deleteTeamFromDb(id, userId) {
  await query(
    'DELETE FROM logos WHERE id = $1 AND (user_id = $2 OR is_default = 1 OR user_id IS NULL)',
    [id, userId || '']
  );
}

async function deleteLogoFromDb(id, userId) {
  return deleteTeamFromDb(id, userId);
}

async function getTeamById(id) {
  const res = await query('SELECT * FROM logos WHERE id = $1', [id]);
  const r = res.rows[0];
  return r ? mapLogoRow(r) : null;
}

async function getLogoById(id) {
  return getTeamById(id);
}

async function exportAllTablesForBackup() {
  const [usersRes, boardsRes, logosRes] = await Promise.all([
    query('SELECT id, email, is_verified, is_disabled, created_at FROM users ORDER BY created_at DESC'),
    query('SELECT id, user_id, name, operator_token, state_json, created_at, updated_at FROM boards ORDER BY created_at DESC'),
    query('SELECT * FROM logos ORDER BY created_at DESC')
  ]);
  return {
    users: usersRes.rows,
    boards: boardsRes.rows.map((r) => {
      let state = null;
      try { state = JSON.parse(r.state_json); } catch (e) {}
      return {
        id: r.id,
        userId: r.user_id,
        name: r.name,
        operatorToken: r.operator_token,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        state
      };
    }),
    logos: logosRes.rows.map(mapLogoRow)
  };
}

module.exports = {
  initDb,
  pingDb,
  closeDb,
  createUser,
  getUserById,
  getUserByEmail,
  getUserCount,
  verifyUser,
  updateVerificationCode,
  listUsersWithStats,
  setUserVerified,
  setUserDisabled,
  setUserPassword,
  deleteUserSessions,
  deleteUserCascade,
  transferBoardsInDb,
  createSession,
  getSessionUser,
  deleteSession,
  cleanExpiredSessions,
  saveBoardToDb,
  getBoardFromDb,
  getBoardByOperatorToken,
  getBoardsByUser,
  deleteBoardFromDb,
  renameBoardInDb,
  findBoardUsingCode,
  getAllBoardsFromDb,
  assignLegacyDataToUser,
  getLogoCount,
  getLogosForUser,
  saveLogoToDb,
  updateLogoInDb,
  deleteLogoFromDb,
  getLogoById,
  getTeamsForUser,
  saveTeamToDb,
  updateTeamInDb,
  deleteTeamFromDb,
  getTeamById,
  exportAllTablesForBackup
};
