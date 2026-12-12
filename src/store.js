const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const LEGACY_FILE = path.join(DATA_DIR, 'boards.json');

// In-memory boards cache & undo stacks
const boards = new Map();
const undoStacks = new Map();
const sseClients = new Map(); // boardId -> Set of res objects

// Preset templates
const PRESETS = {
  fenerbahce: {
    title: 'Fenerbahçe Küçük Erkek Voleybol Ligi',
    subtitle: 'Canlı Yayın',
    teamA: {
      name: 'FENERBAHÇE',
      shortName: 'FB',
      color: '#ffed00',
      color2: '#002d72',
      textColor: '#ffffff',
      accentColor: '#ffed00',
      logo: '/assets/fenerbahce.svg',
      setsWon: 0,
      points: 0,
      timeouts: 0,
      substitutions: 0,
      isServing: true
    },
    teamB: {
      name: 'RAKİP TAKIM',
      shortName: 'RAK',
      color: '#d61c35',
      color2: '#ffed00',
      textColor: '#ffffff',
      accentColor: '#d61c35',
      logo: '/assets/opponent.svg',
      setsWon: 0,
      points: 0,
      timeouts: 0,
      substitutions: 0,
      isServing: false
    },
    currentSet: 1,
    setHistory: [],
    rules: {
      maxSets: 5,
      setsToWin: 3,
      setPoints: 25,
      finalSetPoints: 15,
      winByTwo: true
    },
    courtSwapped: false,
    status: 'live',
    timeoutState: {
      active: false,
      team: null,
      duration: 30,
      startedAt: null,
      endsAt: null
    },
    setClock: {
      running: false,
      startedAt: null,
      elapsedMs: 0
    },
    bannerText: '',
    showBanner: false
  },
  generic: {
    title: 'Voleybol Müsabakası',
    subtitle: 'Canlı Yayın',
    teamA: {
      name: 'EV SAHİBİ',
      shortName: 'EV',
      color: '#1565c0',
      color2: '#ffed00',
      textColor: '#ffffff',
      accentColor: '#ffffff',
      logo: '',
      setsWon: 0,
      points: 0,
      timeouts: 0,
      substitutions: 0,
      isServing: true
    },
    teamB: {
      name: 'DEPLASMAN',
      shortName: 'DEP',
      color: '#c62828',
      color2: '#ffffff',
      textColor: '#ffffff',
      accentColor: '#ffffff',
      logo: '',
      setsWon: 0,
      points: 0,
      timeouts: 0,
      substitutions: 0,
      isServing: false
    },
    currentSet: 1,
    setHistory: [],
    rules: {
      maxSets: 5,
      setsToWin: 3,
      setPoints: 25,
      finalSetPoints: 15,
      winByTwo: true
    },
    courtSwapped: false,
    status: 'live',
    timeoutState: {
      active: false,
      team: null,
      duration: 30,
      startedAt: null,
      endsAt: null
    },
    setClock: {
      running: false,
      startedAt: null,
      elapsedMs: 0
    },
    bannerText: '',
    showBanner: false
  }
};

const CODE_CHARS = '23456789abcdefghjkmnpqrstuvwxyz';

function generate4CharCode() {
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return code;
}

async function generateUniqueBoardId() {
  for (let i = 0; i < 1000; i++) {
    const code = generate4CharCode();
    if (!boards.has(code) && !(await db.getBoardFromDb(code))) {
      return code;
    }
  }
  return crypto.randomBytes(3).toString('hex').slice(0, 4);
}

async function generateUniqueOperatorToken() {
  for (let i = 0; i < 1000; i++) {
    const code = generate4CharCode();
    if (!(await db.getBoardByOperatorToken(code))) {
      return code;
    }
  }
  return crypto.randomBytes(3).toString('hex').slice(0, 4);
}

