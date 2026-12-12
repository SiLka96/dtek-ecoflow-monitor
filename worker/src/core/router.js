import { redactText } from "./config.js";
import { loadState, triggerForceDtekDispatch, updateState } from "./gist.js";
import {
  fetchEcoFlowStatus,
  setEcoFlowAcChargeWatts,
  setEcoFlowAcEnabled,
  setEcoFlowMaxChgSoc,
} from "./ecoflow.js";
import { fetchOukitelStatus, setOukitelAcEnabled, setOukitelChargeLimit, setOukitelDcEnabled } from "./oukitel.js";
import { isAllowedGroupMember } from "./webapp_auth.js";
import {
  RICHIE_MORNING_PING_HOUR,
  RICHIE_NUDGE_DELAY_SEC,
  buildRichieFedConfirmationHtml,
  buildRichieMorningPingKeyboard,
  buildRichieMorningPingMessage,
  buildRichieNudgeMessage,
  buildRichieReminderKeyboard,
  buildRichieReminderMessage,
  buildRichieResetConfirmKeyboard,
  buildRichieSnoozedKeyboard,
  buildRichieStatusKeyboard,
  buildRichieStatusMessage,
  escapeHtml,
  formatRichieActorName,
  getKyivRichieClock,
  normalizeRichieForDay,
  recordRichieFeeding,
  resetRichieToday,
  snoozeRichieReminder,
} from "./richie.js";
import {
  answerCallbackQuery,
  buildConfirmAcKeyboard,
  buildDashboardKeyboard,
  buildDiagMessage,
  buildPinnedDashboard,
  buildScheduleMessage,
  buildStatusMessage,
  determineChatTitle,
  editMessageReplyMarkup,
  editMessageText,
  formatKyivHHMM,
  isDtekOffSuppressed,
  isQuietHoursKyiv,
  pinChatMessage,
  runWithServiceCleanup,
  safeDeleteMessage,
  sendMessage,
  setChatTitle,
  statusToRu,
} from "./telegram.js";

const DTEK_COOLDOWN_SEC = 120;
const MANUAL_OVERRIDE_TTL_SEC = 2 * 3600;

function extractDualTitleSocs(title) {
  if (!title || typeof title !== "string") return null;
  const m = title.match(/\|\s*(\d+|\?)%\/(\d+|\?)%\s*$/);
  if (!m) return null;
  const eco = m[1] === "?" ? null : Number(m[1]);
  const ouk = m[2] === "?" ? null : Number(m[2]);
  return [eco, ouk];
}

function prepareChatTitleAction(cfg, state, ecoData, oukData, fetchFn) {
  if (!cfg.autoChatTitle) return null;
  const voltageAnomaly = Boolean(state?.ecoflow?.voltage_anomaly);
  const suppressOff = isDtekOffSuppressed(state, state?.dtek_cache || null);
  const { title, statusKey, soc } = determineChatTitle(
    cfg,
    state?.dtek_cache || null,
    ecoData,
    voltageAnomaly,
    oukData,
    suppressOff
  );
  if (title === state.last_chat_title) return null;

  const statusChanged = statusKey !== state.last_title_status;
  let formatChanged = false;
  if (typeof state.last_chat_title === "string") {
    const lastHead = state.last_chat_title.split("|")[0].trim();
    const newHead = title.split("|")[0].trim();
    if (lastHead !== newHead || state.last_chat_title.includes("|") !== title.includes("|")) {
      formatChanged = true;
    }
  }

  const prevPair = extractDualTitleSocs(state.last_chat_title);
  const curPair = extractDualTitleSocs(title);
  if (state.last_chat_title !== null && Boolean(prevPair) !== Boolean(curPair)) {
    formatChanged = true;
  }

  let socShifted = false;
  if (prevPair && curPair) {
    for (let i = 0; i < 2; i++) {
      if (
        curPair[i] !== null &&
        (prevPair[i] === null ||
          Math.abs(curPair[i] - prevPair[i]) >= 5 ||
          (curPair[i] === 100 && prevPair[i] !== 100))
      ) {
        socShifted = true;
        break;
      }
    }
  } else if (soc !== null && soc !== undefined) {
    if (
      state.last_title_soc === null ||
      state.last_title_soc === undefined ||
      Math.abs(Number(soc) - Number(state.last_title_soc)) >= 5 ||
      (Number(soc) === 100 && Number(state.last_title_soc) !== 100)
    ) {
      socShifted = true;
    }
  }

  if (state.last_chat_title !== null && !statusChanged && !formatChanged && !socShifted) {
    return null;
  }

  return {
    type: "setChatTitle",
    run: async () => {
      try {
        await setChatTitle(cfg, cfg.telegramChatId, title, fetchFn);
        state.last_chat_title = title;
        state.last_title_status = statusKey;
        state.last_title_soc = soc;
        return true;
      } catch (err) {
        console.warn(`[tg] setChatTitle skipped: ${redactText(err?.message || "error", cfg)}`);
        return false;
      }
    },
  };
}

export async function syncPinnedDashboard(cfg, state, ecoData, oukData, fetchFn) {
  const html = buildPinnedDashboard(cfg, state?.dtek_cache || null, ecoData, state, new Date(), oukData);
  const replyMarkup = buildDashboardKeyboard(cfg, state);

  if (state.pinned_message_id) {
    try {
      await editMessageText(
        cfg,
        cfg.telegramChatId,
        state.pinned_message_id,
        html,
        { replyMarkup },
        fetchFn
      );
      const titleAction = prepareChatTitleAction(cfg, state, ecoData, oukData, fetchFn);
      if (titleAction) {
        await runWithServiceCleanup(cfg, cfg.telegramChatId, [titleAction], fetchFn);
      }
      return state.pinned_message_id;
    } catch (err) {
      if (err?.errorCode !== 400) {
        return state.pinned_message_id;
      }
      // Fall through to create a new pinned message only when message is deleted/invalid (400)
    }
  }

  const sent = await sendMessage(
    cfg,
    cfg.telegramChatId,
    html,
    { disableNotification: true, replyMarkup },
    fetchFn
  );
  const serviceActions = [];
  if (sent?.message_id) {
    state.pinned_message_id = sent.message_id;
    serviceActions.push({
      type: "pinChatMessage",
      run: async () => {
        try {
          await pinChatMessage(cfg, cfg.telegramChatId, sent.message_id, fetchFn);
          return true;
        } catch {
          // Bot might lack pin rights
          return false;
        }
      },
    });
  }
  const titleAction = prepareChatTitleAction(cfg, state, ecoData, oukData, fetchFn);
  if (titleAction) serviceActions.push(titleAction);

  await runWithServiceCleanup(cfg, cfg.telegramChatId, serviceActions, fetchFn);
  return state.pinned_message_id;
}

async function pollActiveStations(cfg, state, fetchFn, { wakeOukitel = false } = {}) {
  let ecoData = null;
  let oukData = null;
  if (cfg.ecoflowActive) {
    ecoData = await fetchEcoFlowStatus(cfg, fetchFn, state);
  }
  if (cfg.oukitelActive) {
    oukData = await fetchOukitelStatus(cfg, state, fetchFn, wakeOukitel);
  }
  return { ecoData, oukData };
}

