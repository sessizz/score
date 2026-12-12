const crypto = require('crypto');
const db = require('./db');
const mailer = require('./mailer');

// alperbah@gmail.com her zaman yönetici; ADMIN_EMAILS (virgülle ayrılmış) ile ek yönetici eklenebilir
const DEFAULT_ADMIN_EMAILS = ['alperbah@gmail.com'];

function getAdminEmails() {
  const extra = String(process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set([...DEFAULT_ADMIN_EMAILS, ...extra])];
}

function isAdmin(user) {
  return Boolean(user && user.email && getAdminEmails().includes(String(user.email).toLowerCase()));
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function generateVerificationCode() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

function parseCookies(cookieHeader) {
  const list = {};
  if (!cookieHeader) return list;
  cookieHeader.split(';').forEach(cookie => {
    let [name, ...rest] = cookie.split('=');
    name = name?.trim();
    if (!name) return;
    const value = rest.join('=').trim();
    list[name] = decodeURIComponent(value);
  });
  return list;
}

function secureCookieFlag() {
  const isHttps = (process.env.APP_URL || '').startsWith('https://') || Boolean(process.env.K_SERVICE);
  return isHttps ? '; Secure' : '';
}

function createSessionCookie(token, maxAgeDays = 30) {
  const maxAge = Math.round(maxAgeDays * 24 * 60 * 60);
  return `sid=${token}; Path=/; HttpOnly; SameSite=Lax${secureCookieFlag()}; Max-Age=${maxAge}`;
}

function createAdminReturnCookie(token) {
  return `admin_sid=${token}; Path=/; HttpOnly; SameSite=Lax${secureCookieFlag()}; Max-Age=${12 * 60 * 60}`;
}

function createClearAdminReturnCookie() {
  return `admin_sid=; Path=/; HttpOnly; SameSite=Lax${secureCookieFlag()}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

function createClearCookie() {
  return `sid=; Path=/; HttpOnly; SameSite=Lax${secureCookieFlag()}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

async function register(email, password) {
  if (!email || !email.includes('@')) {
    throw new Error('Geçerli bir e-posta adresi giriniz.');
  }
  if (!password || password.length < 6) {
    throw new Error('Şifre en az 6 karakter olmalıdır.');
  }

  const cleanEmail = email.toLowerCase().trim();
  const existing = await db.getUserByEmail(cleanEmail);

  if (existing) {
    if (existing.is_verified) {
      throw new Error('Bu e-posta adresi zaten kullanımda.');
    }
    const code = generateVerificationCode();
    const expiresAt = Date.now() + 15 * 60 * 1000;
    await db.updateVerificationCode(existing.id, code, expiresAt);
    await mailer.sendVerificationEmail(cleanEmail, code);
    return {
      success: true,
      message: 'Doğrulama kodu e-posta adresinize tekrar gönderildi.',
      email: cleanEmail
    };
  }

  const id = 'usr_' + crypto.randomBytes(8).toString('hex');
  const salt = crypto.randomBytes(16).toString('hex');
  const passwordHash = hashPassword(password, salt);
  const verificationCode = generateVerificationCode();
  const verificationExpiresAt = Date.now() + 15 * 60 * 1000;

  await db.createUser({
    id,
    email: cleanEmail,
    passwordHash,
    salt,
    verificationCode,
    verificationExpiresAt
  });

  await mailer.sendVerificationEmail(cleanEmail, verificationCode);

  return {
    success: true,
    message: 'Kayıt başarılı! Lütfen e-posta adresinize gönderilen 6 haneli kodu giriniz.',
    email: cleanEmail
  };
}

async function verify(email, code) {
  if (!email || !code) {
    throw new Error('E-posta ve doğrulama kodu zorunludur.');
  }

  const cleanEmail = email.toLowerCase().trim();
  const user = await db.getUserByEmail(cleanEmail);

  if (!user) {
    throw new Error('Kullanıcı bulunamadı.');
  }

  if (user.is_disabled) {
    throw new Error('Hesabınız askıya alınmış. Lütfen yönetici ile iletişime geçin.');
  }

  if (user.is_verified) {
    const session = await db.createSession(user.id);
    return {
      success: true,
      alreadyVerified: true,
      user: { id: user.id, email: user.email },
      sessionToken: session.token
    };
  }

  if (!user.verification_code || user.verification_code.trim() !== String(code).trim()) {
    throw new Error('Geçersiz doğrulama kodu.');
  }

  if (user.verification_expires_at && Date.now() > user.verification_expires_at) {
    throw new Error('Doğrulama kodunun süresi dolmuş. Lütfen yeni bir kod isteyin.');
  }

  const verifiedUser = await db.verifyUser(user.id);
  await db.assignLegacyDataToUser(user.id);
  const session = await db.createSession(user.id);

  return {
    success: true,
    message: 'E-posta adresiniz başarıyla doğrulandı!',
    user: { id: verifiedUser.id, email: verifiedUser.email },
    sessionToken: session.token
  };
}

async function resendCode(email) {
  if (!email) throw new Error('E-posta adresi gereklidir.');
  const cleanEmail = email.toLowerCase().trim();
  const user = await db.getUserByEmail(cleanEmail);

  if (!user) throw new Error('Kullanıcı bulunamadı.');
  if (user.is_verified) throw new Error('Bu hesap zaten doğrulanmış.');

  const code = generateVerificationCode();
  const expiresAt = Date.now() + 15 * 60 * 1000;
  await db.updateVerificationCode(user.id, code, expiresAt);

  await mailer.sendVerificationEmail(cleanEmail, code);

  return { success: true, message: 'Yeni doğrulama kodu e-postanıza gönderildi.' };
}

async function login(email, password) {
  if (!email || !password) {
    throw new Error('E-posta ve şifre zorunludur.');
  }

  const cleanEmail = email.toLowerCase().trim();
  const user = await db.getUserByEmail(cleanEmail);

  if (!user) {
    throw new Error('E-posta veya şifre hatalı.');
  }

  const inputHash = hashPassword(password, user.salt);
  const match = crypto.timingSafeEqual(Buffer.from(inputHash, 'hex'), Buffer.from(user.password_hash, 'hex'));

  if (!match) {
    throw new Error('E-posta veya şifre hatalı.');
  }

  if (user.is_disabled) {
    throw new Error('Hesabınız askıya alınmış. Lütfen yönetici ile iletişime geçin.');
  }

  if (!user.is_verified) {
    const code = generateVerificationCode();
    const expiresAt = Date.now() + 15 * 60 * 1000;
    await db.updateVerificationCode(user.id, code, expiresAt);
    await mailer.sendVerificationEmail(cleanEmail, code);

    const err = new Error('Lütfen önce e-posta adresinizi doğrulayın.');
    err.unverified = true;
    err.email = cleanEmail;
    throw err;
  }

  const session = await db.createSession(user.id);

  return {
    success: true,
    user: { id: user.id, email: user.email },
    sessionToken: session.token
  };
}

async function logout(token) {
  if (token) await db.deleteSession(token);
  return { success: true };
}

async function getUserFromRequest(req) {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    const user = await db.getSessionUser(token);
    if (user) return user;
  }

  const cookies = parseCookies(req.headers['cookie']);
  if (cookies.sid) {
    const user = await db.getSessionUser(cookies.sid);
    if (user) return user;
  }

  return null;
}

module.exports = {
  isAdmin,
  getAdminEmails,
  hashPassword,
  parseCookies,
  createSessionCookie,
  createClearCookie,
  createAdminReturnCookie,
  createClearAdminReturnCookie,
  register,
  verify,
  resendCode,
  login,
  logout,
  getUserFromRequest
};
