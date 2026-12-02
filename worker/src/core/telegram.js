import { redactText } from "./config.js";

export const BOT_COMMANDS = [
  { command: "status", description: "Живой статус станций и ДТЭК" },
  { command: "schedule", description: "График ДТЭК на сегодня и завтра" },
  { command: "panel", description: "Обновить закреплённое табло" },
  { command: "turbo", description: "EcoFlow: зарядка Турбо 800 Вт" },
  { command: "quiet", description: "EcoFlow: тихая зарядка 250 Вт" },
];

function getKyivParts(date = new Date()) {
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

export function formatEcoflowLine(eco, includeVoltage = false) {
  if (!eco) return "";
  const gs = eco.grid_status;
  if (gs === "offline") {
    return "🔋 <b>EcoFlow:</b> нет связи с облаком";
  }
  const socStr = eco.soc !== null && eco.soc !== undefined ? `${eco.soc}%` : "?%";
  const parts = [`🔋 <b>EcoFlow:</b> ${socStr}`];
  const wIn = eco.watts_in;
  const wOut = eco.watts_out;
  const rem = eco.remain_minutes;
  const vol = eco.ac_in_vol_v;
  const freq = eco.ac_in_freq_hz;

  if (gs === "off") {
    if (wOut !== null && wOut !== undefined) parts.push(`нагрузка ${wOut} Вт`);
    if (rem !== null && rem !== undefined) parts.push(`хватит ~${formatDurationMinutes(rem)}`);
  } else {
    if (wIn !== null && wIn !== undefined && wIn > 5) parts.push(`зарядка ${wIn} Вт`);
    if (wOut !== null && wOut !== undefined) parts.push(`нагрузка ${wOut} Вт`);
    if (includeVoltage && vol !== null && vol !== undefined) {
      let vStr = `${Math.round(vol)} В`;
      if (freq !== null && freq !== undefined) {
        vStr += ` (${Number(freq).toFixed(1)} Гц)`;
      }
      parts.push(vStr);
    }
    if (rem !== null && rem !== undefined && (wIn ?? 0) > 5) {
      parts.push(`до цели ~${formatDurationMinutes(rem)}`);
    }
  }
  return parts.join(" · ");
}

export function formatOukitelLine(ouk, includeVoltage = false) {
  if (!ouk) return "";
  const gs = ouk.grid_status;
  if (gs === "offline") {
    return "🔋 <b>OUKITEL:</b> нет связи с облаком";
  }
  const socStr = ouk.soc !== null && ouk.soc !== undefined ? `${ouk.soc}%` : "?%";
  const parts = [`🔋 <b>OUKITEL:</b> ${socStr}`];
  const wIn = ouk.watts_in;
  const wOut = ouk.watts_out;
  const rem = ouk.remain_minutes;
  const vol = ouk.ac_in_vol_v;
  const freq = ouk.ac_in_freq_hz;

  if (gs === "off") {
    parts.push("АКБ");
    if (wOut !== null && wOut !== undefined) parts.push(`нагрузка ${wOut} Вт`);
    if (rem !== null && rem !== undefined) parts.push(`хватит ~${formatDurationMinutes(rem)}`);
  } else {
    if (includeVoltage && vol !== null && vol !== undefined) {
      let vStr = `${Math.round(vol)} В`;
      if (freq !== null && freq !== undefined) {
        vStr += ` (${Number(freq).toFixed(1)} Гц)`;
      }
      parts.push(vStr);
    } else {
      parts.push("сеть");
    }
    if (wIn !== null && wIn !== undefined && wIn > 5) parts.push(`вход ${wIn} Вт`);
    if (wOut !== null && wOut !== undefined) parts.push(`нагрузка ${wOut} Вт`);
    if (rem !== null && rem !== undefined && (wIn ?? 0) > 5) {
      parts.push(`до цели ~${formatDurationMinutes(rem)}`);
    }
  }
  return parts.join(" · ");
}

function pickPrimaryStation(eco, ouk) {
  if (eco && (eco.grid_status === "on" || eco.grid_status === "off")) return eco;
  if (ouk && (ouk.grid_status === "on" || ouk.grid_status === "off")) return ouk;
  return eco || ouk || null;
}

export function formatDtekBlock(dtek, includeSchedule = true) {
  if (!dtek) return ["⚡ <b>ДТЭК:</b> нет данных"];
  const status = dtek.status || "dtek_unavailable";
  const queueRu = translateDtekText(dtek.queue);
  const queueSuffix = queueRu ? ` (${queueRu})` : "";
  const isCached = Boolean(dtek.is_cached_fallback);
  const isMirror = dtek.source === "mirror";

  if (status === "dtek_unavailable") {
    const lines = [`⚡ <b>ДТЭК:</b> сайт временно недоступен (данные из кэша)${queueSuffix}`];
    if (includeSchedule) {
      const todaySlots = dtek.schedule_today || [];
      const hrs = calculateHoursOff(todaySlots).toFixed(1);
      lines.push(`📅 <b>Сегодня (кэш):</b> ${formatSlots(todaySlots)}`);
      lines.push(`⏱ <b>Без света сегодня:</b> ${hrs} ч`);
    }
    return lines;
  }

  const srcNote = isMirror
    ? " <i>(резервное зеркало)</i>"
    : isCached
      ? " <i>(кэш)</i>"
      : "";
  const lines = [`⚡ <b>ДТЭК:</b> ${statusToRu(status)}${queueSuffix}${srcNote}`];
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
    const hrsToday = calculateHoursOff(todaySlots).toFixed(1);
    lines.push(`📅 <b>Сегодня:</b> ${formatSlots(todaySlots)} (<b>${hrsToday} ч</b>)`);
    const tomorrowSlots = dtek.schedule_tomorrow;
    if (Array.isArray(tomorrowSlots) && tomorrowSlots.length > 0) {
      const hrsTmrw = calculateHoursOff(tomorrowSlots).toFixed(1);
      lines.push(`🗓 <b>Завтра:</b> ${formatSlots(tomorrowSlots)} (<b>${hrsTmrw} ч</b>)`);
    }
  }
  return lines;
}

