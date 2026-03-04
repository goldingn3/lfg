# TON Screener — Backend Server

Кеширующий прокси-сервер для TON Screener.
Вместо того чтобы каждый пользователь ждал ответа от DeDust/STON.fi/GeckoTerminal,
сервер сам обновляет данные каждые 30 секунд и отдаёт их мгновенно.

## Скорость

| До бэкенда      | После бэкенда  |
|-----------------|----------------|
| 3–5 сек         | ~100 мс        |

---

## Быстрый запуск (локально)

```bash
# 1. Установить зависимости
npm install

# 2. Запустить сервер
npm start

# 3. Открыть в браузере
open http://localhost:3001
```

---

## Деплой на VPS (Ubuntu/Debian)

### 1. Установить Node.js
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
```

### 2. Скопировать файлы на сервер
```bash
scp -r ton-backend/ user@YOUR_SERVER_IP:/home/user/ton-screener
```

### 3. Установить и запустить
```bash
cd /home/user/ton-screener
npm install
npm start
```

### 4. Запуск через PM2 (чтобы сервер не падал)
```bash
npm install -g pm2
pm2 start server.js --name ton-screener
pm2 save
pm2 startup  # автозапуск при перезагрузке
```

### 5. Nginx (чтобы сайт открывался по обычному адресу)
```nginx
server {
    listen 80;
    server_name yourdomain.com;

    location / {
        proxy_pass http://localhost:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
    }
}
```

---

## Деплой на Railway (бесплатно, 5 минут)

1. Зайди на https://railway.app
2. New Project → Deploy from GitHub
3. Загрузи папку `ton-backend/` как репозиторий
4. Railway автоматически запустит `npm start`
5. Получи URL вида `https://ton-screener-xxx.railway.app`
6. В `public/index.html` замени строку:
   ```js
   : ''; // Same origin when deployed
   ```
   на:
   ```js
   : 'https://ton-screener-xxx.railway.app';
   ```

---

## Деплой на Render (бесплатно)

1. https://render.com → New Web Service
2. Build Command: `npm install`
3. Start Command: `npm start`
4. Аналогично обнови URL в index.html

---

## API эндпоинты

| Эндпоинт | Описание | TTL кеша |
|---|---|---|
| `GET /api/pairs` | Все пулы (DeDust + STON.fi, с enrich) | 30 сек |
| `GET /api/chart/:address` | OHLCV данные для графика | 30 сек |
| `GET /api/trades/:address` | Последние сделки | 15 сек |
| `GET /api/price` | Цена TON в USD | 60 сек |
| `GET /api/health` | Статус кеша | — |

---

## Структура файлов

```
ton-backend/
├── server.js        ← Сервер (Node.js + Express)
├── package.json     ← Зависимости
├── public/
│   └── index.html   ← Фронтенд (TON Screener)
└── README.md
```
