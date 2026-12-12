const fs = require('fs');
const path = require('path');

// Load local .env file if present (existing process.env vars are preserved)
const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  try { process.loadEnvFile(envPath); } catch (e) {}
}

const http = require('http');
const store = require('./store');
const teams = require('./teams');
const storage = require('./storage');
const auth = require('./auth');
const backup = require('./backup');
const admin = require('./admin');
const api = require('./api');
const db = require('./db');

const PORT = parseInt(process.env.PORT || '8080', 10);
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav'
};

function sendJson(res, statusCode, data, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Operator-Token',
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function parseJsonBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 15 * 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function serveStaticFile(res, filePath) {
  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      const indexPath = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(indexPath, (err2, data) => {
        if (err2) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('404 Not Found');
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(data);
      });
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const isImageOrFont = /\.(png|jpg|jpeg|gif|svg|webp|ico|woff2?|ttf|eot)$/i.test(ext);

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': isImageOrFont ? 'public, max-age=86400' : 'no-cache, must-revalidate',
      'Access-Control-Allow-Origin': '*'
    });

    const stream = fs.createReadStream(filePath);
    stream.pipe(res);
  });
}

// Ends an admin's "sign in as user" session; returns the Set-Cookie headers that restore the admin, or null
async function endImpersonation(req) {
  const cookies = auth.parseCookies(req.headers['cookie']);
  const current = cookies.sid ? await db.getSessionUser(cookies.sid) : null;
  if (!current || !current.impersonator_id) return null;

  await db.deleteSession(cookies.sid);
  const adminUser = cookies.admin_sid ? await db.getSessionUser(cookies.admin_sid) : null;
  if (adminUser && adminUser.id === current.impersonator_id) {
    return [auth.createSessionCookie(cookies.admin_sid), auth.createClearAdminReturnCookie()];
  }
  return [auth.createClearCookie(), auth.createClearAdminReturnCookie()];
}