export function buildDashboardKeyboard(cfg, state = null) {
  const rows = [
    [
      { text: "🔄 Обновить станции", callback_data: "cb:refresh_stations" },
      { text: "📅 Обновить ДТЭК", callback_data: "cb:refresh_dtek" },
    ],
  ];

  if (cfg.oukitelActive) {
    rows.push([{ text: "🔌 OUK 220В: ВКЛ/ВЫКЛ", callback_data: "cb:ouk_ac_ask" }]);
  }

  if (cfg.ecoflowActive) {
    rows.push([
      { text: "⚡ EF Турбо 800Вт", callback_data: "cb:ef_turbo" },
      { text: "🌙 EF Тихий 250Вт", callback_data: "cb:ef_quiet" },
    ]);
    rows.push([{ text: "🔌 EF 220В: ВКЛ/ВЫКЛ", callback_data: "cb:ef_ac_ask" }]);
  }

  if (cfg.hasAutoControl) {
    const paused = Boolean(state?.auto_control_paused);
    rows.push([
      {
        text: paused ? "⏸ Авто: ПАУЗА" : "🤖 Авто: ВКЛ",
        callback_data: "cb:toggle_auto",
      },
    ]);
  }

  return { inline_keyboard: rows };
}

export function buildConfirmAcKeyboard(target) {
  return {
    inline_keyboard: [
      [
        { text: "✅ Да, переключить 220В", callback_data: `cb:${target}_ac_confirm` },
        { text: "❌ Отмена", callback_data: "cb:cancel" },
      ],
    ],
  };
}

function formatControlStatusLines(state, nowSec) {
  if (!state || typeof state !== "object") return [];
  const lines = [];
  if (state.auto_control_paused) {
    lines.push("⏸ <b>Авто на паузе</b>");
  }
  const ov = state.manual_override;
  if (ov && typeof ov === "object" && ov.expires_at !== null && ov.expires_at !== undefined) {
    const exp = Number(ov.expires_at);
    if (Number.isFinite(exp) && exp > nowSec) {
      const until = formatKyivHHMM(exp);
      const suffix = ov.watts ? ` (${ov.watts} Вт)` : "";
      lines.push(`🖐 <b>Ручной режим до ${until}</b>${suffix}`);
    }
  }
  return lines;
}

