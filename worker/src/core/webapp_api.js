import { redactText } from "./config.js";
import { loadState, triggerForceDtekDispatch, updateState } from "./gist.js";
import {
  fetchEcoFlowStatus,
  setEcoFlowAcChargeWatts,
  setEcoFlowAcEnabled,
  setEcoFlowMaxChgSoc,
} from "./ecoflow.js";
import {
  fetchOukitelStatus,
  setOukitelAcEnabled,
  setOukitelChargeLimit,
  setOukitelDcEnabled,
} from "./oukitel.js";
import {
  calculateHoursOff,
  evaluateStationRunway,
  formatDtekCountdown,
  formatKyivHHMM,
  getKyivParts,
  isDtekOffSuppressed,
  resolveEffectiveGrid,
  statusToRu,
  translateDtekText,
} from "./telegram.js";
import {
  applyStationSnapshotToState,
  evaluateEconomyUrgency,
  persistDashboardAndStationDiff,
  syncPinnedDashboard,
} from "./router.js";
import { authenticateWebAppRequest } from "./webapp_auth.js";
import {
  build7DayChart,
  buildOutlookSubscriptionUrls,
  buildScriptableCode,
  computeSafeLightWindows,
  deriveCapabilityToken,
} from "./webapp_extras.js";

const DTEK_COOLDOWN_SEC = 120;
const MANUAL_OVERRIDE_TTL_SEC = 2 * 3600;
const VALID_WAKE_MODES = new Set(["manual", "smart", "rare"]);

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function stripHtml(html) {
  return String(html || "")
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

function computeLiveTodayMinutes(state, nowSec) {
  let tMin = Number(state?.stats?.outage_minutes || 0);
  if (state?.effective_grid_status === "off" && state?.effective_outage_started_ts) {
    tMin += Math.max(0, Math.round((nowSec - Number(state.effective_outage_started_ts)) / 60));
  } else {
    for (const sObj of [state?.ecoflow, state?.oukitel]) {
      if (sObj?.grid_status === "off" && sObj?.outage_started_ts) {
        tMin += Math.max(0, Math.round((nowSec - Number(sObj.outage_started_ts)) / 60));
        break;
      }
    }
  }
  return tMin;
}

export async function buildWebAppPayload(cfg, state, ecoData, oukData, nowDate = new Date(), originUrl = "") {
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const kp = getKyivParts(nowDate);
  const dtek = state?.dtek_cache || null;
  const suppressOff = isDtekOffSuppressed(state, dtek, nowDate);
  const effGrid = resolveEffectiveGrid(cfg.mode, dtek, ecoData, oukData, suppressOff);

  const lastTrig = Number(state?.last_manual_dtek_trigger || 0);
  const cooldownRemSec =
    lastTrig > 0 && nowSec - lastTrig < DTEK_COOLDOWN_SEC
      ? Math.max(1, DTEK_COOLDOWN_SEC - (nowSec - lastTrig))
      : 0;

  const ecoCtrl = state?.ecoflow?.auto_ctrl || {};
  const oukSt = state?.oukitel || {};
  const todaySlots = Array.isArray(dtek?.schedule_today) ? dtek.schedule_today : [];
  const tmrwSlots = Array.isArray(dtek?.schedule_tomorrow) ? dtek.schedule_tomorrow : [];
  const todayMinLive = computeLiveTodayMinutes(state, nowSec);

  const ecoReservePct = Boolean(ecoCtrl.router_reserve_25 ?? true) ? 25 : 20;
  const ecoRunway = ecoData ? evaluateStationRunway(ecoData, 768, ecoReservePct, dtek, nowDate) : null;
  const oukRunway = oukData ? evaluateStationRunway(oukData, 1024, 10, dtek, nowDate) : null;

  const baseOrigin =
    originUrl ||
    (cfg.webappUrl ? new URL(cfg.webappUrl).origin : "https://dtek-ecoflow-worker.silka96-power.workers.dev");
  const [icsToken, widgetToken] = await Promise.all([
    deriveCapabilityToken(cfg, "ics-calendar-v1"),
    deriveCapabilityToken(cfg, "ios-widget-v1"),
  ]);
  const calHttpsUrl = icsToken ? `${baseOrigin}/calendar/${icsToken}.ics` : "";
  const calRssUrl = icsToken ? `${baseOrigin}/calendar/rss/${icsToken}.xml` : "";
  const paZipUrl = icsToken ? `${baseOrigin}/calendar/powerautomate/${icsToken}.zip` : "";
  const calWebcalUrl = calHttpsUrl ? calHttpsUrl.replace(/^https:\/\//i, "webcal://") : "";
  const calSubscribeUrl = icsToken ? `${baseOrigin}/calendar/subscribe/${icsToken}` : "";
  const outlookUrls = buildOutlookSubscriptionUrls(calHttpsUrl);
  const widgetUrl = widgetToken ? `${baseOrigin}/api/widget/${widgetToken}` : "";

  return {
    ok: true,
    server_ts: nowSec,
    kyiv_hhmm: `${kp.hour}:${kp.minute}`,
    kyiv_minutes_of_day: kp.hourNum * 60 + Number(kp.minute),
    grid: {
      effective: effGrid,
      voltage_anomaly: Boolean(state?.ecoflow?.voltage_anomaly),
    },
    stations: {
      ecoflow: {
        active: Boolean(cfg.ecoflowActive),
        controllable: Boolean(cfg.ecoflowActive && cfg.ecoflowAutoControl),
        api_ok: Boolean(ecoData?.api_ok),
        grid_status: ecoData?.grid_status ?? state?.ecoflow?.grid_status ?? "offline",
        soc: ecoData?.soc ?? state?.ecoflow?.last_soc ?? null,
        watts_in: ecoData?.watts_in ?? null,
        watts_out: ecoData?.watts_out ?? null,
        ac_in_vol_v: ecoData?.ac_in_vol_v ?? null,
        ac_in_freq_hz: ecoData?.ac_in_freq_hz ?? null,
        temp_c: ecoData?.temp_c ?? null,
        remain_minutes: ecoData?.remain_minutes ?? null,
        ac_enabled: ecoData?.ac_enabled ?? ecoCtrl.ac_enabled ?? null,
        slow_chg_watts: ecoData?.slow_chg_watts ?? ecoCtrl.ac_chg_watts ?? null,
        max_chg_soc: ecoData?.max_chg_soc ?? ecoCtrl.max_chg_soc ?? null,
        ac_timer_off_at: ecoCtrl.ac_timer_off_at ?? null,
        night_ac_off: Boolean(ecoCtrl.night_ac_off),
        router_reserve_25: Boolean(ecoCtrl.router_reserve_25 ?? true),
        quiet_watts: cfg.ecoflowQuietWatts,
        turbo_watts: cfg.ecoflowTurboWatts,
        runway: ecoRunway,
        health: {
          cycles: ecoData?.cycles ?? null,
          soh: ecoData?.soh ?? null,
          cell_delta_mv: ecoData?.cell_delta_mv ?? null,
        },
      },
      oukitel: {
        active: Boolean(cfg.oukitelActive),
        controllable: Boolean(cfg.oukitelActive && cfg.oukitelAutoControl),
        api_ok: Boolean(oukData?.api_ok),
        grid_status: oukData?.grid_status ?? oukSt.grid_status ?? "offline",
        soc: oukData?.soc ?? oukSt.last_soc ?? null,
        watts_in: oukData?.watts_in ?? null,
        watts_out: oukData?.watts_out ?? null,
        temp_c: oukData?.temp_c ?? null,
        remain_minutes: oukData?.remain_minutes ?? null,
        ac_enabled: oukData?.ac_enabled ?? oukSt.ac_enabled ?? null,
        dc_enabled: oukData?.dc_enabled ?? oukSt.dc_enabled ?? null,
        ac_chg_limit: oukData?.ac_chg_limit ?? oukSt.ac_chg_limit ?? null,
        telemetry_age_sec: oukData?.telemetry_age_sec ?? null,
        is_stale: Boolean(oukData?.is_stale),
        ac_timer_off_at: oukSt.ac_timer_off_at ?? null,
        night_ac_off: Boolean(oukSt.night_ac_off),
        last_wake_ts: oukSt.last_wake_ts ?? null,
        runway: oukRunway,
        health: {
          bms_version: oukData?.bms_version ?? null,
          ac_version: oukData?.ac_version ?? null,
        },
      },
    },
    dtek: {
      status: dtek?.status || "dtek_unavailable",
      status_ru: dtek?.status ? statusToRu(dtek.status) : "ДТЭК недоступен",
      reason: translateDtekText(dtek?.reason_ua || ""),
      queue: dtek?.queue || (state?.dtek_group ? `Черга ${state.dtek_group}` : ""),
      date_today: dtek?.date_today || `${kp.year}-${kp.month}-${kp.day}`,
      date_tomorrow: dtek?.date_tomorrow || null,
      schedule_today: todaySlots,
      schedule_tomorrow: tmrwSlots,
      hours_today: calculateHoursOff(todaySlots),
      hours_tomorrow: calculateHoursOff(tmrwSlots),
      countdown_text: stripHtml(formatDtekCountdown(dtek, nowDate)),
      last_check_ts: state?.last_dtek_check_ts ?? null,
      cooldown_rem_sec: cooldownRemSec,
      safe_windows: computeSafeLightWindows(dtek, nowDate),
    },
    stats: {
      today_count: Number(state?.stats?.outages_count || 0),
      today_minutes: todayMinLive,
      yesterday_count: Number(state?.stats?.yesterday_count || 0),
      yesterday_minutes: Number(state?.stats?.yesterday_minutes || 0),
    },
    history: {
      daily_7d: build7DayChart(state, todayMinLive, nowDate),
      outages: Array.isArray(state?.outage_history) ? state.outage_history.slice(0, 15) : [],
    },
    appliances: Array.isArray(state?.custom_appliances) ? state.custom_appliances : [],
    settings: {
      auto_control_paused: Boolean(state?.auto_control_paused),
      economy_mode: Boolean(state?.economy_mode),
      oukitel_wake_mode: VALID_WAKE_MODES.has(state?.oukitel_wake_mode)
        ? state.oukitel_wake_mode
        : "smart",
      router_reserve_25: Boolean(ecoCtrl.router_reserve_25 ?? true),
      morning_briefing_enabled: Boolean(state?.morning_briefing_enabled ?? true),
      soft_start_enabled: Boolean(state?.soft_start_enabled ?? true),
      manual_override: state?.manual_override || null,
    },
    integrations: {
      calendar_https_url: calHttpsUrl,
      calendar_rss_url: calRssUrl,
      powerautomate_zip_url: paZipUrl,
      calendar_webcal_url: calWebcalUrl,
      calendar_subscribe_url: calSubscribeUrl,
      outlook_office_url: outlookUrls.office_url,
      outlook_live_url: outlookUrls.live_url,
      widget_url: widgetUrl,
      scriptable_code: widgetUrl ? buildScriptableCode(widgetUrl) : "",
    },
  };
}

async function pollStations(cfg, state, fetchFn, wakeOukitel = false) {
  const [ecoData, oukData] = await Promise.all([
    cfg.ecoflowActive ? fetchEcoFlowStatus(cfg, fetchFn, state) : Promise.resolve(null),
    cfg.oukitelActive ? fetchOukitelStatus(cfg, state, fetchFn, wakeOukitel) : Promise.resolve(null),
  ]);
  return { ecoData, oukData };
}

async function syncGroupDashboardSafely(cfg, state, ecoData, oukData, fetchFn) {
  try {
    const beforeMeta = structuredClone(state);
    await syncPinnedDashboard(cfg, state, ecoData, oukData, fetchFn);
    return await persistDashboardAndStationDiff(cfg, beforeMeta, state, ecoData, oukData, fetchFn);
  } catch {
    return state;
  }
}

async function handleWebAppStateGet(url, cfg, fetchFn) {
  const wakeOuk = url.searchParams.get("wake") === "1";
  const preState = await loadState(cfg, fetchFn);
  const beforeMeta = structuredClone(preState);
  const { ecoData, oukData } = await pollStations(cfg, preState, fetchFn, wakeOuk);
  applyStationSnapshotToState(preState, ecoData, oukData);

  let finalState = preState;
  if (wakeOuk) {
    try {
      await syncPinnedDashboard(cfg, preState, ecoData, oukData, fetchFn);
      finalState = await persistDashboardAndStationDiff(
        cfg,
        beforeMeta,
        preState,
        ecoData,
        oukData,
        fetchFn
      );
    } catch {
      finalState = preState;
    }
  }

  return jsonResponse(await buildWebAppPayload(cfg, finalState, ecoData, oukData, new Date(), url.origin), 200);
}

async function handleWebAppActionPost(request, cfg, fetchFn) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "Некорректный JSON" }, 400);
  }

  const action = String(body?.action || "").trim();
  const nowDate = new Date();
  const nowSec = Math.floor(nowDate.getTime() / 1000);

  if (action === "refresh_dtek") {
    const pre = await loadState(cfg, fetchFn);
    const lastTrig = Number(pre.last_manual_dtek_trigger || 0);
    if (lastTrig > 0 && nowSec - lastTrig < DTEK_COOLDOWN_SEC) {
      const waitSec = Math.max(1, DTEK_COOLDOWN_SEC - (nowSec - lastTrig));
      return jsonResponse({ ok: false, error: `Подождите ${waitSec} сек перед повторным запросом ДТЭК` }, 429);
    }
    const trig = await triggerForceDtekDispatch(cfg, fetchFn);
    if (!trig.ok) {
      return jsonResponse({ ok: false, error: trig.error || "Ошибка запуска ДТЭК" }, 502);
    }
    const { state } = await updateState(
      cfg,
      (s) => {
        s.last_manual_dtek_trigger = nowSec;
      },
      fetchFn
    );
    const { ecoData, oukData } = await pollStations(cfg, state, fetchFn, false);
    applyStationSnapshotToState(state, ecoData, oukData);
    return jsonResponse({
      ok: true,
      toast: "📅 Запрос в ДТЭК отправлен (~30–60 сек)",
      data: await buildWebAppPayload(cfg, state, ecoData, oukData, new Date()),
    });
  }

  if (action === "set_port") {
    const station = String(body?.station || "").trim().toLowerCase();
    const port = String(body?.port || "").trim().toLowerCase();
    const enabled = Boolean(body?.enabled);

    if (station === "ecoflow" && port !== "ac") {
      return jsonResponse({ ok: false, error: "Порт 12В EcoFlow защищён (питает роутер)" }, 400);
    }
    if (!["ecoflow", "oukitel"].includes(station) || !["ac", "dc"].includes(port)) {
      return jsonResponse({ ok: false, error: "Неизвестная станция или порт" }, 400);
    }

    const pre = await loadState(cfg, fetchFn);
    let cmdRes;
    if (station === "ecoflow") {
      cmdRes = await setEcoFlowAcEnabled(cfg, enabled ? 1 : 0, fetchFn);
    } else if (port === "ac") {
      cmdRes = await setOukitelAcEnabled(cfg, pre, enabled, fetchFn);
    } else {
      cmdRes = await setOukitelDcEnabled(cfg, pre, enabled, fetchFn);
    }
    if (!cmdRes.ok) {
      return jsonResponse({ ok: false, error: cmdRes.error || "Станция отклонила команду" }, 502);
    }

    const { ecoData, oukData } = await pollStations(cfg, pre, fetchFn, false);
    if (station === "ecoflow" && ecoData?.api_ok) ecoData.ac_enabled = enabled ? 1 : 0;
    if (station === "oukitel" && oukData?.api_ok) {
      if (port === "ac") oukData.ac_enabled = enabled ? 1 : 0;
      else oukData.dc_enabled = enabled ? 1 : 0;
    }

    const { state } = await updateState(
      cfg,
      (s) => {
        applyStationSnapshotToState(s, ecoData, oukData);
        if (station === "ecoflow") {
          s.ecoflow = s.ecoflow || {};
          s.ecoflow.auto_ctrl = s.ecoflow.auto_ctrl || {};
          s.ecoflow.auto_ctrl.ac_enabled = enabled ? 1 : 0;
          if (!enabled) s.ecoflow.auto_ctrl.ac_timer_off_at = null;
        } else {
          s.oukitel = s.oukitel || {};
          if (port === "ac") {
            s.oukitel.ac_enabled = enabled ? 1 : 0;
            if (!enabled) s.oukitel.ac_timer_off_at = null;
          } else {
            s.oukitel.dc_enabled = enabled ? 1 : 0;
          }
          if (cmdRes.token) s.oukitel.token = cmdRes.token;
          if (cmdRes.token_expires_at) s.oukitel.token_expires_at = cmdRes.token_expires_at;
        }
      },
      fetchFn
    );
    const synced = await syncGroupDashboardSafely(cfg, state, ecoData, oukData, fetchFn);
    const portLabel = port === "ac" ? "Розетки 220В" : "Порты USB / 12В";
    const stLabel = station === "ecoflow" ? "EcoFlow" : "Oukitel";
    return jsonResponse({
      ok: true,
      toast: `${enabled ? "🟢" : "⭕"} ${portLabel} ${stLabel}: ${enabled ? "ВКЛ" : "ВЫКЛ"}`,
      data: await buildWebAppPayload(cfg, synced, ecoData, oukData, new Date()),
    });
  }

  if (action === "toggle_ac_timer") {
    const station = String(body?.station || "").trim().toLowerCase();
    const isOuk = station === "oukitel";
    if (!["ecoflow", "oukitel"].includes(station)) {
      return jsonResponse({ ok: false, error: "Неизвестная станция" }, 400);
    }
    const pre = await loadState(cfg, fetchFn);
    const curTimer = isOuk ? pre.oukitel?.ac_timer_off_at : pre.ecoflow?.auto_ctrl?.ac_timer_off_at;
    const wasActive = curTimer !== null && curTimer !== undefined && Number(curTimer) > nowSec;
    const { ecoData, oukData } = await pollStations(cfg, pre, fetchFn, false);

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
      const synced = await syncGroupDashboardSafely(cfg, state, ecoData, oukData, fetchFn);
      return jsonResponse({
        ok: true,
        toast: `⏱ Таймер розеток ${isOuk ? "Oukitel" : "EcoFlow"} отменён`,
        data: await buildWebAppPayload(cfg, synced, ecoData, oukData, new Date()),
      });
    }

    if (isOuk) {
      if (Number(oukData?.ac_enabled ?? pre.oukitel?.ac_enabled) !== 1) {
        const res = await setOukitelAcEnabled(cfg, pre, true, fetchFn);
        if (!res.ok) return jsonResponse({ ok: false, error: res.error }, 502);
        if (oukData) oukData.ac_enabled = 1;
      }
    } else {
      if (Number(ecoData?.ac_enabled ?? pre.ecoflow?.auto_ctrl?.ac_enabled) !== 1) {
        const res = await setEcoFlowAcEnabled(cfg, 1, fetchFn);
        if (!res.ok) return jsonResponse({ ok: false, error: res.error }, 502);
        if (ecoData) ecoData.ac_enabled = 1;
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
    const synced = await syncGroupDashboardSafely(cfg, state, ecoData, oukData, fetchFn);
    return jsonResponse({
      ok: true,
      toast: `⏱ Розетки ${isOuk ? "Oukitel" : "EcoFlow"} 220В включены до ${formatKyivHHMM(offAt)}`,
      data: await buildWebAppPayload(cfg, synced, ecoData, oukData, new Date()),
    });
  }

  if (action === "set_charge") {
    const station = String(body?.station || "").trim().toLowerCase();
    const rawVal = Number(body?.value);
    if (!["ecoflow", "oukitel"].includes(station) || !Number.isFinite(rawVal)) {
      return jsonResponse({ ok: false, error: "Некорректное значение скорости зарядки" }, 400);
    }

    const pre = await loadState(cfg, fetchFn);
    if (station === "oukitel") {
      const pct = Math.max(0, Math.min(100, Math.round(rawVal)));
      const cmdRes = await setOukitelChargeLimit(cfg, pre, pct, fetchFn);
      if (!cmdRes.ok) {
        return jsonResponse({ ok: false, error: cmdRes.error || "Oukitel отклонил команду" }, 502);
      }
      const { ecoData, oukData } = await pollStations(cfg, pre, fetchFn, false);
      if (oukData?.api_ok) oukData.ac_chg_limit = cmdRes.ac_chg_limit;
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
      const synced = await syncGroupDashboardSafely(cfg, state, ecoData, oukData, fetchFn);
      return jsonResponse({
        ok: true,
        toast:
          cmdRes.ac_chg_limit === 0
            ? "⏸ Oukitel: зарядка на паузе (0% на 2 ч)"
            : `⚡ Oukitel: зарядка ${cmdRes.ac_chg_limit}% (на 2 ч)`,
        data: await buildWebAppPayload(cfg, synced, ecoData, oukData, new Date()),
      });
    }

    const watts = Math.max(200, Math.min(900, Math.round(rawVal)));
    const cmdRes = await setEcoFlowAcChargeWatts(cfg, watts, fetchFn, 0);
    if (!cmdRes.ok) {
      return jsonResponse({ ok: false, error: cmdRes.error || "EcoFlow отклонил команду" }, 502);
    }
    const { ecoData, oukData } = await pollStations(cfg, pre, fetchFn, false);
    if (ecoData?.api_ok) ecoData.slow_chg_watts = watts;
    const { state } = await updateState(
      cfg,
      (s) => {
        applyStationSnapshotToState(s, ecoData, oukData);
        s.ecoflow = s.ecoflow || {};
        s.ecoflow.auto_ctrl = s.ecoflow.auto_ctrl || {};
        s.ecoflow.auto_ctrl.ac_chg_watts = watts;
        s.ecoflow.auto_ctrl.chg_pause_flag = 0;
        s.manual_override = {
          mode: "ef_custom",
          watts,
          set_at: nowSec,
          expires_at: nowSec + MANUAL_OVERRIDE_TTL_SEC,
        };
      },
      fetchFn
    );
    const synced = await syncGroupDashboardSafely(cfg, state, ecoData, oukData, fetchFn);
    return jsonResponse({
      ok: true,
      toast: `⚡ EcoFlow: зарядка ${watts} Вт (на 2 ч)`,
      data: await buildWebAppPayload(cfg, synced, ecoData, oukData, new Date()),
    });
  }

  if (action === "set_night_ac") {
    const station = String(body?.station || "").trim().toLowerCase();
    const isOuk = station === "oukitel";
    const enabled = Boolean(body?.enabled);
    if (!["ecoflow", "oukitel"].includes(station)) {
      return jsonResponse({ ok: false, error: "Неизвестная станция" }, 400);
    }

    const kp = getKyivParts(nowDate);
    const dateStr = `${kp.year}-${kp.month}-${kp.day}`;
    const inNightWindow = kp.hourNum >= 0 && kp.hourNum < 9;
    const pre = await loadState(cfg, fetchFn);
    const { ecoData, oukData } = await pollStations(cfg, pre, fetchFn, false);

    let turnedOffNow = false;
    let nightAppliedDate = null;
    let nightAutoOff = false;

    if (enabled && inNightWindow && !pre.auto_control_paused) {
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
          s.oukitel.night_ac_off = enabled;
          s.oukitel.night_ac_auto_off = enabled ? nightAutoOff : false;
          s.oukitel.night_ac_applied_date = enabled ? nightAppliedDate : null;
          if (turnedOffNow) s.oukitel.ac_enabled = 0;
        } else {
          s.ecoflow = s.ecoflow || {};
          s.ecoflow.auto_ctrl = s.ecoflow.auto_ctrl || {};
          s.ecoflow.auto_ctrl.night_ac_off = enabled;
          s.ecoflow.auto_ctrl.night_ac_auto_off = enabled ? nightAutoOff : false;
          s.ecoflow.auto_ctrl.night_ac_applied_date = enabled ? nightAppliedDate : null;
          if (turnedOffNow) s.ecoflow.auto_ctrl.ac_enabled = 0;
        }
      },
      fetchFn
    );
    const synced = await syncGroupDashboardSafely(cfg, state, ecoData, oukData, fetchFn);
    const label = isOuk ? "Oukitel" : "EcoFlow";
    return jsonResponse({
      ok: true,
      toast: !enabled
        ? `☀️ Ночной режим ${label}: ВЫКЛ`
        : turnedOffNow
          ? `🌙 Ночь ${label}: ВКЛ — розетки выключены до 09:00`
          : `🌙 Ночной режим ${label} (00–09): ВКЛ`,
      data: await buildWebAppPayload(cfg, synced, ecoData, oukData, new Date()),
    });
  }

  if (action === "set_economy") {
    const enabled = Boolean(body?.enabled);
    const kp = getKyivParts(nowDate);
    const inNightTariff = kp.hourNum >= 23 || kp.hourNum < 6;
    const pre = await loadState(cfg, fetchFn);
    const { ecoData, oukData } = await pollStations(cfg, pre, fetchFn, false);
    const { outageSoon, isEmergency } = evaluateEconomyUrgency(pre, nowDate);
    const overrideActive = Number(pre.manual_override?.expires_at || 0) > nowSec;

    let nextOukLim = null;
    let nextEcoMax = null;

    if (!pre.auto_control_paused && !overrideActive) {
      if (cfg.oukitelActive && cfg.oukitelAutoControl && oukData?.api_ok && oukData.grid_status !== "offline") {
        const gridAllows =
          oukData.grid_status === "on" ||
          (oukData.grid_status === "unknown" && pre.dtek_cache?.status === "on");
        const curLim = oukData.ac_chg_limit ?? pre.oukitel?.ac_chg_limit;
        if (gridAllows) {
          let targetPct = null;
          if (enabled) {
            const soc = Number(oukData.soc ?? pre.oukitel?.last_soc ?? 100);
            if (inNightTariff) targetPct = outageSoon && soc < 85 ? 100 : 60;
            else if (soc < 60 && (outageSoon || isEmergency)) targetPct = 100;
            else targetPct = 0;
          } else {
            const isNight = kp.hourNum >= 0 && kp.hourNum < 9;
            targetPct = isNight ? 25 : 60;
          }
          if (targetPct !== null && curLim !== targetPct) {
            const res = await setOukitelChargeLimit(cfg, pre, targetPct, fetchFn);
            if (res.ok) {
              nextOukLim = res.ac_chg_limit;
              oukData.ac_chg_limit = nextOukLim;
            }
          }
        }
      }
      if (cfg.ecoflowActive && cfg.ecoflowAutoControl && ecoData?.api_ok && ecoData.grid_status === "on") {
        const curMax = ecoData.max_chg_soc ?? pre.ecoflow?.auto_ctrl?.max_chg_soc;
        const soc = Number(ecoData.soc ?? pre.ecoflow?.last_soc ?? 100);
        let targetMax = 100;
        if (enabled && !inNightTariff && !(soc < 60 && (outageSoon || isEmergency))) {
          targetMax = Math.max(50, Math.min(100, Math.round(soc)));
        }
        if (curMax !== targetMax) {
          const res = await setEcoFlowMaxChgSoc(cfg, targetMax, fetchFn);
          if (res.ok) {
            nextEcoMax = res.max_chg_soc;
            ecoData.max_chg_soc = nextEcoMax;
          }
        }
      }
    }

    const { state } = await updateState(
      cfg,
      (s) => {
        applyStationSnapshotToState(s, ecoData, oukData);
        s.economy_mode = enabled;
        if (nextOukLim !== null) {
          s.oukitel = s.oukitel || {};
          s.oukitel.ac_chg_limit = nextOukLim;
        }
        if (nextEcoMax !== null) {
          s.ecoflow = s.ecoflow || {};
          s.ecoflow.auto_ctrl = s.ecoflow.auto_ctrl || {};
          s.ecoflow.auto_ctrl.max_chg_soc = nextEcoMax;
        }
      },
      fetchFn
    );
    const synced = await syncGroupDashboardSafely(cfg, state, ecoData, oukData, fetchFn);
    return jsonResponse({
      ok: true,
      toast: enabled ? "💸 Экономия (заряд 23:00–06:00): ВКЛ" : "⚡ Экономия: ВЫКЛ (обычный режим)",
      data: await buildWebAppPayload(cfg, synced, ecoData, oukData, new Date()),
    });
  }

  if (action === "set_auto_control") {
    const paused = Boolean(body?.paused);
    const { state } = await updateState(
      cfg,
      (s) => {
        s.auto_control_paused = paused;
      },
      fetchFn
    );
    const { ecoData, oukData } = await pollStations(cfg, state, fetchFn, false);
    applyStationSnapshotToState(state, ecoData, oukData);
    const synced = await syncGroupDashboardSafely(cfg, state, ecoData, oukData, fetchFn);
    return jsonResponse({
      ok: true,
      toast: paused ? "⏸ Авто-режим поставлен на паузу" : "🤖 Авто-режим включён",
      data: await buildWebAppPayload(cfg, synced, ecoData, oukData, new Date()),
    });
  }

  if (action === "set_oukitel_wake_mode") {
    const mode = String(body?.mode || "").trim().toLowerCase();
    if (!VALID_WAKE_MODES.has(mode)) {
      return jsonResponse({ ok: false, error: "Недопустимый режим опроса OUKITEL" }, 400);
    }
    const { state } = await updateState(
      cfg,
      (s) => {
        s.oukitel_wake_mode = mode;
      },
      fetchFn
    );
    const { ecoData, oukData } = await pollStations(cfg, state, fetchFn, false);
    applyStationSnapshotToState(state, ecoData, oukData);
    const labels = {
      manual: "🖐 Экран OUKITEL: только по кнопке «Обновить»",
      smart: "⚖️ Экран OUKITEL: умный (20–30 мин днём, ночью выкл)",
      rare: "🌙 Экран OUKITEL: редкий (раз в 60 мин днём, ночью выкл)",
    };
    return jsonResponse({
      ok: true,
      toast: labels[mode],
      data: await buildWebAppPayload(cfg, state, ecoData, oukData, new Date()),
    });
  }

  if (action === "run_scene") {
    const scene = String(body?.scene || "").trim().toLowerCase();
    const pre = await loadState(cfg, fetchFn);
    if (scene === "leave_home") {
      const results = [];
      if (cfg.ecoflowActive && cfg.ecoflowAutoControl) {
        const r = await setEcoFlowAcEnabled(cfg, 0, fetchFn);
        if (r.ok) results.push("EcoFlow 220В выкл");
      }
      if (cfg.oukitelActive && cfg.oukitelAutoControl) {
        const r1 = await setOukitelAcEnabled(cfg, pre, false, fetchFn);
        const r2 = await setOukitelDcEnabled(cfg, pre, false, fetchFn);
        if (r1.ok || r2.ok) results.push("Oukitel 220В и USB выкл");
      }
      const { ecoData, oukData } = await pollStations(cfg, pre, fetchFn, false);
      if (ecoData?.api_ok) ecoData.ac_enabled = 0;
      if (oukData?.api_ok) {
        oukData.ac_enabled = 0;
        oukData.dc_enabled = 0;
      }
      const { state } = await updateState(
        cfg,
        (s) => {
          applyStationSnapshotToState(s, ecoData, oukData);
          if (s.ecoflow?.auto_ctrl) {
            s.ecoflow.auto_ctrl.ac_enabled = 0;
            s.ecoflow.auto_ctrl.ac_timer_off_at = null;
          }
          if (s.oukitel) {
            s.oukitel.ac_enabled = 0;
            s.oukitel.dc_enabled = 0;
            s.oukitel.ac_timer_off_at = null;
          }
        },
        fetchFn
      );
      const synced = await syncGroupDashboardSafely(cfg, state, ecoData, oukData, fetchFn);
      return jsonResponse({
        ok: true,
        toast: "🏠 Сценарий «Ушли из дома» выполнен (роутер 12В работает)",
        data: await buildWebAppPayload(cfg, synced, ecoData, oukData, new Date()),
      });
    }

    if (scene === "full_charge") {
      if (cfg.ecoflowActive && cfg.ecoflowAutoControl) {
        await setEcoFlowMaxChgSoc(cfg, 100, fetchFn);
        await setEcoFlowAcChargeWatts(cfg, cfg.ecoflowTurboWatts, fetchFn, 0);
      }
      if (cfg.oukitelActive && cfg.oukitelAutoControl) {
        await setOukitelChargeLimit(cfg, pre, 100, fetchFn);
      }
      const { ecoData, oukData } = await pollStations(cfg, pre, fetchFn, false);
      if (ecoData?.api_ok) {
        ecoData.slow_chg_watts = cfg.ecoflowTurboWatts;
        ecoData.max_chg_soc = 100;
      }
      if (oukData?.api_ok) oukData.ac_chg_limit = 100;
      const { state } = await updateState(
        cfg,
        (s) => {
          applyStationSnapshotToState(s, ecoData, oukData);
          if (s.ecoflow?.auto_ctrl) {
            s.ecoflow.auto_ctrl.ac_chg_watts = cfg.ecoflowTurboWatts;
            s.ecoflow.auto_ctrl.max_chg_soc = 100;
            s.ecoflow.auto_ctrl.chg_pause_flag = 0;
          }
          if (s.oukitel) s.oukitel.ac_chg_limit = 100;
          s.manual_override = {
            mode: "scene_full",
            watts: cfg.ecoflowTurboWatts,
            pct: 100,
            set_at: nowSec,
            expires_at: nowSec + MANUAL_OVERRIDE_TTL_SEC,
          };
        },
        fetchFn
      );
      const synced = await syncGroupDashboardSafely(cfg, state, ecoData, oukData, fetchFn);
      return jsonResponse({
        ok: true,
        toast: `⚡ Полный заряд включён (${cfg.ecoflowTurboWatts} Вт + 100% на 2 ч)`,
        data: await buildWebAppPayload(cfg, synced, ecoData, oukData, new Date()),
      });
    }
    return jsonResponse({ ok: false, error: "Неизвестный сценарий" }, 400);
  }

  if (action === "save_appliance") {
    const name = String(body?.name || "").trim().slice(0, 36);
    const watts = Math.round(Number(body?.watts));
    if (!name || !Number.isFinite(watts) || watts < 5 || watts > 3500) {
      return jsonResponse({ ok: false, error: "Укажите название и мощность от 5 до 3500 Вт" }, 400);
    }
    const id = `app_${nowSec}_${Math.floor(Math.random() * 10000)}`;
    const { state } = await updateState(
      cfg,
      (s) => {
        const list = Array.isArray(s.custom_appliances) ? [...s.custom_appliances] : [];
        if (list.length >= 20) list.shift();
        list.push({ id, name, watts });
        s.custom_appliances = list;
      },
      fetchFn
    );
    const { ecoData, oukData } = await pollStations(cfg, state, fetchFn, false);
    applyStationSnapshotToState(state, ecoData, oukData);
    return jsonResponse({
      ok: true,
      toast: `✅ Прибор «${name}» (${watts} Вт) сохранён`,
      data: await buildWebAppPayload(cfg, state, ecoData, oukData, new Date()),
    });
  }

  if (action === "delete_appliance") {
    const id = String(body?.id || "").trim();
    if (!id) return jsonResponse({ ok: false, error: "Не указан ID прибора" }, 400);
    const { state } = await updateState(
      cfg,
      (s) => {
        s.custom_appliances = (Array.isArray(s.custom_appliances) ? s.custom_appliances : []).filter(
          (x) => String(x?.id) !== id
        );
      },
      fetchFn
    );
    const { ecoData, oukData } = await pollStations(cfg, state, fetchFn, false);
    applyStationSnapshotToState(state, ecoData, oukData);
    return jsonResponse({
      ok: true,
      toast: "🗑 Прибор удалён из списка",
      data: await buildWebAppPayload(cfg, state, ecoData, oukData, new Date()),
    });
  }

  if (action === "set_toggle_setting") {
    const key = String(body?.key || "").trim();
    const enabled = Boolean(body?.enabled);
    if (!["router_reserve_25", "morning_briefing_enabled", "soft_start_enabled"].includes(key)) {
      return jsonResponse({ ok: false, error: "Неизвестная настройка" }, 400);
    }
    const { state } = await updateState(
      cfg,
      (s) => {
        if (key === "router_reserve_25") {
          s.ecoflow = s.ecoflow || {};
          s.ecoflow.auto_ctrl = s.ecoflow.auto_ctrl || {};
          s.ecoflow.auto_ctrl.router_reserve_25 = enabled;
        } else {
          s[key] = enabled;
        }
      },
      fetchFn
    );
    const { ecoData, oukData } = await pollStations(cfg, state, fetchFn, false);
    applyStationSnapshotToState(state, ecoData, oukData);
    const toastMap = {
      router_reserve_25: enabled ? "🛡 Резерв роутера (<25%): ВКЛ" : "🛡 Резерв роутера (<25%): ВЫКЛ",
      morning_briefing_enabled: enabled ? "☀️ Утренний брифинг в 09:00: ВКЛ" : "☀️ Утренний брифинг: ВЫКЛ",
      soft_start_enabled: enabled ? "⚡ Мягкий старт зарядки (10 мин): ВКЛ" : "⚡ Мягкий старт зарядки: ВЫКЛ",
    };
    return jsonResponse({
      ok: true,
      toast: toastMap[key],
      data: await buildWebAppPayload(cfg, state, ecoData, oukData, new Date()),
    });
  }

  return jsonResponse({ ok: false, error: "Неизвестное действие" }, 400);
}

export async function handleWebAppApi(request, cfg, fetchFn = fetch) {
  const url = new URL(request.url);
  const auth = await authenticateWebAppRequest(request, cfg, fetchFn);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: auth.error }, auth.status);
  }

  try {
    if (request.method === "GET" && url.pathname === "/api/webapp/state") {
      return await handleWebAppStateGet(url, cfg, fetchFn);
    }
    if (request.method === "POST" && url.pathname === "/api/webapp/action") {
      return await handleWebAppActionPost(request, cfg, fetchFn);
    }
    return jsonResponse({ ok: false, error: "Not Found" }, 404);
  } catch (err) {
    return jsonResponse(
      { ok: false, error: redactText(err?.message || "Временная ошибка сервера", cfg) },
      500
    );
  }
}
