import base64
import hashlib
import json
import random
import string
import time
from typing import Any
import requests

from config import Config, redact_text

# HARD SAFETY INVARIANT:
# This module ONLY reads telemetry and (optionally) controls the 220V AC inverter (ac_switch).
# It MUST NEVER contain any command or logic capable of disabling DC/12V/USB outputs.

USER_DOMAIN = "E.SP.4294967410"
USER_DOMAIN_SECRET = "3aRNUwWahjyANa7WfBK2wCCkxCexB6nXxKJwXxfePvzf"
APP_ID = "277"
APP_VERSION = "3.7.5"

REGION_SERVERS: dict[str, str] = {
    "EU": "https://iot-api.acceleronix.io",
    "US": "https://iot-api.quectelus.com",
    "CN": "https://iot-api.quectelcn.com",
}

_AES_SBOX = (
    0x63, 0x7C, 0x77, 0x7B, 0xF2, 0x6B, 0x6F, 0xC5, 0x30, 0x01, 0x67, 0x2B, 0xFE, 0xD7, 0xAB, 0x76,
    0xCA, 0x82, 0xC9, 0x7D, 0xFA, 0x59, 0x47, 0xF0, 0xAD, 0xD4, 0xA2, 0xAF, 0x9C, 0xA4, 0x72, 0xC0,
    0xB7, 0xFD, 0x93, 0x26, 0x36, 0x3F, 0xF7, 0xCC, 0x34, 0xA5, 0xE5, 0xF1, 0x71, 0xD8, 0x31, 0x15,
    0x04, 0xC7, 0x23, 0xC3, 0x18, 0x96, 0x05, 0x9A, 0x07, 0x12, 0x80, 0xE2, 0xEB, 0x27, 0xB2, 0x75,
    0x09, 0x83, 0x2C, 0x1A, 0x1B, 0x6E, 0x5A, 0xA0, 0x52, 0x3B, 0xD6, 0xB3, 0x29, 0xE3, 0x2F, 0x84,
    0x53, 0xD1, 0x00, 0xED, 0x20, 0xFC, 0xB1, 0x5B, 0x6A, 0xCB, 0xBE, 0x39, 0x4A, 0x4C, 0x58, 0xCF,
    0xD0, 0xEF, 0xAA, 0xFB, 0x43, 0x4D, 0x33, 0x85, 0x45, 0xF9, 0x02, 0x7F, 0x50, 0x3C, 0x9F, 0xA8,
    0x51, 0xA3, 0x40, 0x8F, 0x92, 0x9D, 0x38, 0xF5, 0xBC, 0xB6, 0xDA, 0x21, 0x10, 0xFF, 0xF3, 0xD2,
    0xCD, 0x0C, 0x13, 0xEC, 0x5F, 0x97, 0x44, 0x17, 0xC4, 0xA7, 0x7E, 0x3D, 0x64, 0x5D, 0x19, 0x73,
    0x60, 0x81, 0x4F, 0xDC, 0x22, 0x2A, 0x90, 0x88, 0x46, 0xEE, 0xB8, 0x14, 0xDE, 0x5E, 0x0B, 0xDB,
    0xE0, 0x32, 0x3A, 0x0A, 0x49, 0x06, 0x24, 0x5C, 0xC2, 0xD3, 0xAC, 0x62, 0x91, 0x95, 0xE4, 0x79,
    0xE7, 0xC8, 0x37, 0x6D, 0x8D, 0xD5, 0x4E, 0xA9, 0x6C, 0x56, 0xF4, 0xEA, 0x65, 0x7A, 0xAE, 0x08,
    0xBA, 0x78, 0x25, 0x2E, 0x1C, 0xA6, 0xB4, 0xC6, 0xE8, 0xDD, 0x74, 0x1F, 0x4B, 0xBD, 0x8B, 0x8A,
    0x70, 0x3E, 0xB5, 0x66, 0x48, 0x03, 0xF6, 0x0E, 0x61, 0x35, 0x57, 0xB9, 0x86, 0xC1, 0x1D, 0x9E,
    0xE1, 0xF8, 0x98, 0x11, 0x69, 0xD9, 0x8E, 0x94, 0x9B, 0x1E, 0x87, 0xE9, 0xCE, 0x55, 0x28, 0xDF,
    0x8C, 0xA1, 0x89, 0x0D, 0xBF, 0xE6, 0x42, 0x68, 0x41, 0x99, 0x2D, 0x0F, 0xB0, 0x54, 0xBB, 0x16,
)
_AES_RCON = (0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1B, 0x36)


def _xtime(a: int) -> int:
    return ((a << 1) ^ 0x1B) & 0xFF if (a & 0x80) else (a << 1)


