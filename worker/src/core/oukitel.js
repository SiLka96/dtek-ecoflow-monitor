import { redactText } from "./config.js";

// Pure Web API OUKITEL (Acceleronix / IoT) client: telemetry, 220V AC control, USB/12V DC control, and charge speed limit.

const USER_DOMAIN = "E.SP.4294967410";
const USER_DOMAIN_SECRET = "3aRNUwWahjyANa7WfBK2wCCkxCexB6nXxKJwXxfePvzf";
const APP_ID = "277";
const APP_VERSION = "3.7.5";

const REGION_SERVERS = {
  EU: "https://iot-api.acceleronix.io",
  US: "https://iot-api.quectelus.com",
  CN: "https://iot-api.quectelcn.com",
};

export function normalizeOukitelRegion(region) {
  const r = String(region || "").trim().toUpperCase();
  if (["EU", "EUROPE", "UA", "UKRAINE", "EEA"].includes(r)) return "EU";
  if (["US", "USA", "NA", "NORTH_AMERICA"].includes(r)) return "US";
  if (["CN", "CHINA", "ASIA"].includes(r)) return "CN";
  return "EU";
}

// Pure-JS RFC 1321 MD5 (Web Crypto API does not provide MD5)
const MD5_K = new Uint32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5,  9, 14, 20, 5,  9, 14, 20, 5,  9, 14, 20, 5,  9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

export function md5Hex(input) {
  const bytes = new TextEncoder().encode(String(input));
  const origLen = bytes.length;
  const paddedLen = (((origLen + 8) >> 6) + 1) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[origLen] = 0x80;
  const bitLen = origLen * 8;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLen >>> 0, true);
  view.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const M = new Uint32Array(16);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let j = 0; j < 16; j++) {
      M[j] = view.getUint32(offset + j * 4, true);
    }
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F;
      let g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const sum = (A + F + MD5_K[i] + M[g]) >>> 0;
      const s = MD5_S[i];
      const rot = ((sum << s) | (sum >>> (32 - s))) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + rot) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  let hex = "";
  for (let i = 0; i < 16; i++) {
    hex += out[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const bytes = new Uint8Array(buf);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export async function encryptOukitelPassword(password, randomStr) {
  const md5Upper = md5Hex(randomStr).toUpperCase();
  const enc = new TextEncoder();
  const keyBytes = enc.encode(md5Upper.slice(8, 24));
  const ivBytes = enc.encode(md5Upper.slice(16, 24) + md5Upper.slice(8, 16));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["encrypt"]);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: "AES-CBC", iv: ivBytes },
    key,
    enc.encode(password)
  );
  return bytesToBase64(new Uint8Array(cipherBuf));
}

export async function calculateLoginSignature(email, pwdB64, randomStr) {
  return sha256Hex(`${email}${pwdB64}${randomStr}${USER_DOMAIN_SECRET}`);
}

function randomAlphaNum(len = 16) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const arr = new Uint32Array(len);
  crypto.getRandomValues(arr);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += chars[arr[i] % chars.length];
  }
  return out;
}

export function hasValidOukitelToken(state, nowSec = Math.floor(Date.now() / 1000)) {
  const ouk = state?.oukitel;
  if (!ouk || !ouk.token) return false;
  const exp = Number(ouk.token_expires_at ?? 0);
  return Number.isFinite(exp) && exp > nowSec + 120;
}

