#!/usr/bin/env node
/**
 * Получение refresh token Google для зеркала «Вектор ВДНХ».
 *
 * 1. Создайте OAuth-клиент типа «Веб-приложение».
 * 2. Добавьте redirect URI: http://127.0.0.1:53682/oauth2callback
 * 3. Запустите на своём компьютере:
 *
 *    GOOGLE_OAUTH_CLIENT_ID=... \
 *    GOOGLE_OAUTH_CLIENT_SECRET=... \
 *    node google-auth.mjs
 *
 * 4. Откройте напечатанную ссылку, войдите в Google и разрешите доступ.
 * 5. Скопируйте refresh token в GOOGLE_OAUTH_REFRESH_TOKEN на сервере.
 *
 * Если браузер на другом компьютере, можно получить код вручную и запустить:
 *    GOOGLE_OAUTH_CODE=... node google-auth.mjs
 */
import http from 'node:http';
import crypto from 'node:crypto';

const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI || 'http://127.0.0.1:53682/oauth2callback';
const scope = 'https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/spreadsheets';

if (!clientId || !clientSecret) {
  console.error('Задайте GOOGLE_OAUTH_CLIENT_ID и GOOGLE_OAUTH_CLIENT_SECRET.');
  process.exit(1);
}

async function exchange(code) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      code,
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.refresh_token) {
    console.error('Не удалось получить refresh token:', data?.error_description || data?.error || ('HTTP ' + res.status));
    if (data?.access_token) {
      console.error('Получен access token, но без refresh token. Повторите с prompt=consent или отзовите доступ приложения и попробуйте снова.');
    }
    process.exit(1);
  }
  console.log('\nGOOGLE_OAUTH_REFRESH_TOKEN=' + data.refresh_token);
  console.log('\nСохраните это значение в защищённом .env на сервере.');
  console.log('Клиент OAuth должен оставаться тем же: client_id и client_secret не меняйте.');
  process.exit(0);
}

if (process.env.GOOGLE_OAUTH_CODE) {
  await exchange(process.env.GOOGLE_OAUTH_CODE);
}

const parsed = new URL(redirectUri);
const port = Number(parsed.port || 80);
const state = crypto.randomBytes(16).toString('hex');
const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
  client_id: clientId,
  redirect_uri: redirectUri,
  response_type: 'code',
  scope,
  access_type: 'offline',
  prompt: 'consent',
  state,
}).toString();

const server = http.createServer(async (req, res) => {
  if (!req.url.startsWith(parsed.pathname)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const url = new URL(req.url, redirectUri);
  if (url.searchParams.get('error')) {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h1>Доступ не предоставлен</h1><p>' + url.searchParams.get('error') + '</p>');
    console.error('Google вернул ошибку:', url.searchParams.get('error'));
    process.exit(1);
  }
  if (url.searchParams.get('state') !== state) {
    res.writeHead(400);
    res.end('Invalid state');
    return;
  }
  const code = url.searchParams.get('code');
  if (!code) {
    res.writeHead(400);
    res.end('No code');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<h1>Готово</h1><p>Можно закрыть эту страницу и вернуться в терминал.</p>');
  server.close();
  await exchange(code);
});

server.listen(port, parsed.hostname || '127.0.0.1', async () => {
  console.log('Откройте ссылку в браузере и разрешите доступ:');
  console.log('\n' + authUrl + '\n');
  console.log('Ожидание ответа Google на ' + redirectUri + ' …');
});
