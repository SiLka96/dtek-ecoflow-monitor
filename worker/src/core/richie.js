export const RICHIE_MAX_MEALS = 3;
export const RICHIE_INTERVAL_SEC = 6 * 3600;
export const RICHIE_SNOOZE_SEC = 15 * 60;
export const RICHIE_BREAKFAST_DEADLINE_HOUR = 12;
export const RICHIE_MORNING_PING_HOUR = 11;
export const RICHIE_NUDGE_DELAY_SEC = 30 * 60;
export const RICHIE_DOUBLE_TAP_GUARD_SEC = 30 * 60;
export const RICHIE_REMINDER_DOUBLE_TAP_SEC = 10 * 60;

const MEAL_NAMES = {
  1: "Завтрак",
  2: "Обед",
  3: "Ужин",
};

export function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function getKyivRichieClock(nowDate = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Kyiv",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const map = {};
  for (const part of fmt.formatToParts(nowDate)) {
    if (part.type !== "literal") map[part.type] = part.value;
  }
  const hourNum = Number(map.hour) % 24;
  return {
    dateStr: `${map.year}-${map.month}-${map.day}`,
    hourNum,
    minuteNum: Number(map.minute),
    hhmm: `${String(hourNum).padStart(2, "0")}:${map.minute}`,
  };
}

export function formatRichieHHMM(epochSec) {
  if (epochSec === null || epochSec === undefined) return "--:--";
  const num = Number(epochSec);
  if (!Number.isFinite(num)) return "--:--";
  return getKyivRichieClock(new Date(num * 1000)).hhmm;
}

export function formatRichieActorName(fromUser) {
  if (!fromUser || typeof fromUser !== "object") return "Кто-то";
  const first = String(fromUser.first_name || "").trim();
  if (first) return first.slice(0, 32);
  const uname = String(fromUser.username || "").trim();
  if (uname) return `@${uname.slice(0, 31)}`;
  return "Кто-то";
}

export function defaultRichieState(dateStr = null) {
  return {
    date: dateStr,
    feedings: [],
    count: 0,
    breakfast_before_noon: false,
    next_remind_at: null,
    remind_kind: null,
    active_remind_msg_id: null,
    active_nudge_msg_id: null,
    active_snooze_msg_id: null,
    morning_ping_sent: false,
    morning_ping_msg_id: null,
    nudge_sent_for_meal: null,
    last_reminded_at: null,
  };
}

export function normalizeRichieForDay(rawRichie, nowDate = new Date()) {
  const { dateStr } = getKyivRichieClock(nowDate);
  if (!rawRichie || typeof rawRichie !== "object" || Array.isArray(rawRichie)) {
    return { state: defaultRichieState(dateStr), rolledOver: false };
  }
  if (!rawRichie.date) {
    return { state: defaultRichieState(dateStr), rolledOver: false };
  }
  if (rawRichie.date !== dateStr) {
    const hadData = Boolean(
      Number(rawRichie.count || 0) > 0 ||
        (Array.isArray(rawRichie.feedings) && rawRichie.feedings.length > 0) ||
        rawRichie.next_remind_at !== null && rawRichie.next_remind_at !== undefined ||
        rawRichie.active_remind_msg_id !== null && rawRichie.active_remind_msg_id !== undefined
    );
    return { state: defaultRichieState(dateStr), rolledOver: hadData };
  }

  const feedings = Array.isArray(rawRichie.feedings)
    ? rawRichie.feedings
        .filter((f) => f && typeof f === "object" && Number.isFinite(Number(f.at)))
        .map((f, idx) => ({
          at: Number(f.at),
          by: String(f.by || "Кто-то").slice(0, 32),
          meal: Number(f.meal) || idx + 1,
        }))
        .slice(0, RICHIE_MAX_MEALS)
    : [];

  const rawCount = rawRichie.count !== undefined && rawRichie.count !== null ? Number(rawRichie.count) : feedings.length;
  const count = Math.max(0, Math.min(RICHIE_MAX_MEALS, Number.isFinite(rawCount) ? Math.trunc(rawCount) : 0));
  const nextRemindRaw = rawRichie.next_remind_at;
  const nextRemind =
    nextRemindRaw !== null && nextRemindRaw !== undefined && Number.isFinite(Number(nextRemindRaw))
      ? Number(nextRemindRaw)
      : null;

  return {
    state: {
      date: dateStr,
      feedings,
      count,
      breakfast_before_noon: Boolean(rawRichie.breakfast_before_noon),
      next_remind_at: count >= RICHIE_MAX_MEALS ? null : nextRemind,
      remind_kind: count >= RICHIE_MAX_MEALS ? null : rawRichie.remind_kind || null,
      active_remind_msg_id: rawRichie.active_remind_msg_id ?? null,
      active_nudge_msg_id: rawRichie.active_nudge_msg_id ?? null,
      active_snooze_msg_id: rawRichie.active_snooze_msg_id ?? null,
      morning_ping_sent: Boolean(rawRichie.morning_ping_sent),
      morning_ping_msg_id: rawRichie.morning_ping_msg_id ?? null,
      nudge_sent_for_meal:
        rawRichie.nudge_sent_for_meal !== null && rawRichie.nudge_sent_for_meal !== undefined
          ? Number(rawRichie.nudge_sent_for_meal)
          : null,
      last_reminded_at:
        rawRichie.last_reminded_at !== null && rawRichie.last_reminded_at !== undefined
          ? Number(rawRichie.last_reminded_at)
          : null,
    },
    rolledOver: false,
  };
}

