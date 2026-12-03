import hashlib
import hmac
import random
import time
from typing import Any
import requests

from config import Config, redact_text

ECOFLOW_BASE_URL = "https://api-e.ecoflow.com"


def _hmac_sha256(data: str, secret: str) -> str:
    return hmac.new(
        secret.encode("utf-8"),
        data.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


def flatten_params(obj: Any, prefix: str = "") -> dict[str, Any]:
    out: dict[str, Any] = {}
    if isinstance(obj, dict):
        for k, v in obj.items():
            key = f"{prefix}.{k}" if prefix else str(k)
            if isinstance(v, (dict, list)):
                out.update(flatten_params(v, key))
            else:
                out[key] = v
    elif isinstance(obj, list):
        for i, item in enumerate(obj):
            key = f"{prefix}[{i}]"
            if isinstance(item, (dict, list)):
                out.update(flatten_params(item, key))
            else:
                out[key] = item
    elif prefix:
        out[prefix] = obj
    return out


def _qstr(params: dict[str, Any]) -> str:
    return "&".join(f"{k}={params[k]}" for k in sorted(params.keys()))


def _to_float(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


def _pick_numeric(flat: dict[str, Any], priority_keys: list[str], suffix: str) -> float | None:
    for pk in priority_keys:
        if pk in flat:
            num = _to_float(flat[pk])
            if num is not None:
                return num

    lower_map = {k.lower(): k for k in flat.keys()}
    for pk in priority_keys:
        orig = lower_map.get(pk.lower())
        if orig is not None:
            num = _to_float(flat[orig])
            if num is not None:
                return num

    sfx = suffix.lower()
    for k, v in flat.items():
        kl = k.lower()
        if kl == sfx or kl.endswith(f".{sfx}") or kl.endswith(f"_{sfx}"):
            num = _to_float(v)
            if num is not None:
                return num
    return None


def signed_ecoflow_request(
    cfg: Config,
    method: str,
    path: str,
    params: dict[str, Any] | None = None,
    json_body: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Execute a signed EcoFlow Open API request (GET or PUT) with 2 retries."""
    url = f"{ECOFLOW_BASE_URL}{path}"
    sign_payload = params if method.upper() == "GET" else json_body
    last_err: Exception | None = None

    for attempt in range(3):
        nonce = str(random.randint(100000, 999999))
        timestamp = str(int(time.time() * 1000))
        auth_headers = {
            "accessKey": cfg.ecoflow_access_key,
            "nonce": nonce,
            "timestamp": timestamp,
        }
        sign_parts: list[str] = []
        if sign_payload:
            flat_params = flatten_params(sign_payload)
            if flat_params:
                sign_parts.append(_qstr(flat_params))
        sign_parts.append(_qstr(auth_headers))
        sign_str = "&".join(sign_parts)

        headers = {
            **auth_headers,
            "sign": _hmac_sha256(sign_str, cfg.ecoflow_secret_key),
        }
        try:
            if method.upper() == "GET":
                resp = requests.get(url, params=params, headers=headers, timeout=15)
            elif method.upper() == "PUT":
                headers["Content-Type"] = "application/json;charset=UTF-8"
                resp = requests.put(url, json=json_body, headers=headers, timeout=15)
            else:
                raise ValueError(f"Unsupported method: {method}")

            if resp.status_code >= 500:
                raise requests.HTTPError(f"HTTP {resp.status_code}")
            resp.raise_for_status()
            return resp.json()
        except Exception as exc:
            last_err = exc
            if attempt < 2:
                time.sleep(1.5 * (attempt + 1))

    raise RuntimeError(f"EcoFlow API error: {redact_text(str(last_err), cfg)}")


class EcoFlowClient:
    def __init__(self, cfg: Config) -> None:
        self.cfg = cfg

    def fetch_status(self) -> dict[str, Any]:
        """
        Returns normalized EcoFlow RIVER 2 Pro status including voltage & frequency.
        """
        try:
            list_res = signed_ecoflow_request(self.cfg, "GET", "/iot-open/sign/device/list")
            if str(list_res.get("code", "0")) == "0" and isinstance(list_res.get("data"), list):
                for dev in list_res["data"]:
                    if str(dev.get("sn", "")).strip() == self.cfg.ecoflow_sn:
                        if str(dev.get("online", "1")) == "0":
                            return {
                                "grid_status": "offline",
                                "soc": None,
                                "min_dsg_soc": 20,
                                "max_chg_soc": None,
                                "slow_chg_watts": None,
                                "ac_enabled": None,
                                "watts_in": None,
                                "watts_out": None,
                                "ac_in_vol_v": None,
                                "ac_in_freq_hz": None,
                                "remain_minutes": None,
                                "api_ok": True,
                            }
                        break

            quota_res = signed_ecoflow_request(
                self.cfg,
                "GET",
                "/iot-open/sign/device/quota/all",
                params={"sn": self.cfg.ecoflow_sn},
            )
            code = str(quota_res.get("code", ""))
            data = quota_res.get("data")
            if code != "0" or not isinstance(data, dict) or not data:
                return {
                    "grid_status": "offline",
                    "soc": None,
                    "min_dsg_soc": 20,
                    "max_chg_soc": None,
                    "slow_chg_watts": None,
                    "ac_enabled": None,
                    "watts_in": None,
                    "watts_out": None,
                    "ac_in_vol_v": None,
                    "ac_in_freq_hz": None,
                    "remain_minutes": None,
                    "api_ok": True,
                }

            flat = flatten_params(data)
            ac_raw = _pick_numeric(flat, ["inv.acInVol", "acInVol"], "acInVol")
            freq_raw = _pick_numeric(flat, ["inv.acInFreq", "acInFreq"], "acInFreq")
            soc_raw = _pick_numeric(
                flat,
                ["pd.soc", "bms_bmsStatus.soc", "bms_emsStatus.lcdShowSoc", "soc"],
                "soc",
            )
            min_dsg_raw = _pick_numeric(flat, ["bms_emsStatus.minDsgSoc", "minDsgSoc"], "minDsgSoc")
            max_chg_raw = _pick_numeric(flat, ["bms_emsStatus.maxChgSoc", "maxChgSoc"], "maxChgSoc")
            slow_chg_raw = _pick_numeric(flat, ["inv.slowChgWatts", "slowChgWatts"], "slowChgWatts")
            ac_enabled_raw = _pick_numeric(flat, ["inv.cfgAcEnabled", "pd.acEnabled", "acEnabled"], "cfgAcEnabled")
            watts_in_raw = _pick_numeric(flat, ["pd.wattsInSum", "wattsInSum"], "wattsInSum")
            watts_out_raw = _pick_numeric(flat, ["pd.wattsOutSum", "wattsOutSum"], "wattsOutSum")
            temp_raw = _pick_numeric(flat, ["bms_bmsStatus.temp", "pd.carTemp", "inv.outTemp", "temp"], "temp")
            temp_c = int(round(temp_raw)) if (temp_raw is not None and -20 <= temp_raw <= 120) else None

            chg_rem = _pick_numeric(
                flat,
                ["bms_emsStatus.chgRemainTime", "pd.chgRemainTime", "chgRemainTime"],
                "chgRemainTime",
            )
            dsg_rem = _pick_numeric(
                flat,
                ["bms_emsStatus.dsgRemainTime", "pd.dsgRemainTime", "dsgRemainTime"],
                "dsgRemainTime",
            )
            pd_rem = _pick_numeric(flat, ["pd.remainTime", "remainTime"], "remainTime")

            has_220v: bool
            ac_in_vol_v: float | None = None
            if ac_raw is not None:
                if ac_raw > 1000:
                    has_220v = ac_raw > 50000
                    ac_in_vol_v = round(ac_raw / 1000.0, 1)
                else:
                    has_220v = ac_raw > 50
                    ac_in_vol_v = round(ac_raw, 1)
            elif freq_raw is not None:
                has_220v = freq_raw > 10
            else:
                has_220v = (watts_in_raw or 0.0) > 0

            ac_in_freq_hz: float | None = None
            if freq_raw is not None and freq_raw > 0:
                ac_in_freq_hz = round(freq_raw / 10.0, 1) if freq_raw > 100 else round(freq_raw, 1)

            grid_status = "on" if has_220v else "off"

            def _valid_min(val: float | None) -> int | None:
                if val is None:
                    return None
                iv = int(round(val))
                if 0 < iv < 5999:
                    return iv
                return None

            if has_220v:
                remain_minutes = _valid_min(chg_rem) or _valid_min(pd_rem)
            else:
                remain_minutes = _valid_min(dsg_rem) or _valid_min(pd_rem)

            return {
                "grid_status": grid_status,
                "soc": int(round(soc_raw)) if soc_raw is not None else None,
                "min_dsg_soc": int(round(min_dsg_raw)) if min_dsg_raw is not None else 20,
                "max_chg_soc": int(round(max_chg_raw)) if max_chg_raw is not None else None,
                "slow_chg_watts": int(round(slow_chg_raw)) if slow_chg_raw is not None else None,
                "ac_enabled": int(round(ac_enabled_raw)) if ac_enabled_raw is not None else None,
                "watts_in": int(round(watts_in_raw)) if watts_in_raw is not None else None,
                "watts_out": int(round(watts_out_raw)) if watts_out_raw is not None else None,
                "ac_in_vol_v": ac_in_vol_v,
                "ac_in_freq_hz": ac_in_freq_hz,
                "remain_minutes": remain_minutes,
                "temp_c": temp_c,
                "api_ok": True,
            }
        except Exception:
            return {
                "grid_status": "offline",
                "soc": None,
                "min_dsg_soc": 20,
                "max_chg_soc": None,
                "slow_chg_watts": None,
                "ac_enabled": None,
                "watts_in": None,
                "watts_out": None,
                "ac_in_vol_v": None,
                "ac_in_freq_hz": None,
                "remain_minutes": None,
                "api_ok": False,
            }
