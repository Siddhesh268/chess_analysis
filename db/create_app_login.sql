/* =====================================================================
   Optional: a least-privilege SQL login for the app (use with DB_AUTH=sql).
   Skip this if you run the app with Windows authentication (DB_AUTH=windows).
   Requires "SQL Server and Windows Authentication mode" (see README).
   1) Replace the password below.  2) Run in SSMS as sysadmin.
   ===================================================================== */
USE master;
GO
IF SUSER_ID(N'chess_app') IS NULL
    CREATE LOGIN chess_app WITH PASSWORD = N'Change_Me_Str0ng!', CHECK_POLICY = ON, DEFAULT_DATABASE = chess;
GO
USE chess;
GO
IF USER_ID(N'chess_app') IS NULL
    CREATE USER chess_app FOR LOGIN chess_app;
GO
-- the app only reads views/tables and runs the stored procedures
GRANT SELECT  ON SCHEMA::dbo TO chess_app;
GRANT EXECUTE ON SCHEMA::dbo TO chess_app;
GO
