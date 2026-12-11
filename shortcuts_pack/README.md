# iPhone 13 Shortcuts Pack (Unsigned + GitHub Actions Signer)

## Как подписать и импортировать без Mac (за 2 минуты)

1. Создай любой приватный репозиторий на GitHub (или закинь папки `unsigned/` и `.github/workflows/sign-shortcuts.yml` в существующий).
2. Открой вкладку **Actions** → выбери **Sign Apple Shortcuts** → нажми **Run workflow**.
3. Через ~30 секунд скачай артефакт **`signed-shortcuts`**.
4. Перешли подписанные `.shortcut`-файлы себе в Telegram («Избранное») или iCloud Drive и открой на iPhone — каждый добавится в один тап.

## Что нужно настроить после импорта (10 секунд на команду)

- **`01_Power_Status_Webhook.shortcut`** — впиши URL своего Cloudflare Worker и Bearer-токен. Повесь на Back Tap (двойное касание) и Apple Watch.
- **`02_Blackout_Emergency_Mode.shortcut`** — привяжи к триггеру *Автоматизация → Зарядное устройство → Отключено* (+ при желании добавь действие «Понижение точки белого»).
- **`03a / 03b`** — привяжи к *Уровень заряда ≤ 30%* и *≥ 50%*.
- **`04_Watch_Charge_85_Alert.shortcut`** — привяжи к *Уровень заряда = 85%*.
- **`06_Xiaomi_X20_Vacuum_Bridge.shortcut`** — добавь в Xiaomi Home сценарий уборки в Siri, вставь его внутрь команды и привяжи к триггеру *Убытие* или *Почта* (`[CMD] VACUUM_START`).
- **`07a / 07b`** — привяжи к *Приложение → Forge Master → Открыто / Закрыто*.
- **`08a / 08b`** — добавь внутрь 2 системных действия «Понижение точки белого» и «Светофильтры»; `08a` вынеси в Пункт управления, `08b` привяжи к *Сон → Пробуждение*.
- **`09a / 09b`** — привяжи к *Wi-Fi → домашняя сеть → При подключении / отключении*.
- **`10 / 11a`** — привяжи к *Bluetooth → Citroën → При подключении / отключении*; `11b` вынеси виджетом.
- **`12_Car_Heading_Home_ETA.shortcut`** — укажи точный домашний адрес и контакт получателя.
- **`13_Clean_Tracking_URL.shortcut`** — уже настроен для меню «Поделиться».
- **`14_Bonus_Gemini_Quick_Ask.shortcut`** — вставь свой Gemini API Key из Google AI Studio.

- **`15_GitHub_To_Raw_URL.shortcut`** — работает из меню «Поделиться»: превращает ссылку на файл в GitHub в `raw.githubusercontent.com` и копирует в буфер.
- **`scriptable/dtek_stations_widget.js`** — живой виджет для бесплатного приложения **Scriptable** (iOS). Вставь код в Scriptable, пропиши `WORKER_URL` и `API_TOKEN`, добавь виджет (Small или Medium) на рабочий стол iPhone 13.
