#!/usr/bin/env node
/**
 * «Вектор ВДНХ» — сервер приложения.
 *
 * Запуск:            node server.mjs
 * Пустая база:       node server.mjs --empty
 * Резервная копия:   node server.mjs --backup
 *
 * Переменные окружения: PORT (3000), HOST (0.0.0.0), DATA_DIR (./data)
 */
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getGoogleConfig, googleConfigured, syncGoogleMirror } from './google.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const DB_PATH = path.join(DATA_DIR, 'projects.sqlite');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_FILE = 30 * 1024 * 1024; // 30 МБ
const MAX_JSON = 24 * 1024 * 1024;
const SECTION_NAMES = ['Приоритетные проекты', 'Парк аттракционов «Орион»', 'Клиентский опыт', 'Цифровизация'];

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
try { fs.chmodSync(BACKUP_DIR, 0o700); } catch { /* не критично */ }

const ARGS = process.argv.slice(2);
const DB_EXISTED = fs.existsSync(DB_PATH);
if (ARGS.includes('--backup') && !DB_EXISTED) {
  console.error('[Вектор ВДНХ] База данных не найдена: ' + DB_PATH);
  process.exit(1);
}

const db = new DatabaseSync(DB_PATH);
try { fs.chmodSync(DB_PATH, 0o600); } catch { /* не критично */ }
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS versions (
    rev   INTEGER PRIMARY KEY AUTOINCREMENT,
    id    TEXT NOT NULL,
    stamp TEXT NOT NULL,
    body  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS versions_id_idx ON versions(id, rev);
  CREATE TABLE IF NOT EXISTS files (
    key     TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    name    TEXT NOT NULL,
    mime    TEXT NOT NULL,
    size    INTEGER NOT NULL DEFAULT 0,
    content BLOB NOT NULL,
    created TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS files_project_idx ON files(project);
  CREATE TABLE IF NOT EXISTS accounts (
    id               TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    login            TEXT NOT NULL UNIQUE,
    password_hash    TEXT,
    salt             TEXT,
    role             TEXT NOT NULL DEFAULT 'viewer',
    status           TEXT NOT NULL DEFAULT 'active',
    created          TEXT NOT NULL,
    last_login       TEXT,
    password_changed TEXT
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    created    TEXT NOT NULL,
    expires    TEXT NOT NULL,
    ip         TEXT,
    user_agent TEXT
  );
  CREATE INDEX IF NOT EXISTS sessions_account_idx ON sessions(account_id);
  CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions(expires);
  CREATE TABLE IF NOT EXISTS actions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    stamp        TEXT NOT NULL,
    account_id   TEXT,
    account_name TEXT,
    action       TEXT NOT NULL,
    project_id   TEXT,
    project_name TEXT,
    details      TEXT
  );
  CREATE INDEX IF NOT EXISTS actions_stamp_idx ON actions(stamp DESC);
  CREATE INDEX IF NOT EXISTS actions_account_idx ON actions(account_id);
  CREATE TABLE IF NOT EXISTS settings (
    key     TEXT PRIMARY KEY,
    value   TEXT,
    updated TEXT
  );
`);

function ensureColumn(table, column, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}
ensureColumn('versions', 'author_id', 'TEXT');
ensureColumn('versions', 'author_name', 'TEXT');
ensureColumn('versions', 'action', 'TEXT');
ensureColumn('accounts', 'password_hash', 'TEXT');
ensureColumn('accounts', 'salt', 'TEXT');
ensureColumn('accounts', 'role', "TEXT NOT NULL DEFAULT 'viewer'");
ensureColumn('accounts', 'status', "TEXT NOT NULL DEFAULT 'active'");
ensureColumn('accounts', 'last_login', 'TEXT');
ensureColumn('accounts', 'password_changed', 'TEXT');
ensureColumn('accounts', 'password_plain', 'TEXT');

/* ------------------------------------------------------------------ */
/*  Утилиты                                                            */
/* ------------------------------------------------------------------ */
const nowISO = () => new Date().toISOString();
const json = (res, status, obj) => {
  const data = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
  });
  res.end(data);
};

function readBody(req, limit = MAX_JSON) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) reject(Object.assign(new Error('Слишком большой запрос'), { status: 413 }));
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

const latestStmt = db.prepare(`
  SELECT v.rev, v.stamp, v.body, v.author_id, v.author_name, v.action FROM versions v
  WHERE v.rev = (SELECT MAX(rev) FROM versions WHERE id = v.id)
  ORDER BY v.rev DESC
`);
const maxRevStmt = db.prepare('SELECT COALESCE(MAX(rev), 0) AS rev FROM versions');
const byIdStmt = db.prepare('SELECT rev, stamp, body, author_id, author_name, action FROM versions WHERE id = ? ORDER BY rev DESC');
const insertVersion = db.prepare('INSERT INTO versions (id, stamp, body, author_id, author_name, action) VALUES (?, ?, ?, ?, ?, ?)');
const insertFile = db.prepare('INSERT INTO files (key, project, name, mime, size, content, created) VALUES (?, ?, ?, ?, ?, ?, ?)');
const fileStmt = db.prepare('SELECT * FROM files WHERE key = ?');

const parseBody = (row) => {
  const project = JSON.parse(row.body);
  project.rev = row.rev;
  project.stamp = row.stamp;
  project.authorId = row.author_id || null;
  project.authorName = row.author_name || null;
  project.actionCode = row.action || null;
  return project;
};
const latestProjects = () => latestStmt.all().map(parseBody);

/* ------------------------------------------------------------------ */
/*  Авторизация, сессии, права и журнал действий                       */
/* ------------------------------------------------------------------ */
const SESSION_COOKIE = 'vector_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const ADMIN_MIN_PASSWORD = 10;
const USER_MAX_PASSWORD = 128;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;
const ACTIVATION_FILE = path.join(DATA_DIR, 'admin-activation.txt');

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

function scryptHash(password, salt) {
  return crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: scryptHash(password, salt).toString('hex') };
}
function verifyPassword(password, hash, salt) {
  if (typeof password !== 'string' || !hash || !salt) return false;
  try {
    const calculated = scryptHash(password, salt);
    const stored = Buffer.from(hash, 'hex');
    return stored.length === calculated.length && crypto.timingSafeEqual(stored, calculated);
  } catch {
    return false;
  }
}
const DUMMY_PASSWORD = hashPassword('Vdnh-timing-check');

function normalizeLogin(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}
function cleanName(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ');
}
function passwordError(password, role) {
  const value = typeof password === 'string' ? password : '';
  if (!value.trim()) return 'Пароль не может быть пустым';
  if (value.length > USER_MAX_PASSWORD) return 'Пароль не должен превышать 128 символов';
  if (role === 'admin' && value.length < ADMIN_MIN_PASSWORD) {
    return 'Пароль администратора должен содержать не менее 10 символов';
  }
  return null;
}
function generateActivationCode() {
  const raw = crypto.randomBytes(10).toString('hex').toUpperCase();
  return raw.match(/.{1,4}/g).join('-');
}
function normalizeActivationCode(value) {
  return String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
function formatActivationCode(value) {
  return normalizeActivationCode(value).match(/.{1,4}/g)?.join('-') || '';
}

const accountByIdStmt = db.prepare('SELECT * FROM accounts WHERE id = ?');
const accountByLoginStmt = db.prepare('SELECT * FROM accounts WHERE login = ?');
const allAccountsStmt = db.prepare('SELECT * FROM accounts ORDER BY created');
const insertAccountStmt = db.prepare(`INSERT INTO accounts (id, name, login, password_hash, salt, password_plain, role, status, created, last_login, password_changed)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`);
const updateAccountStmt = db.prepare(`UPDATE accounts SET name = ?, login = ?, password_hash = ?, salt = ?, password_plain = ?, role = ?, status = ?, last_login = ?, password_changed = ? WHERE id = ?`);
const deleteAccountStmt = db.prepare('DELETE FROM accounts WHERE id = ?');
const adminAccountStmt = db.prepare("SELECT * FROM accounts WHERE role = 'admin' ORDER BY created LIMIT 1");
const adminCountStmt = db.prepare("SELECT COUNT(*) AS c FROM accounts WHERE role = 'admin'");

const insertSessionStmt = db.prepare('INSERT INTO sessions (token_hash, account_id, created, expires, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)');
const sessionByHashStmt = db.prepare(`SELECT s.token_hash, s.expires, a.id, a.name, a.login, a.role, a.status, a.created, a.last_login
  FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ?`);
const deleteSessionStmt = db.prepare('DELETE FROM sessions WHERE token_hash = ?');
const deleteAccountSessionsStmt = db.prepare('DELETE FROM sessions WHERE account_id = ?');
const deleteOtherSessionsStmt = db.prepare('DELETE FROM sessions WHERE account_id = ? AND token_hash <> ?');
const cleanupSessionsStmt = db.prepare('DELETE FROM sessions WHERE expires <= ?');

const insertActionStmt = db.prepare(`INSERT INTO actions (stamp, account_id, account_name, action, project_id, project_name, details)
  VALUES (?, ?, ?, ?, ?, ?, ?)`);
const getSettingStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const setSettingStmt = db.prepare(`INSERT INTO settings (key, value, updated) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated`);
const deleteSettingStmt = db.prepare('DELETE FROM settings WHERE key = ?');

const loginAttempts = new Map();

function getSetting(key) {
  const row = getSettingStmt.get(key);
  return row ? row.value : null;
}
function setSetting(key, value) {
  setSettingStmt.run(key, value, nowISO());
}
function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    login: row.login,
    role: row.role,
    status: row.status,
    created: row.created,
    lastLogin: row.last_login ?? row.lastLogin ?? null,
  };
}
function adminUser(row) {
  if (!row) return null;
  return {
    ...publicUser(row),
    password: row.password_plain || null,
    passwordChanged: row.password_changed || null,
  };
}
function getAdminAccount() {
  return adminAccountStmt.get() || null;
}
function adminPending() {
  const admin = getAdminAccount();
  return !!admin && (admin.status !== 'active' || !admin.password_hash);
}

function ensureActivationCode() {
  const hash = getSetting('admin_activation_hash');
  if (hash && fs.existsSync(ACTIVATION_FILE)) return;
  const code = generateActivationCode();
  const normalized = normalizeActivationCode(code);
  setSetting('admin_activation_hash', sha256(normalized));
  const text = [
    '«Вектор ВДНХ» — первичная активация администратора',
    '',
    'Код активации: ' + code,
    '',
    'Откройте приложение, нажмите «Первичная активация администратора»',
    'и задайте пароль администратора (не менее 10 символов).',
    'После активации код становится недействительным.',
    '',
  ].join('\n');
  try {
    fs.writeFileSync(ACTIVATION_FILE, text, { mode: 0o600 });
    fs.chmodSync(ACTIVATION_FILE, 0o600);
  } catch (e) {
    console.error('[Вектор ВДНХ] Не удалось записать файл кода активации:', e.message);
  }
  console.log('[Вектор ВДНХ] Первичная активация администратора. Код записан в файл: ' + ACTIVATION_FILE);
}

function ensureAdminAccount() {
  let admin = getAdminAccount();
  if (!admin) {
    const byLogin = accountByLoginStmt.get('admin');
    if (byLogin) {
      db.prepare("UPDATE accounts SET role = 'admin', status = 'active' WHERE id = ?").run(byLogin.id);
      admin = accountByLoginStmt.get('admin');
    } else {
      const now = nowISO();
      insertAccountStmt.run(crypto.randomUUID(), 'Администратор', 'admin', null, null, null, 'admin', 'pending', now, null);
      admin = getAdminAccount();
    }
  }
  if (admin && admin.status === 'active' && admin.password_hash) {
    if (getSetting('admin_activation_hash')) {
      deleteSettingStmt.run('admin_activation_hash');
      try { fs.unlinkSync(ACTIVATION_FILE); } catch { /* нет файла */ }
    }
    return;
  }
  ensureActivationCode();
}

function parseCookies(header) {
  const result = {};
  String(header || '').split(';').forEach((part) => {
    const index = part.indexOf('=');
    if (index < 0) return;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key) return;
    try { result[key] = decodeURIComponent(value); } catch { result[key] = value; }
  });
  return result;
}
function isSecureRequest(req) {
  if (process.env.COOKIE_SECURE === 'false') return false;
  if (process.env.COOKIE_SECURE === 'true') return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https' || Boolean(req.socket.encrypted) || req.headers['x-forwarded-ssl'] === 'on';
}
function sessionCookie(req, token, maxAge) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}
function setSessionCookie(req, res, token) {
  res.setHeader('Set-Cookie', sessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)));
}
function clearSessionCookie(req, res) {
  res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
}
function getSession(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  const tokenHash = sha256(token);
  const row = sessionByHashStmt.get(tokenHash);
  if (!row) return null;
  if (new Date(row.expires).getTime() <= Date.now() || row.status !== 'active') {
    deleteSessionStmt.run(tokenHash);
    return null;
  }
  return {
    tokenHash,
    account: {
      id: row.id, name: row.name, login: row.login, role: row.role,
      status: row.status, created: row.created, lastLogin: row.last_login,
    },
  };
}
function requireAuth(req, res, roles = null) {
  const session = getSession(req);
  if (!session) {
    json(res, 401, { error: 'Требуется авторизация', code: 'unauthorized' });
    return null;
  }
  if (roles && !roles.includes(session.account.role)) {
    json(res, 403, { error: 'Недостаточно прав для выполнения операции', code: 'forbidden' });
    return null;
  }
  return session;
}
function createSession(req, res, account) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_TTL_MS);
  insertSessionStmt.run(
    sha256(token), account.id, now.toISOString(), expires.toISOString(),
    String(req.socket.remoteAddress || ''), String(req.headers['user-agent'] || '').slice(0, 300),
  );
  setSessionCookie(req, res, token);
}
function revokeSessions(accountId, keepTokenHash = null) {
  if (keepTokenHash) deleteOtherSessionsStmt.run(accountId, keepTokenHash);
  else deleteAccountSessionsStmt.run(accountId);
}
function logAction(account, action, projectId = null, projectName = null, details = null) {
  insertActionStmt.run(
    nowISO(),
    account ? account.id : null,
    account ? account.name : 'Система',
    action,
    projectId || null,
    projectName || null,
    details || null,
  );
}
function rateKey(req, kind, login) {
  return `${req.socket.remoteAddress || 'local'}|${kind}|${normalizeLogin(login)}`;
}
function isRateLimited(key) {
  const entry = loginAttempts.get(key);
  if (!entry) return false;
  if (Date.now() - entry.first > LOGIN_WINDOW_MS) {
    loginAttempts.delete(key);
    return false;
  }
  return entry.count >= LOGIN_MAX_FAILS;
}
function noteRateFailure(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || now - entry.first > LOGIN_WINDOW_MS) loginAttempts.set(key, { first: now, count: 1 });
  else entry.count++;
}
function clearRateFailures(key) {
  loginAttempts.delete(key);
}
function cleanupSessions() {
  try { cleanupSessionsStmt.run(new Date().toISOString()); } catch { /* ignore */ }
}

function sameJson(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}
function classifyProjectAction(previous, next) {
  if (!previous) return 'project_create';
  if (Boolean(previous.archived) !== Boolean(next.archived)) {
    return next.archived ? 'project_archive' : 'project_restore';
  }
  if (next._restoredFrom && next._restoredFrom !== previous._restoredFrom) return 'version_restore';
  const prevFiles = new Map((previous.files || []).map((f) => [f.key, f]));
  const nextFiles = new Map((next.files || []).map((f) => [f.key, f]));
  const added = [...nextFiles.keys()].filter((key) => !prevFiles.has(key));
  const removed = [...prevFiles.keys()].filter((key) => !nextFiles.has(key));
  if (added.length) return nextFiles.get(added[0])?.kind === 'photo' ? 'photo_upload' : 'doc_upload';
  if (removed.length) return prevFiles.get(removed[0])?.kind === 'photo' ? 'photo_delete' : 'doc_delete';
  if (previous.budget !== next.budget || previous.spent !== next.spent || !sameJson(previous.lines, next.lines)) {
    return 'finance_change';
  }
  if (!sameJson(previous.events, next.events)) return 'event_change';
  if (!sameJson(previous.periods, next.periods)) return 'period_change';
  return 'project_update';
}
function changedFields(previous, next) {
  if (!previous) return [];
  const labels = {
    name: 'Название', section: 'Раздел', description: 'Описание', owner: 'Ответственный',
    params: 'Цели и ключевые параметры', stage: 'Текущий этап', risks: 'Проблемы и риски',
    start: 'Дата начала', end: 'Дата окончания', status: 'Статус', progress: 'Процент выполнения',
    budget: 'Бюджет', spent: 'Фактические расходы', art: 'Тип обложки', archived: 'Архивирование',
    events: 'Ключевые даты', periods: 'Периоды', lines: 'Финансовые статьи', files: 'Вложения',
  };
  const keys = ['name', 'section', 'description', 'owner', 'params', 'stage', 'risks', 'start', 'end', 'status', 'progress', 'budget', 'spent', 'art', 'archived', 'events', 'periods', 'lines', 'files'];
  const changed = [];
  for (const key of keys) {
    const a = previous[key];
    const b = next[key];
    if (typeof a === 'object' || typeof b === 'object') {
      if (!sameJson(a, b)) changed.push(labels[key] || key);
    } else if (String(a ?? '') !== String(b ?? '')) {
      changed.push(labels[key] || key);
    }
  }
  return changed;
}


/* ------------------------------------------------------------------ */
/*  Нормализация проекта                                               */
/* ------------------------------------------------------------------ */
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const intOrNull = (v, min = 0, max = Number.MAX_SAFE_INTEGER) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n);
  if (r < min || r > max) return null;
  return r;
};
const bool = (v) => v === true || v === 1 || v === 'true';
const DATE_RE = /^(\d{2})\.(\d{2})\.(\d{4})$/;

function isValidDateString(value) {
  const s = str(value).trim();
  if (!s) return true;
  if (/^\d{4}$/.test(s)) return true;
  const m = s.match(DATE_RE);
  if (!m) return false;
  const d = +m[1], mo = +m[2], y = +m[3];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function normalizeDate(value) {
  const s = str(value).trim();
  if (!s) return '';
  if (/^\d{4}$/.test(s)) return s;
  const m = s.match(DATE_RE);
  if (m) return s;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[3]}.${iso[2]}.${iso[1]}`;
  return s;
}