export function applyStationSnapshotToState(state, ecoData, oukData) {
  if (ecoData && state.ecoflow) {
    if (ecoData.grid_status === "on" || ecoData.grid_status === "off") {
      state.ecoflow.grid_status = ecoData.grid_status;
    } else if (ecoData.grid_status === "unknown") {
      const prevEco = state.ecoflow.grid_status;
      if (state.dtek_cache?.status === "on") {
        state.ecoflow.grid_status = "on";
        state.ecoflow.outage_started_ts = null;
      } else if (!prevEco || prevEco === "offline") {
        state.ecoflow.grid_status = "unknown";
      }
    } else if (ecoData.api_ok && ecoData.grid_status === "offline") {
      state.ecoflow.offline_streak = Number(state.ecoflow.offline_streak || 0) + 1;
      if (state.ecoflow.offline_streak >= 2) {
        state.ecoflow.grid_status = "offline";
      }
    }
    if (ecoData.soc !== null && ecoData.soc !== undefined) {
      state.ecoflow.last_soc = ecoData.soc;
    }
    if (ecoData.api_ok && ecoData.grid_status !== "offline") {
      state.ecoflow.offline_streak = 0;
      state.ecoflow.offline_notified = false;
    }
    if (state.ecoflow.auto_ctrl) {
      if (ecoData.slow_chg_watts !== null && ecoData.slow_chg_watts !== undefined) {
        state.ecoflow.auto_ctrl.ac_chg_watts = ecoData.slow_chg_watts;
      }
      if (ecoData.max_chg_soc !== null && ecoData.max_chg_soc !== undefined) {
        state.ecoflow.auto_ctrl.max_chg_soc = ecoData.max_chg_soc;
      }
      if (ecoData.ac_enabled !== null && ecoData.ac_enabled !== undefined) {
        state.ecoflow.auto_ctrl.ac_enabled = ecoData.ac_enabled;
      }
    }
  }
  if (oukData && state.oukitel) {
    if (oukData.grid_status === "on" || oukData.grid_status === "off") {
      state.oukitel.grid_status = oukData.grid_status;
    } else if (oukData.grid_status === "unknown") {
      const prevOuk = state.oukitel.grid_status;
      if (state.dtek_cache?.status === "on") {
        state.oukitel.grid_status = "on";
        state.oukitel.outage_started_ts = null;
      } else if (!prevOuk || prevOuk === "offline") {
        state.oukitel.grid_status = "unknown";
      }
    } else if (oukData.api_ok && oukData.grid_status === "offline") {
      state.oukitel.offline_streak = Number(state.oukitel.offline_streak || 0) + 1;
      if (state.oukitel.offline_streak >= 2) {
        state.oukitel.grid_status = "offline";
      }
    }
    if (oukData.soc !== null && oukData.soc !== undefined) state.oukitel.last_soc = oukData.soc;
    if (oukData.ac_enabled !== null && oukData.ac_enabled !== undefined) {
      state.oukitel.ac_enabled = oukData.ac_enabled;
    }
    if (oukData.dc_enabled !== null && oukData.dc_enabled !== undefined) {
      state.oukitel.dc_enabled = oukData.dc_enabled;
    }
    if (oukData.ac_chg_limit !== null && oukData.ac_chg_limit !== undefined) {
      state.oukitel.ac_chg_limit = oukData.ac_chg_limit;
    }
    if (oukData.api_ok && oukData.grid_status !== "offline") {
      state.oukitel.offline_streak = 0;
      state.oukitel.offline_notified = false;
    }
    if (oukData.token) {
      const incomingExp = Number(oukData.token_expires_at ?? 0);
      const currentExp = Number(state.oukitel.token_expires_at ?? 0);
      if (!state.oukitel.token || incomingExp >= currentExp) {
        state.oukitel.token = oukData.token;
        if (oukData.token_expires_at) {
          state.oukitel.token_expires_at = oukData.token_expires_at;
        }
      }
    }
    if (oukData.last_wake_ts !== null && oukData.last_wake_ts !== undefined) {
      const prevWake = Number(state.oukitel.last_wake_ts ?? 0);
      if (Number(oukData.last_wake_ts) > prevWake) {
        state.oukitel.last_wake_ts = oukData.last_wake_ts;
      }
    }
  }
}

function applyDashboardMetaToState(target, source) {
  for (const key of ["pinned_message_id", "last_chat_title", "last_title_status", "last_title_soc"]) {
    target[key] = source[key];
  }
}

function dashboardMetaChanged(before, after) {
  return (
    before.pinned_message_id !== after.pinned_message_id ||
    before.last_chat_title !== after.last_chat_title ||
    before.last_title_status !== after.last_title_status ||
    before.last_title_soc !== after.last_title_soc
  );
}

export async function persistDashboardAndStationDiff(cfg, before, after, ecoData, oukData, fetchFn) {
  const metaDirty = dashboardMetaChanged(before, after);
  const hasEffectiveStationWrite = Boolean(
    ecoData?.api_ok || oukData?.api_ok || oukData?.token
  );
  if (!metaDirty && !hasEffectiveStationWrite) {
    return after;
  }
  const res = await updateState(
    cfg,
    (s) => {
      if (hasEffectiveStationWrite) {
        applyStationSnapshotToState(s, ecoData, oukData);
      }
      if (metaDirty) {
        applyDashboardMetaToState(s, after);
      }
    },
    fetchFn
  );
  return res.state;
}

