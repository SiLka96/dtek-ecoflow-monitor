import { redactText } from "./config.js";
import { buildRichieButtonLabel } from "./richie.js";

export const BOT_COMMANDS = [
  { command: "status", description: "Живой статус станций и ДТЭК" },
  { command: "schedule", description: "График ДТЭК на сегодня и завтра" },
  { command: "panel", description: "Обновить закреплённое табло" },
  { command: "richie", description: "Кормление Ричи (статус и кнопки)" },
  { command: "turbo", description: "Быстрая зарядка станции" },
  { command: "quiet", description: "Тихая зарядка станции" },
  { command: "diag", description: "Диагностика связи, кэша и температур" },
];

export function getKyivParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Kyiv",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const map = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== "literal") {
      map[part.type] = part.value;
    }
  }
  const hourNum = Number(map.hour) % 24;
  return {
    day: map.day,
    month: map.month,
    year: map.year,
    hour: String(hourNum).padStart(2, "0"),
    minute: map.minute,
    hourNum,
  };
}

export function isQuietHoursKyiv(date = new Date()) {
  const { hourNum } = getKyivParts(date);
  return hourNum >= 0 && hourNum < 9;
}

export function formatKyivStamp(date = new Date()) {
  const p = getKyivParts(date);
  return `${p.day}.${p.month} ${p.hour}:${p.minute}`;
}

export function formatKyivHHMM(epochSec) {
  const p = getKyivParts(new Date(Number(epochSec) * 1000));
  return `${p.hour}:${p.minute}`;
}

export function formatDurationMinutes(minutes) {
  if (minutes === null || minutes === undefined || Number(minutes) < 0) {
    return "неизвестно";
  }
  const total = Math.trunc(Number(minutes));
  const hrs = Math.floor(total / 60);
  const mins = total % 60;
  if (hrs > 0 && mins > 0) return `${hrs} ч ${mins} мин`;
  if (hrs > 0) return `${hrs} ч`;
  return `${mins} мин`;
}

export function calculateHoursOff(slots) {
  if (!Array.isArray(slots) || slots.length === 0) return 0;
  let totalMin = 0;
  for (const s of slots) {
    try {
      const [sh, sm] = String(s.start).split(":").map(Number);
      const [eh, em] = String(s.end).split(":").map(Number);
      const diff = eh * 60 + em - (sh * 60 + sm);
      if (Number.isFinite(diff) && diff > 0) {
        totalMin += diff;
      }
    } catch {
      // skip malformed slot
    }
  }
  return Math.round((totalMin / 60) * 10) / 10;
}

export function translateDtekText(text) {
  if (!text) return "";
  const cleaned = String(text).trim().replace(/\s+/g, " ");
  const exactMap = {
    "Екстрені відключення": "Экстренное отключение",
    "Екстрене відключення": "Экстренное отключение",
    "Аварійне відключення": "Аварийное отключение",
    "Аварійні відключення": "Аварийные отключения",
    "Стабілізаційні відключення": "Стабилизационное отключение",
    "Стабілізаційне відключення": "Стабилизационное отключение",
    "Планові відключення": "Плановое отключение",
    "Планове відключення": "Плановое отключение",
    "Електроенергія є": "Свет есть",
    "Відключень не зафіксовано": "Отключений нет",
  };
  if (cleaned in exactMap) return exactMap[cleaned];

  const replacements = [
    ["Екстрені відключення (Аварійні)", "Экстренные (аварийные) отключения"],
    [
      "Екстрені відключення (Аварійне без застосування графіку погодинних відключень)",
      "Экстренные отключения (аварийные, без графика)",
    ],
    ["Екстрені відключення", "Экстренные отключения"],
    ["Екстрене відключення", "Экстренное отключение"],
    ["Стабілізаційне відключення за графіком", "Стабилизационное отключение по графику"],
    ["Стабілізаційні відключення", "Стабилизационные отключения"],
    ["Стабілізаційне відключення", "Стабилизационное отключение"],
    ["Планові відключення", "Плановые отключения"],
    ["Планове відключення", "Плановое отключение"],
    ["Аварійно-відновлювальні роботи", "Аварийно-восстановительные работы"],
    ["Аварійні роботи", "Аварийные работы"],
    ["Планові роботи", "Плановые работы"],
    ["Планові ремонтні роботи", "Плановые ремонтные работы"],
    ["Ремонтні роботи", "Ремонтные работы"],
    ["За графіком", "По графику"],
    ["за графіком", "по графику"],
    ["Електроенергія відсутня", "Электроэнергия отсутствует"],
    ["Електроенергія є", "Электроэнергия есть"],
    ["Орієнтовний час відновлення", "Ориентировочное время восстановления"],
    ["Час відновлення", "Время восстановления"],
    ["Час початку", "Время начала"],
    ["причина відключення", "причина отключения"],
    ["Причина", "Причина"],
    ["Черга", "Очередь"],
    ["черга", "очередь"],
    ["відключення", "отключение"],
    ["Відключення", "Отключение"],
  ];

  let res = cleaned;
  for (const [ua, ru] of replacements) {
    res = res.split(ua).join(ru);
  }
  return res;
}

export function statusToRu(status) {
  return (
    {
      on: "Свет есть",
      stabilization: "Стабилизационное отключение",
      planned: "Плановое отключение",
      emergency: "Экстренное / аварийное отключение",
      outage: "Отключение света",
      dtek_unavailable: "Сайт ДТЭК временно недоступен",
    }[status] || "Неизвестно"
  );
}

export function formatSlots(slots) {
  if (!Array.isArray(slots) || slots.length === 0) return "нет";
  return slots.map((s) => `${s.start}–${s.end}`).join(", ");
}

function formatVoltageSuffix(includeVoltage, vol, freq) {
  if (!includeVoltage || vol === null || vol === undefined) return "";
  if (freq !== null && freq !== undefined) {
    return ` · ${Math.round(vol)} В (${Number(freq).toFixed(1)} Гц)`;
  }
  return ` · ${Math.round(vol)} В`;
}