function toFloat(val) {
  if (val === null || val === undefined || typeof val === "boolean") return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function parseOnlineStatus(obj, defaultVal = true) {
  if (!obj || typeof obj !== "object") return defaultVal;
  for (const key of ["onlineStatus", "isOnline", "online", "deviceStatus", "status"]) {
    const val = obj[key];
    if (val !== null && val !== undefined) {
      if (typeof val === "boolean") return val;
      if (typeof val === "number") return Math.trunc(val) === 1;
      if (typeof val === "string") {
        const s = val.trim().toLowerCase();
        if (["1", "true", "online", "在线"].includes(s)) return true;
        if (["0", "false", "offline", "离线"].includes(s)) return false;
      }
    }
  }
  return defaultVal;
}

function isStructSwitchModel(productKey, productName) {
  const pk = String(productKey || "").trim().toLowerCase();
  const pn = String(productName || "").trim().toLowerCase();
  if (
    pk === "p11ssr" ||
    pn.includes("bp2000") ||
    pn.includes("2000/pro") ||
    pn.includes("48v") ||
    (pn.includes("2000") && pn.includes("bp"))
  ) {
    return true;
  }
  if (["p11wn7", "p11uve"].includes(pk) || ["2001", "1000", "1500"].some((x) => pn.includes(x))) {
    return false;
  }
  return false;
}

function emptyOfflineOuk(apiOk, reusedToken = false, error = null) {
  const out = {
    grid_status: "offline",
    soc: null,
    ac_enabled: null,
    dc_enabled: null,
    watts_in: null,
    watts_out: null,
    ac_in_vol_v: null,
    ac_in_freq_hz: null,
    remain_minutes: null,
    ac_chg_limit: null,
    temp_c: null,
    bms_version: null,
    ac_version: null,
    telemetry_age_sec: null,
    is_stale: false,
    api_ok: apiOk,
    reused_token: reusedToken,
  };
  if (error) out.error = error;
  return out;
}

function parseSwitchFlag(metrics, subData, key, allowNumericFallback = false) {
  let raw = metrics[key];
  if ((raw === undefined || raw === null) && subData && typeof subData === "object") {
    raw = subData[key];
    if ((raw === undefined || raw === null) && allowNumericFallback) {
      raw = subData[1] ?? subData["1"];
    }
  }
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") {
    return ["1", "true"].includes(raw.trim().toLowerCase()) ? 1 : 0;
  }
  return raw ? 1 : 0;
}

