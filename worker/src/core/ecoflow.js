import { redactText } from "./config.js";

const ECOFLOW_BASE_URL = "https://api-e.ecoflow.com";

// HARD SAFETY INVARIANT:
// This module ONLY reads quotas and controls AC charging watts or 220V AC inverter (acOutCfg).
// It MUST NEVER contain any command or parameter capable of turning off DC/12V/USB outputs.

export async function hmacSha256Hex(data, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  const bytes = new Uint8Array(sigBuf);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function flattenParams(obj, prefix = "") {
  const out = {};
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      const key = `${prefix}[${i}]`;
      const item = obj[i];
      if (item !== null && typeof item === "object") {
        Object.assign(out, flattenParams(item, key));
      } else {
        out[key] = item;
      }
    }
  } else if (obj !== null && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : String(k);
      if (v !== null && typeof v === "object") {
        Object.assign(out, flattenParams(v, key));
      } else {
        out[key] = v;
      }
    }
  } else if (prefix) {
    out[prefix] = obj;
  }
  return out;
}

function qstr(params) {
  return Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join("&");
}

function toFloat(val) {
  if (val === null || val === undefined || typeof val === "boolean") return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

export function pickNumeric(flat, priorityKeys, suffix) {
  for (const pk of priorityKeys) {
    if (pk in flat) {
      const num = toFloat(flat[pk]);
      if (num !== null) return num;
    }
  }
  const lowerMap = new Map();
  for (const k of Object.keys(flat)) {
    lowerMap.set(k.toLowerCase(), k);
  }
  for (const pk of priorityKeys) {
    const orig = lowerMap.get(pk.toLowerCase());
    if (orig !== undefined) {
      const num = toFloat(flat[orig]);
      if (num !== null) return num;
    }
  }
  const sfx = suffix.toLowerCase();
  for (const [k, v] of Object.entries(flat)) {
    const kl = k.toLowerCase();
    if (kl === sfx || kl.endsWith(`.${sfx}`) || kl.endsWith(`_${sfx}`)) {
      const num = toFloat(v);
      if (num !== null) return num;
    }
  }
  return null;
}

function randomSixDigits() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0] % 900000));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function signedEcoflowRequest(
  cfg,
  method,
  path,
  { params = null, jsonBody = null } = {},
  fetchFn = fetch
) {
  const upperMethod = method.toUpperCase();
  const signPayload = upperMethod === "GET" ? params : jsonBody;
  let lastErr = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    const nonce = randomSixDigits();
    const timestamp = String(Date.now());
    const authHeaders = {
      accessKey: cfg.ecoflowAccessKey,
      nonce,
      timestamp,
    };

    const signParts = [];
    if (signPayload && Object.keys(signPayload).length > 0) {
      const flat = flattenParams(signPayload);
      if (Object.keys(flat).length > 0) {
        signParts.push(qstr(flat));
      }
    }
    signParts.push(qstr(authHeaders));
    const signStr = signParts.join("&");
    const sign = await hmacSha256Hex(signStr, cfg.ecoflowSecretKey);

    const headers = {
      ...authHeaders,
      sign,
    };

    let url = `${ECOFLOW_BASE_URL}${path}`;
    const init = { method: upperMethod, headers };

    if (upperMethod === "GET") {
      if (params && Object.keys(params).length > 0) {
        const sp = new URLSearchParams();
        for (const [k, v] of Object.entries(params)) {
          sp.set(k, String(v));
        }
        url += `?${sp.toString()}`;
      }
    } else if (upperMethod === "PUT") {
      headers["Content-Type"] = "application/json;charset=UTF-8";
      init.body = JSON.stringify(jsonBody ?? {});
    } else {
      throw new Error(`Unsupported method: ${method}`);
    }

    try {
      const resp = await fetchFn(url, init);
      if (resp.status >= 500) {
        throw new Error(`HTTP ${resp.status}`);
      }
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      return await resp.json();
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        await sleep(300 * (attempt + 1));
      }
    }
  }

  throw new Error(`EcoFlow API error: ${redactText(lastErr?.message || "unknown", cfg)}`);
}

function emptyOfflineEco(apiOk) {
  return {
    grid_status: "offline",
    soc: null,
    min_dsg_soc: 20,
    max_chg_soc: null,
    slow_chg_watts: null,
    ac_enabled: null,
    xboost_enabled: null,
    car_state: null,
    watts_in: null,
    watts_out: null,
    ac_in_vol_v: null,
    ac_in_freq_hz: null,
    remain_minutes: null,
    temp_c: null,
    cycles: null,
    soh: null,
    cell_delta_mv: null,
    api_ok: apiOk,
  };
}