export function getActiveDtekSlotId(dtek, nowDate = new Date()) {
  if (!dtek || typeof dtek !== "object") return null;
  const nowMs = nowDate.getTime();
  const pToday = getKyivParts(nowDate);
  const pTmrw = getKyivParts(new Date(nowMs + 86400000));
  const todayStr = dtek.date_today || `${pToday.year}-${pToday.month}-${pToday.day}`;
  const tmrwStr = dtek.date_tomorrow || `${pTmrw.year}-${pTmrw.month}-${pTmrw.day}`;
  for (const [dStr, key] of [
    [todayStr, "schedule_today"],
    [tmrwStr, "schedule_tomorrow"],
  ]) {
    for (const slot of dtek[key] || []) {
      const sMs = parseKyivSlotEpochMs(dStr, slot.start);
      let eMs = parseKyivSlotEpochMs(dStr, slot.end);
      if (sMs === null || eMs === null) continue;
      if (eMs <= sMs) eMs += 86400000;
      if (sMs <= nowMs && nowMs < eMs) {
        return slot.slot_id || `${dStr}_${slot.start}-${slot.end}`;
      }
    }
  }
  return null;
}

export function isDtekOffSuppressed(state, dtek, nowDate = new Date()) {
  const overrideId = state?.dtek_override_on_slot_id;
  if (!overrideId) return false;
  const dtekStatus = dtek?.status || null;
  if (!dtekStatus || dtekStatus === "on" || dtekStatus === "emergency") return false;
  const activeId = getActiveDtekSlotId(dtek, nowDate);
  if (activeId) return overrideId === activeId;
  return String(overrideId).startsWith("dtek_");
}

export function resolveEffectiveGrid(mode, dtek, eco = null, ouk = null, suppressDtekOff = false) {
  if (mode === "HYBRID") {
    if (eco?.grid_status === "on" || eco?.grid_status === "off") return eco.grid_status;
    if (ouk?.grid_status === "on" || ouk?.grid_status === "off") return ouk.grid_status;
  }
  const dtekStatus = dtek?.status || null;
  if (dtekStatus === "emergency") {
    return "off";
  }
  if (["stabilization", "planned", "outage"].includes(dtekStatus)) {
    return suppressDtekOff ? "on" : "off";
  }
  if (dtekStatus === "on") {
    return "on";
  }
  if (mode === "HYBRID") {
    const stations = [eco, ouk].filter(Boolean);
    if (stations.length > 0 && stations.every((s) => s.grid_status === "offline")) {
      return "offline";
    }
  }
  return "unavailable";
}

const MONTHS_GEN = [
  "",
  "января",
  "февраля",
  "марта",
  "апреля",
  "мая",
  "июня",
  "июля",
  "августа",
  "сентября",
  "октября",
  "ноября",
  "декабря",
];

function pluralRaz(n) {
  const nAbs = Math.abs(Math.trunc(Number(n) || 0));
  if (nAbs % 100 >= 11 && nAbs % 100 <= 14) return "раз";
  if ([2, 3, 4].includes(nAbs % 10)) return "раза";
  return "раз";
}

function formatHumanDate(dateStr) {
  if (!dateStr || typeof dateStr !== "string") return "";
  const parts = dateStr.trim().split("-");
  if (parts.length !== 3) return "";
  const m = Number.parseInt(parts[1], 10);
  const d = Number.parseInt(parts[2], 10);
  if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
    return `, ${d} ${MONTHS_GEN[m]}`;
  }
  return "";
}

function calculateMinutesOff(slots) {
  let total = 0;
  for (const s of Array.isArray(slots) ? slots : []) {
    const sm = slotHhmmToMin(s?.start);
    const em = slotHhmmToMin(s?.end);
    if (sm !== null && em !== null && em > sm) total += em - sm;
  }
  return total;
}

export function evaluateStationRunway(station, batteryWh, minReservePct, dtek, nowDate = new Date()) {
  if (!station || typeof station !== "object") {
    return { est_remain_min: null, min_until_on: null, end_hhmm: null, verdict: "", status: "none" };
  }
  const nowMs = nowDate.getTime();
  let estRemainMin = null;
  if (station.remain_minutes !== null && station.remain_minutes !== undefined) {
    const ri = Math.round(Number(station.remain_minutes));
    if (Number.isFinite(ri) && ri > 0 && ri < 5940) estRemainMin = ri;
  }
  if (estRemainMin === null) {
    const soc = station.soc;
    const wOut = station.watts_out;
    if (soc !== null && soc !== undefined && wOut !== null && wOut !== undefined && Number(wOut) > 5) {
      const usableWh = Number(batteryWh) * Math.max(0, (Number(soc) - Number(minReservePct)) / 100) * 0.9;
      estRemainMin = Math.max(1, Math.round((usableWh / Number(wOut)) * 60));
    }
  }

  let endMs = null;
  let endHhmm = null;
  if (dtek && typeof dtek === "object") {
    const pToday = getKyivParts(nowDate);
    const pTmrw = getKyivParts(new Date(nowMs + 86400000));
    const todayStr = dtek.date_today || `${pToday.year}-${pToday.month}-${pToday.day}`;
    const tmrwStr = dtek.date_tomorrow || `${pTmrw.year}-${pTmrw.month}-${pTmrw.day}`;
    for (const [dStr, key] of [
      [todayStr, "schedule_today"],
      [tmrwStr, "schedule_tomorrow"],
    ]) {
      for (const slot of dtek[key] || []) {
        const sMs = parseKyivSlotEpochMs(dStr, slot.start);
        let eMs = parseKyivSlotEpochMs(dStr, slot.end);
        if (sMs === null || eMs === null) continue;
        if (eMs <= sMs) eMs += 86400000;
        if (sMs - 15 * 60000 <= nowMs && nowMs < eMs) {
          endMs = eMs;
          endHhmm = slot.end;
          break;
        }
      }
      if (endMs !== null) break;
    }
  }

  let minUntilOn = null;
  let verdict = "";
  let status = "none";
  if (estRemainMin !== null && endMs !== null && endHhmm) {
    minUntilOn = Math.max(1, Math.round((endMs - nowMs) / 60000));
    if (estRemainMin >= minUntilOn + 20) {
      verdict = `✅ хватит до включения в ${endHhmm}`;
      status = "ok";
    } else if (estRemainMin >= minUntilOn - 15) {
      verdict = `🟡 впритык до ${endHhmm}`;
      status = "tight";
    } else {
      const depP = getKyivParts(new Date(nowMs + estRemainMin * 60000));
      verdict = `⚠️ сядет раньше ${endHhmm} (~в ${depP.hour}:${depP.minute})`;
      status = "short";
    }
  }

  return {
    est_remain_min: estRemainMin,
    min_until_on: minUntilOn,
    end_hhmm: endHhmm,
    verdict,
    status,
  };
}

