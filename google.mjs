/**
 * «Вектор ВДНХ» — зеркалирование данных в Google Диск и Google Таблицы.
 *
 * Основная база остаётся SQLite. Модуль:
 *  - загружает резервную копию SQLite в указанную папку Google Диска;
 *  - обновляет копии системных файлов;
 *  - ведёт читаемое представление данных в Google Таблице.
 *
 * Требуется сервисный аккаунт Google с доступом к папке.
 * Переменные окружения:
 *   GOOGLE_DRIVE_FOLDER_ID       — идентификатор папки (по умолчанию папка проекта)
 *   GOOGLE_SERVICE_ACCOUNT_FILE  — путь к JSON-ключу сервисного аккаунта
 *   GOOGLE_SERVICE_ACCOUNT_JSON  — JSON-ключ строкой (альтернатива файлу)
 *   GOOGLE_SHEETS_ID             — необязательный ID существующей таблицы
 *   GOOGLE_MIRROR_ENABLED        — false отключает зеркалирование
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULT_FOLDER_ID = '1F7HyXMcan3zQbfXwterBCt92vvcQKW_f';
const SHEET_NAME = 'Вектор ВДНХ — база данных';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const SCOPES = 'https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/spreadsheets';

let tokenCache = { token: null, expiresAt: 0, email: null };

function readCredentials() {
  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    try {
      return JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
    } catch (e) {
      throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON содержит некорректный JSON');
    }
  }
  const file = process.env.GOOGLE_SERVICE_ACCOUNT_FILE;
  if (!file) return null;
  const resolved = path.isAbsolute(file) ? file : path.resolve(process.cwd(), file);
  if (!fs.existsSync(resolved)) throw new Error('Файл ключа сервисного аккаунта не найден: ' + resolved);
  return JSON.parse(fs.readFileSync(resolved, 'utf8'));
}

export function getGoogleConfig() {
  const folderId = process.env.GOOGLE_DRIVE_FOLDER_ID || DEFAULT_FOLDER_ID;
  const enabled = String(process.env.GOOGLE_MIRROR_ENABLED || 'true').toLowerCase() !== 'false';
  const oauthClientId = process.env.GOOGLE_OAUTH_CLIENT_ID || '';
  const oauthClientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET || '';
  const oauthRefreshToken = process.env.GOOGLE_OAUTH_REFRESH_TOKEN || '';
  const oauth = Boolean(oauthClientId && oauthClientSecret && oauthRefreshToken);
  let credentials = null;
  let error = null;
  if (!oauth) {
    try {
      credentials = readCredentials();
    } catch (e) {
      error = e.message;
    }
  }
  const serviceAccount = Boolean(credentials && credentials.client_email && credentials.private_key);
  const configured = Boolean(enabled && folderId && (oauth || serviceAccount));
  return {
    enabled,
    configured,
    authMode: oauth ? 'oauth' : serviceAccount ? 'service_account' : null,
    folderId,
    folderUrl: `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`,
    sheetId: process.env.GOOGLE_SHEETS_ID || null,
    serviceAccountEmail: credentials?.client_email || null,
    error,
  };
}

export function googleConfigured() {
  return getGoogleConfig().configured;
}

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

async function getAccessToken() {
  const cfg = getGoogleConfig();
  if (!cfg.configured) {
    const reason = cfg.error ? ': ' + cfg.error : '';
    throw Object.assign(new Error('Google-зеркало не настроено' + reason), { code: 'google_not_configured' });
  }
  const cacheKey = cfg.authMode === 'oauth'
    ? 'oauth:' + process.env.GOOGLE_OAUTH_CLIENT_ID
    : 'sa:' + cfg.serviceAccountEmail;
  if (tokenCache.token && tokenCache.email === cacheKey && tokenCache.expiresAt > Date.now() + 60000) {
    return tokenCache.token;
  }
  const tokenUrl = 'https://oauth2.googleapis.com/token';
  let res;
  if (cfg.authMode === 'oauth') {
    res = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: process.env.GOOGLE_OAUTH_CLIENT_ID,
        client_secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
        refresh_token: process.env.GOOGLE_OAUTH_REFRESH_TOKEN,
      }),
    });
  } else {
    const credentials = readCredentials();
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const claims = {
      iss: credentials.client_email,
      scope: SCOPES,
      aud: credentials.token_uri || tokenUrl,
      iat: now,
      exp: now + 3600,
    };
    const unsigned = base64url(JSON.stringify(header)) + '.' + base64url(JSON.stringify(claims));
    const signature = crypto.sign('RSA-SHA256', Buffer.from(unsigned), credentials.private_key).toString('base64url');
    const assertion = unsigned + '.' + signature;
    res = await fetch(credentials.token_uri || tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.access_token) {
    const message = data?.error_description || data?.error || ('HTTP ' + res.status);
    throw new Error('Не удалось получить доступ к Google API: ' + message);
  }
  tokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
    email: cacheKey,
  };
  return data.access_token;
}

async function authorizedFetch(url, options = {}, retry = true) {
  const token = await getAccessToken();
  const headers = { ...(options.headers || {}), Authorization: 'Bearer ' + token };
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401 && retry) {
    tokenCache = { token: null, expiresAt: 0, email: null };
    return authorizedFetch(url, options, false);
  }
  return res;
}

async function apiJson(url, options = {}) {
  const res = await authorizedFetch(url, options);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not json */ }
  if (!res.ok) {
    const message = data?.error?.message || data?.error_description || text.slice(0, 300) || ('HTTP ' + res.status);
    const error = new Error('Google API: ' + message);
    error.status = res.status;
    throw error;
  }
  return data;
}