export function buildRichieButtonLabel(rootState, nowDate = new Date()) {
  const { state: r } = normalizeRichieForDay(rootState?.richie, nowDate);
  const nowSec = Math.floor(nowDate.getTime() / 1000);

  if (r.count >= RICHIE_MAX_MEALS) {
    return "🐶 Ричи сыт (3/3)";
  }
  if (r.next_remind_at && r.next_remind_at > nowSec) {
    const hhmm = formatRichieHHMM(r.next_remind_at);
    if (r.remind_kind === "snooze") {
      return `🐶 Ричи ${r.count}/3 · напомню в ${hhmm}`;
    }
    return `🐶 Ричи ${r.count}/3 · след. в ${hhmm}`;
  }
  if (r.count > 0 && !r.breakfast_before_noon) {
    return `🐶 Покормил Ричи (${r.count}/3 · без таймера)`;
  }
  if (r.count > 0 && r.active_remind_msg_id) {
    return `🐶 Ричи ждёт еду (${r.count}/3)`;
  }
  return `🐶 Покормил Ричи (${r.count}/3)`;
}

export function buildRichieMorningPingKeyboard() {
  return {
    inline_keyboard: [[{ text: "🍖 Покормил Ричи", callback_data: "cb:richie_panel" }]],
  };
}

export function buildRichieMorningPingMessage() {
  return (
    "🐶 <b>Доброе утро! Ричи уже позавтракал?</b>\n" +
    "Нажмите кнопку до <b>12:00</b>, чтобы запустился 6-часовой таймер кормлений."
  );
}

export function buildRichieNudgeMessage(richieState) {
  const nextMealNum = Math.min(RICHIE_MAX_MEALS, Number(richieState.count || 0) + 1);
  const mealTitle = MEAL_NAMES[nextMealNum] || `Кормление ${nextMealNum}`;
  return `🔔 <b>Напоминаю: Ричи всё ещё ждёт еду!</b> (${mealTitle}, ${nextMealNum}/${RICHIE_MAX_MEALS})`;
}

export function buildRichieReminderKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "🍖 Кормлю", callback_data: "cb:richie_feed" },
        { text: "⏰ Напомни через 15 минут", callback_data: "cb:richie_snooze_15" },
      ],
    ],
  };
}

export function buildRichieSnoozedKeyboard() {
  return {
    inline_keyboard: [[{ text: "🍖 Кормлю", callback_data: "cb:richie_feed" }]],
  };
}

export function buildRichieStatusKeyboard(rootState, nowDate = new Date()) {
  const { state: r } = normalizeRichieForDay(rootState?.richie, nowDate);
  const rows = [];
  if (r.count < RICHIE_MAX_MEALS) {
    rows.push([{ text: `🍖 Покормил Ричи (${r.count}/${RICHIE_MAX_MEALS})`, callback_data: "cb:richie_panel" }]);
  }
  if (r.count > 0 || r.next_remind_at) {
    rows.push([{ text: "🔄 Сбросить за сегодня", callback_data: "cb:richie_reset_ask" }]);
  }
  return { inline_keyboard: rows };
}

export function buildRichieResetConfirmKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "✅ Да, сбросить Ричи за сегодня", callback_data: "cb:richie_reset_confirm" },
        { text: "❌ Отмена", callback_data: "cb:richie_reset_cancel" },
      ],
    ],
  };
}

