# Развёртывание «Вектор ВДНХ» в сети

Приложение состоит из HTML-интерфейса (`index.html`) и серверной части Node.js.
Один только HTML-файл не обеспечивает авторизацию, общую базу и разграничение прав:
интерфейс должен отдаваться сервером `server.mjs` по HTTPS.

Ниже — два поддерживаемых варианта: Docker (рекомендуется) и systemd.

## 1. Требования

- Сервер Linux с постоянным IP или доменом.
- Node.js 22+ (в контейнере уже есть).
- Домен, например `vdnh.example.ru`, и открытые порты 80/443.
- Постоянный диск для каталога `data`.
- Для предпросмотра Excel: Python 3, `openpyxl`, `xlrd` (в Docker-образе установлены).
- Для предпросмотра Word/PowerPoint: LibreOffice (необязательно).
- Для Google-зеркала: сервисный аккаунт Google (см. раздел 5).

## 2. Docker + Nginx + HTTPS (рекомендуется)

### 2.1. Подготовка

```bash
sudo apt update
sudo apt install -y docker.io docker-compose-plugin nginx certbot python3-certbot-nginx
sudo systemctl enable --now docker nginx
```

Скопируйте проект на сервер, например в `/opt/vector-vdnh`.

```bash
cd /opt/vector-vdnh/deploy
cp .env.example .env
mkdir -p data secrets
sudo chown -R 1000:1000 data secrets
```

Если нужен Google-ключ, положите его в `secrets/google-service-account.json`
и выставьте права:

```bash
sudo chmod 600 secrets/google-service-account.json
sudo chown 1000:1000 secrets/google-service-account.json
```

### 2.2. Запуск

```bash
docker compose up -d --build
docker compose logs -f
```

Контейнер слушает `127.0.0.1:3000`; наружу порт не публикуется.

### 2.3. Nginx и сертификат

```bash
sudo cp nginx.conf /etc/nginx/sites-available/vector-vdnh
sudo ln -s /etc/nginx/sites-available/vector-vdnh /etc/nginx/sites-enabled/vector-vdnh
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
sudo certbot --nginx -d vdnh.example.ru
```

В `nginx.conf` замените `vdnh.example.ru` на свой домен. После Certbot проверьте,
что HTTPS открывается, а HTTP перенаправляется на HTTPS.

`X-Forwarded-Proto: https` уже передаётся прокси — поэтому cookie сеанса получает
флаг Secure. Не отключайте этот заголовок.

## 3. Активация и первые пользователи

Код первичной активации создаётся при первом запуске:

```bash
docker compose exec vector-vdnh cat /app/data/admin-activation.txt
```

Откройте сайт, нажмите «Первичная активация администратора», введите код и пароль
администратора (от 10 до 128 символов). Код станет недействительным.

Далее:

1. Войдите как `admin`.
2. Откройте личный кабинет → «Пользователи».
3. Создайте сотрудников и при необходимости включите «Разрешить редактирование проектов».
4. Пароли видны администратору в разделе «Пользователи» и попадают в Google-архив.
   Для смены используйте кнопку с ключом; все сеансы сотрудника при этом завершаются.
5. Сотрудник выбирает себя в списке на странице входа и вводит пароль.
6. Включён открытый архив паролей: администратор видит пароли в разделе «Пользователи»,
   а в Google папке «Доступы» создаётся файл `vector-vdnh-passwords.json` и лист «Пароли».
   Это критически чувствительные данные — ограничьте доступ к папке.

## 4. Вариант systemd (без Docker)

```bash
sudo useradd --system --home /opt/vector-vdnh --shell /usr/sbin/nologin vector
sudo mkdir -p /opt/vector-vdnh
# скопируйте файлы проекта в /opt/vector-vdnh
sudo chown -R vector:vector /opt/vector-vdnh
sudo -u vector mkdir -p /opt/vector-vdnh/data
```

Установите Python-зависимости:

```bash
sudo apt install -y python3 python3-openpyxl python3-xlrd
```

Создайте `/etc/vector-vdnh.env`:

```ini
PORT=3000
HOST=127.0.0.1
DATA_DIR=/opt/vector-vdnh/data
COOKIE_SECURE=true
GOOGLE_DRIVE_FOLDER_ID=1F7HyXMcan3zQbfXwterBCt92vvcQKW_f
GOOGLE_OAUTH_CLIENT_ID=...
GOOGLE_OAUTH_CLIENT_SECRET=...
GOOGLE_OAUTH_REFRESH_TOKEN=...
```

```bash
sudo cp deploy/vector-vdnh.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now vector-vdnh
sudo systemctl status vector-vdnh
```

Nginx настройте так же, как в разделе 2.3, но `proxy_pass` уже указывает на
`127.0.0.1:3000`. Не открывайте порт 3000 в firewall.

## 5. Google Диск и Google Таблицы

Выбран режим «SQLite + зеркало»: основная база остаётся локальной, а в Google
автоматически выгружаются резервная копия, системные файлы и читаемая таблица данных.

Для обычного Google Диска используйте **OAuth пользователя**. Сервисный аккаунт
подходит только для общего диска Google Workspace: у сервисного аккаунта нет
собственной квоты хранения в «Моём диске».

### 5.1. Подготовка Google Cloud