function escapeQuery(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function getFolder(folderId) {
  try {
    return await apiJson(`${DRIVE_API}/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType,webViewLink&supportsAllDrives=true`);
  } catch (e) {
    if (e.status === 404 || e.status === 403) {
      throw new Error('Нет доступа к папке Google Диска. Предоставьте сервисному аккаунту право редактора на папку.');
    }
    throw e;
  }
}

async function findFile(name, folderId, mimeType = null) {
  const conditions = [`name = '${escapeQuery(name)}'`, `'${escapeQuery(folderId)}' in parents`, 'trashed = false'];
  if (mimeType) conditions.push(`mimeType = '${escapeQuery(mimeType)}'`);
  const url = `${DRIVE_API}/files?q=${encodeURIComponent(conditions.join(' and '))}&fields=files(id,name,mimeType,webViewLink)&spaces=drive&supportsAllDrives=true&includeItemsFromAllDrives=true`;
  const data = await apiJson(url);
  return data?.files?.[0] || null;
}

async function createBinaryFile(name, content, mimeType, folderId) {
  const metadata = { name, parents: [folderId] };
  if (content.length <= 4 * 1024 * 1024) {
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('file', new Blob([content], { type: mimeType }), name);
    return apiJson(`${UPLOAD_API}/files?uploadType=multipart&fields=id,name,webViewLink&supportsAllDrives=true`, {
      method: 'POST',
      body: form,
    });
  }
  const init = await authorizedFetch(`${UPLOAD_API}/files?uploadType=resumable&fields=id,name,webViewLink&supportsAllDrives=true`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType,
      'X-Upload-Content-Length': String(content.length),
    },
    body: JSON.stringify(metadata),
  });
  if (!init.ok) {
    const text = await init.text();
    throw new Error('Google Drive: не удалось начать загрузку файла. ' + text.slice(0, 200));
  }
  const location = init.headers.get('location');
  if (!location) throw new Error('Google Drive: не получен адрес загрузки файла');
  const upload = await fetch(location, {
    method: 'PUT',
    headers: { 'Content-Type': mimeType },
    body: content,
  });
  const data = await upload.json().catch(() => null);
  if (!upload.ok || !data?.id) {
    throw new Error('Google Drive: не удалось загрузить файл (HTTP ' + upload.status + ')');
  }
  return data;
}

async function uploadFile(name, content, mimeType, folderId) {
  const existing = await findFile(name, folderId);
  if (!existing) return createBinaryFile(name, content, mimeType, folderId);
  const res = await authorizedFetch(`${UPLOAD_API}/files/${encodeURIComponent(existing.id)}?uploadType=media&fields=id,name,webViewLink&supportsAllDrives=true`, {
    method: 'PATCH',
    headers: { 'Content-Type': mimeType },
    body: content,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error('Google Drive: не удалось обновить файл ' + name);
  return { ...existing, ...data };
}

async function createFolder(name, parentId) {
  return apiJson(`${DRIVE_API}/files?fields=id,name,webViewLink&supportsAllDrives=true`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] }),
  });
}

async function ensureSubfolder(name, parentId) {
  const existing = await findFile(name, parentId, 'application/vnd.google-apps.folder');
  if (existing) return existing;
  return createFolder(name, parentId);
}

async function createSpreadsheet(folderId, name = SHEET_NAME) {
  return apiJson(`${DRIVE_API}/files?fields=id,name,webViewLink&supportsAllDrives=true`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({
      name,
      mimeType: 'application/vnd.google-apps.spreadsheet',
      parents: [folderId],
    }),
  });
}

async function getSpreadsheet(sheetId) {
  return apiJson(`${SHEETS_API}/${encodeURIComponent(sheetId)}?fields=spreadsheetId,properties.title,sheets.properties`);
}

async function ensureSpreadsheet(sheetId, folderId, name = SHEET_NAME) {
  if (sheetId) return getSpreadsheet(sheetId);
  const existing = await findFile(name, folderId, 'application/vnd.google-apps.spreadsheet');
  if (existing) return getSpreadsheet(existing.id);
  const created = await createSpreadsheet(folderId, name);
  return getSpreadsheet(created.id);
}

function clampCell(value) {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text.length > 45000 ? text.slice(0, 45000) + '…' : text;
}

function normalizedRows(rows) {
  return (rows || []).map((row) => row.map(clampCell));
}