export function buildRichieStatusMessage(rootState, nowDate = new Date()) {
  const { state: r } = normalizeRichieForDay(rootState?.richie, nowDate);
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const { hourNum } = getKyivRichieClock(nowDate);
  const lines = [`🐶 <b>Ричи · кормление за сегодня (${r.count}/${RICHIE_MAX_MEALS})</b>`];

  if (r.feedings.length > 0) {
    lines.push("");
    for (const f of r.feedings) {
      const mealName = MEAL_NAMES[f.meal] || `Кормление #${f.meal}`;
      lines.push(`• ${mealName}: <b>${formatRichieHHMM(f.at)}</b> (${escapeHtml(f.by)})`);
    }
  } else {
    lines.push("", "• Сегодня ещё не ел.");
  }

  lines.push("");
  if (r.count >= RICHIE_MAX_MEALS) {
    lines.push("🎉 Все 3 кормления на сегодня выполнены.");
  } else if (r.next_remind_at && r.next_remind_at > nowSec) {
    const kindLbl = r.remind_kind === "snooze" ? "Отложенное напоминание" : "Следующее напоминание";
    lines.push(`⏰ <b>${kindLbl}:</b> в <b>${formatRichieHHMM(r.next_remind_at)}</b>`);
  } else if (r.count > 0 && !r.breakfast_before_noon) {
    lines.push("ℹ️ Завтрак был после 12:00 — авто-таймеры сегодня не ставятся.");
  } else if (r.count === 0 && hourNum >= RICHIE_BREAKFAST_DEADLINE_HOUR) {
    lines.push("ℹ️ Уже после 12:00 — кнопка только отметит кормление без авто-таймера.");
  } else if (r.active_remind_msg_id) {
    lines.push("🔔 Активное напоминание уже отправлено в чат.");
  } else {
    lines.push("Нажмите «Покормил Ричи» после завтрака (до 12:00), чтобы включить таймер на 6 часов.");
  }

  return lines.join("\n");
}

export function buildRichieReminderMessage(richieState) {
  const nextMealNum = Math.min(RICHIE_MAX_MEALS, Number(richieState.count || 0) + 1);
  const mealTitle = MEAL_NAMES[nextMealNum] || `Кормление ${nextMealNum}`;
  const lastFeed =
    Array.isArray(richieState.feedings) && richieState.feedings.length > 0
      ? richieState.feedings[richieState.feedings.length - 1]
      : null;
  const lastLine = lastFeed
    ? `\n🍽 Прошлое кормление: в <b>${formatRichieHHMM(lastFeed.at)}</b> (${escapeHtml(lastFeed.by)})`
    : "";

  if (richieState.remind_kind === "snooze") {
    return (
      `🔔 <b>Напоминание (прошло 15 мин): пора покормить Ричи!</b> (${mealTitle}, ${nextMealNum}/${RICHIE_MAX_MEALS})` +
      lastLine
    );
  }
  return (
    `🐶 <b>Пора покормить Ричи!</b> (${mealTitle}, ${nextMealNum}/${RICHIE_MAX_MEALS})` +
    lastLine
  );
}

export function buildRichieFedConfirmationHtml(result) {
  const hhmm = formatRichieHHMM(result.fedAt);
  const mealTitle = MEAL_NAMES[result.meal] || `Кормление ${result.meal}`;
  const actor = escapeHtml(result.actorName);

  if (result.completedToday) {
    return (
      `✅ <b>Ричи покормлен (${result.count}/${RICHIE_MAX_MEALS} · ${mealTitle})</b> в ${hhmm} · ${actor}\n` +
      `🎉 На сегодня все кормления выполнены!`
    );
  }
  if (result.nextRemindAt) {
    const nextMealTitle = MEAL_NAMES[result.count + 1] || "следующее кормление";
    return (
      `✅ <b>Ричи покормлен (${result.count}/${RICHIE_MAX_MEALS} · ${mealTitle})</b> в ${hhmm} · ${actor}\n` +
      `⏰ Напомню про ${nextMealTitle.toLowerCase()} ровно через 6 ч — в <b>${formatRichieHHMM(result.nextRemindAt)}</b>`
    );
  }
  return (
    `✅ <b>Ричи покормлен (${result.count}/${RICHIE_MAX_MEALS} · ${mealTitle})</b> в ${hhmm} · ${actor}\n` +
    `ℹ️ Завтрак после 12:00 — авто-таймер на сегодня не ставится.`
  );
}