function normalizeProject(input, existing = null) {
  const p = input && typeof input === 'object' ? input : {};
  const base = existing || {};
  const pick = (key) => (Object.prototype.hasOwnProperty.call(p, key) ? p[key] : base[key]);
  const out = {
    id: str(p.id || base.id || crypto.randomUUID()),
    name: str(pick('name')).trim(),
    section: str(pick('section')),
    description: str(pick('description')),
    owner: str(pick('owner')).trim(),
    params: str(pick('params')),
    stage: str(pick('stage')),
    risks: str(pick('risks')),
    start: normalizeDate(pick('start')),
    end: normalizeDate(pick('end')),
    status: intOrNull(pick('status'), 0, 3) ?? 0,
    progress: intOrNull(pick('progress'), 0, 100),
    budget: intOrNull(pick('budget'), 0),
    spent: intOrNull(pick('spent'), 0),
    art: ['residential', 'techpark', 'energy', 'logistics'].includes(pick('art')) ? pick('art') : 'residential',
    archived: bool(pick('archived')),
    events: [],
    periods: [],
    lines: [[], [], []],
    files: [],
    notes: [],
  };
  if (!SECTION_NAMES.includes(out.section)) out.section = '';

  const events = Array.isArray(p.events) ? p.events : Array.isArray(base.events) ? base.events : [];
  out.events = events
    .filter((e) => e && typeof e === 'object')
    .map((e) => {
      const dates = (Array.isArray(e.dates) ? e.dates : [])
        .map(normalizeDate)
        .filter((d) => d && isValidDateString(d));
      return {
        id: str(e.id || crypto.randomUUID()),
        text: str(e.text),
        dates,
        archived: bool(e.archived),
      };
    })
    .filter((e) => e.text || e.dates.length);

  const periods = Array.isArray(p.periods) ? p.periods : Array.isArray(base.periods) ? base.periods : [];
  out.periods = periods
    .filter((x) => x && typeof x === 'object')
    .map((x) => ({
      id: str(x.id || crypto.randomUUID()),
      start: normalizeDate(x.start),
      end: normalizeDate(x.end),
      text: str(x.text),
    }));

  const lines = Array.isArray(p.lines) ? p.lines : Array.isArray(base.lines) ? base.lines : [];
  out.lines = [0, 1, 2].map((i) =>
    (Array.isArray(lines[i]) ? lines[i] : [])
      .filter((l) => l && typeof l === 'object')
      .map((l) => ({
        id: str(l.id || crypto.randomUUID()),
        text: str(l.text),
        sum: intOrNull(l.sum, 0) ?? 0,
      })),
  );

  const files = Array.isArray(p.files) ? p.files : Array.isArray(base.files) ? base.files : [];
  out.files = files
    .filter((f) => f && f.key)
    .map((f) => ({
      key: str(f.key),
      name: str(f.name),
      mime: str(f.mime),
      size: intOrNull(f.size, 0) ?? 0,
      kind: f.kind === 'photo' ? 'photo' : 'doc',
      created: str(f.created || nowISO()),
    }));

  const notes = Array.isArray(p.notes) ? p.notes : Array.isArray(base.notes) ? base.notes : [];
  out.notes = notes
    .filter((n) => n && str(n.text).trim())
    .map((n) => ({
      id: str(n.id || crypto.randomUUID()),
      stamp: str(n.stamp || nowISO()),
      text: str(n.text).trim(),
      rev: intOrNull(n.rev, 0) ?? null,
      authorId: str(n.authorId || ''),
      authorName: str(n.authorName || ''),
    }));

  const restored = intOrNull(p._restoredFrom, 0);
  if (restored && restored !== intOrNull(base._restoredFrom, 0)) out._restoredFrom = restored;
  return out;
}

