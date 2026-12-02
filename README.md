# DTEK Odesa + EcoFlow RIVER 2 Pro Monitor

Автономный бесплатный Telegram-монитор отключений света в Одессе (ДТЭК Одесские электросети) и статуса зарядной станции EcoFlow RIVER 2 Pro на базе **GitHub Actions** + **Secret GitHub Gist** + интерактивного слоя на **Cloudflare Workers** (Telegram Webhook).

## Возможности
- **Режимы `DTEK_ONLY` → `HYBRID` (Zero-Touch):** пока `ECOFLOW_*` секреты не заполнены, работает мониторинг ДТЭК. После добавления ключей EcoFlow автоматически включается гибридный режим с контролем реального пропадания 220В, а на Inline-клавиатуре автоматически появляются кнопки EcoFlow.
- **Живое закреплённое табло с Inline-кнопками и статус в названии группы:** бот и воркер синхронно обновляют одно закреплённое сообщение (с кнопками управления) и заголовок группы.
- **Мгновенный интерактив через Cloudflare Worker (`worker/`):**
  - `🔄 Обновить станции` — опрос активных станций и мгновенное обновление табло.
  - `📅 Обновить ДТЭК` — запуск `repository_dispatch` (`force-dtek`) для внеочередного Playwright-парсинга ДТЭК (антиспам-кулдаун 2 минуты).
  - `⚡ EF Турбо 800Вт` / `🌙 EF Тихий 250Вт` — ручное переключение мощности зарядки EcoFlow с постановкой флага `manual_override` на 2 часа.
  - `🔌 EF 220В: ВКЛ/ВЫКЛ` — переключение AC-инвертора 220В с обязательным 2-шаговым подтверждением (DC/USB выходы для роутера не затрагиваются никогда).
  - `🤖 Авто: ВКЛ` / `⏸ Авто: ПАУЗА` — пауза/возобновление автоправил в GitHub Actions через `auto_control_paused` в `state.json`.
  - Slash-команды: `/status`, `/schedule`, `/panel`, `/turbo`, `/quiet`.
- **Резервирование и ранние уведомления:**
  - Основной парсер `dtek-oem.com.ua` через Playwright, резервное зеркало графиков и монитор канала ДТЭК (`t.me/s/dtek_ua`).
  - Тихие часы: с `00:00` до `09:00` (`Europe/Kyiv`) уведомления и ответы на команды приходят без звука.

## Архитектура
- Python (`main.py`, `notifier.py`, `state_store.py`, `ecoflow_client.py`, `ecoflow_controller.py`, `dtek_parser.py`) — регулярный мониторинг каждые 5 минут в GitHub Actions.
- Cloudflare Worker (`worker/src/core/` + `worker/src/index.js`) — платформо-независимое ядро на стандартных Web API (`fetch`, `crypto.subtle`, `TextEncoder`, `URL`) с тонким адаптером `ctx.waitUntil(...)` для мгновенного `200 OK` Telegram.

## Переменные окружения / Секреты
**GitHub Secrets:**
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`
- `DTEK_CITY`, `DTEK_STREET`, `DTEK_HOUSE`
- `GIST_ID`, `GIST_TOKEN`
- Опционально для режима `HYBRID`: `ECOFLOW_ACCESS_KEY`, `ECOFLOW_SECRET_KEY`, `ECOFLOW_SN`
- Опционально для автоуправления: `ECOFLOW_AUTO_CONTROL=false`, `ECOFLOW_SURVIVAL_AC_OFF=false`

**Cloudflare Worker Secrets (`npx wrangler secret put`):**
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `WEBHOOK_SECRET`
- `GIST_ID`, `GIST_TOKEN`, `GH_DISPATCH_TOKEN` (PAT с правом `Contents: Read and write` на этот репозиторий)
- Опционально: `ECOFLOW_ACCESS_KEY`, `ECOFLOW_SECRET_KEY`, `ECOFLOW_SN`, `ECOFLOW_AUTO_CONTROL`
- Опционально: `OUKITEL_EMAIL`, `OUKITEL_PASSWORD`, `OUKITEL_REGION`, `OUKITEL_AUTO_CONTROL`

## Как подключить EcoFlow позже (одной командой)
1. Впишите в локальный `.env` значения `ECOFLOW_ACCESS_KEY`, `ECOFLOW_SECRET_KEY`, `ECOFLOW_SN` (и при желании `ECOFLOW_AUTO_CONTROL=true`).
2. Запустите скрипт синхронизации, который автоматически зальёт ключи сразу в GitHub Secrets и Cloudflare Worker Secrets:
   ```powershell
   .\sync_secrets.ps1
   ```
   После этого и GitHub Actions, и кнопки в Telegram активируют EcoFlow автоматически без правок кода.

## Деплой Cloudflare Worker и регистрация Webhook
```powershell
cd worker
npx wrangler login
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put GIST_ID
npx wrangler secret put GIST_TOKEN
npx wrangler secret put GH_DISPATCH_TOKEN
npx wrangler deploy
```

## Точный крон через `cron-job.org` (опционально)
Стандартный `schedule` в GitHub Actions может задерживаться на 5–15 минут. Для точных запусков каждые 5 минут отправьте `POST https://api.github.com/repos/<OWNER>/<REPO>/dispatches` с телом `{"event_type": "cron-trigger"}`.