export function parseEcoFlowQuota(data, fallbackChgWatts = null) {
  const flat = flattenParams(data);
  const acRaw = pickNumeric(flat, ["inv.acInVol", "acInVol"], "acInVol");
  const freqRaw = pickNumeric(flat, ["inv.acInFreq", "acInFreq"], "acInFreq");
  const socRaw = pickNumeric(
    flat,
    ["pd.soc", "bms_bmsStatus.soc", "bms_emsStatus.lcdShowSoc", "bmsMaster.soc", "soc"],
    "soc"
  );
  const minDsgRaw = pickNumeric(flat, ["bms_emsStatus.minDsgSoc", "minDsgSoc"], "minDsgSoc");
  let maxChgRaw = pickNumeric(
    flat,
    ["bms_emsStatus.maxChargeSoc", "bms_emsStatus.maxChgSoc", "maxChargeSoc", "maxChgSoc"],
    "maxChargeSoc"
  );
  if (maxChgRaw === null) {
    maxChgRaw = pickNumeric(flat, ["bms_emsStatus.maxChgSoc", "maxChgSoc"], "maxChgSoc");
  }

  let slowChgRaw = pickNumeric(
    flat,
    ["mppt.cfgChgWatts", "inv.slowChgWatts", "inv.FastChgWatts", "cfgChgWatts", "slowChgWatts"],
    "cfgChgWatts"
  );
  if (slowChgRaw === null) {
    slowChgRaw = pickNumeric(flat, ["inv.slowChgWatts", "slowChgWatts"], "slowChgWatts");
  }

  const acEnabledRaw = pickNumeric(
    flat,
    ["mppt.cfgAcEnabled", "inv.cfgAcEnabled", "pd.acEnabled", "acEnabled"],
    "cfgAcEnabled"
  );
  const xboostRaw = pickNumeric(
    flat,
    ["mppt.cfgAcXboost", "inv.cfgAcXboost", "cfgAcXboost"],
    "cfgAcXboost"
  );
  const carStateRaw = pickNumeric(flat, ["pd.carState", "mppt.carState", "carState"], "carState");

  const wattsInSum = pickNumeric(flat, ["pd.wattsInSum", "wattsInSum"], "wattsInSum");
  const invIn = toFloat(flat["inv.inputWatts"]);
  const solarIn = toFloat(flat["mppt.inWatts"]);
  const typecIn = toFloat(flat["pd.typecChaWatts"]);

  const inParts = [invIn, solarIn, typecIn].filter((x) => x !== null);
  const compIn = inParts.length > 0 ? inParts.reduce((a, b) => a + b, 0) : null;
  const wattsInRaw =
    wattsInSum !== null && compIn !== null
      ? Math.max(wattsInSum, compIn)
      : wattsInSum !== null
        ? wattsInSum
        : compIn;

  const acWattsIn =
    invIn !== null
      ? invIn
      : wattsInSum !== null
        ? Math.max(0, wattsInSum - (solarIn ?? 0) - (typecIn ?? 0))
        : null;

  const wattsOutSum = pickNumeric(flat, ["pd.wattsOutSum", "wattsOutSum"], "wattsOutSum");
  const invOut = toFloat(flat["inv.outputWatts"]);
  const carW = toFloat(flat["pd.carWatts"]);
  const usb1W = toFloat(flat["pd.usb1Watts"]);
  const usb2W = toFloat(flat["pd.usb2Watts"]);
  const tc1W = toFloat(flat["pd.typec1Watts"]);
  const tc2W = toFloat(flat["pd.typec2Watts"]);
  const outParts = [invOut, carW, usb1W, usb2W, tc1W, tc2W].filter((x) => x !== null);
  const portsOut = outParts.length > 0 ? outParts.reduce((a, b) => a + b, 0) : null;
  const wattsOutRaw =
    wattsOutSum !== null || portsOut !== null
      ? Math.max(wattsOutSum ?? 0, portsOut ?? 0)
      : null;

  const chgRem = pickNumeric(
    flat,
    ["bms_emsStatus.chgRemainTime", "pd.chgRemainTime", "chgRemainTime"],
    "chgRemainTime"
  );
  const dsgRem = pickNumeric(
    flat,
    ["bms_emsStatus.dsgRemainTime", "pd.dsgRemainTime", "dsgRemainTime"],
    "dsgRemainTime"
  );
  const pdRem = pickNumeric(
    flat,
    ["pd.remainTime", "bms_bmsStatus.remainTime", "remainTime"],
    "remainTime"
  );

  const validMin = (val) => {
    if (val === null) return null;
    const iv = Math.round(val);
    return iv > 0 && iv < 5940 ? iv : null;
  };

  const validChg = validMin(chgRem);
  const validDsg = validMin(dsgRem);
  const validPd = validMin(pdRem);

  let gridStatus = "unknown";
  let acInVolV = null;
  if (acRaw !== null) {
    if (acRaw > 1000) {
      gridStatus = acRaw > 50000 ? "on" : "off";
      acInVolV = Math.round((acRaw / 1000) * 10) / 10;
    } else {
      gridStatus = acRaw > 50 ? "on" : "off";
      acInVolV = Math.round(acRaw * 10) / 10;
    }
  } else if (freqRaw !== null) {
    gridStatus = freqRaw > 10 ? "on" : "off";
  } else if ((acWattsIn ?? 0) > 2) {
    gridStatus = "on";
  } else {
    const acLoadNoBypass = invOut !== null && invOut > 5;
    const heavyLoad = wattsOutRaw !== null && wattsOutRaw > 15;
    gridStatus = acLoadNoBypass || heavyLoad ? "off" : "unknown";
  }

  let acInFreqHz = null;
  if (freqRaw !== null && freqRaw > 0) {
    acInFreqHz =
      freqRaw > 100 ? Math.round((freqRaw / 10) * 10) / 10 : Math.round(freqRaw * 10) / 10;
  }

  const remainMinutes =
    gridStatus === "on"
      ? validChg ?? validPd
      : gridStatus === "off"
        ? validDsg ?? validPd
        : null;

  const resolvedChgWatts =
    slowChgRaw !== null
      ? Math.round(slowChgRaw)
      : fallbackChgWatts !== null && fallbackChgWatts !== undefined
        ? Math.round(Number(fallbackChgWatts))
        : null;

  const tempVal = pickNumeric(
    flat,
    ["bms_bmsStatus.temp", "bmsMaster.temp", "inv.outTemp", "mppt.outTemp", "pd.carTemp", "temp"],
    "temp"
  );
  const cyclesRaw = pickNumeric(flat, ["bms_bmsStatus.cycles", "bmsMaster.cycles", "cycles"], "cycles");
  const sohRaw = pickNumeric(flat, ["bms_bmsStatus.soh", "bmsMaster.soh", "soh"], "soh");
  const minCellMv = pickNumeric(flat, ["bms_bmsStatus.minCellVol", "bmsMaster.minCellVol"], "minCellVol");
  const maxCellMv = pickNumeric(flat, ["bms_bmsStatus.maxCellVol", "bmsMaster.maxCellVol"], "maxCellVol");
  const cellDeltaMv =
    minCellMv !== null && maxCellMv !== null && maxCellMv >= minCellMv && minCellMv > 1000
      ? Math.round(maxCellMv - minCellMv)
      : null;

  return {
    grid_status: gridStatus,
    soc: socRaw !== null ? Math.round(socRaw) : null,
    min_dsg_soc: minDsgRaw !== null ? Math.round(minDsgRaw) : 20,
    max_chg_soc: maxChgRaw !== null ? Math.round(maxChgRaw) : null,
    slow_chg_watts: resolvedChgWatts,
    ac_enabled: acEnabledRaw !== null ? Math.round(acEnabledRaw) : null,
    xboost_enabled: xboostRaw !== null ? Math.round(xboostRaw) : null,
    car_state: carStateRaw !== null ? Math.round(carStateRaw) : null,
    watts_in: wattsInRaw !== null ? Math.round(wattsInRaw) : null,
    watts_out: wattsOutRaw !== null ? Math.round(wattsOutRaw) : null,
    ac_in_vol_v: acInVolV,
    ac_in_freq_hz: acInFreqHz,
    remain_minutes: remainMinutes,
    temp_c: tempVal !== null && tempVal >= -20 && tempVal <= 120 ? Math.round(tempVal) : null,
    cycles: cyclesRaw !== null && cyclesRaw >= 0 ? Math.round(cyclesRaw) : null,
    soh: sohRaw !== null && sohRaw >= 0 && sohRaw <= 100 ? Math.round(sohRaw) : null,
    cell_delta_mv: cellDeltaMv,
    api_ok: true,
  };
}