export function formatEcoflowLine(eco, includeVoltage = false, effectiveGrid = null, dtek = null, nowDate = new Date()) {
  if (!eco) return "";
  const gs = eco.grid_status;
  if (gs === "offline") {
    return "📡 <b>EcoFlow:</b> нет связи с облаком";
  }
  const socStr = eco.soc !== null && eco.soc !== undefined ? `${eco.soc}%` : "?%";
  const wIn = eco.watts_in;
  const rem = eco.remain_minutes;
  const acOn = eco.ac_enabled;
  const effGs = gs === "unknown" && (effectiveGrid === "on" || effectiveGrid === "off") ? effectiveGrid : gs;

  if (effGs === "off") {
    const head = `🔋 <b>EcoFlow: ${socStr}</b> · от батареи`;
    const rw = evaluateStationRunway(eco, 768, 25, dtek, nowDate);
    const sub = [];
    if (rw.est_remain_min !== null) sub.push(`хватит на ~${formatDurationMinutes(rw.est_remain_min)}`);
    if (rw.verdict) sub.push(rw.verdict);
    return sub.length > 0 ? `${head}\n${sub.join("\n")}` : head;
  }
  if (effGs === "unknown") {
    return `🔋 <b>EcoFlow: ${socStr}</b> · в ожидании`;
  }
  if (wIn !== null && wIn !== undefined && wIn > 5 && (eco.soc === null || eco.soc === undefined || Number(eco.soc) < 99)) {
    const remTail = rem !== null && rem !== undefined ? ` (~${formatDurationMinutes(rem)})` : "";
    return `🔋 <b>EcoFlow: ${socStr}</b> · заряжается${remTail}`;
  }
  const acTail = acOn !== null && acOn !== undefined && Number(acOn) === 1 ? " · розетки 220В вкл" : "";
  return `🔋 <b>EcoFlow: ${socStr}</b> · от сети${acTail}`;
}

export function formatOukitelLine(ouk, includeVoltage = false, effectiveGrid = null, dtek = null, nowDate = new Date()) {
  if (!ouk) return "";
  const gs = ouk.grid_status;
  if (gs === "offline") {
    return "📡 <b>OUKITEL:</b> нет связи с облаком";
  }
  const socStr = ouk.soc !== null && ouk.soc !== undefined ? `${ouk.soc}%` : "?%";
  const wIn = ouk.watts_in;
  const rem = ouk.remain_minutes;
  const acOn = ouk.ac_enabled;
  const effGs = gs === "unknown" && (effectiveGrid === "on" || effectiveGrid === "off") ? effectiveGrid : gs;
  const staleLine =
    ouk.is_stale && ouk.telemetry_age_sec
      ? `обновлено ~${Math.max(1, Math.round(Number(ouk.telemetry_age_sec) / 60))} мин назад`
      : "";

  if (effGs === "off") {
    const head = `🔋 <b>OUKITEL: ${socStr}</b> · от батареи`;
    const rw = evaluateStationRunway(ouk, 1536, 10, dtek, nowDate);
    const sub = [];
    if (rw.est_remain_min !== null) sub.push(`хватит на ~${formatDurationMinutes(rw.est_remain_min)}`);
    if (rw.verdict) sub.push(rw.verdict);
    if (staleLine) sub.push(staleLine);
    return sub.length > 0 ? `${head}\n${sub.join("\n")}` : head;
  }
  if (gs === "unknown" && effGs !== "on") {
    const head = `🔋 <b>OUKITEL: ${socStr}</b> · в ожидании`;
    return staleLine ? `${head}\n${staleLine}` : head;
  }
  if (effGs === "on" && wIn !== null && wIn !== undefined && wIn > 5 && (ouk.soc === null || ouk.soc === undefined || Number(ouk.soc) < 99)) {
    const remTail = rem !== null && rem !== undefined ? ` (~${formatDurationMinutes(rem)})` : "";
    const head = `🔋 <b>OUKITEL: ${socStr}</b> · заряжается${remTail}`;
    return staleLine ? `${head}\n${staleLine}` : head;
  }
  const acTail = acOn !== null && acOn !== undefined && Number(acOn) === 1 ? " · розетки 220В вкл" : "";
  const head = `🔋 <b>OUKITEL: ${socStr}</b> · от сети${acTail}`;
  return staleLine ? `${head}\n${staleLine}` : head;
}

function pickPrimaryStation(eco, ouk) {
  if (eco && (eco.grid_status === "on" || eco.grid_status === "off")) return eco;
  if (ouk && (ouk.grid_status === "on" || ouk.grid_status === "off")) return ouk;
  if (eco && eco.grid_status !== "offline") return eco;
  if (ouk && ouk.grid_status !== "offline") return ouk;
  return eco || ouk || null;
}

function slotHhmmToMin(hhmm) {
  const s = String(hhmm || "").trim();
  if (s === "24:00") return 1440;
  const parts = s.split(":");
  if (parts.length !== 2) return null;
  const h = Number.parseInt(parts[0], 10);
  const m = Number.parseInt(parts[1], 10);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return Math.max(0, Math.min(1440, h * 60 + m));
}

export function formatDayVisualSchedule(
  icon,
  dayTitle,
  dateStr,
  slots,
  nowHour = null,
  nowMinute = 0,
  nextTomorrowStart = null
) {
  const slotList = Array.isArray(slots) ? slots : [];
  const humanDate = formatHumanDate(dateStr);
  const headerLine = `${icon} <b>${dayTitle}${humanDate}</b>`;
  const curMin = nowHour !== null && nowHour !== undefined ? nowHour * 60 + Number(nowMinute || 0) : null;

  if (slotList.length === 0) {
    if (curMin !== null && nextTomorrowStart) {
      return [
        headerLine,
        `<blockquote>✨ На сегодня отключений не планируется\nСледующее — завтра в <b>${nextTomorrowStart}</b></blockquote>`,
      ];
    }
    if (curMin !== null) {
      return [headerLine, "<blockquote>✨ На сегодня отключений не планируется</blockquote>"];
    }
    return [headerLine, "<blockquote>✨ По графику весь день со светом</blockquote>"];
  }

  const activeOrFuture = [];
  for (const s of slotList) {
    const em = slotHhmmToMin(s?.end || "");
    if (curMin !== null && em !== null && curMin >= em) {
      continue;
    }
    activeOrFuture.push(s);
  }

  if (curMin !== null && activeOrFuture.length === 0) {
    if (nextTomorrowStart) {
      return [
        headerLine,
        `<blockquote>✨ На сегодня отключений не планируется\nСледующее — завтра в <b>${nextTomorrowStart}</b></blockquote>`,
      ];
    }
    return [headerLine, "<blockquote>✨ На сегодня отключений не планируется</blockquote>"];
  }

  const renderList = curMin !== null ? activeOrFuture : slotList;
  const remOffMin = calculateMinutesOff(renderList);
  const remStr = formatDurationMinutes(remOffMin);
  const hadPassed = renderList.length < slotList.length;
  const titlePrefix = hadPassed
    ? `До конца дня (ещё <b>${remStr}</b>):`
    : `Отключения (всего <b>${remStr}</b>):`;

  const cardLines = [titlePrefix];
  for (const s of renderList) {
    const st = s?.start || "";
    const en = s?.end || "";
    const sm = slotHhmmToMin(st);
    const em = slotHhmmToMin(en);
    const durStr = sm !== null && em !== null && em > sm ? formatDurationMinutes(Math.max(1, em - sm)) : "";
    if (curMin !== null && sm !== null && em !== null && sm <= curMin && curMin < em) {
      const tail = durStr ? ` · <i>${durStr} (сейчас)</i>` : " · <i>сейчас</i>";
      cardLines.push(`• 🔴 <b>${st}–${en}</b>${tail}`);
    } else {
      const tail = durStr ? ` · <i>на ${durStr}</i>` : "";
      cardLines.push(`• <b>${st}–${en}</b>${tail}`);
    }
  }

  return [headerLine, `<blockquote>${cardLines.join("\n")}</blockquote>`];
}

