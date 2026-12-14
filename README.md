# Chess Coach + SQL Server

The app (`public/index.html`) reviews games with Stockfish. This small Node.js server serves the app and stores every game in a SQL Server database called `chess`.

## 1. Create the database (once)

In SSMS, connected to your SQL Server 2025 instance as an admin:
**File → Open → `db/schema.sql` → Execute (F5)**.
It creates the `chess` database if needed, plus the tables, views and stored procedures. It's safe to run again.

## 2. Install Node.js

Node.js 20.6 or newer from https://nodejs.org (LTS installer).

## 3. Configure

```
cd chess-coach
copy .env.example .env
```

**Option A: Windows authentication (default, simplest).** Leave `DB_AUTH=windows`. The app connects as your Windows account through the Microsoft ODBC driver.
- Needs **ODBC Driver 18 for SQL Server** (usually installed with SQL Server/SSMS). If you only have 17, set `DB_ODBC_DRIVER=ODBC Driver 17 for SQL Server`.
- Named instance (e.g. `SQLEXPRESS`)? Set `DB_INSTANCE`.

**Option B: SQL login.**
1. In SSMS: right-click the server → Properties → Security → **SQL Server and Windows Authentication mode**, then restart the service.
2. In **SQL Server Configuration Manager** → SQL Server Network Configuration → Protocols → enable **TCP/IP**, then restart the service. A fresh Developer install has it off.
3. Edit the password in `db/create_app_login.sql` and run it. It creates `chess_app` with SELECT + EXECUTE on `dbo` only.
4. In `.env`: `DB_AUTH=sql`, `DB_USER=chess_app`, `DB_PASSWORD=…`.

## 4. Start

```
npm install
npm start
```

Open **http://localhost:3000**. The header shows a green dot with “Database “chess” connected”.
Opening `index.html` by double-click still works, but nothing is saved in that mode.

## What gets saved, and when

| When | Tables |
|---|---|
| A review finishes (pasted PGN or “My games”) | `players`, `games`, `pgns`, `game_reviews`, `review_moves` |
| A bot game ends (win, loss, draw or resign) | `players` (incl. `Bot 1250` etc.), `games`, `pgns` |
| “Review this game” after a bot game | adds the review to the same game |

Everything goes through **`dbo.usp_SaveGame`** in one transaction: the server sends one JSON document and the procedure reads it with `OPENJSON`.
The same game is never stored twice (`games.game_hash` is unique); reviewing again updates it. Opening-study lines are not saved.

## Objects

**Tables**
- **players**: every username seen as White or Black (bots: `is_bot = 1`, `bot_elo`).
- **games**: players, ratings, date, result, time control, ECO, opening.
- **pgns**: original PGN text, headers as JSON, move list.
- **game_reviews**: accuracy, game rating, opening/middlegame/endgame accuracy per side.
- **review_moves**: every half-move with its label, evaluations and the engine's best move.

- **player_ratings**: current rating per player and time class (bullet / blitz / rapid / daily).

**Views:** `v_games`, `v_latest_review`, `v_player_games`, `v_player_results`, `v_player_accuracy`, `v_player_move_classes`, `v_player_openings`, `v_rating_history`, `v_player_profile`

**Procedures:** `usp_SaveGame`, `usp_SavePlayer`, `usp_RefreshPlayerRatings`, `usp_UpdatePlayer`, `usp_PlayerReport`
**Function:** `fn_TimeClass` (`'900+10'` → rapid, `'180'` → blitz, `'60'` → bullet, `'1/86400'` → daily)

## How ratings stay up to date

- Every saved game records both players' Elo (`games.white_elo / black_elo`) and its time class.
- `usp_SaveGame` then runs `usp_RefreshPlayerRatings` for both players: in each time class, the **most recently played** game sets the rating, so importing an old game never overwrites a newer rating.
- `players.latest_rating` = the rating in the time class played most recently.
- To set details or a rating by hand (kept until a newer game arrives):

```sql
EXEC dbo.usp_UpdatePlayer @Username = N'Siddhesh2608', @DisplayName = N'Siddhesh Sheth', @Country = N'India';
EXEC dbo.usp_UpdatePlayer @Username = N'Siddhesh2608', @TimeClass = 'rapid', @Rating = 915;
EXEC dbo.usp_UpdatePlayer @Username = N'oldname', @NewUsername = N'newname';   -- chess.com username change
EXEC dbo.usp_RefreshPlayerRatings;                                              -- recalc everyone from games
SELECT * FROM dbo.v_player_profile;
SELECT * FROM dbo.v_rating_history WHERE username = N'Siddhesh2608' ORDER BY played_on;
```

Upgrading an existing database: just run `db/schema.sql` again. It adds the new columns and objects and backfills ratings.

```sql
USE chess;
SELECT * FROM dbo.v_games ORDER BY played_on DESC;
SELECT * FROM dbo.v_player_results;
SELECT * FROM dbo.v_player_move_classes WHERE username = N'Siddhesh2608';
EXEC dbo.usp_PlayerReport @Username = N'Siddhesh2608';
```

## API (used by the app)

- `GET  /api/health`
- `POST /api/games`: save a game, with an optional review
- `GET  /api/games?player=name&limit=100`
- `GET  /api/games/:id`: one game with its PGN
- `GET  /api/players`, `GET /api/players/:username` (stats, ratings, rating history)
- `PATCH /api/players/:username`: body `{displayName, country, newUsername, timeClass, rating, ratingDate}` → `usp_UpdatePlayer`

## Troubleshooting

- **Data source name not found / driver not found**: install ODBC Driver 18, or set `DB_ODBC_DRIVER` to the version you have (ODBC Data Sources app → Drivers tab).
- **msnodesqlv8 failed to install**: use Option B (SQL login), which doesn't need it.
- **Failed to connect to localhost:1433**: TCP/IP is disabled or the service is stopped (Option B, step 2).
- **Login failed for user 'chess_app'**: mixed-mode auth isn't on, or the password differs from `.env`.
- **Cannot open database "chess"**: run `db/schema.sql` first.
- **"Unknown file .env"**: create `.env` from `.env.example`.
