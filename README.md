# DTEK Odesa + EcoFlow RIVER 2 Pro Monitor

Автономный бесплатный Telegram-монитор отключений света в Одессе (ДТЭК Одесские электросети) и статуса зарядной станции EcoFlow RIVER 2 Pro на базе **GitHub Actions** + **Secret GitHub Gist**.

## Возможности
- **Режимы `DTEK_ONLY` → `HYBRID` (Zero-Touch):** пока `ECOFLOW_*` секреты не заполнены, работает мониторинг ДТЭК. После добавления ключей EcoFlow автоматически включается гибридный режим с контролем реального пропадания 220В.
- **Живое закреплённое табло и статус в названии группы:** бот обновляет одно закреплённое сообщение и (при наличии прав администратора) меняет заголовок группы с защитой от лимитов Telegram API.
- **Резервирование и ранние уведомления:**
  - Основной парсер `dtek-oem.com.ua` через Playwright (получасовые слоты `yes`/`no`/`first`/`second`, отслеживание смены очереди, diff графика «было → стало», подсчёт часов без света).
  - Вторичное резервное зеркало графиков Одесской области и сохранение кэша при сбое сайта ДТЭК.
  - Монитор официального Telegram-канала ДТЭК (`t.me/s/dtek_ua`) для ранних предупреждений по Одессе/области.
- **Мониторинг и автоуправление EcoFlow (`ECOFLOW_AUTO_CONTROL=false` по умолчанию):**
  - Алерты по опасному напряжению (`< 195 В` или `> 250 В`), низкому заряду (`minDsgSoc + 10%` и `+ 3%`) и потере связи `offline` (2 проверки подряд).
  - Заложенные правила: турбо-зарядка перед отключением, ночная тихая зарядка, динамический `maxChgSoc` (`85%`/`100%`) и опциональное отключение AC-инвертора при `ECOFLOW_SURVIVAL_AC_OFF=true` (DC/USB выходы для роутера не затрагиваются никогда).
- **Тихие часы:** с `00:00` до `09:00` (`Europe/Kyiv`) все уведомления приходят без звука.

## Переменные окружения / GitHub Secrets
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`
- `DTEK_CITY`, `DTEK_STREET`, `DTEK_HOUSE`
- `GIST_ID`, `GIST_TOKEN`
- Опционально для режима `HYBRID`: `ECOFLOW_ACCESS_KEY`, `ECOFLOW_SECRET_KEY`, `ECOFLOW_SN`
- Опционально для автоуправления: `ECOFLOW_AUTO_CONTROL=false`, `ECOFLOW_SURVIVAL_AC_OFF=false`

## Точный крон через `cron-job.org` (опционально)
Стандартный `schedule` в GitHub Actions может задерживаться на 5–15 минут. Чтобы запуски шли минута в минуту, в `.github/workflows/monitor.yml` добавлен триггер `repository_dispatch` (`cron-trigger`):
1. Создайте GitHub Personal Access Token (Fine-grained: `Contents: Read and write` или Classic `repo`) для этого репозитория.
2. На [cron-job.org](https://cron-job.org) создайте задачу каждые 5 минут:
   - **URL:** `https://api.github.com/repos/<OWNER>/<REPO>/dispatches`
   - **Method:** `POST`
   - **Headers:**
     - `Accept: application/vnd.github+json`
     - `Authorization: Bearer <ВАШ_GITHUB_TOKEN>`
     - `X-GitHub-Api-Version: 2022-11-28`
     - `Content-Type: application/json`
   - **Body:** `{"event_type": "cron-trigger"}`
