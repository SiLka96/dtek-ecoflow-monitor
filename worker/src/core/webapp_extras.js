import {
  calculateHoursOff,
  formatDtekCountdown,
  formatDurationMinutes,
  getKyivParts,
  isDtekOffSuppressed,
  resolveEffectiveGrid,
  statusToRu,
} from "./telegram.js";

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function timingSafeEqualStr(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(String(a || ""));
  const bb = enc.encode(String(b || ""));
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export async function deriveCapabilityToken(cfg, purpose) {
  const secret = String(cfg?.webhookSecret || cfg?.telegramBotToken || "");
  if (!secret) return "";
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(String(purpose || "")));
  return bytesToHex(new Uint8Array(sig)).slice(0, 32);
}

export async function verifyCapabilityToken(cfg, purpose, token) {
  const expected = await deriveCapabilityToken(cfg, purpose);
  if (!expected || !token) return false;
  return timingSafeEqualStr(expected, String(token).trim().toLowerCase());
}

function parseKyivDateTimeUtcMs(dateStr, hhmm) {
  const [y, mo, d] = String(dateStr || "").split("-").map(Number);
  if (!y || !mo || !d) return null;
  const is24 = String(hhmm || "").trim() === "24:00";
  const [h, mi] = is24 ? [0, 0] : String(hhmm || "").split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(mi)) return null;
  const approxUtc = Date.UTC(y, mo - 1, is24 ? d + 1 : d, h, mi, 0);
  const kp = getKyivParts(new Date(approxUtc));
  const diffMin = (kp.hourNum - h) * 60 + (Number(kp.minute) - mi);
  return approxUtc - diffMin * 60000;
}

function formatIcsUtcStamp(epochMs) {
  const d = new Date(epochMs);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    d.getUTCFullYear() +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    "T" +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds()) +
    "Z"
  );
}

function foldIcsLine(line) {
  const enc = new TextEncoder();
  const str = String(line || "");
  if (enc.encode(str).length <= 75) return str;
  const parts = [];
  let cur = "";
  let curBytes = 0;
  let limit = 75;
  for (const ch of str) {
    const chLen = enc.encode(ch).length;
    if (curBytes + chLen > limit && cur.length > 0) {
      parts.push(cur);
      cur = " " + ch;
      curBytes = 1 + chLen;
      limit = 75;
    } else {
      cur += ch;
      curBytes += chLen;
    }
  }
  if (cur) parts.push(cur);
  return parts.join("\r\n");
}

export function buildOutlookSubscriptionUrls(calHttpsUrl, calName = "⚡ График света ДТЭК") {
  if (!calHttpsUrl) return { office_url: "", live_url: "" };
  const encUrl = encodeURIComponent(calHttpsUrl);
  const encName = encodeURIComponent(calName);
  const query = `?path=%2Fcalendar%2Faction%2Fcompose&rru=addsubscription&url=${encUrl}&name=${encName}`;
  return {
    office_url: `https://outlook.office.com/owa/${query}`,
    live_url: `https://outlook.live.com/owa/${query}`,
  };
}

export function generateDtekIcs(state, nowDate = new Date()) {
  const dtek = state?.dtek_cache || null;
  const dtStamp = formatIcsUtcStamp(nowDate.getTime());
  const queueLabel = dtek?.queue ? ` (${dtek.queue})` : "";
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Odesa Power Monitor//DTEK//RU",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:⚡ График света ДТЭК${queueLabel}`,
    "X-WR-TIMEZONE:Europe/Kyiv",
    "X-PUBLISHED-TTL:PT15M",
    "REFRESH-INTERVAL;VALUE=DURATION:PT15M",
  ];

  if (dtek && typeof dtek === "object") {
    const pToday = getKyivParts(nowDate);
    const pTmrw = getKyivParts(new Date(nowDate.getTime() + 86400000));
    const todayStr = dtek.date_today || `${pToday.year}-${pToday.month}-${pToday.day}`;
    const tmrwStr = dtek.date_tomorrow || `${pTmrw.year}-${pTmrw.month}-${pTmrw.day}`;

    for (const [dateStr, slots] of [
      [todayStr, dtek.schedule_today || []],
      [tmrwStr, dtek.schedule_tomorrow || []],
    ]) {
      for (const slot of Array.isArray(slots) ? slots : []) {
        const sMs = parseKyivDateTimeUtcMs(dateStr, slot?.start);
        let eMs = parseKyivDateTimeUtcMs(dateStr, slot?.end);
        if (sMs === null || eMs === null) continue;
        if (eMs <= sMs) eMs += 86400000;
        const durMin = Math.max(1, Math.round((eMs - sMs) / 60000));
        const uid = `dtek-${dateStr}-${String(slot.start).replace(":", "")}-${String(slot.end).replace(":", "")}@odesa-power-monitor`;
        lines.push(
          "BEGIN:VEVENT",
          `UID:${uid}`,
          `DTSTAMP:${dtStamp}`,
          `LAST-MODIFIED:${dtStamp}`,
          "SEQUENCE:0",
          "STATUS:CONFIRMED",
          `DTSTART:${formatIcsUtcStamp(sMs)}`,
          `DTEND:${formatIcsUtcStamp(eMs)}`,
          `SUMMARY:🔴 Нет света (ДТЭК · ${formatDurationMinutes(durMin)})`,
          `DESCRIPTION:Плановое отключение ДТЭК${queueLabel}: ${slot.start}–${slot.end}`,
          "TRANSP:OPAQUE",
          "END:VEVENT"
        );
      }
    }
  }

  lines.push("END:VCALENDAR");
  return lines.map(foldIcsLine).join("\r\n") + "\r\n";
}