async function handleChargePreset(cfg, modeName, fetchFn) {
  if (!cfg.ecoflowActive) {
    return { ok: false, notConnected: true, message: "ℹ️ EcoFlow API ещё не подключён." };
  }
  if (!cfg.ecoflowAutoControl) {
    return {
      ok: false,
      message: "⚠️ Управление EcoFlow отключено (ECOFLOW_AUTO_CONTROL=false).",
    };
  }
  const watts =
    modeName === "turbo"
      ? cfg.ecoflowTurboWatts
      : modeName === "med"
        ? 500
        : cfg.ecoflowQuietWatts;
  const cmdRes = await setEcoFlowAcChargeWatts(cfg, watts, fetchFn, 0);
  if (!cmdRes.ok) {
    return { ok: false, message: `❌ EcoFlow отклонил команду: ${cmdRes.error}` };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const preForOuk = await loadState(cfg, fetchFn);
  const ecoData = await fetchEcoFlowStatus(cfg, fetchFn, preForOuk);
  if (ecoData?.api_ok) {
    ecoData.slow_chg_watts = watts;
  }
  const oukData = cfg.oukitelActive ? await fetchOukitelStatus(cfg, preForOuk, fetchFn, false) : null;
  const { state } = await updateState(
    cfg,
    (s) => {
      applyStationSnapshotToState(s, ecoData, oukData);
      s.ecoflow.auto_ctrl.ac_chg_watts = watts;
      s.ecoflow.auto_ctrl.chg_pause_flag = 0;
      s.manual_override = {
        mode: modeName,
        watts,
        set_at: nowSec,
        expires_at: nowSec + MANUAL_OVERRIDE_TTL_SEC,
      };
    },
    fetchFn
  );

  const beforeMeta = structuredClone(state);
  await syncPinnedDashboard(cfg, state, ecoData, oukData, fetchFn);
  if (dashboardMetaChanged(beforeMeta, state)) {
    await updateState(
      cfg,
      (s) => {
        applyDashboardMetaToState(s, state);
      },
      fetchFn
    );
  }

  const icon = modeName === "turbo" ? "⚡" : modeName === "med" ? "⚖️" : "🌙";
  return {
    ok: true,
    message: `${icon} EcoFlow: зарядка ${watts} Вт (ручной режим на 2 ч)`,
  };
}

async function handleOukitelChargePreset(cfg, pct, fetchFn) {
  if (!cfg.oukitelActive) {
    return { ok: false, notConnected: true, message: "ℹ️ OUKITEL не подключена." };
  }
  if (!cfg.oukitelAutoControl) {
    return {
      ok: false,
      message: "⚠️ Управление OUKITEL отключено (OUKITEL_AUTO_CONTROL=false).",
    };
  }
  const preState = await loadState(cfg, fetchFn);
  const cmdRes = await setOukitelChargeLimit(cfg, preState, pct, fetchFn);
  if (!cmdRes.ok) {
    if (cmdRes.token && cmdRes.token !== preState.oukitel?.token) {
      await updateState(
        cfg,
        (s) => {
          s.oukitel = s.oukitel || {};
          s.oukitel.token = cmdRes.token;
          if (cmdRes.token_expires_at) s.oukitel.token_expires_at = cmdRes.token_expires_at;
        },
        fetchFn
      ).catch(() => null);
    }
    return { ok: false, message: `❌ Oukitel отклонил команду: ${cmdRes.error}` };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const oukData = await fetchOukitelStatus(cfg, preState, fetchFn, false);
  if (oukData.api_ok) {
    oukData.ac_chg_limit = cmdRes.ac_chg_limit;
  }
  const ecoData = cfg.ecoflowActive ? await fetchEcoFlowStatus(cfg, fetchFn) : null;
  const { state } = await updateState(
    cfg,
    (s) => {
      applyStationSnapshotToState(s, ecoData, oukData);
      s.oukitel = s.oukitel || {};
      s.oukitel.ac_chg_limit = cmdRes.ac_chg_limit;
      if (cmdRes.token) s.oukitel.token = cmdRes.token;
      if (cmdRes.token_expires_at) s.oukitel.token_expires_at = cmdRes.token_expires_at;
      s.manual_override = {
        mode: `ouk_${cmdRes.ac_chg_limit}`,
        pct: cmdRes.ac_chg_limit,
        set_at: nowSec,
        expires_at: nowSec + MANUAL_OVERRIDE_TTL_SEC,
      };
    },
    fetchFn
  );

  const beforeMeta = structuredClone(state);
  await syncPinnedDashboard(cfg, state, ecoData, oukData, fetchFn);
  if (dashboardMetaChanged(beforeMeta, state)) {
    await updateState(
      cfg,
      (s) => {
        applyDashboardMetaToState(s, state);
      },
      fetchFn
    );
  }

  const icon = cmdRes.ac_chg_limit >= 80 ? "⚡" : cmdRes.ac_chg_limit <= 35 ? "🌙" : "⚖️";
  return {
    ok: true,
    message: `${icon} Oukitel: скорость зарядки ${cmdRes.ac_chg_limit}% (на 2 ч)`,
  };
}

function getKyivClock(nowDate = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Kyiv",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const m = {};
  for (const p of fmt.formatToParts(nowDate)) {
    if (p.type !== "literal") m[p.type] = p.value;
  }
  const hourNum = Number(m.hour) % 24;
  const minuteNum = Number(m.minute);
  return {
    dateStr: `${m.year}-${m.month}-${m.day}`,
    hourNum,
    minuteNum,
  };
}

function parseSlotKyivEpochMs(dateStr, hhmm) {
  const [y, mo, d] = String(dateStr || "").split("-").map(Number);
  if (!y || !mo || !d) return null;
  if (hhmm === "24:00") {
    return Date.UTC(y, mo - 1, d + 1, 0, 0) - 2 * 3600 * 1000;
  }
  const [h, mi] = String(hhmm || "").split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(mi)) return null;
  // Approximate offset via Intl to Kyiv UTC offset on that day
  const approxUtc = Date.UTC(y, mo - 1, d, h, mi);
  const kyivAtApprox = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Kyiv",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(approxUtc));
  const km = {};
  for (const p of kyivAtApprox) if (p.type !== "literal") km[p.type] = p.value;
  const diffMin = ((Number(km.hour) % 24) - h) * 60 + (Number(km.minute) - mi);
  return approxUtc - diffMin * 60 * 1000;
}

export function evaluateEconomyUrgency(state, nowDate = new Date()) {
  const dtek = state?.dtek_cache || null;
  const nowMs = nowDate.getTime();
  const tgTs = state?.last_tg_emergency_ts;
  const tgEmergency = tgTs !== null && tgTs !== undefined && nowMs / 1000 - Number(tgTs) <= 3 * 3600;
  const isEmergency = dtek?.status === "emergency" || tgEmergency;

  let outageSoon = false;
  if (dtek) {
    const todayStr = dtek.date_today || getKyivClock(nowDate).dateStr;
    const tmrwStr = dtek.date_tomorrow || getKyivClock(new Date(nowMs + 86400000)).dateStr;
    for (const [dStr, key] of [
      [todayStr, "schedule_today"],
      [tmrwStr, "schedule_tomorrow"],
    ]) {
      for (const s of dtek[key] || []) {
        const sMs = parseSlotKyivEpochMs(dStr, s.start);
        const eMs = parseSlotKyivEpochMs(dStr, s.end);
        if (sMs === null || eMs === null) continue;
        const endMs = eMs <= sMs ? eMs + 86400000 : eMs;
        if (sMs <= nowMs && nowMs < endMs) {
          outageSoon = true;
          break;
        }
        const deltaMin = (sMs - nowMs) / 60000;
        if (deltaMin > 0 && deltaMin <= 90) {
          outageSoon = true;
          break;
        }
      }
      if (outageSoon) break;
    }
  }
  return { outageSoon, isEmergency };
}

async function handleToggleAcTimer(cfg, target, fetchFn) {
  const isOuk = target === "ouk";
  const label = isOuk ? "Oukitel" : "EcoFlow";
  if ((isOuk && !cfg.oukitelActive) || (!isOuk && !cfg.ecoflowActive)) {
    return { ok: false, message: `ℹ️ ${label} не подключена.` };
  }
  if ((isOuk && !cfg.oukitelAutoControl) || (!isOuk && !cfg.ecoflowAutoControl)) {
    return { ok: false, message: `⚠️ Управление ${label} отключено.` };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const pre = await loadState(cfg, fetchFn);
  const curTimer = isOuk
    ? pre.oukitel?.ac_timer_off_at
    : pre.ecoflow?.auto_ctrl?.ac_timer_off_at;
  const wasActive = curTimer !== null && curTimer !== undefined && Number(curTimer) > nowSec;

  const { ecoData, oukData } = await pollActiveStations(cfg, pre, fetchFn);

  if (wasActive) {
    const { state } = await updateState(
      cfg,
      (s) => {
        applyStationSnapshotToState(s, ecoData, oukData);
        if (isOuk) {
          s.oukitel = s.oukitel || {};
          s.oukitel.ac_timer_off_at = null;
        } else {
          s.ecoflow = s.ecoflow || {};
          s.ecoflow.auto_ctrl = s.ecoflow.auto_ctrl || {};
          s.ecoflow.auto_ctrl.ac_timer_off_at = null;
        }
      },
      fetchFn
    );
    const beforeMeta = structuredClone(state);
    await syncPinnedDashboard(cfg, state, ecoData, oukData, fetchFn);
    if (dashboardMetaChanged(beforeMeta, state)) {
      await updateState(cfg, (s) => applyDashboardMetaToState(s, state), fetchFn);
    }
    return { ok: true, message: `⏱ Таймер 220В ${label} отменён` };
  }

  // Activate 2-hour timer: ensure 220V inverter is turned ON if currently OFF
  if (isOuk) {
    if (!oukData?.api_ok || oukData.grid_status === "offline") {
      return { ok: false, message: "❌ Oukitel не в сети или не отвечает" };
    }
    if (Number(oukData.ac_enabled ?? pre.oukitel?.ac_enabled) !== 1) {
      const res = await setOukitelAcEnabled(cfg, pre, true, fetchFn);
      if (!res.ok) return { ok: false, message: `❌ ${res.error}` };
      oukData.ac_enabled = 1;
    }
  } else {
    if (!ecoData?.api_ok || ecoData.grid_status === "offline") {
      return { ok: false, message: "❌ EcoFlow не в сети или не отвечает" };
    }
    if (Number(ecoData.ac_enabled ?? pre.ecoflow?.auto_ctrl?.ac_enabled) !== 1) {
      const res = await setEcoFlowAcEnabled(cfg, 1, fetchFn);
      if (!res.ok) return { ok: false, message: `❌ ${res.error}` };
      ecoData.ac_enabled = 1;
    }
  }

  const offAt = nowSec + MANUAL_OVERRIDE_TTL_SEC;
  const { state } = await updateState(
    cfg,
    (s) => {
      applyStationSnapshotToState(s, ecoData, oukData);
      if (isOuk) {
        s.oukitel = s.oukitel || {};
        s.oukitel.ac_enabled = 1;
        s.oukitel.ac_timer_off_at = offAt;
      } else {
        s.ecoflow = s.ecoflow || {};
        s.ecoflow.auto_ctrl = s.ecoflow.auto_ctrl || {};
        s.ecoflow.auto_ctrl.ac_enabled = 1;
        s.ecoflow.auto_ctrl.ac_timer_off_at = offAt;
      }
    },
    fetchFn
  );
  const beforeMeta = structuredClone(state);
  await syncPinnedDashboard(cfg, state, ecoData, oukData, fetchFn);
  if (dashboardMetaChanged(beforeMeta, state)) {
    await updateState(cfg, (s) => applyDashboardMetaToState(s, state), fetchFn);
  }
  return {
    ok: true,
    message: `⏱ Розетки ${label} 220В включены до ${formatKyivHHMM(offAt)} (2 ч)`,
  };
}

async function handleToggleNightAc(cfg, target, fetchFn) {
  const isOuk = target === "ouk";
  const label = isOuk ? "Oukitel" : "EcoFlow";
  if ((isOuk && !cfg.oukitelActive) || (!isOuk && !cfg.ecoflowActive)) {
    return { ok: false, message: `ℹ️ ${label} не подключена.` };
  }
  if ((isOuk && !cfg.oukitelAutoControl) || (!isOuk && !cfg.ecoflowAutoControl)) {
    return { ok: false, message: `⚠️ Управление ${label} отключено.` };
  }

  const nowDate = new Date();
  const { dateStr, hourNum } = getKyivClock(nowDate);
  const inNightWindow = hourNum >= 0 && hourNum < 9;

  const pre = await loadState(cfg, fetchFn);
  const { ecoData, oukData } = await pollActiveStations(cfg, pre, fetchFn);
  const wasOn = isOuk ? Boolean(pre.oukitel?.night_ac_off) : Boolean(pre.ecoflow?.auto_ctrl?.night_ac_off);
  const nextNightOff = !wasOn;

  let turnedOffNow = false;
  let nightAppliedDate = null;
  let nightAutoOff = false;

  if (nextNightOff && inNightWindow && !pre.auto_control_paused) {
    if (isOuk && oukData?.api_ok && oukData.grid_status !== "offline") {
      nightAppliedDate = dateStr;
      if (Number(oukData.ac_enabled ?? pre.oukitel?.ac_enabled) === 1) {
        const res = await setOukitelAcEnabled(cfg, pre, false, fetchFn);
        if (res.ok) {
          oukData.ac_enabled = 0;
          turnedOffNow = true;
          nightAutoOff = true;
        }
      }
    } else if (!isOuk && ecoData?.api_ok && ecoData.grid_status !== "offline") {
      nightAppliedDate = dateStr;
      if (Number(ecoData.ac_enabled ?? pre.ecoflow?.auto_ctrl?.ac_enabled) === 1) {
        const res = await setEcoFlowAcEnabled(cfg, 0, fetchFn);
        if (res.ok) {
          ecoData.ac_enabled = 0;
          turnedOffNow = true;
          nightAutoOff = true;
        }
      }
    }
  }

  const { state } = await updateState(
    cfg,
    (s) => {
      applyStationSnapshotToState(s, ecoData, oukData);
      if (isOuk) {
        s.oukitel = s.oukitel || {};
        s.oukitel.night_ac_off = nextNightOff;
        s.oukitel.night_ac_auto_off = nextNightOff ? nightAutoOff : false;
        s.oukitel.night_ac_applied_date = nextNightOff ? nightAppliedDate : null;
        if (turnedOffNow) s.oukitel.ac_enabled = 0;
      } else {
        s.ecoflow = s.ecoflow || {};
        s.ecoflow.auto_ctrl = s.ecoflow.auto_ctrl || {};
        s.ecoflow.auto_ctrl.night_ac_off = nextNightOff;
        s.ecoflow.auto_ctrl.night_ac_auto_off = nextNightOff ? nightAutoOff : false;
        s.ecoflow.auto_ctrl.night_ac_applied_date = nextNightOff ? nightAppliedDate : null;
        if (turnedOffNow) s.ecoflow.auto_ctrl.ac_enabled = 0;
      }
    },
    fetchFn
  );

  const beforeMeta = structuredClone(state);
  await syncPinnedDashboard(cfg, state, ecoData, oukData, fetchFn);
  if (dashboardMetaChanged(beforeMeta, state)) {
    await updateState(cfg, (s) => applyDashboardMetaToState(s, state), fetchFn);
  }

  if (!nextNightOff) {
    return { ok: true, message: `☀️ Ночь ${label} (220В выкл 00–09): ВЫКЛ` };
  }
  if (turnedOffNow) {
    return { ok: true, message: `🌙 Ночь ${label}: ВКЛ — розетки 220В отключены до 09:00` };
  }
  return { ok: true, message: `✅ Ночь ${label} (220В выкл 00–09): ВКЛ` };
}

async function handleToggleEconomy(cfg, fetchFn) {
  if (!cfg.hasAutoControl) {
    return { ok: false, message: "⚠️ Нет активных станций с автоуправлением." };
  }
  const nowDate = new Date();
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const { hourNum } = getKyivClock(nowDate);
  const inNightTariff = hourNum >= 23 || hourNum < 6;

  const pre = await loadState(cfg, fetchFn);
  const nextEconomy = !Boolean(pre.economy_mode);
  const { ecoData, oukData } = await pollActiveStations(cfg, pre, fetchFn);
  const { outageSoon, isEmergency } = evaluateEconomyUrgency(pre, nowDate);
  const overrideActive = Number(pre.manual_override?.expires_at || 0) > nowSec;

  let detailNote = nextEconomy
    ? inNightTariff
      ? "ночной тариф, заряд разрешён"
      : "днём заряд на паузе до 23:00"
    : "обычный режим";
  let nextOukLim = null;
  let nextEcoMax = null;

  if (!pre.auto_control_paused && !overrideActive) {
    if (cfg.oukitelActive && cfg.oukitelAutoControl && oukData?.api_ok && oukData.grid_status !== "offline") {
      const gridAllows = oukData.grid_status === "on" || (oukData.grid_status === "unknown" && pre.dtek_cache?.status === "on");
      const curLim = oukData.ac_chg_limit ?? pre.oukitel?.ac_chg_limit;
      if (gridAllows) {
        let targetPct = null;
        if (nextEconomy) {
          const soc = Number(oukData.soc ?? pre.oukitel?.last_soc ?? 100);
          if (inNightTariff) {
            targetPct = outageSoon && soc < 85 ? 100 : 60;
          } else if (soc < 60 && (outageSoon || isEmergency)) {
            targetPct = 100;
            detailNote = "дозаряд <60% перед отключением";
          } else {
            targetPct = 0;
          }
        } else if (curLim === 0) {
          targetPct = 60;
        }
        if (targetPct !== null && targetPct !== curLim) {
          const res = await setOukitelChargeLimit(cfg, pre, targetPct, fetchFn);
          if (res.ok) {
            oukData.ac_chg_limit = targetPct;
            nextOukLim = targetPct;
          }
        }
      }
    }

    if (cfg.ecoflowActive && cfg.ecoflowAutoControl && ecoData?.api_ok && ecoData.grid_status !== "offline") {
      const minDsg = Number(ecoData.min_dsg_soc || 20);
      const curMax = ecoData.max_chg_soc ?? pre.ecoflow?.auto_ctrl?.max_chg_soc;
      let targetMax = null;
      let targetPause = null;
      if (nextEconomy) {
        const soc = ecoData.soc ?? pre.ecoflow?.last_soc;
        if (inNightTariff) {
          targetMax = 100;
          targetPause = 0;
        } else if (soc !== null && soc !== undefined && Number(soc) < 60 && (outageSoon || isEmergency)) {
          targetMax = 60;
          targetPause = 0;
          detailNote = "дозаряд <60% перед отключением";
        } else {
          targetMax = Math.max(50, minDsg);
          targetPause = 1;
        }
      } else {
        if (curMax !== null && curMax !== undefined && Number(curMax) < 85) {
          targetMax = 85;
        }
        if (Number(pre.ecoflow?.auto_ctrl?.chg_pause_flag || 0) === 1) {
          targetPause = 0;
        }
      }
      if (targetMax !== null && targetMax !== curMax) {
        const res = await setEcoFlowMaxChgSoc(cfg, targetMax, fetchFn);
        if (res.ok) nextEcoMax = res.max_chg_soc;
      }
      if (targetPause !== null && targetPause !== Number(pre.ecoflow?.auto_ctrl?.chg_pause_flag || 0)) {
        const w = pre.ecoflow?.auto_ctrl?.ac_chg_watts || cfg.ecoflowQuietWatts;
        const pRes = await setEcoFlowAcChargeWatts(cfg, w, fetchFn, targetPause);
        if (pRes.ok) {
          pre._nextEcoPause = targetPause;
        }
      }
    }
  }

  const { state } = await updateState(
    cfg,
    (s) => {
      applyStationSnapshotToState(s, ecoData, oukData);
      s.economy_mode = nextEconomy;
      if (nextOukLim !== null) s.oukitel.ac_chg_limit = nextOukLim;
      if (nextEcoMax !== null && s.ecoflow?.auto_ctrl) s.ecoflow.auto_ctrl.max_chg_soc = nextEcoMax;
      if (pre._nextEcoPause !== undefined && s.ecoflow?.auto_ctrl) {
        s.ecoflow.auto_ctrl.chg_pause_flag = pre._nextEcoPause;
      }
    },
    fetchFn
  );

  const beforeMeta = structuredClone(state);
  await syncPinnedDashboard(cfg, state, ecoData, oukData, fetchFn);
  if (dashboardMetaChanged(beforeMeta, state)) {
    await updateState(cfg, (s) => applyDashboardMetaToState(s, state), fetchFn);
  }

  return {
    ok: true,
    message: nextEconomy ? `💸 Экономия (23–06) ВКЛ: ${detailNote}` : "⚖️ Экономия (23–06) ВЫКЛ",
  };
}

async function handleOukitelPortAsk(cfg, cqId, messageId, port, fetchFn) {
  if (!cfg.oukitelActive) {
    await answerCallbackQuery(cfg, cqId, "OUKITEL не подключена", false, fetchFn);
    return;
  }
  if (!cfg.oukitelAutoControl) {
    await answerCallbackQuery(
      cfg,
      cqId,
      "⚠️ Управление OUKITEL отключено (OUKITEL_AUTO_CONTROL=false)",
      true,
      fetchFn
    );
    return;
  }
  const isDc = port === "dc";
  const field = isDc ? "dc_enabled" : "ac_enabled";
  if (messageId) {
    const state = await loadState(cfg, fetchFn).catch(() => null);
    const curVal = state?.oukitel?.[field] ?? null;
    await editMessageReplyMarkup(
      cfg,
      cfg.telegramChatId,
      messageId,
      buildConfirmAcKeyboard("ouk", curVal, port),
      fetchFn
    );
  }
  const askText = isDc
    ? "Нажмите «Да», чтобы переключить USB / 12В"
    : "Нажмите «Да», чтобы переключить розетки 220В";
  await answerCallbackQuery(cfg, cqId, askText, false, fetchFn);
}

async function handleOukitelPortConfirm(cfg, cqId, messageId, port, fetchFn) {
  const isDc = port === "dc";
  const field = isDc ? "dc_enabled" : "ac_enabled";
  const labelHuman = isDc ? "USB / 12В" : "220В";
  const state = await loadState(cfg, fetchFn);
  const restoreKb = async () => {
    if (messageId) {
      await editMessageReplyMarkup(
        cfg,
        cfg.telegramChatId,
        messageId,
        buildDashboardKeyboard(cfg, state),
        fetchFn
      );
    }
  };

  if (!cfg.oukitelActive || !cfg.oukitelAutoControl) {
    await restoreKb();
    await answerCallbackQuery(
      cfg,
      cqId,
      "⚠️ Управление OUKITEL отключено (OUKITEL_AUTO_CONTROL=false)",
      true,
      fetchFn
    );
    return;
  }

  const prevOukToken = state.oukitel?.token || null;
  const oukData = await fetchOukitelStatus(cfg, state, fetchFn, false);
  const persistTokenIfChanged = async () => {
    const curTok = state.oukitel?.token;
    if (curTok && curTok !== prevOukToken) {
      const curExp = state.oukitel?.token_expires_at;
      await updateState(
        cfg,
        (s) => {
          s.oukitel = s.oukitel || {};
          s.oukitel.token = curTok;
          if (curExp) s.oukitel.token_expires_at = curExp;
        },
        fetchFn
      ).catch(() => null);
    }
  };
  if (!oukData.api_ok || oukData.grid_status === "offline") {
    await persistTokenIfChanged();
    await restoreKb();
    await answerCallbackQuery(cfg, cqId, "❌ OUKITEL не в сети или не отвечает", true, fetchFn);
    return;
  }

  const currentVal =
    oukData[field] !== null && oukData[field] !== undefined
      ? oukData[field]
      : state.oukitel?.[field];
  if (currentVal === null || currentVal === undefined) {
    await persistTokenIfChanged();
    await restoreKb();
    await answerCallbackQuery(
      cfg,
      cqId,
      `❌ Не удалось определить текущее состояние ${labelHuman} OUKITEL`,
      true,
      fetchFn
    );
    return;
  }

  const targetVal = Number(currentVal) === 1 ? 0 : 1;
  const res = isDc
    ? await setOukitelDcEnabled(cfg, state, targetVal === 1, fetchFn)
    : await setOukitelAcEnabled(cfg, state, targetVal === 1, fetchFn);
  if (!res.ok) {
    await persistTokenIfChanged();
    await restoreKb();
    await answerCallbackQuery(cfg, cqId, `❌ ${res.error}`, true, fetchFn);
    return;
  }

  oukData[field] = targetVal;
  if (res.token) oukData.token = res.token;
  if (res.token_expires_at) oukData.token_expires_at = res.token_expires_at;

  const ecoData = cfg.ecoflowActive ? await fetchEcoFlowStatus(cfg, fetchFn) : null;
  const { state: updated } = await updateState(
    cfg,
    (s) => {
      applyStationSnapshotToState(s, ecoData, oukData);
      s.oukitel[field] = targetVal;
    },
    fetchFn
  );
  const beforeMeta = structuredClone(updated);
  await syncPinnedDashboard(cfg, updated, ecoData, oukData, fetchFn);
  if (messageId && Number(messageId) !== Number(updated.pinned_message_id)) {
    await editMessageReplyMarkup(
      cfg,
      cfg.telegramChatId,
      messageId,
      buildDashboardKeyboard(cfg, updated),
      fetchFn
    ).catch(() => null);
  }
  if (dashboardMetaChanged(beforeMeta, updated)) {
    await updateState(
      cfg,
      (s) => {
        applyDashboardMetaToState(s, updated);
      },
      fetchFn
    );
  }

  const toastMsg = isDc
    ? targetVal === 1
      ? "✅ USB / 12В Oukitel ВКЛЮЧЕНЫ"
      : "⭕ USB / 12В Oukitel ВЫКЛЮЧЕНЫ"
    : targetVal === 1
      ? "✅ Розетки Oukitel 220В ВКЛЮЧЕНЫ"
      : "⭕ Розетки Oukitel 220В ВЫКЛЮЧЕНЫ";
  await answerCallbackQuery(cfg, cqId, toastMsg, false, fetchFn);
}

async function refreshPinnedKeyboardOnly(cfg, state, nowDate, fetchFn) {
  if (!state?.pinned_message_id) return;
  await editMessageReplyMarkup(
    cfg,
    cfg.telegramChatId,
    state.pinned_message_id,
    buildDashboardKeyboard(cfg, state, nowDate),
    fetchFn
  ).catch(() => null);
}

async function handleRichieFeedAction(cfg, cq, messageId, source, fetchFn) {
  const nowDate = new Date();
  const actorName = formatRichieActorName(cq?.from);
  const { state, result } = await updateState(
    cfg,
    (s) => recordRichieFeeding(s, { actorName, source, nowDate }),
    fetchFn
  );

  if (!result.ok) {
    if (result.status === "already_full") {
      if (source === "reminder" && messageId) {
        await editMessageReplyMarkup(
          cfg,
          cfg.telegramChatId,
          messageId,
          { inline_keyboard: [] },
          fetchFn
        ).catch(() => null);
      }
      await refreshPinnedKeyboardOnly(cfg, state, nowDate, fetchFn);
      await answerCallbackQuery(cfg, cq.id, "✅ Ричи сегодня уже покормлен 3/3!", false, fetchFn);
      return;
    }
    if (result.status === "double_tap_guard") {
      const hhmm = formatKyivHHMM(result.lastAt);
      await answerCallbackQuery(
        cfg,
        cq.id,
        `⏳ Ричи только что покормили в ${hhmm} (${result.elapsedMin} мин назад)`,
        false,
        fetchFn
      );
      return;
    }
    await answerCallbackQuery(cfg, cq.id, "⚠️ Не удалось обновить статус Ричи", false, fetchFn);
    return;
  }

  const confirmHtml = buildRichieFedConfirmationHtml(result);
  const clearOldButtons = async (msgId) => {
    if (!msgId || Number(msgId) === Number(messageId)) return;
    await editMessageReplyMarkup(
      cfg,
      cfg.telegramChatId,
      msgId,
      { inline_keyboard: [] },
      fetchFn
    ).catch(() => null);
  };

  if (source === "reminder" && messageId) {
    await editMessageText(
      cfg,
      cfg.telegramChatId,
      messageId,
      confirmHtml,
      { replyMarkup: { inline_keyboard: [] } },
      fetchFn
    ).catch(() => null);
    await clearOldButtons(result.prevRemindMsgId);
    await clearOldButtons(result.prevNudgeMsgId);
    await clearOldButtons(result.prevMorningPingMsgId);
  } else {
    if (result.prevRemindMsgId) {
      await editMessageText(
        cfg,
        cfg.telegramChatId,
        result.prevRemindMsgId,
        confirmHtml,
        { replyMarkup: { inline_keyboard: [] } },
        fetchFn
      ).catch(() => null);
    }
    await clearOldButtons(result.prevNudgeMsgId);

    const isFromMorningPing =
      messageId &&
      result.prevMorningPingMsgId &&
      Number(messageId) === Number(result.prevMorningPingMsgId);
    const isFromStatusCard =
      messageId &&
      Number(messageId) !== Number(state.pinned_message_id) &&
      !isFromMorningPing;

    if (isFromMorningPing) {
      await editMessageText(
        cfg,
        cfg.telegramChatId,
        messageId,
        confirmHtml,
        { replyMarkup: { inline_keyboard: [] } },
        fetchFn
      ).catch(() => null);
    } else if (isFromStatusCard) {
      await editMessageText(
        cfg,
        cfg.telegramChatId,
        messageId,
        buildRichieStatusMessage(state, nowDate),
        { replyMarkup: buildRichieStatusKeyboard(state, nowDate) },
        fetchFn
      ).catch(() => null);
      await clearOldButtons(result.prevMorningPingMsgId);
    } else {
      await clearOldButtons(result.prevMorningPingMsgId);
      await sendMessage(
        cfg,
        cfg.telegramChatId,
        confirmHtml,
        { disableNotification: true },
        fetchFn
      ).catch(() => null);
    }
  }

  await refreshPinnedKeyboardOnly(cfg, state, nowDate, fetchFn);

  let toast;
  if (result.completedToday) {
    toast = "✅ Ричи покормлен (3/3) — на сегодня всё!";
  } else if (result.nextRemindAt) {
    toast = `✅ Покормил (${result.count}/3) · напомню в ${formatKyivHHMM(result.nextRemindAt)}`;
  } else {
    toast = `✅ Покормил (${result.count}/3) · после 12:00 без таймера`;
  }
  await answerCallbackQuery(cfg, cq.id, toast, false, fetchFn);
}

async function handleRichieSnoozeAction(cfg, cq, messageId, fetchFn) {
  const nowDate = new Date();
  const actorName = formatRichieActorName(cq?.from);
  const { state, result } = await updateState(
    cfg,
    (s) => snoozeRichieReminder(s, { actorName, nowDate }),
    fetchFn
  );

  if (!result.ok) {
    if (messageId) {
      await editMessageReplyMarkup(
        cfg,
        cfg.telegramChatId,
        messageId,
        { inline_keyboard: [] },
        fetchFn
      ).catch(() => null);
    }
    await refreshPinnedKeyboardOnly(cfg, state, nowDate, fetchFn);
    await answerCallbackQuery(cfg, cq.id, "✅ Ричи сегодня уже покормлен 3/3!", false, fetchFn);
    return;
  }

  const hhmm = formatKyivHHMM(result.nextRemindAt);
  if (messageId) {
    await editMessageText(
      cfg,
      cfg.telegramChatId,
      messageId,
      `⏳ <b>Отложено на 15 мин</b> (${escapeHtml(actorName)})\n🔔 Повторное напоминание придёт в <b>${hhmm}</b>`,
      { replyMarkup: buildRichieSnoozedKeyboard() },
      fetchFn
    ).catch(() => null);
  }
  for (const oldId of [result.prevRemindMsgId, result.prevNudgeMsgId]) {
    if (oldId && Number(oldId) !== Number(messageId)) {
      await editMessageReplyMarkup(
        cfg,
        cfg.telegramChatId,
        oldId,
        { inline_keyboard: [] },
        fetchFn
      ).catch(() => null);
    }
  }
  await refreshPinnedKeyboardOnly(cfg, state, nowDate, fetchFn);
  await answerCallbackQuery(cfg, cq.id, `⏰ Напомню через 15 мин (в ${hhmm})`, false, fetchFn);
}

export async function runRichieCronTick(cfg, nowDate = new Date(), fetchFn = fetch) {
  if (!cfg.telegramBotToken || !cfg.telegramChatId || !cfg.gistId || !cfg.gistToken) {
    return { ok: true, skipped: true };
  }

  const state = await loadState(cfg, fetchFn);
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const { hourNum } = getKyivRichieClock(nowDate);
  const norm = normalizeRichieForDay(state?.richie, nowDate);

  if (norm.rolledOver) {
    const { state: resetSt } = await updateState(
      cfg,
      (s) => {
        s.richie = normalizeRichieForDay(s.richie, nowDate).state;
      },
      fetchFn
    );
    await refreshPinnedKeyboardOnly(cfg, resetSt, nowDate, fetchFn);
    return { ok: true, action: "daily_reset" };
  }

  // 1. Due 6h / 15m reminder
  if (norm.state.next_remind_at && nowSec >= norm.state.next_remind_at) {
    const { state: claimedState, result: claim } = await updateState(
      cfg,
      (s) => {
        const n = normalizeRichieForDay(s.richie, nowDate);
        s.richie = n.state;
        if (s.richie.count >= 3 || !s.richie.next_remind_at || nowSec < s.richie.next_remind_at) {
          if (s.richie.count >= 3) s.richie.next_remind_at = null;
          return { due: false };
        }
        const snapshot = structuredClone(s.richie);
        s.richie.next_remind_at = null;
        s.richie.remind_kind = null;
        s.richie.last_reminded_at = nowSec;
        s.richie.nudge_sent_for_meal = null;
        return { due: true, snapshot };
      },
      fetchFn
    );

    if (!claim?.due) {
      return { ok: true, action: "already_handled" };
    }

    const sent = await sendMessage(
      cfg,
      cfg.telegramChatId,
      buildRichieReminderMessage(claim.snapshot),
      {
        disableNotification: false,
        replyMarkup: buildRichieReminderKeyboard(),
      },
      fetchFn
    );

    let latestState = claimedState;
    if (sent?.message_id) {
      const res2 = await updateState(
        cfg,
        (s) => {
          s.richie = normalizeRichieForDay(s.richie, nowDate).state;
          s.richie.active_remind_msg_id = sent.message_id;
        },
        fetchFn
      );
      latestState = res2.state;
    }
    await refreshPinnedKeyboardOnly(cfg, latestState, nowDate, fetchFn);
    return { ok: true, action: "reminded", messageId: sent?.message_id ?? null };
  }

  // 2. 11:00 Kyiv safety check-in if breakfast (0/3) hasn't been logged yet
  if (
    hourNum === RICHIE_MORNING_PING_HOUR &&
    norm.state.count === 0 &&
    !norm.state.morning_ping_sent &&
    !norm.state.active_remind_msg_id
  ) {
    const { result: claim } = await updateState(
      cfg,
      (s) => {
        const n = normalizeRichieForDay(s.richie, nowDate);
        s.richie = n.state;
        if (s.richie.count > 0 || s.richie.morning_ping_sent) {
          return { due: false };
        }
        s.richie.morning_ping_sent = true;
        return { due: true };
      },
      fetchFn
    );

    if (!claim?.due) {
      return { ok: true, action: "already_handled" };
    }

    const sent = await sendMessage(
      cfg,
      cfg.telegramChatId,
      buildRichieMorningPingMessage(),
      {
        disableNotification: false,
        replyMarkup: buildRichieMorningPingKeyboard(),
      },
      fetchFn
    );

    if (sent?.message_id) {
      await updateState(
        cfg,
        (s) => {
          s.richie = normalizeRichieForDay(s.richie, nowDate).state;
          s.richie.morning_ping_msg_id = sent.message_id;
        },
        fetchFn
      );
    }
    return { ok: true, action: "morning_ping", messageId: sent?.message_id ?? null };
  }

  // 3. 30-min single follow-up nudge if a reminder hasn't been answered
  const nextMeal = norm.state.count + 1;
  if (
    norm.state.active_remind_msg_id &&
    !norm.state.next_remind_at &&
    norm.state.count < 3 &&
    norm.state.last_reminded_at &&
    nowSec - norm.state.last_reminded_at >= RICHIE_NUDGE_DELAY_SEC &&
    norm.state.nudge_sent_for_meal !== nextMeal
  ) {
    const { result: claim } = await updateState(
      cfg,
      (s) => {
        const n = normalizeRichieForDay(s.richie, nowDate);
        s.richie = n.state;
        const meal = s.richie.count + 1;
        if (
          !s.richie.active_remind_msg_id ||
          s.richie.next_remind_at ||
          s.richie.count >= 3 ||
          !s.richie.last_reminded_at ||
          nowSec - s.richie.last_reminded_at < RICHIE_NUDGE_DELAY_SEC ||
          s.richie.nudge_sent_for_meal === meal
        ) {
          return { due: false };
        }
        s.richie.nudge_sent_for_meal = meal;
        return { due: true, snapshot: structuredClone(s.richie) };
      },
      fetchFn
    );

    if (!claim?.due) {
      return { ok: true, action: "already_handled" };
    }

    const sent = await sendMessage(
      cfg,
      cfg.telegramChatId,
      buildRichieNudgeMessage(claim.snapshot),
      {
        disableNotification: false,
        replyToMessageId: claim.snapshot.active_remind_msg_id,
        replyMarkup: buildRichieReminderKeyboard(),
      },
      fetchFn
    );

    if (sent?.message_id) {
      await updateState(
        cfg,
        (s) => {
          s.richie = normalizeRichieForDay(s.richie, nowDate).state;
          s.richie.active_nudge_msg_id = sent.message_id;
        },
        fetchFn
      );
    }
    return { ok: true, action: "nudged", messageId: sent?.message_id ?? null };
  }

  return { ok: true, action: "idle" };
}

async function handleCallbackQuery(cfg, cq, fetchFn) {
  const cqId = cq.id;
  const data = String(cq.data || "");
  const messageId = cq.message?.message_id;

  try {
    return await handleCallbackQueryInner(cfg, cq, cqId, data, messageId, fetchFn);
  } catch (err) {
    const safeMsg = redactText(err?.message || "Временная ошибка", cfg);
    await answerCallbackQuery(cfg, cqId, `❌ ${safeMsg}`.slice(0, 190), true, fetchFn);
    throw err;
  }
}

async function handleCallbackQueryInner(cfg, cq, cqId, data, messageId, fetchFn) {
  if (data === "cb:refresh_stations") {
    const preState = await loadState(cfg, fetchFn);
    const beforeMeta = structuredClone(preState);
    const { ecoData, oukData } = await pollActiveStations(cfg, preState, fetchFn, { wakeOukitel: true });
    applyStationSnapshotToState(preState, ecoData, oukData);
    await syncPinnedDashboard(cfg, preState, ecoData, oukData, fetchFn);
    const state = await persistDashboardAndStationDiff(
      cfg,
      beforeMeta,
      preState,
      ecoData,
      oukData,
      fetchFn
    );

    const fmtToastPart = (label, d) => {
      if (!d || !d.api_ok) return `${label} не отвечает`;
      const socStr = d.soc !== null && d.soc !== undefined ? `${d.soc}%` : "?%";
      const gStr =
        d.grid_status === "on"
          ? "220В"
          : d.grid_status === "off"
            ? "АКБ"
            : d.grid_status === "unknown"
              ? "0 Вт"
              : "офлайн";
      return `${label} ${socStr} (${gStr})`;
    };

    let toast;
    if (cfg.ecoflowActive && cfg.oukitelActive) {
      toast = `Обновлено: ${fmtToastPart("EF", ecoData)} | ${fmtToastPart("OUK", oukData)}`;
    } else if (cfg.ecoflowActive && ecoData) {
      toast = ecoData.api_ok
        ? `Обновлено: ${fmtToastPart("EF", ecoData)}`
        : "Обновлено: EcoFlow не отвечает";
    } else if (cfg.oukitelActive && oukData) {
      toast = oukData.api_ok
        ? `Обновлено: ${fmtToastPart("OUK", oukData)}`
        : "Обновлено: OUKITEL не отвечает";
    } else {
      toast = `Обновлено: ${statusToRu(state.dtek_cache?.status || "dtek_unavailable")}`;
    }
    await answerCallbackQuery(cfg, cqId, toast, false, fetchFn);
    return;
  }

  if (data === "cb:refresh_dtek") {
    const nowSec = Math.floor(Date.now() / 1000);
    const state = await loadState(cfg, fetchFn);
    const lastTrig = Number(state.last_manual_dtek_trigger || 0);
    const elapsed = nowSec - lastTrig;
    if (lastTrig > 0 && elapsed < DTEK_COOLDOWN_SEC) {
      const remain = Math.max(1, DTEK_COOLDOWN_SEC - elapsed);
      await answerCallbackQuery(
        cfg,
        cqId,
        `⏳ Подождите еще ${remain} сек (лимит 1 раз в 2 мин)`,
        false,
        fetchFn
      );
      return;
    }

    const disp = await triggerForceDtekDispatch(cfg, fetchFn);
    if (!disp.ok) {
      await answerCallbackQuery(
        cfg,
        cqId,
        `❌ Не удалось запустить ДТЭК (${disp.status || "err"})`,
        true,
        fetchFn
      );
      return;
    }

    await updateState(
      cfg,
      (s) => {
        s.last_manual_dtek_trigger = nowSec;
      },
      fetchFn
    );
    await answerCallbackQuery(
      cfg,
      cqId,
      "Запросил свежий ДТЭК, табло обновится через ~40 сек",
      false,
      fetchFn
    );
    return;
  }

  if (data === "cb:ouk_ac_ask" || data === "cb:ouk_dc_ask") {
    await handleOukitelPortAsk(cfg, cqId, messageId, data === "cb:ouk_dc_ask" ? "dc" : "ac", fetchFn);
    return;
  }

  if (data === "cb:ouk_ac_confirm" || data === "cb:ouk_dc_confirm") {
    await handleOukitelPortConfirm(cfg, cqId, messageId, data === "cb:ouk_dc_confirm" ? "dc" : "ac", fetchFn);
    return;
  }

  if (data === "cb:ouk_chg_25" || data === "cb:ouk_chg_60" || data === "cb:ouk_chg_100") {
    const pct = Number(data.split("_").pop());
    const res = await handleOukitelChargePreset(cfg, pct, fetchFn);
    await answerCallbackQuery(cfg, cqId, res.message, !res.ok, fetchFn);
    return;
  }

  if (data === "cb:ef_ac_ask") {
    if (!cfg.ecoflowActive) {
      await answerCallbackQuery(cfg, cqId, "EcoFlow не подключена", false, fetchFn);
      return;
    }
    if (!cfg.ecoflowAutoControl) {
      await answerCallbackQuery(
        cfg,
        cqId,
        "⚠️ Управление EcoFlow отключено (ECOFLOW_AUTO_CONTROL=false)",
        true,
        fetchFn
      );
      return;
    }
    if (messageId) {
      const state = await loadState(cfg, fetchFn).catch(() => null);
      const curEfAc = state?.ecoflow?.auto_ctrl?.ac_enabled ?? null;
      await editMessageReplyMarkup(
        cfg,
        cfg.telegramChatId,
        messageId,
        buildConfirmAcKeyboard("ef", curEfAc),
        fetchFn
      );
    }
    await answerCallbackQuery(cfg, cqId, "Нажмите «Да», чтобы переключить розетки EcoFlow 220В", false, fetchFn);
    return;
  }

  if (data === "cb:ef_ac_confirm") {
    const state = await loadState(cfg, fetchFn);
    const restoreKb = async () => {
      if (messageId) {
        await editMessageReplyMarkup(
          cfg,
          cfg.telegramChatId,
          messageId,
          buildDashboardKeyboard(cfg, state),
          fetchFn
        );
      }
    };

    if (!cfg.ecoflowActive || !cfg.ecoflowAutoControl) {
      await restoreKb();
      await answerCallbackQuery(
        cfg,
        cqId,
        "⚠️ Управление EcoFlow отключено (ECOFLOW_AUTO_CONTROL=false)",
        true,
        fetchFn
      );
      return;
    }

    const ecoData = await fetchEcoFlowStatus(cfg, fetchFn);
    if (!ecoData.api_ok || ecoData.grid_status === "offline") {
      await restoreKb();
      await answerCallbackQuery(cfg, cqId, "❌ EcoFlow не в сети или не отвечает", true, fetchFn);
      return;
    }

    const currentAc =
      ecoData.ac_enabled !== null && ecoData.ac_enabled !== undefined
        ? ecoData.ac_enabled
        : state.ecoflow?.auto_ctrl?.ac_enabled;
    if (currentAc === null || currentAc === undefined) {
      await restoreKb();
      await answerCallbackQuery(
        cfg,
        cqId,
        "❌ Не удалось определить текущее состояние 220В",
        true,
        fetchFn
      );
      return;
    }

    const targetAc = Number(currentAc) === 1 ? 0 : 1;
    const cmdRes = await setEcoFlowAcEnabled(cfg, targetAc, fetchFn);
    if (!cmdRes.ok) {
      await restoreKb();
      await answerCallbackQuery(cfg, cqId, `❌ ${cmdRes.error}`, true, fetchFn);
      return;
    }

    ecoData.ac_enabled = targetAc;
    const oukData = cfg.oukitelActive ? await fetchOukitelStatus(cfg, state, fetchFn, false) : null;
    const { state: updated } = await updateState(
      cfg,
      (s) => {
        applyStationSnapshotToState(s, ecoData, oukData);
        s.ecoflow.auto_ctrl.ac_enabled = targetAc;
      },
      fetchFn
    );
    const beforeMeta = structuredClone(updated);
    await syncPinnedDashboard(cfg, updated, ecoData, oukData, fetchFn);
    if (messageId && Number(messageId) !== Number(updated.pinned_message_id)) {
      await editMessageReplyMarkup(
        cfg,
        cfg.telegramChatId,
        messageId,
        buildDashboardKeyboard(cfg, updated),
        fetchFn
      ).catch(() => null);
    }
    if (dashboardMetaChanged(beforeMeta, updated)) {
      await updateState(
        cfg,
        (s) => {
          applyDashboardMetaToState(s, updated);
        },
        fetchFn
      );
    }

    await answerCallbackQuery(
      cfg,
      cqId,
      `✅ EcoFlow 220В: ${targetAc === 1 ? "ВКЛ" : "ВЫКЛ"}`,
      false,
      fetchFn
    );
    return;
  }

  if (data === "cb:cancel") {
    const state = await loadState(cfg, fetchFn);
    if (messageId) {
      await editMessageReplyMarkup(
        cfg,
        cfg.telegramChatId,
        messageId,
        buildDashboardKeyboard(cfg, state),
        fetchFn
      );
    }
    await answerCallbackQuery(cfg, cqId, "Отменено", false, fetchFn);
    return;
  }

  if (data === "cb:ef_turbo" || data === "cb:ef_med" || data === "cb:ef_quiet") {
    const modeName = data === "cb:ef_turbo" ? "turbo" : data === "cb:ef_med" ? "med" : "quiet";
    const res = await handleChargePreset(cfg, modeName, fetchFn);
    await answerCallbackQuery(cfg, cqId, res.message, !res.ok, fetchFn);
    return;
  }

  if (data === "cb:ouk_ac_timer" || data === "cb:ef_ac_timer") {
    const res = await handleToggleAcTimer(cfg, data === "cb:ouk_ac_timer" ? "ouk" : "ef", fetchFn);
    await answerCallbackQuery(cfg, cqId, res.message, !res.ok, fetchFn);
    return;
  }

  if (data === "cb:ouk_night_ac" || data === "cb:ef_night_ac") {
    const res = await handleToggleNightAc(cfg, data === "cb:ouk_night_ac" ? "ouk" : "ef", fetchFn);
    await answerCallbackQuery(cfg, cqId, res.message, !res.ok, fetchFn);
    return;
  }

  if (data === "cb:toggle_economy") {
    const res = await handleToggleEconomy(cfg, fetchFn);
    await answerCallbackQuery(cfg, cqId, res.message, !res.ok, fetchFn);
    return;
  }

  if (data === "cb:toggle_auto") {
    if (!cfg.hasAutoControl) {
      await answerCallbackQuery(cfg, cqId, "Нет активных станций с автоуправлением", false, fetchFn);
      return;
    }
    const { state } = await updateState(
      cfg,
      (s) => {
        s.auto_control_paused = !Boolean(s.auto_control_paused);
      },
      fetchFn
    );
    const beforeMeta = structuredClone(state);
    const { ecoData, oukData } = await pollActiveStations(cfg, state, fetchFn);
    applyStationSnapshotToState(state, ecoData, oukData);
    await syncPinnedDashboard(cfg, state, ecoData, oukData, fetchFn);
    await persistDashboardAndStationDiff(cfg, beforeMeta, state, ecoData, oukData, fetchFn);

    const toast = state.auto_control_paused ? "⏸ Автоправила на паузе" : "🤖 Автоправила включены";
    await answerCallbackQuery(cfg, cqId, toast, false, fetchFn);
    return;
  }

  if (data === "cb:richie_panel") {
    await handleRichieFeedAction(cfg, cq, messageId, "panel", fetchFn);
    return;
  }

  if (data === "cb:richie_feed") {
    await handleRichieFeedAction(cfg, cq, messageId, "reminder", fetchFn);
    return;
  }

  if (data === "cb:richie_snooze_15") {
    await handleRichieSnoozeAction(cfg, cq, messageId, fetchFn);
    return;
  }

  if (data === "cb:richie_reset_ask") {
    if (messageId) {
      await editMessageReplyMarkup(
        cfg,
        cfg.telegramChatId,
        messageId,
        buildRichieResetConfirmKeyboard(),
        fetchFn
      ).catch(() => null);
    }
    await answerCallbackQuery(cfg, cqId, "Подтвердите сброс за сегодня", false, fetchFn);
    return;
  }

  if (data === "cb:richie_reset_confirm") {
    const nowDate = new Date();
    const { state, result } = await updateState(
      cfg,
      (s) => resetRichieToday(s, nowDate),
      fetchFn
    );
    for (const oldId of [result.prevRemindMsgId, result.prevNudgeMsgId, result.prevMorningPingMsgId]) {
      if (oldId) {
        await editMessageReplyMarkup(
          cfg,
          cfg.telegramChatId,
          oldId,
          { inline_keyboard: [] },
          fetchFn
        ).catch(() => null);
      }
    }
    if (messageId) {
      await editMessageText(
        cfg,
        cfg.telegramChatId,
        messageId,
        buildRichieStatusMessage(state, nowDate),
        { replyMarkup: buildRichieStatusKeyboard(state, nowDate) },
        fetchFn
      ).catch(() => null);
    }
    await refreshPinnedKeyboardOnly(cfg, state, nowDate, fetchFn);
    await answerCallbackQuery(cfg, cqId, "🔄 Счётчик Ричи на сегодня сброшен (0/3)", false, fetchFn);
    return;
  }

  if (data === "cb:richie_reset_cancel") {
    const nowDate = new Date();
    const state = await loadState(cfg, fetchFn);
    if (messageId) {
      await editMessageReplyMarkup(
        cfg,
        cfg.telegramChatId,
        messageId,
        buildRichieStatusKeyboard(state, nowDate),
        fetchFn
      ).catch(() => null);
    }
    await answerCallbackQuery(cfg, cqId, "Отменено", false, fetchFn);
    return;
  }

  await answerCallbackQuery(cfg, cqId, "Неизвестная команда", false, fetchFn);
}

async function handleSlashCommand(cfg, message, fetchFn) {
  const text = String(message.text || "").trim();
  const match = text.match(/^\/([a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s|$)/);
  if (!match) return;

  const cmd = match[1].toLowerCase();
  const quiet = isQuietHoursKyiv();

  if (cmd === "status") {
    let state = await loadState(cfg, fetchFn);
    const { ecoData, oukData } = await pollActiveStations(cfg, state, fetchFn, { wakeOukitel: true });
    if (ecoData || oukData) {
      const res = await updateState(
        cfg,
        (s) => {
          applyStationSnapshotToState(s, ecoData, oukData);
        },
        fetchFn
      );
      state = res.state;
    }
    const body = buildStatusMessage(cfg, state.dtek_cache, ecoData, state, new Date(), oukData);
    await sendMessage(cfg, cfg.telegramChatId, body, { disableNotification: quiet }, fetchFn);
    return;
  }

  if (cmd === "schedule") {
    const state = await loadState(cfg, fetchFn);
    const body = buildScheduleMessage(state.dtek_cache);
    await sendMessage(cfg, cfg.telegramChatId, body, { disableNotification: quiet }, fetchFn);
    return;
  }

  if (cmd === "panel") {
    const state = await loadState(cfg, fetchFn);
    const beforeMeta = structuredClone(state);
    const { ecoData, oukData } = await pollActiveStations(cfg, state, fetchFn, { wakeOukitel: true });
    applyStationSnapshotToState(state, ecoData, oukData);
    const pinnedId = await syncPinnedDashboard(cfg, state, ecoData, oukData, fetchFn);
    await persistDashboardAndStationDiff(cfg, beforeMeta, state, ecoData, oukData, fetchFn);
    await sendMessage(
      cfg,
      cfg.telegramChatId,
      "📌 Закреплённое табло обновлено.",
      {
        disableNotification: quiet,
        replyToMessageId: pinnedId || undefined,
      },
      fetchFn
    );
    return;
  }

  if (cmd === "diag") {
    const t0 = Date.now();
    const state = await loadState(cfg, fetchFn);
    const gistMs = Date.now() - t0;

    let ecoData = null;
    let ecoMs = 0;
    if (cfg.ecoflowActive) {
      const te = Date.now();
      ecoData = await fetchEcoFlowStatus(cfg, fetchFn);
      ecoMs = Date.now() - te;
    }

    let oukData = null;
    let oukMs = 0;
    if (cfg.oukitelActive) {
      const to = Date.now();
      oukData = await fetchOukitelStatus(cfg, state, fetchFn);
      oukMs = Date.now() - to;
    }

    const body = buildDiagMessage(
      cfg,
      state,
      { gistMs, ecoMs, oukMs },
      ecoData,
      oukData,
      new Date()
    );
    await sendMessage(cfg, cfg.telegramChatId, body, { disableNotification: quiet }, fetchFn);
    return;
  }

  if (cmd === "richie") {
    const nowDate = new Date();
    const state = await loadState(cfg, fetchFn);
    await sendMessage(
      cfg,
      cfg.telegramChatId,
      buildRichieStatusMessage(state, nowDate),
      {
        disableNotification: quiet,
        replyMarkup: buildRichieStatusKeyboard(state, nowDate),
      },
      fetchFn
    );
    return;
  }

  if (cmd === "turbo" || cmd === "quiet") {
    const res = cfg.ecoflowActive
      ? await handleChargePreset(cfg, cmd, fetchFn)
      : cfg.oukitelActive
        ? await handleOukitelChargePreset(cfg, cmd === "turbo" ? 100 : 25, fetchFn)
        : await handleChargePreset(cfg, cmd, fetchFn);
    await sendMessage(
      cfg,
      cfg.telegramChatId,
      res.message,
      { disableNotification: quiet },
      fetchFn
    );
  }
}

export async function handleUpdate(cfg, update, fetchFn = fetch) {
  if (!update || typeof update !== "object") {
    return { ok: true, ignored: true, reason: "invalid_update" };
  }

  const chatId =
    update.message?.chat?.id ??
    update.callback_query?.message?.chat?.id ??
    null;

  if (
    cfg.telegramChatIdNum === null ||
    chatId === null ||
    Number(chatId) !== cfg.telegramChatIdNum
  ) {
    const msg = update.message;
    if (
      msg &&
      msg.chat?.type === "private" &&
      msg.from?.id &&
      typeof msg.text === "string" &&
      /^\/(start|pult|app)(?:@[a-zA-Z0-9_]+)?(?:\s|$)/i.test(msg.text.trim())
    ) {
      const allowed = await isAllowedGroupMember(cfg, msg.from.id, fetchFn);
      if (!allowed) {
        return { ok: true, ignored: true, reason: "user_not_in_group" };
      }
      await sendMessage(
        cfg,
        msg.chat.id,
        "⚡ <b>Пульт управления питанием</b>\nНажми кнопку ниже (или кнопку <b>«⚡ Пульт»</b> слева от строки ввода):",
        {
          replyMarkup: {
            inline_keyboard: [[{ text: "🎛 Открыть пульт", web_app: { url: cfg.webappUrl } }]],
          },
        },
        fetchFn
      );
      return { ok: true, handled: "private_miniapp" };
    }
    return { ok: true, ignored: true, reason: "chat_not_whitelisted" };
  }

  if (update.callback_query) {
    await handleCallbackQuery(cfg, update.callback_query, fetchFn);
    return { ok: true, handled: "callback_query" };
  }

  if (update.message) {
    const msg = update.message;
    if (
      (msg.new_chat_title !== undefined ||
        msg.new_chat_photo !== undefined ||
        msg.delete_chat_photo !== undefined ||
        msg.pinned_message !== undefined) &&
      msg.message_id
    ) {
      await safeDeleteMessage(cfg, cfg.telegramChatId, msg.message_id, fetchFn);
      return { ok: true, handled: "service_message_cleanup" };
    }
    if (typeof msg.text === "string" && msg.text.trim().startsWith("/")) {
      await handleSlashCommand(cfg, msg, fetchFn);
      return { ok: true, handled: "command" };
    }
  }

  return { ok: true, ignored: true, reason: "unhandled_update_type" };
}