export function recordRichieFeeding(
  rootState,
  { actorName = "Кто-то", source = "panel", nowDate = new Date() } = {}
) {
  const { state: r } = normalizeRichieForDay(rootState?.richie, nowDate);
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const { hourNum } = getKyivRichieClock(nowDate);
  const cleanActor = String(actorName || "Кто-то").trim().slice(0, 32) || "Кто-то";

  if (r.count >= RICHIE_MAX_MEALS) {
    rootState.richie = r;
    return { ok: false, status: "already_full", richie: r };
  }

  const guardSec = source === "panel" ? RICHIE_DOUBLE_TAP_GUARD_SEC : RICHIE_REMINDER_DOUBLE_TAP_SEC;
  if (r.feedings.length > 0) {
    const lastAt = Number(r.feedings[r.feedings.length - 1]?.at || 0);
    if (lastAt > 0 && nowSec - lastAt < guardSec) {
      rootState.richie = r;
      return {
        ok: false,
        status: "double_tap_guard",
        lastAt,
        elapsedMin: Math.max(1, Math.round((nowSec - lastAt) / 60)),
        richie: r,
      };
    }
  }

  const meal = r.count + 1;
  r.count = meal;
  if (meal === 1) {
    r.breakfast_before_noon = hourNum < RICHIE_BREAKFAST_DEADLINE_HOUR;
  }
  r.feedings.push({ at: nowSec, by: cleanActor, meal });

  const prevRemindMsgId = r.active_remind_msg_id ?? null;
  const prevNudgeMsgId = r.active_nudge_msg_id ?? null;
  const prevSnoozeMsgId = r.active_snooze_msg_id ?? null;
  const prevMorningPingMsgId = r.morning_ping_msg_id ?? null;
  r.active_remind_msg_id = null;
  r.active_nudge_msg_id = null;
  r.active_snooze_msg_id = null;
  r.morning_ping_msg_id = null;
  r.nudge_sent_for_meal = null;

  if (r.count < RICHIE_MAX_MEALS && r.breakfast_before_noon) {
    r.next_remind_at = nowSec + RICHIE_INTERVAL_SEC;
    r.remind_kind = "next_meal";
  } else {
    r.next_remind_at = null;
    r.remind_kind = null;
  }

  rootState.richie = r;
  return {
    ok: true,
    status: "fed",
    meal,
    count: r.count,
    fedAt: nowSec,
    actorName: cleanActor,
    breakfastBeforeNoon: r.breakfast_before_noon,
    nextRemindAt: r.next_remind_at,
    completedToday: r.count >= RICHIE_MAX_MEALS,
    prevRemindMsgId,
    prevNudgeMsgId,
    prevSnoozeMsgId,
    prevMorningPingMsgId,
    richie: r,
  };
}

export function snoozeRichieReminder(
  rootState,
  { actorName = "Кто-то", messageId = null, nowDate = new Date() } = {}
) {
  const { state: r } = normalizeRichieForDay(rootState?.richie, nowDate);
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const cleanActor = String(actorName || "Кто-то").trim().slice(0, 32) || "Кто-то";

  if (r.count >= RICHIE_MAX_MEALS) {
    rootState.richie = r;
    return { ok: false, status: "already_full", richie: r };
  }

  const prevRemindMsgId = r.active_remind_msg_id ?? null;
  const prevNudgeMsgId = r.active_nudge_msg_id ?? null;
  const prevSnoozeMsgId = r.active_snooze_msg_id ?? null;
  r.next_remind_at = nowSec + RICHIE_SNOOZE_SEC;
  r.remind_kind = "snooze";
  r.active_remind_msg_id = null;
  r.active_nudge_msg_id = null;
  r.active_snooze_msg_id = messageId ?? null;
  r.nudge_sent_for_meal = null;
  rootState.richie = r;
  return {
    ok: true,
    status: "snoozed",
    nextRemindAt: r.next_remind_at,
    actorName: cleanActor,
    prevRemindMsgId,
    prevNudgeMsgId,
    prevSnoozeMsgId,
    richie: r,
  };
}

export function resetRichieToday(rootState, nowDate = new Date()) {
  const { dateStr } = getKyivRichieClock(nowDate);
  const prevRemindMsgId = rootState?.richie?.active_remind_msg_id ?? null;
  const prevNudgeMsgId = rootState?.richie?.active_nudge_msg_id ?? null;
  const prevSnoozeMsgId = rootState?.richie?.active_snooze_msg_id ?? null;
  const prevMorningPingMsgId = rootState?.richie?.morning_ping_msg_id ?? null;
  rootState.richie = defaultRichieState(dateStr);
  return { richie: rootState.richie, prevRemindMsgId, prevNudgeMsgId, prevSnoozeMsgId, prevMorningPingMsgId };
}