export async function fetchEcoFlowStatus(cfg, fetchFn = fetch, state = null) {
  if (!cfg.ecoflowActive) {
    return emptyOfflineEco(false);
  }
  try {
    const listRes = await signedEcoflowRequest(
      cfg,
      "GET",
      "/iot-open/sign/device/list",
      {},
      fetchFn
    );
    if (String(listRes?.code ?? "0") === "0" && Array.isArray(listRes?.data)) {
      for (const dev of listRes.data) {
        if (String(dev?.sn ?? "").trim() === cfg.ecoflowSn) {
          if (String(dev?.online ?? "1") === "0") {
            return emptyOfflineEco(true);
          }
          break;
        }
      }
    }

    const quotaRes = await signedEcoflowRequest(
      cfg,
      "GET",
      "/iot-open/sign/device/quota/all",
      { params: { sn: cfg.ecoflowSn } },
      fetchFn
    );
    const code = String(quotaRes?.code ?? "");
    const data = quotaRes?.data;
    if (code !== "0" || !data || typeof data !== "object" || Array.isArray(data)) {
      return emptyOfflineEco(true);
    }

    const fallbackWatts = state?.ecoflow?.auto_ctrl?.ac_chg_watts ?? null;
    return parseEcoFlowQuota(data, fallbackWatts);
  } catch {
    return emptyOfflineEco(false);
  }
}

