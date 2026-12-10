export function renderMiniAppHtml() {
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover" />
  <title>Пульт питания</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <style>
    :root {
      --bg: var(--tg-theme-secondary-bg-color, #f2f3f7);
      --card: var(--tg-theme-section-bg-color, var(--tg-theme-bg-color, #ffffff));
      --text: var(--tg-theme-text-color, #181a1f);
      --hint: var(--tg-theme-hint-color, #7a808d);
      --accent: var(--tg-theme-button-color, #2481cc);
      --accent-text: var(--tg-theme-button-text-color, #ffffff);
      --danger: var(--tg-theme-destructive-text-color, #e53935);
      --ok: #22c55e;
      --warn: #f59e0b;
      --border: rgba(128, 128, 128, 0.16);
      --chip-bg: rgba(128, 128, 128, 0.12);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: var(--tg-theme-secondary-bg-color, #14161a);
        --card: var(--tg-theme-section-bg-color, var(--tg-theme-bg-color, #1e2128));
        --text: var(--tg-theme-text-color, #f1f3f5);
        --hint: var(--tg-theme-hint-color, #949ba6);
        --border: rgba(255, 255, 255, 0.09);
        --chip-bg: rgba(255, 255, 255, 0.08);
      }
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      margin: 0; padding: 0;
      background: var(--bg); color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
      font-size: 15px; line-height: 1.4;
      overscroll-behavior-y: none;
    }
    .app {
      max-width: 540px; margin: 0 auto;
      padding: 12px 14px calc(84px + env(safe-area-inset-bottom, 0px));
    }
    .card {
      background: var(--card);
      border-radius: 16px;
      padding: 14px 15px;
      margin-bottom: 12px;
      border: 1px solid var(--border);
    }
    .hero {
      display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
    }
    .hero-title {
      font-size: 18px; font-weight: 700; display: flex; align-items: center; gap: 8px;
    }
    .hero-sub { font-size: 13px; color: var(--hint); margin-top: 4px; }
    .dot { width: 11px; height: 11px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
    .dot.on { background: var(--ok); box-shadow: 0 0 0 4px rgba(34,197,94,0.18); }
    .dot.off { background: var(--danger); box-shadow: 0 0 0 4px rgba(229,57,53,0.2); }
    .dot.warn { background: var(--warn); box-shadow: 0 0 0 4px rgba(245,158,11,0.2); }
    .btn {
      border: none; border-radius: 12px; padding: 9px 13px;
      font-size: 13px; font-weight: 600; cursor: pointer;
      background: var(--accent); color: var(--accent-text);
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      transition: opacity 0.15s, transform 0.1s;
    }
    .btn:active { transform: scale(0.97); }
    .btn:disabled { opacity: 0.55; cursor: default; }
    .btn.secondary {
      background: var(--chip-bg); color: var(--text);
    }
    .btn.full { width: 100%; padding: 11px 14px; font-size: 14px; }
    .btn.timer-active {
      background: rgba(245, 158, 11, 0.18); color: var(--warn);
      border: 1px solid rgba(245, 158, 11, 0.35);
    }
    .badges { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
    .badge {
      font-size: 12px; font-weight: 600; padding: 4px 9px;
      border-radius: 999px; background: var(--chip-bg); color: var(--text);
    }
    .badge.ok { background: rgba(34,197,94,0.15); color: #16a34a; }
    .badge.off { background: rgba(229,57,53,0.15); color: var(--danger); }
    .badge.warn { background: rgba(245,158,11,0.16); color: #d97706; }
    .badge.shield { background: rgba(36,129,204,0.14); color: var(--accent); }
    @media (prefers-color-scheme: dark) {
      .badge.ok { color: #4ade80; }
      .badge.warn { color: #fbbf24; }
    }
    .st-head {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      margin-bottom: 10px;
    }
    .st-name { font-size: 16px; font-weight: 700; }
    .st-fresh { font-size: 12px; color: var(--hint); margin-top: 2px; }
    .soc-row { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 6px; }
    .soc-val { font-size: 28px; font-weight: 800; letter-spacing: -0.5px; }
    .soc-bar {
      width: 100%; height: 10px; border-radius: 999px;
      background: var(--chip-bg); overflow: hidden; margin-bottom: 12px;
    }
    .soc-fill { height: 100%; border-radius: 999px; transition: width 0.35s ease; }
    .metrics {
      display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; margin-bottom: 12px;
    }
    .metric {
      background: var(--chip-bg); border-radius: 12px; padding: 8px 10px;
    }
    .metric-k { font-size: 11px; color: var(--hint); }
    .metric-v { font-size: 14px; font-weight: 700; margin-top: 2px; }
    .row-ctrl {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 10px 0; border-top: 1px solid var(--border);
    }
    .row-ctrl:first-of-type { margin-top: 4px; }
    .ctrl-title { font-size: 14px; font-weight: 600; }
    .ctrl-desc { font-size: 12px; color: var(--hint); margin-top: 2px; }
    .switch {
      position: relative; width: 48px; height: 28px; flex-shrink: 0;
      border-radius: 999px; background: rgba(128,128,128,0.32);
      border: none; cursor: pointer; transition: background 0.2s; padding: 0;
    }
    .switch::after {
      content: ""; position: absolute; top: 3px; left: 3px;
      width: 22px; height: 22px; border-radius: 50%; background: #fff;
      box-shadow: 0 1px 3px rgba(0,0,0,0.25); transition: transform 0.2s;
    }
    .switch.on { background: var(--ok); }
    .switch.on::after { transform: translateX(20px); }
    .switch:disabled { opacity: 0.45; cursor: default; }
    .slider-block { padding-top: 10px; border-top: 1px solid var(--border); }
    .slider-top {
      display: flex; align-items: center; justify-content: space-between;
      margin-bottom: 6px;
    }
    .slider-val { font-weight: 700; color: var(--accent); font-size: 14px; }
    input[type="range"] {
      width: 100%; accent-color: var(--accent); height: 6px; cursor: pointer;
    }
    .presets { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-top: 8px; }
    .preset {
      border: 1px solid var(--border); background: var(--chip-bg); color: var(--text);
      border-radius: 10px; padding: 7px 6px; font-size: 12px; font-weight: 600;
      cursor: pointer; text-align: center;
    }
    .preset.active {
      background: var(--accent); color: var(--accent-text); border-color: transparent;
    }
    .timeline-wrap { margin-top: 10px; }
    .timeline-bar {
      position: relative; display: grid; grid-template-columns: repeat(48, 1fr);
      gap: 1px; height: 22px; border-radius: 8px; overflow: hidden;
      background: var(--chip-bg);
    }
    .t-cell { background: rgba(34, 197, 94, 0.72); }
    .t-cell.off { background: rgba(229, 57, 53, 0.85); }
    .t-now {
      position: absolute; top: -2px; bottom: -2px; width: 2px;
      background: var(--text); box-shadow: 0 0 4px rgba(0,0,0,0.5);
    }
    .timeline-axis {
      display: flex; justify-content: space-between; font-size: 11px; color: var(--hint);
      margin-top: 4px;
    }
    .slot-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
    .slot-chip {
      font-size: 13px; font-weight: 600; padding: 5px 10px; border-radius: 10px;
      background: rgba(229,57,53,0.14); color: var(--danger);
    }
    .slot-chip.ok { background: rgba(34,197,94,0.14); color: #16a34a; }
    @media (prefers-color-scheme: dark) {
      .slot-chip.ok { color: #4ade80; }
    }
    .seg {
      display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-top: 10px;
    }
    .seg-btn {
      border: 1px solid var(--border); background: var(--chip-bg); color: var(--text);
      border-radius: 12px; padding: 9px 6px; font-size: 12px; font-weight: 600;
      cursor: pointer; text-align: center;
    }
    .seg-btn.active {
      background: var(--accent); color: var(--accent-text); border-color: transparent;
    }
    .tabbar {
      position: fixed; left: 0; right: 0; bottom: 0;
      background: var(--card); border-top: 1px solid var(--border);
      display: grid; grid-template-columns: repeat(3, 1fr);
      padding: 6px 8px calc(6px + env(safe-area-inset-bottom, 0px));
      z-index: 50;
    }
    .tab-btn {
      border: none; background: transparent; color: var(--hint);
      display: flex; flex-direction: column; align-items: center; gap: 2px;
      padding: 6px 4px; border-radius: 12px; font-size: 11px; font-weight: 600;
      cursor: pointer;
    }
    .tab-btn .ico { font-size: 19px; line-height: 1.1; }
    .tab-btn.active { color: var(--accent); background: rgba(36,129,204,0.1); }
    .toast {
      position: fixed; top: 10px; left: 50%; transform: translateX(-50%);
      background: #1f242d; color: #fff; padding: 10px 15px; border-radius: 12px;
      font-size: 13px; font-weight: 600; z-index: 100; max-width: 92vw;
      box-shadow: 0 6px 20px rgba(0,0,0,0.3); opacity: 0; pointer-events: none;
      transition: opacity 0.2s;
    }
    .toast.show { opacity: 1; }
    .center-msg {
      text-align: center; padding: 36px 18px;
    }
    .scenes { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; margin-bottom: 12px; }
    .scene-btn {
      border: 1px solid var(--border); background: var(--card); color: var(--text);
      border-radius: 14px; padding: 11px 10px; font-size: 13px; font-weight: 700;
      cursor: pointer; display: flex; flex-direction: column; align-items: flex-start; gap: 2px;
      text-align: left;
    }
    .scene-btn small { font-size: 11px; font-weight: 500; color: var(--hint); }
    .runway-box {
      border-radius: 11px; padding: 8px 10px; margin-bottom: 10px; font-size: 13px; font-weight: 600;
    }
    .runway-box.ok { background: rgba(34,197,94,0.14); color: #16a34a; }
    .runway-box.tight { background: rgba(245,158,11,0.16); color: #d97706; }
    .runway-box.short { background: rgba(229,57,53,0.15); color: var(--danger); }
    @media (prefers-color-scheme: dark) {
      .runway-box.ok { color: #4ade80; }
      .runway-box.tight { color: #fbbf24; }
    }
    .calc-chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0; }
    .calc-chip {
      display: inline-flex; align-items: center; gap: 6px; padding: 6px 10px;
      border-radius: 11px; background: var(--chip-bg); border: 1px solid var(--border);
      font-size: 13px; font-weight: 600; cursor: pointer; color: var(--text);
    }
    .calc-chip.sel { background: var(--accent); color: var(--accent-text); border-color: transparent; }
    .calc-del {
      border: none; background: transparent; color: inherit; opacity: 0.7;
      font-size: 14px; padding: 0 2px; cursor: pointer; line-height: 1;
    }
    .calc-form { display: grid; grid-template-columns: 1fr 84px auto; gap: 6px; margin-top: 8px; }
    .inp {
      width: 100%; border-radius: 10px; border: 1px solid var(--border);
      background: var(--chip-bg); color: var(--text); padding: 8px 10px; font-size: 13px;
    }
    .calc-res {
      background: var(--chip-bg); border-radius: 12px; padding: 10px 12px; margin-top: 8px; font-size: 13px;
    }
    .bars-7d {
      display: grid; grid-template-columns: repeat(7, 1fr); gap: 6px;
      align-items: end; height: 96px; padding-top: 10px;
    }
    .bar-col { display: flex; flex-direction: column; align-items: center; gap: 4px; height: 100%; justify-content: flex-end; }
    .bar-val { font-size: 10px; color: var(--hint); font-weight: 600; }
    .bar-stick {
      width: 100%; max-width: 24px; border-radius: 6px 6px 3px 3px;
      background: rgba(229,57,53,0.72); min-height: 4px;
    }
    .bar-stick.zero { background: rgba(34,197,94,0.45); }
    .bar-lbl { font-size: 11px; color: var(--hint); font-weight: 600; }
    .bar-lbl.today { color: var(--accent); }
    .hist-row {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 8px 0; border-top: 1px solid var(--border); font-size: 13px;
    }
    .btn-row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 10px; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div id="toast" class="toast"></div>
  <div id="root" class="app">
    <div class="card center-msg">
      <div style="font-size:28px;margin-bottom:8px;">⚡</div>
      <div style="font-weight:700;">Загружаю пульт...</div>
      <div class="hero-sub">Подключаюсь к станциям и ДТЭК</div>
    </div>
  </div>
  <nav id="tabbar" class="tabbar hidden">
    <button class="tab-btn active" data-tab="stations"><span class="ico">⚡</span><span>Станции</span></button>
    <button class="tab-btn" data-tab="schedule"><span class="ico">📅</span><span>График</span></button>
    <button class="tab-btn" data-tab="settings"><span class="ico">⚙️</span><span>Настройки</span></button>
  </nav>

  <script>
    const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
    if (tg) {
      tg.ready();
      tg.expand();
    }

    const state = {
      tab: "stations",
      data: null,
      loading: false,
      waking: false,
      busy: false,
      error: null,
      selectedAppliances: new Set(),
    };

    async function copyText(txt, okMsg) {
      try {
        await navigator.clipboard.writeText(txt);
        haptic("notify", "success");
        showToast(okMsg || "📋 Скопировано");
      } catch {
        window.prompt("Скопируйте текст:", txt);
      }
    }

    function haptic(type, style) {
      try {
        if (!tg || !tg.HapticFeedback) return;
        if (type === "notify") tg.HapticFeedback.notificationOccurred(style || "success");
        else tg.HapticFeedback.impactOccurred(style || "light");
      } catch {}
    }

    let toastTimer = null;
    function showToast(msg) {
      const el = document.getElementById("toast");
      el.textContent = msg;
      el.classList.add("show");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
    }

    function confirmDialog(text) {
      return new Promise((resolve) => {
        if (tg && typeof tg.showConfirm === "function") {
          tg.showConfirm(text, (ok) => resolve(Boolean(ok)));
        } else {
          resolve(window.confirm(text));
        }
      });
    }

    function esc(s) {
      return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function fmtMin(mins) {
      if (mins === null || mins === undefined || mins < 0) return "—";
      const total = Math.trunc(Number(mins));
      const h = Math.floor(total / 60);
      const m = total % 60;
      if (h > 0 && m > 0) return h + " ч " + m + " мин";
      if (h > 0) return h + " ч";
      return m + " мин";
    }

    function fmtHHMM(epochSec) {
      try {
        return new Intl.DateTimeFormat("ru-RU", {
          timeZone: "Europe/Kyiv",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }).format(new Date(Number(epochSec) * 1000));
      } catch {
        return "";
      }
    }

    function fmtAge(ageSec) {
      if (ageSec === null || ageSec === undefined) return "облако OUKITEL";
      if (ageSec < 60) return "обновлено только что";
      const mins = Math.round(ageSec / 60);
      if (mins < 60) return "обновлено " + mins + " мин назад";
      const hrs = (mins / 60).toFixed(1).replace(/\.0$/, "");
      return "обновлено ~" + hrs + " ч назад";
    }

    function socColor(soc) {
      if (soc === null || soc === undefined) return "#7a808d";
      if (soc <= 25) return "#e53935";
      if (soc <= 50) return "#f59e0b";
      return "#22c55e";
    }

    function gridBadge(gs) {
      if (gs === "on") return '<span class="badge ok">От сети 220В</span>';
      if (gs === "off") return '<span class="badge off">От батареи</span>';
      if (gs === "offline") return '<span class="badge off">Офлайн</span>';
      return '<span class="badge">Ожидание</span>';
    }

    function buildTimeline(slots, nowMinOfDay) {
      const cells = new Array(48).fill(false);
      for (const s of slots || []) {
        const [sh, sm] = String(s.start || "").split(":").map(Number);
        const [eh, em] = String(s.end || "").split(":").map(Number);
        if (!Number.isFinite(sh) || !Number.isFinite(eh)) continue;
        const startIdx = Math.max(0, Math.min(48, Math.floor((sh * 60 + (sm || 0)) / 30)));
        const endIdx = Math.max(0, Math.min(48, Math.ceil((eh * 60 + (em || 0)) / 30)));
        for (let i = startIdx; i < endIdx; i++) cells[i] = true;
      }
      const nowLine =
        nowMinOfDay !== null
          ? '<div class="t-now" style="left:' + Math.max(0, Math.min(100, (nowMinOfDay / 1440) * 100)).toFixed(2) + '%"></div>'
          : "";
      return (
        '<div class="timeline-wrap">' +
        '<div class="timeline-bar">' +
        cells.map((off) => '<div class="t-cell' + (off ? " off" : "") + '"></div>').join("") +
        nowLine +
        "</div>" +
        '<div class="timeline-axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>' +
        "</div>"
      );
    }

    function openExternalLink(url) {
      if (!url) return;
      haptic("impact", "light");
      try {
        if (tg && typeof tg.openLink === "function") {
          tg.openLink(url, { try_instant_view: false });
          return;
        }
      } catch (_) {}
      window.open(url, "_blank", "noopener");
    }

    async function apiFetch(path, opts = {}) {
      const initData = tg ? tg.initData || "" : "";
      const resp = await fetch(path, {
        ...opts,
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Init-Data": initData,
          ...(opts.headers || {}),
        },
      });
      const json = await resp.json().catch(() => ({ ok: false, error: "Ошибка ответа сервера" }));
      if (!resp.ok || !json.ok) {
        throw new Error(json.error || "HTTP " + resp.status);
      }
      return json;
    }

    async function loadState(wake = false) {
      if (!tg || !tg.initData) {
        state.error = "Откройте пульт внутри Telegram через группу или бота @odesa_light_monitor_bot.";
        render();
        return;
      }
      state.loading = true;
      state.waking = wake;
      state.error = null;
      render();
      try {
        const res = await apiFetch("/api/webapp/state" + (wake ? "?wake=1" : ""), { method: "GET" });
        state.data = res;
        if (wake) {
          haptic("notify", "success");
          showToast("🔄 Данные станций обновлены");
        }
      } catch (err) {
        state.error = err.message || "Не удалось загрузить данные";
        haptic("notify", "error");
      } finally {
        state.loading = false;
        state.waking = false;
        render();
      }
    }

    async function runAction(payload) {
      if (state.busy) return;
      state.busy = true;
      haptic("impact", "light");
      render();
      try {
        const res = await apiFetch("/api/webapp/action", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        if (res.data) state.data = res.data;
        haptic("notify", "success");
        if (res.toast) showToast(res.toast);
      } catch (err) {
        haptic("notify", "error");
        showToast("❌ " + (err.message || "Ошибка команды"));
      } finally {
        state.busy = false;
        render();
      }
    }

    function renderStationsTab(d) {
      const eff = d.grid.effective;
      const dotCls = d.grid.voltage_anomaly ? "warn" : eff === "on" ? "on" : eff === "off" ? "off" : "warn";
      const heroTitle = d.grid.voltage_anomaly
        ? "Скачок напряжения!"
        : eff === "on"
          ? "Свет есть"
          : eff === "off"
            ? "Света нет"
            : "Статус уточняется";

      const chips = [];
      if (d.settings.auto_control_paused) chips.push('<span class="badge warn">⏸ Авто-режим на паузе</span>');
      if (d.settings.economy_mode) chips.push('<span class="badge">💸 Экономия 23–06</span>');
      const ov = d.settings.manual_override;
      if (ov && Number(ov.expires_at) > d.server_ts) {
        const val = ov.watts ? ov.watts + " Вт" : ov.pct !== undefined && ov.pct !== null ? ov.pct + "%" : "";
        chips.push('<span class="badge">🖐 Ручная зарядка до ' + fmtHHMM(ov.expires_at) + (val ? " (" + val + ")" : "") + "</span>");
      }

      let html =
        '<div class="card">' +
        '<div class="hero">' +
        "<div>" +
        '<div class="hero-title"><span class="dot ' + dotCls + '"></span><span>' + heroTitle + "</span></div>" +
        '<div class="hero-sub">' + esc(d.dtek.countdown_text || d.dtek.status_ru) + " · " + esc(d.kyiv_hhmm) + "</div>" +
        "</div>" +
        '<button class="btn" id="btn-wake-refresh"' + (state.loading || state.busy ? " disabled" : "") + ">" +
        (state.waking ? "⏳ ~3с..." : "🔄 Обновить") +
        "</button>" +
        "</div>" +
        (chips.length ? '<div class="badges">' + chips.join("") + "</div>" : "") +
        "</div>";

      if (d.stations.ecoflow.controllable || d.stations.oukitel.controllable) {
        html +=
          '<div class="scenes">' +
          '<button class="scene-btn" data-scene="leave_home"' + (state.busy ? " disabled" : "") + ">🏠 Ушли из дома<small>Выкл 220В и USB (роутер 12В вкл)</small></button>" +
          '<button class="scene-btn" data-scene="full_charge"' + (state.busy ? " disabled" : "") + ">⚡ Полный заряд<small>800 Вт + 100% на обеих станциях</small></button>" +
          "</div>";
      }

      const ef = d.stations.ecoflow;
      if (ef.active) {
        const efTimerActive = ef.ac_timer_off_at && Number(ef.ac_timer_off_at) > d.server_ts;
        const efW = ef.slow_chg_watts ?? 500;
        const efSlider = Math.max(250, Math.min(800, Math.round(efW / 50) * 50));
        const volStr = ef.ac_in_vol_v ? Math.round(ef.ac_in_vol_v) + " В" + (ef.ac_in_freq_hz ? " · " + ef.ac_in_freq_hz + " Гц" : "") : ef.temp_c !== null ? ef.temp_c + "°C" : "—";
        const efRwHtml =
          ef.grid_status === "off" && ef.runway && ef.runway.verdict
            ? '<div class="runway-box ' + esc(ef.runway.status) + '">' + esc(ef.runway.verdict) + "</div>"
            : "";
        html +=
          '<div class="card">' +
          '<div class="st-head">' +
          '<div><div class="st-name">🔋 EcoFlow RIVER 2 Pro</div><div class="st-fresh">Живые данные · <span style="color:var(--accent)">🛡 12В роутер защищён</span></div></div>' +
          gridBadge(ef.grid_status) +
          "</div>" +
          efRwHtml +
          '<div class="soc-row"><div class="soc-val">' + (ef.soc !== null ? ef.soc + "%" : "—") + '</div><div class="st-fresh">' + (ef.temp_c !== null ? "🌡 " + ef.temp_c + "°C" : "") + "</div></div>" +
          '<div class="soc-bar"><div class="soc-fill" style="width:' + (ef.soc ?? 0) + "%;background:" + socColor(ef.soc) + '"></div></div>' +
          '<div class="metrics">' +
          '<div class="metric"><div class="metric-k">Вход</div><div class="metric-v">' + (ef.watts_in !== null ? ef.watts_in + " Вт" : "—") + "</div></div>" +
          '<div class="metric"><div class="metric-k">Выход</div><div class="metric-v">' + (ef.watts_out !== null ? ef.watts_out + " Вт" : "—") + "</div></div>" +
          '<div class="metric"><div class="metric-k">Осталось</div><div class="metric-v">' + fmtMin(ef.remain_minutes) + "</div></div>" +
          '<div class="metric"><div class="metric-k">Сеть / Темп.</div><div class="metric-v">' + esc(volStr) + "</div></div>" +
          "</div>" +
          '<div class="row-ctrl">' +
          '<div><div class="ctrl-title">Розетки 220В</div><div class="ctrl-desc">Обычные розетки станции (роутер 12В не трогает)</div></div>' +
          '<button class="switch' + (ef.ac_enabled === 1 ? " on" : "") + '" data-port="ecoflow:ac:' + (ef.ac_enabled === 1 ? "0" : "1") + '"' + (!ef.controllable || state.busy ? " disabled" : "") + "></button>" +
          "</div>" +
          '<div style="padding-bottom:10px;">' +
          '<button class="btn full ' + (efTimerActive ? "timer-active" : "secondary") + '" data-timer="ecoflow"' + (!ef.controllable || state.busy ? " disabled" : "") + ">" +
          (efTimerActive ? "⏱ Таймер розеток: выкл в " + fmtHHMM(ef.ac_timer_off_at) + " (отмена)" : "⏱ Таймер 120 минут для розеток EcoFlow") +
          "</button></div>" +
          '<div class="slider-block">' +
          '<div class="slider-top"><span class="ctrl-title">Скорость зарядки</span><span class="slider-val" id="ef-slider-label">' + efSlider + " Вт</span></div>" +
          '<input type="range" id="ef-slider" min="250" max="800" step="50" value="' + efSlider + '"' + (!ef.controllable || state.busy ? " disabled" : "") + " />" +
          '<div class="presets">' +
          '<button class="preset' + (efW === 250 ? " active" : "") + '" data-chg="ecoflow:250"' + (!ef.controllable || state.busy ? " disabled" : "") + ">🌙 Тихо<br>250 Вт</button>" +
          '<button class="preset' + (efW === 500 ? " active" : "") + '" data-chg="ecoflow:500"' + (!ef.controllable || state.busy ? " disabled" : "") + ">⚖️ Баланс<br>500 Вт</button>" +
          '<button class="preset' + (efW === 800 ? " active" : "") + '" data-chg="ecoflow:800"' + (!ef.controllable || state.busy ? " disabled" : "") + ">⚡ Быстро<br>800 Вт</button>" +
          "</div></div></div>";
      }

      const ouk = d.stations.oukitel;
      if (ouk.active) {
        const oukTimerActive = ouk.ac_timer_off_at && Number(ouk.ac_timer_off_at) > d.server_ts;
        const oukLim = ouk.ac_chg_limit ?? 60;
        const oukSlider = Math.max(0, Math.min(100, Math.round(oukLim / 5) * 5));
        const oukRwHtml =
          ouk.grid_status === "off" && ouk.runway && ouk.runway.verdict
            ? '<div class="runway-box ' + esc(ouk.runway.status) + '">' + esc(ouk.runway.verdict) + "</div>"
            : "";
        html +=
          '<div class="card">' +
          '<div class="st-head">' +
          '<div><div class="st-name">🔋 OUKITEL P1000 Plus</div><div class="st-fresh">' + esc(fmtAge(ouk.telemetry_age_sec)) + "</div></div>" +
          gridBadge(ouk.grid_status) +
          "</div>" +
          oukRwHtml +
          '<div class="soc-row"><div class="soc-val">' + (ouk.soc !== null ? ouk.soc + "%" : "—") + '</div><div class="st-fresh">' + (ouk.temp_c !== null ? "🌡 " + ouk.temp_c + "°C" : "") + "</div></div>" +
          '<div class="soc-bar"><div class="soc-fill" style="width:' + (ouk.soc ?? 0) + "%;background:" + socColor(ouk.soc) + '"></div></div>' +
          '<div class="metrics">' +
          '<div class="metric"><div class="metric-k">Вход</div><div class="metric-v">' + (ouk.watts_in !== null ? ouk.watts_in + " Вт" : "—") + "</div></div>" +
          '<div class="metric"><div class="metric-k">Выход</div><div class="metric-v">' + (ouk.watts_out !== null ? ouk.watts_out + " Вт" : "—") + "</div></div>" +
          '<div class="metric"><div class="metric-k">Осталось</div><div class="metric-v">' + fmtMin(ouk.remain_minutes) + "</div></div>" +
          '<div class="metric"><div class="metric-k">Зарядка</div><div class="metric-v">' + (oukLim === 0 ? "Пауза (0%)" : oukLim + "%") + "</div></div>" +
          "</div>" +
          '<div class="row-ctrl">' +
          '<div><div class="ctrl-title">Розетки 220В</div><div class="ctrl-desc">Обычные розетки на корпусе станции</div></div>' +
          '<button class="switch' + (ouk.ac_enabled === 1 ? " on" : "") + '" data-port="oukitel:ac:' + (ouk.ac_enabled === 1 ? "0" : "1") + '"' + (!ouk.controllable || state.busy ? " disabled" : "") + "></button>" +
          "</div>" +
          '<div style="padding-bottom:10px;">' +
          '<button class="btn full ' + (oukTimerActive ? "timer-active" : "secondary") + '" data-timer="oukitel"' + (!ouk.controllable || state.busy ? " disabled" : "") + ">" +
          (oukTimerActive ? "⏱ Таймер розеток: выкл в " + fmtHHMM(ouk.ac_timer_off_at) + " (отмена)" : "⏱ Таймер 120 минут для розеток Oukitel") +
          "</button></div>" +
          '<div class="row-ctrl">' +
          '<div><div class="ctrl-title">Порты USB и 12В</div><div class="ctrl-desc">USB-A, Type-C и гнездо прикуривателя</div></div>' +
          '<button class="switch' + (ouk.dc_enabled === 1 ? " on" : "") + '" data-port="oukitel:dc:' + (ouk.dc_enabled === 1 ? "0" : "1") + '"' + (!ouk.controllable || state.busy ? " disabled" : "") + "></button>" +
          "</div>" +
          '<div class="slider-block">' +
          '<div class="slider-top"><span class="ctrl-title">Скорость зарядки</span><span class="slider-val" id="ouk-slider-label">' + (oukSlider === 0 ? "0% (пауза)" : oukSlider + "%") + "</span></div>" +
          '<input type="range" id="ouk-slider" min="0" max="100" step="5" value="' + oukSlider + '"' + (!ouk.controllable || state.busy ? " disabled" : "") + " />" +
          '<div class="presets">' +
          '<button class="preset' + (oukLim === 25 ? " active" : "") + '" data-chg="oukitel:25"' + (!ouk.controllable || state.busy ? " disabled" : "") + ">🌙 Тихо<br>25%</button>" +
          '<button class="preset' + (oukLim === 60 ? " active" : "") + '" data-chg="oukitel:60"' + (!ouk.controllable || state.busy ? " disabled" : "") + ">⚖️ Баланс<br>60%</button>" +
          '<button class="preset' + (oukLim === 100 ? " active" : "") + '" data-chg="oukitel:100"' + (!ouk.controllable || state.busy ? " disabled" : "") + ">⚡ Быстро<br>100%</button>" +
          "</div></div></div>";
      }

      // Feature 4: Custom Appliance Runtime Calculator
      const apps = Array.isArray(d.appliances) ? d.appliances : [];
      let totalW = 0;
      for (const a of apps) {
        if (state.selectedAppliances.has(a.id)) totalW += Number(a.watts || 0);
      }
      let calcResHtml = "";
      if (totalW > 0) {
        const rows = [];
        const INV_EFF = 0.9;
        if (ef.active && ef.soc !== null) {
          const efRes = d.settings.router_reserve_25 ? 25 : (ef.min_dsg_soc ?? 0);
          if (totalW > 1600) {
            rows.push(
              "• <b>EcoFlow (" + ef.soc + "%):</b> ⛔ Выше предела X-Boost (1600 Вт) — включай в OUKITEL (до 1800 Вт)"
            );
          } else {
            const efFullWh = 768 * Math.max(0, ef.soc / 100) * INV_EFF;
            const efFullMin = efFullWh > 0 ? Math.max(1, Math.round((efFullWh / totalW) * 60)) : 0;
            let timeText = "";
            if (efRes > 0) {
              if (ef.soc > efRes) {
                const efResWh = 768 * ((ef.soc - efRes) / 100) * INV_EFF;
                const efResMin = Math.max(1, Math.round((efResWh / totalW) * 60));
                timeText =
                  "до резерва " + efRes + "% — <b>~" + fmtMin(efResMin) + "</b> · до 0% — <b>~" + fmtMin(efFullMin) + "</b>";
              } else {
                timeText =
                  "уже ниже резерва " + efRes + "% · до 0% — <b>~" + fmtMin(efFullMin) + "</b>";
              }
            } else {
              timeText = "до 0% — <b>~" + fmtMin(efFullMin) + "</b>";
            }
            const xboostNote =
              totalW > 800
                ? '<div class="ctrl-desc" style="margin-top:2px;color:#fbbf24;">⚡ Нагрузка &gt;800 Вт: EcoFlow включит X-Boost (до 1600 Вт за счёт снижения напряжения — для чайника/фена ок, а холодильник или ПК лучше в OUKITEL).</div>'
                : "";
            rows.push("<div>• <b>EcoFlow (" + ef.soc + "%):</b> " + timeText + xboostNote + "</div>");
          }
        }
        if (ouk.active && ouk.soc !== null) {
          if (totalW > 1800) {
            rows.push("<div>• <b>OUKITEL (" + ouk.soc + "%):</b> ⛔ Выше номинала 1800 Вт</div>");
          } else {
            const oukFullWh = 1024 * Math.max(0, ouk.soc / 100) * INV_EFF;
            const oukFullMin = oukFullWh > 0 ? Math.max(1, Math.round((oukFullWh / totalW) * 60)) : 0;
            rows.push("<div>• <b>OUKITEL (" + ouk.soc + "%):</b> до 0% — <b>~" + fmtMin(oukFullMin) + "</b></div>");
          }
        }
        calcResHtml =
          '<div class="calc-res">' +
          '<div style="font-weight:700;margin-bottom:6px;">Выбрано: ' + totalW + " Вт</div>" +
          rows.join('<div style="height:6px;"></div>') +
          '<div class="ctrl-desc" style="margin-top:8px;font-size:11.5px;">Расчёт: EcoFlow 768 Вт·ч (номинал 800 Вт / X-Boost 1600 Вт) · OUKITEL 1024 Вт·ч (номинал 1800 Вт) · КПД инвертора ~90%</div>' +
          "</div>";
      }
      html +=
        '<div class="card">' +
        '<div class="st-name">🧮 Калькулятор моих приборов</div>' +
        '<div class="ctrl-desc" style="margin-top:2px;">Добавь свои приборы — нажимай на них, чтобы увидеть прогноз работы от текущего заряда.</div>' +
        (apps.length
          ? '<div class="calc-chips">' +
            apps
              .map(
                (a) =>
                  '<div class="calc-chip' + (state.selectedAppliances.has(a.id) ? " sel" : "") + '" data-app-toggle="' + esc(a.id) + '">' +
                  "<span>" + esc(a.name) + " · " + a.watts + " Вт</span>" +
                  '<button class="calc-del" data-app-del="' + esc(a.id) + '" title="Удалить">×</button>' +
                  "</div>"
              )
              .join("") +
            "</div>"
          : '<div class="ctrl-desc" style="margin-top:8px;">Пока пусто. Например: «Ноутбук · 65», «Холодильник · 120», «Фен · 1500».</div>') +
        calcResHtml +
        '<div class="calc-form">' +
        '<input class="inp" id="inp-app-name" type="text" maxlength="36" placeholder="Название прибора" />' +
        '<input class="inp" id="inp-app-watts" type="number" min="5" max="3500" placeholder="Вт" />' +
        '<button class="btn" id="btn-add-app"' + (state.busy ? " disabled" : "") + ">+</button>" +
        "</div></div>";

      return html;
    }

    function renderScheduleTab(d) {
      const dt = d.dtek;
      const todayChips = dt.schedule_today.length
        ? dt.schedule_today.map((s) => '<span class="slot-chip">' + esc(s.start) + " – " + esc(s.end) + "</span>").join("")
        : '<span class="slot-chip ok">Отключений не планируется</span>';
      const tmrwChips = dt.schedule_tomorrow.length
        ? dt.schedule_tomorrow.map((s) => '<span class="slot-chip">' + esc(s.start) + " – " + esc(s.end) + "</span>").join("")
        : '<div class="ctrl-desc" style="margin-top:8px;">График на завтра ещё не опубликован ДТЭК.</div>';

      const sw = dt.safe_windows || {};
      const winChips = (sw.next_long_windows || [])
        .map(
          (w) =>
            '<span class="slot-chip ok">' +
            esc(w.label_day) + " " + esc(w.start_hhmm) + "–" + esc(w.end_hhmm) + " (" + fmtMin(w.duration_min) + ")" +
            "</span>"
        )
        .join("");

      const daily7 = (d.history && Array.isArray(d.history.daily_7d)) ? d.history.daily_7d : [];
      const maxH = Math.max(4, ...daily7.map((x) => Number(x.hours || 0)));
      const barsHtml = daily7
        .map((x) => {
          const pct = x.hours > 0 ? Math.max(10, Math.round((x.hours / maxH) * 100)) : 6;
          return (
            '<div class="bar-col">' +
            '<div class="bar-val">' + (x.hours > 0 ? x.hours + "ч" : "0") + "</div>" +
            '<div class="bar-stick' + (x.hours === 0 ? " zero" : "") + '" style="height:' + pct + '%"></div>' +
            '<div class="bar-lbl' + (x.is_today ? " today" : "") + '">' + esc(x.label) + "</div>" +
            "</div>"
          );
        })
        .join("");

      const outages = (d.history && Array.isArray(d.history.outages)) ? d.history.outages.slice(0, 7) : [];
      const histRows = outages.length
        ? outages
            .map(
              (o) =>
                '<div class="hist-row">' +
                '<div><b>' + esc(o.date.slice(5)) + "</b> · " + esc(o.start_hhmm) + "–" + esc(o.end_hhmm) + ' <span class="ctrl-desc">(' + fmtMin(o.duration_min) + ")</span></div>" +
                '<span class="badge">' + esc(o.verdict || "") + "</span>" +
                "</div>"
            )
            .join("")
        : '<div class="ctrl-desc" style="margin-top:8px;">Новые отключения будут автоматически записываться сюда с оценкой точности ДТЭК.</div>';

      const integ = d.integrations || {};

      return (
        '<div class="card">' +
        '<div class="st-name">⚡ ' + esc(dt.status_ru) + (dt.queue ? " · " + esc(dt.queue) : "") + "</div>" +
        '<div class="hero-sub">' + esc(dt.countdown_text || dt.reason || "Актуально на " + d.kyiv_hhmm) + "</div>" +
        '<div style="margin-top:12px;">' +
        '<button class="btn full" id="btn-refresh-dtek"' + (state.busy || dt.cooldown_rem_sec > 0 ? " disabled" : "") + ">" +
        (dt.cooldown_rem_sec > 0 ? "⏳ Повтор через " + dt.cooldown_rem_sec + " сек" : "📅 Запросить свежий график с сайта ДТЭК") +
        "</button></div></div>" +
        '<div class="card">' +
        '<div class="st-name">🧺 Окна со светом для стирки и быта</div>' +
        '<div class="ctrl-desc" style="margin-top:6px;font-size:13px;color:var(--text);">' + esc(sw.advice_ru || "") + "</div>" +
        (winChips ? '<div class="slot-chips">' + winChips + "</div>" : "") +
        "</div>" +
        '<div class="card">' +
        '<div class="st-head"><div class="st-name">Сегодня (' + esc(dt.date_today) + ')</div><span class="badge">' + dt.hours_today.toFixed(1) + " ч без света</span></div>" +
        buildTimeline(dt.schedule_today, d.kyiv_minutes_of_day) +
        '<div class="slot-chips">' + todayChips + "</div>" +
        "</div>" +
        '<div class="card">' +
        '<div class="st-head"><div class="st-name">Завтра' + (dt.date_tomorrow ? " (" + esc(dt.date_tomorrow) + ")" : "") + '</div>' + (dt.schedule_tomorrow.length ? '<span class="badge">' + dt.hours_tomorrow.toFixed(1) + " ч без света</span>" : "") + "</div>" +
        (dt.schedule_tomorrow.length ? buildTimeline(dt.schedule_tomorrow, null) + '<div class="slot-chips">' + tmrwChips + "</div>" : tmrwChips) +
        "</div>" +
        (integ.calendar_https_url
          ? '<div class="card">' +
            '<div class="st-name">📆 Авто-календарь (iPhone / Outlook / Google)</div>' +
            '<div class="ctrl-desc" style="margin-top:4px;">Живая подписка: отключения ДТЭК сами появляются и автоматически обновляются в календаре на телефоне и ПК.</div>' +
            '<div class="btn-row">' +
            '<button class="btn" id="btn-open-cal">🍎 В iPhone</button>' +
            '<button class="btn secondary" id="btn-copy-ics">📋 Ссылка .ics</button>' +
            "</div>" +
            '<div class="btn-row" style="margin-top:8px;">' +
            '<button class="btn secondary" id="btn-open-outlook-work">🏢 Outlook (.ics)</button>' +
            '<button class="btn secondary" id="btn-open-outlook-live">📧 Outlook.com</button>' +
            "</div>" +
            '<div style="margin-top:8px;">' +
            '<button class="btn full" id="btn-open-pa">⚡ Power Automate M365 (обновление каждые 10 мин)</button>' +
            "</div></div>"
          : "") +
        '<div class="card">' +
        '<div class="st-name" style="margin-bottom:4px;">📈 История за 7 дней и точность ДТЭК</div>' +
        '<div class="metrics" style="margin-bottom:8px;margin-top:8px;">' +
        '<div class="metric"><div class="metric-k">Сегодня</div><div class="metric-v">' + d.stats.today_count + " откл. (" + fmtMin(d.stats.today_minutes) + ")</div></div>" +
        '<div class="metric"><div class="metric-k">Вчера</div><div class="metric-v">' + d.stats.yesterday_count + " откл. (" + fmtMin(d.stats.yesterday_minutes) + ")</div></div>" +
        "</div>" +
        '<div class="bars-7d">' + barsHtml + "</div>" +
        '<div style="margin-top:8px;">' + histRows + "</div>" +
        "</div>"
      );
    }

    function renderSettingsTab(d) {
      const s = d.settings;
      const ef = d.stations.ecoflow;
      const ouk = d.stations.oukitel;
      const wakeDesc = {
        manual: "Экран никогда не загорается сам — данные обновляются только когда ты нажимаешь «Обновить».",
        smart: "Ночью (00–09) экран всегда спит. Днём опрос раз в 20–30 мин и в момент отключения/включения света.",
        rare: "Ночью (00–09) экран всегда спит. Днём редкий опрос раз в 60 мин и при смене статуса света.",
      };
      return (
        '<div class="card">' +
        '<div class="st-name" style="margin-bottom:4px;">🤖 Автоматизация</div>' +
        '<div class="row-ctrl" style="border-top:none;">' +
        '<div><div class="ctrl-title">Авто-режим станций</div><div class="ctrl-desc">Сам ускоряет зарядку перед отключением, снижает шум ночью и защищает от перегрева.</div></div>' +
        '<button class="switch' + (!s.auto_control_paused ? " on" : "") + '" id="sw-auto"' + (state.busy ? " disabled" : "") + "></button>" +
        "</div>" +
        '<div class="row-ctrl">' +
        '<div><div class="ctrl-title">💸 Экономия (ночной тариф 23–06)</div><div class="ctrl-desc">Заряжает станции только ночью по дешёвому тарифу. Если заряд ниже 60% перед отключением или при аварии — дозарядит и днём.</div></div>' +
        '<button class="switch' + (s.economy_mode ? " on" : "") + '" id="sw-economy"' + (state.busy ? " disabled" : "") + "></button>" +
        "</div>" +
        '<div class="row-ctrl">' +
        '<div><div class="ctrl-title">🛡 Резерв Wi-Fi роутера (&lt;25%)</div><div class="ctrl-desc">Если EcoFlow садится до 25% — сам выключит розетки 220В, чтобы интернет на 12В проработал ещё 15–20 ч.</div></div>' +
        '<button class="switch' + (s.router_reserve_25 ? " on" : "") + '" data-toggle="router_reserve_25:' + (s.router_reserve_25 ? "0" : "1") + '"' + (state.busy ? " disabled" : "") + "></button>" +
        "</div>" +
        '<div class="row-ctrl">' +
        '<div><div class="ctrl-title">⚡ Мягкий старт зарядки (10 мин)</div><div class="ctrl-desc">Первые 10 минут после включения света держит минимальный ток (250 Вт / 25%), защищая станции от скачков.</div></div>' +
        '<button class="switch' + (s.soft_start_enabled ? " on" : "") + '" data-toggle="soft_start_enabled:' + (s.soft_start_enabled ? "0" : "1") + '"' + (state.busy ? " disabled" : "") + "></button>" +
        "</div>" +
        '<div class="row-ctrl">' +
        '<div><div class="ctrl-title">☀️ Утренний брифинг в 09:00</div><div class="ctrl-desc">В дни с отключениями утром присылает план на день и закрепляет его как главную сводку.</div></div>' +
        '<button class="switch' + (s.morning_briefing_enabled ? " on" : "") + '" data-toggle="morning_briefing_enabled:' + (s.morning_briefing_enabled ? "0" : "1") + '"' + (state.busy ? " disabled" : "") + "></button>" +
        "</div>" +
        "</div>" +
        '<div class="card">' +
        '<div class="st-name" style="margin-bottom:4px;">🌙 Ночное отключение розеток 220В</div>' +
        '<div class="ctrl-desc" style="margin-bottom:6px;">Отключает инвертор с 00:00 до 09:00, чтобы станция не шумела и не садилась вхолостую. Утром в 09:00 розетки включатся сами.</div>' +
        (ef.active
          ? '<div class="row-ctrl"><div><div class="ctrl-title">Ночь EcoFlow (00:00–09:00)</div><div class="ctrl-desc">Роутер 12В остаётся включён всю ночь</div></div>' +
            '<button class="switch' + (ef.night_ac_off ? " on" : "") + '" data-night="ecoflow:' + (ef.night_ac_off ? "0" : "1") + '"' + (state.busy ? " disabled" : "") + "></button></div>"
          : "") +
        (ouk.active
          ? '<div class="row-ctrl"><div><div class="ctrl-title">Ночь OUKITEL (00:00–09:00)</div><div class="ctrl-desc">Только розетки 220В</div></div>' +
            '<button class="switch' + (ouk.night_ac_off ? " on" : "") + '" data-night="oukitel:' + (ouk.night_ac_off ? "0" : "1") + '"' + (state.busy ? " disabled" : "") + "></button></div>"
          : "") +
        "</div>" +
        (ouk.active
          ? '<div class="card">' +
            '<div class="st-name">🖥 Экран и опрос OUKITEL</div>' +
            '<div class="ctrl-desc" style="margin-top:4px;">' + esc(wakeDesc[s.oukitel_wake_mode] || wakeDesc.smart) + "</div>" +
            '<div class="seg">' +
            '<button class="seg-btn' + (s.oukitel_wake_mode === "manual" ? " active" : "") + '" data-wake="manual"' + (state.busy ? " disabled" : "") + ">🖐 Вручную</button>" +
            '<button class="seg-btn' + (s.oukitel_wake_mode === "smart" ? " active" : "") + '" data-wake="smart"' + (state.busy ? " disabled" : "") + ">⚖️ Умный<br>20–30 мин</button>" +
            '<button class="seg-btn' + (s.oukitel_wake_mode === "rare" ? " active" : "") + '" data-wake="rare"' + (state.busy ? " disabled" : "") + ">🌙 Редкий<br>60 мин</button>" +
            "</div></div>"
          : "") +
        (d.integrations && d.integrations.scriptable_code
          ? '<div class="card">' +
            '<div class="st-name">📱 Виджет на рабочий стол iPhone</div>' +
            '<div class="ctrl-desc" style="margin-top:4px;">1. Установи бесплатное приложение <b>Scriptable</b> из App Store.<br>2. Создай новый скрипт и вставь скопированный код.<br>3. Добавь виджет Scriptable на экран iPhone.</div>' +
            '<div style="margin-top:10px;"><button class="btn full secondary" id="btn-copy-widget">📋 Скопировать готовый код виджета</button></div>' +
            "</div>"
          : "") +
        '<div class="card">' +
        '<div class="st-name" style="margin-bottom:8px;">❤️ Здоровье и прошивки станций</div>' +
        '<div class="metrics" style="margin-bottom:0;">' +
        (ef.active
          ? '<div class="metric"><div class="metric-k">EcoFlow циклы / SOH</div><div class="metric-v">' +
            (ef.health && ef.health.cycles !== null ? ef.health.cycles + " циклов" : "—") +
            (ef.health && ef.health.soh !== null ? " · " + ef.health.soh + "%" : "") +
            "</div></div>" +
            '<div class="metric"><div class="metric-k">Баланс ячеек EcoFlow</div><div class="metric-v">' +
            (ef.health && ef.health.cell_delta_mv !== null ? "Δ " + ef.health.cell_delta_mv + " мВ" : "норма") +
            "</div></div>"
          : "") +
        (ouk.active
          ? '<div class="metric"><div class="metric-k">OUKITEL BMS</div><div class="metric-v">' +
            (ouk.health && ouk.health.bms_version !== null ? "v" + ouk.health.bms_version : "—") +
            "</div></div>" +
            '<div class="metric"><div class="metric-k">OUKITEL Инвертор</div><div class="metric-v">' +
            (ouk.health && ouk.health.ac_version !== null ? "v" + ouk.health.ac_version : "—") +
            "</div></div>"
          : "") +
        "</div></div>"
      );
    }

    function bindEvents() {
      const wakeBtn = document.getElementById("btn-wake-refresh");
      if (wakeBtn) wakeBtn.onclick = () => loadState(true);

      const dtekBtn = document.getElementById("btn-refresh-dtek");
      if (dtekBtn) dtekBtn.onclick = () => runAction({ action: "refresh_dtek" });

      document.querySelectorAll("[data-port]").forEach((btn) => {
        btn.onclick = async () => {
          const [station, port, nextStr] = btn.dataset.port.split(":");
          const enabled = nextStr === "1";
          const stName = station === "ecoflow" ? "EcoFlow" : "OUKITEL";
          const pName = port === "ac" ? "розетки 220В" : "порты USB / 12В";
          const extra = station === "ecoflow" && !enabled ? " (роутер 12В продолжит работать)" : "";
          const msg = (enabled ? "Включить " : "Выключить ") + pName + " на " + stName + "?" + extra;
          const ok = await confirmDialog(msg);
          if (ok) runAction({ action: "set_port", station, port, enabled });
        };
      });

      document.querySelectorAll("[data-timer]").forEach((btn) => {
        btn.onclick = () => runAction({ action: "toggle_ac_timer", station: btn.dataset.timer });
      });

      document.querySelectorAll("[data-chg]").forEach((btn) => {
        btn.onclick = () => {
          const [station, val] = btn.dataset.chg.split(":");
          runAction({ action: "set_charge", station, value: Number(val) });
        };
      });

      const efSlider = document.getElementById("ef-slider");
      const efLabel = document.getElementById("ef-slider-label");
      if (efSlider && efLabel) {
        efSlider.oninput = () => { efLabel.textContent = efSlider.value + " Вт"; };
        efSlider.onchange = () => runAction({ action: "set_charge", station: "ecoflow", value: Number(efSlider.value) });
      }

      const oukSlider = document.getElementById("ouk-slider");
      const oukLabel = document.getElementById("ouk-slider-label");
      if (oukSlider && oukLabel) {
        oukSlider.oninput = () => {
          oukLabel.textContent = Number(oukSlider.value) === 0 ? "0% (пауза)" : oukSlider.value + "%";
        };
        oukSlider.onchange = () => runAction({ action: "set_charge", station: "oukitel", value: Number(oukSlider.value) });
      }

      const swAuto = document.getElementById("sw-auto");
      if (swAuto) {
        swAuto.onclick = () => runAction({ action: "set_auto_control", paused: !state.data.settings.auto_control_paused });
      }

      const swEco = document.getElementById("sw-economy");
      if (swEco) {
        swEco.onclick = () => runAction({ action: "set_economy", enabled: !state.data.settings.economy_mode });
      }

      document.querySelectorAll("[data-night]").forEach((btn) => {
        btn.onclick = () => {
          const [station, nextStr] = btn.dataset.night.split(":");
          runAction({ action: "set_night_ac", station, enabled: nextStr === "1" });
        };
      });

      document.querySelectorAll("[data-wake]").forEach((btn) => {
        btn.onclick = () => runAction({ action: "set_oukitel_wake_mode", mode: btn.dataset.wake });
      });

      document.querySelectorAll("[data-toggle]").forEach((btn) => {
        btn.onclick = () => {
          const [key, nextStr] = btn.dataset.toggle.split(":");
          runAction({ action: "set_toggle_setting", key, enabled: nextStr === "1" });
        };
      });

      document.querySelectorAll("[data-scene]").forEach((btn) => {
        btn.onclick = async () => {
          const scene = btn.dataset.scene;
          const q =
            scene === "leave_home"
              ? "Выполнить сценарий «Ушли из дома»? Розетки 220В на обеих станциях и USB на OUKITEL выключатся (роутер 12В останется работать)."
              : "Включить «Полный заряд» (800 Вт на EcoFlow + 100% на OUKITEL на 2 часа)?";
          if (await confirmDialog(q)) runAction({ action: "run_scene", scene });
        };
      });

      document.querySelectorAll("[data-app-toggle]").forEach((el) => {
        el.onclick = (ev) => {
          if (ev.target && ev.target.dataset && ev.target.dataset.appDel) return;
          const id = el.dataset.appToggle;
          if (state.selectedAppliances.has(id)) state.selectedAppliances.delete(id);
          else state.selectedAppliances.add(id);
          haptic("impact", "light");
          render();
        };
      });

      document.querySelectorAll("[data-app-del]").forEach((btn) => {
        btn.onclick = (ev) => {
          ev.stopPropagation();
          const id = btn.dataset.appDel;
          state.selectedAppliances.delete(id);
          runAction({ action: "delete_appliance", id });
        };
      });

      const addAppBtn = document.getElementById("btn-add-app");
      if (addAppBtn) {
        addAppBtn.onclick = () => {
          const nameEl = document.getElementById("inp-app-name");
          const wEl = document.getElementById("inp-app-watts");
          const name = (nameEl?.value || "").trim();
          const watts = Number(wEl?.value || 0);
          if (!name || !Number.isFinite(watts) || watts < 5 || watts > 3500) {
            showToast("⚠️ Введите название и мощность (5–3500 Вт)");
            return;
          }
          runAction({ action: "save_appliance", name, watts });
        };
      }

      const openCal = document.getElementById("btn-open-cal");
      if (openCal && state.data?.integrations?.calendar_subscribe_url) {
        openCal.onclick = () => openExternalLink(state.data.integrations.calendar_subscribe_url);
      }

      const openOutlookWork = document.getElementById("btn-open-outlook-work");
      if (openOutlookWork && state.data?.integrations?.outlook_office_url) {
        openOutlookWork.onclick = () => {
          if (state.data?.integrations?.calendar_https_url) {
            copyText(state.data.integrations.calendar_https_url, "📋 Ссылка .ics скопирована — вставь в «Подписаться из Интернета»");
          }
          openExternalLink(state.data.integrations.outlook_office_url);
        };
      }

      const openOutlookLive = document.getElementById("btn-open-outlook-live");
      if (openOutlookLive && state.data?.integrations?.outlook_live_url) {
        openOutlookLive.onclick = () => {
          if (state.data?.integrations?.calendar_https_url) {
            copyText(state.data.integrations.calendar_https_url, "📋 Ссылка .ics скопирована — вставь в «Подписаться из Интернета»");
          }
          openExternalLink(state.data.integrations.outlook_live_url);
        };
      }

      const openPa = document.getElementById("btn-open-pa");
      if (openPa && state.data?.integrations?.calendar_subscribe_url) {
        openPa.onclick = () => openExternalLink(state.data.integrations.calendar_subscribe_url);
      }

      const copyIcs = document.getElementById("btn-copy-ics");
      if (copyIcs && state.data?.integrations?.calendar_https_url) {
        copyIcs.onclick = () => copyText(state.data.integrations.calendar_https_url, "📋 Ссылка подписки .ics скопирована");
      }

      const copyWidget = document.getElementById("btn-copy-widget");
      if (copyWidget && state.data?.integrations?.scriptable_code) {
        copyWidget.onclick = () => copyText(state.data.integrations.scriptable_code, "📋 Код для Scriptable скопирован");
      }
    }

    function render() {
      const root = document.getElementById("root");
      const tabbar = document.getElementById("tabbar");
      if (state.error && !state.data) {
        tabbar.classList.add("hidden");
        root.innerHTML =
          '<div class="card center-msg">' +
          '<div style="font-size:30px;margin-bottom:8px;">🔒</div>' +
          '<div style="font-weight:700;margin-bottom:6px;">Пульт управления</div>' +
          '<div class="hero-sub">' + esc(state.error) + "</div>" +
          (tg && tg.initData ? '<div style="margin-top:14px;"><button class="btn" id="btn-retry">Повторить</button></div>' : "") +
          "</div>";
        const retry = document.getElementById("btn-retry");
        if (retry) retry.onclick = () => loadState(false);
        return;
      }
      if (!state.data) return;

      tabbar.classList.remove("hidden");
      document.querySelectorAll(".tab-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.tab === state.tab);
      });

      if (state.tab === "stations") root.innerHTML = renderStationsTab(state.data);
      else if (state.tab === "schedule") root.innerHTML = renderScheduleTab(state.data);
      else root.innerHTML = renderSettingsTab(state.data);

      bindEvents();
    }

    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.onclick = () => {
        state.tab = btn.dataset.tab;
        haptic("impact", "light");
        render();
      };
    });

    loadState(false);
  </script>
</body>
</html>`;
}