export function formatDtekBlock(dtek, includeSchedule = true, nowDate = new Date(), compactOnHeader = false) {
  if (!dtek) return ["⚡ <b>ДТЭК:</b> нет данных"];
  const kp = getKyivParts(nowDate);
  const hourNum = kp.hourNum;
  const minNum = Number(kp.minute);
  const status = dtek.status || "dtek_unavailable";
  const queueRu = translateDtekText(dtek.queue);
  const queueSuffix = queueRu ? ` (${queueRu})` : "";
  const isCached = Boolean(dtek.is_cached_fallback);
  const isMirror = dtek.source === "mirror";

  if (status === "dtek_unavailable") {
    const lines = [`⚡ <b>ДТЭК:</b> сайт временно недоступен (данные из кэша)${queueSuffix}`];
    if (includeSchedule) {
      const todaySlots = dtek.schedule_today || [];
      lines.push(
        "",
        ...formatDayVisualSchedule("📅", "Сегодня (кэш)", dtek.date_today, todaySlots, hourNum, minNum)
      );
    }
    return lines;
  }

  const srcNote = isMirror
    ? " <i>(резервное зеркало)</i>"
    : isCached
      ? " <i>(кэш)</i>"
      : "";
  const statusLabel = status === "on" && compactOnHeader ? "по графику" : statusToRu(status);
  const lines = [`⚡ <b>ДТЭК:</b> ${statusLabel}${queueSuffix}${srcNote}`];
  const reason = translateDtekText(dtek.reason_ua);
  if (reason && reason.toLowerCase() !== statusToRu(status).toLowerCase()) {
    lines.push(`📝 <b>Детали:</b> ${reason}`);
  }

  const startT = dtek.start_time;
  const estEnd = dtek.end_time;
  if (status !== "on") {
    if (startT && estEnd) {
      lines.push(`🕒 <b>Интервал:</b> ${startT} – ${estEnd}`);
    } else if (estEnd) {
      lines.push(`🕒 <b>Ожидаемое включение:</b> ${estEnd}`);
    }
  }

  if (includeSchedule) {
    const todaySlots = dtek.schedule_today || [];
    const tomorrowSlots = Array.isArray(dtek.schedule_tomorrow) ? dtek.schedule_tomorrow : [];
    const nextTmrwStart = tomorrowSlots.length > 0 ? tomorrowSlots[0]?.start || null : null;
    lines.push(
      "",
      ...formatDayVisualSchedule("📅", "Сегодня", dtek.date_today, todaySlots, hourNum, minNum, nextTmrwStart)
    );
    if (tomorrowSlots.length > 0) {
      lines.push(
        "",
        ...formatDayVisualSchedule("🗓", "Завтра", dtek.date_tomorrow, tomorrowSlots, null, 0)
      );
    }
  }
  return lines;
}

function portToggleLabel(title, stateVal) {
  if (stateVal === 1) return `🟢 ${title}: ВКЛ (выкл?)`;
  if (stateVal === 0) return `⭕ ${title}: ВЫКЛ (вкл?)`;
  return `🔌 ${title}: вкл/выкл`;
}

function acTimerLabel(title, offAt, nowSec) {
  if (offAt !== null && offAt !== undefined) {
    const exp = Number(offAt);
    if (Number.isFinite(exp) && exp > nowSec) {
      return `⏱ Таймер розеток ${title}: выкл в ${formatKyivHHMM(exp)} (отмена)`;
    }
  }
  return `⏱ Таймер 120 минут для розеток ${title}`;
}

