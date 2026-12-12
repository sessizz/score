const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const auth = require('./auth');
const store = require('./store');
const storage = require('./storage');

function toPublicUser(row) {
  return {
    id: row.id,
    email: row.email,
    isVerified: Boolean(row.is_verified),
    isDisabled: Boolean(row.is_disabled),
    isAdmin: auth.isAdmin(row),
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at || null,
    boardCount: row.board_count || 0,
    teamCount: row.team_count || 0,
    sessionCount: row.session_count || 0
  };
}

async function listUsers() {
  const rows = await db.listUsersWithStats();
  return rows.map(toPublicUser);
}

async function getUserDetail(id) {
  const user = await db.getUserById(id);
  if (!user) throw new Error('Kullanıcı bulunamadı.');
  const userBoards = await db.getBoardsByUser(id);
  const boards = userBoards.map((b) => ({
    id: b.id,
    title: b.title || b.name,
    teamA: b.teamA ? b.teamA.name : '',
    teamB: b.teamB ? b.teamB.name : '',
    updatedAt: b.updatedAt
  }));
  const allTeams = await db.getTeamsForUser(id);
  const userTeams = allTeams
    .filter((t) => t.userId === id && !t.isDefault)
    .map((t) => ({ id: t.id, name: t.name, shortName: t.shortName, logo: t.logo }));
  return { boards, teams: userTeams };
}

async function createUser({ email, password, isVerified = true }) {
  const cleanEmail = String(email || '').toLowerCase().trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) throw new Error('Geçerli bir e-posta adresi giriniz.');
  if (!password || String(password).length < 6) throw new Error('Şifre en az 6 karakter olmalıdır.');
  if (await db.getUserByEmail(cleanEmail)) throw new Error('Bu e-posta adresi zaten kayıtlı.');

  const id = 'usr_' + crypto.randomBytes(8).toString('hex');
  const salt = crypto.randomBytes(16).toString('hex');
  await db.createUser({
    id,
    email: cleanEmail,
    passwordHash: auth.hashPassword(String(password), salt),
    salt,
    verificationCode: null,
    verificationExpiresAt: null
  });
  if (isVerified) await db.setUserVerified(id, true);
  const rows = await db.listUsersWithStats();
  const row = rows.find((u) => u.id === id);
  return toPublicUser(row);
}

// Teams are copied, not moved: the source keeps its team and the target gets an independent copy
async function copyTeams(teamIds, toUserId) {
  let copied = 0;
  for (const id of teamIds) {
    const team = await db.getTeamById(id);
    if (!team || team.isDefault || !team.userId) continue;

    let logo = team.logo;
    let filename = null;
    if (team.filename) {
      const ext = path.extname(path.basename(team.filename));
      const newFilename = 'team_' + crypto.randomBytes(8).toString('hex') + ext;
      const ok = await storage.copyLogo(team.filename, newFilename);
      if (ok) {
        filename = newFilename;
        logo = `/uploads/logos/${filename}`;
      }
    }

    await db.saveTeamToDb({
      id: 'team_' + crypto.randomBytes(8).toString('hex'),
      userId: toUserId,
      name: team.name,
      shortName: team.shortName,
      logo,
      color: team.color,
      color2: team.color2,
      textColor: team.textColor,
      filename
    });
    copied++;
  }
  return copied;
}

async function transfer({ type, ids, toUserId }) {
  if (!Array.isArray(ids) || ids.length === 0) throw new Error('Aktarılacak öğe seçilmedi.');
  const target = await db.getUserById(toUserId);
  if (!target) throw new Error('Hedef kullanıcı bulunamadı.');
  const cleanIds = ids.map(String);

  if (type === 'board') {
    const moved = await db.transferBoardsInDb(cleanIds, target.id);
    store.setBoardsOwner(cleanIds, target.id);
    return { moved, email: target.email };
  }
  if (type === 'team') {
    return { copied: await copyTeams(cleanIds, target.id), email: target.email };
  }
  throw new Error('Geçersiz aktarım türü.');
}

async function requireTarget(id, actor, { allowAdmin = false } = {}) {
  const target = await db.getUserById(id);
  if (!target) throw new Error('Kullanıcı bulunamadı.');
  if (!allowAdmin && (target.id === actor.id || auth.isAdmin(target))) {
    throw new Error('Yönetici hesapları üzerinde bu işlem yapılamaz.');
  }
  return target;
}

async function updateUser(id, changes, actor) {
  if (changes.isDisabled !== undefined) {
    await requireTarget(id, actor);
    await db.setUserDisabled(id, Boolean(changes.isDisabled));
  }
  if (changes.isVerified !== undefined) {
    await requireTarget(id, actor, { allowAdmin: true });
    await db.setUserVerified(id, Boolean(changes.isVerified));
  }
  if (changes.password !== undefined) {
    await requireTarget(id, actor, { allowAdmin: true });
    const password = String(changes.password);
    if (password.length < 6) throw new Error('Şifre en az 6 karakter olmalıdır.');
    const salt = crypto.randomBytes(16).toString('hex');
    await db.setUserPassword(id, auth.hashPassword(password, salt), salt);
    if (id !== actor.id) await db.deleteUserSessions(id);
  }
  const rows = await db.listUsersWithStats();
  const row = rows.find((u) => u.id === id);
  return row ? toPublicUser(row) : null;
}

async function impersonate(id, actor) {
  const target = await requireTarget(id, actor);
  if (target.is_disabled) throw new Error('Askıdaki hesaba giriş yapılamaz. Önce hesabı etkinleştirin.');
  const session = await db.createSession(target.id, 0.5, actor.id);
  return { token: session.token, email: target.email };
}

async function logoutUser(id, actor) {
  await requireTarget(id, actor, { allowAdmin: true });
  await db.deleteUserSessions(id);
}

async function deleteUser(id, actor) {
  const target = await requireTarget(id, actor);

  const allTeams = await db.getTeamsForUser(id);
  const ownTeams = allTeams.filter((t) => t.userId === id && !t.isDefault);
  for (const t of ownTeams) {
    if (!t.filename) continue;
    await storage.deleteLogo(t.filename);
  }

  await db.deleteUserCascade(id);
  store.forgetUserBoards(id);
  return { email: target.email };
}

module.exports = { listUsers, createUser, transfer, impersonate, getUserDetail, updateUser, logoutUser, deleteUser };