async function ensureTables(sheetId, titles) {
  let meta = await getSpreadsheet(sheetId);
  let sheets = (meta.sheets || []).map((s) => s.properties);
  if (sheets.length === 1 && sheets[0].title === 'Sheet1' && titles.includes('Проекты')) {
    await apiJson(`${SHEETS_API}/${encodeURIComponent(sheetId)}:batchUpdate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [{ updateSheetProperties: { properties: { sheetId: sheets[0].sheetId, title: 'Проекты' }, fields: 'title' } }],
      }),
    });
    sheets[0].title = 'Проекты';
  }
  const missing = titles.filter((title) => !sheets.some((s) => s.title === title));
  if (missing.length) {
    await apiJson(`${SHEETS_API}/${encodeURIComponent(sheetId)}:batchUpdate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: missing.map((title) => ({ addSheet: { properties: { title } } })),
      }),
    });
    meta = await getSpreadsheet(sheetId);
    sheets = (meta.sheets || []).map((s) => s.properties);
  }
  return sheets;
}

async function writeTable(sheetId, title, rows) {
  const range = `'${title.replace(/'/g, "''")}'!A1`;
  await apiJson(`${SHEETS_API}/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(range)}:clear`, { method: 'POST' });
  if (!rows.length) return;
  await apiJson(`${SHEETS_API}/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(range)}?valueInputOption=RAW`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ range, majorDimension: 'ROWS', values: normalizedRows(rows) }),
  });
}

async function formatTables(sheetId, sheets, titles) {
  const requests = [];
  for (const title of titles) {
    const info = sheets.find((s) => s.title === title);
    if (!info) continue;
    requests.push({
      updateSheetProperties: {
        properties: { sheetId: info.sheetId, gridProperties: { frozenRowCount: 1 } },
        fields: 'gridProperties.frozenRowCount',
      },
    });
    requests.push({
      repeatCell: {
        range: { sheetId: info.sheetId, startRowIndex: 0, endRowIndex: 1 },
        cell: { userEnteredFormat: { textFormat: { bold: true } } },
        fields: 'userEnteredFormat.textFormat.bold',
      },
    });
  }
  if (requests.length) {
    await apiJson(`${SHEETS_API}/${encodeURIComponent(sheetId)}:batchUpdate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests }),
    });
  }
}

/**
 * Выполнить полное зеркалирование.
 * @param {object} options
 * @param {string} options.folderId
 * @param {string|null} options.sheetId
 * @param {string|null} options.backupPath
 * @param {{name:string,path:string,mime:string}[]} options.files
 * @param {Record<string, any[][]>} options.tables
 */
export async function syncGoogleMirror({ folderId, sheetId = null, backupPath = null, files = [], tables = {}, passwordArchive = null }) {
  const config = getGoogleConfig();
  const targetFolder = folderId || config.folderId;
  const folder = await getFolder(targetFolder);
  const uploaded = [];

  const dataFolder = await ensureSubfolder('Данные', targetFolder);
  const backupFolder = await ensureSubfolder('Резервные копии', targetFolder);
  const systemFolder = await ensureSubfolder('Системные файлы', targetFolder);
  const accessFolder = await ensureSubfolder('Доступы', targetFolder);

  if (backupPath) {
    const name = 'vector-vdnh-backup-' + new Date().toISOString().replace(/[:.]/g, '-') + '.sqlite';
    const content = await fsp.readFile(backupPath);
    await createBinaryFile(name, content, 'application/x-sqlite3', backupFolder.id);
    uploaded.push(name);
  }

  for (const file of files) {
    if (!file?.path || !fs.existsSync(file.path)) continue;
    const content = await fsp.readFile(file.path);
    await uploadFile(file.name, content, file.mime || 'application/octet-stream', systemFolder.id);
    uploaded.push(file.name);
  }

  if (passwordArchive?.content) {
    await uploadFile(
      passwordArchive.name || 'vector-vdnh-passwords.json',
      Buffer.from(passwordArchive.content, 'utf8'),
      'application/json',
      accessFolder.id,
    );
    uploaded.push(passwordArchive.name || 'vector-vdnh-passwords.json');
  }

  const meta = await ensureSpreadsheet(sheetId, dataFolder.id);
  const spreadsheetId = meta.spreadsheetId;
  const titles = Object.keys(tables);
  const sheets = await ensureTables(spreadsheetId, titles);
  for (const title of titles) {
    await writeTable(spreadsheetId, title, tables[title]);
  }
  await formatTables(spreadsheetId, sheets, titles);

  return {
    ok: true,
    folderId: targetFolder,
    folderUrl: folder.webViewLink || `https://drive.google.com/drive/folders/${targetFolder}`,
    dataFolderUrl: dataFolder.webViewLink || null,
    backupFolderUrl: backupFolder.webViewLink || null,
    systemFolderUrl: systemFolder.webViewLink || null,
    accessFolderUrl: accessFolder.webViewLink || null,
    sheetId: spreadsheetId,
    sheetUrl: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
    uploadedFiles: uploaded,
    syncedAt: new Date().toISOString(),
  };
}
