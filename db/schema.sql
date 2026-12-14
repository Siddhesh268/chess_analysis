/* =====================================================================
   Chess Coach database  (SQL Server 2016+; written for SQL Server 2025)
   Run in SSMS (connected as sysadmin): open this file > Execute (F5).
   Safe to run again: IF NOT EXISTS / CREATE OR ALTER everywhere.
   ===================================================================== */
IF DB_ID(N'chess') IS NULL
    CREATE DATABASE chess;
GO
USE chess;
GO

/* ---------------------------------------------------------------------
   players: every person or bot that appears in any game
   --------------------------------------------------------------------- */
IF OBJECT_ID(N'dbo.players', N'U') IS NULL
CREATE TABLE dbo.players (
    player_id      INT IDENTITY(1,1) NOT NULL,
    username       NVARCHAR(64)      NOT NULL,
    platform       VARCHAR(32)       NOT NULL CONSTRAINT df_players_platform DEFAULT ('other'),  -- chess.com, lichess, chess-coach (bots), other
    is_bot         BIT               NOT NULL CONSTRAINT df_players_is_bot DEFAULT (0),
    bot_elo        SMALLINT          NULL,
    latest_rating  SMALLINT          NULL,
    first_seen_at  DATETIME2(0)      NOT NULL CONSTRAINT df_players_first_seen DEFAULT (SYSDATETIME()),
    last_seen_at   DATETIME2(0)      NOT NULL CONSTRAINT df_players_last_seen DEFAULT (SYSDATETIME()),
    CONSTRAINT pk_players PRIMARY KEY CLUSTERED (player_id),
    CONSTRAINT uq_players_username UNIQUE (username)
);
GO

/* ---------------------------------------------------------------------
   games: one row per unique game (duplicates blocked by game_hash)
   --------------------------------------------------------------------- */