/* ------------------------------------------------------------------ */
/*  Первичное наполнение базы                                          */
/* ------------------------------------------------------------------ */
function iso(d) {
  return d;
}
function seedDatabase() {
  const demo = [
    {
      id: 'demo-test',
      name: 'Тест',
      section: 'Приоритетные проекты',
      description: 'Тест',
      owner: 'Жук Е.И.',
      params: '1. Тест.\n2. Тест2.',
      stage: 'Проработка вопроса финансирования для формирования проектно-сметной документации',
      risks: '',
      start: '2026',
      end: '2028',
      status: 0,
      progress: null,
      budget: 3800000000,
      spent: null,
      art: 'residential',
      archived: false,
      events: [],
      periods: [],
      lines: [[], [], []],
      files: [],
      notes: [],
    },
    {
      id: 'demo-pavilion',
      name: 'Реконструкция павильона № 1',
      section: 'Приоритетные проекты',
      description:
        'Комплексная реконструкция павильона с сохранением исторического облика и приспособлением внутренних пространств под современную экспозицию.\n\n1. Реставрация фасадов.\n2. Замена инженерных систем.\n3. Создание нового экспозиционного сценария.',
      owner: 'Смирнова А.В.',
      params:
        'Цель — восстановление исторического облика павильона и повышение пропускной способности.\n\nПлощадь объекта — 12 400 кв. м.\nПропускная способность — до 4 500 посетителей в сутки.\nКоличество экспозиционных залов — 6.',
      stage: 'Разработка проектно-сметной документации',
      risks:
        '1. Необходимость дополнительного согласования с органом охраны памятников.\n2. Ограниченные сроки производства работ в летний период.',
      start: '01.03.2026',
      end: '30.11.2027',
      status: 0,
      progress: 42,
      budget: 1800000000,
      spent: 620000000,
      art: 'residential',
      archived: false,
      periods: [
        { start: '2026', end: '2026', text: 'Обследование конструкций и историко-архивные исследования.' },
        { start: '2026', end: '2027', text: 'Разработка проектно-сметной документации и экспертиза.' },
        { start: '2027', end: '2027', text: 'Строительно-монтажные и реставрационные работы.' },
      ],
      events: [
        { text: 'Получение исходных данных', dates: ['15.01.2026'] },
        { text: 'Согласование концепции', dates: ['20.02.2026', '05.03.2026'] },
        { text: 'Завершение разработки ПСД', dates: ['15.12.2026'] },
        { text: 'Ввод объекта в эксплуатацию', dates: ['30.11.2027'] },
      ],
      lines: [
        [
          { text: 'Реставрационные работы', sum: 900000000 },
          { text: 'Инженерные системы', sum: 500000000 },
          { text: 'Проектирование и экспертиза', sum: 250000000 },
          { text: 'Прочие расходы', sum: 150000000 },
        ],
        [
          { text: 'Авансирование проектных работ', sum: 320000000 },
          { text: 'Историко-архивные исследования', sum: 120000000 },
          { text: 'Обследование конструкций', sum: 180000000 },
        ],
        [],
      ],
      notes: [],
    },
    {
      id: 'demo-orion',
      name: 'Парк аттракционов «Орион»: первая очередь',
      section: 'Парк аттракционов «Орион»',
      description:
        'Создание первой очереди тематического парка аттракционов: 12 аттракционов, входная группа, сервисная зона и благоустройство территории.',
      owner: 'Козлов Д.С.',
      params:
        'Количество аттракционов — 12.\nПлощадь территории — 8,6 га.\nПлановая посещаемость — 1,8 млн человек в год.\nМощность энергопотребления — 4,2 МВт.',
      stage: 'Согласование технического задания на проектирование',
      risks:
        '1. Отсутствие подтверждённого финансирования второй очереди.\n2. Длительность согласования подключения к инженерным сетям.\n3. Необходимость принятия управленческого решения по схеме концессии.',
      start: '2026',
      end: '2028',
      status: 1,
      progress: 35,
      budget: 5400000000,
      spent: 1100000000,
      art: 'techpark',
      archived: false,
      periods: [
        { start: '2026', end: '2026', text: 'Концепция и техническое задание.' },
        { start: '2027', end: '2027', text: 'Проектирование и закупка оборудования.' },
        { start: '2027', end: '2028', text: 'Монтаж аттракционов и благоустройство.' },
      ],
      events: [
        { text: 'Утверждение концепции парка', dates: ['12.03.2026'] },
        { text: 'Получение финансирования', dates: ['30.06.2026', '15.10.2026'] },
        { text: 'Заключение договора на поставку аттракционов', dates: ['01.02.2027'] },
        { text: 'Начало монтажных работ', dates: ['15.05.2027'] },
        { text: 'Технический запуск первой очереди', dates: ['01.06.2028'] },
      ],
      lines: [
        [
          { text: 'Аттракционы и оборудование', sum: 2800000000 },
          { text: 'Строительно-монтажные работы', sum: 1600000000 },
          { text: 'Проектирование', sum: 450000000 },
          { text: 'Благоустройство территории', sum: 550000000 },
        ],
        [
          { text: 'Разработка концепции', sum: 180000000 },
          { text: 'Проектные работы', sum: 620000000 },
          { text: 'Аванс поставщику оборудования', sum: 300000000 },
        ],
        [],
      ],
      notes: [],
    },
    {
      id: 'demo-energy',
      name: 'Модернизация энергоцентра ВДНХ',
      section: 'Приоритетные проекты',
      description:
        'Замена устаревшего генерирующего оборудования, внедрение автоматизированной системы диспетчеризации и повышение энергоэффективности.',
      owner: 'Петров И.Н.',
      params:
        'Электрическая мощность — 24 МВт.\nТепловая мощность — 68 Гкал/ч.\nСнижение расхода газа — 12%.',
      stage: 'Ввод объекта в эксплуатацию',
      risks: '',
      start: '2024',
      end: '2026',
      status: 3,
      progress: 100,
      budget: 2200000000,
      spent: 2150000000,
      art: 'energy',
      archived: false,
      periods: [
        { start: '2024', end: '2024', text: 'Проектирование и закупка оборудования.' },
        { start: '2025', end: '2025', text: 'Монтаж и пусконаладочные работы.' },
        { start: '2026', end: '2026', text: 'Ввод в эксплуатацию.' },
      ],
      events: [
        { text: 'Заключение договора на поставку оборудования', dates: ['01.04.2024'] },
        { text: 'Завершение монтажных работ', dates: ['20.12.2025'] },
        { text: 'Ввод объекта в эксплуатацию', dates: ['30.06.2026'] },
      ],
      lines: [
        [
          { text: 'Генерирующее оборудование', sum: 1400000000 },
          { text: 'Монтажные работы', sum: 520000000 },
          { text: 'Система диспетчеризации', sum: 280000000 },
        ],
        [
          { text: 'Оплата оборудования', sum: 1400000000 },
          { text: 'Монтажные работы', sum: 500000000 },
          { text: 'Пусконаладка', sum: 250000000 },
        ],
        [],
      ],
      notes: [],
    },
    {
      id: 'demo-digital',
      name: 'Цифровой двойник ВДНХ',
      section: 'Цифровизация',
      description:
        'Создание трёхмерной цифровой модели территории с привязкой инженерных сетей, данных о посещаемости и состоянии инфраструктуры.',
      owner: 'Фёдорова М.А.',
      params:
        'Площадь цифровой модели — 237 га.\nКоличество зданий в модели — 47.\nИнтеграция с 6 информационными системами.',
      stage: 'Проработка концепции',
      risks: '1. Не определён источник финансирования.\n2. Требуется уточнение требований к защите данных.',
      start: '2027',
      end: '2028',
      status: 2,
      progress: null,
      budget: 240000000,
      spent: null,
      art: 'techpark',
      archived: false,
      periods: [
        { start: '2027', end: '2027', text: 'Концепция и техническое задание.' },
        { start: '2027', end: '2028', text: 'Разработка и внедрение платформы.' },
      ],
      events: [
        { text: 'Утверждение технического задания', dates: ['15.04.2027'] },
        { text: 'Завершение разработки прототипа', dates: ['01.11.2027'] },
        { text: 'Ввод платформы в эксплуатацию', dates: ['31.12.2028'] },
      ],
      lines: [[], [], []],
      notes: [],
    },
    {
      id: 'demo-navigation',
      name: 'Единая система навигации',
      section: 'Клиентский опыт',
      description:
        'Обновление навигации на территории: новые указатели, интерактивные киоски и мобильный маршрутизатор по экспозициям.',
      owner: 'Орлова Е.С.',
      params:
        'Количество указателей — 180.\nИнтерактивные киоски — 24.\nЯзыки навигации — русский, английский, китайский.',
      stage: 'Проведение закупочных процедур',
      risks: '1. Перенос сроков поставки комплектующих.\n2. Необходимость согласования мест размещения киосков.',
      start: '2026',
      end: '2026',
      status: 0,
      progress: 68,
      budget: 310000000,
      spent: 180000000,
      art: 'logistics',
      archived: false,
      periods: [{ start: '2026', end: '2026', text: 'Проектирование, закупка и монтаж.' }],
      events: [
        { text: 'Согласование дизайн-кода', dates: ['10.02.2026'] },
        { text: 'Заключение договора на поставку', dates: ['15.05.2026', '20.06.2026'] },
        { text: 'Завершение монтажа', dates: ['15.11.2026'] },
      ],
      lines: [
        [
          { text: 'Указатели и конструкции', sum: 140000000 },
          { text: 'Интерактивные киоски', sum: 120000000 },
          { text: 'Монтаж и пусконаладка', sum: 50000000 },
        ],
        [
          { text: 'Производство указателей', sum: 110000000 },
          { text: 'Поставка киосков', sum: 70000000 },
        ],
        [],
      ],
      notes: [],
    },
    {
      id: 'demo-booking',
      name: 'Сервис бронирования экскурсий',
      section: 'Клиентский опыт',
      description:
        'Единый онлайн-сервис бронирования экскурсий и мероприятий с оплатой, управлением расписанием и аналитикой загрузки.',
      owner: 'Белов К.А.',
      params: 'Целевое количество бронирований — 350 000 в год.\nИнтеграция с платёжным шлюзом и турникетами.',
      stage: 'Согласование технического задания',
      risks: 'Не указано',
      start: '2027',
      end: '2027',
      status: 2,
      progress: null,
      budget: 85000000,
      spent: null,
      art: 'logistics',
      archived: false,
      periods: [{ start: '2027', end: '2027', text: 'Разработка и запуск сервиса.' }],
      events: [{ text: 'Утверждение технического задания', dates: ['01.03.2027'] }],
      lines: [[], [], []],
      notes: [],
    },
    {
      id: 'demo-supplier',
      name: 'Портал поставщика',
      section: 'Цифровизация',
      description:
        'Личный кабинет поставщика с электронным документооборотом, статусами заявок и реестром договоров.',
      owner: 'Гусев Р.П.',
      params: 'Количество пользователей — до 1 200.\nИнтеграция с 1С и системой закупок.',
      stage: 'Разработка проектно-сметной документации',
      risks: '1. Требуется уточнение интеграции с действующей системой закупок.',
      start: '2026',
      end: '2027',
      status: 0,
      progress: 12,
      budget: 120000000,
      spent: 8600000,
      art: 'techpark',
      archived: false,
      periods: [
        { start: '2026', end: '2026', text: 'Проектирование и разработка.' },
        { start: '2027', end: '2027', text: 'Опытная эксплуатация.' },
      ],
      events: [
        { text: 'Согласование технического задания', dates: ['20.09.2026'] },
        { text: 'Запуск опытной эксплуатации', dates: ['01.04.2027'] },
      ],
      lines: [
        [
          { text: 'Разработка портала', sum: 80000000 },
          { text: 'Интеграционные работы', sum: 30000000 },
          { text: 'Обучение пользователей', sum: 10000000 },
        ],
        [{ text: 'Аванс разработчику', sum: 8600000 }],
        [],
      ],
      notes: [],
    },
    {
      id: 'demo-pond',
      name: 'Благоустройство зоны у пруда',
      section: '',
      description:
        'Благоустройство прогулочной зоны: новые дорожки, освещение, малые архитектурные формы и озеленение.',
      owner: '',
      params: 'Площадь благоустройства — 3,1 га.\nПротяжённость дорожек — 2,4 км.',
      stage: 'Поиск источников финансирования',
      risks: '1. Отсутствие финансирования.\n2. Необходимость согласования с балансодержателем территории.',
      start: '2027',
      end: '2028',
      status: 1,
      progress: 20,
      budget: null,
      spent: null,
      art: 'energy',
      archived: false,
      periods: [],
      events: [{ text: 'Получение финансирования', dates: ['01.06.2027', '01.09.2027'] }],
      lines: [[], [], []],
      notes: [],
    },
    {
      id: 'demo-archive-1',
      name: 'Обновление экспозиции «Космос»',
      section: 'Приоритетные проекты',
      description: 'Ремонт и техническое переоснащение экспозиции, завершено в 2024 году.',
      owner: 'Смирнова А.В.',
      params: 'Площадь экспозиции — 2 100 кв. м.',
      stage: 'Ввод объекта в эксплуатацию',
      risks: '',
      start: '2023',
      end: '2024',
      status: 3,
      progress: 100,
      budget: 480000000,
      spent: 476000000,
      art: 'residential',
      archived: true,
      periods: [],
      events: [{ text: 'Открытие обновлённой экспозиции', dates: ['01.09.2024'] }],
      lines: [[], [], []],
      notes: [],
    },
  ];

  const tx = db.prepare('BEGIN');
  tx.run();
  try {
    for (const project of demo) {
      const stamp = new Date(Date.now() - Math.floor(Math.random() * 40) * 86400000).toISOString();
      const body = normalizeProject(project);
      insertVersion.run(body.id, stamp, JSON.stringify(body), null, null, 'project_create');
    }
    db.prepare('COMMIT').run();
  } catch (e) {
    db.prepare('ROLLBACK').run();
    throw e;
  }
  console.log(`[Вектор ВДНХ] База создана, добавлено проектов: ${demo.length}`);
}

