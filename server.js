'use strict';
/*
 * Chess Coach local server (SQL Server edition)
 *  - serves the app from ./public
 *  - saves games, players, PGNs and engine reviews into the SQL Server "chess" database
 *    through dbo.usp_SaveGame (one JSON payload, one transaction)
 * Start:  npm install   then   npm start
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const express = require('express');

const WINDOWS_AUTH = (process.env.DB_AUTH || 'windows').toLowerCase() === 'windows';
const sql = WINDOWS_AUTH ? require('mssql/msnodesqlv8') : require('mssql');

const DB_SERVER = process.env.DB_SERVER || 'localhost';
const DB_INSTANCE = process.env.DB_INSTANCE || '';            // e.g. SQLEXPRESS; empty = default instance
const DB_NAME = process.env.DB_NAME || 'chess';
const PORT = Number(process.env.PORT) || 3000;

const config = WINDOWS_AUTH
  ? {
      // Windows authentication through the Microsoft ODBC driver
      connectionString:
        `Driver={${process.env.DB_ODBC_DRIVER || 'ODBC Driver 18 for SQL Server'}};` +
        `Server=${DB_SERVER}${DB_INSTANCE ? '\\' + DB_INSTANCE : ''};Database=${DB_NAME};` +
        'Trusted_Connection=Yes;Encrypt=Yes;TrustServerCertificate=Yes;',
      pool: { max: 10 },
    }
  : {
      // SQL authentication over TCP (needs TCP/IP enabled and mixed-mode auth)
      server: DB_SERVER,
      port: DB_INSTANCE ? undefined : Number(process.env.DB_PORT) || 1433,
      database: DB_NAME,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      options: { encrypt: true, trustServerCertificate: true, instanceName: DB_INSTANCE || undefined },
      pool: { max: 10 },
    };

let poolPromise = null;
function getPool() {
  if (!poolPromise) {
    poolPromise = new sql.ConnectionPool(config).connect().catch((e) => { poolPromise = null; throw e; });
  }
  return poolPromise;
}

const app = express();
app.set('trust proxy', false);
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/* ---------- helpers ---------- */
const CLASSES = new Set(['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'forced', 'inaccuracy', 'mistake', 'miss', 'blunder']);
const RESULTS = new Set(['1-0', '0-1', '1/2-1/2', '*']);
const str = (v, max) => (v == null || v === '' ? null : String(v).slice(0, max));
const int = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };
const elo = (v) => { const n = int(v); return n != null && n > 0 && n < 4000 ? n : null; };
const dec = (v) => { const n = Number(v); return v == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100; };
function pgnDate(h) {
  const m = String(h.UTCDate || h.Date || '').match(/^(\d{4})[.\-/](\d{2})[.\-/](\d{2})$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
function pgnTime(h) {
  const m = String(h.UTCTime || h.StartTime || '').match(/^(\d{2}):(\d{2}):(\d{2})$/);
  return m ? m[0] : null;
}
function platformOf(site, isBot) {
  if (isBot) return 'chess-coach';
  const s = String(site || '').toLowerCase();
  if (s.includes('chess.com')) return 'chess.com';
  if (s.includes('lichess')) return 'lichess';
  return 'other';
}
function openingName(h) {
  const m = String(h.ECOUrl || '').match(/openings\/([^?#]+)/);
  if (m) return decodeURIComponent(m[1]).replace(/-/g, ' ').slice(0, 150);
  return str(h.Opening, 150);
}
function player(name, rating, site, source) {
  const bot = source === 'bot_game' && /^Bot \d{3,4}$/.test(name);
  return { name, elo: bot ? null : rating, isBot: bot, botElo: bot ? int(name.slice(4)) : null, platform: platformOf(site, bot) };
}
// Dates and times come back from SQL Server as JS Dates; send them to the app as plain strings.
function plain(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v instanceof Date) {
      const iso = v.toISOString();
      out[k] = k === 'start_time_utc' ? iso.slice(11, 19) : /(_on|_date)$/.test(k) ? iso.slice(0, 10) : iso;
    } else out[k] = v;
  }
  return out;
}

/** Validate the app's request and turn it into the JSON that dbo.usp_SaveGame expects. */
function buildPayload(b) {
  const h = b.headers && typeof b.headers === 'object' ? b.headers : {};
  const moves = Array.isArray(b.moves) ? b.moves : [];
  if (!moves.length || moves.length > 1500) throw new Error('A game needs between 1 and 1500 moves.');
  if (typeof b.pgn !== 'string' || b.pgn.length > 1_000_000) throw new Error('Missing or oversized PGN text.');
  const source = b.source === 'bot_game' ? 'bot_game' : 'pgn_import';
  const white = str(h.White, 64) || 'White', black = str(h.Black, 64) || 'Black';
  const startFen = str(b.startFen, 100);
  const stdStart = !startFen || startFen.startsWith('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w');
  const hash = crypto.createHash('sha256')
    .update(JSON.stringify([white, black, pgnDate(h), pgnTime(h), stdStart ? null : startFen, moves.map((m) => m.uci)]))
    .digest('hex');

  const payload = {
    hash, source, site: str(h.Site, 100), event: str(h.Event, 150), url: str(h.Link, 255),
    playedOn: pgnDate(h), startTimeUtc: pgnTime(h),
    result: RESULTS.has(h.Result) ? h.Result : '*', termination: str(h.Termination, 150),
    timeControl: str(h.TimeControl, 20), eco: str(h.ECO, 3), opening: openingName(h),
    startFen: stdStart ? null : startFen, plyCount: moves.length,
    pgn: b.pgn, headers: h, movesSan: moves.map((m) => String(m.san).slice(0, 10)).join(' '),
    white: player(white, elo(h.WhiteElo), h.Site, source),
    black: player(black, elo(h.BlackElo), h.Site, source),
    review: null,
  };

  const rv = b.review;
  if (rv && typeof rv === 'object' && Array.isArray(rv.moves)) {
    const side = (s) => ({
      accuracy: dec(s && s.accuracy), gameRating: int(s && s.gameRating),
      opening: dec(s && s.opening), middlegame: dec(s && s.middlegame), endgame: dec(s && s.endgame),
    });
    payload.review = {
      engine: str(rv.engine, 40) || 'Stockfish 10',
      depth: Math.max(0, Math.min(255, int(rv.depth) || 0)),
      white: side(rv.white), black: side(rv.black),
      moves: moves.map((m, i) => {
        const x = rv.moves[i] || {};
        return {
          ply: i + 1,
          moveNumber: int(String(m.fen || '').split(' ')[5]) || Math.floor(i / 2) + 1,
          color: m.color === 'b' ? 'b' : 'w',
          san: String(m.san).slice(0, 10), uci: String(m.uci).slice(0, 5), fen: String(m.fen || '').slice(0, 100),
          cls: CLASSES.has(x.cls) ? x.cls : null,
          evalBefore: int(x.evalBefore), mateBefore: int(x.mateBefore),
          evalAfter: int(x.evalAfter), mateAfter: int(x.mateAfter),
          bestUci: str(x.bestUci, 5), bestSan: str(x.bestSan, 10),
          loss: x.loss == null || !Number.isFinite(Number(x.loss)) ? null : Math.round(Number(x.loss) * 10000) / 10000,
        };
      }),
    };
  }
  return payload;
}

/* ---------- native Stockfish (optional) ----------
   Put stockfish*.exe in ./engine (or set ENGINE_PATH). Requests are queued: one search at a time,
   each using ENGINE_THREADS cores (default: all but one). */
function parseInfo(l, turn) {
  const t = l.split(/\s+/); const pi = t.indexOf('pv'), si = t.indexOf('score');
  if (pi < 0 || si < 0) return null;
  const mi = t.indexOf('multipv'), di = t.indexOf('depth'); const s = turn === 'w' ? 1 : -1; const v = +t[si + 2];
  let cpw, mate = null;
  if (t[si + 1] === 'mate') { mate = s * v; cpw = v === 0 ? -s * 100000 : s * Math.sign(v) * (100000 - Math.abs(v) * 100); } else cpw = s * v;
  return { k: mi >= 0 ? +t[mi + 1] : 1, depth: +t[di + 1] || 0, cpw, mate, pv: t.slice(pi + 1).filter(Boolean) };
}
function findEngine() {
  if (process.env.ENGINE_PATH) return process.env.ENGINE_PATH;
  const dir = path.join(__dirname, 'engine');
  try {
    const f = fs.readdirSync(dir).find((n) => /^stockfish.*\.exe$/i.test(n)) || fs.readdirSync(dir).find((n) => /^stockfish[^.]*$/i.test(n));
    return f ? path.join(dir, f) : null;
  } catch { return null; }
}
class NativeEngine {
  constructor(file) { this.file = file; this.proc = null; this.buf = ''; this.listeners = []; this.queue = Promise.resolve(); this.ready = null; this.name = 'Stockfish'; }
  send(c) { if (this.proc) this.proc.stdin.write(c + '\n'); }
  onLine(l) { for (const f of [...this.listeners]) f(l); }
  waitFor(pred, before, ms = 30000) {
    return new Promise((res, rej) => {
      const fn = (l) => { if (pred(l)) { off(); res(l); } };
      const t = setTimeout(() => { off(); rej(new Error('Engine did not answer in time')); }, ms);
      const off = () => { clearTimeout(t); this.listeners = this.listeners.filter((x) => x !== fn); };
      this.listeners.push(fn); if (before) before();
    });
  }
  start() {
    if (this.ready) return this.ready;
    this.ready = new Promise((res, rej) => {
      const p = spawn(this.file, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      this.proc = p;
      p.on('error', (e) => { this.proc = null; this.ready = null; rej(e); });
      p.on('exit', () => { this.proc = null; this.ready = null; });
      p.stdout.setEncoding('utf8');
      p.stdout.on('data', (d) => {
        this.buf += d; let i;
        while ((i = this.buf.indexOf('\n')) >= 0) { const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1); if (line) this.onLine(line); }
      });
      this.threads = Math.max(1, Math.min(256, Number(process.env.ENGINE_THREADS) || os.cpus().length - 1 || 1));
      this.hash = Math.max(16, Number(process.env.ENGINE_HASH_MB) || 256);
      this.waitFor((l) => { if (l.startsWith('id name ')) this.name = l.slice(8); return l === 'uciok'; }, () => this.send('uci'))
        .then(() => { this.send(`setoption name Threads value ${this.threads}`); this.send(`setoption name Hash value ${this.hash}`); return this.waitFor((l) => l === 'readyok', () => this.send('isready')); })
        .then(() => res(this))
        .catch((e) => { this.kill(); rej(e); });
    });
    return this.ready;
  }
  kill() { try { if (this.proc) this.proc.kill(); } catch {} this.proc = null; this.ready = null; }
  analyze(fen, depth, multipv) {
    const job = async () => {
      await this.start();
      const turn = fen.split(' ')[1]; const L = [];
      const collect = (l) => { if (l.startsWith('info ')) { const p = parseInfo(l, turn); if (p) L[p.k - 1] = p; } };
      this.listeners.push(collect);
      try {
        this.send(`setoption name MultiPV value ${multipv}`);
        this.send(`position fen ${fen}`);
        await this.waitFor((l) => l.startsWith('bestmove'), () => this.send(`go depth ${depth}`), 120000);
      } catch (e) { this.kill(); throw e; } finally { this.listeners = this.listeners.filter((x) => x !== collect); }
      return L.filter(Boolean).map((x) => ({ cpw: x.cpw, mate: x.mate, pv: x.pv.slice(0, 10), depth: x.depth }));
    };
    const p = this.queue.then(job, job); this.queue = p.catch(() => {}); return p;
  }
}
const ENGINE_FILE = findEngine();
const engine = ENGINE_FILE ? new NativeEngine(ENGINE_FILE) : null;
const FEN_RE = /^[1-8pnbrqkPNBRQK]{1,8}(\/[1-8pnbrqkPNBRQK]{1,8}){7} [wb] (-|[KQkq]{1,4}) (-|[a-h][36]) \d+ \d+$/;

/* ---------- accounts, sessions, permissions ---------- */
const SESSION_DAYS = 7;
const COOKIE = 'cc_sess';
const ALLOW_SIGNUP = (process.env.ALLOW_SIGNUP || 'true').toLowerCase() !== 'false';
const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex');
const scryptP = (pw, salt, N) => new Promise((res, rej) =>
  crypto.scrypt(pw, salt, 64, { N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? rej(e) : res(k))));
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16), N = 16384;
  const k = await scryptP(pw, salt, N);
  return `scrypt$${N}$${salt.toString('base64')}$${k.toString('base64')}`;
}
async function checkPassword(pw, stored) {
  const [alg, N, salt, hash] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const k = await scryptP(pw, Buffer.from(salt, 'base64'), Number(N));
  const h = Buffer.from(hash, 'base64');
  return h.length === k.length && crypto.timingSafeEqual(h, k);
}
function cookies(header) {
  const o = {};
  for (const part of String(header || '').split(';')) { const i = part.indexOf('='); if (i > 0) o[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
  return o;
}
const LOGIN_RE = /^[A-Za-z0-9_.\-]{3,64}$/;
const CHESS_NAME_RE = /^[A-Za-z0-9_\-]{2,64}$/;
const pubUser = (u) => ({ id: u.user_id, loginName: u.login_name, displayName: u.display_name, role: u.role, chessUsername: u.chess_username || null });
const clientIp = (req) => String(req.socket.remoteAddress || '').replace(/^::ffff:/, '').slice(0, 45);

async function audit(req, action, target, details, who) {
  try {
    const u = who || req.user;
    const pool = await getPool();
    await pool.request()
      .input('uid', sql.Int, u ? u.user_id : null)
      .input('ln', sql.NVarChar(64), u ? u.login_name : null)
      .input('a', sql.VarChar(30), action)
      .input('t', sql.NVarChar(200), target == null ? null : String(target).slice(0, 200))
      .input('d', sql.NVarChar(sql.MAX), details ? JSON.stringify(details) : null)
      .input('ip', sql.VarChar(45), clientIp(req))
      .query('INSERT dbo.audit_log (user_id, login_name, action, target, details, ip) VALUES (@uid, @ln, @a, @t, @d, @ip)');
  } catch (e) { console.error('audit log failed:', e.message); }
}

async function startSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const pool = await getPool();
  await pool.request().query('DELETE dbo.app_sessions WHERE expires_at < SYSUTCDATETIME()');
  await pool.request()
    .input('h', sql.Char(64), sha256(token)).input('u', sql.Int, userId)
    .input('ip', sql.VarChar(45), clientIp(req)).input('ua', sql.NVarChar(200), str(req.headers['user-agent'], 200))
    .query(`INSERT dbo.app_sessions (token_hash, user_id, expires_at, ip, user_agent)
            VALUES (@h, @u, DATEADD(day, ${SESSION_DAYS}, SYSUTCDATETIME()), @ip, @ua)`);
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${req.secure ? '; Secure' : ''}`);
}
function clearCookie(res) { res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`); }

async function loadUser(req) {
  const token = cookies(req.headers.cookie)[COOKIE];
  if (!token || token.length > 100) return null;
  const h = sha256(token);
  const pool = await getPool();
  const r = await pool.request().input('h', sql.Char(64), h).query(`
    SELECT u.user_id, u.login_name, u.display_name, u.role, u.chess_username,
           DATEDIFF(second, s.last_seen_at, SYSUTCDATETIME()) AS idle_s
      FROM dbo.app_sessions s JOIN dbo.app_users u ON u.user_id = s.user_id
     WHERE s.token_hash = @h AND s.expires_at > SYSUTCDATETIME() AND u.is_active = 1`);
  const u = r.recordset[0];
  if (!u) return null;
  if (u.idle_s > 300) {   // sliding expiry, refreshed at most every 5 minutes
    pool.request().input('h', sql.Char(64), h)
      .query(`UPDATE dbo.app_sessions SET last_seen_at = SYSUTCDATETIME(), expires_at = DATEADD(day, ${SESSION_DAYS}, SYSUTCDATETIME()) WHERE token_hash = @h`)
      .catch(() => {});
  }
  u.sessionHash = h;
  return u;
}

// Every API call: state-changing requests must come from this app (custom header => no cross-site forms), then identify the user.
app.use('/api', async (req, res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('X-Chess-Coach') !== '1') {
    return res.status(403).json({ error: 'Request blocked (missing app header).' });
  }
  try { req.user = await loadUser(req); } catch { req.user = null; }
  next();
});
const needUser = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Please sign in.' }));
const needAdmin = (req, res, next) =>
  !req.user ? res.status(401).json({ error: 'Please sign in.' })
  : req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admins only.' });
const isAdmin = (req) => req.user && req.user.role === 'admin';
const sqlError = (res, e) => res.status(e.number >= 50000 && e.number < 51000 ? 400 : 500).json({ error: e.message });

/* ---------- auth routes ---------- */
app.get('/api/health', async (req, res) => {
  try {
    const pool = await getPool();
    const r = await pool.request().query('SELECT DB_NAME() AS db, @@VERSION AS version, (SELECT COUNT(*) FROM dbo.app_users) AS users');
    res.json({ ok: true, database: r.recordset[0].db, server: String(r.recordset[0].version).split('\n')[0],
      hasUsers: r.recordset[0].users > 0, signupOpen: ALLOW_SIGNUP || r.recordset[0].users === 0 });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/me', (req, res) => (req.user ? res.json({ user: pubUser(req.user) }) : res.status(401).json({ error: 'Not signed in.' })));

app.post('/api/auth/register', async (req, res) => {
  const b = req.body || {};
  const loginName = String(b.loginName || '').trim(), displayName = String(b.displayName || '').trim();
  const chessUsername = String(b.chessUsername || '').trim() || null, password = String(b.password || '');
  if (!LOGIN_RE.test(loginName)) return res.status(400).json({ error: 'Username: 3–64 letters, digits, dot, dash or underscore.' });
  if (!displayName || displayName.length > 100) return res.status(400).json({ error: 'Enter your name (up to 100 characters).' });
  if (chessUsername && !CHESS_NAME_RE.test(chessUsername)) return res.status(400).json({ error: 'That chess.com username doesn’t look valid.' });
  if (password.length < 8 || password.length > 200) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  try {
    const pool = await getPool();
    const hash = await hashPassword(password);
    // the very first account becomes admin; later sign-ups are allowed only while ALLOW_SIGNUP is on
    const r = await pool.request()
      .input('ln', sql.NVarChar(64), loginName).input('dn', sql.NVarChar(100), displayName)
      .input('ph', sql.VarChar(200), hash).input('cu', sql.NVarChar(64), chessUsername)
      .input('open', sql.Bit, ALLOW_SIGNUP ? 1 : 0)
      .query(`
        SET XACT_ABORT ON;
        BEGIN TRANSACTION;
        DECLARE @first BIT = CASE WHEN EXISTS (SELECT 1 FROM dbo.app_users WITH (UPDLOCK, HOLDLOCK)) THEN 0 ELSE 1 END;
        IF @first = 0 AND @open = 0 BEGIN ROLLBACK; THROW 50030, N'Sign-up is closed. Ask an admin for an account.', 1; END
        INSERT dbo.app_users (login_name, display_name, password_hash, role, chess_username, last_login_at)
        OUTPUT INSERTED.user_id, INSERTED.login_name, INSERTED.display_name, INSERTED.role, INSERTED.chess_username
        VALUES (@ln, @dn, @ph, CASE WHEN @first = 1 THEN 'admin' ELSE 'user' END, @cu, SYSUTCDATETIME());
        COMMIT;`);
    const u = r.recordset[0];
    await startSession(req, res, u.user_id);
    await audit(req, 'register', u.login_name, { role: u.role }, u);
    res.json({ user: pubUser(u) });
  } catch (e) {
    if (e.number === 2627 || e.number === 2601) return res.status(409).json({ error: 'That username is taken.' });
    sqlError(res, e);
  }
});

app.post('/api/auth/login', async (req, res) => {
  const b = req.body || {};
  const loginName = String(b.loginName || '').trim().slice(0, 64), password = String(b.password || '');
  if (!loginName || !password) return res.status(400).json({ error: 'Enter your username and password.' });
  try {
    const pool = await getPool();
    const r = await pool.request().input('ln', sql.NVarChar(64), loginName).query(`
      SELECT user_id, login_name, display_name, role, chess_username, password_hash, is_active,
             CASE WHEN locked_until > SYSUTCDATETIME() THEN DATEDIFF(minute, SYSUTCDATETIME(), locked_until) + 1 END AS locked_min
        FROM dbo.app_users WHERE login_name = @ln`);
    const u = r.recordset[0];
    if (u && u.locked_min) return res.status(429).json({ error: `Too many failed attempts. Try again in ${u.locked_min} min.` });
    const ok = u ? (u.is_active && await checkPassword(password, u.password_hash)) : (await hashPassword(password), false);
    if (!ok) {
      if (u) {
        await pool.request().input('id', sql.Int, u.user_id).query(`
          UPDATE dbo.app_users
             SET failed_logins = CASE WHEN failed_logins + 1 >= 5 THEN 0 ELSE failed_logins + 1 END,
                 locked_until  = CASE WHEN failed_logins + 1 >= 5 THEN DATEADD(minute, 15, SYSUTCDATETIME()) ELSE locked_until END
           WHERE user_id = @id`);
      }
      await audit(req, 'login_failed', loginName, u && !u.is_active ? { reason: 'inactive' } : null, u ? { user_id: u.user_id, login_name: u.login_name } : { user_id: null, login_name: loginName });
      return res.status(401).json({ error: u && !u.is_active ? 'This account is disabled.' : 'Wrong username or password.' });
    }
    await pool.request().input('id', sql.Int, u.user_id)
      .query('UPDATE dbo.app_users SET failed_logins = 0, locked_until = NULL, last_login_at = SYSUTCDATETIME() WHERE user_id = @id');
    await startSession(req, res, u.user_id);
    await audit(req, 'login', null, null, u);
    res.json({ user: pubUser(u) });
  } catch (e) { sqlError(res, e); }
});

app.post('/api/auth/logout', async (req, res) => {
  if (req.user) {
    try { const pool = await getPool(); await pool.request().input('h', sql.Char(64), req.user.sessionHash).query('DELETE dbo.app_sessions WHERE token_hash = @h'); } catch {}
    await audit(req, 'logout');
  }
  clearCookie(res);
  res.json({ ok: true });
});

app.patch('/api/me', needUser, async (req, res) => {
  const b = req.body || {};
  try {
    const pool = await getPool();
    if (b.newPassword != null) {
      const r = await pool.request().input('id', sql.Int, req.user.user_id).query('SELECT password_hash FROM dbo.app_users WHERE user_id = @id');
      if (!(await checkPassword(String(b.currentPassword || ''), r.recordset[0].password_hash))) return res.status(400).json({ error: 'Current password is wrong.' });
      if (String(b.newPassword).length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
      await pool.request().input('id', sql.Int, req.user.user_id).input('ph', sql.VarChar(200), await hashPassword(String(b.newPassword)))
        .query('UPDATE dbo.app_users SET password_hash = @ph WHERE user_id = @id; DELETE dbo.app_sessions WHERE user_id = @id');
      await startSession(req, res, req.user.user_id);
      await audit(req, 'password_changed');
    }
    const cu = b.chessUsername === undefined ? undefined : (String(b.chessUsername || '').trim() || null);
    if (cu && !CHESS_NAME_RE.test(cu)) return res.status(400).json({ error: 'That chess.com username doesn’t look valid.' });
    const r = await pool.request().input('id', sql.Int, req.user.user_id)
      .input('dn', sql.NVarChar(100), str(b.displayName, 100))
      .input('setcu', sql.Bit, cu === undefined ? 0 : 1).input('cu', sql.NVarChar(64), cu || null)
      .query(`UPDATE dbo.app_users
                 SET display_name = COALESCE(@dn, display_name),
                     chess_username = CASE WHEN @setcu = 1 THEN @cu ELSE chess_username END
              OUTPUT INSERTED.user_id, INSERTED.login_name, INSERTED.display_name, INSERTED.role, INSERTED.chess_username
               WHERE user_id = @id`);
    if (b.displayName != null || cu !== undefined) await audit(req, 'profile_updated', null, { displayName: b.displayName, chessUsername: cu });
    res.json({ user: pubUser(r.recordset[0]) });
  } catch (e) { sqlError(res, e); }
});

/* ---------- engine routes (signed-in users) ---------- */
app.get('/api/engine', needUser, async (req, res) => {
  if (!engine) return res.json({ available: false, error: 'No Stockfish found in the engine folder.' });
  try { await engine.start(); res.json({ available: true, name: engine.name, threads: engine.threads, hashMb: engine.hash }); }
  catch (e) { res.json({ available: false, error: e.message }); }
});

app.post('/api/analyze', needUser, async (req, res) => {
  const b = req.body || {};
  const fen = String(b.fen || '').trim();
  if (!FEN_RE.test(fen)) return res.status(400).json({ error: 'Invalid FEN.' });
  if (!engine) return res.status(503).json({ error: 'Native engine not installed.' });
  const depth = Math.max(1, Math.min(30, int(b.depth) || 18)), multipv = Math.max(1, Math.min(5, int(b.multipv) || 1));
  try { res.json({ lines: await engine.analyze(fen, depth, multipv) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

/* ---------- games ---------- */
// visibility: admins see every game; users see games linked to them in dbo.user_games
const VISIBLE = '(@UserId IS NULL OR EXISTS (SELECT 1 FROM dbo.user_games ug WHERE ug.user_id = @UserId AND ug.game_id = g.game_id))';
const scopeId = (req) => (isAdmin(req) && req.query.mine !== '1' ? null : req.user.user_id);

app.post('/api/games', needUser, async (req, res) => {
  let payload;
  try { payload = buildPayload(req.body || {}); } catch (e) { return res.status(400).json({ error: e.message }); }
  try {
    const pool = await getPool();
    const r = await pool.request()
      .input('Game', sql.NVarChar(sql.MAX), JSON.stringify(payload))
      .input('UserId', sql.Int, req.user.user_id)
      .output('GameId', sql.Int).output('IsNew', sql.Bit).output('ReviewId', sql.Int)
      .execute('dbo.usp_SaveGame');
    const out = { gameId: r.output.GameId, isNew: !!r.output.IsNew, reviewId: r.output.ReviewId };
    await audit(req, out.isNew ? 'game_saved' : 'game_updated', `game #${out.gameId}`,
      { white: payload.white.name, black: payload.black.name, source: payload.source, reviewed: !!payload.review });
    res.json(out);
  } catch (e) { console.error(e); sqlError(res, e); }
});

app.get('/api/games', needUser, async (req, res) => {
  const limit = Math.min(500, Math.max(1, int(req.query.limit) || 100));
  const player = str(req.query.player, 64);
  try {
    const pool = await getPool();
    const r = await pool.request()
      .input('Limit', sql.Int, limit)
      .input('UserId', sql.Int, scopeId(req))
      .input('Player', sql.NVarChar(70), player ? `%${player.replace(/[[%_]/g, '[$&]')}%` : null)
      .query(`SELECT TOP (@Limit) g.*, o.owners
                FROM dbo.v_games g
                OUTER APPLY (SELECT STRING_AGG(u.login_name, ', ') AS owners
                               FROM dbo.user_games ug JOIN dbo.app_users u ON u.user_id = ug.user_id
                              WHERE ug.game_id = g.game_id) o
               WHERE (@Player IS NULL OR g.white LIKE @Player OR g.black LIKE @Player) AND ${VISIBLE}
               ORDER BY g.played_on DESC, g.game_id DESC`);
    res.json(r.recordset.map(plain).map((x) => (isAdmin(req) ? x : { ...x, owners: undefined })));
  } catch (e) { sqlError(res, e); }
});

app.get('/api/games/:id', needUser, async (req, res) => {
  try {
    const pool = await getPool();
    const r = await pool.request().input('Id', sql.Int, int(req.params.id)).input('UserId', sql.Int, isAdmin(req) ? null : req.user.user_id)
      .query(`SELECT g.*, p.pgn_text FROM dbo.v_games g JOIN dbo.pgns p ON p.game_id = g.game_id WHERE g.game_id = @Id AND ${VISIBLE}`);
    if (!r.recordset.length) return res.status(404).json({ error: 'Game not found' });
    res.json(plain(r.recordset[0]));
  } catch (e) { sqlError(res, e); }
});

app.delete('/api/games/:id', needAdmin, async (req, res) => {
  const id = int(req.params.id);
  try {
    const pool = await getPool();
    await pool.request().input('GameId', sql.Int, id).execute('dbo.usp_DeleteGame');
    await audit(req, 'game_deleted', `game #${id}`);
    res.json({ ok: true });
  } catch (e) { sqlError(res, e); }
});

/* ---------- players ---------- */
app.get('/api/players/:username', needUser, async (req, res) => {
  try {
    const pool = await getPool();
    const r = await pool.request().input('Username', sql.NVarChar(64), str(req.params.username, 64))
      .input('UserId', sql.Int, isAdmin(req) ? null : req.user.user_id)
      .execute('dbo.usp_PlayerReport');
    const [results, accuracy, classes, openings, games, profile = [], history = []] = r.recordsets;
    if (!results.length) return res.status(404).json({ error: 'No games for this player yet.' });
    res.json({
      results: plain(results[0]), accuracy: accuracy[0] ? plain(accuracy[0]) : null,
      classes: classes.map(plain), openings: openings.map(plain), recent: games.map(plain),
      profile: profile[0] ? plain(profile[0]) : null, ratingHistory: history.map(plain),
    });
  } catch (e) { sqlError(res, e); }
});

/* ---------- admin ---------- */
app.get('/api/admin/players', needAdmin, async (req, res) => {
  try {
    const pool = await getPool();
    const r = await pool.request().query('SELECT * FROM dbo.v_player_profile ORDER BY COALESCE(games, 0) DESC, username');
    res.json(r.recordset.map(plain));
  } catch (e) { sqlError(res, e); }
});

app.patch('/api/admin/players/:username', needAdmin, async (req, res) => {
  const b = req.body || {};
  try {
    const pool = await getPool();
    const r = await pool.request()
      .input('Username', sql.NVarChar(64), str(req.params.username, 64))
      .input('NewUsername', sql.NVarChar(64), str(b.newUsername, 64))
      .input('DisplayName', sql.NVarChar(100), str(b.displayName, 100))
      .input('Country', sql.NVarChar(60), str(b.country, 60))
      .input('Platform', sql.VarChar(32), str(b.platform, 32))
      .input('TimeClass', sql.VarChar(10), str(b.timeClass, 10))
      .input('Rating', sql.SmallInt, int(b.rating))
      .input('RatingDate', sql.Date, str(b.ratingDate, 10))
      .execute('dbo.usp_UpdatePlayer');
    await audit(req, 'player_updated', req.params.username, b);
    res.json(r.recordset && r.recordset[0] ? plain(r.recordset[0]) : {});
  } catch (e) { sqlError(res, e); }
});

app.delete('/api/admin/players/:id', needAdmin, async (req, res) => {
  const id = int(req.params.id);
  try {
    const pool = await getPool();
    const n = await pool.request().input('id', sql.Int, id).query('SELECT username FROM dbo.players WHERE player_id = @id');
    const r = await pool.request().input('PlayerId', sql.Int, id).output('GamesDeleted', sql.Int).execute('dbo.usp_DeletePlayer');
    await audit(req, 'player_deleted', n.recordset[0] ? n.recordset[0].username : `player #${id}`, { gamesDeleted: r.output.GamesDeleted });
    res.json({ ok: true, gamesDeleted: r.output.GamesDeleted });
  } catch (e) { sqlError(res, e); }
});

app.get('/api/admin/users', needAdmin, async (req, res) => {
  try {
    const pool = await getPool();
    const r = await pool.request().query(`
      SELECT u.user_id, u.login_name, u.display_name, u.role, u.chess_username, u.is_active, u.created_at, u.last_login_at,
             (SELECT COUNT(*) FROM dbo.user_games ug WHERE ug.user_id = u.user_id) AS games
        FROM dbo.app_users u ORDER BY u.user_id`);
    res.json(r.recordset.map(plain));
  } catch (e) { sqlError(res, e); }
});

app.post('/api/admin/users', needAdmin, async (req, res) => {
  const b = req.body || {};
  const loginName = String(b.loginName || '').trim(), displayName = String(b.displayName || '').trim() || loginName;
  const role = b.role === 'admin' ? 'admin' : 'user', password = String(b.password || '');
  const chessUsername = String(b.chessUsername || '').trim() || null;
  if (!LOGIN_RE.test(loginName)) return res.status(400).json({ error: 'Username: 3–64 letters, digits, dot, dash or underscore.' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  if (chessUsername && !CHESS_NAME_RE.test(chessUsername)) return res.status(400).json({ error: 'That chess.com username doesn’t look valid.' });
  try {
    const pool = await getPool();
    const r = await pool.request().input('ln', sql.NVarChar(64), loginName).input('dn', sql.NVarChar(100), displayName.slice(0, 100))
      .input('ph', sql.VarChar(200), await hashPassword(password)).input('ro', sql.VarChar(10), role).input('cu', sql.NVarChar(64), chessUsername)
      .query(`INSERT dbo.app_users (login_name, display_name, password_hash, role, chess_username)
              OUTPUT INSERTED.user_id VALUES (@ln, @dn, @ph, @ro, @cu)`);
    await audit(req, 'user_created', loginName, { role });
    res.json({ userId: r.recordset[0].user_id });
  } catch (e) {
    if (e.number === 2627 || e.number === 2601) return res.status(409).json({ error: 'That username is taken.' });
    sqlError(res, e);
  }
});

app.patch('/api/admin/users/:id', needAdmin, async (req, res) => {
  const id = int(req.params.id), b = req.body || {};
  const role = b.role === undefined ? null : (b.role === 'admin' ? 'admin' : 'user');
  const active = b.isActive === undefined ? null : (b.isActive ? 1 : 0);
  if (id === req.user.user_id && (role === 'user' || active === 0)) return res.status(400).json({ error: 'You can’t demote or disable your own account.' });
  if (b.password != null && String(b.password).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  try {
    const pool = await getPool();
    const r = await pool.request().input('id', sql.Int, id).input('ro', sql.VarChar(10), role).input('ac', sql.Bit, active)
      .input('ph', sql.VarChar(200), b.password != null ? await hashPassword(String(b.password)) : null)
      .query(`SET XACT_ABORT ON;
              BEGIN TRANSACTION;
              UPDATE dbo.app_users
                 SET role = COALESCE(@ro, role), is_active = COALESCE(@ac, is_active),
                     password_hash = COALESCE(@ph, password_hash),
                     failed_logins = CASE WHEN @ph IS NULL THEN failed_logins ELSE 0 END,
                     locked_until  = CASE WHEN @ph IS NULL THEN locked_until ELSE NULL END
               WHERE user_id = @id;
              IF @@ROWCOUNT = 0 BEGIN ROLLBACK; THROW 50031, N'User not found.', 1; END
              IF NOT EXISTS (SELECT 1 FROM dbo.app_users WHERE role = 'admin' AND is_active = 1)
                  BEGIN ROLLBACK; THROW 50032, N'At least one active admin is required.', 1; END
              IF @ac = 0 OR @ph IS NOT NULL DELETE dbo.app_sessions WHERE user_id = @id;   -- sign them out
              COMMIT;
              SELECT login_name FROM dbo.app_users WHERE user_id = @id;`);
    await audit(req, 'user_updated', r.recordset[0] && r.recordset[0].login_name, { role, isActive: b.isActive, passwordReset: b.password != null });
    res.json({ ok: true });
  } catch (e) { sqlError(res, e); }
});

app.get('/api/admin/activity', needAdmin, async (req, res) => {
  const limit = Math.min(1000, Math.max(1, int(req.query.limit) || 200));
  try {
    const pool = await getPool();
    const r = await pool.request().input('Limit', sql.Int, limit).input('User', sql.NVarChar(64), str(req.query.user, 64))
      .query(`SELECT TOP (@Limit) log_id, at, login_name, action, target, details, ip
                FROM dbo.audit_log WHERE @User IS NULL OR login_name = @User ORDER BY log_id DESC`);
    res.json(r.recordset.map(plain));
  } catch (e) { sqlError(res, e); }
});

process.on('exit', () => engine && engine.kill());
app.listen(PORT, () => {
  const where = WINDOWS_AUTH ? `Windows auth, ${DB_SERVER}${DB_INSTANCE ? '\\' + DB_INSTANCE : ''}` : `${config.user}@${DB_SERVER}${DB_INSTANCE ? '\\' + DB_INSTANCE : ':' + config.port}`;
  console.log(`Chess Coach running at http://localhost:${PORT}  (SQL Server: ${where}, database ${DB_NAME})`);
  if (engine) engine.start().then(() => console.log(`Engine OK: ${engine.name} (${engine.threads} threads, ${engine.hash} MB hash)`)).catch((e) => console.error('Engine FAILED:', e.message));
  else console.log('No native Stockfish in ./engine: the app will use the browser engine.');
  getPool().then(() => console.log('SQL Server connection OK')).catch((e) => console.error('SQL Server connection FAILED:', e.message));
});
