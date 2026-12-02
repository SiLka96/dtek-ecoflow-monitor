import math
import random
import time
from datetime import datetime
from typing import Any

from config import Config
from ecoflow_client import signed_ecoflow_request

# HARD SAFETY INVARIANT:
# This controller ONLY manages AC charging watts, upper charge limit (maxChgSoc),
# and (optionally) the 220V AC inverter (acEnabled). It MUST NEVER contain any
# command or logic that disables DC/12V/USB outputs powering the router/internet.


def _round_watts(watts: float, min_w: int, max_w: int) -> int:
    step = int(math.ceil(watts / 50.0) * 50)
    return max(min_w, min(max_w, step))


def _minutes_until_next_outage(slots_with_dt: list[dict[str, Any]], now_kyiv: datetime) -> float | None:
    upcoming: list[float] = []
    for item in slots_with_dt:
        start_dt = item.get("start_dt")
        end_dt = item.get("end_dt")
        if not start_dt or not end_dt:
            continue
        if start_dt <= now_kyiv < end_dt:
            return 0.0
        delta = (start_dt - now_kyiv).total_seconds() / 60.0
        if delta > 0:
            upcoming.append(delta)
    return min(upcoming) if upcoming else None


def plan_ecoflow_actions(
    cfg: Config,
    eco: dict[str, Any],
    slots_with_dt: list[dict[str, Any]],
    now_kyiv: datetime,
    auto_state: dict[str, Any],
) -> list[dict[str, Any]]:
    """
    Compute desired EcoFlow RIVER 2 Pro setting adjustments without executing them yet.
    Returns list of command dicts: {"kind", "payload", "state_key", "state_val", "desc_ru"}.
    """
    if not eco or eco.get("grid_status") == "offline":
        return []

    grid_status = eco.get("grid_status")
    soc = eco.get("soc")
    min_dsg = int(eco.get("min_dsg_soc") or 20)
    next_outage_min = _minutes_until_next_outage(slots_with_dt, now_kyiv)
    is_night = 0 <= now_kyiv.hour < 9

    actions: list[dict[str, Any]] = []

    # Rule 3: Dynamic maxChgSoc (85% when no outage in next 12h, 100% if outage within 2h or active)
    if next_outage_min is not None and next_outage_min <= 120.0:
        target_max_soc = 100
        max_soc_reason = "до отключения ≤2 ч"
    elif next_outage_min is None or next_outage_min > 720.0:
        target_max_soc = 85
        max_soc_reason = "нет отключений ближайшие 12 ч"
    else:
        target_max_soc = None
        max_soc_reason = ""

    current_max_soc = eco.get("max_chg_soc") if eco.get("max_chg_soc") is not None else auto_state.get("max_chg_soc")
    if target_max_soc is not None and current_max_soc != target_max_soc:
        actions.append({
            "kind": "max_chg_soc",
            "state_key": "max_chg_soc",
            "state_val": target_max_soc,
            "payload": {
                "id": random.randint(100000, 999999),
                "version": "1.0",
                "sn": cfg.ecoflow_sn,
                "moduleType": 2,
                "operateType": "upsConfig",
                "params": {"maxChgSoc": target_max_soc},
            },
            "desc_ru": f"⚙️ EcoFlow: лимит заряда {target_max_soc}% ({max_soc_reason})",
        })

    # Rules 1 & 2: AC charging power (only relevant when grid 220V is present)
    if grid_status == "on" and soc is not None:
        target_watts: int | None = None
        watts_reason = ""

        # Rule 1: Turbo charge before outage (<= 90 min and SOC < 85%)
        if next_outage_min is not None and 0 < next_outage_min <= 90.0 and soc < 85:
            target_watts = cfg.ecoflow_turbo_watts
            watts_reason = "турбо перед отключением"
        # Rule 2: Night quiet charge (00:00 - 09:00 Kyiv)
        elif is_night:
            goal_soc = target_max_soc if target_max_soc is not None else 100
            if soc < goal_soc:
                wh_needed = cfg.ecoflow_battery_wh * ((goal_soc - soc) / 100.0) * 1.15
                if next_outage_min is None or next_outage_min <= 0:
                    target_watts = cfg.ecoflow_night_watts
                    watts_reason = "ночная тихая зарядка"
                else:
                    hours_left = max(next_outage_min / 60.0, 0.25)
                    needed_w = wh_needed / hours_left
                    if needed_w <= cfg.ecoflow_night_watts:
                        target_watts = cfg.ecoflow_night_watts
                        watts_reason = "ночная тихая зарядка"
                    else:
                        target_watts = _round_watts(needed_w, cfg.ecoflow_night_watts, cfg.ecoflow_turbo_watts)
                        watts_reason = "ночная зарядка успеть к отключению"
            else:
                target_watts = cfg.ecoflow_night_watts
                watts_reason = "ночной тихий режим"
        else:
            # Outside night hours and no imminent outage needing turbo -> restore quiet 250W
            target_watts = cfg.ecoflow_quiet_watts
            watts_reason = "тихая зарядка"

        current_watts = eco.get("slow_chg_watts") if eco.get("slow_chg_watts") is not None else auto_state.get("ac_chg_watts")
        if target_watts is not None and current_watts != target_watts:
            actions.append({
                "kind": "ac_chg_watts",
                "state_key": "ac_chg_watts",
                "state_val": target_watts,
                "payload": {
                    "id": random.randint(100000, 999999),
                    "version": "1.0",
                    "sn": cfg.ecoflow_sn,
                    "moduleType": 3,
                    "operateType": "acChgCfg",
                    "params": {
                        "slowChgWatts": target_watts,
                        "fastChgWatts": cfg.ecoflow_turbo_watts,
                        "chgPauseFlag": 0,
                    },
                },
                "desc_ru": f"⚙️ EcoFlow: AC-зарядка {target_watts} Вт ({watts_reason})",
            })

    # Rule 4: Survival mode (AC inverter OFF when SOC <= minDsgSoc + 10; DC remains untouched)
    if cfg.ecoflow_survival_ac_off and soc is not None:
        target_ac: int | None = None
        ac_reason = ""
        if grid_status == "off" and soc <= min_dsg + 10:
            target_ac = 0
            ac_reason = "режим выживания роутера (DC работает)"
        elif grid_status == "on":
            target_ac = 1
            ac_reason = "восстановление AC-розеток при появлении сети"

        current_ac = eco.get("ac_enabled") if eco.get("ac_enabled") is not None else auto_state.get("ac_enabled")
        if target_ac is not None and current_ac != target_ac:
            actions.append({
                "kind": "ac_enabled",
                "state_key": "ac_enabled",
                "state_val": target_ac,
                "payload": {
                    "id": random.randint(100000, 999999),
                    "version": "1.0",
                    "sn": cfg.ecoflow_sn,
                    "moduleType": 5,
                    "operateType": "acOutCfg",
                    "params": {"enabled": target_ac},
                },
                "desc_ru": f"⚙️ EcoFlow: AC-инвертор {'ВКЛ' if target_ac == 1 else 'ВЫКЛ'} ({ac_reason})",
            })

    return actions