def _aes_expand_key_128(key: bytes) -> list[list[int]]:
    if len(key) != 16:
        raise ValueError("AES-128 key must be 16 bytes")
    w = [list(key[4 * i : 4 * i + 4]) for i in range(4)]
    for i in range(4, 44):
        t = list(w[i - 1])
        if i % 4 == 0:
            t = [
                _AES_SBOX[t[1]] ^ _AES_RCON[i // 4 - 1],
                _AES_SBOX[t[2]],
                _AES_SBOX[t[3]],
                _AES_SBOX[t[0]],
            ]
        w.append([w[i - 4][j] ^ t[j] for j in range(4)])
    return w


def _aes_encrypt_block(block: bytes, w: list[list[int]]) -> bytes:
    s = [[block[r + 4 * c] for c in range(4)] for r in range(4)]
    for r in range(4):
        for c in range(4):
            s[r][c] ^= w[c][r]
    for rnd in range(1, 11):
        for r in range(4):
            for c in range(4):
                s[r][c] = _AES_SBOX[s[r][c]]
        s[1] = s[1][1:] + s[1][:1]
        s[2] = s[2][2:] + s[2][:2]
        s[3] = s[3][3:] + s[3][:3]
        if rnd < 10:
            for c in range(4):
                a0, a1, a2, a3 = s[0][c], s[1][c], s[2][c], s[3][c]
                t = a0 ^ a1 ^ a2 ^ a3
                s[0][c] ^= t ^ _xtime(a0 ^ a1)
                s[1][c] ^= t ^ _xtime(a1 ^ a2)
                s[2][c] ^= t ^ _xtime(a2 ^ a3)
                s[3][c] ^= t ^ _xtime(a3 ^ a0)
        for r in range(4):
            for c in range(4):
                s[r][c] ^= w[4 * rnd + c][r]
    return bytes(s[r][c] for c in range(4) for r in range(4))


def aes_128_cbc_encrypt(plaintext: bytes, key: bytes, iv: bytes) -> bytes:
    if len(iv) != 16:
        raise ValueError("AES-128-CBC IV must be 16 bytes")
    pad_len = 16 - (len(plaintext) % 16)
    padded = plaintext + bytes([pad_len] * pad_len)
    w = _aes_expand_key_128(key)
    out = bytearray()
    prev = iv
    for i in range(0, len(padded), 16):
        blk = bytes(padded[i + j] ^ prev[j] for j in range(16))
        enc = _aes_encrypt_block(blk, w)
        out.extend(enc)
        prev = enc
    return bytes(out)


def normalize_oukitel_region(region: str) -> str:
    r = (region or "").strip().upper()
    if r in ("EU", "EUROPE", "UA", "UKRAINE", "EEA"):
        return "EU"
    if r in ("US", "USA", "NA", "NORTH_AMERICA"):
        return "US"
    if r in ("CN", "CHINA", "ASIA"):
        return "CN"
    return "EU"


def encrypt_oukitel_password(password: str, random_str: str) -> str:
    md5_hex = hashlib.md5(random_str.encode("utf-8")).hexdigest().upper()
    key = md5_hex[8:24].encode("utf-8")
    iv = (md5_hex[16:24] + md5_hex[8:16]).encode("utf-8")
    cipher_bytes = aes_128_cbc_encrypt(password.encode("utf-8"), key, iv)
    return base64.b64encode(cipher_bytes).decode("utf-8")


def calculate_login_signature(email: str, pwd_b64: str, random_str: str) -> str:
    raw = f"{email}{pwd_b64}{random_str}{USER_DOMAIN_SECRET}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def has_valid_oukitel_token(state: dict[str, Any] | None, now_sec: float | None = None) -> bool:
    if not isinstance(state, dict):
        return False
    ouk = state.get("oukitel")
    if not isinstance(ouk, dict) or not ouk.get("token"):
        return False
    try:
        exp = float(ouk.get("token_expires_at") or 0)
    except (TypeError, ValueError):
        return False
    cur = time.time() if now_sec is None else float(now_sec)
    return exp > (cur + 120.0)


def _to_float(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


def _parse_online_status(obj: dict[str, Any], default: bool = True) -> bool:
    for key in ("onlineStatus", "isOnline", "online", "deviceStatus", "status"):
        if key in obj and obj[key] is not None:
            val = obj[key]
            if isinstance(val, bool):
                return val
            if isinstance(val, (int, float)):
                return int(val) == 1
            if isinstance(val, str):
                s = val.strip().lower()
                if s in ("1", "true", "online", "在线"):
                    return True
                if s in ("0", "false", "offline", "离线"):
                    return False
    return default


OUKITEL_STALE_SEC = 2400
OUKITEL_WAKE_IMMEDIATE_SEC = 90
OUKITEL_WAKE_OUTAGE_SEC = 1200
OUKITEL_WAKE_NORMAL_SEC = 1800
OUKITEL_WAKE_RARE_SEC = 3600


def resolve_oukitel_wake_max_age_sec(
    now_kyiv: Any,
    *,
    force_immediate: bool = False,
    grid_transition: bool = False,
    grid_is_off: bool = False,
    wake_mode: str = "smart",
) -> int | None:
    """
    Decide how old OUKITEL cloud telemetry may be before sending high_frequency_reporting=1.
    Every batchControlDevice write wakes the OUKITEL P1000 Plus MCU and lights up its LCD
    for ~3-5 minutes, so automated cron runs respect wake_mode ("manual" | "smart" | "rare"):
      - Manual --force-report / --force-dtek: wake if >90s
      - wake_mode == "manual": never wake automatically (LCD stays dark until manual refresh)
      - Night quiet hours (00:00-08:59 Kyiv): never wake automatically (keep LCD dark)
      - Daytime grid transition (EcoFlow just switched ON<->OFF): wake immediately if >90s
      - wake_mode == "rare": wake at most once every 60 min (3600s) during daytime
      - wake_mode == "smart": 20 min (1200s) during outage, 30 min (1800s) normal
    """
    if force_immediate:
        return OUKITEL_WAKE_IMMEDIATE_SEC
    mode = str(wake_mode or "smart").strip().lower()
    if mode == "manual":
        return None
    hour = getattr(now_kyiv, "hour", 12)
    if 0 <= hour < 9:
        return None
    if grid_transition:
        return OUKITEL_WAKE_IMMEDIATE_SEC
    if mode == "rare":
        return OUKITEL_WAKE_RARE_SEC
    if grid_is_off:
        return OUKITEL_WAKE_OUTAGE_SEC
    return OUKITEL_WAKE_NORMAL_SEC


def _is_struct_switch_model(product_key: str | None, product_name: str | None) -> bool:
    pk = (product_key or "").strip().lower()
    pn = (product_name or "").strip().lower()
    if pk in ("p11ssr",) or "bp2000" in pn or "2000/pro" in pn or "48v" in pn or ("2000" in pn and "bp" in pn):
        return True
    if pk in ("p11wn7", "p11uve") or any(x in pn for x in ("2001", "1000", "1500")):
        return False
    return False


def _parse_switch_flag(
    metrics: dict[str, Any],
    sub_data: dict[str, Any],
    key: str,
    allow_numeric_fallback: bool = False,
) -> int | None:
    raw = metrics.get(key)
    if raw is None and sub_data:
        raw = sub_data.get(key)
        if raw is None and allow_numeric_fallback:
            raw = sub_data.get(1) if 1 in sub_data else sub_data.get("1")
    if raw is None:
        return None
    if isinstance(raw, str):
        return 1 if raw.strip().lower() in ("1", "true") else 0
    return 1 if bool(raw) else 0


def parse_oukitel_telemetry(
    attr_data: dict[str, Any],
    device_online: bool = True,
    reused_token: bool = False,
    now_ts: float | None = None,
) -> dict[str, Any]:
    device_data = attr_data.get("deviceData") or {}
    tsl_list = attr_data.get("customizeTslInfo") or []

    is_online = _parse_online_status(device_data, default=device_online)
    if not is_online:
        return _offline_result(api_ok=True, reused_token=reused_token)

    metrics: dict[str, Any] = {}
    metric_ts_ms: dict[str, int] = {}
    for item in tsl_list:
        code = item.get("resourceCode")
        val_raw = item.get("resourceValce")
        if val_raw is None:
            val_raw = item.get("resourceValue")
        dtype = str(item.get("dataType") or "").upper()
        if not code or val_raw is None:
            continue
        raw_ct = item.get("createTime") or item.get("updateTime")
        if raw_ct is not None:
            try:
                ct_i = int(float(raw_ct))
                if ct_i > 1_000_000_000_000:
                    metric_ts_ms[code] = ct_i
                elif ct_i > 1_000_000_000:
                    metric_ts_ms[code] = ct_i * 1000
            except (TypeError, ValueError):
                pass
        if dtype == "INT":
            f = _to_float(val_raw)
            metrics[code] = int(round(f)) if f is not None else None
        elif dtype == "BOOL":
            if isinstance(val_raw, bool):
                metrics[code] = val_raw
            else:
                metrics[code] = str(val_raw).strip().lower() in ("true", "1")
        elif dtype == "STRUCT":
            if isinstance(val_raw, dict):
                metrics[code] = val_raw
            else:
                try:
                    metrics[code] = json.loads(str(val_raw))
                except Exception:
                    metrics[code] = val_raw
        else:
            metrics[code] = val_raw

    core_ts = [
        metric_ts_ms[k]
        for k in ("battery_percentage", "total_input_power", "total_output_power", "ac_input")
        if k in metric_ts_ms
    ]
    telemetry_ts_ms = max(core_ts) if core_ts else None
    cur_sec = time.time() if now_ts is None else float(now_ts)
    telemetry_age_sec: int | None = None
    if telemetry_ts_ms is not None:
        telemetry_age_sec = max(0, int(round(cur_sec - telemetry_ts_ms / 1000.0)))
    is_stale = telemetry_age_sec is not None and telemetry_age_sec > OUKITEL_STALE_SEC

    soc = _to_float(metrics.get("battery_percentage"))
    ac_in = _to_float(metrics.get("ac_input"))
    dc_in = _to_float(metrics.get("dc_input"))
    total_in = _to_float(metrics.get("total_input_power"))
    total_out = _to_float(metrics.get("total_output_power"))

    ac_data = metrics.get("ac_data") if isinstance(metrics.get("ac_data"), dict) else {}
    dc_data = metrics.get("dc_data") if isinstance(metrics.get("dc_data"), dict) else {}

    if total_in is None and (ac_in is not None or dc_in is not None):
        total_in = (ac_in or 0.0) + (dc_in or 0.0)
    if total_out is None:
        ac1_out = _to_float(ac_data.get("ac1_output") if ac_data else None)
        car1_out = _to_float(dc_data.get("car1_output") if dc_data else None)
        if ac1_out is not None or car1_out is not None:
            total_out = (ac1_out or 0.0) + (car1_out or 0.0)

    ac_enabled = _parse_switch_flag(metrics, ac_data, "ac_switch", allow_numeric_fallback=True)
    dc_enabled = _parse_switch_flag(metrics, dc_data, "dc_switch", allow_numeric_fallback=False)

    # Grid detection: treat AC mains (>2 W) OR non-DC input (>2 W, e.g. bypass at 99% SOC where ac_input=0) as on grid,
    # while still avoiding false positives from solar-only dc_input.
    non_dc_in = (total_in - (dc_in or 0.0)) if total_in is not None else None
    has_grid = bool(
        (ac_in is not None and ac_in > 2.0)
        or (non_dc_in is not None and non_dc_in > 2.0)
    )

    # OUKITEL P-series cloud TSL does not normally report wall AC input voltage/frequency
    # (ACvoltage_Switchover is the inverter output setting, NOT grid input voltage).
    ac_in_vol_v = _to_float(metrics.get("ac_input_voltage") or metrics.get("ac_in_vol"))
    ac_in_freq_hz = _to_float(metrics.get("ac_input_frequency") or metrics.get("ac_in_freq"))

    def _valid_min(val: Any) -> int | None:
        f = _to_float(val)
        if f is None:
            return None
        iv = int(round(f))
        if 0 < iv < 5940:
            return iv
        return None

    rem_chg = _valid_min(metrics.get("remain_charging_time"))
    rem_dsg = _valid_min(metrics.get("remain_time"))
    temp_f = _to_float(metrics.get("temp"))
    chg_lim_f = _to_float(metrics.get("ac_charging_limit"))

    # At high SOC (>=88% BMS hysteresis) or when AC charging is paused (0%), OUKITEL's AC input
    # wattmeter has a ~15W deadzone on AC bypass while still reporting remain_time.
    high_soc_or_paused = (soc is not None and soc >= 88.0) or (chg_lim_f is not None and chg_lim_f <= 0.0)
    above_deadzone_load = total_out is not None and total_out > 15.0
    low_soc_discharging = (not high_soc_or_paused) and (
        (total_out is not None and total_out > 2.0) or (rem_dsg is not None)
    )
    is_discharging = (not has_grid) and (above_deadzone_load or low_soc_discharging)
    if is_stale:
        # Stale cloud shadow (>10 min old): never trust stale grid state for transitions
        grid_status = "unknown"
    elif has_grid:
        grid_status = "on"
    elif is_discharging:
        grid_status = "off"
    else:
        # Idle / high-SOC float within wattmeter deadzone: defer to sibling station or DTEK
        grid_status = "unknown"

    bms_ver_f = _to_float(metrics.get("BMS_Version"))
    ac_ver_f = _to_float(metrics.get("AC_Version"))
    remain_minutes = rem_chg if grid_status == "on" else (rem_dsg if grid_status == "off" else None)

    return {
        "grid_status": grid_status,
        "soc": int(round(soc)) if soc is not None else None,
        "ac_enabled": ac_enabled,
        "dc_enabled": dc_enabled,
        "watts_in": int(round(total_in)) if total_in is not None else None,
        "watts_out": int(round(total_out)) if total_out is not None else None,
        "ac_in_vol_v": round(ac_in_vol_v, 1) if ac_in_vol_v is not None else None,
        "ac_in_freq_hz": round(ac_in_freq_hz, 1) if ac_in_freq_hz is not None else None,
        "remain_minutes": remain_minutes,
        "ac_chg_limit": int(round(chg_lim_f)) if chg_lim_f is not None else None,
        "temp_c": int(round(temp_f)) if temp_f is not None else None,
        "bms_version": int(round(bms_ver_f)) if bms_ver_f is not None else None,
        "ac_version": int(round(ac_ver_f)) if ac_ver_f is not None else None,
        "telemetry_age_sec": telemetry_age_sec,
        "is_stale": is_stale,
        "api_ok": True,
        "reused_token": reused_token,
    }


def _offline_result(api_ok: bool, reused_token: bool = False, error: str | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {
        "grid_status": "offline",
        "soc": None,
        "ac_enabled": None,
        "dc_enabled": None,
        "watts_in": None,
        "watts_out": None,
        "ac_in_vol_v": None,
        "ac_in_freq_hz": None,
        "remain_minutes": None,
        "ac_chg_limit": None,
        "temp_c": None,
        "bms_version": None,
        "ac_version": None,
        "telemetry_age_sec": None,
        "is_stale": False,
        "api_ok": api_ok,
        "reused_token": reused_token,
    }
    if error:
        out["error"] = error
    return out


class OukitelClient:
    def __init__(self, cfg: Config, state: dict[str, Any] | None = None) -> None:
        self.cfg = cfg
        self.state = state
        self.region = normalize_oukitel_region(cfg.oukitel_region)
        self.base_url = REGION_SERVERS[self.region]
        self.token: str | None = None
        self.token_expires_at: int | None = None
        self.reused_token: bool = False

        if isinstance(state, dict) and has_valid_oukitel_token(state):
            ouk = state["oukitel"]
            self.token = str(ouk["token"])
            self.token_expires_at = int(float(ouk["token_expires_at"]))
            self.reused_token = True

    def _auth_headers(self) -> dict[str, str]:
        return {
            "appversion": APP_VERSION,
            "appsystemtype": "android",
            "appid": APP_ID,
            "Authorization": self.token or "",
            "User-Agent": "okhttp/4.9.3",
        }

    def _request_json(
        self,
        method: str,
        path: str,
        *,
        headers: dict[str, str] | None = None,
        params: dict[str, Any] | None = None,
        data: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
        timeout: int = 15,
    ) -> dict[str, Any]:
        url = f"{self.base_url}{path}"
        last_err: Exception | None = None
        for attempt in range(3):
            try:
                resp = requests.request(
                    method.upper(),
                    url,
                    headers=headers,
                    params=params,
                    data=data,
                    json=json_body,
                    timeout=timeout,
                )
                if resp.status_code >= 500:
                    raise requests.HTTPError(f"HTTP {resp.status_code}")
                resp.raise_for_status()
                return resp.json()
            except Exception as exc:
                last_err = exc
                if attempt < 2:
                    time.sleep(1.0 * (attempt + 1))
        raise RuntimeError(f"OUKITEL API error: {redact_text(str(last_err), self.cfg)}")

    def login(self) -> bool:
        chars = string.ascii_letters + string.digits
        random_str = "".join(random.choice(chars) for _ in range(16))
        pwd_encrypted = encrypt_oukitel_password(self.cfg.oukitel_password, random_str)
        signature = calculate_login_signature(self.cfg.oukitel_email, pwd_encrypted, random_str)

        res = self._request_json(
            "POST",
            "/v2/enduser/enduserapi/emailPwdLogin",
            headers={
                "appversion": APP_VERSION,
                "appsystemtype": "android",
                "appid": APP_ID,
                "User-Agent": "okhttp/4.9.3",
                "Content-Type": "application/x-www-form-urlencoded",
            },
            data={
                "email": self.cfg.oukitel_email,
                "pwd": pwd_encrypted,
                "random": random_str,
                "userDomain": USER_DOMAIN,
                "signature": signature,
            },
            timeout=15,
        )
        if res.get("code") != 200:
            msg = redact_text(str(res.get("msg") or "login_failed"), self.cfg)
            raise RuntimeError(f"OUKITEL login failed (code {res.get('code')}): {msg}")

        tok_obj = (res.get("data") or {}).get("accessToken") or {}
        token = tok_obj.get("token")
        if not token:
            raise RuntimeError("OUKITEL login returned empty token")

        raw_exp = tok_obj.get("expirationTime")
        exp: int | None = None
        if raw_exp is not None and str(raw_exp).strip() != "":
            try:
                parsed_exp = int(float(raw_exp))
                if parsed_exp > 1_000_000_000_000:
                    parsed_exp = parsed_exp // 1000
                if parsed_exp > 0:
                    exp = parsed_exp
            except (TypeError, ValueError):
                exp = None
        if exp is None:
            exp = int(time.time()) + 7000

        self.token = str(token)
        self.token_expires_at = exp
        self.reused_token = False

        if isinstance(self.state, dict):
            ouk_state = self.state.setdefault("oukitel", {})
            ouk_state["token"] = self.token
            ouk_state["token_expires_at"] = self.token_expires_at
        return True

    def _ensure_token(self) -> None:
        now_sec = time.time()
        if self.token and self.token_expires_at and self.token_expires_at > (now_sec + 120):
            return
        self.login()

    def _get_devices(self, retry_on_auth: bool = True) -> list[dict[str, Any]]:
        self._ensure_token()
        res = self._request_json(
            "GET",
            "/v2/binding/enduserapi/userDeviceList",
            headers=self._auth_headers(),
            timeout=15,
        )
        code = res.get("code")
        if code == 5032 and retry_on_auth:
            self.token = None
            self.login()
            return self._get_devices(retry_on_auth=False)
        if code != 200:
            msg = redact_text(str(res.get("msg") or "device_list_failed"), self.cfg)
            raise RuntimeError(f"OUKITEL userDeviceList failed (code {code}): {msg}")
        return list((res.get("data") or {}).get("list") or [])

    def _get_attributes(self, pk: str, dk: str, retry_on_auth: bool = True) -> dict[str, Any]:
        self._ensure_token()
        res = self._request_json(
            "GET",
            "/v2/binding/enduserapi/getDeviceBusinessAttributes",
            headers=self._auth_headers(),
            params={"pk": pk, "dk": dk},
            timeout=15,
        )
        code = res.get("code")
        if code == 5032 and retry_on_auth:
            self.token = None
            self.login()
            return self._get_attributes(pk, dk, retry_on_auth=False)
        if code != 200:
            msg = redact_text(str(res.get("msg") or "telemetry_failed"), self.cfg)
            raise RuntimeError(f"OUKITEL telemetry failed (code {code}): {msg}")
        return dict(res.get("data") or {})

    def _trigger_live_telemetry(self, pk: str, dk: str, attr_data: dict[str, Any]) -> bool:
        """
        Send read-only telemetry wake-up (high_frequency_reporting=1) so OUKITEL pushes fresh
        MQTT metrics to Acceleronix Cloud (same mechanism used by the Wonderfree app).
        Does not touch any power relays or charging settings.
        """
        tsl = attr_data.get("customizeTslInfo") or []
        hfr_item = next(
            (x for x in tsl if isinstance(x, dict) and x.get("resourceCode") == "high_frequency_reporting"),
            None,
        )
        if hfr_item is None:
            return False
        hfr_val: Any = True if str(hfr_item.get("dataType") or "").upper() == "BOOL" else 1
        try:
            res = self._request_json(
                "POST",
                "/v2/binding/enduserapi/batchControlDevice",
                headers={**self._auth_headers(), "Content-Type": "application/json"},
                json_body={
                    "data": json.dumps([{"high_frequency_reporting": hfr_val}]),
                    "deviceList": [{"deviceKey": dk, "productKey": pk}],
                    "cacheTime": 60,
                    "isCache": 1,
                    "isCover": 1,
                    "dataFormat": 0,
                    "type": 2,
                },
                timeout=10,
            )
            return res.get("code") == 200
        except Exception:
            return False

    def fetch_status(
        self,
        force_wake: bool = True,
        wake_max_age_sec: int | None = OUKITEL_WAKE_IMMEDIATE_SEC,
        now_ts: float | None = None,
    ) -> dict[str, Any]:
        if not self.cfg.oukitel_active:
            return _offline_result(api_ok=False, error="OUKITEL не подключена")

        try:
            devices = self._get_devices()
            if not devices:
                return _offline_result(api_ok=True, reused_token=self.reused_token, error="Устройства OUKITEL не найдены")

            dev = next((d for d in devices if _parse_online_status(d, True)), devices[0])
            is_online = _parse_online_status(dev, default=True)
            if not is_online:
                res = _offline_result(api_ok=True, reused_token=self.reused_token)
                res["token"] = self.token
                res["token_expires_at"] = self.token_expires_at
                return res

            pk = str(dev.get("productKey") or "")
            dk = str(dev.get("deviceKey") or "")
            if not pk or not dk:
                return _offline_result(api_ok=True, reused_token=self.reused_token)

            cur_ts = time.time() if now_ts is None else float(now_ts)
            attr_data = self._get_attributes(pk, dk)
            parsed = parse_oukitel_telemetry(
                attr_data,
                device_online=is_online,
                reused_token=self.reused_token,
                now_ts=cur_ts,
            )

            # Wake OUKITEL MCU only when allowed by LCD-friendly schedule and cooldown
            age = parsed.get("telemetry_age_sec")
            can_wake = (
                force_wake
                and wake_max_age_sec is not None
                and age is not None
                and age > wake_max_age_sec
            )
            if can_wake and isinstance(self.state, dict):
                last_wake_ts = (self.state.get("oukitel") or {}).get("last_wake_ts")
                if last_wake_ts is not None:
                    try:
                        if (cur_ts - float(last_wake_ts)) < float(wake_max_age_sec):
                            can_wake = False
                    except (TypeError, ValueError):
                        pass

            if can_wake:
                if self._trigger_live_telemetry(pk, dk, attr_data):
                    if isinstance(self.state, dict):
                        self.state.setdefault("oukitel", {})["last_wake_ts"] = cur_ts
                    time.sleep(3.5)
                    fresh_attr = self._get_attributes(pk, dk)
                    parsed = parse_oukitel_telemetry(
                        fresh_attr,
                        device_online=is_online,
                        reused_token=self.reused_token,
                        now_ts=time.time() if now_ts is None else cur_ts + 3.5,
                    )

            parsed["token"] = self.token
            parsed["token_expires_at"] = self.token_expires_at
            return parsed
        except Exception as exc:
            return _offline_result(
                api_ok=False,
                reused_token=self.reused_token,
                error=redact_text(str(exc), self.cfg),
            )

    def _send_control(
        self,
        build_props_fn: Any,
        on_success_fn: Any,
        retry_on_auth: bool = True,
    ) -> dict[str, Any]:
        if not self.cfg.oukitel_active:
            return {"ok": False, "error": "OUKITEL не подключена"}
        if not self.cfg.oukitel_auto_control:
            return {"ok": False, "error": "Управление OUKITEL отключено (OUKITEL_AUTO_CONTROL=false)"}

        try:
            devices = self._get_devices()
            if not devices:
                return {"ok": False, "error": "Устройства OUKITEL не найдены"}
            dev = next((d for d in devices if _parse_online_status(d, True)), devices[0])
            if not _parse_online_status(dev, True):
                return {"ok": False, "error": "OUKITEL не в сети"}

            pk = str(dev.get("productKey") or "")
            dk = str(dev.get("deviceKey") or "")
            pn = str(dev.get("productName") or dev.get("deviceName") or "")
            if not pk or not dk:
                return {"ok": False, "error": "Не найдены ключи устройства OUKITEL"}

            props = build_props_fn(pk, pn)
            res = self._request_json(
                "POST",
                "/v2/binding/enduserapi/batchControlDevice",
                headers={**self._auth_headers(), "Content-Type": "application/json"},
                json_body={
                    "data": json.dumps(props),
                    "deviceList": [{"deviceKey": dk, "productKey": pk}],
                    "cacheTime": 60,
                    "isCache": 1,
                    "isCover": 1,
                    "dataFormat": 0,
                    "type": 2,
                },
                timeout=12,
            )
            code = res.get("code")
            if code == 5032 and retry_on_auth:
                self.token = None
                self.login()
                return self._send_control(build_props_fn, on_success_fn, retry_on_auth=False)
            if code == 200:
                return {
                    "ok": True,
                    **on_success_fn(),
                    "token": self.token,
                    "token_expires_at": self.token_expires_at,
                }
            msg = redact_text(str(res.get("msg") or f"code {code}"), self.cfg)
            return {"ok": False, "error": f"OUKITEL отклонил команду ({code}): {msg}"}
        except Exception as exc:
            return {"ok": False, "error": redact_text(str(exc), self.cfg)}

    def set_ac_enabled(self, enabled: bool, retry_on_auth: bool = True) -> dict[str, Any]:
        target_bool = bool(enabled)
        return self._send_control(
            lambda pk, pn: [{"ac_data": {"ac_switch": target_bool}}]
            if _is_struct_switch_model(pk, pn)
            else [{"ac_switch": target_bool}],
            lambda: {"ac_enabled": 1 if target_bool else 0},
            retry_on_auth=retry_on_auth,
        )

    def set_dc_enabled(self, enabled: bool, retry_on_auth: bool = True) -> dict[str, Any]:
        """Toggle OUKITEL 12V/USB DC ports via dc_switch TSL property."""
        target_bool = bool(enabled)
        return self._send_control(
            lambda pk, pn: [{"dc_data": {"dc_switch": target_bool}}]
            if _is_struct_switch_model(pk, pn)
            else [{"dc_switch": target_bool}],
            lambda: {"dc_enabled": 1 if target_bool else 0},
            retry_on_auth=retry_on_auth,
        )

    def set_ac_charging_limit(self, limit_pct: int, retry_on_auth: bool = True) -> dict[str, Any]:
        """Set OUKITEL AC charging speed (0..100%) via ac_charging_limit TSL property."""
        clamped = max(0, min(100, int(limit_pct)))
        return self._send_control(
            lambda _pk, _pn: [{"ac_charging_limit": clamped}],
            lambda: {"ac_chg_limit": clamped},
            retry_on_auth=retry_on_auth,
        )


def _is_economy_emergency(state: dict[str, Any] | None, now_ts: float | None = None) -> bool:
    if not isinstance(state, dict):
        return False
    dtek = state.get("dtek_cache") or {}
    if dtek.get("status") == "emergency":
        return True
    tg_ts = state.get("last_tg_emergency_ts")
    if tg_ts is not None:
        try:
            cur_ts = time.time() if now_ts is None else float(now_ts)
            if cur_ts - float(tg_ts) <= 3 * 3600:
                return True
        except (TypeError, ValueError):
            pass
    return False


def apply_oukitel_actions(
    cfg: Config,
    ouk: dict[str, Any],
    slots_with_dt: list[dict[str, Any]],
    now_kyiv: Any,
    ouk_state: dict[str, Any],
    state: dict[str, Any] | None = None,
    now_ts: float | None = None,
) -> list[str]:
    """Apply OUKITEL night AC-off (00-09), economy (23-06), and auto-charging rules."""
    if not cfg.oukitel_active or not cfg.oukitel_auto_control:
        return []
    if not ouk or not ouk.get("api_ok") or ouk.get("grid_status") == "offline":
        return []
    if isinstance(state, dict) and state.get("auto_control_paused"):
        return []

    notes: list[str] = []
    client = OukitelClient(cfg, state)
    cur_ts = time.time() if now_ts is None else float(now_ts)

    # 1. Per-station 2h AC timer & Night 220V inverter OFF (00:00-08:59 Kyiv) with 09:00 auto-restore
    is_night_ac_window = 0 <= now_kyiv.hour < 9
    night_ac_off = bool(ouk_state.get("night_ac_off"))
    today_str = now_kyiv.strftime("%Y-%m-%d")
    current_ac = ouk.get("ac_enabled") if ouk.get("ac_enabled") is not None else ouk_state.get("ac_enabled")

    timer_off_at = ouk_state.get("ac_timer_off_at")
    ac_timer_active = False
    if timer_off_at is not None:
        try:
            if cur_ts >= float(timer_off_at):
                ouk_state["ac_timer_off_at"] = None
                if current_ac == 1:
                    ac_res = client.set_ac_enabled(False)
                    if ac_res.get("ok"):
                        ouk_state["ac_enabled"] = 0
                        current_ac = 0
                        notes.append("⏱ Oukitel: розетки 220В ВЫКЛ (истёк таймер 2 ч)")
            else:
                ac_timer_active = True
        except (TypeError, ValueError):
            ouk_state["ac_timer_off_at"] = None

    if not ac_timer_active:
        if night_ac_off and is_night_ac_window:
            if ouk_state.get("night_ac_applied_date") != today_str:
                ouk_state["night_ac_applied_date"] = today_str
                if current_ac == 1:
                    ac_res = client.set_ac_enabled(False)
                    if ac_res.get("ok"):
                        ouk_state["ac_enabled"] = 0
                        ouk_state["night_ac_auto_off"] = True
                        notes.append("🌙 Oukitel: розетки 220В ВЫКЛ (ночной режим 00:00–09:00)")
        elif ouk_state.get("night_ac_auto_off"):
            ouk_state["night_ac_auto_off"] = False
            ouk_state["night_ac_applied_date"] = None
            if current_ac == 0:
                ac_res = client.set_ac_enabled(True)
                if ac_res.get("ok"):
                    ouk_state["ac_enabled"] = 1
                    notes.append("☀️ Oukitel: розетки 220В ВКЛ (окончание ночного режима 09:00)")

    # 2. Charging control (skip if running on battery)
    dtek_status = (state.get("dtek_cache") or {}).get("status") if isinstance(state, dict) else None
    eff_grid = state.get("effective_grid_status") if isinstance(state, dict) else None
    if ouk.get("grid_status") == "unknown" and eff_grid in ("on", "off"):
        grid_allows_charge = eff_grid == "on"
    else:
        grid_allows_charge = ouk.get("grid_status") == "on" or (
            ouk.get("grid_status") == "unknown" and dtek_status == "on"
        )
    if not grid_allows_charge:
        return notes

    temp_c = ouk.get("temp_c")
    is_overheated = temp_c is not None and int(temp_c) >= 45
    current_lim = ouk.get("ac_chg_limit")
    if current_lim is None:
        current_lim = ouk_state.get("ac_chg_limit")

    # Thermal protection overrides manual_override when >= 45°C
    if is_overheated and (current_lim is None or int(current_lim) > 25):
        res = client.set_ac_charging_limit(25)
        if res.get("ok"):
            ouk_state["ac_chg_limit"] = 25
            notes.append(f"🌡 Oukitel: заряд снижен до 25% (защита от перегрева {int(temp_c)}°C)")
        return notes

    if isinstance(state, dict):
        override = state.get("manual_override")
        if isinstance(override, dict) and override.get("expires_at") is not None:
            try:
                if float(override["expires_at"]) > cur_ts:
                    return notes
            except (TypeError, ValueError):
                pass

    soc = ouk.get("soc")
    if soc is None:
        return notes

    upcoming_min: list[float] = []
    for item in slots_with_dt or []:
        sdt = item.get("start_dt")
        edt = item.get("end_dt")
        if sdt and edt and sdt <= now_kyiv < edt:
            upcoming_min.append(0.0)
        elif sdt:
            delta = (sdt - now_kyiv).total_seconds() / 60.0
            if delta > 0:
                upcoming_min.append(delta)
    next_min = min(upcoming_min) if upcoming_min else None
    outage_soon = next_min is not None and next_min <= 90.0

    economy_mode = bool(isinstance(state, dict) and state.get("economy_mode"))
    in_night_tariff = now_kyiv.hour >= 23 or now_kyiv.hour < 6
    is_emergency = _is_economy_emergency(state, now_ts)

    if economy_mode:
        if in_night_tariff:
            target_pct = 100 if (outage_soon and int(soc) < 85) else 60
            reason = "экономия: ночной тариф 23:00–06:00"
        elif int(soc) < 60 and (outage_soon or is_emergency):
            target_pct = 100
            reason = "экономия: дозаряд <60% перед отключением"
        else:
            target_pct = 0
            reason = "экономия: заряд только 23:00–06:00"
    else:
        is_night = 0 <= now_kyiv.hour < 9
        if next_min is not None and next_min <= 90.0 and int(soc) < 85:
            target_pct = 100
            reason = "быстрая перед отключением"
        elif is_night:
            target_pct = 25
            reason = "тихая ночная"
        else:
            target_pct = 60
            reason = "обычный режим"

    if is_overheated and target_pct > 25:
        target_pct = 25
        reason = f"защита от перегрева {int(temp_c)}°C"

    # Soft start: hold gentle 25% charging for the first 10 minutes after power restoration
    if isinstance(state, dict) and state.get("soft_start_enabled", True) and target_pct > 25:
        restored_ts = state.get("last_grid_restored_ts")
        if restored_ts is not None:
            try:
                if 0.0 <= (cur_ts - float(restored_ts)) < 600.0:
                    target_pct = 25
                    reason = "мягкий старт 10 мин после подачи света"
            except (TypeError, ValueError):
                pass

    if current_lim == target_pct:
        return notes

    res = client.set_ac_charging_limit(target_pct)
    if res.get("ok"):
        ouk_state["ac_chg_limit"] = target_pct
        if target_pct == 0:
            notes.append(f"💸 Oukitel: заряд на паузе 0% ({reason})")
        else:
            notes.append(f"⚙️ Oukitel: скорость зарядки {target_pct}% ({reason})")
    return notes