export function buildDashboardKeyboard(cfg, state = null, nowDate = new Date()) {
  const richieRow = [
    { text: buildRichieButtonLabel(state, nowDate), callback_data: "cb:richie_panel" },
  ];
  if (cfg.telegramMiniappUrl) {
    return {
      inline_keyboard: [
        [{ text: "🎛 Открыть пульт", url: cfg.telegramMiniappUrl }],
        [
          { text: "🔄 Обновить", callback_data: "cb:refresh_stations" },
          { text: "📅 График ДТЭК", callback_data: "cb:refresh_dtek" },
        ],
        richieRow,
      ],
    };
  }
  const st = state && typeof state === "object" ? state : {};
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const rows = [
    [
      {
        text: cfg.mode === "HYBRID" ? "🔄 Обновить заряд" : "🔄 Обновить статус",
        callback_data: "cb:refresh_stations",
      },
      { text: "📅 Свежий график ДТЭК", callback_data: "cb:refresh_dtek" },
    ],
  ];

  if (cfg.oukitelActive) {
    const oukSt = st.oukitel && typeof st.oukitel === "object" ? st.oukitel : {};
    const oukAc = oukSt.ac_enabled;
    const oukDc = oukSt.dc_enabled;
    const oukLim = oukSt.ac_chg_limit;
    const oukNight = Boolean(oukSt.night_ac_off);
    const oukTimer = oukSt.ac_timer_off_at;
    rows.push([{ text: portToggleLabel("Розетки Oukitel", oukAc), callback_data: "cb:ouk_ac_ask" }]);
    rows.push([{ text: acTimerLabel("Oukitel", oukTimer, nowSec), callback_data: "cb:ouk_ac_timer" }]);
    rows.push([{ text: portToggleLabel("USB / 12В Oukitel", oukDc), callback_data: "cb:ouk_dc_ask" }]);
    rows.push([
      { text: `${oukLim === 25 ? "✓ " : ""}🌙 Заряд 25%`, callback_data: "cb:ouk_chg_25" },
      { text: `${oukLim === 60 ? "✓ " : ""}⚖️ Заряд 60%`, callback_data: "cb:ouk_chg_60" },
      { text: `${oukLim === 100 ? "✓ " : ""}⚡ Заряд 100%`, callback_data: "cb:ouk_chg_100" },
    ]);
    rows.push([
      {
        text: oukNight
          ? "✅ Ночь Oukitel (220В выкл 00–09): ВКЛ"
          : "🌙 Ночь Oukitel (220В выкл 00–09): ВЫКЛ",
        callback_data: "cb:ouk_night_ac",
      },
    ]);
  }

  if (cfg.ecoflowActive) {
    const ecoCtrl = st.ecoflow?.auto_ctrl && typeof st.ecoflow.auto_ctrl === "object" ? st.ecoflow.auto_ctrl : {};
    const ecoAc = ecoCtrl.ac_enabled;
    const ecoWatts = ecoCtrl.ac_chg_watts;
    const ecoNight = Boolean(ecoCtrl.night_ac_off);
    const ecoTimer = ecoCtrl.ac_timer_off_at;
    rows.push([{ text: portToggleLabel("Розетки EcoFlow", ecoAc), callback_data: "cb:ef_ac_ask" }]);
    rows.push([{ text: acTimerLabel("EcoFlow", ecoTimer, nowSec), callback_data: "cb:ef_ac_timer" }]);
    rows.push([
      {
        text: `${ecoWatts === cfg.ecoflowQuietWatts ? "✓ " : ""}🌙 EF ${cfg.ecoflowQuietWatts}Вт`,
        callback_data: "cb:ef_quiet",
      },
      {
        text: `${ecoWatts === 500 ? "✓ " : ""}⚖️ EF 500Вт`,
        callback_data: "cb:ef_med",
      },
      {
        text: `${ecoWatts === cfg.ecoflowTurboWatts ? "✓ " : ""}⚡ EF ${cfg.ecoflowTurboWatts}Вт`,
        callback_data: "cb:ef_turbo",
      },
    ]);
    rows.push([
      {
        text: ecoNight
          ? "✅ Ночь EcoFlow (220В выкл 00–09): ВКЛ"
          : "🌙 Ночь EcoFlow (220В выкл 00–09): ВЫКЛ",
        callback_data: "cb:ef_night_ac",
      },
    ]);
  }

  if (cfg.hasAutoControl) {
    const ecoMode = Boolean(st.economy_mode);
    const paused = Boolean(st.auto_control_paused);
    rows.push([
      {
        text: ecoMode ? "✅ Экономия (заряд 23–06): ВКЛ" : "💸 Экономия (заряд 23–06): ВЫКЛ",
        callback_data: "cb:toggle_economy",
      },
    ]);
    rows.push([
      {
        text: paused ? "⏸ Авто-режим: НА ПАУЗЕ" : "🤖 Авто-режим: ВКЛ",
        callback_data: "cb:toggle_auto",
      },
    ]);
  }

  rows.push(richieRow);

  return { inline_keyboard: rows };
}

export function buildConfirmAcKeyboard(target, currentState = null, port = "ac") {
  const isDc = port === "dc";
  let yesText = isDc ? "✅ Да, переключить USB / 12В" : "✅ Да, переключить 220В";
  if (currentState === 1) {
    yesText = isDc ? "✅ Да, ВЫКЛЮЧИТЬ USB / 12В" : "✅ Да, ВЫКЛЮЧИТЬ розетки";
  } else if (currentState === 0) {
    yesText = isDc ? "✅ Да, ВКЛЮЧИТЬ USB / 12В" : "✅ Да, ВКЛЮЧИТЬ розетки";
  }
  return {
    inline_keyboard: [
      [
        { text: yesText, callback_data: `cb:${target}_${port}_confirm` },
        { text: "❌ Отмена", callback_data: "cb:cancel" },
      ],
    ],
  };
}

export function parseKyivSlotEpochMs(dateStr, hhmm) {
  const [y, mo, d] = String(dateStr || "").split("-").map(Number);
  if (!y || !mo || !d) return null;
  const is24 = String(hhmm || "").trim() === "24:00";
  const [h, mi] = is24 ? [0, 0] : String(hhmm || "").split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(mi)) return null;
  const approxUtc = Date.UTC(y, mo - 1, is24 ? d + 1 : d, h, mi);
  const kp = getKyivParts(new Date(approxUtc));
  let diffMin = (kp.hourNum - h) * 60 + (Number(kp.minute) - mi);
  if (diffMin < -720) diffMin += 1440;
  else if (diffMin > 720) diffMin -= 1440;
  return approxUtc - diffMin * 60000;
}

export function formatDtekCountdown(dtek, nowDate = new Date()) {
  if (!dtek || typeof dtek !== "object") return "";
  const nowMs = nowDate.getTime();
  const pToday = getKyivParts(nowDate);
  const pTmrw = getKyivParts(new Date(nowMs + 86400000));
  const todayStr = dtek.date_today || `${pToday.year}-${pToday.month}-${pToday.day}`;
  const tmrwStr = dtek.date_tomorrow || `${pTmrw.year}-${pTmrw.month}-${pTmrw.day}`;

  let nextStart = null;
  for (const [dStr, key] of [
    [todayStr, "schedule_today"],
    [tmrwStr, "schedule_tomorrow"],
  ]) {
    const isTmrw = dStr === tmrwStr;
    for (const slot of dtek[key] || []) {
      const sMs = parseKyivSlotEpochMs(dStr, slot.start);
      let eMs = parseKyivSlotEpochMs(dStr, slot.end);
      if (sMs === null || eMs === null) continue;
      if (eMs <= sMs) eMs += 86400000;
      if (sMs <= nowMs && nowMs < eMs) {
        const rem = Math.max(1, Math.round((eMs - nowMs) / 60000));
        return `⏳ <b>Включение по графику:</b> через ~${formatDurationMinutes(rem)} (в ${slot.end})`;
      }
      if (sMs > nowMs && (!nextStart || sMs < nextStart.ms)) {
        nextStart = { ms: sMs, start: slot.start, isTmrw };
      }
    }
  }
  if (nextStart) {
    const rem = Math.max(1, Math.round((nextStart.ms - nowMs) / 60000));
    const whenLbl = nextStart.isTmrw ? `завтра в ${nextStart.start}` : `в ${nextStart.start}`;
    return `⏳ <b>До отключения по графику:</b> ${formatDurationMinutes(rem)} (${whenLbl})`;
  }
  return "";
}