function cmdId() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return 100000 + (arr[0] % 900000);
}

export async function setEcoFlowAcChargeWatts(cfg, watts, fetchFn = fetch, pauseFlag = 0) {
  if (!cfg.ecoflowActive) {
    return { ok: false, error: "EcoFlow не подключена" };
  }
  if (!cfg.ecoflowAutoControl) {
    return { ok: false, error: "Управление EcoFlow отключено (ECOFLOW_AUTO_CONTROL=false)" };
  }
  const clampedWatts = Math.max(100, Math.min(940, Math.round(Number(watts))));
  const payload = {
    id: cmdId(),
    version: "1.0",
    sn: cfg.ecoflowSn,
    moduleType: 5,
    operateType: "acChgCfg",
    params: {
      chgWatts: clampedWatts,
      chgPauseFlag: pauseFlag ? 1 : 0,
    },
  };
  try {
    const res = await signedEcoflowRequest(
      cfg,
      "PUT",
      "/iot-open/sign/device/quota",
      { jsonBody: payload },
      fetchFn
    );
    if (String(res?.code ?? "") === "0") {
      return { ok: true, watts: clampedWatts };
    }
    return { ok: false, error: redactText(res?.message || `code ${res?.code}`, cfg) };
  } catch (err) {
    return { ok: false, error: redactText(err?.message || "API error", cfg) };
  }
}

export async function setEcoFlowMaxChgSoc(cfg, maxChgSoc, fetchFn = fetch) {
  if (!cfg.ecoflowActive) {
    return { ok: false, error: "EcoFlow не подключена" };
  }
  if (!cfg.ecoflowAutoControl) {
    return { ok: false, error: "Управление EcoFlow отключено (ECOFLOW_AUTO_CONTROL=false)" };
  }
  const clamped = Math.max(50, Math.min(100, Math.round(Number(maxChgSoc))));
  const payload = {
    id: cmdId(),
    version: "1.0",
    sn: cfg.ecoflowSn,
    moduleType: 2,
    operateType: "upsConfig",
    params: {
      maxChgSoc: clamped,
    },
  };
  try {
    const res = await signedEcoflowRequest(
      cfg,
      "PUT",
      "/iot-open/sign/device/quota",
      { jsonBody: payload },
      fetchFn
    );
    if (String(res?.code ?? "") === "0") {
      return { ok: true, max_chg_soc: clamped };
    }
    return { ok: false, error: redactText(res?.message || `code ${res?.code}`, cfg) };
  } catch (err) {
    return { ok: false, error: redactText(err?.message || "API error", cfg) };
  }
}

export async function setEcoFlowAcEnabled(cfg, enabled, fetchFn = fetch) {
  if (!cfg.ecoflowActive) {
    return { ok: false, error: "EcoFlow не подключена" };
  }
  if (!cfg.ecoflowAutoControl) {
    return { ok: false, error: "Управление EcoFlow отключено (ECOFLOW_AUTO_CONTROL=false)" };
  }
  const target = enabled ? 1 : 0;
  const payload = {
    id: cmdId(),
    version: "1.0",
    sn: cfg.ecoflowSn,
    moduleType: 5,
    operateType: "acOutCfg",
    params: {
      enabled: target,
      out_voltage: -1,
      out_freq: 255,
      xboost: 255,
    },
  };
  try {
    const res = await signedEcoflowRequest(
      cfg,
      "PUT",
      "/iot-open/sign/device/quota",
      { jsonBody: payload },
      fetchFn
    );
    if (String(res?.code ?? "") === "0") {
      return { ok: true, ac_enabled: target };
    }
    return { ok: false, error: redactText(res?.message || `code ${res?.code}`, cfg) };
  } catch (err) {
    return { ok: false, error: redactText(err?.message || "API error", cfg) };
  }
}