export function parseOukitelTelemetry(
  attrData,
  deviceOnline = true,
  reusedToken = false,
  nowSec = Date.now() / 1000
) {
  const deviceData = attrData?.deviceData || {};
  const tslList = Array.isArray(attrData?.customizeTslInfo) ? attrData.customizeTslInfo : [];

  const isOnline = parseOnlineStatus(deviceData, deviceOnline);
  if (!isOnline) {
    return emptyOfflineOuk(true, reusedToken);
  }

  const metrics = {};
  const metricTsMs = {};
  for (const item of tslList) {
    const code = item?.resourceCode;
    const valRaw = item?.resourceValce ?? item?.resourceValue;
    const dtype = String(item?.dataType || "").toUpperCase();
    if (!code || valRaw === null || valRaw === undefined) continue;

    const rawCt = item?.createTime ?? item?.updateTime;
    if (rawCt !== null && rawCt !== undefined && String(rawCt).trim() !== "") {
      const ctNum = Number(rawCt);
      if (Number.isFinite(ctNum)) {
        if (ctNum > 1_000_000_000_000) metricTsMs[code] = Math.trunc(ctNum);
        else if (ctNum > 1_000_000_000) metricTsMs[code] = Math.trunc(ctNum * 1000);
      }
    }

    if (dtype === "INT") {
      const f = toFloat(valRaw);
      metrics[code] = f !== null ? Math.round(f) : null;
    } else if (dtype === "BOOL") {
      metrics[code] = typeof valRaw === "boolean" ? valRaw : ["true", "1"].includes(String(valRaw).trim().toLowerCase());
    } else if (dtype === "STRUCT") {
      if (typeof valRaw === "object") {
        metrics[code] = valRaw;
      } else {
        try {
          metrics[code] = JSON.parse(String(valRaw));
        } catch {
          metrics[code] = valRaw;
        }
      }
    } else {
      metrics[code] = valRaw;
    }
  }

  const coreTs = ["battery_percentage", "total_input_power", "total_output_power", "ac_input"]
    .map((k) => metricTsMs[k])
    .filter((v) => v !== undefined);
  const telemetryTsMs = coreTs.length > 0 ? Math.max(...coreTs) : null;
  const telemetryAgeSec =
    telemetryTsMs !== null ? Math.max(0, Math.round(nowSec - telemetryTsMs / 1000)) : null;
  const isStale = telemetryAgeSec !== null && telemetryAgeSec > 2400;

  const soc = toFloat(metrics.battery_percentage);
  const acIn = toFloat(metrics.ac_input);
  const dcIn = toFloat(metrics.dc_input);
  let totalIn = toFloat(metrics.total_input_power);
  let totalOut = toFloat(metrics.total_output_power);

  const acData = metrics.ac_data && typeof metrics.ac_data === "object" ? metrics.ac_data : {};
  const dcData = metrics.dc_data && typeof metrics.dc_data === "object" ? metrics.dc_data : {};

  if (totalIn === null && (acIn !== null || dcIn !== null)) {
    totalIn = (acIn ?? 0) + (dcIn ?? 0);
  }
  if (totalOut === null) {
    const ac1Out = toFloat(acData.ac1_output);
    const car1Out = toFloat(dcData.car1_output);
    if (ac1Out !== null || car1Out !== null) {
      totalOut = (ac1Out ?? 0) + (car1Out ?? 0);
    }
  }

  const acEnabled = parseSwitchFlag(metrics, acData, "ac_switch", true);
  const dcEnabled = parseSwitchFlag(metrics, dcData, "dc_switch", false);

  const nonDcIn = totalIn !== null ? totalIn - (dcIn ?? 0) : null;
  const hasGrid = Boolean(
    (acIn !== null && acIn > 2) ||
    (nonDcIn !== null && nonDcIn > 2)
  );

  const acInVolV = toFloat(metrics.ac_input_voltage ?? metrics.ac_in_vol);
  const acInFreqHz = toFloat(metrics.ac_input_frequency ?? metrics.ac_in_freq);

  const validMin = (val) => {
    const f = toFloat(val);
    if (f === null) return null;
    const iv = Math.round(f);
    return iv > 0 && iv < 5940 ? iv : null;
  };

  const remChg = validMin(metrics.remain_charging_time);
  const remDsg = validMin(metrics.remain_time);
  const tempF = toFloat(metrics.temp);
  const chgLimF = toFloat(metrics.ac_charging_limit);

  // At high SOC (>=88% BMS hysteresis) or when AC charging is paused (0%), OUKITEL's AC input
  // wattmeter has a ~15W deadzone on AC bypass while still reporting remain_time.
  const highSocOrPaused = (soc !== null && soc >= 88) || (chgLimF !== null && chgLimF <= 0);
  const aboveDeadzoneLoad = totalOut !== null && totalOut > 15;
  const lowSocDischarging =
    !highSocOrPaused && ((totalOut !== null && totalOut > 2) || remDsg !== null);
  const isDischarging = !hasGrid && (aboveDeadzoneLoad || lowSocDischarging);

  let gridStatus = "unknown";
  if (isStale) {
    gridStatus = "unknown";
  } else if (hasGrid) {
    gridStatus = "on";
  } else if (isDischarging) {
    gridStatus = "off";
  }

  const bmsVerF = toFloat(metrics.BMS_Version);
  const acVerF = toFloat(metrics.AC_Version);
  const remainMinutes = gridStatus === "on" ? remChg : gridStatus === "off" ? remDsg : null;

  return {
    grid_status: gridStatus,
    soc: soc !== null ? Math.round(soc) : null,
    ac_enabled: acEnabled,
    dc_enabled: dcEnabled,
    watts_in: totalIn !== null ? Math.round(totalIn) : null,
    watts_out: totalOut !== null ? Math.round(totalOut) : null,
    ac_in_vol_v: acInVolV !== null ? Math.round(acInVolV * 10) / 10 : null,
    ac_in_freq_hz: acInFreqHz !== null ? Math.round(acInFreqHz * 10) / 10 : null,
    remain_minutes: remainMinutes,
    ac_chg_limit: chgLimF !== null ? Math.round(chgLimF) : null,
    temp_c: tempF !== null ? Math.round(tempF) : null,
    bms_version: bmsVerF !== null ? Math.round(bmsVerF) : null,
    ac_version: acVerF !== null ? Math.round(acVerF) : null,
    telemetry_age_sec: telemetryAgeSec,
    is_stale: isStale,
    api_ok: true,
    reused_token: reusedToken,
  };
}