function formatControlStatusLines(state, nowDate = new Date()) {
  if (!state || typeof state !== "object") return [];
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const { hourNum } = getKyivParts(nowDate);
  const lines = [];
  if (state.auto_control_paused) {
    lines.push("⏸ <b>Авто-режим на паузе</b>");
  }
  if (state.economy_mode) {
    const inNight = hourNum >= 23 || hourNum < 6;
    const phase = inNight ? "ночная зарядка" : "днём зарядка на паузе";
    lines.push(`💸 <b>Режим экономии:</b> ${phase}`);
  }
  const nightStations = [];
  if (state.oukitel?.night_ac_off) nightStations.push("Oukitel");
  if (state.ecoflow?.auto_ctrl?.night_ac_off) nightStations.push("EcoFlow");
  if (nightStations.length > 0) {
    lines.push(`🌙 <b>Ночное откл. розеток:</b> ${nightStations.join(", ")}`);
  }
  for (const [label, rawExp] of [
    ["Oukitel", state.oukitel?.ac_timer_off_at],
    ["EcoFlow", state.ecoflow?.auto_ctrl?.ac_timer_off_at],
  ]) {
    if (rawExp !== null && rawExp !== undefined) {
      const exp = Number(rawExp);
      if (Number.isFinite(exp) && exp > nowSec) {
        lines.push(`⏱ <b>Таймер розеток ${label}:</b> выкл в ${formatKyivHHMM(exp)}`);
      }
    }
  }
  const ov = state.manual_override;
  if (ov && typeof ov === "object" && ov.expires_at !== null && ov.expires_at !== undefined) {
    const exp = Number(ov.expires_at);
    if (Number.isFinite(exp) && exp > nowSec) {
      const until = formatKyivHHMM(exp);
      const suffix = ov.watts ? ` (${ov.watts} Вт)` : ov.pct !== undefined && ov.pct !== null ? ` (${ov.pct}%)` : "";
      lines.push(`🖐 <b>Ручная зарядка до ${until}</b>${suffix}`);
    }
  }
  const stats = state.stats;
  if (stats && typeof stats === "object") {
    const tCnt = Number(stats.outages_count || 0);
    let tMin = Number(stats.outage_minutes || 0);
    if (state.effective_grid_status === "off" && state.effective_outage_started_ts) {
      tMin += Math.max(0, Math.round((nowSec - Number(state.effective_outage_started_ts)) / 60));
    } else {
      for (const sObj of [state.ecoflow, state.oukitel]) {
        if (sObj?.grid_status === "off" && sObj?.outage_started_ts) {
          tMin += Math.max(0, Math.round((nowSec - Number(sObj.outage_started_ts)) / 60));
          break;
        }
      }
    }
    const yCnt = Number(stats.yesterday_count || 0);
    const yMin = Number(stats.yesterday_minutes || 0);
    const statLines = [];
    if (tCnt > 0 || tMin > 0) {
      statLines.push(`• Сегодня — <b>${tCnt} ${pluralRaz(tCnt)}</b> (${formatDurationMinutes(tMin)})`);
    } else if (stats.date && (yCnt > 0 || yMin > 0)) {
      statLines.push("• Сегодня — без отключений");
    }
    if (yCnt > 0 || yMin > 0) {
      statLines.push(`• Вчера — <b>${yCnt} ${pluralRaz(yCnt)}</b> (${formatDurationMinutes(yMin)})`);
    }
    if (statLines.length > 0) {
      lines.push("📊 <b>Фактически отключали:</b>", ...statLines);
    }
  }
  return lines;
}

export function buildPinnedDashboard(cfg, dtek, eco, state = null, nowDate = new Date(), ouk = null) {
  const dtekStatus = dtek?.status || "dtek_unavailable";
  const suppressOff = isDtekOffSuppressed(state, dtek, nowDate);
  const effGrid = resolveEffectiveGrid(cfg.mode, dtek, eco, ouk, suppressOff);
  const voltageAnomaly = Boolean(state?.ecoflow?.voltage_anomaly);

  let header;
  if (cfg.mode === "HYBRID" && (effGrid === "on" || effGrid === "off")) {
    if (effGrid === "off") {
      header = "🔴 <b>Света нет</b>";
    } else if (voltageAnomaly) {
      header = "⚡ <b>Свет есть (опасное напряжение!)</b>";
    } else if (dtekStatus === "emergency") {
      header = "⚠️ <b>Экстренные отключения (пока со светом)</b>";
    } else {
      header = "🟢 <b>Свет есть</b>";
    }
  } else if (dtekStatus === "emergency") {
    header = "⚠️ <b>Экстренное / аварийное отключение</b>";
  } else if (
    dtekStatus === "stabilization" ||
    dtekStatus === "planned" ||
    dtekStatus === "outage"
  ) {
    header = "🔴 <b>Света нет (по данным ДТЭК)</b>";
  } else if (dtekStatus === "on") {
    header = "🟢 <b>Свет есть (по данным ДТЭК)</b>";
  } else {
    header = "🟡 <b>Сайт ДТЭК временно недоступен</b>";
  }

  const lines = [header];
  const countdown = formatDtekCountdown(dtek, nowDate);
  if (countdown) lines.push(countdown);
  lines.push("", ...formatDtekBlock(dtek, true, nowDate, true));

  if (dtek && (!dtek.schedule_tomorrow || dtek.schedule_tomorrow.length === 0) && dtekStatus !== "dtek_unavailable") {
    lines.push("", "🗓 <b>Завтра:</b> график ещё не опубликовали");
  }

  const stationLines = [];
  if (cfg.ecoflowActive && eco) {
    const line = formatEcoflowLine(eco, false, effGrid, dtek, nowDate);
    if (line) stationLines.push(line);
  }
  if (cfg.oukitelActive && ouk) {
    const line = formatOukitelLine(ouk, false, effGrid, dtek, nowDate);
    if (line) stationLines.push(line);
  }
  if (stationLines.length > 0) {
    lines.push("", "⚡ <b>Станции</b>", `<blockquote>${stationLines.join("\n\n")}</blockquote>`);
  }

  const ctrlLines = formatControlStatusLines(state, nowDate);
  if (ctrlLines.length > 0) {
    lines.push("", ...ctrlLines);
  }

  const kpStamp = getKyivParts(nowDate);
  lines.push("", `🕒 <i>Обновлено: ${kpStamp.day}.${kpStamp.month} в ${kpStamp.hour}:${kpStamp.minute}</i>`);
  return lines.join("\n");
}