async function createDefaultBoard(id, presetKey = 'fenerbahce', userId = null) {
  const base = PRESETS[presetKey] || PRESETS.fenerbahce;
  const opToken = await generateUniqueOperatorToken();
  return {
    id,
    userId,
    operatorToken: opToken,
    ...JSON.parse(JSON.stringify(base)),
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
}

// Load boards from Postgres & handle optional legacy boards.json migration
async function initStore() {
  try {
    const dbBoards = await db.getAllBoardsFromDb();
    if (dbBoards && dbBoards.length > 0) {
      for (const b of dbBoards) {
        if (!b.operatorToken) {
          b.operatorToken = await generateUniqueOperatorToken();
          await db.saveBoardToDb(b);
        }
        boards.set(b.id, b);
        undoStacks.set(b.id, []);
      }
    } else {
      if (fs.existsSync(LEGACY_FILE)) {
        try {
          const raw = fs.readFileSync(LEGACY_FILE, 'utf8');
          const parsed = JSON.parse(raw);
          for (const [id, board] of Object.entries(parsed)) {
            if (!board.operatorToken) {
              board.operatorToken = crypto.randomBytes(12).toString('hex');
            }
            delete board.adminPin;
            await db.saveBoardToDb(board);
            boards.set(id, board);
            undoStacks.set(id, []);
          }
        } catch (e) {
          console.error('Error reading legacy boards.json:', e);
        }
      }

      if (!boards.has('fenerbahce')) {
        const fbBoard = await createDefaultBoard('fenerbahce', 'fenerbahce', null);
        await db.saveBoardToDb(fbBoard);
        boards.set('fenerbahce', fbBoard);
        undoStacks.set('fenerbahce', []);
      }
    }
  } catch (err) {
    console.error('Error initializing boards store:', err);
    throw err;
  }
}

function pushUndo(boardId) {
  const board = boards.get(boardId);
  if (!board) return;
  if (!undoStacks.has(boardId)) {
    undoStacks.set(boardId, []);
  }
  const stack = undoStacks.get(boardId);
  stack.push(JSON.parse(JSON.stringify(board)));
  if (stack.length > 40) {
    stack.shift();
  }
}

async function getBoard(boardId) {
  if (!boardId) return null;
  if (boards.has(boardId)) {
    const board = boards.get(boardId);
    ensureSetClock(board);
    return board;
  }
  const clean = String(boardId).trim().toLowerCase();
  for (const b of boards.values()) {
    if ((b.id && b.id.toLowerCase() === clean) || (b.operatorToken && b.operatorToken.toLowerCase() === clean)) {
      ensureSetClock(b);
      return b;
    }
  }
  const fromDb = (await db.getBoardFromDb(clean)) || (await db.getBoardByOperatorToken(clean));
  if (fromDb) {
    boards.set(fromDb.id, fromDb);
    undoStacks.set(fromDb.id, []);
    ensureSetClock(fromDb);
    return fromDb;
  }
  return null;
}

async function getBoardByOperatorToken(token) {
  if (!token) return null;
  const clean = String(token).trim().toLowerCase();
  for (const b of boards.values()) {
    if ((b.operatorToken && b.operatorToken.toLowerCase() === clean) || (b.id && b.id.toLowerCase() === clean)) {
      ensureSetClock(b);
      return b;
    }
  }
  const fromDb = (await db.getBoardByOperatorToken(token)) || (await db.getBoardFromDb(token));
  if (fromDb) {
    boards.set(fromDb.id, fromDb);
    undoStacks.set(fromDb.id, []);
    ensureSetClock(fromDb);
    return fromDb;
  }
  return null;
}

async function saveBoard(board) {
  board.updatedAt = Date.now();
  boards.set(board.id, board);
  await db.saveBoardToDb(board);
}

async function createBoard(userId, options = {}) {
  const id = (options.id && options.id.length === 4 && /^[a-z0-9]{4}$/.test(options.id) && !boards.has(options.id))
    ? options.id
    : await generateUniqueBoardId();
  const presetKey = options.preset || 'fenerbahce';
  const newBoard = await createDefaultBoard(id, presetKey, userId);

  if (options.title) newBoard.title = options.title;
  if (options.subtitle) newBoard.subtitle = options.subtitle;
  if (options.teamA) newBoard.teamA = { ...newBoard.teamA, ...options.teamA };
  if (options.teamB) newBoard.teamB = { ...newBoard.teamB, ...options.teamB };

  await saveBoard(newBoard);
  undoStacks.set(id, []);
  return newBoard;
}

async function deleteBoard(boardId, userId) {
  const board = await getBoard(boardId);
  if (!board) return false;
  if (board.userId && board.userId !== userId) {
    throw new Error('Bu skorboardu silme yetkiniz yok.');
  }

  boards.delete(boardId);
  undoStacks.delete(boardId);
  await db.deleteBoardFromDb(boardId, userId);
  return true;
}

function forgetUserBoards(userId) {
  for (const [id, b] of boards.entries()) {
    if (b.userId === userId) {
      boards.delete(id);
      undoStacks.delete(id);
    }
  }
}

function setBoardsOwner(boardIds, userId) {
  for (const id of boardIds) {
    const b = boards.get(id);
    if (b) b.userId = userId;
    for (const snapshot of undoStacks.get(id) || []) snapshot.userId = userId;
  }
}

const CUSTOM_CODE_RE = /^[a-z0-9_-]+$/;

function normalizeCode(raw) {
  return String(raw || '').trim().toLowerCase();
}

async function checkBoardCode(boardId, raw) {
  const code = normalizeCode(raw);
  if (!code) return { available: false, code, error: 'Kod boş olamaz.' };
  if (!CUSTOM_CODE_RE.test(code)) {
    return { available: false, code, error: 'Sadece harf (a-z, Türkçe karakter olmadan), rakam, tire (-) ve alt çizgi (_) kullanılabilir.' };
  }
  if (code === String(boardId).toLowerCase()) return { available: true, code, unchanged: true };
  for (const b of boards.values()) {
    if (String(b.id).toLowerCase() === String(boardId).toLowerCase()) continue;
    if (String(b.id).toLowerCase() === code || (b.operatorToken && b.operatorToken.toLowerCase() === code)) {
      return { available: false, code, error: 'Bu kod başka bir skorboard tarafından kullanılıyor.' };
    }
  }
  if (await db.findBoardUsingCode(code, boardId)) {
    return { available: false, code, error: 'Bu kod başka bir skorboard tarafından kullanılıyor.' };
  }
  return { available: true, code };
}

async function renameBoard(boardId, rawCode, userId) {
  const board = await getBoard(boardId);
  if (!board) throw new Error('Skorboard bulunamadı.');
  if (!board.userId || board.userId !== userId) {
    throw new Error('Bu skorboardun kodunu değiştirme yetkiniz yok.');
  }
  const check = await checkBoardCode(board.id, rawCode);
  if (!check.available) throw new Error(check.error);
  const oldId = board.id;
  if (check.unchanged) return board;

  const newId = check.code;
  if (!(await db.renameBoardInDb(oldId, newId, userId))) throw new Error('Skorboard güncellenemedi.');

  boards.delete(oldId);
  board.id = newId;
  boards.set(newId, board);
  if (undoStacks.has(oldId)) {
    undoStacks.set(newId, undoStacks.get(oldId));
    undoStacks.delete(oldId);
  }
  const clients = sseClients.get(oldId);
  sseClients.delete(oldId);
  if (clients && clients.size) {
    sseClients.set(newId, clients);
    broadcastBoard(newId);
  }
  return board;
}

async function getAllBoardsSummary(userId = null) {
  if (userId) {
    const list = await db.getBoardsByUser(userId);
    return list.map(item => {
      const live = boards.get(item.id);
      if (live) {
        return {
          ...item,
          title: live.title || item.title,
          subtitle: live.subtitle || item.subtitle,
          teamA: live.teamA ? { ...item.teamA, ...live.teamA } : item.teamA,
          teamB: live.teamB ? { ...item.teamB, ...live.teamB } : item.teamB,
          currentSet: live.currentSet !== undefined ? live.currentSet : item.currentSet,
          status: live.status || item.status,
          createdAt: item.createdAt || live.createdAt || 0,
          updatedAt: live.updatedAt || item.updatedAt || 0
        };
      }
      return item;
    }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }
  const list = [];
  for (const [id, b] of boards.entries()) {
    list.push({
      id,
      name: b.title || id,
      operatorToken: b.operatorToken,
      title: b.title,
      subtitle: b.subtitle,
      teamA: { name: b.teamA.name, shortName: b.teamA.shortName, setsWon: b.teamA.setsWon, points: b.teamA.points, logo: b.teamA.logo },
      teamB: { name: b.teamB.name, shortName: b.teamB.shortName, setsWon: b.teamB.setsWon, points: b.teamB.points, logo: b.teamB.logo },
      currentSet: b.currentSet,
      status: b.status,
      createdAt: b.createdAt || 0,
      updatedAt: b.updatedAt || 0
    });
  }
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return list;
}

function getTargetPointsForSet(board, setNumber) {
  const isFinalSet = setNumber >= board.rules.maxSets;
  return isFinalSet ? board.rules.finalSetPoints : board.rules.setPoints;
}

function checkSetStatus(board) {
  const target = getTargetPointsForSet(board, board.currentSet);
  const pA = board.teamA.points;
  const pB = board.teamB.points;

  let setWinner = null;
  if (board.rules.winByTwo) {
    if (pA >= target && pA - pB >= 2) setWinner = 'teamA';
    else if (pB >= target && pB - pA >= 2) setWinner = 'teamB';
  } else {
    if (pA >= target) setWinner = 'teamA';
    else if (pB >= target) setWinner = 'teamB';
  }

  return {
    setWinner,
    isSetPointA: (pA >= target - 1 && pA > pB),
    isSetPointB: (pB >= target - 1 && pB > pA),
    isMatchPointA: (pA >= target - 1 && pA > pB && board.teamA.setsWon === board.rules.setsToWin - 1),
    isMatchPointB: (pB >= target - 1 && pB > pA && board.teamB.setsWon === board.rules.setsToWin - 1)
  };
}

const NO_UNDO_ACTIONS = ['undo', 'clock_start', 'clock_pause', 'clock_reset', 'show_history', 'show_result'];

const HISTORY_SHOW_MS = 5000;
const RESULT_SHOW_MS = 10000;
const POINT_ACTIONS = ['point_a', 'point_b', 'sub_point_a', 'sub_point_b', 'set_points'];

function reconcilePointLog(board) {
  if (!Array.isArray(board.pointLog)) board.pointLog = [];
  const log = board.pointLog;
  const set = board.currentSet;
  ['teamA', 'teamB'].forEach((team) => {
    const target = Math.max(0, board[team].points || 0);
    let count = 0;
    for (const e of log) if (e.set === set && e.team === team) count++;
    while (count > target) {
      for (let i = log.length - 1; i >= 0; i--) {
        if (log[i].set === set && log[i].team === team) { log.splice(i, 1); break; }
      }
      count--;
    }
    while (count < target) {
      log.push({ set, team, t: Date.now() });
      count++;
    }
  });
}

const OPERATOR_ALLOWED_ACTIONS = [
  'point_a',
  'point_b',
  'sub_point_a',
  'sub_point_b',
  'set_serve',
  'timeout_a',
  'timeout_b',
  'sub_timeout_a',
  'sub_timeout_b',
  'end_timeout',
  'clock_start',
  'clock_pause',
  'clock_reset',
  'swap_sides',
  'end_set',
  'new_set',
  'show_history',
  'show_result',
  'undo'
];

async function executeAction(boardId, action, payload = {}, authContext = { isOwner: true }) {
  const board = await getBoard(boardId);
  if (!board) return { success: false, error: 'Skorboard bulunamadı.' };

  if (authContext && authContext.isOperator && !authContext.isOwner) {
    if (!OPERATOR_ALLOWED_ACTIONS.includes(action)) {
      return { success: false, error: 'Bu işlem için yönetici yetkisi gereklidir.' };
    }
  }

  if (!Array.isArray(board.pointLog)) board.pointLog = [];
  if (POINT_ACTIONS.includes(action)) reconcilePointLog(board);

  if (!NO_UNDO_ACTIONS.includes(action)) {
    pushUndo(boardId);
  }

  let modified = true;

  switch (action) {
    case 'point_a': {
      maybeAutoStartClock(board);
      board.teamA.points += (payload.amount || 1);
      board.teamA.isServing = true;
      board.teamB.isServing = false;
      break;
    }
    case 'point_b': {
      maybeAutoStartClock(board);
      board.teamB.points += (payload.amount || 1);
      board.teamB.isServing = true;
      board.teamA.isServing = false;
      break;
    }
    case 'sub_point_a': {
      board.teamA.points = Math.max(0, board.teamA.points - (payload.amount || 1));
      break;
    }
    case 'sub_point_b': {
      board.teamB.points = Math.max(0, board.teamB.points - (payload.amount || 1));
      break;
    }
    case 'set_points': {
      if (typeof payload.pointsA === 'number') board.teamA.points = Math.max(0, payload.pointsA);
      if (typeof payload.pointsB === 'number') board.teamB.points = Math.max(0, payload.pointsB);
      break;
    }
    case 'show_result': {
      board.resultUntil = Date.now() + RESULT_SHOW_MS;
      break;
    }
    case 'show_history': {
      board.historyUntil = Date.now() + (Number(payload.duration) > 0 ? Math.min(Number(payload.duration), 30000) : HISTORY_SHOW_MS);
      break;
    }
    case 'set_serve': {
      const team = payload.team;
      if (team === 'teamA') {
        board.teamA.isServing = true;
        board.teamB.isServing = false;
      } else if (team === 'teamB') {
        board.teamB.isServing = true;
        board.teamA.isServing = false;
      } else {
        board.teamA.isServing = !board.teamA.isServing;
        board.teamB.isServing = !board.teamA.isServing;
      }
      break;
    }
    case 'timeout_a': {
      if (board.teamA.timeouts < 2) {
        board.teamA.timeouts += 1;
        startTimeout(board, 'teamA', payload.duration || 30);
      }
      break;
    }
    case 'timeout_b': {
      if (board.teamB.timeouts < 2) {
        board.teamB.timeouts += 1;
        startTimeout(board, 'teamB', payload.duration || 30);
      }
      break;
    }
    case 'sub_timeout_a': {
      board.teamA.timeouts = Math.max(0, board.teamA.timeouts - 1);
      break;
    }
    case 'sub_timeout_b': {
      board.teamB.timeouts = Math.max(0, board.teamB.timeouts - 1);
      break;
    }
    case 'end_timeout': {
      clearTimeoutState(board);
      break;
    }
    case 'clock_start': {
      const clock = ensureSetClock(board);
      delete clock.pausedByMatchEnd;
      if (!clock.running) {
        clock.running = true;
        clock.startedAt = Date.now();
      }
      break;
    }
    case 'clock_pause': {
      const clock = ensureSetClock(board);
      delete clock.pausedByMatchEnd;
      if (clock.running) {
        clock.elapsedMs = getClockElapsed(clock);
        clock.running = false;
        clock.startedAt = null;
      }
      break;
    }
    case 'clock_reset': {
      resetSetClock(board);
      break;
    }
    case 'swap_sides': {
      board.courtSwapped = !board.courtSwapped;
      break;
    }
    case 'end_set': {
      let winner = payload.winner;
      if (!winner) {
        winner = board.teamA.points > board.teamB.points ? 'teamA' : 'teamB';
      }

      board.setHistory.push({
        set: board.currentSet,
        scoreA: board.teamA.points,
        scoreB: board.teamB.points,
        winner,
        durationMs: getClockElapsed(ensureSetClock(board))
      });

      if (winner === 'teamA') board.teamA.setsWon += 1;
      else if (winner === 'teamB') board.teamB.setsWon += 1;

      const setsToWin = board.rules.setsToWin || Math.ceil(board.rules.maxSets / 2);
      if (board.teamA.setsWon >= setsToWin || board.teamB.setsWon >= setsToWin) {
        board.status = 'finished';
        const clock = ensureSetClock(board);
        if (clock.running) {
          clock.elapsedMs = getClockElapsed(clock);
          clock.running = false;
          clock.startedAt = null;
          clock.pausedByMatchEnd = true;
        }
      } else {
        board.status = 'set_break';
        board.currentSet += 1;
        board.teamA.points = 0;
        board.teamB.points = 0;
        board.teamA.timeouts = 0;
        board.teamB.timeouts = 0;
        board.teamA.substitutions = 0;
        board.teamB.substitutions = 0;
        board.courtSwapped = !board.courtSwapped;
        resetSetClock(board);
      }
      break;
    }
    case 'new_set': {
      board.status = 'live';
      break;
    }
    case 'reset_current_set': {
      board.pointLog = board.pointLog.filter((e) => e.set !== board.currentSet);
      board.teamA.points = 0;
      board.teamB.points = 0;
      board.teamA.timeouts = 0;
      board.teamB.timeouts = 0;
      board.teamA.substitutions = 0;
      board.teamB.substitutions = 0;
      board.status = 'live';
      resetSetClock(board);
      break;
    }
    case 'reset_match': {
      board.pointLog = [];
      board.historyUntil = 0;
      board.resultUntil = 0;
      board.currentSet = 1;
      board.setHistory = [];
      board.teamA.setsWon = 0;
      board.teamA.points = 0;
      board.teamA.timeouts = 0;
      board.teamA.substitutions = 0;
      board.teamB.setsWon = 0;
      board.teamB.points = 0;
      board.teamB.timeouts = 0;
      board.teamB.substitutions = 0;
      board.status = 'live';
      board.courtSwapped = false;
      resetSetClock(board);
      board.timeoutState = {
        active: false,
        team: null,
        duration: 30,
        startedAt: null,
        endsAt: null
      };
      break;
    }
    case 'update_teams': {
      if (payload.teamA) board.teamA = { ...board.teamA, ...payload.teamA };
      if (payload.teamB) board.teamB = { ...board.teamB, ...payload.teamB };
      break;
    }
    case 'update_rules': {
      if (payload.rules) {
        board.rules = { ...board.rules, ...payload.rules };
        board.rules.setsToWin = Math.ceil(board.rules.maxSets / 2);
      }
      break;
    }
    case 'update_meta': {
      if (payload.title !== undefined) board.title = payload.title;
      if (payload.subtitle !== undefined) board.subtitle = payload.subtitle;
      if (payload.bannerText !== undefined) board.bannerText = payload.bannerText;
      if (payload.showBanner !== undefined) board.showBanner = Boolean(payload.showBanner);
      break;
    }
    case 'undo': {
      const stack = undoStacks.get(boardId);
      if (stack && stack.length > 0) {
        const previousState = stack.pop();
        previousState.setClock = board.setClock;
        previousState.historyUntil = board.historyUntil;
        previousState.resultUntil = board.resultUntil;
        const clock = previousState.setClock;
        if (board.status === 'finished' && previousState.status !== 'finished' && clock && clock.pausedByMatchEnd) {
          delete clock.pausedByMatchEnd;
          clock.running = true;
          clock.startedAt = Date.now();
        }
        boards.set(boardId, previousState);
        modified = true;
      } else {
        return { success: false, error: 'Geri alınacak hareket yok' };
      }
      break;
    }
    default: {
      return { success: false, error: `Bilinmeyen eylem: ${action}` };
    }
  }

  if (POINT_ACTIONS.includes(action)) reconcilePointLog(boards.get(boardId));

  if (modified) {
    // Broadcast immediately for zero-latency OBS updates, then persist to Postgres
    broadcastBoard(boardId);
    await saveBoard(boards.get(boardId));
  }

  return { success: true, board: boards.get(boardId) };
}

function ensureSetClock(board) {
  if (!board.setClock) {
    board.setClock = { running: false, startedAt: null, elapsedMs: 0 };
  }
  return board.setClock;
}

function getClockElapsed(clock) {
  const base = clock.elapsedMs || 0;
  if (!clock.running || !clock.startedAt) return base;
  return base + Math.max(0, Date.now() - clock.startedAt);
}

function maybeAutoStartClock(board) {
  const clock = ensureSetClock(board);
  if (clock.running || clock.startedAt || (clock.elapsedMs || 0) > 0) return;
  clock.running = true;
  clock.startedAt = Date.now();
}

function resetSetClock(board) {
  board.setClock = { running: false, startedAt: null, elapsedMs: 0 };
}

function startTimeout(board, team, durationSeconds = 30) {
  const now = Date.now();
  board.timeoutState = {
    active: true,
    team,
    duration: durationSeconds,
    startedAt: now,
    endsAt: now + (durationSeconds * 1000)
  };
  board.status = 'timeout';

  const timer = setTimeout(async () => {
    const current = boards.get(board.id);
    if (current && current.timeoutState && current.timeoutState.active && current.timeoutState.endsAt <= Date.now()) {
      clearTimeoutState(current);
      broadcastBoard(board.id);
      try {
        await saveBoard(current);
      } catch (err) {
        console.error('Mola bitişi kaydedilirken hata:', err);
      }
    }
  }, (durationSeconds + 1) * 1000);
  if (timer.unref) timer.unref();
}

function clearTimeoutState(board) {
  board.timeoutState = {
    active: false,
    team: null,
    duration: 30,
    startedAt: null,
    endsAt: null
  };
  if (board.status === 'timeout') {
    board.status = 'live';
  }
}

function serializeBoard(board) {
  if (!board) return null;
  const now = Date.now();
  let timeoutRemaining = 0;
  if (board.timeoutState && board.timeoutState.active && board.timeoutState.endsAt) {
    timeoutRemaining = Math.max(0, Math.ceil((board.timeoutState.endsAt - now) / 1000));
  }
  return {
    ...board,
    serverTime: now,
    timeoutRemaining
  };
}

async function addSseClient(boardId, res) {
  if (!sseClients.has(boardId)) {
    sseClients.set(boardId, new Set());
  }
  const clientSet = sseClients.get(boardId);
  clientSet.add(res);

  res.on('close', () => {
    clientSet.delete(res);
  });

  const currentBoard = await getBoard(boardId);
  if (currentBoard && !res.writableEnded) {
    res.write(`event: state\ndata: ${JSON.stringify(serializeBoard(currentBoard))}\n\n`);
  }
}

function broadcastBoard(boardId) {
  const clientSet = sseClients.get(boardId);
  if (!clientSet || clientSet.size === 0) return;

  const currentBoard = boards.get(boardId);
  if (!currentBoard) return;

  const data = `event: state\ndata: ${JSON.stringify(serializeBoard(currentBoard))}\n\n`;
  for (const client of clientSet) {
    try {
      client.write(data);
    } catch (e) {
      clientSet.delete(client);
    }
  }
}

function closeAllSseClients() {
  for (const clientSet of sseClients.values()) {
    for (const client of clientSet) {
      try { client.end(); } catch (e) {}
    }
    clientSet.clear();
  }
  sseClients.clear();
}

// Heartbeat every 15s to keep SSE connection alive and sync server clock
const pingTimer = setInterval(() => {
  const now = Date.now();
  const pingData = `event: ping\ndata: ${now}\n\n`;
  for (const clientSet of sseClients.values()) {
    for (const client of clientSet) {
      try {
        client.write(pingData);
      } catch (e) {
        clientSet.delete(client);
      }
    }
  }
}, 15000);
if (pingTimer.unref) pingTimer.unref();

module.exports = {
  PRESETS,
  initStore,
  getBoard,
  getBoardByOperatorToken,
  saveBoard,
  createBoard,
  deleteBoard,
  forgetUserBoards,
  setBoardsOwner,
  renameBoard,
  checkBoardCode,
  getAllBoardsSummary,
  executeAction,
  addSseClient,
  broadcastBoard,
  closeAllSseClients,
  checkSetStatus,
  OPERATOR_ALLOWED_ACTIONS,
  serializeBoard
};