IF OBJECT_ID(N'dbo.games', N'U') IS NULL
CREATE TABLE dbo.games (
    game_id          INT IDENTITY(1,1) NOT NULL,
    game_hash        CHAR(64)          NOT NULL,     -- SHA-256 of players + date + moves
    source           VARCHAR(12)       NOT NULL CONSTRAINT df_games_source DEFAULT ('pgn_import'),
    site             NVARCHAR(100)     NULL,
    event            NVARCHAR(150)     NULL,
    game_url         NVARCHAR(255)     NULL,
    played_on        DATE              NULL,
    start_time_utc   TIME(0)           NULL,
    white_player_id  INT               NOT NULL,
    black_player_id  INT               NOT NULL,
    white_elo        SMALLINT          NULL,
    black_elo        SMALLINT          NULL,
    result           VARCHAR(7)        NOT NULL CONSTRAINT df_games_result DEFAULT ('*'),
    termination      NVARCHAR(150)     NULL,
    time_control     VARCHAR(20)       NULL,
    eco              VARCHAR(3)        NULL,
    opening_name     NVARCHAR(150)     NULL,
    start_fen        VARCHAR(100)      NULL,         -- NULL = normal starting position
    ply_count        SMALLINT          NOT NULL,
    created_at       DATETIME2(0)      NOT NULL CONSTRAINT df_games_created DEFAULT (SYSDATETIME()),
    CONSTRAINT pk_games PRIMARY KEY CLUSTERED (game_id),
    CONSTRAINT uq_games_hash UNIQUE (game_hash),
    CONSTRAINT ck_games_source CHECK (source IN ('pgn_import','bot_game')),
    CONSTRAINT ck_games_result CHECK (result IN ('1-0','0-1','1/2-1/2','*')),
    CONSTRAINT fk_games_white FOREIGN KEY (white_player_id) REFERENCES dbo.players (player_id),
    CONSTRAINT fk_games_black FOREIGN KEY (black_player_id) REFERENCES dbo.players (player_id)
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_games_white' AND object_id = OBJECT_ID(N'dbo.games'))
    CREATE INDEX ix_games_white ON dbo.games (white_player_id, played_on);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_games_black' AND object_id = OBJECT_ID(N'dbo.games'))
    CREATE INDEX ix_games_black ON dbo.games (black_player_id, played_on);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_games_played_on' AND object_id = OBJECT_ID(N'dbo.games'))
    CREATE INDEX ix_games_played_on ON dbo.games (played_on DESC, game_id DESC);
GO

/* ---------------------------------------------------------------------
   pgns: original PGN text, kept apart from the game metadata
   --------------------------------------------------------------------- */
IF OBJECT_ID(N'dbo.pgns', N'U') IS NULL
CREATE TABLE dbo.pgns (
    game_id     INT            NOT NULL,
    pgn_text    NVARCHAR(MAX)  NOT NULL,
    headers     NVARCHAR(MAX)  NULL,                 -- every [Tag "value"] pair as JSON
    moves_san   NVARCHAR(MAX)  NOT NULL,             -- "e4 e5 Nf3 Nc6 ..."
    created_at  DATETIME2(0)   NOT NULL CONSTRAINT df_pgns_created DEFAULT (SYSDATETIME()),
    updated_at  DATETIME2(0)   NOT NULL CONSTRAINT df_pgns_updated DEFAULT (SYSDATETIME()),
    CONSTRAINT pk_pgns PRIMARY KEY CLUSTERED (game_id),
    CONSTRAINT ck_pgns_headers_json CHECK (headers IS NULL OR ISJSON(headers) = 1),
    CONSTRAINT fk_pgns_game FOREIGN KEY (game_id) REFERENCES dbo.games (game_id) ON DELETE CASCADE
);
GO

/* ---------------------------------------------------------------------
   game_reviews: one engine review per game + engine + depth
   --------------------------------------------------------------------- */
IF OBJECT_ID(N'dbo.game_reviews', N'U') IS NULL
CREATE TABLE dbo.game_reviews (
    review_id             INT IDENTITY(1,1) NOT NULL,
    game_id               INT           NOT NULL,
    engine                VARCHAR(40)   NOT NULL CONSTRAINT df_reviews_engine DEFAULT ('Stockfish 10'),
    depth                 TINYINT       NOT NULL,
    white_accuracy        DECIMAL(5,2)  NULL,
    black_accuracy        DECIMAL(5,2)  NULL,
    white_game_rating     SMALLINT      NULL,
    black_game_rating     SMALLINT      NULL,
    white_opening_acc     DECIMAL(5,2)  NULL,
    white_middlegame_acc  DECIMAL(5,2)  NULL,
    white_endgame_acc     DECIMAL(5,2)  NULL,
    black_opening_acc     DECIMAL(5,2)  NULL,
    black_middlegame_acc  DECIMAL(5,2)  NULL,
    black_endgame_acc     DECIMAL(5,2)  NULL,
    reviewed_at           DATETIME2(0)  NOT NULL CONSTRAINT df_reviews_reviewed DEFAULT (SYSDATETIME()),
    CONSTRAINT pk_game_reviews PRIMARY KEY CLUSTERED (review_id),
    CONSTRAINT uq_reviews_game_engine_depth UNIQUE (game_id, engine, depth),
    CONSTRAINT fk_reviews_game FOREIGN KEY (game_id) REFERENCES dbo.games (game_id) ON DELETE CASCADE
);
GO

/* ---------------------------------------------------------------------
   review_moves: every half-move with label and evaluations
   evals = centipawns from White's view (mate scores stored as +/-100000 minus distance);
   mate_* = moves to mate, positive when White mates
   --------------------------------------------------------------------- */
IF OBJECT_ID(N'dbo.review_moves', N'U') IS NULL
CREATE TABLE dbo.review_moves (
    review_id       INT            NOT NULL,
    ply             SMALLINT       NOT NULL,          -- 1 = White's first move
    move_number     SMALLINT       NOT NULL,
    color           CHAR(1)        NOT NULL,
    san             NVARCHAR(10)   NOT NULL,
    uci             VARCHAR(5)     NOT NULL,
    fen_before      VARCHAR(100)   NOT NULL,
    classification  VARCHAR(12)    NULL,
    eval_before_cp  INT            NULL,
    mate_before     SMALLINT       NULL,
    eval_after_cp   INT            NULL,
    mate_after      SMALLINT       NULL,
    best_uci        VARCHAR(5)     NULL,
    best_san        NVARCHAR(10)   NULL,
    ep_loss         DECIMAL(6,4)   NULL,              -- expected points lost by this move
    CONSTRAINT pk_review_moves PRIMARY KEY CLUSTERED (review_id, ply),
    CONSTRAINT ck_review_moves_color CHECK (color IN ('w','b')),
    CONSTRAINT ck_review_moves_class CHECK (classification IN
        ('brilliant','great','best','excellent','good','book','forced','inaccuracy','mistake','miss','blunder')),
    CONSTRAINT fk_review_moves_review FOREIGN KEY (review_id) REFERENCES dbo.game_reviews (review_id) ON DELETE CASCADE
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_review_moves_class' AND object_id = OBJECT_ID(N'dbo.review_moves'))
    CREATE INDEX ix_review_moves_class ON dbo.review_moves (classification) INCLUDE (color);
GO

/* =====================================================================
   Ratings (v2) — added columns are guarded so this script upgrades an existing database
   ===================================================================== */
IF COL_LENGTH(N'dbo.players', N'display_name') IS NULL
    ALTER TABLE dbo.players ADD display_name NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.players', N'country') IS NULL
    ALTER TABLE dbo.players ADD country NVARCHAR(60) NULL;
IF COL_LENGTH(N'dbo.games', N'time_class') IS NULL
    ALTER TABLE dbo.games ADD time_class VARCHAR(10) NULL;     -- bullet / blitz / rapid / daily, from time_control
GO

-- chess.com style time class: estimated game length = base + 40 x increment
CREATE OR ALTER FUNCTION dbo.fn_TimeClass (@TimeControl VARCHAR(20))
RETURNS VARCHAR(10)
WITH SCHEMABINDING
AS
BEGIN
    IF @TimeControl IS NULL OR @TimeControl IN ('', '-', '?') RETURN NULL;
    IF @TimeControl LIKE '%/%' RETURN 'daily';                 -- e.g. 1/86400
    DECLARE @p INT = CHARINDEX('+', @TimeControl + '+');
    DECLARE @base INT = TRY_CAST(LEFT(@TimeControl, @p - 1) AS INT),
            @inc  INT = ISNULL(TRY_CAST(NULLIF(SUBSTRING(@TimeControl, @p + 1, 10), '') AS INT), 0);
    IF @base IS NULL RETURN NULL;
    DECLARE @est INT = @base + 40 * @inc;
    RETURN CASE WHEN @est < 180 THEN 'bullet' WHEN @est < 600 THEN 'blitz' ELSE 'rapid' END;
END;
GO

UPDATE dbo.games SET time_class = dbo.fn_TimeClass(time_control)
 WHERE time_class IS NULL AND time_control IS NOT NULL;
GO

/* player_ratings: current rating per player and time class.
   source = 'game'   -> taken from the player's most recent game in that time class
          = 'manual' -> set with dbo.usp_UpdatePlayer; kept until a newer game arrives */
IF OBJECT_ID(N'dbo.player_ratings', N'U') IS NULL
CREATE TABLE dbo.player_ratings (
    player_id   INT           NOT NULL,
    time_class  VARCHAR(10)   NOT NULL,
    rating      SMALLINT      NOT NULL,
    as_of_date  DATE          NULL,
    source      VARCHAR(6)    NOT NULL CONSTRAINT df_player_ratings_source DEFAULT ('game'),
    game_id     INT           NULL,
    updated_at  DATETIME2(0)  NOT NULL CONSTRAINT df_player_ratings_updated DEFAULT (SYSDATETIME()),
    CONSTRAINT pk_player_ratings PRIMARY KEY CLUSTERED (player_id, time_class),
    CONSTRAINT ck_player_ratings_class  CHECK (time_class IN ('bullet','blitz','rapid','daily','other')),
    CONSTRAINT ck_player_ratings_source CHECK (source IN ('game','manual')),
    CONSTRAINT fk_player_ratings_player FOREIGN KEY (player_id) REFERENCES dbo.players (player_id) ON DELETE CASCADE,
    CONSTRAINT fk_player_ratings_game   FOREIGN KEY (game_id)   REFERENCES dbo.games (game_id) ON DELETE SET NULL
);
GO

/* =====================================================================
   Accounts (v3): app users, sessions, which games each user can see, audit log
   ===================================================================== */
IF OBJECT_ID(N'dbo.app_users', N'U') IS NULL
CREATE TABLE dbo.app_users (
    user_id         INT IDENTITY(1,1) NOT NULL,
    login_name      NVARCHAR(64)   NOT NULL,
    display_name    NVARCHAR(100)  NOT NULL,
    password_hash   VARCHAR(200)   NOT NULL,              -- scrypt$N$salt$hash (never the password)
    role            VARCHAR(10)    NOT NULL CONSTRAINT df_app_users_role DEFAULT ('user'),
    chess_username  NVARCHAR(64)   NULL,                  -- links the account to players.username
    is_active       BIT            NOT NULL CONSTRAINT df_app_users_active DEFAULT (1),
    failed_logins   TINYINT        NOT NULL CONSTRAINT df_app_users_failed DEFAULT (0),
    locked_until    DATETIME2(0)   NULL,                  -- UTC
    created_at      DATETIME2(0)   NOT NULL CONSTRAINT df_app_users_created DEFAULT (SYSUTCDATETIME()),
    last_login_at   DATETIME2(0)   NULL,                  -- UTC
    CONSTRAINT pk_app_users PRIMARY KEY CLUSTERED (user_id),
    CONSTRAINT uq_app_users_login UNIQUE (login_name),
    CONSTRAINT ck_app_users_role CHECK (role IN ('admin','user'))
);
GO

IF OBJECT_ID(N'dbo.app_sessions', N'U') IS NULL
CREATE TABLE dbo.app_sessions (
    token_hash    CHAR(64)       NOT NULL,                -- SHA-256 of the cookie token
    user_id       INT            NOT NULL,
    created_at    DATETIME2(0)   NOT NULL CONSTRAINT df_app_sessions_created DEFAULT (SYSUTCDATETIME()),
    expires_at    DATETIME2(0)   NOT NULL,
    last_seen_at  DATETIME2(0)   NOT NULL CONSTRAINT df_app_sessions_seen DEFAULT (SYSUTCDATETIME()),
    ip            VARCHAR(45)    NULL,
    user_agent    NVARCHAR(200)  NULL,
    CONSTRAINT pk_app_sessions PRIMARY KEY CLUSTERED (token_hash),
    CONSTRAINT fk_app_sessions_user FOREIGN KEY (user_id) REFERENCES dbo.app_users (user_id) ON DELETE CASCADE
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_app_sessions_user' AND object_id = OBJECT_ID(N'dbo.app_sessions'))
    CREATE INDEX ix_app_sessions_user ON dbo.app_sessions (user_id, expires_at);
GO

-- which games each account can see (a game two users both import is stored once, linked twice)
IF OBJECT_ID(N'dbo.user_games', N'U') IS NULL
CREATE TABLE dbo.user_games (
    user_id   INT           NOT NULL,
    game_id   INT           NOT NULL,
    added_at  DATETIME2(0)  NOT NULL CONSTRAINT df_user_games_added DEFAULT (SYSUTCDATETIME()),
    CONSTRAINT pk_user_games PRIMARY KEY CLUSTERED (user_id, game_id),
    CONSTRAINT fk_user_games_user FOREIGN KEY (user_id) REFERENCES dbo.app_users (user_id) ON DELETE CASCADE,
    CONSTRAINT fk_user_games_game FOREIGN KEY (game_id) REFERENCES dbo.games (game_id) ON DELETE CASCADE
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_user_games_game' AND object_id = OBJECT_ID(N'dbo.user_games'))
    CREATE INDEX ix_user_games_game ON dbo.user_games (game_id);
GO

IF OBJECT_ID(N'dbo.audit_log', N'U') IS NULL
CREATE TABLE dbo.audit_log (
    log_id      BIGINT IDENTITY(1,1) NOT NULL,
    at          DATETIME2(0)   NOT NULL CONSTRAINT df_audit_log_at DEFAULT (SYSUTCDATETIME()),   -- UTC
    user_id     INT            NULL,
    login_name  NVARCHAR(64)   NULL,
    action      VARCHAR(30)    NOT NULL,
    target      NVARCHAR(200)  NULL,
    details     NVARCHAR(MAX)  NULL,
    ip          VARCHAR(45)    NULL,
    CONSTRAINT pk_audit_log PRIMARY KEY CLUSTERED (log_id),
    CONSTRAINT ck_audit_log_details CHECK (details IS NULL OR ISJSON(details) = 1),
    CONSTRAINT fk_audit_log_user FOREIGN KEY (user_id) REFERENCES dbo.app_users (user_id) ON DELETE SET NULL
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_audit_log_user' AND object_id = OBJECT_ID(N'dbo.audit_log'))
    CREATE INDEX ix_audit_log_user ON dbo.audit_log (user_id, log_id DESC);
GO

/* =====================================================================
   Views
   ===================================================================== */
CREATE OR ALTER VIEW dbo.v_latest_review AS
SELECT r.*
FROM (SELECT gr.*, ROW_NUMBER() OVER (PARTITION BY gr.game_id ORDER BY gr.reviewed_at DESC, gr.review_id DESC) AS rn
      FROM dbo.game_reviews gr) r
WHERE r.rn = 1;
GO

CREATE OR ALTER VIEW dbo.v_games AS
SELECT g.game_id, g.played_on, g.start_time_utc, g.source, g.site,
       w.username AS white, b.username AS black,
       g.white_elo, g.black_elo, g.result, g.termination, g.time_control,
       g.eco, g.opening_name, g.ply_count,
       r.white_accuracy, r.black_accuracy, r.depth AS review_depth, g.created_at
FROM dbo.games g
JOIN dbo.players w ON w.player_id = g.white_player_id
JOIN dbo.players b ON b.player_id = g.black_player_id
LEFT JOIN dbo.v_latest_review r ON r.game_id = g.game_id;
GO

-- one row per (player, game) from the player's point of view; the other views build on it
CREATE OR ALTER VIEW dbo.v_player_games AS
SELECT p.player_id, p.username, p.is_bot, g.game_id, g.played_on,
       x.played_as,
       CASE WHEN g.result = '1/2-1/2' THEN 'draw'
            WHEN (x.played_as = 'white' AND g.result = '1-0') OR (x.played_as = 'black' AND g.result = '0-1') THEN 'win'
            WHEN g.result = '*' THEN 'unfinished'
            ELSE 'loss' END AS outcome,
       COALESCE(g.opening_name, g.eco, N'Unknown') AS opening
FROM dbo.games g
CROSS APPLY (VALUES ('white', g.white_player_id), ('black', g.black_player_id)) x (played_as, player_id)
JOIN dbo.players p ON p.player_id = x.player_id;
GO

CREATE OR ALTER VIEW dbo.v_player_results AS
SELECT pg.player_id, pg.username, pg.is_bot, p.latest_rating,
       COUNT(*)                                          AS games,
       SUM(CASE WHEN pg.outcome = 'win'  THEN 1 ELSE 0 END) AS wins,
       SUM(CASE WHEN pg.outcome = 'loss' THEN 1 ELSE 0 END) AS losses,
       SUM(CASE WHEN pg.outcome = 'draw' THEN 1 ELSE 0 END) AS draws,
       MAX(pg.played_on)                                 AS last_game_on
FROM dbo.v_player_games pg
JOIN dbo.players p ON p.player_id = pg.player_id
GROUP BY pg.player_id, pg.username, pg.is_bot, p.latest_rating;
GO

CREATE OR ALTER VIEW dbo.v_player_accuracy AS
SELECT pg.username,
       COUNT(*) AS reviewed_games,
       CAST(AVG(CASE WHEN pg.played_as = 'white' THEN r.white_accuracy       ELSE r.black_accuracy       END) AS DECIMAL(5,1)) AS avg_accuracy,
       CAST(AVG(CASE WHEN pg.played_as = 'white' THEN r.white_opening_acc    ELSE r.black_opening_acc    END) AS DECIMAL(5,1)) AS avg_opening,
       CAST(AVG(CASE WHEN pg.played_as = 'white' THEN r.white_middlegame_acc ELSE r.black_middlegame_acc END) AS DECIMAL(5,1)) AS avg_middlegame,
       CAST(AVG(CASE WHEN pg.played_as = 'white' THEN r.white_endgame_acc    ELSE r.black_endgame_acc    END) AS DECIMAL(5,1)) AS avg_endgame
FROM dbo.v_player_games pg
JOIN dbo.v_latest_review r ON r.game_id = pg.game_id
GROUP BY pg.username;
GO

CREATE OR ALTER VIEW dbo.v_player_move_classes AS
SELECT pg.username, rm.classification, COUNT(*) AS moves
FROM dbo.v_player_games pg
JOIN dbo.v_latest_review r ON r.game_id = pg.game_id
JOIN dbo.review_moves rm   ON rm.review_id = r.review_id
                          AND rm.color = LEFT(pg.played_as, 1)
WHERE rm.classification IS NOT NULL
GROUP BY pg.username, rm.classification;
GO

CREATE OR ALTER VIEW dbo.v_player_openings AS
SELECT pg.username, pg.opening, pg.played_as,
       COUNT(*)                                          AS games,
       SUM(CASE WHEN pg.outcome = 'win'  THEN 1 ELSE 0 END) AS wins,
       SUM(CASE WHEN pg.outcome = 'draw' THEN 1 ELSE 0 END) AS draws,
       CAST(100.0 * AVG(CASE pg.outcome WHEN 'win' THEN 1.0 WHEN 'draw' THEN 0.5 ELSE 0.0 END) AS DECIMAL(5,1)) AS score_pct
FROM dbo.v_player_games pg
GROUP BY pg.username, pg.opening, pg.played_as;
GO

-- every rating a player had, game by game (for charts)
CREATE OR ALTER VIEW dbo.v_rating_history AS
SELECT p.player_id, p.username, g.game_id, g.played_on, g.start_time_utc,
       COALESCE(g.time_class, 'other') AS time_class,
       x.rating, o.username AS opponent, x.opp_rating AS opponent_rating, x.played_as, g.result
FROM dbo.games g
CROSS APPLY (VALUES ('white', g.white_player_id, g.white_elo, g.black_player_id, g.black_elo),
                    ('black', g.black_player_id, g.black_elo, g.white_player_id, g.white_elo))
            x (played_as, player_id, rating, opp_id, opp_rating)
JOIN dbo.players p ON p.player_id = x.player_id
JOIN dbo.players o ON o.player_id = x.opp_id
WHERE x.rating IS NOT NULL;
GO

-- one row per player: details + current rating in each time class + record
CREATE OR ALTER VIEW dbo.v_player_profile AS
SELECT p.player_id, p.username, p.display_name, p.country, p.platform, p.is_bot, p.bot_elo,
       p.latest_rating,
       MAX(CASE WHEN r.time_class = 'bullet' THEN r.rating END) AS bullet_rating,
       MAX(CASE WHEN r.time_class = 'blitz'  THEN r.rating END) AS blitz_rating,
       MAX(CASE WHEN r.time_class = 'rapid'  THEN r.rating END) AS rapid_rating,
       MAX(CASE WHEN r.time_class = 'daily'  THEN r.rating END) AS daily_rating,
       MAX(r.as_of_date) AS rating_as_of,
       pr.games, pr.wins, pr.losses, pr.draws,
       p.first_seen_at, p.last_seen_at
FROM dbo.players p
LEFT JOIN dbo.player_ratings  r  ON r.player_id = p.player_id
LEFT JOIN dbo.v_player_results pr ON pr.player_id = p.player_id
GROUP BY p.player_id, p.username, p.display_name, p.country, p.platform, p.is_bot, p.bot_elo,
         p.latest_rating, pr.games, pr.wins, pr.losses, pr.draws, p.first_seen_at, p.last_seen_at;
GO

/* =====================================================================
   Stored procedures
   ===================================================================== */

-- insert a player the first time they appear; refresh rating afterwards
CREATE OR ALTER PROCEDURE dbo.usp_SavePlayer
    @Username NVARCHAR(64),
    @Platform VARCHAR(32),
    @IsBot    BIT,
    @BotElo   SMALLINT = NULL,
    @Rating   SMALLINT = NULL,
    @PlayerId INT OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    SET @PlayerId = NULL;
    SELECT @PlayerId = player_id FROM dbo.players WITH (UPDLOCK, HOLDLOCK) WHERE username = @Username;
    IF @PlayerId IS NULL
    BEGIN
        INSERT dbo.players (username, platform, is_bot, bot_elo, latest_rating)
        VALUES (@Username, @Platform, @IsBot, @BotElo, @Rating);
        SET @PlayerId = SCOPE_IDENTITY();
    END
    ELSE
        UPDATE dbo.players SET last_seen_at = SYSDATETIME() WHERE player_id = @PlayerId;
        -- ratings are maintained by dbo.usp_RefreshPlayerRatings (newest game wins, not last imported)
END;
GO

/* Recalculate current ratings from games: per time class, the player's most recent game sets the rating.
   A manual rating (usp_UpdatePlayer) is kept until a game played on/after its date arrives.
   @PlayerId NULL = every player.   EXEC dbo.usp_RefreshPlayerRatings;  */
CREATE OR ALTER PROCEDURE dbo.usp_RefreshPlayerRatings
    @PlayerId INT = NULL
AS
BEGIN
    SET NOCOUNT ON;

    WITH r AS (
        SELECT x.player_id, COALESCE(g.time_class, 'other') AS time_class, x.rating, g.played_on, g.game_id,
               ROW_NUMBER() OVER (PARTITION BY x.player_id, COALESCE(g.time_class, 'other')
                                  ORDER BY g.played_on DESC, g.start_time_utc DESC, g.game_id DESC) AS rn
        FROM dbo.games g
        CROSS APPLY (VALUES (g.white_player_id, g.white_elo), (g.black_player_id, g.black_elo)) x (player_id, rating)
        WHERE x.rating IS NOT NULL AND (@PlayerId IS NULL OR x.player_id = @PlayerId)
    )
    MERGE dbo.player_ratings WITH (HOLDLOCK) AS t
    USING (SELECT player_id, time_class, rating, played_on, game_id FROM r WHERE rn = 1) AS s
       ON t.player_id = s.player_id AND t.time_class = s.time_class
    WHEN MATCHED AND (t.source = 'game' OR s.played_on >= t.as_of_date OR t.as_of_date IS NULL) THEN
        UPDATE SET rating = s.rating, as_of_date = s.played_on, source = 'game',
                   game_id = s.game_id, updated_at = SYSDATETIME()
    WHEN NOT MATCHED BY TARGET THEN
        INSERT (player_id, time_class, rating, as_of_date, source, game_id)
        VALUES (s.player_id, s.time_class, s.rating, s.played_on, 'game', s.game_id)
    WHEN NOT MATCHED BY SOURCE AND t.source = 'game' AND (@PlayerId IS NULL OR t.player_id = @PlayerId) THEN
        DELETE;                                   -- the games behind this rating were deleted

    -- players.latest_rating = rating in the time class played most recently
    UPDATE p
       SET latest_rating = x.rating
      FROM dbo.players p
     CROSS APPLY (SELECT TOP (1) pr.rating FROM dbo.player_ratings pr
                   WHERE pr.player_id = p.player_id
                   ORDER BY pr.as_of_date DESC, pr.updated_at DESC) x
     WHERE @PlayerId IS NULL OR p.player_id = @PlayerId;
END;
GO

/* Update a player's details and/or set a rating by hand. Only the parameters you pass are changed.
   EXEC dbo.usp_UpdatePlayer @Username = N'Siddhesh2608', @DisplayName = N'Siddhesh Sheth', @Country = N'India';
   EXEC dbo.usp_UpdatePlayer @Username = N'Siddhesh2608', @TimeClass = 'rapid', @Rating = 915;
   EXEC dbo.usp_UpdatePlayer @Username = N'oldname', @NewUsername = N'newname';            -- chess.com rename */
CREATE OR ALTER PROCEDURE dbo.usp_UpdatePlayer
    @Username    NVARCHAR(64),
    @NewUsername NVARCHAR(64)  = NULL,
    @DisplayName NVARCHAR(100) = NULL,
    @Country     NVARCHAR(60)  = NULL,
    @Platform    VARCHAR(32)   = NULL,
    @TimeClass   VARCHAR(10)   = NULL,
    @Rating      SMALLINT      = NULL,
    @RatingDate  DATE          = NULL
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;
    DECLARE @Id INT = (SELECT player_id FROM dbo.players WHERE username = @Username);
    IF @Id IS NULL
        THROW 50010, N'Player not found.', 1;
    IF @Rating IS NOT NULL AND (@TimeClass IS NULL OR @TimeClass NOT IN ('bullet','blitz','rapid','daily','other'))
        THROW 50011, N'Pass @TimeClass (bullet, blitz, rapid, daily or other) together with @Rating.', 1;
    IF @Rating IS NOT NULL AND (@Rating < 100 OR @Rating > 3500)
        THROW 50012, N'@Rating must be between 100 and 3500.', 1;
    IF @NewUsername IS NOT NULL AND EXISTS (SELECT 1 FROM dbo.players WHERE username = @NewUsername AND player_id <> @Id)
        THROW 50013, N'That username already belongs to another player.', 1;

    BEGIN TRANSACTION;
    UPDATE dbo.players
       SET username     = COALESCE(@NewUsername, username),
           display_name = COALESCE(@DisplayName, display_name),
           country      = COALESCE(@Country, country),
           platform     = COALESCE(@Platform, platform),
           last_seen_at = SYSDATETIME()
     WHERE player_id = @Id;

    IF @Rating IS NOT NULL
    BEGIN
        DECLARE @AsOf DATE = COALESCE(@RatingDate, CAST(SYSDATETIME() AS DATE));
        MERGE dbo.player_ratings WITH (HOLDLOCK) AS t
        USING (SELECT @Id AS player_id, @TimeClass AS time_class) AS s
           ON t.player_id = s.player_id AND t.time_class = s.time_class
        WHEN MATCHED THEN
            UPDATE SET rating = @Rating, as_of_date = @AsOf, source = 'manual', game_id = NULL, updated_at = SYSDATETIME()
        WHEN NOT MATCHED THEN
            INSERT (player_id, time_class, rating, as_of_date, source)
            VALUES (@Id, @TimeClass, @Rating, @AsOf, 'manual');
        UPDATE dbo.players SET latest_rating = @Rating WHERE player_id = @Id;
    END
    COMMIT TRANSACTION;

    SELECT * FROM dbo.v_player_profile WHERE player_id = @Id;
END;
GO

/* Save a whole game in one transaction: players, game, PGN and (optionally) its review.
   @Game is the JSON the app server sends; see server.js > buildPayload(). */
CREATE OR ALTER PROCEDURE dbo.usp_SaveGame
    @Game     NVARCHAR(MAX),
    @GameId   INT OUTPUT,
    @IsNew    BIT OUTPUT,
    @ReviewId INT OUTPUT,
    @UserId   INT = NULL                    -- app user saving the game: gets it in "My games"
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;
    IF ISJSON(@Game) = 0 THROW 50001, N'Game payload is not valid JSON.', 1;

    DECLARE @Hash CHAR(64), @Source VARCHAR(12), @Site NVARCHAR(100), @Event NVARCHAR(150), @Url NVARCHAR(255),
            @PlayedOn DATE, @StartTime TIME(0), @Result VARCHAR(7), @Termination NVARCHAR(150),
            @TimeControl VARCHAR(20), @Eco VARCHAR(3), @Opening NVARCHAR(150), @StartFen VARCHAR(100),
            @PlyCount SMALLINT, @Pgn NVARCHAR(MAX), @MovesSan NVARCHAR(MAX), @Headers NVARCHAR(MAX),
            @WName NVARCHAR(64), @WElo SMALLINT, @WBot BIT, @WBotElo SMALLINT, @WPlatform VARCHAR(32),
            @BName NVARCHAR(64), @BElo SMALLINT, @BBot BIT, @BBotElo SMALLINT, @BPlatform VARCHAR(32),
            @WhiteId INT, @BlackId INT;

    SELECT @Hash = j.hash, @Source = j.source, @Site = j.site, @Event = j.event, @Url = j.url,
           @PlayedOn = j.playedOn, @StartTime = j.startTimeUtc, @Result = j.result, @Termination = j.termination,
           @TimeControl = j.timeControl, @Eco = j.eco, @Opening = j.opening, @StartFen = j.startFen,
           @PlyCount = j.plyCount, @Pgn = j.pgn, @MovesSan = j.movesSan, @Headers = j.headers,
           @WName = j.wName, @WElo = j.wElo, @WBot = j.wBot, @WBotElo = j.wBotElo, @WPlatform = j.wPlatform,
           @BName = j.bName, @BElo = j.bElo, @BBot = j.bBot, @BBotElo = j.bBotElo, @BPlatform = j.bPlatform
    FROM OPENJSON(@Game) WITH (
        hash CHAR(64) '$.hash', source VARCHAR(12) '$.source', site NVARCHAR(100) '$.site',
        event NVARCHAR(150) '$.event', url NVARCHAR(255) '$.url', playedOn DATE '$.playedOn',
        startTimeUtc TIME(0) '$.startTimeUtc', result VARCHAR(7) '$.result', termination NVARCHAR(150) '$.termination',
        timeControl VARCHAR(20) '$.timeControl', eco VARCHAR(3) '$.eco', opening NVARCHAR(150) '$.opening',
        startFen VARCHAR(100) '$.startFen', plyCount SMALLINT '$.plyCount', pgn NVARCHAR(MAX) '$.pgn',
        movesSan NVARCHAR(MAX) '$.movesSan', headers NVARCHAR(MAX) '$.headers' AS JSON,
        wName NVARCHAR(64) '$.white.name', wElo SMALLINT '$.white.elo', wBot BIT '$.white.isBot',
        wBotElo SMALLINT '$.white.botElo', wPlatform VARCHAR(32) '$.white.platform',
        bName NVARCHAR(64) '$.black.name', bElo SMALLINT '$.black.elo', bBot BIT '$.black.isBot',
        bBotElo SMALLINT '$.black.botElo', bPlatform VARCHAR(32) '$.black.platform'
    ) j;

    IF @Hash IS NULL OR @WName IS NULL OR @BName IS NULL OR @Pgn IS NULL
        THROW 50002, N'Game payload is missing hash, players or PGN.', 1;

    BEGIN TRANSACTION;

    EXEC dbo.usp_SavePlayer @WName, @WPlatform, @WBot, @WBotElo, @WElo, @WhiteId OUTPUT;
    EXEC dbo.usp_SavePlayer @BName, @BPlatform, @BBot, @BBotElo, @BElo, @BlackId OUTPUT;

    SET @GameId = NULL;
    SELECT @GameId = game_id FROM dbo.games WITH (UPDLOCK, HOLDLOCK) WHERE game_hash = @Hash;
    IF @GameId IS NULL
    BEGIN
        INSERT dbo.games (game_hash, source, site, event, game_url, played_on, start_time_utc,
                          white_player_id, black_player_id, white_elo, black_elo, result, termination,
                          time_control, eco, opening_name, start_fen, ply_count, time_class)
        VALUES (@Hash, @Source, @Site, @Event, @Url, @PlayedOn, @StartTime,
                @WhiteId, @BlackId, @WElo, @BElo, @Result, @Termination,
                @TimeControl, @Eco, @Opening, @StartFen, @PlyCount, dbo.fn_TimeClass(@TimeControl));
        SET @GameId = SCOPE_IDENTITY();
        SET @IsNew = 1;
    END
    ELSE
    BEGIN
        UPDATE dbo.games
           SET result = @Result, termination = COALESCE(@Termination, termination)
         WHERE game_id = @GameId;
        SET @IsNew = 0;
    END

    IF EXISTS (SELECT 1 FROM dbo.pgns WHERE game_id = @GameId)
        UPDATE dbo.pgns
           SET pgn_text = @Pgn, headers = @Headers, moves_san = @MovesSan, updated_at = SYSDATETIME()
         WHERE game_id = @GameId;
    ELSE
        INSERT dbo.pgns (game_id, pgn_text, headers, moves_san)
        VALUES (@GameId, @Pgn, @Headers, @MovesSan);

    SET @ReviewId = NULL;
    IF JSON_QUERY(@Game, '$.review') IS NOT NULL
    BEGIN
        DECLARE @Engine VARCHAR(40), @Depth TINYINT;
        SELECT @Engine = COALESCE(engine, 'Stockfish 10'), @Depth = depth
        FROM OPENJSON(@Game, '$.review') WITH (engine VARCHAR(40) '$.engine', depth TINYINT '$.depth');

        SELECT @ReviewId = review_id FROM dbo.game_reviews WITH (UPDLOCK, HOLDLOCK)
         WHERE game_id = @GameId AND engine = @Engine AND depth = @Depth;

        IF @ReviewId IS NULL
        BEGIN
            INSERT dbo.game_reviews (game_id, engine, depth) VALUES (@GameId, @Engine, @Depth);
            SET @ReviewId = SCOPE_IDENTITY();
        END

        UPDATE gr
           SET white_accuracy = j.wAcc, black_accuracy = j.bAcc,
               white_game_rating = j.wRating, black_game_rating = j.bRating,
               white_opening_acc = j.wOpen, white_middlegame_acc = j.wMid, white_endgame_acc = j.wEnd,
               black_opening_acc = j.bOpen, black_middlegame_acc = j.bMid, black_endgame_acc = j.bEnd,
               reviewed_at = SYSDATETIME()
          FROM dbo.game_reviews gr
         CROSS JOIN OPENJSON(@Game, '$.review') WITH (
               wAcc DECIMAL(5,2) '$.white.accuracy',  bAcc DECIMAL(5,2) '$.black.accuracy',
               wRating SMALLINT '$.white.gameRating',  bRating SMALLINT '$.black.gameRating',
               wOpen DECIMAL(5,2) '$.white.opening',  wMid DECIMAL(5,2) '$.white.middlegame', wEnd DECIMAL(5,2) '$.white.endgame',
               bOpen DECIMAL(5,2) '$.black.opening',  bMid DECIMAL(5,2) '$.black.middlegame', bEnd DECIMAL(5,2) '$.black.endgame') j
         WHERE gr.review_id = @ReviewId;

        DELETE dbo.review_moves WHERE review_id = @ReviewId;

        INSERT dbo.review_moves (review_id, ply, move_number, color, san, uci, fen_before, classification,
                                 eval_before_cp, mate_before, eval_after_cp, mate_after, best_uci, best_san, ep_loss)
        SELECT @ReviewId, m.ply, m.moveNumber, m.color, m.san, m.uci, m.fen, m.cls,
               m.evalBefore, m.mateBefore, m.evalAfter, m.mateAfter, m.bestUci, m.bestSan, m.loss
        FROM OPENJSON(@Game, '$.review.moves') WITH (
               ply SMALLINT '$.ply', moveNumber SMALLINT '$.moveNumber', color CHAR(1) '$.color',
               san NVARCHAR(10) '$.san', uci VARCHAR(5) '$.uci', fen VARCHAR(100) '$.fen',
               cls VARCHAR(12) '$.cls', evalBefore INT '$.evalBefore', mateBefore SMALLINT '$.mateBefore',
               evalAfter INT '$.evalAfter', mateAfter SMALLINT '$.mateAfter',
               bestUci VARCHAR(5) '$.bestUci', bestSan NVARCHAR(10) '$.bestSan', loss DECIMAL(6,4) '$.loss') m;
    END

    EXEC dbo.usp_RefreshPlayerRatings @PlayerId = @WhiteId;
    EXEC dbo.usp_RefreshPlayerRatings @PlayerId = @BlackId;

    IF @UserId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.user_games WHERE user_id = @UserId AND game_id = @GameId)
        INSERT dbo.user_games (user_id, game_id) VALUES (@UserId, @GameId);

    COMMIT TRANSACTION;
END;
GO

/* Full report for one player.  @UserId = an app user -> only games that user can see; NULL -> all games (admin).
   EXEC dbo.usp_PlayerReport @Username = N'Siddhesh2608';
   Result sets: 1 record, 2 accuracy, 3 move types, 4 openings, 5 recent games, 6 profile, 7 rating history */
CREATE OR ALTER PROCEDURE dbo.usp_PlayerReport
    @Username NVARCHAR(64),
    @UserId   INT = NULL
AS
BEGIN
    SET NOCOUNT ON;
    CREATE TABLE #g (game_id INT NOT NULL PRIMARY KEY);
    INSERT #g (game_id)
    SELECT g.game_id
      FROM dbo.games g
      JOIN dbo.players w ON w.player_id = g.white_player_id
      JOIN dbo.players b ON b.player_id = g.black_player_id
     WHERE (w.username = @Username OR b.username = @Username)
       AND (@UserId IS NULL OR EXISTS (SELECT 1 FROM dbo.user_games ug WHERE ug.user_id = @UserId AND ug.game_id = g.game_id));

    SELECT pg.player_id, pg.username, pg.is_bot, p.latest_rating,
           COUNT(*) AS games,
           SUM(CASE WHEN pg.outcome = 'win'  THEN 1 ELSE 0 END) AS wins,
           SUM(CASE WHEN pg.outcome = 'loss' THEN 1 ELSE 0 END) AS losses,
           SUM(CASE WHEN pg.outcome = 'draw' THEN 1 ELSE 0 END) AS draws,
           MAX(pg.played_on) AS last_game_on
      FROM dbo.v_player_games pg
      JOIN #g ON #g.game_id = pg.game_id
      JOIN dbo.players p ON p.player_id = pg.player_id
     WHERE pg.username = @Username
     GROUP BY pg.player_id, pg.username, pg.is_bot, p.latest_rating;

    SELECT pg.username, COUNT(*) AS reviewed_games,
           CAST(AVG(CASE WHEN pg.played_as = 'white' THEN r.white_accuracy       ELSE r.black_accuracy       END) AS DECIMAL(5,1)) AS avg_accuracy,
           CAST(AVG(CASE WHEN pg.played_as = 'white' THEN r.white_opening_acc    ELSE r.black_opening_acc    END) AS DECIMAL(5,1)) AS avg_opening,
           CAST(AVG(CASE WHEN pg.played_as = 'white' THEN r.white_middlegame_acc ELSE r.black_middlegame_acc END) AS DECIMAL(5,1)) AS avg_middlegame,
           CAST(AVG(CASE WHEN pg.played_as = 'white' THEN r.white_endgame_acc    ELSE r.black_endgame_acc    END) AS DECIMAL(5,1)) AS avg_endgame
      FROM dbo.v_player_games pg
      JOIN #g ON #g.game_id = pg.game_id
      JOIN dbo.v_latest_review r ON r.game_id = pg.game_id
     WHERE pg.username = @Username
     GROUP BY pg.username;

    SELECT rm.classification, COUNT(*) AS moves
      FROM dbo.v_player_games pg
      JOIN #g ON #g.game_id = pg.game_id
      JOIN dbo.v_latest_review r ON r.game_id = pg.game_id
      JOIN dbo.review_moves rm   ON rm.review_id = r.review_id AND rm.color = LEFT(pg.played_as, 1)
     WHERE pg.username = @Username AND rm.classification IS NOT NULL
     GROUP BY rm.classification
     ORDER BY CHARINDEX(',' + rm.classification + ',',
              ',brilliant,great,best,excellent,good,book,forced,inaccuracy,mistake,miss,blunder,');

    SELECT pg.opening, pg.played_as, COUNT(*) AS games,
           SUM(CASE WHEN pg.outcome = 'win'  THEN 1 ELSE 0 END) AS wins,
           SUM(CASE WHEN pg.outcome = 'draw' THEN 1 ELSE 0 END) AS draws,
           CAST(100.0 * AVG(CASE pg.outcome WHEN 'win' THEN 1.0 WHEN 'draw' THEN 0.5 ELSE 0.0 END) AS DECIMAL(5,1)) AS score_pct
      FROM dbo.v_player_games pg
      JOIN #g ON #g.game_id = pg.game_id
     WHERE pg.username = @Username
     GROUP BY pg.opening, pg.played_as
     ORDER BY games DESC;

    SELECT TOP (20) g.* FROM dbo.v_games g JOIN #g ON #g.game_id = g.game_id
     ORDER BY g.played_on DESC, g.game_id DESC;

    SELECT * FROM dbo.v_player_profile WHERE username = @Username;

    SELECT h.played_on, h.time_class, h.rating, h.opponent, h.opponent_rating, h.played_as, h.result, h.game_id
      FROM dbo.v_rating_history h JOIN #g ON #g.game_id = h.game_id
     WHERE h.username = @Username
     ORDER BY h.played_on, h.start_time_utc, h.game_id;
END;
GO

-- Admin: delete one game (PGN, reviews, moves and user links go with it), then fix both players' ratings
CREATE OR ALTER PROCEDURE dbo.usp_DeleteGame
    @GameId INT
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;
    DECLARE @W INT, @B INT;
    SELECT @W = white_player_id, @B = black_player_id FROM dbo.games WHERE game_id = @GameId;
    IF @W IS NULL THROW 50020, N'Game not found.', 1;
    BEGIN TRANSACTION;
        DELETE dbo.games WHERE game_id = @GameId;
        EXEC dbo.usp_RefreshPlayerRatings @PlayerId = @W;
        EXEC dbo.usp_RefreshPlayerRatings @PlayerId = @B;
    COMMIT TRANSACTION;
END;
GO

-- Admin: delete a player and every game they played, then fix the opponents' ratings
CREATE OR ALTER PROCEDURE dbo.usp_DeletePlayer
    @PlayerId     INT,
    @GamesDeleted INT = NULL OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;
    IF NOT EXISTS (SELECT 1 FROM dbo.players WHERE player_id = @PlayerId) THROW 50021, N'Player not found.', 1;
    DECLARE @Opp TABLE (player_id INT PRIMARY KEY);
    BEGIN TRANSACTION;
        INSERT @Opp (player_id)
        SELECT DISTINCT CASE WHEN white_player_id = @PlayerId THEN black_player_id ELSE white_player_id END
          FROM dbo.games WHERE @PlayerId IN (white_player_id, black_player_id);
        DELETE dbo.games WHERE white_player_id = @PlayerId OR black_player_id = @PlayerId;
        SET @GamesDeleted = @@ROWCOUNT;
        DELETE @Opp WHERE player_id = @PlayerId;
        DELETE dbo.players WHERE player_id = @PlayerId;
        DECLARE @p INT = (SELECT MIN(player_id) FROM @Opp);
        WHILE @p IS NOT NULL
        BEGIN
            EXEC dbo.usp_RefreshPlayerRatings @PlayerId = @p;
            SET @p = (SELECT MIN(player_id) FROM @Opp WHERE player_id > @p);
        END
    COMMIT TRANSACTION;
END;
GO

-- backfill ratings for games already in the database
EXEC dbo.usp_RefreshPlayerRatings;
GO
