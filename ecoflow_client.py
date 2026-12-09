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


def parse_ecoflow_quota(
    data: dict[str, Any],
    fallback_chg_watts: int | None = None,
) -> dict[str, Any]:
    """Normalize EcoFlow quota/all payload (supports RIVER 2 Pro & DELTA schemas)."""
    flat = flatten_params(data)
    ac_raw = _pick_numeric(flat, ["inv.acInVol", "acInVol"], "acInVol")
    freq_raw = _pick_numeric(flat, ["inv.acInFreq", "acInFreq"], "acInFreq")
    soc_raw = _pick_numeric(
        flat,
        ["pd.soc", "bms_bmsStatus.soc", "bms_emsStatus.lcdShowSoc", "bmsMaster.soc", "soc"],
        "soc",
    )
    min_dsg_raw = _pick_numeric(flat, ["bms_emsStatus.minDsgSoc", "minDsgSoc"], "minDsgSoc")
    max_chg_raw = _pick_numeric(
        flat,
        ["bms_emsStatus.maxChargeSoc", "bms_emsStatus.maxChgSoc", "maxChargeSoc", "maxChgSoc"],
        "maxChargeSoc",
    )
    if max_chg_raw is None:
        max_chg_raw = _pick_numeric(flat, ["bms_emsStatus.maxChgSoc", "maxChgSoc"], "maxChgSoc")

    slow_chg_raw = _pick_numeric(
        flat,
        ["mppt.cfgChgWatts", "inv.slowChgWatts", "inv.FastChgWatts", "cfgChgWatts", "slowChgWatts"],
        "cfgChgWatts",
    )
    if slow_chg_raw is None:
        slow_chg_raw = _pick_numeric(flat, ["inv.slowChgWatts", "slowChgWatts"], "slowChgWatts")

    ac_enabled_raw = _pick_numeric(
        flat,
        ["mppt.cfgAcEnabled", "inv.cfgAcEnabled", "pd.acEnabled", "acEnabled"],
        "cfgAcEnabled",
    )
    xboost_raw = _pick_numeric(
        flat,
        ["mppt.cfgAcXboost", "inv.cfgAcXboost", "cfgAcXboost"],
        "cfgAcXboost",
    )
    car_state_raw = _pick_numeric(flat, ["pd.carState", "mppt.carState", "carState"], "carState")

    watts_in_sum = _pick_numeric(flat, ["pd.wattsInSum", "wattsInSum"], "wattsInSum")
    inv_in = _to_float(flat.get("inv.inputWatts"))
    solar_in = _to_float(flat.get("mppt.inWatts"))
    typec_in = _to_float(flat.get("pd.typecChaWatts"))

    in_parts = [x for x in (inv_in, solar_in, typec_in) if x is not None]
    comp_in = sum(in_parts) if in_parts else None
    if watts_in_sum is not None and comp_in is not None:
        watts_in_raw: float | None = max(watts_in_sum, comp_in)
    else:
        watts_in_raw = watts_in_sum if watts_in_sum is not None else comp_in

    if inv_in is not None:
        ac_watts_in: float | None = inv_in
    elif watts_in_sum is not None:
        ac_watts_in = max(0.0, watts_in_sum - (solar_in or 0.0) - (typec_in or 0.0))
    else:
        ac_watts_in = None

    watts_out_sum = _pick_numeric(flat, ["pd.wattsOutSum", "wattsOutSum"], "wattsOutSum")
    inv_out = _to_float(flat.get("inv.outputWatts"))
    car_w = _to_float(flat.get("pd.carWatts"))
    usb1_w = _to_float(flat.get("pd.usb1Watts"))
    usb2_w = _to_float(flat.get("pd.usb2Watts"))
    tc1_w = _to_float(flat.get("pd.typec1Watts"))
    tc2_w = _to_float(flat.get("pd.typec2Watts"))
    out_parts = [x for x in (inv_out, car_w, usb1_w, usb2_w, tc1_w, tc2_w) if x is not None]
    ports_out = sum(out_parts) if out_parts else None
    if watts_out_sum is not None or ports_out is not None:
        watts_out_raw: float | None = max(watts_out_sum or 0.0, ports_out or 0.0)
    else:
        watts_out_raw = None

    temp_raw = _pick_numeric(
        flat,
        ["bms_bmsStatus.temp", "bmsMaster.temp", "inv.outTemp", "mppt.outTemp", "pd.carTemp", "temp"],
        "temp",
    )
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
    pd_rem = _pick_numeric(
        flat,
        ["pd.remainTime", "bms_bmsStatus.remainTime", "remainTime"],
        "remainTime",
    )

    def _valid_min(val: float | None) -> int | None:
        if val is None:
            return None
        iv = int(round(val))
        if 0 < iv < 5940:
            return iv
        return None

    valid_chg = _valid_min(chg_rem)
    valid_dsg = _valid_min(dsg_rem)
    valid_pd = _valid_min(pd_rem)

    ac_in_vol_v: float | None = None
    if ac_raw is not None:
        if ac_raw > 1000:
            has_220v = ac_raw > 50000
            ac_in_vol_v = round(ac_raw / 1000.0, 1)
        else:
            has_220v = ac_raw > 50
            ac_in_vol_v = round(ac_raw, 1)
        grid_status = "on" if has_220v else "off"
    elif freq_raw is not None:
        has_220v = freq_raw > 10
        grid_status = "on" if has_220v else "off"
    else:
        # RIVER 2 Pro OpenAPI omits inv.acInVol; only treat as definitively "off"
        # when AC inverter is delivering >5W without AC bypass or total load >15W with 0W AC in.
        # At <=15W DC float (e.g. 3W router), BMS dsgRemainTime & SOC hysteresis can fluctuate
        # even while plugged into 220V, so defer to OUKITEL / DTEK ("unknown").
        if (ac_watts_in or 0.0) > 2.0:
            grid_status = "on"
        else:
            ac_load_no_bypass = inv_out is not None and inv_out > 5.0
            heavy_load = watts_out_raw is not None and watts_out_raw > 15.0
            if ac_load_no_bypass or heavy_load:
                grid_status = "off"
            else:
                grid_status = "unknown"

    ac_in_freq_hz: float | None = None
    if freq_raw is not None and freq_raw > 0:
        ac_in_freq_hz = round(freq_raw / 10.0, 1) if freq_raw > 100 else round(freq_raw, 1)

    if grid_status == "on":
        remain_minutes = valid_chg or valid_pd
    elif grid_status == "off":
        remain_minutes = valid_dsg or valid_pd
    else:
        remain_minutes = None

    cycles_raw = _pick_numeric(flat, ["bms_bmsStatus.cycles", "bmsMaster.cycles", "cycles"], "cycles")
    soh_raw = _pick_numeric(flat, ["bms_bmsStatus.soh", "bmsMaster.soh", "soh"], "soh")
    min_cell_mv = _pick_numeric(flat, ["bms_bmsStatus.minCellVol", "bmsMaster.minCellVol"], "minCellVol")
    max_cell_mv = _pick_numeric(flat, ["bms_bmsStatus.maxCellVol", "bmsMaster.maxCellVol"], "maxCellVol")
    cell_delta_mv = (
        int(round(max_cell_mv - min_cell_mv))
        if (min_cell_mv is not None and max_cell_mv is not None and max_cell_mv >= min_cell_mv > 1000)
        else None
    )

    resolved_chg_watts = (
        int(round(slow_chg_raw))
        if slow_chg_raw is not None
        else (int(fallback_chg_watts) if fallback_chg_watts is not None else None)
    )

    return {
        "grid_status": grid_status,
        "soc": int(round(soc_raw)) if soc_raw is not None else None,
        "min_dsg_soc": int(round(min_dsg_raw)) if min_dsg_raw is not None else 20,
        "max_chg_soc": int(round(max_chg_raw)) if max_chg_raw is not None else None,
        "slow_chg_watts": resolved_chg_watts,
        "ac_enabled": int(round(ac_enabled_raw)) if ac_enabled_raw is not None else None,
        "xboost_enabled": int(round(xboost_raw)) if xboost_raw is not None else None,
        "car_state": int(round(car_state_raw)) if car_state_raw is not None else None,
        "watts_in": int(round(watts_in_raw)) if watts_in_raw is not None else None,
        "watts_out": int(round(watts_out_raw)) if watts_out_raw is not None else None,
        "ac_in_vol_v": ac_in_vol_v,
        "ac_in_freq_hz": ac_in_freq_hz,
        "remain_minutes": remain_minutes,
        "temp_c": temp_c,
        "cycles": int(round(cycles_raw)) if cycles_raw is not None and cycles_raw >= 0 else None,
        "soh": int(round(soh_raw)) if soh_raw is not None and 0 <= soh_raw <= 100 else None,
        "cell_delta_mv": cell_delta_mv,
        "api_ok": True,
    }


def _offline_ecoflow(api_ok: bool) -> dict[str, Any]:
    return {
        "grid_status": "offline",
        "soc": None,
        "min_dsg_soc": 20,
        "max_chg_soc": None,
        "slow_chg_watts": None,
        "ac_enabled": None,
        "xboost_enabled": None,
        "car_state": None,
        "watts_in": None,
        "watts_out": None,
        "ac_in_vol_v": None,
        "ac_in_freq_hz": None,
        "remain_minutes": None,
        "temp_c": None,
        "cycles": None,
        "soh": None,
        "cell_delta_mv": None,
        "api_ok": api_ok,
    }


class EcoFlowClient:
    def __init__(self, cfg: Config, state: dict[str, Any] | None = None) -> None:
        self.cfg = cfg
        self.state = state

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
                            return _offline_ecoflow(api_ok=True)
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
                return _offline_ecoflow(api_ok=True)

            fallback_watts = None
            if isinstance(self.state, dict):
                fallback_watts = ((self.state.get("ecoflow") or {}).get("auto_ctrl") or {}).get("ac_chg_watts")
            return parse_ecoflow_quota(data, fallback_chg_watts=fallback_watts)
        except Exception:
            return _offline_ecoflow(api_ok=False)