function authHeaders(token) {
  return {
    appversion: APP_VERSION,
    appsystemtype: "android",
    appid: APP_ID,
    Authorization: token || "",
    "User-Agent": "okhttp/4.9.3",
  };
}

async function loginOukitel(cfg, baseUrl, fetchFn = fetch) {
  const randomStr = randomAlphaNum(16);
  const pwdEnc = await encryptOukitelPassword(cfg.oukitelPassword, randomStr);
  const signature = await calculateLoginSignature(cfg.oukitelEmail, pwdEnc, randomStr);

  const body = new URLSearchParams({
    email: cfg.oukitelEmail,
    pwd: pwdEnc,
    random: randomStr,
    userDomain: USER_DOMAIN,
    signature,
  });

  const resp = await fetchFn(`${baseUrl}/v2/enduser/enduserapi/emailPwdLogin`, {
    method: "POST",
    headers: {
      appversion: APP_VERSION,
      appsystemtype: "android",
      appid: APP_ID,
      "User-Agent": "okhttp/4.9.3",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`);
  }
  const res = await resp.json();
  if (res?.code !== 200 || !res?.data?.accessToken?.token) {
    throw new Error(`Login failed (${res?.code ?? "err"}): ${redactText(res?.msg || "auth_error", cfg)}`);
  }

  const rawExp = res.data.accessToken.expirationTime;
  let exp = rawExp !== null && rawExp !== undefined && String(rawExp).trim() !== "" ? Number(rawExp) : NaN;
  if (Number.isFinite(exp) && exp > 1_000_000_000_000) {
    exp = Math.floor(exp / 1000);
  }
  if (!Number.isFinite(exp) || exp <= 0) {
    exp = Math.floor(Date.now() / 1000) + 7000;
  }

  return {
    token: String(res.data.accessToken.token),
    token_expires_at: Math.trunc(exp),
  };
}

async function ensureSession(cfg, state, baseUrl, fetchFn = fetch) {
  if (hasValidOukitelToken(state)) {
    return {
      token: String(state.oukitel.token),
      token_expires_at: Number(state.oukitel.token_expires_at),
      reused: true,
    };
  }
  const fresh = await loginOukitel(cfg, baseUrl, fetchFn);
  if (state && typeof state === "object") {
    state.oukitel = state.oukitel || {};
    state.oukitel.token = fresh.token;
    state.oukitel.token_expires_at = fresh.token_expires_at;
  }
  return { ...fresh, reused: false };
}

async function fetchDevicesWithSession(cfg, baseUrl, session, state, fetchFn, retryOnAuth = true) {
  const resp = await fetchFn(`${baseUrl}/v2/binding/enduserapi/userDeviceList`, {
    method: "GET",
    headers: authHeaders(session.token),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const res = await resp.json();
  if (res?.code === 5032 && retryOnAuth) {
    const fresh = await loginOukitel(cfg, baseUrl, fetchFn);
    session.token = fresh.token;
    session.token_expires_at = fresh.token_expires_at;
    session.reused = false;
    if (state && typeof state === "object") {
      state.oukitel = state.oukitel || {};
      state.oukitel.token = fresh.token;
      state.oukitel.token_expires_at = fresh.token_expires_at;
    }
    return fetchDevicesWithSession(cfg, baseUrl, session, state, fetchFn, false);
  }
  if (res?.code !== 200) {
    throw new Error(`DeviceList failed (${res?.code ?? "err"})`);
  }
  return Array.isArray(res?.data?.list) ? res.data.list : [];
}

async function fetchAttrsWithSession(cfg, baseUrl, session, state, pk, dk, fetchFn, retryOnAuth = true) {
  const sp = new URLSearchParams({ pk, dk });
  const resp = await fetchFn(`${baseUrl}/v2/binding/enduserapi/getDeviceBusinessAttributes?${sp.toString()}`, {
    method: "GET",
    headers: authHeaders(session.token),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const res = await resp.json();
  if (res?.code === 5032 && retryOnAuth) {
    const fresh = await loginOukitel(cfg, baseUrl, fetchFn);
    session.token = fresh.token;
    session.token_expires_at = fresh.token_expires_at;
    session.reused = false;
    if (state && typeof state === "object") {
      state.oukitel = state.oukitel || {};
      state.oukitel.token = fresh.token;
      state.oukitel.token_expires_at = fresh.token_expires_at;
    }
    return fetchAttrsWithSession(cfg, baseUrl, session, state, pk, dk, fetchFn, false);
  }
  if (res?.code !== 200) {
    throw new Error(`Telemetry failed (${res?.code ?? "err"})`);
  }
  return res?.data || {};
}

async function triggerOukitelLiveTelemetry(baseUrl, token, pk, dk, attrData, fetchFn) {
  const tsl = Array.isArray(attrData?.customizeTslInfo) ? attrData.customizeTslInfo : [];
  const hfrItem = tsl.find((x) => x?.resourceCode === "high_frequency_reporting");
  if (!hfrItem) return false;
  const hfrVal = String(hfrItem.dataType || "").toUpperCase() === "BOOL" ? true : 1;
  try {
    const resp = await fetchFn(`${baseUrl}/v2/binding/enduserapi/batchControlDevice`, {
      method: "POST",
      headers: {
        ...authHeaders(token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        data: JSON.stringify([{ high_frequency_reporting: hfrVal }]),
        deviceList: [{ deviceKey: dk, productKey: pk }],
        cacheTime: 60,
        isCache: 1,
        isCover: 1,
        dataFormat: 0,
        type: 2,
      }),
    });
    if (!resp.ok) return false;
    const res = await resp.json().catch(() => ({}));
    return res?.code === 200;
  } catch {
    return false;
  }
}

export async function fetchOukitelStatus(cfg, state = null, fetchFn = fetch, forceWake = true) {
  if (!cfg.oukitelActive) {
    return emptyOfflineOuk(false, false, "OUKITEL не подключена");
  }
  const region = normalizeOukitelRegion(cfg.oukitelRegion);
  const baseUrl = REGION_SERVERS[region];

  try {
    const session = await ensureSession(cfg, state, baseUrl, fetchFn);
    const devices = await fetchDevicesWithSession(cfg, baseUrl, session, state, fetchFn);
    if (!devices.length) {
      return {
        ...emptyOfflineOuk(true, session.reused, "Устройства OUKITEL не найдены"),
        token: session.token,
        token_expires_at: session.token_expires_at,
      };
    }

    const dev = devices.find((d) => parseOnlineStatus(d, true)) || devices[0];
    const isOnline = parseOnlineStatus(dev, true);
    if (!isOnline) {
      return {
        ...emptyOfflineOuk(true, session.reused),
        token: session.token,
        token_expires_at: session.token_expires_at,
      };
    }

    const pk = String(dev.productKey || "");
    const dk = String(dev.deviceKey || "");
    if (!pk || !dk) {
      return {
        ...emptyOfflineOuk(true, session.reused),
        token: session.token,
        token_expires_at: session.token_expires_at,
      };
    }

    const attrData = await fetchAttrsWithSession(cfg, baseUrl, session, state, pk, dk, fetchFn);
    let parsed = parseOukitelTelemetry(attrData, isOnline, session.reused);

    // Wake OUKITEL MCU to push fresh telemetry only when explicitly requested (manual refresh/status)
    if (forceWake && parsed.telemetry_age_sec !== null && parsed.telemetry_age_sec > 90) {
      const woke = await triggerOukitelLiveTelemetry(baseUrl, session.token, pk, dk, attrData, fetchFn);
      if (woke) {
        const wokeAt = Math.floor(Date.now() / 1000);
        await new Promise((r) => setTimeout(r, 2500));
        const freshAttr = await fetchAttrsWithSession(cfg, baseUrl, session, state, pk, dk, fetchFn);
        parsed = parseOukitelTelemetry(freshAttr, isOnline, session.reused);
        parsed.last_wake_ts = wokeAt;
      }
    }

    parsed.token = session.token;
    parsed.token_expires_at = session.token_expires_at;
    return parsed;
  } catch (err) {
    return emptyOfflineOuk(false, hasValidOukitelToken(state), redactText(err?.message || "API error", cfg));
  }
}

async function sendOukitelControl(cfg, state, buildPropsFn, onSuccessFn, fetchFn = fetch, retryOnAuth = true) {
  if (!cfg.oukitelActive) {
    return { ok: false, error: "OUKITEL не подключена" };
  }
  if (!cfg.oukitelAutoControl) {
    return { ok: false, error: "Управление OUKITEL отключено (OUKITEL_AUTO_CONTROL=false)" };
  }
  const region = normalizeOukitelRegion(cfg.oukitelRegion);
  const baseUrl = REGION_SERVERS[region];
  const workState = state && typeof state === "object" ? state : { oukitel: {} };

  try {
    const session = await ensureSession(cfg, workState, baseUrl, fetchFn);
    const devices = await fetchDevicesWithSession(cfg, baseUrl, session, workState, fetchFn);
    if (!devices.length) {
      return { ok: false, error: "Устройства OUKITEL не найдены" };
    }
    const dev = devices.find((d) => parseOnlineStatus(d, true)) || devices[0];
    if (!parseOnlineStatus(dev, true)) {
      return { ok: false, error: "OUKITEL не в сети" };
    }

    const pk = String(dev.productKey || "");
    const dk = String(dev.deviceKey || "");
    const pn = String(dev.productName || dev.deviceName || "");
    if (!pk || !dk) {
      return { ok: false, error: "Не найдены ключи устройства OUKITEL" };
    }

    const props = buildPropsFn(pk, pn);
    const resp = await fetchFn(`${baseUrl}/v2/binding/enduserapi/batchControlDevice`, {
      method: "POST",
      headers: {
        ...authHeaders(session.token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        data: JSON.stringify(props),
        deviceList: [{ deviceKey: dk, productKey: pk }],
        cacheTime: 60,
        isCache: 1,
        isCover: 1,
        dataFormat: 0,
        type: 2,
      }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const res = await resp.json();

    if (res?.code === 5032 && retryOnAuth) {
      const fresh = await loginOukitel(cfg, baseUrl, fetchFn);
      workState.oukitel = workState.oukitel || {};
      workState.oukitel.token = fresh.token;
      workState.oukitel.token_expires_at = fresh.token_expires_at;
      return sendOukitelControl(cfg, workState, buildPropsFn, onSuccessFn, fetchFn, false);
    }

    if (res?.code === 200) {
      return {
        ok: true,
        ...onSuccessFn(),
        token: session.token,
        token_expires_at: session.token_expires_at,
      };
    }

    return {
      ok: false,
      error: redactText(res?.msg || `code ${res?.code}`, cfg),
    };
  } catch (err) {
    return {
      ok: false,
      error: redactText(err?.message || "API error", cfg),
    };
  }
}

export async function setOukitelAcEnabled(cfg, state, enabled, fetchFn = fetch, retryOnAuth = true) {
  const targetBool = Boolean(enabled);
  return sendOukitelControl(
    cfg,
    state,
    (pk, pn) => (isStructSwitchModel(pk, pn) ? [{ ac_data: { ac_switch: targetBool } }] : [{ ac_switch: targetBool }]),
    () => ({ ac_enabled: targetBool ? 1 : 0 }),
    fetchFn,
    retryOnAuth
  );
}

export async function setOukitelDcEnabled(cfg, state, enabled, fetchFn = fetch, retryOnAuth = true) {
  const targetBool = Boolean(enabled);
  return sendOukitelControl(
    cfg,
    state,
    (pk, pn) => (isStructSwitchModel(pk, pn) ? [{ dc_data: { dc_switch: targetBool } }] : [{ dc_switch: targetBool }]),
    () => ({ dc_enabled: targetBool ? 1 : 0 }),
    fetchFn,
    retryOnAuth
  );
}

export async function setOukitelChargeLimit(cfg, state, limitPct, fetchFn = fetch, retryOnAuth = true) {
  const clamped = Math.max(0, Math.min(100, Math.round(Number(limitPct))));
  return sendOukitelControl(
    cfg,
    state,
    () => [{ ac_charging_limit: clamped }],
    () => ({ ac_chg_limit: clamped }),
    fetchFn,
    retryOnAuth
  );
}
