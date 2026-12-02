import { redactText } from "./config.js";
import { loadState, triggerForceDtekDispatch, updateState } from "./gist.js";
import {
  fetchEcoFlowStatus,
  setEcoFlowAcChargeWatts,
  setEcoFlowAcEnabled,
} from "./ecoflow.js";
import { fetchOukitelStatus, setOukitelAcEnabled, setOukitelChargeLimit, setOukitelDcEnabled } from "./oukitel.js";
import {
  answerCallbackQuery,
  buildConfirmAcKeyboard,
  buildDashboardKeyboard,
  buildPinnedDashboard,
  buildScheduleMessage,
  buildStatusMessage,
  determineChatTitle,
  editMessageReplyMarkup,
  editMessageText,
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
  const voltageAnomaly = Boolean(state?.ecoflow?.voltage_anomaly);
  const { title, statusKey, soc, dynamicSoc } = determineChatTitle(
    cfg,
    state?.dtek_cache || null,
    ecoData,
    voltageAnomaly,
    oukData
  );
  if (title === state.last_chat_title) return null;

  const statusChanged = statusKey !== state.last_title_status;
  let socShifted =
    dynamicSoc &&
    soc !== null &&
    soc !== undefined &&
    (state.last_title_soc === null ||
      state.last_title_soc === undefined ||
      Math.abs(Number(soc) - Number(state.last_title_soc)) >= 5);

  if (!socShifted && dynamicSoc) {
    const prevPair = extractDualTitleSocs(state.last_chat_title);
    const curPair = extractDualTitleSocs(title);
    if (prevPair && curPair) {
      for (let i = 0; i < 2; i++) {
        if (
          curPair[i] !== null &&
          (prevPair[i] === null || Math.abs(curPair[i] - prevPair[i]) >= 5)
        ) {
          socShifted = true;
          break;
        }
      }
    }
  }

  if (state.last_chat_title !== null && !statusChanged && !socShifted) {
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
      } catch {
        // Ignore missing admin rights or 429 rate limits
        return false;
      }
    },
  };
}

async function syncPinnedDashboard(cfg, state, ecoData, oukData, fetchFn) {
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

async function pollActiveStations(cfg, state, fetchFn) {
  let ecoData = null;
  let oukData = null;
  if (cfg.ecoflowActive) {
    ecoData = await fetchEcoFlowStatus(cfg, fetchFn);
  }
  if (cfg.oukitelActive) {
    oukData = await fetchOukitelStatus(cfg, state, fetchFn);
  }
  return { ecoData, oukData };
}

function applyStationSnapshotToState(state, ecoData, oukData) {
  if (ecoData && state.ecoflow) {
    if (ecoData.grid_status && ecoData.grid_status !== "offline") {
      state.ecoflow.grid_status = ecoData.grid_status;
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
    if (oukData.grid_status && oukData.grid_status !== "offline") {
      state.oukitel.grid_status = oukData.grid_status;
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

async function persistDashboardAndStationDiff(cfg, before, after, ecoData, oukData, fetchFn) {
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
  const watts = modeName === "turbo" ? cfg.ecoflowTurboWatts : cfg.ecoflowQuietWatts;
  const cmdRes = await setEcoFlowAcChargeWatts(cfg, watts, fetchFn);
  if (!cmdRes.ok) {
    return { ok: false, message: `❌ EcoFlow отклонил команду: ${cmdRes.error}` };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const ecoData = await fetchEcoFlowStatus(cfg, fetchFn);
  const preForOuk = await loadState(cfg, fetchFn);
  const oukData = cfg.oukitelActive ? await fetchOukitelStatus(cfg, preForOuk, fetchFn) : null;
  const { state } = await updateState(
    cfg,
    (s) => {
      applyStationSnapshotToState(s, ecoData, oukData);
      s.ecoflow.auto_ctrl.ac_chg_watts = watts;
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

  const icon = modeName === "turbo" ? "⚡" : "🌙";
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
  const oukData = await fetchOukitelStatus(cfg, preState, fetchFn);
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
  const oukData = await fetchOukitelStatus(cfg, state, fetchFn);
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

async function handleCallbackQuery(cfg, cq, fetchFn) {
  const cqId = cq.id;
  const data = String(cq.data || "");
  const messageId = cq.message?.message_id;

  try {
    return await handleCallbackQueryInner(cfg, cqId, data, messageId, fetchFn);
  } catch (err) {
    const safeMsg = redactText(err?.message || "Временная ошибка", cfg);
    await answerCallbackQuery(cfg, cqId, `❌ ${safeMsg}`.slice(0, 190), true, fetchFn);
    throw err;
  }
}

async function handleCallbackQueryInner(cfg, cqId, data, messageId, fetchFn) {
  if (data === "cb:refresh_stations") {
    const preState = await loadState(cfg, fetchFn);
    const beforeMeta = structuredClone(preState);
    const { ecoData, oukData } = await pollActiveStations(cfg, preState, fetchFn);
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
      const gStr = d.grid_status === "on" ? "220В" : d.grid_status === "off" ? "АКБ" : "офлайн";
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
    const oukData = cfg.oukitelActive ? await fetchOukitelStatus(cfg, state, fetchFn) : null;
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

  if (data === "cb:ef_turbo" || data === "cb:ef_quiet") {
    const modeName = data === "cb:ef_turbo" ? "turbo" : "quiet";
    const res = await handleChargePreset(cfg, modeName, fetchFn);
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
    const { ecoData, oukData } = await pollActiveStations(cfg, state, fetchFn);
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
    const { ecoData, oukData } = await pollActiveStations(cfg, state, fetchFn);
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