/* ------------------------------------------------------------------ */
/*  Резервная копия                                                    */
/* ------------------------------------------------------------------ */
function createBackup() {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(BACKUP_DIR, `vector-vdnh-${ts}.sqlite`);
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  try { fs.chmodSync(target, 0o600); } catch { /* не критично */ }
  console.log(target);
  return target;
}

/* ------------------------------------------------------------------ */
/*  Предпросмотр документов                                            */
/* ------------------------------------------------------------------ */
const SOFFICE_CANDIDATES = [
  '/usr/bin/soffice',
  '/usr/bin/libreoffice',
  '/opt/libreoffice/program/soffice',
  '/usr/lib/libreoffice/program/soffice',
];
function findSoffice() {
  const candidates = [process.env.SOFFICE_BIN, ...SOFFICE_CANDIDATES].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString() }));
  });
}

const OFFICE_EXT = new Set(['doc', 'docx', 'ppt', 'pptx', 'odt', 'odp', 'rtf']);
const EXCEL_EXT = new Set(['xls', 'xlsx', 'xlsm', 'xcl', 'xclx']);
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
const DOC_EXT = new Set(['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'xcl', 'xclx']);

async function excelPreview(buffer, ext) {
  const tmp = path.join(os.tmpdir(), `vdnh-${crypto.randomUUID()}.${ext}`);
  await fsp.writeFile(tmp, buffer);
  try {
    const { code, stdout, stderr } = await run('python3', [path.join(ROOT, 'sheets.py'), tmp], { timeout: 45000 });
    if (code !== 0) throw new Error(stderr || 'Ошибка предпросмотра');
    return JSON.parse(stdout.toString('utf8'));
  } finally {
    fsp.unlink(tmp).catch(() => {});
  }
}

async function officePreview(buffer, ext) {
  const soffice = findSoffice();
  if (!soffice) return null;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vdnh-office-'));
  const src = path.join(dir, `source.${ext}`);
  await fsp.writeFile(src, buffer);
  try {
    const { code } = await run(soffice, ['--headless', '--norestore', '--convert-to', 'pdf', '--outdir', dir, src], {
      timeout: 90000,
      env: { ...process.env, HOME: dir },
    });
    if (code !== 0) return null;
    const pdf = path.join(dir, 'source.pdf');
    if (!fs.existsSync(pdf)) return null;
    return await fsp.readFile(pdf);
  } finally {
    setTimeout(() => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}), 30000);
  }
}