/**
 * Atom 1.0 feed for free-tier Microsoft 365 Power Automate ("RSS -> List all RSS feed items").
 * Maps each outage slot to an <entry> where:
 *   - id          -> deterministic slot ID (e.g. "DTEK-2026-12-10-1100-1800")
 *   - title       -> event Subject ("🔴 Нет света (ДТЭК · 7 ч)")
 *   - publishDate -> slot Start time in ISO-8601 UTC ("2026-12-10T09:00:00Z")
 *   - updatedOn   -> slot End time in ISO-8601 UTC ("2026-12-10T16:00:00Z")
 *   - summary     -> event Body description
 */
export function generateDtekAtomFeed(state, feedSelfUrl = "https://example.com/calendar/rss.xml", nowDate = new Date()) {
  const escXml = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  const toIsoUtc = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

  const dtek = state?.dtek_cache || null;
  const queueLabel = dtek?.queue ? ` (${dtek.queue})` : "";
  const nowIso = toIsoUtc(nowDate.getTime());
  const entries = [];

  if (dtek && typeof dtek === "object") {
    const pToday = getKyivParts(nowDate);
    const pTmrw = getKyivParts(new Date(nowDate.getTime() + 86400000));
    const todayStr = dtek.date_today || `${pToday.year}-${pToday.month}-${pToday.day}`;
    const tmrwStr = dtek.date_tomorrow || `${pTmrw.year}-${pTmrw.month}-${pTmrw.day}`;

    for (const [dateStr, slots] of [
      [todayStr, dtek.schedule_today || []],
      [tmrwStr, dtek.schedule_tomorrow || []],
    ]) {
      for (const slot of Array.isArray(slots) ? slots : []) {
        const sMs = parseKyivDateTimeUtcMs(dateStr, slot?.start);
        let eMs = parseKyivDateTimeUtcMs(dateStr, slot?.end);
        if (sMs === null || eMs === null) continue;
        if (eMs <= sMs) eMs += 86400000;
        const durMin = Math.max(1, Math.round((eMs - sMs) / 60000));
        const slotId = `DTEK-${dateStr}-${String(slot.start).replace(":", "")}-${String(slot.end).replace(":", "")}`;
        const title = `🔴 Нет света (ДТЭК · ${formatDurationMinutes(durMin)})`;
        const summary = `Плановое отключение ДТЭК${queueLabel}: ${slot.start}–${slot.end} (${dateStr})`;
        entries.push(
          "  <entry>",
          `    <id>${escXml(slotId)}</id>`,
          `    <title>${escXml(title)}</title>`,
          `    <link href="${escXml(feedSelfUrl)}#${escXml(slotId)}" />`,
          `    <published>${toIsoUtc(sMs)}</published>`,
          `    <updated>${toIsoUtc(eMs)}</updated>`,
          `    <summary>${escXml(summary)}</summary>`,
          '    <category term="DTEK-SYNC" />',
          "  </entry>"
        );
      }
    }
  }

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    "  <id>urn:odesa-power-monitor:dtek-schedule</id>",
    `  <title>${escXml(`⚡ График света ДТЭК${queueLabel}`)}</title>`,
    `  <updated>${nowIso}</updated>`,
    `  <link rel="self" href="${escXml(feedSelfUrl)}" />`,
    ...entries,
    "</feed>",
    "",
  ].join("\n");
}