export function buildPinnedDashboard(cfg, dtek, eco, state = null, nowDate = new Date(), ouk = null) {
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const dtekStatus = dtek?.status || "dtek_unavailable";
  const primary = pickPrimaryStation(eco, ouk);
  const primaryGrid = primary?.grid_status ?? null;
  const voltageAnomaly = Boolean(state?.ecoflow?.voltage_anomaly);

  let header;
  if (cfg.mode === "HYBRID" && (primaryGrid === "on" || primaryGrid === "off")) {
    if (primaryGrid === "off") {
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

  const lines = [header, "", ...formatDtekBlock(dtek, true)];

  if (dtek && (!dtek.schedule_tomorrow || dtek.schedule_tomorrow.length === 0) && dtekStatus !== "dtek_unavailable") {
    lines.push("🗓 <b>Завтра:</b> ещё не опубликован");
  }

  const stationLines = [];
  if (cfg.ecoflowActive && eco) {
    const line = formatEcoflowLine(eco, true);
    if (line) stationLines.push(line);
  }
  if (cfg.oukitelActive && ouk) {
    const line = formatOukitelLine(ouk, true);
    if (line) stationLines.push(line);
  }
  if (stationLines.length > 0) {
    lines.push("", ...stationLines);
  }

  const ctrlLines = formatControlStatusLines(state, nowSec);
  if (ctrlLines.length > 0) {
    lines.push("", ...ctrlLines);
  }

  lines.push("", `🕒 <i>Обновлено: ${formatKyivStamp(nowDate)} (Киев)</i>`);
  return lines.join("\n");
}

export function determineChatTitle(cfg, dtek, eco, voltageAnomaly = false, ouk = null) {
  const dtekStatus = dtek?.status || "dtek_unavailable";
  const primary = pickPrimaryStation(eco, ouk);

  if (cfg.mode === "HYBRID" && primary) {
    const gs = primary.grid_status;
    const soc = primary.soc;
    let socStr;
    if (eco && ouk && !(eco.grid_status === "offline" && ouk.grid_status === "offline")) {
      const ecoSocS = eco.soc !== null && eco.soc !== undefined ? `${eco.soc}%` : "?%";
      const oukSocS = ouk.soc !== null && ouk.soc !== undefined ? `${ouk.soc}%` : "?%";
      socStr = `${ecoSocS}/${oukSocS}`;
    } else {
      socStr = soc !== null && soc !== undefined ? `${soc}%` : "?%";
    }

    const activeStations = [eco, ouk].filter(Boolean);
    const dynamicSoc = activeStations.some(
      (s) => s.grid_status === "off" || (s.grid_status === "on" && (s.watts_in ?? 0) > 5)
    );

    if (gs === "offline") return { title: `📡 Нет связи | ${socStr}`, statusKey: "offline", soc, dynamicSoc: false };
    if (gs === "on" && voltageAnomaly) return { title: `⚡ Напряжение! | ${socStr}`, statusKey: "voltage", soc, dynamicSoc };
    if (dtekStatus === "emergency") return { title: `⚠️ Авария | ${socStr}`, statusKey: "emergency", soc, dynamicSoc };
    if (gs === "off") return { title: `🔴 Свет | ${socStr}`, statusKey: "off", soc, dynamicSoc: true };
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
  const lines = ["📊 <b>Текущий статус</b>", ""];
  lines.push(...formatDtekBlock(dtek, false));
  if (cfg.ecoflowActive) {
    lines.push(formatEcoflowLine(eco, true) || "🔋 <b>EcoFlow:</b> нет данных");
  }
  if (cfg.oukitelActive) {
    lines.push(formatOukitelLine(ouk, true) || "🔋 <b>OUKITEL:</b> нет данных");
  }
  const ctrlLines = formatControlStatusLines(state, Math.floor(nowDate.getTime() / 1000));
  if (ctrlLines.length > 0) {
    lines.push(...ctrlLines);
  }
  return lines.join("\n");
}

export function buildScheduleMessage(dtek) {
  if (!dtek) return "⚡ <b>ДТЭК:</b> график ещё не загружен в кэш.";
  const queueRu = translateDtekText(dtek.queue);
  const queueStr = queueRu ? ` (${queueRu})` : "";
  const todaySlots = dtek.schedule_today || [];
  const tmrwSlots = dtek.schedule_tomorrow || [];
  const hrsToday = calculateHoursOff(todaySlots).toFixed(1);
  const lines = [
    `📅 <b>График ДТЭК${queueStr}</b>`,
    `• <b>Сегодня (${dtek.date_today || "—"}):</b> ${formatSlots(todaySlots)} (<b>${hrsToday} ч</b> без света)`,
  ];
  if (tmrwSlots.length > 0) {
    const hrsTmrw = calculateHoursOff(tmrwSlots).toFixed(1);
    lines.push(
      `• <b>Завтра (${dtek.date_tomorrow || "—"}):</b> ${formatSlots(tmrwSlots)} (<b>${hrsTmrw} ч</b> без света)`
    );
  } else {
    lines.push("• <b>Завтра:</b> ещё не опубликован");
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

export async function setMyCommands(cfg, commands = BOT_COMMANDS, scope = null, fetchFn = fetch) {
  const payload = { commands };
  if (scope) payload.scope = scope;
  return callTelegram(cfg, "setMyCommands", payload, fetchFn);
}
