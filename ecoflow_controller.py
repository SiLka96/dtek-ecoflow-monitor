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


def _in_soft_start_window(state: dict[str, Any] | None, cur_ts: float) -> bool:
    if not isinstance(state, dict) or not state.get("soft_start_enabled", True):
        return False
    restored_ts = state.get("last_grid_restored_ts")
    if restored_ts is None:
        return False
    try:
        elapsed = cur_ts - float(restored_ts)
        return 0.0 <= elapsed < 600.0
    except (TypeError, ValueError):
        return False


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


def plan_ecoflow_actions(
    cfg: Config,
    eco: dict[str, Any],
    slots_with_dt: list[dict[str, Any]],
    now_kyiv: datetime,
    auto_state: dict[str, Any],
    state: dict[str, Any] | None = None,
    now_ts: float | None = None,
) -> list[dict[str, Any]]:
    """
    Compute desired EcoFlow RIVER 2 Pro setting adjustments without executing them yet.
    Supports Economy night-tariff mode (23:00-06:00) and Night 220V inverter off (00:00-09:00).
    Returns list of command dicts: {"kind", "payload", "state_key", "state_val", "desc_ru"}.
    """
    if not eco or eco.get("grid_status") == "offline":
        return []

    grid_status = eco.get("grid_status")
    dtek_status = ((state or {}).get("dtek_cache") or {}).get("status") if isinstance(state, dict) else None
    eff_grid = state.get("effective_grid_status") if isinstance(state, dict) else None
    if grid_status == "unknown" and eff_grid in ("on", "off"):
        grid_allows_charge = eff_grid == "on"
        grid_effectively_off = eff_grid == "off"
    else:
        grid_allows_charge = grid_status == "on" or (grid_status == "unknown" and dtek_status in ("on", None))
        grid_effectively_off = grid_status == "off" or (
            grid_status == "unknown" and dtek_status in ("stabilization", "planned", "emergency", "outage")
        )
    soc = eco.get("soc")
    min_dsg = int(eco.get("min_dsg_soc") or 20)
    next_outage_min = _minutes_until_next_outage(slots_with_dt, now_kyiv)
    is_night = 0 <= now_kyiv.hour < 9
    in_night_tariff = now_kyiv.hour >= 23 or now_kyiv.hour < 6
    outage_soon = next_outage_min is not None and next_outage_min <= 90.0
    economy_mode = bool(isinstance(state, dict) and state.get("economy_mode"))
    is_emergency = _is_economy_emergency(state, now_ts)

    actions: list[dict[str, Any]] = []

    # Rule 3: Dynamic maxChgSoc (RIVER 2 Pro valid range: 50..100%)
    target_max_soc: int | None = None
    max_soc_reason = ""
    if economy_mode:
        if in_night_tariff:
            target_max_soc = 100
            max_soc_reason = "экономия: ночной тариф 23:00–06:00"
        elif soc is not None and int(soc) < 60 and (outage_soon or is_emergency):
            target_max_soc = 60
            max_soc_reason = "экономия: дозаряд <60% перед отключением"
        else:
            target_max_soc = max(50, min_dsg)
            max_soc_reason = "экономия: заряд только 23:00–06:00"
    elif is_emergency or (next_outage_min is not None and next_outage_min <= 180.0):
        target_max_soc = 100
        max_soc_reason = "экстренная готовность" if is_emergency else "до отключения ≤3 ч"
    elif next_outage_min is None or next_outage_min > 720.0:
        target_max_soc = 85
        max_soc_reason = "нет отключений ближайшие 12 ч"

    current_max_soc = eco.get("max_chg_soc") if eco.get("max_chg_soc") is not None else auto_state.get("max_chg_soc")
    if target_max_soc is not None and current_max_soc != target_max_soc:
        clamped_max_soc = max(50, min(100, int(target_max_soc)))
        actions.append({
            "kind": "max_chg_soc",
            "state_key": "max_chg_soc",
            "state_val": clamped_max_soc,
            "payload": {
                "id": random.randint(100000, 999999),
                "version": "1.0",
                "sn": cfg.ecoflow_sn,
                "moduleType": 2,
                "operateType": "upsConfig",
                "params": {"maxChgSoc": clamped_max_soc},
            },
            "desc_ru": f"⚙️ EcoFlow: лимит заряда {clamped_max_soc}% ({max_soc_reason})",
        })

    # Rules 1 & 2: AC charging power (RIVER 2 Pro moduleType=5 acChgCfg chgWatts)
    temp_c = eco.get("temp_c")
    is_overheated = temp_c is not None and int(temp_c) >= 45
    if grid_allows_charge and soc is not None:
        target_watts: int | None = None
        watts_reason = ""
        chg_pause_flag = 0

        if is_overheated:
            target_watts = cfg.ecoflow_night_watts
            watts_reason = f"защита от перегрева {int(temp_c)}°C"
        elif economy_mode and not in_night_tariff:
            if int(soc) < 60 and (outage_soon or is_emergency):
                target_watts = cfg.ecoflow_turbo_watts
                watts_reason = "экономия: дозаряд <60% перед отключением"
            else:
                target_watts = cfg.ecoflow_quiet_watts
                chg_pause_flag = 1
                watts_reason = "экономия: пауза до 23:00"
        elif is_emergency and int(soc) < 90:
            target_watts = cfg.ecoflow_turbo_watts
            watts_reason = "экстренная готовность"
        elif next_outage_min is not None and 0 < next_outage_min <= 90.0 and soc < 85:
            target_watts = cfg.ecoflow_turbo_watts
            watts_reason = "турбо перед отключением"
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
            target_watts = cfg.ecoflow_quiet_watts
            watts_reason = "тихая зарядка"

        cur_ts_soft = float(now_ts) if now_ts is not None else time.time()
        if (
            target_watts is not None
            and chg_pause_flag == 0
            and not is_overheated
            and _in_soft_start_window(state, cur_ts_soft)
            and target_watts > cfg.ecoflow_quiet_watts
        ):
            target_watts = cfg.ecoflow_quiet_watts
            watts_reason = "мягкий старт 10 мин после подачи света"

        current_watts = eco.get("slow_chg_watts") if eco.get("slow_chg_watts") is not None else auto_state.get("ac_chg_watts")
        current_pause = int(auto_state.get("chg_pause_flag") or 0)
        if target_watts is not None and (current_watts != target_watts or current_pause != chg_pause_flag):
            actions.append({
                "kind": "ac_chg_watts",
                "state_key": "ac_chg_watts",
                "state_val": target_watts,
                "chg_pause_flag": chg_pause_flag,
                "is_thermal_guard": is_overheated,
                "payload": {
                    "id": random.randint(100000, 999999),
                    "version": "1.0",
                    "sn": cfg.ecoflow_sn,
                    "moduleType": 5,
                    "operateType": "acChgCfg",
                    "params": {
                        "chgWatts": target_watts,
                        "chgPauseFlag": chg_pause_flag,
                    },
                },
                "desc_ru": (
                    f"💸 EcoFlow: зарядка на паузе ({watts_reason})"
                    if chg_pause_flag == 1
                    else f"⚙️ EcoFlow: AC-зарядка {target_watts} Вт ({watts_reason})"
                ),
            })

    # Rule 4: Survival mode + 2h AC timer + Per-station Night AC inverter OFF (00:00-09:00; DC remains untouched)
    current_ac = eco.get("ac_enabled") if eco.get("ac_enabled") is not None else auto_state.get("ac_enabled")
    night_ac_off = bool(auto_state.get("night_ac_off"))
    today_str = now_kyiv.strftime("%Y-%m-%d")
    cur_ts = float(now_ts) if now_ts is not None else time.time()
    timer_off_at = auto_state.get("ac_timer_off_at")
    ac_timer_expired = False
    ac_timer_active = False
    if timer_off_at is not None:
        try:
            if cur_ts >= float(timer_off_at):
                ac_timer_expired = True
            else:
                ac_timer_active = True
        except (TypeError, ValueError):
            auto_state["ac_timer_off_at"] = None

    target_ac: int | None = None
    ac_reason = ""
    mark_night_auto_off = False
    clear_night_auto_off = False
    mark_survival_auto_off = False
    clear_survival_auto_off = False

    reserve_enabled = bool(cfg.ecoflow_survival_ac_off or auto_state.get("router_reserve_25", False))
    reserve_threshold = max(25, min_dsg + 5) if auto_state.get("router_reserve_25") else (min_dsg + 10)
    if reserve_enabled and soc is not None and grid_effectively_off and not ac_timer_active and int(soc) <= reserve_threshold:
        if current_ac == 1:
            target_ac = 0
            ac_reason = "резерв Wi-Fi роутера (<25%)"
            mark_survival_auto_off = True
    elif ac_timer_expired:
        auto_state["ac_timer_off_at"] = None
        if current_ac != 0:
            target_ac = 0
            ac_reason = "истёк таймер 2 ч"
    elif not ac_timer_active and night_ac_off and is_night:
        if auto_state.get("night_ac_applied_date") != today_str:
            auto_state["night_ac_applied_date"] = today_str
            if current_ac != 0:
                target_ac = 0
                ac_reason = "ночной режим 00:00–09:00"
                mark_night_auto_off = True
    elif not ac_timer_active and auto_state.get("night_ac_auto_off"):
        clear_night_auto_off = True
        if current_ac == 0:
            target_ac = 1
            ac_reason = "окончание ночного режима 09:00"
    elif (
        reserve_enabled
        and grid_allows_charge
        and auto_state.get("survival_ac_auto_off")
        and not ac_timer_active
        and not (night_ac_off and is_night)
    ):
        clear_survival_auto_off = True
        if current_ac == 0:
            target_ac = 1
            ac_reason = "восстановление AC-розеток после резерва роутера"

    if clear_night_auto_off:
        auto_state["night_ac_auto_off"] = False
        auto_state["night_ac_applied_date"] = None
    if clear_survival_auto_off:
        auto_state["survival_ac_auto_off"] = False
        auto_state["survival_notified"] = False

    if target_ac is not None and current_ac != target_ac:
        actions.append({
            "kind": "ac_enabled",
            "state_key": "ac_enabled",
            "state_val": target_ac,
            "set_night_auto_off": mark_night_auto_off,
            "set_survival_auto_off": mark_survival_auto_off,
            "payload": {
                "id": random.randint(100000, 999999),
                "version": "1.0",
                "sn": cfg.ecoflow_sn,
                "moduleType": 5,
                "operateType": "acOutCfg",
                "params": {
                    "enabled": target_ac,
                    "out_voltage": -1,
                    "out_freq": 255,
                    "xboost": 255,
                },
            },
            "desc_ru": f"🌙 EcoFlow: розетки 220В {'ВКЛ' if target_ac == 1 else 'ВЫКЛ'} ({ac_reason})",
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

    planned = plan_ecoflow_actions(cfg, eco, slots_with_dt, now_kyiv, auto_state, state=state, now_ts=now_ts)
    if is_manual_override_active(state, now_ts):
        planned = [
            a for a in planned
            if a.get("is_thermal_guard") or a.get("kind") not in ("ac_chg_watts", "max_chg_soc")
        ]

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
                if "chg_pause_flag" in act:
                    auto_state["chg_pause_flag"] = act["chg_pause_flag"]
                if act.get("set_night_auto_off"):
                    auto_state["night_ac_auto_off"] = True
                if act.get("set_survival_auto_off"):
                    auto_state["survival_ac_auto_off"] = True
                applied_notes.append(act["desc_ru"])
        except Exception:
            # Never crash monitoring run if an optional auto-control command fails
            continue

    return applied_notes