export function buildCalendarSubscribeHtml(calHttpsUrl, calWebcalUrl) {
  const escHtml = (s) =>
    String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const outlook = buildOutlookSubscriptionUrls(calHttpsUrl);
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
  <title>Подписка на график ДТЭК</title>
  <style>
    body { margin:0; padding:20px 16px 36px; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:#0f1117; color:#f1f5f9; }
    .wrap { max-width:440px; margin:0 auto; }
    .card { background:#181c25; border:1px solid rgba(255,255,255,0.08); border-radius:16px; padding:18px; margin-bottom:14px; }
    h1 { font-size:19px; margin:0 0 8px; }
    p { font-size:13.5px; line-height:1.45; color:#94a3b8; margin:0 0 14px; }
    .btn { display:block; width:100%; box-sizing:border-box; text-align:center; text-decoration:none; font-weight:600; font-size:14.5px; padding:13px 16px; border-radius:12px; border:none; cursor:pointer; margin-bottom:10px; background:#3b82f6; color:#fff; }
    .btn.sec { background:#242a38; color:#e2e8f0; border:1px solid rgba(255,255,255,0.08); }
    .steps { font-size:13px; line-height:1.5; color:#cbd5e1; margin-top:8px; }
    .toast { position:fixed; bottom:20px; left:50%; transform:translateX(-50%); background:#22c55e; color:#08120c; font-weight:600; padding:9px 16px; border-radius:999px; font-size:13px; display:none; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>🍎 Календарь iPhone (автообновление)</h1>
      <p>Нажми кнопку ниже — iOS предложит <b>«Подписаться»</b> на живой календарь. График ДТЭК будет обновляться автоматически без ручной установки файлов.</p>
      <a class="btn" id="webcal-link" href="${escHtml(calWebcalUrl)}">📆 Подписаться в Календаре iPhone</a>
      <button class="btn sec" id="copy-btn" type="button">📋 Скопировать ссылку подписки</button>
      <div class="steps">
        <b>Если окно не открылось само:</b><br/>
        1. Нажми в правом нижнем углу иконку <b>Safari (компас)</b> или скопируй ссылку выше.<br/>
        2. В приложении <b>Календарь</b> внизу нажми <b>Календари → Добавить календарь → Добавить подписной календарь</b> и вставь ссылку.
      </div>
    </div>
    <div class="card">
      <h1>📧 Календарь Microsoft Outlook</h1>
      <p>Живая подписка для рабочего или личного Outlook (синхронизируется на ПК и телефоне автоматически):</p>
      <a class="btn sec" href="${escHtml(outlook.office_url)}" target="_blank" rel="noopener">🏢 Outlook (рабочий Microsoft 365)</a>
      <a class="btn sec" href="${escHtml(outlook.live_url)}" target="_blank" rel="noopener">📧 Outlook.com (личный)</a>
      <div class="steps">Для классического Outlook на ПК: <b>Календарь → Добавить календарь → Из Интернета</b> → вставь скопированную ссылку.</div>
    </div>
  </div>
  <div class="toast" id="toast">✅ Ссылка скопирована</div>
  <script>
    const webcalUrl = ${JSON.stringify(calWebcalUrl)};
    const httpsUrl = ${JSON.stringify(calHttpsUrl)};
    setTimeout(() => { try { window.location.href = webcalUrl; } catch (_) {} }, 250);
    document.getElementById("copy-btn").onclick = async () => {
      try {
        await navigator.clipboard.writeText(httpsUrl);
      } catch (_) {
        const ta = document.createElement("textarea");
        ta.value = httpsUrl;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      const t = document.getElementById("toast");
      t.style.display = "block";
      setTimeout(() => { t.style.display = "none"; }, 2200);
    };
  </script>
</body>
</html>`;
}

function slotToMin(hhmm) {
  const s = String(hhmm || "").trim();
  if (s === "24:00") return 1440;
  const parts = s.split(":");
  if (parts.length !== 2) return null;
  const h = Number.parseInt(parts[0], 10);
  const m = Number.parseInt(parts[1], 10);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return Math.max(0, Math.min(1440, h * 60 + m));
}

function minToHhmm(totalMin) {
  const m = ((Math.trunc(totalMin) % 1440) + 1440) % 1440;
  const hh = String(Math.floor(m / 60)).padStart(2, "0");
  const mm = String(m % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * Feature 9: Find continuous light windows across Today + Tomorrow for laundry / cooking planning.
 */
export function computeSafeLightWindows(dtek, nowDate = new Date()) {
  if (!dtek || typeof dtek !== "object") {
    return {
      current_window: { active: false, end_hhmm: null, remaining_min: 0 },
      next_long_windows: [],
      advice_ru: "🧺 Ждём обновления графика ДТЭК для расчёта окон со светом.",
    };
  }
  const kp = getKyivParts(nowDate);
  const nowMin = kp.hourNum * 60 + Number(kp.minute);
  const hasTomorrow = Array.isArray(dtek.schedule_tomorrow) && dtek.schedule_tomorrow.length > 0;
  const horizonMin = hasTomorrow ? 2880 : 1440;
  const offMask = new Uint8Array(horizonMin);

  for (const s of dtek.schedule_today || []) {
    const sm = slotToMin(s?.start);
    const em = slotToMin(s?.end);
    if (sm !== null && em !== null && em > sm) offMask.fill(1, sm, Math.min(1440, em));
  }
  if (hasTomorrow) {
    for (const s of dtek.schedule_tomorrow || []) {
      const sm = slotToMin(s?.start);
      const em = slotToMin(s?.end);
      if (sm !== null && em !== null && em > sm) {
        offMask.fill(1, 1440 + sm, Math.min(2880, 1440 + em));
      }
    }
  }

  const windows = [];
  let cursor = nowMin;
  while (cursor < horizonMin) {
    if (offMask[cursor] === 1) {
      cursor++;
      continue;
    }
    let end = cursor;
    while (end < horizonMin && offMask[end] === 0) end++;
    windows.push({
      start_abs: cursor,
      end_abs: end,
      duration_min: end - cursor,
      is_current: cursor === nowMin,
      label_day: cursor < 1440 ? "Сегодня" : "Завтра",
      start_hhmm: minToHhmm(cursor),
      end_hhmm: end === 1440 || end === 2880 ? "24:00" : minToHhmm(end),
    });
    cursor = end;
  }

  const curWin = windows.find((w) => w.is_current) || null;
  const longWindows = windows
    .filter((w) => w.duration_min >= 90)
    .slice(0, 3)
    .map((w) => ({
      label_day: w.label_day,
      start_hhmm: w.start_hhmm,
      end_hhmm: w.end_hhmm,
      duration_min: w.duration_min,
      is_current: w.is_current,
    }));

  const nextLongAfterCur = longWindows.find((w) => !w.is_current) || longWindows[0] || null;

  let adviceRu;
  if (curWin && curWin.duration_min >= 135) {
    adviceRu = `✅ Сейчас свет будет ещё ${formatDurationMinutes(curWin.duration_min)} (до ${curWin.end_hhmm}) — стирка (2 ч) и духовка спокойно успеют.`;
  } else if (curWin) {
    const alt = nextLongAfterCur
      ? ` Лучше перенести на ${nextLongAfterCur.label_day.toLowerCase()} ${nextLongAfterCur.start_hhmm}–${nextLongAfterCur.end_hhmm} (${formatDurationMinutes(nextLongAfterCur.duration_min)}).`
      : "";
    adviceRu = `⚠️ До отключения осталось ${formatDurationMinutes(curWin.duration_min)} (до ${curWin.end_hhmm}) — длинную стирку лучше не запускать.${alt}`;
  } else if (nextLongAfterCur) {
    adviceRu = `🧺 Ближайшее длинное окно со светом: ${nextLongAfterCur.label_day.toLowerCase()} ${nextLongAfterCur.start_hhmm}–${nextLongAfterCur.end_hhmm} (${formatDurationMinutes(nextLongAfterCur.duration_min)}).`;
  } else {
    adviceRu = "🧺 Длинных окон со светом по текущему графику пока не видно.";
  }

  return {
    current_window: curWin
      ? { active: true, end_hhmm: curWin.end_hhmm, remaining_min: curWin.duration_min }
      : { active: false, end_hhmm: null, remaining_min: 0 },
    next_long_windows: longWindows,
    advice_ru: adviceRu,
  };
}

const WEEKDAY_RU = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];

export function build7DayChart(state, todayMinutesLive, nowDate = new Date()) {
  const byDate = new Map();
  for (const item of Array.isArray(state?.daily_history) ? state.daily_history : []) {
    if (item?.date) {
      byDate.set(String(item.date), {
        date: String(item.date),
        count: Number(item.count || 0),
        minutes: Number(item.minutes || 0),
      });
    }
  }
  const st = state?.stats || {};
  if (st.yesterday_date) {
    byDate.set(String(st.yesterday_date), {
      date: String(st.yesterday_date),
      count: Number(st.yesterday_count || 0),
      minutes: Number(st.yesterday_minutes || 0),
    });
  }
  const kpToday = getKyivParts(nowDate);
  const todayStr = st.date || `${kpToday.year}-${kpToday.month}-${kpToday.day}`;
  byDate.set(todayStr, {
    date: todayStr,
    count: Number(st.outages_count || 0),
    minutes: Number(todayMinutesLive || 0),
  });

  const out = [];
  for (let offset = 6; offset >= 0; offset--) {
    const d = new Date(nowDate.getTime() - offset * 86400000);
    const kp = getKyivParts(d);
    const dStr = `${kp.year}-${kp.month}-${kp.day}`;
    const rec = byDate.get(dStr) || { date: dStr, count: 0, minutes: 0 };
    const dow = new Date(`${dStr}T12:00:00Z`).getUTCDay();
    out.push({
      date: dStr,
      label: offset === 0 ? "Сег" : WEEKDAY_RU[dow],
      count: rec.count,
      minutes: rec.minutes,
      hours: Math.round((rec.minutes / 60) * 10) / 10,
      is_today: offset === 0,
    });
  }
  return out;
}

export function buildIosWidgetPayload(cfg, state, ecoData, oukData, nowDate = new Date()) {
  const dtek = state?.dtek_cache || null;
  const suppressOff = isDtekOffSuppressed(state, dtek, nowDate);
  const effGrid = resolveEffectiveGrid(cfg.mode, dtek, ecoData, oukData, suppressOff);
  const kp = getKyivParts(nowDate);
  const rawCd = formatDtekCountdown(dtek, nowDate).replace(/<[^>]*>/g, "").trim();
  const todaySlots = Array.isArray(dtek?.schedule_today) ? dtek.schedule_today : [];

  return {
    ok: true,
    grid: effGrid,
    status_ru: effGrid === "on" ? "Свет есть" : effGrid === "off" ? "Света нет" : statusToRu(dtek?.status),
    countdown: rawCd,
    queue: dtek?.queue || (state?.dtek_group ? `Черга ${state.dtek_group}` : ""),
    ecoflow_soc: ecoData?.soc ?? state?.ecoflow?.last_soc ?? null,
    oukitel_soc: oukData?.soc ?? state?.oukitel?.last_soc ?? null,
    hours_off_today: calculateHoursOff(todaySlots),
    slots_today: todaySlots.map((s) => `${s.start}–${s.end}`),
    updated_hhmm: `${kp.hour}:${kp.minute}`,
  };
}

export function buildScriptableCode(widgetUrl) {
  return `// Виджет «Свет дома» для iOS Scriptable
const URL = ${JSON.stringify(widgetUrl)};
const req = new Request(URL);
req.timeoutInterval = 12;
const d = await req.loadJSON();

const w = new ListWidget();
w.backgroundColor = new Color("#151820");
w.setPadding(12, 14, 12, 14);

const isOn = d.grid === "on";
const top = w.addText((isOn ? "🟢 " : "🔴 ") + (d.status_ru || "Статус"));
top.font = Font.boldSystemFont(15);
top.textColor = isOn ? new Color("#4ade80") : new Color("#f87171");

w.addSpacer(4);
const cd = w.addText(d.countdown || "График обновлён");
cd.font = Font.mediumSystemFont(11);
cd.textColor = new Color("#cbd5e1");
cd.lineLimit = 2;

w.addSpacer(6);
const ef = d.ecoflow_soc !== null ? d.ecoflow_soc + "%" : "—";
const ok = d.oukitel_soc !== null ? d.oukitel_soc + "%" : "—";
const bat = w.addText("🔋 EF " + ef + "  ·  OUK " + ok);
bat.font = Font.semiboldSystemFont(12);
bat.textColor = Color.white();

w.addSpacer(4);
const foot = w.addText("Обновлено " + (d.updated_hhmm || ""));
foot.font = Font.systemFont(10);
foot.textColor = new Color("#64748b");

if (config.runsInWidget) {
  Script.setWidget(w);
} else {
  await w.presentSmall();
}
Script.complete();`;
}