export function determineChatTitle(cfg, dtek, eco, voltageAnomaly = false, ouk = null, suppressDtekOff = false) {
  const dtekStatus = dtek?.status || "dtek_unavailable";
  const primary = pickPrimaryStation(eco, ouk);
  const effGrid = resolveEffectiveGrid(cfg.mode, dtek, eco, ouk, suppressDtekOff);
  const activeStations = [eco, ouk].filter(Boolean);
  const allOffline = activeStations.length > 0 && activeStations.every((s) => s.grid_status === "offline");

  if (cfg.mode === "HYBRID" && primary && (allOffline || effGrid === "on" || effGrid === "off")) {
    const soc = primary.soc;
    let socStr;
    if (eco && ouk && !(eco.grid_status === "offline" && ouk.grid_status === "offline")) {
      const ecoSocS = eco.soc !== null && eco.soc !== undefined ? `${eco.soc}%` : "?%";
      const oukSocS = ouk.soc !== null && ouk.soc !== undefined ? `${ouk.soc}%` : "?%";
      socStr = `${ecoSocS}/${oukSocS}`;
    } else {
      socStr = soc !== null && soc !== undefined ? `${soc}%` : "?%";
    }

    const dynamicSoc = activeStations.some(
      (s) => s.grid_status === "off" || effGrid === "off" || (s.grid_status === "on" && (s.watts_in ?? 0) > 5)
    );

    if (allOffline) return { title: `📡 Нет связи | ${socStr}`, statusKey: "offline", soc, dynamicSoc: false };
    if (effGrid === "on" && voltageAnomaly) return { title: `⚡ Напряжение! | ${socStr}`, statusKey: "voltage", soc, dynamicSoc };
    if (dtekStatus === "emergency" && effGrid === "on") return { title: `⚠️ Авария | ${socStr}`, statusKey: "emergency", soc, dynamicSoc };
    if (effGrid === "off") return { title: `🔴 Свет | ${socStr}`, statusKey: "off", soc, dynamicSoc: true };
    return { title: `🟢 Свет | ${socStr}`, statusKey: "on", soc, dynamicSoc };
  }

  if (dtekStatus === "emergency") return { title: "⚠️ Экстренные (ДТЭК)", statusKey: "emergency", soc: null, dynamicSoc: false };
  if (dtekStatus === "stabilization" || dtekStatus === "planned" || dtekStatus === "outage") {
    return { title: "🔴 Нет света (ДТЭК)", statusKey: "off", soc: null, dynamicSoc: false };
  }
  if (dtekStatus === "on") return { title: "🟢 Свет (ДТЭК)", statusKey: "on", soc: null, dynamicSoc: false };
  return { title: "🟡 ДТЭК недоступен", statusKey: "unavailable", soc: null, dynamicSoc: false };
}

export function buildStatusMessage(cfg, dtek, eco, state = null, nowDate = new Date(), ouk = null) {
  const effGrid = resolveEffectiveGrid(cfg.mode, dtek, eco, ouk, isDtekOffSuppressed(state, dtek, nowDate));
  const lines = ["📊 <b>Текущий статус</b>"];
  const countdown = formatDtekCountdown(dtek, nowDate);
  if (countdown) lines.push(countdown);
  lines.push("");
  lines.push(...formatDtekBlock(dtek, false));
  if (cfg.ecoflowActive) {
    lines.push("", formatEcoflowLine(eco, false, effGrid, dtek, nowDate) || "🔋 <b>EcoFlow:</b> нет данных");
  }
  if (cfg.oukitelActive) {
    lines.push("", formatOukitelLine(ouk, false, effGrid, dtek, nowDate) || "🔋 <b>OUKITEL:</b> нет данных");
  }
  const ctrlLines = formatControlStatusLines(state, nowDate);
  if (ctrlLines.length > 0) {
    lines.push("", ...ctrlLines);
  }
  return lines.join("\n");
}

export function buildDiagMessage(cfg, state, timings, ecoData, oukData, nowDate = new Date()) {
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const dtek = state?.dtek_cache || null;
  const dtekAgeMin =
    state?.last_dtek_check_ts
      ? Math.max(0, Math.round((nowSec - Number(state.last_dtek_check_ts)) / 60))
      : null;

  const lines = [
    "🛠 <b>Диагностика системы</b>",
    "",
    `• <b>Режим:</b> ${cfg.mode} · Авто: ${state?.auto_control_paused ? "ПАУЗА" : "ВКЛ"} · Экономия: ${state?.economy_mode ? "ВКЛ" : "ВЫКЛ"}`,
    `• <b>Хранилище Gist:</b> OK (${timings.gistMs} мс)`,
  ];

  if (cfg.oukitelActive) {
    if (oukData?.api_ok && oukData.grid_status !== "offline") {
      const ttlMin =
        state?.oukitel?.token_expires_at
          ? Math.max(0, Math.round((Number(state.oukitel.token_expires_at) - nowSec) / 60))
          : null;
      const tempPart = oukData.temp_c !== null && oukData.temp_c !== undefined ? ` · 🌡 ${oukData.temp_c}°C` : "";
      const tokPart = ttlMin !== null ? ` · токен ~${formatDurationMinutes(ttlMin)}` : "";
      lines.push(`• <b>OUKITEL Cloud:</b> онлайн (${timings.oukMs} мс)${tempPart}${tokPart}`);
    } else {
      lines.push(`• <b>OUKITEL Cloud:</b> нет связи (${timings.oukMs} мс)`);
    }
  } else {
    lines.push("• <b>OUKITEL Cloud:</b> не настроена");
  }

  if (cfg.ecoflowActive) {
    if (ecoData?.api_ok && ecoData.grid_status !== "offline") {
      const tempPart = ecoData.temp_c !== null && ecoData.temp_c !== undefined ? ` · 🌡 ${ecoData.temp_c}°C` : "";
      lines.push(`• <b>EcoFlow Cloud:</b> онлайн (${timings.ecoMs} мс)${tempPart}`);
    } else {
      lines.push(`• <b>EcoFlow Cloud:</b> нет связи (${timings.ecoMs} мс)`);
    }
  } else {
    lines.push("• <b>EcoFlow Cloud:</b> ожидает API-ключей (Zero-Touch)");
  }

  const ageStr = dtekAgeMin !== null ? `${formatDurationMinutes(dtekAgeMin)} назад` : "нет данных";
  const srcStr = dtek?.source === "mirror" ? "зеркало" : dtek ? "офиц. сайт" : "—";
  const qStr = translateDtekText(dtek?.queue) || "—";
  const tgPost = state?.last_dtek_tg_post_id ? `#${state.last_dtek_tg_post_id}` : "—";
  lines.push(`• <b>Кэш ДТЭК:</b> ${ageStr} (${srcStr} · ${qStr})`);
  lines.push(`• <b>Монитор @dtek_ua:</b> пост ${tgPost}`);

  return lines.join("\n");
}