function extOf(name) {
  return (String(name).split('.').pop() || '').toLowerCase();
}

const DOC_MIME = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

function contentDisposition(type, name) {
  const ascii = String(name).replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/* ------------------------------------------------------------------ */
/*  Зеркало Google Диска и Google Таблиц                              */
/* ------------------------------------------------------------------ */
const STATUS_TEXT = ['В работе', 'Под риском', 'Планируется', 'Завершён'];
const ROLE_TEXT = { admin: 'Администратор', editor: 'Редактор', viewer: 'Просмотр' };
const ACCOUNT_STATUS_TEXT = { active: 'Активна', pending: 'Ожидает активации', blocked: 'Заблокирована' };
const ACTION_TEXT = {
  login: 'Вход в систему', logout: 'Выход из системы', activation: 'Активация администратора',
  project_create: 'Создание проекта', project_update: 'Редактирование проекта',
  project_archive: 'Архивирование проекта', project_restore: 'Восстановление проекта',
  version_restore: 'Восстановление версии', finance_change: 'Изменение финансов',
  event_change: 'Изменение ключевых дат', period_change: 'Изменение периодов',
  photo_upload: 'Загрузка фотографии', doc_upload: 'Загрузка документа',
  photo_delete: 'Удаление фотографии', doc_delete: 'Удаление документа',
  user_create: 'Создание пользователя', user_update: 'Изменение пользователя',
  user_delete: 'Удаление пользователя', role_change: 'Изменение прав доступа',
  password_change: 'Смена пароля', password_reset: 'Сброс пароля', export: 'Экспорт данных',
  google_sync: 'Синхронизация с Google',
};
const googleSyncState = { timer: null, running: false };

function buildGoogleTables() {
  const projects = latestProjects().slice().sort((a, b) => {
    const section = String(a.section || '').localeCompare(String(b.section || ''), 'ru');
    return section !== 0 ? section : a.name.localeCompare(b.name, 'ru');
  });
  const users = allAccountsStmt.all().slice().sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  const versions = db.prepare('SELECT rev, id, stamp, author_name, action FROM versions ORDER BY rev DESC LIMIT 10000').all();
  const actions = db.prepare('SELECT stamp, account_name, action, project_name, details FROM actions ORDER BY id DESC LIMIT 10000').all();
  const nameById = new Map(projects.map((p) => [p.id, p.name]));
  const now = new Date();

  const projectRows = [[
    'ID', 'Название', 'Раздел', 'Статус', 'Ответственный', 'Текущий этап', 'Процент выполнения',
    'Начало', 'Окончание', 'Бюджет, ₽', 'Потрачено, ₽', 'Остаток, ₽', 'Архив', 'Версия',
    'Дата изменения', 'Автор изменения',
  ]];
  projects.forEach((p) => {
    projectRows.push([
      p.id, p.name, p.section || 'Без раздела', STATUS_TEXT[p.status] || 'В работе', p.owner || '',
      p.stage || '', p.progress === null || p.progress === undefined ? '' : p.progress,
      p.start || '', p.end || '', p.budget ?? '', p.spent ?? '',
      p.budget != null && p.spent != null ? p.budget - p.spent : '',
      p.archived ? 'Да' : 'Нет', p.rev, p.stamp, p.authorName || '',
    ]);
  });

  const userRows = [['ID', 'ФИО', 'Уровень доступа', 'Статус', 'Создан', 'Последний вход']];
  const passwordRows = [['ФИО', 'Уровень доступа', 'Пароль', 'Пароль изменён']];
  users.forEach((u) => {
    userRows.push([u.id, u.name, ROLE_TEXT[u.role] || u.role, ACCOUNT_STATUS_TEXT[u.status] || u.status, u.created, u.last_login || '']);
    passwordRows.push([u.name, ROLE_TEXT[u.role] || u.role, u.password_plain || 'недоступен (задайте новый)', u.password_changed || '']);
  });

  const historyRows = [['Версия', 'Проект', 'Дата изменения', 'Автор', 'Тип действия']];
  versions.forEach((v) => {
    historyRows.push([
      v.rev, nameById.get(v.id) || v.id, v.stamp, v.author_name || 'Автор не указан',
      ACTION_TEXT[v.action] || 'Изменение данных',
    ]);
  });

  const eventRows = [['Проект', 'Событие', 'История сроков', 'Актуальный срок', 'Архив']];
  const financeRows = [['Проект', 'Раздел', 'Статья', 'Сумма, ₽']];
  projects.forEach((p) => {
    (p.events || []).forEach((e) => {
      const dates = e.dates || [];
      eventRows.push([
        p.name, e.text || '', dates.join(' → '), dates[dates.length - 1] || '', e.archived ? 'Да' : 'Нет',
      ]);
    });
    (p.lines || []).forEach((lines, index) => {
      (lines || []).forEach((line) => {
        financeRows.push([p.name, ['Бюджет', 'Потрачено', 'Остаток'][index], line.text || '', line.sum ?? 0]);
      });
    });
  });

  const actionRows = [['Дата', 'Пользователь', 'Действие', 'Проект', 'Детали']];
  actions.forEach((a) => {
    actionRows.push([a.stamp, a.account_name || 'Система', ACTION_TEXT[a.action] || a.action, a.project_name || '', a.details || '']);
  });

  const summaryRows = [
    ['Показатель', 'Значение'],
    ['Приложение', 'Вектор ВДНХ'],
    ['Дата синхронизации', now.toISOString()],
    ['Проектов', projects.length],
    ['Пользователей', users.length],
    ['Версий проектов', versions.length],
    ['Записей журнала', actions.length],
    ['Основная база', 'SQLite'],
  ];

  return {
    'Проекты': projectRows,
    'Пользователи': userRows,
    'Пароли': passwordRows,
    'История': historyRows,
    'Ключевые даты': eventRows,
    'Финансы': financeRows,
    'Журнал действий': actionRows,
    'Сводка': summaryRows,
  };
}

function buildPasswordArchive() {
  const users = allAccountsStmt.all().slice().sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  return JSON.stringify({
    application: 'Вектор ВДНХ',
    generatedAt: nowISO(),
    warning: 'Открытый архив паролей. Храните папку в закрытом доступе.',
    users: users.map((u) => ({
      id: u.id,
      name: u.name,
      role: u.role,
      status: u.status,
      password: u.password_plain || null,
      passwordChanged: u.password_changed || null,
    })),
  }, null, 2);
}

function setGoogleError(message) {
  setSetting('google_last_sync', nowISO());
  setSetting('google_last_status', 'error');
  setSetting('google_last_error', String(message || '').slice(0, 1000));
}

async function runGoogleMirror(account = null) {
  const config = getGoogleConfig();
  if (!config.configured) {
    throw Object.assign(new Error('Google-зеркало не настроено. Укажите сервисный аккаунт и откройте ему доступ к папке.'), {
      status: 400,
      code: 'google_not_configured',
    });
  }
  const snapshot = path.join(BACKUP_DIR, `google-sync-${Date.now()}.sqlite`);
  try {
    db.exec(`VACUUM INTO '${snapshot.replace(/'/g, "''")}'`);
    const files = [];
    for (const name of ['index.html', 'server.mjs', 'icons.js', 'sheets.py', 'google.mjs', 'README.md', 'package.json']) {
      const full = path.join(ROOT, name);
      if (!fs.existsSync(full)) continue;
      const mime = name.endsWith('.html') ? 'text/html' : name.endsWith('.mjs') ? 'text/javascript' : name.endsWith('.py') ? 'text/x-python' : name.endsWith('.json') ? 'application/json' : 'text/plain';
      files.push({ name, path: full, mime });
    }
    const result = await syncGoogleMirror({
      folderId: config.folderId,
      sheetId: getSetting('google_sheet_id') || config.sheetId || null,
      backupPath: snapshot,
      files,
      tables: buildGoogleTables(),
      passwordArchive: {
        name: 'vector-vdnh-passwords.json',
        content: buildPasswordArchive(),
      },
    });
    setSetting('google_sheet_id', result.sheetId);
    setSetting('google_last_sync', result.syncedAt);
    setSetting('google_last_status', 'ok');
    setSetting('google_last_error', '');
    if (account) logAction(account, 'google_sync', null, null, result.sheetUrl);
    return result;
  } catch (e) {
    setGoogleError(e.message);
    throw e;
  } finally {
    fsp.unlink(snapshot).catch(() => {});
  }
}

function scheduleGoogleSync(delay = 45000) {
  if (!googleConfigured() || googleSyncState.running) return;
  if (googleSyncState.timer) clearTimeout(googleSyncState.timer);
  googleSyncState.timer = setTimeout(async () => {
    googleSyncState.timer = null;
    if (googleSyncState.running) return;
    googleSyncState.running = true;
    try {
      await runGoogleMirror(null);
      console.log('[Вектор ВДНХ] Данные синхронизированы с Google.');
    } catch (e) {
      console.error('[Вектор ВДНХ] Ошибка синхронизации с Google:', e.message);
    } finally {
      googleSyncState.running = false;
    }
  }, delay);
  if (typeof googleSyncState.timer.unref === 'function') googleSyncState.timer.unref();
}

/* ------------------------------------------------------------------ */
/*  HTTP                                                               */
/* ------------------------------------------------------------------ */
async function readJsonBody(req) {
  const raw = await readBody(req);
  try {
    return JSON.parse(raw.toString('utf8') || '{}');
  } catch {
    return null;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    /* ---------- Публичные файлы ---------- */
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const file = await fsp.readFile(path.join(ROOT, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(file);
      return;
    }
    if (req.method === 'GET' && pathname === '/icons.js') {
      const file = await fsp.readFile(path.join(ROOT, 'icons.js'));
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
      res.end(file);
      return;
    }
    if (req.method === 'GET' && pathname === '/health') {
      return json(res, 200, { ok: true, auth: 'required' });
    }

    /* ---------- Аутентификация ---------- */
    if (req.method === 'GET' && pathname === '/api/auth/me') {
      const session = getSession(req);
      if (session) {
        return json(res, 200, { authenticated: true, user: publicUser(session.account), adminPending: false });
      }
      return json(res, 200, { authenticated: false, adminPending: adminPending() });
    }

    if (req.method === 'GET' && pathname === '/api/auth/directory') {
      const users = allAccountsStmt.all()
        .filter((u) => u.status !== 'blocked')
        .map((u) => ({ id: u.id, name: u.name, role: u.role, status: u.status }))
        .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
      return json(res, 200, { users, total: users.length });
    }

    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const payload = await readJsonBody(req);
      if (!payload) return json(res, 400, { error: 'Некорректный запрос' });
      const accountId = str(payload.accountId);
      const loginRaw = str(payload.login);
      const password = typeof payload.password === 'string' ? payload.password : '';
      const key = rateKey(req, 'login', accountId || loginRaw);
      if (password.length > 128) {
        noteRateFailure(key);
        return json(res, 401, { error: 'Неверные ФИО или пароль' });
      }
      if (isRateLimited(key)) {
        return json(res, 429, { error: 'Слишком много неудачных попыток входа. Повторите позже.' });
      }
      const account = accountId
        ? accountByIdStmt.get(accountId)
        : accountByLoginStmt.get(normalizeLogin(loginRaw));
      if (!account) {
        verifyPassword(password, DUMMY_PASSWORD.hash, DUMMY_PASSWORD.salt);
        noteRateFailure(key);
        return json(res, 401, { error: 'Неверные ФИО или пароль' });
      }
      if (account.role === 'admin' && (account.status !== 'active' || !account.password_hash)) {
        return json(res, 403, {
          error: 'Учётная запись администратора не активирована',
          code: 'admin_pending',
        });
      }
      if (account.status !== 'active' || !verifyPassword(password, account.password_hash, account.salt)) {
        noteRateFailure(key);
        return json(res, 401, { error: 'Неверные ФИО или пароль' });
      }
      clearRateFailures(key);
      const stamp = nowISO();
      db.prepare('UPDATE accounts SET last_login = ? WHERE id = ?').run(stamp, account.id);
      const fresh = accountByIdStmt.get(account.id);
      logAction(fresh, 'login');
      createSession(req, res, fresh);
      return json(res, 200, { user: publicUser(fresh) });
    }

    if (req.method === 'POST' && pathname === '/api/auth/activate') {
      const payload = await readJsonBody(req);
      if (!payload) return json(res, 400, { error: 'Некорректный запрос' });
      if (!adminPending()) return json(res, 400, { error: 'Учётная запись администратора уже активирована' });
      const key = rateKey(req, 'activate', 'admin');
      if (isRateLimited(key)) {
        return json(res, 429, { error: 'Слишком много неудачных попыток. Повторите позже.' });
      }
      const code = normalizeActivationCode(payload.code);
      const storedHash = getSetting('admin_activation_hash');
      let codeOk = false;
      if (code && storedHash) {
        const supplied = Buffer.from(sha256(code), 'hex');
        const expected = Buffer.from(storedHash, 'hex');
        codeOk = supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
      }
      if (!codeOk) {
        noteRateFailure(key);
        return json(res, 400, { error: 'Неверный код активации' });
      }
      const password = typeof payload.password === 'string' ? payload.password : '';
      const pwdError = passwordError(password, 'admin');
      if (pwdError) return json(res, 400, { error: pwdError });
      const admin = getAdminAccount();
      if (!admin) return json(res, 500, { error: 'Учётная запись администратора не найдена' });
      const { salt, hash } = hashPassword(password);
      const stamp = nowISO();
      updateAccountStmt.run(admin.name, 'admin', hash, salt, password, 'admin', 'active', stamp, stamp, admin.id);
      deleteSettingStmt.run('admin_activation_hash');
      try { fs.unlinkSync(ACTIVATION_FILE); } catch { /* файла может не быть */ }
      clearRateFailures(key);
      const fresh = accountByIdStmt.get(admin.id);
      logAction(fresh, 'activation');
      createSession(req, res, fresh);
      scheduleGoogleSync();
      console.log('[Вектор ВДНХ] Учётная запись администратора активирована.');
      return json(res, 200, { user: publicUser(fresh) });
    }

    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      const session = getSession(req);
      if (session) {
        logAction(session.account, 'logout');
        deleteSessionStmt.run(session.tokenHash);
      }
      clearSessionCookie(req, res);
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/auth/password') {
      const auth = requireAuth(req, res);
      if (!auth) return;
      const payload = await readJsonBody(req);
      if (!payload) return json(res, 400, { error: 'Некорректный запрос' });
      const account = accountByIdStmt.get(auth.account.id);
      if (!account) return json(res, 401, { error: 'Требуется авторизация' });
      if (!verifyPassword(str(payload.currentPassword), account.password_hash, account.salt)) {
        return json(res, 400, { error: 'Текущий пароль указан неверно' });
      }
      const pwdError = passwordError(payload.newPassword, account.role);
      if (pwdError) return json(res, 400, { error: pwdError });
      const { salt, hash } = hashPassword(payload.newPassword);
      db.prepare('UPDATE accounts SET password_hash = ?, salt = ?, password_plain = ?, password_changed = ? WHERE id = ?')
        .run(hash, salt, payload.newPassword, nowISO(), account.id);
      revokeSessions(account.id, auth.tokenHash);
      logAction(auth.account, 'password_change');
      scheduleGoogleSync();
      return json(res, 200, { ok: true });
    }

    /* ---------- Синхронизация между устройствами ---------- */
    if (req.method === 'GET' && pathname === '/api/sync') {
      const auth = requireAuth(req, res);
      if (!auth) return;
      return json(res, 200, { rev: maxRevStmt.get().rev, serverTime: nowISO() });
    }

    /* ---------- Данные проектов ---------- */
    if (req.method === 'GET' && pathname === '/api') {
      const auth = requireAuth(req, res);
      if (!auth) return;
      const id = url.searchParams.get('id');
      if (id) {
        const rows = byIdStmt.all(id);
        if (!rows.length) return json(res, 404, { error: 'Проект не найден' });
        const versions = rows.map(parseBody);
        return json(res, 200, { project: versions[0], versions });
      }
      return json(res, 200, { rev: maxRevStmt.get().rev, projects: latestProjects() });
    }

    if (req.method === 'POST' && pathname === '/api') {
      const auth = requireAuth(req, res, ['admin', 'editor']);
      if (!auth) return;
      const payload = await readJsonBody(req);
      if (!payload) return json(res, 400, { error: 'Некорректный JSON' });
      const incoming = payload.project || payload;
      if (!incoming || typeof incoming !== 'object') return json(res, 400, { error: 'Не переданы данные проекта' });

      const id = str(incoming.id);
      const existingRows = id ? byIdStmt.all(id) : [];
      const existing = existingRows.length ? parseBody(existingRows[0]) : null;

      if (existing) {
        const baseRev = payload.baseRev === undefined ? incoming.rev : payload.baseRev;
        if (baseRev !== undefined && baseRev !== null && Number(baseRev) !== existing.rev) {
          return json(res, 409, {
            error: 'Проект был изменён другим пользователем. Обновите данные перед сохранением.',
            current: existing,
          });
        }
      }

      const clean = normalizeProject(incoming, existing);
      if (!clean.name) return json(res, 400, { error: 'Укажите название проекта' });
      if (clean.progress !== null && (clean.progress < 0 || clean.progress > 100)) {
        return json(res, 400, { error: 'Процент выполнения должен быть от 0 до 100' });
      }
      for (const key of ['start', 'end']) {
        if (!isValidDateString(clean[key])) {
          return json(res, 400, { error: 'Некорректная дата: укажите год или существующую дату в формате ДД.ММ.ГГГГ' });
        }
      }
      for (const period of clean.periods) {
        if (!isValidDateString(period.start) || !isValidDateString(period.end)) {
          return json(res, 400, { error: 'Некорректная дата периода: укажите год или существующую дату в формате ДД.ММ.ГГГГ' });
        }
      }
      for (const event of clean.events) {
        if (event.dates.some((d) => !isValidDateString(d))) {
          return json(res, 400, { error: 'Некорректная дата события: укажите существующую дату в формате ДД.ММ.ГГГГ' });
        }
      }
      for (const key of ['progress', 'budget', 'spent']) {
        const raw = incoming[key];
        if (raw !== undefined && raw !== null && raw !== '') {
          const n = Number(raw);
          if (!Number.isInteger(n) || n < 0) {
            return json(res, 400, { error: 'Числовые значения должны быть неотрицательными целыми числами' });
          }
        }
      }
      if (clean.start && clean.end) {
        const s = dateValue(clean.start, false);
        const e = dateValue(clean.end, true);
        if (s && e && e < s) return json(res, 400, { error: 'Дата окончания не может быть раньше даты начала' });
      }

      const stamp = nowISO();
      const previousNotes = new Map((existing?.notes || []).map((n) => [n.id, n]));
      clean.notes = clean.notes.map((note) => {
        const previous = previousNotes.get(note.id);
        if (previous) {
          return {
            id: note.id,
            stamp: previous.stamp,
            text: note.text,
            rev: previous.rev ?? null,
            authorId: previous.authorId || '',
            authorName: previous.authorName || '',
          };
        }
        return { ...note, stamp, authorId: auth.account.id, authorName: auth.account.name };
      });

      const actionCode = classifyProjectAction(existing, clean);
      const info = insertVersion.run(clean.id, stamp, JSON.stringify(clean), auth.account.id, auth.account.name, actionCode);
      const saved = {
        ...clean,
        rev: Number(info.lastInsertRowid),
        stamp,
        authorId: auth.account.id,
        authorName: auth.account.name,
        actionCode,
      };
      const changed = changedFields(existing, clean);
      logAction(
        auth.account,
        actionCode,
        clean.id,
        clean.name,
        changed.length ? 'Изменены поля: ' + changed.join(', ') : null,
      );
      scheduleGoogleSync();
      return json(res, 200, { project: saved, rev: saved.rev });
    }

    if (req.method === 'POST' && pathname === '/upload') {
      const auth = requireAuth(req, res, ['admin', 'editor']);
      if (!auth) return;
      const projectId = url.searchParams.get('project') || '';
      const name = url.searchParams.get('name') || 'file';
      const mime = url.searchParams.get('mime') || 'application/octet-stream';
      const kind = url.searchParams.get('kind') === 'photo' ? 'photo' : 'doc';
      if (!projectId) return json(res, 400, { error: 'Не указан проект' });
      if (!byIdStmt.all(projectId).length) return json(res, 404, { error: 'Проект не найден' });
      const uploadExt = extOf(name);
      if (kind === 'photo' && !IMAGE_EXT.has(uploadExt)) {
        return json(res, 400, { error: 'Неподдерживаемый формат изображения' });
      }
      if (kind === 'doc' && !DOC_EXT.has(uploadExt)) {
        return json(res, 400, { error: 'Неподдерживаемый формат документа' });
      }
      const declared = Number(req.headers['content-length'] || 0);
      if (declared > MAX_FILE) return json(res, 413, { error: 'Файл больше 30 МБ' });
      const buf = await readBody(req, MAX_FILE + 1024);
      if (!buf.length) return json(res, 400, { error: 'Пустой файл' });
      if (buf.length > MAX_FILE) return json(res, 413, { error: 'Файл больше 30 МБ' });
      const key = crypto.randomUUID();
      insertFile.run(key, projectId, name, mime, buf.length, buf, nowISO());
      return json(res, 200, { key, name, mime, size: buf.length, kind });
    }

    /* ---------- Управление пользователями ---------- */
    if (req.method === 'GET' && pathname === '/api/users/directory') {
      const auth = requireAuth(req, res);
      if (!auth) return;
      const users = allAccountsStmt.all()
        .filter((u) => u.status === 'active')
        .map((u) => ({ id: u.id, name: u.name }))
        .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
      return json(res, 200, { users });
    }

    if (req.method === 'GET' && pathname === '/api/users') {
      const auth = requireAuth(req, res, ['admin']);
      if (!auth) return;
      const users = allAccountsStmt.all().map(adminUser).sort((a, b) => a.name.localeCompare(b.name, 'ru'));
      return json(res, 200, { users, total: users.length });
    }

    if (req.method === 'POST' && pathname === '/api/users') {
      const auth = requireAuth(req, res, ['admin']);
      if (!auth) return;
      const payload = await readJsonBody(req);
      if (!payload) return json(res, 400, { error: 'Некорректный запрос' });
      const name = cleanName(payload.name);
      if (!name) return json(res, 400, { error: 'Укажите ФИО пользователя' });
      const login = normalizeLogin(name);
      if (!login) return json(res, 400, { error: 'Укажите ФИО пользователя' });
      const role = payload.canEdit === true ? 'editor' : 'viewer';
      const pwdError = passwordError(payload.password, role);
      if (pwdError) return json(res, 400, { error: pwdError });
      if (accountByLoginStmt.get(login)) {
        return json(res, 409, { error: 'Пользователь с таким ФИО уже существует' });
      }
      const { salt, hash } = hashPassword(payload.password);
      const id = crypto.randomUUID();
      const stamp = nowISO();
      try {
        insertAccountStmt.run(id, name, login, hash, salt, payload.password, role, 'active', stamp, stamp);
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) {
          return json(res, 409, { error: 'Пользователь с таким ФИО уже существует' });
        }
        throw e;
      }
      const user = adminUser(accountByIdStmt.get(id));
      logAction(auth.account, 'user_create', null, null, `Создан пользователь: ${name}; доступ: ${role === 'editor' ? 'редактор' : 'просмотр'}`);
      scheduleGoogleSync();
      return json(res, 200, { user });
    }

    if (req.method === 'POST' && pathname === '/api/users/update') {
      const auth = requireAuth(req, res, ['admin']);
      if (!auth) return;
      const payload = await readJsonBody(req);
      if (!payload) return json(res, 400, { error: 'Некорректный запрос' });
      const target = accountByIdStmt.get(str(payload.id));
      if (!target) return json(res, 404, { error: 'Пользователь не найден' });
      const name = cleanName(payload.name);
      if (!name) return json(res, 400, { error: 'Укажите ФИО пользователя' });
      const isAdminTarget = target.role === 'admin';
      const role = isAdminTarget ? 'admin' : payload.canEdit === true ? 'editor' : 'viewer';
      const login = isAdminTarget ? 'admin' : normalizeLogin(name);
      const duplicate = accountByLoginStmt.get(login);
      if (duplicate && duplicate.id !== target.id) {
        return json(res, 409, { error: 'Пользователь с таким ФИО уже существует' });
      }
      let passwordHash = target.password_hash;
      let salt = target.salt;
      let passwordPlain = target.password_plain;
      let passwordChanged = target.password_changed;
      let passwordProvided = false;
      if (typeof payload.password === 'string' && payload.password !== '') {
        const pwdError = passwordError(payload.password, role);
        if (pwdError) return json(res, 400, { error: pwdError });
        const hashed = hashPassword(payload.password);
        passwordHash = hashed.hash;
        salt = hashed.salt;
        passwordPlain = payload.password;
        passwordChanged = nowISO();
        passwordProvided = true;
      }
      const roleChanged = target.role !== role;
      try {
        updateAccountStmt.run(
          name, login, passwordHash, salt, passwordPlain, role, target.status,
          target.last_login, passwordChanged, target.id,
        );
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) {
          return json(res, 409, { error: 'Пользователь с таким ФИО уже существует' });
        }
        throw e;
      }
      if (roleChanged || passwordProvided) {
        revokeSessions(target.id, target.id === auth.account.id ? auth.tokenHash : null);
      }
      if (roleChanged) {
        logAction(auth.account, 'role_change', null, null, `Пользователь: ${name}; новый уровень доступа: ${role === 'editor' ? 'редактор' : role === 'viewer' ? 'просмотр' : 'администратор'}`);
      }
      if (passwordProvided) {
        logAction(auth.account, 'password_reset', null, null, `Сброшен пароль пользователя: ${name}`);
      }
      if (name !== target.name) {
        logAction(auth.account, 'user_update', null, null, `Изменено ФИО: ${target.name} → ${name}`);
      }
      const user = adminUser(accountByIdStmt.get(target.id));
      scheduleGoogleSync();
      return json(res, 200, { user, passwordChanged: passwordProvided, roleChanged });
    }

    if (req.method === 'POST' && pathname === '/api/users/reset-password') {
      const auth = requireAuth(req, res, ['admin']);
      if (!auth) return;
      const payload = await readJsonBody(req);
      if (!payload) return json(res, 400, { error: 'Некорректный запрос' });
      const target = accountByIdStmt.get(str(payload.id));
      if (!target) return json(res, 404, { error: 'Пользователь не найден' });
      const pwdError = passwordError(payload.password, target.role);
      if (pwdError) return json(res, 400, { error: pwdError });
      const hashed = hashPassword(payload.password);
      const changed = nowISO();
      updateAccountStmt.run(
        target.name, target.login, hashed.hash, hashed.salt, payload.password,
        target.role, target.status, target.last_login, changed, target.id,
      );
      revokeSessions(target.id, target.id === auth.account.id ? auth.tokenHash : null);
      logAction(auth.account, 'password_reset', null, null, `Сброшен пароль пользователя: ${target.name}`);
      scheduleGoogleSync();
      return json(res, 200, { ok: true, user: adminUser(accountByIdStmt.get(target.id)) });
    }

    if (req.method === 'POST' && pathname === '/api/users/delete') {
      const auth = requireAuth(req, res, ['admin']);
      if (!auth) return;
      const payload = await readJsonBody(req);
      if (!payload) return json(res, 400, { error: 'Некорректный запрос' });
      const target = accountByIdStmt.get(str(payload.id));
      if (!target) return json(res, 404, { error: 'Пользователь не найден' });
      if (target.id === auth.account.id) {
        return json(res, 400, { error: 'Нельзя удалить собственную учётную запись' });
      }
      if (target.role === 'admin' && adminCountStmt.get().c <= 1) {
        return json(res, 400, { error: 'Нельзя удалить единственную учётную запись администратора' });
      }
      deleteAccountSessionsStmt.run(target.id);
      deleteAccountStmt.run(target.id);
      logAction(auth.account, 'user_delete', null, null, `Удалён пользователь: ${target.name}`);
      scheduleGoogleSync();
      return json(res, 200, { ok: true });
    }

    /* ---------- Журнал действий ---------- */
    if (req.method === 'GET' && pathname === '/api/actions') {
      const auth = requireAuth(req, res, ['admin']);
      if (!auth) return;
      const where = [];
      const params = [];
      const user = url.searchParams.get('user');
      const project = url.searchParams.get('project');
      const type = url.searchParams.get('type');
      const from = url.searchParams.get('from');
      const to = url.searchParams.get('to');
      if (user) { where.push('account_id = ?'); params.push(user); }
      if (project) { where.push('project_id = ?'); params.push(project); }
      if (type) { where.push('action = ?'); params.push(type); }
      if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) { where.push('stamp >= ?'); params.push(from + 'T00:00:00.000Z'); }
      if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) { where.push('stamp <= ?'); params.push(to + 'T23:59:59.999Z'); }
      const sql = `SELECT id, stamp, account_id, account_name, action, project_id, project_name, details
        FROM actions ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY id DESC LIMIT 500`;
      const items = db.prepare(sql).all(...params);
      const users = db.prepare(`SELECT DISTINCT account_id AS id, account_name AS name FROM actions
        WHERE account_id IS NOT NULL ORDER BY account_name`).all();
      const projects = db.prepare(`SELECT DISTINCT project_id AS id, project_name AS name FROM actions
        WHERE project_id IS NOT NULL ORDER BY project_name`).all();
      const types = [
        'login', 'logout', 'activation',
        'project_create', 'project_update', 'project_archive', 'project_restore', 'version_restore',
        'finance_change', 'event_change', 'period_change',
        'photo_upload', 'doc_upload', 'photo_delete', 'doc_delete',
        'user_create', 'user_update', 'user_delete', 'role_change',
        'password_change', 'password_reset', 'export', 'google_sync',
      ];
      return json(res, 200, { items, total: items.length, users, projects, types });
    }

    /* ---------- Google-зеркало ---------- */
    if (req.method === 'GET' && pathname === '/api/google/status') {
      const auth = requireAuth(req, res, ['admin']);
      if (!auth) return;
      const config = getGoogleConfig();
      const sheetId = getSetting('google_sheet_id') || config.sheetId || null;
      return json(res, 200, {
        enabled: config.enabled,
        configured: config.configured,
        authMode: config.authMode,
        folderId: config.folderId,
        folderUrl: config.folderUrl,
        serviceAccountEmail: config.serviceAccountEmail,
        sheetId,
        sheetUrl: sheetId ? `https://docs.google.com/spreadsheets/d/${sheetId}/edit` : null,
        lastSync: getSetting('google_last_sync') || null,
        lastStatus: getSetting('google_last_status') || null,
        lastError: getSetting('google_last_error') || null,
        configError: config.error || null,
      });
    }

    if (req.method === 'POST' && pathname === '/api/google/sync') {
      const auth = requireAuth(req, res, ['admin']);
      if (!auth) return;
      try {
        const result = await runGoogleMirror(auth.account);
        return json(res, 200, { ...result, status: 'ok' });
      } catch (e) {
        return json(res, e.status || 500, { error: e.message || 'Не удалось синхронизировать данные с Google', code: e.code || null });
      }
    }

    /* ---------- Экспорт ---------- */
    if (req.method === 'GET' && pathname === '/archive.json') {
      const auth = requireAuth(req, res, ['admin']);
      if (!auth) return;
      const versions = db.prepare('SELECT rev, id, stamp, body, author_id, author_name, action FROM versions ORDER BY rev').all().map((r) => ({
        rev: r.rev,
        id: r.id,
        stamp: r.stamp,
        authorId: r.author_id || null,
        authorName: r.author_name || null,
        action: r.action || null,
        project: JSON.parse(r.body),
      }));
      const files = db.prepare('SELECT key, project, name, mime, size, created FROM files ORDER BY created').all();
      logAction(auth.account, 'export');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': contentDisposition('attachment', `vector-vdnh-export-${new Date().toISOString().slice(0, 10)}.json`),
      });
      res.end(JSON.stringify({ application: 'Вектор ВДНХ', exportedAt: nowISO(), projects: latestProjects(), versions, files }, null, 2));
      return;
    }

    /* ---------- Файлы ---------- */
    if (req.method === 'GET' && pathname.startsWith('/files/')) {
      const auth = requireAuth(req, res);
      if (!auth) return;
      const key = pathname.slice('/files/'.length);
      const row = fileStmt.get(key);
      if (!row) return json(res, 404, { error: 'Файл не найден' });
      const ext = extOf(row.name);
      const download = url.searchParams.has('download');

      if (url.searchParams.has('preview') && !download) {
        if (EXCEL_EXT.has(ext)) {
          try {
            const data = await excelPreview(row.content, ext);
            return json(res, 200, { type: 'table', name: row.name, ...data });
          } catch (e) {
            return json(res, 415, { error: 'Не удалось построить предпросмотр таблицы', detail: String(e.message || e) });
          }
        }
        if (OFFICE_EXT.has(ext)) {
          const pdf = await officePreview(row.content, ext);
          if (!pdf) {
            return json(res, 415, {
              error: 'Предпросмотр недоступен',
              detail: 'На сервере не установлен LibreOffice. Оригинал доступен для скачивания.',
            });
          }
          res.writeHead(200, {
            'Content-Type': 'application/pdf',
            'Content-Length': pdf.length,
            'Content-Disposition': contentDisposition('inline', row.name.replace(/\.[^.]+$/, '.pdf')),
            'Cache-Control': 'private, no-store',
          });
          res.end(pdf);
          return;
        }
      }

      let mime = DOC_MIME[ext] || 'application/octet-stream';
      if (ext === 'pdf') mime = 'application/pdf';
      if (IMAGE_EXT.has(ext)) mime = `image/${ext === 'jpg' ? 'jpeg' : ext}`;
      const inlineAllowed = IMAGE_EXT.has(ext) || ext === 'pdf';
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': row.content.length,
        'Content-Disposition': contentDisposition(download || !inlineAllowed ? 'attachment' : 'inline', row.name),
        'Cache-Control': 'private, no-store',
      });
      res.end(row.content);
      return;
    }

    return json(res, 404, { error: 'Не найдено' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, e.status || 500, { error: e.message || 'Внутренняя ошибка сервера' });
    else res.end();
  }
});

