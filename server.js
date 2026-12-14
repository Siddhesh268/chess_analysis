'use strict';
/*
 * Chess Coach local server (SQL Server edition)
 *  - serves the app from ./public
 *  - saves games, players, PGNs and engine reviews into the SQL Server "chess" database
 *    through dbo.usp_SaveGame (one JSON payload, one transaction)
 * Start:  npm install   then   npm start
 */
const path = require('path');
const crypto = require('crypto');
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

/* ---------- routes ---------- */
app.get('/api/health', async (req, res) => {
  try {
    const pool = await getPool();
    const r = await pool.request().query('SELECT DB_NAME() AS db, @@VERSION AS version');
    res.json({ ok: true, database: r.recordset[0].db, server: String(r.recordset[0].version).split('\n')[0] });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Save a game (+ players, PGN, optional review). Sending the same game again updates it instead of duplicating.
app.post('/api/games', async (req, res) => {
  let payload;
  try { payload = buildPayload(req.body || {}); } catch (e) { return res.status(400).json({ error: e.message }); }
  try {
    const pool = await getPool();
    const r = await pool.request()
      .input('Game', sql.NVarChar(sql.MAX), JSON.stringify(payload))
      .output('GameId', sql.Int)
      .output('IsNew', sql.Bit)
      .output('ReviewId', sql.Int)
      .execute('dbo.usp_SaveGame');
    res.json({ gameId: r.output.GameId, isNew: !!r.output.IsNew, reviewId: r.output.ReviewId });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/games', async (req, res) => {
  const limit = Math.min(500, Math.max(1, int(req.query.limit) || 100));
  const player = str(req.query.player, 64);
  try {
    const pool = await getPool();
    const r = await pool.request()
      .input('Limit', sql.Int, limit)
      .input('Player', sql.NVarChar(70), player ? `%${player.replace(/[[%_]/g, '[$&]')}%` : null)
      .query(`SELECT TOP (@Limit) * FROM dbo.v_games
              WHERE @Player IS NULL OR white LIKE @Player OR black LIKE @Player
              ORDER BY played_on DESC, game_id DESC`);
    res.json(r.recordset.map(plain));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/games/:id', async (req, res) => {
  try {
    const pool = await getPool();
    const r = await pool.request().input('Id', sql.Int, int(req.params.id))
      .query('SELECT g.*, p.pgn_text FROM dbo.v_games g JOIN dbo.pgns p ON p.game_id = g.game_id WHERE g.game_id = @Id');
    if (!r.recordset.length) return res.status(404).json({ error: 'Game not found' });
    res.json(plain(r.recordset[0]));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/players', async (req, res) => {
  try {
    const pool = await getPool();
    const r = await pool.request().query('SELECT * FROM dbo.v_player_results ORDER BY games DESC');
    res.json(r.recordset.map(plain));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/players/:username', async (req, res) => {
  try {
    const pool = await getPool();
    const r = await pool.request().input('Username', sql.NVarChar(64), str(req.params.username, 64))
      .execute('dbo.usp_PlayerReport');
    const [results, accuracy, classes, openings, games, profile = [], history = []] = r.recordsets;
    if (!results.length) return res.status(404).json({ error: 'Player not found' });
    res.json({
      results: plain(results[0]), accuracy: accuracy[0] ? plain(accuracy[0]) : null,
      classes: classes.map(plain), openings: openings.map(plain), recent: games.map(plain),
      profile: profile[0] ? plain(profile[0]) : null, ratingHistory: history.map(plain),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Update player details / set a rating by hand (same rules as dbo.usp_UpdatePlayer)
app.patch('/api/players/:username', async (req, res) => {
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
    res.json(r.recordset && r.recordset[0] ? plain(r.recordset[0]) : {});
  } catch (e) { res.status(e.number >= 50000 ? 400 : 500).json({ error: e.message }); }
});

app.listen(PORT, () => {
  const where = WINDOWS_AUTH ? `Windows auth, ${DB_SERVER}${DB_INSTANCE ? '\\' + DB_INSTANCE : ''}` : `${config.user}@${DB_SERVER}${DB_INSTANCE ? '\\' + DB_INSTANCE : ':' + config.port}`;
  console.log(`Chess Coach running at http://localhost:${PORT}  (SQL Server: ${where}, database ${DB_NAME})`);
  getPool().then(() => console.log('SQL Server connection OK')).catch((e) => console.error('SQL Server connection FAILED:', e.message));
});