async function handleRequest(req, res) {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;
  const method = req.method;

  // Handle CORS preflight
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Operator-Token',
      'Access-Control-Max-Age': '86400'
    });
    return res.end();
  }

  // --- API Endpoints ---

  // Public REST API v1 (external apps, Stream Deck)
  if (pathname.startsWith('/api/v1/')) {
    if (await api.handle(req, res, pathname, method, { sendJson, parseJsonBody })) return;
  }

  // Health check for Cloud Run & Docker
  if (pathname === '/health' && method === 'GET') {
    if (reqUrl.searchParams.get('db') === '1') {
      await db.pingDb();
    }
    return sendJson(res, 200, {
      status: 'ok',
      db: 'neon-postgres',
      storage: storage.isObjectStorageEnabled() ? 'neon-object-storage' : 'local',
      uptime: process.uptime(),
      timestamp: Date.now()
    });
  }

  // --- Auth Endpoints ---

  if (pathname === '/api/auth/register' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const result = await auth.register(body.email, body.password);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/auth/verify' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const result = await auth.verify(body.email, body.code);
      const cookie = auth.createSessionCookie(result.sessionToken);
      return sendJson(res, 200, result, { 'Set-Cookie': cookie });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/auth/resend-code' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const result = await auth.resendCode(body.email);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/auth/login' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const result = await auth.login(body.email, body.password);
      const cookie = auth.createSessionCookie(result.sessionToken);
      return sendJson(res, 200, result, { 'Set-Cookie': cookie });
    } catch (err) {
      return sendJson(res, 400, {
        success: false,
        error: err.message,
        unverified: Boolean(err.unverified),
        email: err.email
      });
    }
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    const restored = await endImpersonation(req);
    if (restored) return sendJson(res, 200, { success: true, returnedToAdmin: true }, { 'Set-Cookie': restored });
    const cookies = auth.parseCookies(req.headers['cookie']);
    if (cookies.sid) await auth.logout(cookies.sid);
    const clearCookie = auth.createClearCookie();
    return sendJson(res, 200, { success: true }, { 'Set-Cookie': clearCookie });
  }

  if (pathname === '/api/auth/stop-impersonating' && method === 'POST') {
    const restored = await endImpersonation(req);
    if (!restored) return sendJson(res, 400, { success: false, error: 'Başka bir kullanıcı adına giriş yapılmamış.' });
    return sendJson(res, 200, { success: true }, { 'Set-Cookie': restored });
  }

  if (pathname === '/api/auth/me' && method === 'GET') {
    const user = await auth.getUserFromRequest(req);
    if (!user) {
      return sendJson(res, 200, { authenticated: false, user: null });
    }
    return sendJson(res, 200, {
      authenticated: true,
      user: { id: user.id, email: user.email, isVerified: user.is_verified, isAdmin: auth.isAdmin(user) },
      impersonator: user.impersonator_id ? { email: user.impersonator_email } : null
    });
  }

  // --- Admin: Kullanıcı Yönetimi (yalnızca yöneticiler) ---
  if (pathname.startsWith('/api/admin/')) {
    const user = await auth.getUserFromRequest(req);
    if (!user) return sendJson(res, 401, { success: false, error: 'Giriş yapmalısınız.' });
    if (!auth.isAdmin(user)) return sendJson(res, 403, { success: false, error: 'Bu işlem için yönetici yetkisi gerekir.' });

    try {
      if (pathname === '/api/admin/users' && method === 'GET') {
        return sendJson(res, 200, { success: true, users: await admin.listUsers(), currentUserId: user.id });
      }

      if (pathname === '/api/admin/users' && method === 'POST') {
        const body = await parseJsonBody(req);
        return sendJson(res, 201, { success: true, user: await admin.createUser(body) });
      }

      if (pathname === '/api/admin/transfer' && method === 'POST') {
        const body = await parseJsonBody(req);
        return sendJson(res, 200, { success: true, ...(await admin.transfer(body)) });
      }

      const impersonateMatch = pathname.match(/^\/api\/admin\/users\/([a-zA-Z0-9_-]+)\/impersonate$/);
      if (impersonateMatch && method === 'POST') {
        const adminToken = auth.parseCookies(req.headers['cookie']).sid;
        if (!adminToken) throw new Error('Bu işlem için tarayıcıdan giriş yapmalısınız.');
        const result = await admin.impersonate(impersonateMatch[1], user);
        return sendJson(res, 200, { success: true, email: result.email }, {
          'Set-Cookie': [auth.createSessionCookie(result.token, 0.5), auth.createAdminReturnCookie(adminToken)]
        });
      }

      const userMatch = pathname.match(/^\/api\/admin\/users\/([a-zA-Z0-9_-]+)(\/logout)?$/);
      if (userMatch) {
        const targetId = userMatch[1];
        if (userMatch[2] && method === 'POST') {
          await admin.logoutUser(targetId, user);
          return sendJson(res, 200, { success: true });
        }
        if (!userMatch[2] && method === 'GET') {
          return sendJson(res, 200, { success: true, ...(await admin.getUserDetail(targetId)) });
        }
        if (!userMatch[2] && method === 'PUT') {
          const body = await parseJsonBody(req);
          return sendJson(res, 200, { success: true, user: await admin.updateUser(targetId, body, user) });
        }
        if (!userMatch[2] && method === 'DELETE') {
          return sendJson(res, 200, { success: true, ...(await admin.deleteUser(targetId, user)) });
        }
      }
      return sendJson(res, 404, { success: false, error: 'Bulunamadı.' });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // --- Yedek (giriş gerekli): /api/backup/info özet, /api/backup zip indirir ---
  if (pathname === '/api/backup/info' && method === 'GET') {
    const user = await auth.getUserFromRequest(req);
    if (!user) return sendJson(res, 401, { success: false, error: 'Giriş yapmalısınız.' });
    return sendJson(res, 200, { success: true, ...(await backup.summary(user)) });
  }

  if (pathname === '/api/backup' && method === 'GET') {
    const user = await auth.getUserFromRequest(req);
    if (!user) return sendJson(res, 401, { success: false, error: 'Giriş yapmalısınız.' });
    try {
      const result = await backup.createBackup(user);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${result.filename}"`,
        'Content-Length': result.buffer.length,
        'Cache-Control': 'no-store'
      });
      return res.end(result.buffer);
    } catch (err) {
      console.error('Yedek hatası:', err);
      return sendJson(res, 500, { success: false, error: 'Yedek hazırlanamadı.' });
    }
  }

  // --- Logo & Team Static Assets (served from Neon Object Storage) ---
  if (pathname.startsWith('/uploads/logos/') && (method === 'GET' || method === 'HEAD')) {
    const filename = path.basename(pathname);
    try {
      const item = await storage.getLogo(filename);
      if (!item) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Logo bulunamadı');
      }
      res.writeHead(200, {
        'Content-Type': item.contentType,
        'Content-Length': item.buffer.length,
        'Cache-Control': 'public, max-age=86400',
        'Access-Control-Allow-Origin': '*'
      });
      return res.end(method === 'HEAD' ? undefined : item.buffer);
    } catch (err) {
      console.error('Logo okunurken hata:', err);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Logo yüklenemedi');
    }
  }

  // Get teams (user teams + default teams)
  if ((pathname === '/api/teams' || pathname === '/api/logos') && method === 'GET') {
    const user = await auth.getUserFromRequest(req);
    const list = await teams.getAllTeams(user ? user.id : null);
    return sendJson(res, 200, { success: true, teams: list, logos: list });
  }

  // Create new team (User only)
  if ((pathname === '/api/teams' || pathname === '/api/logos') && method === 'POST') {
    const user = await auth.getUserFromRequest(req);
    if (!user) {
      return sendJson(res, 401, { success: false, error: 'Takım eklemek için giriş yapmalısınız.' });
    }
    try {
      const body = await parseJsonBody(req);
      body.userId = user.id;
      const newTeam = await teams.saveTeam(body);
      return sendJson(res, 201, { success: true, team: newTeam, logo: newTeam });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // Update existing team
  const teamPutMatch = pathname.match(/^\/api\/(?:teams|logos)\/([a-zA-Z0-9_-]+)$/);
  if (teamPutMatch && method === 'PUT') {
    const user = await auth.getUserFromRequest(req);
    if (!user) {
      return sendJson(res, 401, { success: false, error: 'Giriş yapmalısınız.' });
    }
    try {
      const id = teamPutMatch[1];
      const body = await parseJsonBody(req);
      const updated = await teams.updateTeam(id, body, user.id);
      return sendJson(res, 200, { success: true, team: updated, logo: updated });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // Delete team
  const teamDeleteMatch = pathname.match(/^\/api\/(?:teams|logos)\/([a-zA-Z0-9_-]+)$/);
  if (teamDeleteMatch && method === 'DELETE') {
    const user = await auth.getUserFromRequest(req);
    if (!user) {
      return sendJson(res, 401, { success: false, error: 'Giriş yapmalısınız.' });
    }
    try {
      const id = teamDeleteMatch[1];
      const deleted = await teams.deleteTeam(id, user.id);
      if (deleted) {
        return sendJson(res, 200, { success: true });
      }
      return sendJson(res, 404, { success: false, error: 'Takım bulunamadı.' });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // --- Board Endpoints ---

  if (pathname === '/api/boards' && method === 'GET') {
    const user = await auth.getUserFromRequest(req);
    if (!user) {
      return sendJson(res, 401, { success: false, error: 'Skorboardları görmek için giriş yapmalısınız.' });
    }
    const userBoards = await store.getAllBoardsSummary(user.id);
    return sendJson(res, 200, userBoards);
  }

  if (pathname === '/api/boards' && method === 'POST') {
    const user = await auth.getUserFromRequest(req);
    if (!user) {
      return sendJson(res, 401, { success: false, error: 'Skorboard oluşturmak için giriş yapmalısınız.' });
    }
    const body = await parseJsonBody(req);
    const newBoard = await store.createBoard(user.id, body);
    return sendJson(res, 201, { success: true, boardId: newBoard.id, board: newBoard });
  }

  const boardDeleteMatch = pathname.match(/^\/api\/boards\/([a-zA-Z0-9_-]+)$/);
  if (boardDeleteMatch && method === 'DELETE') {
    const user = await auth.getUserFromRequest(req);
    if (!user) {
      return sendJson(res, 401, { success: false, error: 'Giriş yapmalısınız.' });
    }
    const boardId = boardDeleteMatch[1];
    try {
      const deleted = await store.deleteBoard(boardId, user.id);
      if (deleted) return sendJson(res, 200, { success: true });
      return sendJson(res, 404, { success: false, error: 'Skorboard bulunamadı.' });
    } catch (err) {
      return sendJson(res, 403, { success: false, error: err.message });
    }
  }

  const codeCheckMatch = pathname.match(/^\/api\/boards\/([a-zA-Z0-9_-]+)\/code-check$/);
  if (codeCheckMatch && method === 'GET') {
    const user = await auth.getUserFromRequest(req);
    if (!user) return sendJson(res, 401, { success: false, error: 'Giriş yapmalısınız.' });
    const board = await store.getBoard(codeCheckMatch[1]);
    if (!board || board.userId !== user.id) {
      return sendJson(res, 403, { success: false, error: 'Yetkiniz yok.' });
    }
    const code = reqUrl.searchParams.get('code');
    return sendJson(res, 200, { success: true, ...(await store.checkBoardCode(board.id, code)) });
  }

  const codeChangeMatch = pathname.match(/^\/api\/boards\/([a-zA-Z0-9_-]+)\/code$/);
  if (codeChangeMatch && method === 'PUT') {
    const user = await auth.getUserFromRequest(req);
    if (!user) return sendJson(res, 401, { success: false, error: 'Giriş yapmalısınız.' });
    try {
      const body = await parseJsonBody(req);
      const board = await store.renameBoard(codeChangeMatch[1], body.code, user.id);
      return sendJson(res, 200, { success: true, boardId: board.id });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  const boardMatch = pathname.match(/^\/api\/board\/([a-zA-Z0-9_-]+)$/);
  if (boardMatch && method === 'GET') {
    const boardId = boardMatch[1];
    const board = await store.getBoard(boardId);
    if (!board) {
      return sendJson(res, 404, { success: false, error: 'Skorboard bulunamadı.' });
    }
    return sendJson(res, 200, store.serializeBoard(board));
  }

  const opBoardMatch = pathname.match(/^\/api\/board\/by-operator\/([a-zA-Z0-9_-]+)$/);
  if (opBoardMatch && method === 'GET') {
    const opToken = opBoardMatch[1];
    const board = (await store.getBoardByOperatorToken(opToken)) || (await store.getBoard(opToken));
    if (!board) {
      return sendJson(res, 404, { success: false, error: 'Geçersiz veya süresi dolmuş operatör bağlantısı.' });
    }
    return sendJson(res, 200, { success: true, boardId: board.id, board: store.serializeBoard(board) });
  }

  const actionMatch = pathname.match(/^\/api\/board\/([a-zA-Z0-9_-]+)\/action$/);
  if (actionMatch && method === 'POST') {
    const rawTarget = actionMatch[1];
    const body = await parseJsonBody(req);
    const { action, payload } = body;

    const board = (await store.getBoard(rawTarget)) || (await store.getBoardByOperatorToken(rawTarget));
    if (!board) {
      return sendJson(res, 404, { success: false, error: 'Skorboard bulunamadı.' });
    }

    const boardId = board.id;
    const user = await auth.getUserFromRequest(req);
    const isOwner = Boolean(user && (!board.userId || board.userId === user.id));

    const result = await store.executeAction(boardId, action, payload, { isOwner, isOperator: !isOwner });
    const updatedBoard = await store.getBoard(boardId);
    return sendJson(res, result.success ? 200 : 400, {
      ...result,
      board: updatedBoard ? store.serializeBoard(updatedBoard) : undefined
    });
  }

  // SSE Stream (Real-time live scores for OBS, live spectator, and controllers)
  const streamMatch = pathname.match(/^\/api\/board\/([a-zA-Z0-9_-]+)\/stream$/);
  if (streamMatch && method === 'GET') {
    const rawTarget = streamMatch[1];
    const board = (await store.getBoard(rawTarget)) || (await store.getBoardByOperatorToken(rawTarget));
    const boardId = board ? board.id : rawTarget;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      'X-Accel-Buffering': 'no'
    });

    await store.addSseClient(boardId, res);
    return;
  }

  // --- Page Routes & Static Files ---

  if (pathname === '/docs/api' || pathname === '/docs/api/') {
    return serveStaticFile(res, path.join(PUBLIC_DIR, 'api-docs.html'));
  }

  if (pathname === '/login' || pathname === '/login.html') {
    return serveStaticFile(res, path.join(PUBLIC_DIR, 'login.html'));
  }

  if (pathname === '/register' || pathname === '/register.html') {
    return serveStaticFile(res, path.join(PUBLIC_DIR, 'register.html'));
  }

  if (pathname === '/verify' || pathname === '/verify.html') {
    return serveStaticFile(res, path.join(PUBLIC_DIR, 'verify.html'));
  }

  if (pathname.startsWith('/operate')) {
    return serveStaticFile(res, path.join(PUBLIC_DIR, 'operate.html'));
  }

  if (pathname.startsWith('/control')) {
    const user = await auth.getUserFromRequest(req);
    if (!user) {
      res.writeHead(302, { 'Location': '/login' });
      return res.end();
    }
    const match = pathname.match(/^\/control\/([a-zA-Z0-9_-]+)$/);
    if (match) {
      const boardId = match[1];
      const board = await store.getBoard(boardId);
      if (board && board.userId && board.userId !== user.id) {
        res.writeHead(302, { 'Location': '/' });
        return res.end();
      }
    }
    return serveStaticFile(res, path.join(PUBLIC_DIR, 'control.html'));
  }

  if (pathname === '/admin' || pathname === '/admin.html') {
    const user = await auth.getUserFromRequest(req);
    if (!user) {
      res.writeHead(302, { 'Location': '/login' });
      return res.end();
    }
    if (!auth.isAdmin(user)) {
      res.writeHead(302, { 'Location': '/' });
      return res.end();
    }
    return serveStaticFile(res, path.join(PUBLIC_DIR, 'admin.html'));
  }

  if (pathname.startsWith('/overlay')) {
    return serveStaticFile(res, path.join(PUBLIC_DIR, 'overlay.html'));
  }

  if (pathname.startsWith('/live') || pathname.startsWith('/board')) {
    return serveStaticFile(res, path.join(PUBLIC_DIR, 'live.html'));
  }

  if (pathname === '/teams' || pathname === '/teams.html' || pathname === '/logos' || pathname === '/logos.html') {
    return serveStaticFile(res, path.join(PUBLIC_DIR, 'teams.html'));
  }

  if (pathname === '/' || pathname === '/index.html') {
    const user = await auth.getUserFromRequest(req);
    if (user) {
      return serveStaticFile(res, path.join(PUBLIC_DIR, 'index.html'));
    }
    return serveStaticFile(res, path.join(PUBLIC_DIR, 'hero.html'));
  }

  // Static Assets (CSS, JS, Images)
  const safePath = path.normalize(pathname).replace(/^(\.\.[\/\\])+/, '');
  const localFilePath = path.join(PUBLIC_DIR, safePath);
  serveStaticFile(res, localFilePath);
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error('İstek hatası:', err);
    if (!res.headersSent) {
      sendJson(res, 500, { success: false, error: 'Sunucu hatası.' });
    } else if (!res.writableEnded) {
      try { res.end(); } catch (e) {}
    }
  });
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${signal} alındı, sunucu temiz kapatılıyor...`);
  store.closeAllSseClients();
  await new Promise((resolve) => {
    server.close(() => resolve());
    setTimeout(resolve, 4000).unref();
  });
  try {
    await db.closeDb();
  } catch (err) {
    console.error('DB kapatma hatası:', err);
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

async function start() {
  await db.initDb();
  await teams.initTeams();
  await store.initStore();

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`=================================================`);
    console.log(`🏐 Voleybol Skorboard Sistemi Başlatıldı (Cloud Run & Neon)`);
    console.log(`📡 Port: http://0.0.0.0:${PORT}`);
    console.log(`🗄️ Veritabanı: Neon Lakebase Postgres`);
    console.log(`🖼️ Logo Depolama: ${storage.isObjectStorageEnabled() ? `Neon Object Storage (${storage.BUCKET})` : 'Yerel Disk'}`);
    console.log(`=================================================`);
  });
}

start().catch((err) => {
  console.error('Başlatma hatası:', err);
  process.exit(1);
});