/* Сравнение дат с учётом точности (год / полная дата) */
function dateValue(value, isEnd) {
  const s = str(value).trim();
  let m = s.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  if (m) return Date.UTC(+m[3], +m[2] - 1, +m[1]);
  m = s.match(/^(\d{4})$/);
  if (m) return isEnd ? Date.UTC(+m[1], 11, 31) : Date.UTC(+m[1], 0, 1);
  return null;
}

/* ------------------------------------------------------------------ */
/*  Старт                                                              */
/* ------------------------------------------------------------------ */
if (ARGS.includes('--backup')) {
  createBackup();
  process.exit(0);
}
if (ARGS.includes('--empty')) {
  console.log('[Вектор ВДНХ] Режим пустой базы: демонстрационные данные не добавляются.');
} else if (!DB_EXISTED && maxRevStmt.get().rev === 0) {
  seedDatabase();
}

ensureAdminAccount();
cleanupSessions();
const sessionCleanupTimer = setInterval(cleanupSessions, 30 * 60 * 1000);
if (typeof sessionCleanupTimer.unref === 'function') sessionCleanupTimer.unref();

if (ARGS.includes('--google-sync')) {
  try {
    const result = await runGoogleMirror(null);
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  } catch (e) {
    console.error('[Вектор ВДНХ] Ошибка синхронизации с Google:', e.message);
    process.exit(1);
  }
}

server.listen(PORT, HOST, () => {
  if (googleConfigured()) scheduleGoogleSync(30000);
  console.log(`[Вектор ВДНХ] Сервер запущен: http://${HOST}:${PORT}`);
  console.log(`[Вектор ВДНХ] База данных: ${DB_PATH}`);
  if (!findSoffice()) {
    console.log('[Вектор ВДНХ] LibreOffice не найден: предпросмотр Word/PowerPoint недоступен, оригиналы скачиваются.');
  }
});