def is_manual_override_active(state: dict[str, Any] | None, now_ts: float | None = None) -> bool:
    if not isinstance(state, dict):
        return False
    override = state.get("manual_override")
    if not isinstance(override, dict):
        return False
    expires_at = override.get("expires_at")
    if expires_at is None:
        return False
    try:
        current_ts = float(now_ts) if now_ts is not None else time.time()
        return float(expires_at) > current_ts
    except (TypeError, ValueError):
        return False


def apply_ecoflow_actions(
    cfg: Config,
    eco: dict[str, Any],
    slots_with_dt: list[dict[str, Any]],
    now_kyiv: datetime,
    auto_state: dict[str, Any],
    state: dict[str, Any] | None = None,
    now_ts: float | None = None,
) -> list[str]:
    """
    Evaluate auto-control rules and execute PUT commands only if ECOFLOW_AUTO_CONTROL=true
    and auto-control is not paused by user.
    Respects active manual_override timer for charging parameters.
    Updates auto_state in-place and returns list of Russian log/chat lines.
    """
    if not cfg.ecoflow_auto_control:
        return []
    if isinstance(state, dict) and state.get("auto_control_paused"):
        return []

    planned = plan_ecoflow_actions(cfg, eco, slots_with_dt, now_kyiv, auto_state)
    if is_manual_override_active(state, now_ts):
        planned = [a for a in planned if a.get("kind") not in ("ac_chg_watts", "max_chg_soc")]

    applied_notes: list[str] = []

    for act in planned:
        try:
            res = signed_ecoflow_request(
                cfg,
                "PUT",
                "/iot-open/sign/device/quota",
                json_body=act["payload"],
            )
            if str(res.get("code", "")) == "0":
                auto_state[act["state_key"]] = act["state_val"]
                applied_notes.append(act["desc_ru"])
        except Exception:
            # Never crash monitoring run if an optional auto-control command fails
            continue

    return applied_notes