1. Создайте проект в Google Cloud Console.
2. Включите **Google Drive API** и **Google Sheets API**.
3. Настройте OAuth consent screen. Для внутреннего использования достаточно
   типа «Внутренний» (Google Workspace). Для обычного аккаунта — «Внешний»,
   опубликуйте приложение, иначе refresh token может истечь через 7 дней.
4. Создайте OAuth-клиент типа **Веб-приложение**.
5. Добавьте redirect URI:

```text
http://127.0.0.1:53682/oauth2callback
```

### 5.2. Получение refresh token

На своём компьютере (не обязательно на сервере) выполните:

```bash
GOOGLE_OAUTH_CLIENT_ID=... \
GOOGLE_OAUTH_CLIENT_SECRET=... \
node google-auth.mjs
```

Откройте напечатанную ссылку, выберите Google-аккаунт, у которого есть доступ
к папке, и разрешите доступ. Скрипт выведет `GOOGLE_OAUTH_REFRESH_TOKEN`.

Если браузер на другом компьютере, можно получить код вручную и выполнить:

```bash
GOOGLE_OAUTH_CLIENT_ID=... GOOGLE_OAUTH_CLIENT_SECRET=... \
GOOGLE_OAUTH_CODE=... node google-auth.mjs
```

### 5.3. Настройка приложения

В `deploy/.env`:

```ini
GOOGLE_DRIVE_FOLDER_ID=1F7HyXMcan3zQbfXwterBCt92vvcQKW_f
GOOGLE_OAUTH_CLIENT_ID=...
GOOGLE_OAUTH_CLIENT_SECRET=...
GOOGLE_OAUTH_REFRESH_TOKEN=...
```

Перезапустите:

```bash
docker compose up -d
```

Проверка:

```bash
docker compose exec vector-vdnh node server.mjs --google-sync
```

При успехе в ответе будут ссылки на папку и созданную Google Таблицу.

### 5.4. Если используется общий диск Google Workspace

Вместо OAuth можно применить сервисный аккаунт:

1. Создайте сервисный аккаунт и JSON-ключ.
2. Добавьте его `client_email` редактором **общего диска** (Shared Drive), а не
   обычной папки «Моего диска».
3. Укажите:

```ini
GOOGLE_SERVICE_ACCOUNT_FILE=/app/secrets/google-service-account.json
```

4. Положите ключ в `deploy/secrets` и выставьте права `600`.

### 5.5. Что зеркалируется

В указанной папке создаются подпапки:

- `Данные` — Google Таблица «Вектор ВДНХ — база данных»;
- `Резервные копии` — снимки SQLite;
- `Системные файлы` — копии файлов приложения;
- `Доступы` — открытый архив паролей `vector-vdnh-passwords.json`.

Google Таблица содержит листы:

- Проекты;
- Пользователи (без паролей и хешей);
- Пароли (открытые пароли для администратора);
- История;
- Ключевые даты;
- Финансы;
- Журнал действий;
- Сводка.

В «Резервные копии» загружается снимок SQLite с отметкой времени.
В «Системные файлы» — `index.html`, `server.mjs`, `icons.js`, `sheets.py`, `google.mjs`,
`README.md`, `package.json`.

Синхронизация запускается:

- вручную: личный кабинет → «Google Диск и Таблицы» → «Синхронизировать сейчас»;
- автоматически через 45 секунд после изменений проектов и пользователей;
- командой `node server.mjs --google-sync`.

Google Таблица является зеркалом для просмотра и отчётности. Изменения в ней
не записываются обратно в SQLite. Основная база и контроль версий остаются в приложении.

Если автоматическая синхронизация не нужна, установите `GOOGLE_MIRROR_ENABLED=false`
и запускайте её вручную.

> Папка Google Диска содержит открытые пароли, резервные копии и проектные данные.
> Не публикуйте её в интернете. Доступ к папке «Доступы» фактически даёт доступ ко всем
> учётным записям. При возможности откажитесь от открытого архива паролей.

## 6. Резервное копирование

Локально:

```bash
cd /opt/vector-vdnh
node server.mjs --backup
```

В Docker:

```bash
docker compose exec vector-vdnh node server.mjs --backup
```

Ежедневное копирование через cron:

```cron
15 2 * * * /opt/vector-vdnh/deploy/backup.sh >> /var/log/vector-backup.log 2>&1
```

Копии хранятся в `data/backups` с правами 600. Их нужно периодически выгружать
на отдельный защищённый носитель. Google-зеркало не заменяет полноценную резервную копию.

## 7. Обновление приложения

1. Сделайте резервную копию базы.
2. Замените файлы приложения, не удаляя `data/`.
3. Пересоберите контейнер:

```bash
cd deploy
docker compose up -d --build
```

4. Проверьте вход, карточку проекта и журнал действий.

## 8. Ограничения и меры безопасности

- TLS обеспечивается Nginx; встроенного HTTPS-сервера в приложении нет.
- Открытый архив паролей доступен администратору и в Google-папке «Доступы». Ограничьте доступ к папке и резервным копиям.
- Включите firewall: разрешены 22, 80, 443; порт 3000 доступен только локально.
- Ограничьте доступ к папке Google Диска и JSON-ключу сервисного аккаунта.
- Не публикуйте `data/admin-activation.txt`, `data/projects.sqlite`, `data/backups`.
- После активации администратора сразу создайте резервную копию.
- Для Word/PowerPoint установите LibreOffice; без него документы доступны только для скачивания.
- Ограничение размера файла — 30 МБ; обычно это покрывается `client_max_body_size 35m`.