export function buildScheduleMessage(dtek, nowDate = new Date()) {
  if (!dtek) return "⚡ <b>ДТЭК:</b> график ещё не загружен в кэш.";
  const kp = getKyivParts(nowDate);
  const queueRu = translateDtekText(dtek.queue);
  const queueStr = queueRu ? ` (${queueRu})` : "";
  const todaySlots = dtek.schedule_today || [];
  const tmrwSlots = dtek.schedule_tomorrow || [];
  const lines = [
    `📅 <b>График ДТЭК${queueStr}</b>`,
    "",
    ...formatDayVisualSchedule("📅", "Сегодня", dtek.date_today, todaySlots, kp.hourNum, Number(kp.minute)),
  ];
  if (tmrwSlots.length > 0) {
    lines.push(
      "",
      ...formatDayVisualSchedule("🗓", "Завтра", dtek.date_tomorrow, tmrwSlots, null, 0)
    );
  } else {
    lines.push("", "🗓 <b>Завтра:</b> график ещё не опубликовали");
  }
  return lines.join("\n");
}

export async function callTelegram(cfg, method, payload, fetchFn = fetch) {
  if (!cfg.telegramBotToken) {
    throw new Error("TELEGRAM_BOT_TOKEN is missing");
  }
  const url = `https://api.telegram.org/bot${cfg.telegramBotToken}/${method}`;
  const resp = await fetchFn(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data?.ok) {
    const desc = redactText(String(data?.description || `HTTP ${resp.status}`), cfg);
    const err = new Error(`Telegram ${method} failed (${data?.error_code || resp.status}): ${desc}`);
    err.errorCode = data?.error_code || resp.status;
    err.description = desc;
    throw err;
  }
  return data.result;
}

export async function sendMessage(cfg, chatId, htmlText, opts = {}, fetchFn = fetch) {
  const payload = {
    chat_id: chatId,
    text: htmlText,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    disable_notification:
      opts.disableNotification !== undefined ? Boolean(opts.disableNotification) : isQuietHoursKyiv(),
  };
  if (opts.replyMarkup) payload.reply_markup = opts.replyMarkup;
  if (opts.replyToMessageId) {
    payload.reply_to_message_id = opts.replyToMessageId;
    payload.allow_sending_without_reply = true;
  }
  return callTelegram(cfg, "sendMessage", payload, fetchFn);
}

export async function editMessageText(cfg, chatId, messageId, htmlText, opts = {}, fetchFn = fetch) {
  const payload = {
    chat_id: chatId,
    message_id: Number(messageId),
    text: htmlText,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  if (opts.replyMarkup) payload.reply_markup = opts.replyMarkup;
  try {
    return await callTelegram(cfg, "editMessageText", payload, fetchFn);
  } catch (err) {
    if (String(err?.description || "").toLowerCase().includes("message is not modified")) {
      return null;
    }
    throw err;
  }
}

export async function editMessageReplyMarkup(cfg, chatId, messageId, replyMarkup, fetchFn = fetch) {
  try {
    return await callTelegram(
      cfg,
      "editMessageReplyMarkup",
      {
        chat_id: chatId,
        message_id: Number(messageId),
        reply_markup: replyMarkup,
      },
      fetchFn
    );
  } catch (err) {
    if (String(err?.description || "").toLowerCase().includes("message is not modified")) {
      return null;
    }
    throw err;
  }
}

export async function answerCallbackQuery(cfg, callbackQueryId, text = "", showAlert = false, fetchFn = fetch) {
  try {
    return await callTelegram(
      cfg,
      "answerCallbackQuery",
      {
        callback_query_id: callbackQueryId,
        text: text ? String(text).slice(0, 200) : undefined,
        show_alert: Boolean(showAlert),
      },
      fetchFn
    );
  } catch {
    return null;
  }
}

export async function setChatTitle(cfg, chatId, title, fetchFn = fetch) {
  return callTelegram(cfg, "setChatTitle", { chat_id: chatId, title }, fetchFn);
}

export async function pinChatMessage(cfg, chatId, messageId, fetchFn = fetch) {
  return callTelegram(
    cfg,
    "pinChatMessage",
    { chat_id: chatId, message_id: Number(messageId), disable_notification: true },
    fetchFn
  );
}

export async function deleteMessage(cfg, chatId, messageId, fetchFn = fetch) {
  return callTelegram(
    cfg,
    "deleteMessage",
    { chat_id: chatId, message_id: Number(messageId) },
    fetchFn
  );
}

export async function safeDeleteMessage(cfg, chatId, messageId, fetchFn = fetch) {
  if (messageId === null || messageId === undefined) return false;
  try {
    await deleteMessage(cfg, chatId, messageId, fetchFn);
    return true;
  } catch (err) {
    console.warn(`[tg] deleteMessage(${messageId}) skipped: ${redactText(err?.message || "error", cfg)}`);
    return false;
  }
}

export async function runWithServiceCleanup(cfg, chatId, actions, fetchFn = fetch) {
  if (!Array.isArray(actions) || actions.length === 0) {
    return { ran: false, expectedCount: 0, deleted: [] };
  }

  let expectedCount = 0;
  for (const act of actions) {
    const ok = await act.run();
    if (ok) expectedCount += 1;
  }

  return { ran: true, expectedCount, m1: null, m2: null, deleted: [] };
}

export async function setMyCommands(cfg, commands = BOT_COMMANDS, scope = null, fetchFn = fetch) {
  const payload = { commands };
  if (scope) payload.scope = scope;
  return callTelegram(cfg, "setMyCommands", payload, fetchFn);
}
