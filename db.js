"use strict";

// Capa de base de datos de Charlapp.
//
//  - Sin DATABASE_URL  -> SQLite local (node:sqlite) en data/mensajes.db.
//  - Con DATABASE_URL  -> PostgreSQL (Neon, Supabase, Render Postgres...).
//
// Las consultas se escriben una sola vez con marcadores "?" y alias entre
// comillas dobles ("createdAt"), que valen para los dos motores. En Postgres
// los "?" se convierten a $1, $2...  La interfaz es asíncrona en ambos casos.

const path = require("node:path");
const fs = require("node:fs");

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (group_id) REFERENCES groups(id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_group_created
    ON messages(group_id, created_at)`,
];

function toPgPlaceholders(sql) {
  let n = 0;
  return sql.replace(/\?/g, () => `$${++n}`);
}

function createSqlite() {
  const { DatabaseSync } = require("node:sqlite");
  const file = process.env.SQLITE_PATH || path.join(__dirname, "data", "mensajes.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  const cache = new Map();
  const stmt = (sql) => {
    let s = cache.get(sql);
    if (!s) {
      s = db.prepare(sql);
      cache.set(sql, s);
    }
    return s;
  };
  return {
    kind: "sqlite",
    async init() {
      for (const sql of SCHEMA) db.exec(sql);
    },
    async all(sql, params = []) {
      return stmt(sql).all(...params);
    },
    async get(sql, params = []) {
      return stmt(sql).get(...params);
    },
    async run(sql, params = []) {
      stmt(sql).run(...params);
    },
    async close() {
      db.close();
    },
  };
}

function createPostgres(url) {
  const { Pool } = require("pg");
  const pool = new Pool({
    connectionString: url,
    max: Number(process.env.PG_POOL_MAX) || 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    keepAlive: true,
  });
  // Un error en una conexión ociosa (p. ej. Neon la cierra) no debe tumbar el proceso.
  pool.on("error", (err) => console.error("Error en conexión Postgres ociosa:", err.message));
  const q = (sql, params = []) => pool.query(toPgPlaceholders(sql), params);
  return {
    kind: "postgres",
    async init() {
      for (const sql of SCHEMA) await pool.query(sql);
    },
    async all(sql, params) {
      return (await q(sql, params)).rows;
    },
    async get(sql, params) {
      return (await q(sql, params)).rows[0];
    },
    async run(sql, params) {
      await q(sql, params);
    },
    async close() {
      await pool.end();
    },
  };
}

function createDb() {
  const url = process.env.DATABASE_URL;
  return url ? createPostgres(url) : createSqlite();
}

module.exports = { createDb };
