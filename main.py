import argparse
import hashlib
import json
import os
import sys
import time
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from config import load_config, redact_text
from dtek_parser import fetch_dtek_status
from dtek_tg_monitor import check_dtek_telegram_channel
from ecoflow_client import EcoFlowClient
from ecoflow_controller import apply_ecoflow_actions
from oukitel_client import OukitelClient, apply_oukitel_actions, resolve_oukitel_wake_max_age_sec
from notifier import (
    build_alert_miniapp_keyboard,
    build_dashboard_keyboard,
    build_dtek_change_message,
    build_force_report_message,
    build_grid_off_message,
    build_grid_on_message,
    build_group_changed_message,
    build_low_soc_message,
    build_offline_message,
    build_outage_canceled_message,
    build_outage_rescheduled_message,
    build_overheat_message,
    build_pinned_dashboard,
    build_pre_outage_keyboard,
    build_pre_outage_warning,
    build_router_reserve_message,
    build_stations_recharged_message,
    build_tg_channel_alert_message,
    build_tomorrow_schedule_message,
    build_voltage_alert_message,
    get_active_dtek_slot_id,
    is_dtek_off_suppressed,
    resolve_effective_grid,
    send_telegram_message,
    sync_dashboard_and_title,
)
from state_store import StateStore

KYIV_TZ = ZoneInfo("Europe/Kyiv")


def _parse_hhmm(date_str: str, hhmm: str) -> datetime | None:
    try:
        base_date = datetime.strptime(date_str, "%Y-%m-%d").date()
        if hhmm == "24:00":
            return datetime.combine(base_date + timedelta(days=1), datetime.min.time(), tzinfo=KYIV_TZ)
        hour, minute = map(int, hhmm.split(":"))
        return datetime(base_date.year, base_date.month, base_date.day, hour, minute, tzinfo=KYIV_TZ)
    except Exception:
        return None


def _collect_slots_with_dt(dtek: dict[str, Any] | None, now_kyiv: datetime) -> list[dict[str, Any]]:
    if not dtek:
        return []
    today_str = dtek.get("date_today") or now_kyiv.strftime("%Y-%m-%d")
    tomorrow_str = dtek.get("date_tomorrow") or (now_kyiv + timedelta(days=1)).strftime("%Y-%m-%d")

    collected: list[dict[str, Any]] = []
    for date_str, key in ((today_str, "schedule_today"), (tomorrow_str, "schedule_tomorrow")):
        for slot in dtek.get(key) or []:
            start_str = slot.get("start")
            end_str = slot.get("end")
            if not start_str or not end_str:
                continue
            start_dt = _parse_hhmm(date_str, start_str)
            end_dt = _parse_hhmm(date_str, end_str)
            if not start_dt or not end_dt:
                continue
            if end_dt <= start_dt:
                end_dt += timedelta(days=1)
            slot_id = slot.get("slot_id") or f"{date_str}_{start_str}-{end_str}"
            collected.append({
                "slot_id": slot_id,
                "date": date_str,
                "start": start_str,
                "end": end_str,
                "start_dt": start_dt,
                "end_dt": end_dt,
            })
    return collected


def _find_upcoming_slot(
    dtek: dict[str, Any] | None,
    now_kyiv: datetime,
    min_minutes: float = 20.0,
    max_minutes: float = 40.0,
) -> dict[str, Any] | None:
    for item in _collect_slots_with_dt(dtek, now_kyiv):
        delta_min = (item["start_dt"] - now_kyiv).total_seconds() / 60.0
        if min_minutes <= delta_min <= max_minutes:
            return item
    return None


def _has_warned_slot_approaching(
    warned_ids: list[str],
    dtek_cache: dict[str, Any] | None,
    now_kyiv: datetime,
) -> bool:
    if not warned_ids or not dtek_cache:
        return False
    warned_set = set(warned_ids)
    for item in _collect_slots_with_dt(dtek_cache, now_kyiv):
        if item["slot_id"] in warned_set:
            delta_min = (item["start_dt"] - now_kyiv).total_seconds() / 60.0
            if -5.0 <= delta_min <= 40.0:
                return True
    return False


def _is_slot_boundary_due(
    dtek_cache: dict[str, Any] | None,
    last_dtek_ts: float | None,
    now_kyiv: datetime,
) -> bool:
    """Trigger immediate DTEK refresh 0..15 min after any scheduled slot starts or ends."""
    if not dtek_cache:
        return False
    for item in _collect_slots_with_dt(dtek_cache, now_kyiv):
        for boundary_dt in (item.get("start_dt"), item.get("end_dt")):
            if not boundary_dt:
                continue
            since_min = (now_kyiv - boundary_dt).total_seconds() / 60.0
            if 0.0 <= since_min <= 15.0:
                if last_dtek_ts is None or float(last_dtek_ts) < boundary_dt.timestamp():
                    return True
    return False


def _rollover_daily_stats(state: dict[str, Any], today_str: str) -> dict[str, Any]:
    stats = state.setdefault(
        "stats",
        {
            "date": today_str,
            "outages_count": 0,
            "outage_minutes": 0,
            "yesterday_date": None,
            "yesterday_count": 0,
            "yesterday_minutes": 0,
        },
    )
    prev_date = stats.get("date")
    if prev_date and prev_date != today_str:
        hist = [
            x
            for x in (state.get("daily_history") or [])
            if isinstance(x, dict) and x.get("date") != prev_date
        ]
        hist.append({
            "date": prev_date,
            "count": int(stats.get("outages_count") or 0),
            "minutes": int(stats.get("outage_minutes") or 0),
        })
        hist.sort(key=lambda x: str(x.get("date") or ""))
        state["daily_history"] = hist[-7:]
        stats["yesterday_date"] = prev_date
        stats["yesterday_count"] = int(stats.get("outages_count") or 0)
        stats["yesterday_minutes"] = int(stats.get("outage_minutes") or 0)
        stats["date"] = today_str
        stats["outages_count"] = 0
        stats["outage_minutes"] = 0
    elif not prev_date:
        stats["date"] = today_str
    return stats


def record_outage_history_entry(
    state: dict[str, Any],
    dtek_cache: dict[str, Any] | None,
    start_ts: float | None,
    end_ts: float,
    dur_min: int,
    now_kyiv: datetime,
) -> dict[str, Any]:
    s_ts = float(start_ts) if start_ts else (float(end_ts) - max(1, int(dur_min)) * 60.0)
    start_dt = datetime.fromtimestamp(s_ts, KYIV_TZ)
    end_dt = datetime.fromtimestamp(float(end_ts), KYIV_TZ)

    slots = _collect_slots_with_dt(dtek_cache, now_kyiv)
    best_slot = None
    best_abs_diff = 10**9
    for item in slots:
        sdt = item.get("start_dt")
        edt = item.get("end_dt")
        if not sdt or not edt:
            continue
        overlapped = (start_dt <= edt + timedelta(minutes=60)) and (end_dt >= sdt - timedelta(minutes=60))
        diff_min = abs((end_dt - edt).total_seconds() / 60.0)
        if overlapped and diff_min <= 180 and diff_min < best_abs_diff:
            best_abs_diff = diff_min
            best_slot = item

    planned_end: str | None = None
    if best_slot is None:
        verdict = "🚨 Вне графика"
    else:
        planned_end = best_slot.get("end")
        signed_diff = int(round((end_dt - best_slot["end_dt"]).total_seconds() / 60.0))
        if abs(signed_diff) <= 15:
            verdict = "🎯 По графику"
        elif signed_diff < -15:
            verdict = f"🎉 На {abs(signed_diff)} мин раньше"
        else:
            verdict = f"⚠️ Задержка +{signed_diff} мин"

    entry = {
        "date": end_dt.strftime("%Y-%m-%d"),
        "start_hhmm": start_dt.strftime("%H:%M"),
        "end_hhmm": end_dt.strftime("%H:%M"),
        "duration_min": max(1, int(dur_min)),
        "planned_end": planned_end,
        "verdict": verdict,
    }
    history = [x for x in (state.get("outage_history") or []) if isinstance(x, dict)]
    history.insert(0, entry)
    state["outage_history"] = history[:25]
    return entry


def _norm_slots(slots: list[dict[str, str]] | None) -> list[tuple[str, str]]:
    return [
        (str(s.get("start") or ""), str(s.get("end") or ""))
        for s in (slots or [])
        if isinstance(s, dict)
    ]


def should_notify_dtek_change(
    mode: str,
    dtek_cache: dict[str, Any] | None,
    dtek_fresh: dict[str, Any],
    prev_sig: str | None,
    new_sig: str,
) -> tuple[bool, list[dict[str, str]] | None]:
    """
    Decide if a DTEK change notification should be sent.
    Suppresses false midnight rollover alerts when date_today flips to a new calendar day,
    and suppresses noisy HYBRID status/text tweaks when today's outage slots did not change.
    """
    if prev_sig is None or new_sig == prev_sig:
        return False, None

    prev_status = dtek_cache.get("status") if isinstance(dtek_cache, dict) else None
    curr_status = dtek_fresh.get("status")
    old_date = dtek_cache.get("date_today") if isinstance(dtek_cache, dict) else None
    new_date = dtek_fresh.get("date_today")
    old_today_slots = dtek_cache.get("schedule_today") if isinstance(dtek_cache, dict) else None
    new_today_slots = dtek_fresh.get("schedule_today") or []

    if old_date and new_date and new_date != old_date:
        old_tmrw_slots = (dtek_cache or {}).get("schedule_tomorrow") or []
        if curr_status == "emergency":
            return True, old_tmrw_slots
        if old_tmrw_slots and _norm_slots(new_today_slots) != _norm_slots(old_tmrw_slots):
            return True, old_tmrw_slots
        return False, None

    slots_changed = _norm_slots(old_today_slots) != _norm_slots(new_today_slots)
    if slots_changed:
        return True, old_today_slots
    if curr_status == "emergency" and prev_status != "emergency":
        return True, old_today_slots
    if mode == "DTEK_ONLY" and curr_status != prev_status:
        return True, old_today_slots
    return False, None


def _dtek_today_signature(dtek: dict[str, Any]) -> str:
    payload = {
        "status": dtek.get("status"),
        "reason_ua": dtek.get("reason_ua") or "",
        "end_time": dtek.get("end_time") or "",
        "schedule_today": dtek.get("schedule_today") or [],
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _tomorrow_signature(slots: list[dict[str, str]] | None) -> str | None:
    if not slots:
        return None
    raw = json.dumps(slots, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def main() -> int:
    parser = argparse.ArgumentParser(description="DTEK Odesa + EcoFlow Monitor")
    parser.add_argument("--force-report", action="store_true", help="Send full summary immediately")
    parser.add_argument("--force-dtek", action="store_true", help="Force immediate Playwright DTEK refresh without extra report message")
    args = parser.parse_args()

    cfg = load_config()
    mode = cfg.mode
    store = StateStore(cfg)
    state = store.load()

    now_ts = time.time()
    now_kyiv = datetime.now(KYIV_TZ)
    today_kyiv_str = now_kyiv.strftime("%Y-%m-%d")
    stats = _rollover_daily_stats(state, today_kyiv_str)
    notification_sent = False

    def _notify(
        html_text: str,
        reply_to: int | None = None,
        reply_markup: dict[str, Any] | None = None,
    ) -> int | None:
        nonlocal notification_sent
        msg_id = send_telegram_message(
            cfg,
            html_text,
            reply_to_message_id=reply_to,
            reply_markup=reply_markup,
        )
        notification_sent = True
        return msg_id

    def _check_overheat(st_data: dict[str, Any] | None, st_obj: dict[str, Any], name: str) -> None:
        if not st_data or not st_data.get("api_ok") or st_data.get("grid_status") == "offline":
            return
        tc = st_data.get("temp_c")
        if tc is None:
            return
        if int(tc) >= 45 and not st_obj.get("overheat_warned"):
            _notify(build_overheat_message(st_data, station_name=name))
            st_obj["overheat_warned"] = True
        elif int(tc) <= 41 and st_obj.get("overheat_warned"):
            st_obj["overheat_warned"] = False

    eco_data: dict[str, Any] | None = None
    eco_transition_to_off = False
    eco_transition_to_on = False
    eco_outage_duration_min: int | None = None
    eco_log_status = "disabled"

    # 1. EcoFlow check when EcoFlow credentials are configured
    if cfg.ecoflow_active:
        eco_data = EcoFlowClient(cfg, state=state).fetch_status()
        eco_state = state["ecoflow"]
        prev_grid = eco_state.get("grid_status")
        curr_grid = eco_data.get("grid_status", "offline")
        eco_log_status = curr_grid

        if curr_grid == "offline":
            eco_state["offline_streak"] = int(eco_state.get("offline_streak", 0)) + 1
            if eco_state["offline_streak"] >= 2 and not eco_state.get("offline_notified"):
                _notify(build_offline_message(is_offline=True))
                eco_state["offline_notified"] = True
                eco_state["grid_status"] = "offline"
        else:
            was_offline_notified = bool(eco_state.get("offline_notified"))
            eco_state["offline_streak"] = 0
            eco_state["offline_notified"] = False

            if was_offline_notified:
                _notify(build_offline_message(is_offline=False, eco=eco_data, dtek=state.get("dtek_cache")))

            if prev_grid == "on" and curr_grid == "off":
                eco_transition_to_off = True
                eco_state["outage_started_ts"] = now_ts
                eco_state["warned_low_30"] = False
                eco_state["warned_low_23"] = False
            elif prev_grid == "off" and curr_grid == "on":
                eco_transition_to_on = True
                started_ts = eco_state.get("outage_started_ts")
                if started_ts:
                    eco_outage_duration_min = max(1, int(round((now_ts - float(started_ts)) / 60.0)))
                eco_state["outage_started_ts"] = None
                eco_state["warned_low_30"] = False
                eco_state["warned_low_23"] = False

            if curr_grid in ("on", "off"):
                eco_state["grid_status"] = curr_grid
            elif prev_grid == "offline" or not prev_grid:
                eco_state["grid_status"] = curr_grid
            if eco_data.get("soc") is not None:
                eco_state["last_soc"] = eco_data["soc"]
            eco_ctrl_st = eco_state.setdefault("auto_ctrl", {})
            if eco_data.get("max_chg_soc") is not None:
                eco_ctrl_st["max_chg_soc"] = eco_data["max_chg_soc"]
            if eco_data.get("ac_enabled") is not None:
                eco_ctrl_st["ac_enabled"] = eco_data["ac_enabled"]
            if eco_data.get("slow_chg_watts") is not None:
                eco_ctrl_st["ac_chg_watts"] = eco_data["slow_chg_watts"]

            # Voltage quality monitor when grid 220V is ON
            vol = eco_data.get("ac_in_vol_v")
            freq = eco_data.get("ac_in_freq_hz")
            if curr_grid == "on" and vol is not None:
                in_anomaly = bool(eco_state.get("voltage_anomaly"))
                if (vol < 195.0 or vol > 250.0) and not in_anomaly:
                    _notify(build_voltage_alert_message(vol, freq, restored=False, eco=eco_data))
                    eco_state["voltage_anomaly"] = True
                elif in_anomaly and (205.0 <= vol <= 245.0):
                    _notify(build_voltage_alert_message(vol, freq, restored=True, eco=eco_data))
                    eco_state["voltage_anomaly"] = False

            # Low SOC alerts while running on battery
            if curr_grid == "off" and eco_data.get("soc") is not None:
                soc = int(eco_data["soc"])
                min_dsg = int(eco_data.get("min_dsg_soc", 20))
                if soc <= min_dsg + 3 and not eco_state.get("warned_low_23"):
                    _notify(build_low_soc_message(eco_data, critical=True), reply_to=state.get("active_outage_message_id"))
                    eco_state["warned_low_23"] = True
                    eco_state["warned_low_30"] = True
                elif soc <= min_dsg + 10 and not eco_state.get("warned_low_30"):
                    _notify(build_low_soc_message(eco_data, critical=False), reply_to=state.get("active_outage_message_id"))
                    eco_state["warned_low_30"] = True

        _check_overheat(eco_data, eco_state, "EcoFlow")

    ouk_data: dict[str, Any] | None = None
    ouk_transition_to_off = False
    ouk_transition_to_on = False
    ouk_outage_duration_min: int | None = None
    ouk_log_status = "disabled"

    # 1b. OUKITEL check when OUKITEL credentials are configured
    if cfg.oukitel_active:
        ouk_wake_max_age = resolve_oukitel_wake_max_age_sec(
            now_kyiv,
            force_immediate=bool(args.force_report or args.force_dtek),
            grid_transition=bool(eco_transition_to_off or eco_transition_to_on),
            grid_is_off=bool(
                (eco_data and eco_data.get("grid_status") == "off")
                or state.get("effective_grid_status") == "off"
            ),
            wake_mode=str(state.get("oukitel_wake_mode") or "smart"),
        )
        ouk_data = OukitelClient(cfg, state=state).fetch_status(
            force_wake=(ouk_wake_max_age is not None),
            wake_max_age_sec=ouk_wake_max_age,
            now_ts=now_ts,
        )
        ouk_state = state.setdefault("oukitel", {})
        prev_ouk_grid = ouk_state.get("grid_status")
        curr_ouk_grid = ouk_data.get("grid_status", "offline")
        ouk_log_status = curr_ouk_grid

        if curr_ouk_grid == "offline":
            ouk_state["offline_streak"] = int(ouk_state.get("offline_streak", 0)) + 1
            if ouk_state["offline_streak"] >= 2 and not ouk_state.get("offline_notified"):
                _notify(build_offline_message(is_offline=True, station_name="OUKITEL"))
                ouk_state["offline_notified"] = True
                ouk_state["grid_status"] = "offline"
        else:
            was_ouk_offline = bool(ouk_state.get("offline_notified"))
            ouk_state["offline_streak"] = 0
            ouk_state["offline_notified"] = False

            if was_ouk_offline:
                _notify(
                    build_offline_message(
                        is_offline=False,
                        eco=eco_data,
                        dtek=state.get("dtek_cache"),
                        ouk=ouk_data,
                        station_name="OUKITEL",
                    )
                )

            if prev_ouk_grid == "on" and curr_ouk_grid == "off":
                ouk_transition_to_off = True
                ouk_state["outage_started_ts"] = now_ts
                ouk_state["warned_low_30"] = False
                ouk_state["warned_low_23"] = False
            elif prev_ouk_grid == "off" and curr_ouk_grid == "on":
                ouk_transition_to_on = True
                started_ts = ouk_state.get("outage_started_ts")
                if started_ts:
                    ouk_outage_duration_min = max(1, int(round((now_ts - float(started_ts)) / 60.0)))
                ouk_state["outage_started_ts"] = None
                ouk_state["warned_low_30"] = False
                ouk_state["warned_low_23"] = False

            if curr_ouk_grid in ("on", "off"):
                ouk_state["grid_status"] = curr_ouk_grid
            elif prev_ouk_grid == "offline" or not prev_ouk_grid:
                ouk_state["grid_status"] = curr_ouk_grid
            if ouk_data.get("soc") is not None:
                ouk_state["last_soc"] = ouk_data["soc"]
            if ouk_data.get("ac_enabled") is not None:
                ouk_state["ac_enabled"] = ouk_data["ac_enabled"]
            if ouk_data.get("dc_enabled") is not None:
                ouk_state["dc_enabled"] = ouk_data["dc_enabled"]
            if ouk_data.get("ac_chg_limit") is not None:
                ouk_state["ac_chg_limit"] = ouk_data["ac_chg_limit"]

            # Low SOC alerts while running on battery
            if curr_ouk_grid == "off" and ouk_data.get("soc") is not None:
                soc = int(ouk_data["soc"])
                if soc <= 23 and not ouk_state.get("warned_low_23"):
                    _notify(
                        build_low_soc_message(ouk_data, critical=True, station_name="OUKITEL"),
                        reply_to=state.get("active_outage_message_id"),
                    )
                    ouk_state["warned_low_23"] = True
                    ouk_state["warned_low_30"] = True
                elif soc <= 30 and not ouk_state.get("warned_low_30"):
                    _notify(
                        build_low_soc_message(ouk_data, critical=False, station_name="OUKITEL"),
                        reply_to=state.get("active_outage_message_id"),
                    )
                    ouk_state["warned_low_30"] = True
            _check_overheat(ouk_data, ouk_state, "OUKITEL")

    # 2. Early monitor of official @dtek_ua Telegram channel
    new_tg_post_id, tg_alerts = check_dtek_telegram_channel(state.get("last_dtek_tg_post_id"))
    state["last_dtek_tg_post_id"] = new_tg_post_id
    if tg_alerts:
        state["last_tg_emergency_ts"] = now_ts
    for tg_alert in tg_alerts:
        _notify(build_tg_channel_alert_message(tg_alert))

    # 3. Decide whether to query DTEK via Playwright
    dtek_cache = state.get("dtek_cache")
    last_dtek_ts = state.get("last_dtek_check_ts")
    interval_sec = (29.5 * 60) if mode == "HYBRID" else (14.5 * 60)
    time_due = last_dtek_ts is None or (now_ts - float(last_dtek_ts)) >= interval_sec

    cached_upcoming = _find_upcoming_slot(dtek_cache, now_kyiv, 20.0, 40.0)
    approaching_warned = _has_warned_slot_approaching(
        state.get("warned_slot_ids") or [],
        dtek_cache,
        now_kyiv,
    )
    boundary_due = _is_slot_boundary_due(dtek_cache, last_dtek_ts, now_kyiv)

    station_sees_new_off = state.get("effective_grid_status") == "on" and bool(
        (eco_data and eco_data.get("grid_status") == "off")
        or (ouk_data and ouk_data.get("grid_status") == "off")
    )

    need_dtek = bool(
        args.force_report
        or args.force_dtek
        or dtek_cache is None
        or eco_transition_to_off
        or ouk_transition_to_off
        or station_sees_new_off
        or tg_alerts
        or cached_upcoming is not None
        or approaching_warned
        or boundary_due
        or time_due
    )

    dtek_log_status = "cached"
    fallback_gpv = (dtek_cache or {}).get("gpv_key") or (
        f"GPV{state['dtek_group']}" if state.get("dtek_group") else None
    )

    if need_dtek:
        dtek_fresh = fetch_dtek_status(cfg, fallback_gpv_key=fallback_gpv)
        state["last_dtek_check_ts"] = now_ts

        if dtek_fresh.get("status") == "dtek_unavailable":
            dtek_log_status = "unavailable"
            merged = dict(dtek_cache or {})
            merged["status"] = "dtek_unavailable"
            merged["is_cached_fallback"] = True
            dtek_cache = merged
            state["dtek_cache"] = dtek_cache
        else:
            dtek_log_status = "mirror" if dtek_fresh.get("source") == "mirror" else "ok"

            # Track group/queue change
            new_group = dtek_fresh.get("group_num") or ""
            prev_group = state.get("dtek_group") or ""
            if new_group:
                if prev_group and prev_group != new_group and not args.force_report:
                    _notify(build_group_changed_message(prev_group, new_group))
                state["dtek_group"] = new_group

            prev_status = dtek_cache.get("status") if isinstance(dtek_cache, dict) else None
            old_date = dtek_cache.get("date_today") if isinstance(dtek_cache, dict) else None
            new_date = dtek_fresh.get("date_today")
            prev_sig = state.get("last_dtek_signature")
            new_sig = _dtek_today_signature(dtek_fresh)
            if old_date and new_date and new_date != old_date and not dtek_fresh.get("schedule_tomorrow"):
                state["last_tomorrow_hash"] = None

            # Check if any previously warned slot was canceled by DTEK
            fresh_slots = _collect_slots_with_dt(dtek_fresh, now_kyiv)
            fresh_slot_ids = {s["slot_id"] for s in fresh_slots}
            prev_slots_map = {
                s["slot_id"]: s
                for s in _collect_slots_with_dt(dtek_cache, now_kyiv)
            }

            warned_ids: list[str] = list(state.get("warned_slot_ids") or [])
            canceled_ids: list[str] = list(state.get("canceled_slot_ids") or [])
            canceled_set = set(canceled_ids)
            slot_change_notified = False

            for wid in warned_ids:
                if wid in canceled_set:
                    continue
                old_slot = prev_slots_map.get(wid)
                if old_slot:
                    delta_min = (old_slot["start_dt"] - now_kyiv).total_seconds() / 60.0
                    if -5.0 <= delta_min <= 45.0 and wid not in fresh_slot_ids:
                        # Check if DTEK rescheduled this slot (nearby within ±120 min or overlapping)
                        replacement = None
                        for fs in fresh_slots:
                            start_diff = abs((fs["start_dt"] - old_slot["start_dt"]).total_seconds() / 60.0)
                            overlaps = fs["start_dt"] < old_slot["end_dt"] and fs["end_dt"] > old_slot["start_dt"]
                            if start_diff <= 120.0 or overlaps:
                                replacement = fs
                                break
                        if replacement is not None:
                            _notify(
                                build_outage_rescheduled_message(
                                    old_slot, replacement, dtek_fresh, eco_data, ouk=ouk_data
                                ),
                                reply_to=state.get("active_outage_message_id"),
                            )
                        else:
                            _notify(
                                build_outage_canceled_message(old_slot, dtek_fresh, eco_data, ouk=ouk_data),
                                reply_to=state.get("active_outage_message_id"),
                            )
                            state["active_outage_message_id"] = None
                        slot_change_notified = True
                        canceled_ids.append(wid)
                        canceled_set.add(wid)

            # Check 30-min pre-outage warning on confirmed fresh schedule
            upcoming_fresh = _find_upcoming_slot(dtek_fresh, now_kyiv, 20.0, 40.0)
            warned_set = set(warned_ids)
            if upcoming_fresh and upcoming_fresh["slot_id"] not in warned_set:
                primary_station = (
                    eco_data
                    if (eco_data and eco_data.get("grid_status") in ("on", "off"))
                    else (ouk_data or eco_data)
                )
                light_currently_on = (
                    dtek_fresh.get("status") == "on"
                    and (mode == "DTEK_ONLY" or (primary_station is not None and primary_station.get("grid_status") != "off"))
                )
                if light_currently_on:
                    msg_id = _notify(
                        build_pre_outage_warning(upcoming_fresh, dtek_fresh, eco_data, ouk=ouk_data),
                        reply_markup=build_pre_outage_keyboard(cfg, eco_data, ouk_data),
                    )
                    if state.get("active_outage_message_id") is None and msg_id is not None:
                        state["active_outage_message_id"] = msg_id
                    warned_ids.append(upcoming_fresh["slot_id"])

            state["warned_slot_ids"] = warned_ids
            state["canceled_slot_ids"] = canceled_ids

            # Notify only on meaningful same-day schedule or emergency changes (ignore midnight rollover)
            notify_change, diff_old_slots = should_notify_dtek_change(
                mode, dtek_cache, dtek_fresh, prev_sig, new_sig
            )
            fresh_eff = resolve_effective_grid(
                mode,
                dtek_fresh,
                eco_data,
                ouk_data,
                suppress_dtek_off=is_dtek_off_suppressed(state, dtek_fresh, now_kyiv),
            )
            prev_eff_for_dtek = state.get("effective_grid_status")
            will_emit_grid_alert = (
                prev_eff_for_dtek in ("on", "off")
                and fresh_eff in ("on", "off")
                and fresh_eff != prev_eff_for_dtek
            ) or eco_transition_to_off or ouk_transition_to_off
            slots_really_changed = _norm_slots((dtek_cache or {}).get("schedule_today")) != _norm_slots(
                dtek_fresh.get("schedule_today")
            )
            if (
                notify_change
                and not slot_change_notified
                and (slots_really_changed or not will_emit_grid_alert)
                and not args.force_report
            ):
                curr_dtek_status = dtek_fresh.get("status")
                active_reply = state.get("active_outage_message_id")
                try:
                    sent_id = _notify(
                        build_dtek_change_message(
                            dtek_fresh,
                            eco_data,
                            prev_status,
                            diff_old_slots,
                            ouk=ouk_data,
                            now_kyiv=now_kyiv,
                        ),
                        reply_to=active_reply,
                    )
                except Exception as notify_exc:
                    print(f"WARNING: build_dtek_change_message failed: {type(notify_exc).__name__}: {notify_exc}", file=sys.stderr)
                    sent_id = None
                if curr_dtek_status in ("stabilization", "planned", "emergency", "outage"):
                    if active_reply is None and sent_id is not None:
                        state["active_outage_message_id"] = sent_id
                elif curr_dtek_status == "on" and mode == "DTEK_ONLY":
                    state["active_outage_message_id"] = None

            # Notify once when tomorrow's schedule is newly published or changed
            tmrw_sig = _tomorrow_signature(dtek_fresh.get("schedule_tomorrow"))
            if tmrw_sig is not None and tmrw_sig != state.get("last_tomorrow_hash"):
                if not args.force_report:
                    _notify(build_tomorrow_schedule_message(dtek_fresh))
                state["last_tomorrow_hash"] = tmrw_sig

            state["last_dtek_signature"] = new_sig
            state["dtek_cache"] = dtek_fresh
            dtek_cache = dtek_fresh

    # 4. Unified Effective Grid State & Outage/Restoration Notifications
    dtek_st_now = (dtek_cache or {}).get("status")
    active_slot_id = get_active_dtek_slot_id(dtek_cache, now_kyiv)
    existing_override = state.get("dtek_override_on_slot_id")
    if dtek_st_now in ("on", "emergency", None):
        state["dtek_override_on_slot_id"] = None
    elif existing_override and active_slot_id and existing_override != active_slot_id:
        state["dtek_override_on_slot_id"] = None

    eco_phys = eco_data.get("grid_status") if eco_data else None
    ouk_phys = ouk_data.get("grid_status") if ouk_data else None
    if eco_phys == "off" or (eco_phys not in ("on", "off") and ouk_phys == "off"):
        state["dtek_override_on_slot_id"] = None
    elif (eco_phys == "on" or ouk_phys == "on") and dtek_st_now in ("stabilization", "planned", "outage"):
        # Station physically confirmed 220V returned early (or never cut) during this DTEK slot;
        # remember this slot so idle 0W standby later in the same slot won't falsely flip back to "off".
        state["dtek_override_on_slot_id"] = active_slot_id or f"dtek_{dtek_st_now}_{today_kyiv_str}"

    suppress_dtek_off = is_dtek_off_suppressed(state, dtek_cache, now_kyiv)
    curr_effective_grid = resolve_effective_grid(
        mode, dtek_cache, eco_data, ouk_data, suppress_dtek_off=suppress_dtek_off
    )
    prev_effective_grid = state.get("effective_grid_status")

    # Sync idle ("unknown") stations to confirmed effective grid state
    if eco_data and eco_data.get("grid_status") == "unknown" and curr_effective_grid in ("on", "off"):
        state["ecoflow"]["grid_status"] = curr_effective_grid
        if curr_effective_grid == "on":
            state["ecoflow"]["outage_started_ts"] = None
    if ouk_data and ouk_data.get("grid_status") == "unknown" and curr_effective_grid in ("on", "off"):
        state["oukitel"]["grid_status"] = curr_effective_grid
        if curr_effective_grid == "on":
            state["oukitel"]["outage_started_ts"] = None

    emit_grid_off = False
    emit_grid_on = False
    if prev_effective_grid is None:
        # Seamless migration: initialize baseline without false 15h restoration from stale state
        if curr_effective_grid == "off" and (eco_transition_to_off or ouk_transition_to_off):
            emit_grid_off = True
        elif curr_effective_grid in ("on", "off"):
            state["effective_grid_status"] = curr_effective_grid
            if curr_effective_grid == "on":
                state["effective_outage_started_ts"] = None
                state["active_outage_message_id"] = None
                state["ecoflow"]["outage_started_ts"] = None
                state.setdefault("oukitel", {})["outage_started_ts"] = None
            else:
                existing_ts = (
                    state["ecoflow"].get("outage_started_ts")
                    or state.get("oukitel", {}).get("outage_started_ts")
                    or now_ts
                )
                state["effective_outage_started_ts"] = existing_ts
    elif prev_effective_grid == "on" and curr_effective_grid == "off":
        emit_grid_off = True
    elif prev_effective_grid == "off" and curr_effective_grid == "on":
        emit_grid_on = True

    if emit_grid_off:
        state["effective_grid_status"] = "off"
        state["effective_outage_started_ts"] = now_ts
        state["ecoflow"]["warned_low_30"] = False
        state["ecoflow"]["warned_low_23"] = False
        state.setdefault("oukitel", {})["warned_low_30"] = False
        state["oukitel"]["warned_low_23"] = False
        stats["outages_count"] = int(stats.get("outages_count") or 0) + 1
        if not args.force_report:
            msg_id = _notify(
                build_grid_off_message(dtek_cache, eco_data, ouk=ouk_data),
                reply_to=state.get("active_outage_message_id"),
                reply_markup=build_alert_miniapp_keyboard(cfg),
            )
            if state.get("active_outage_message_id") is None and msg_id is not None:
                state["active_outage_message_id"] = msg_id
    elif emit_grid_on:
        dur_min: int | None = None
        eff_started = state.get("effective_outage_started_ts")
        if eff_started:
            try:
                dur_min = max(1, int(round((now_ts - float(eff_started)) / 60.0)))
            except (TypeError, ValueError):
                dur_min = None
        if dur_min is None:
            dur_min = eco_outage_duration_min or ouk_outage_duration_min
        if dur_min:
            stats["outage_minutes"] = int(stats.get("outage_minutes") or 0) + int(dur_min)
            record_outage_history_entry(state, dtek_cache, eff_started, now_ts, int(dur_min), now_kyiv)
        state["last_grid_restored_ts"] = now_ts
        state["effective_grid_status"] = "on"
        state["effective_outage_started_ts"] = None
        state["ecoflow"]["outage_started_ts"] = None
        state["ecoflow"]["warned_low_30"] = False
        state["ecoflow"]["warned_low_23"] = False
        state.setdefault("oukitel", {})["outage_started_ts"] = None
        state["oukitel"]["warned_low_30"] = False
        state["oukitel"]["warned_low_23"] = False
        if not args.force_report:
            _notify(
                build_grid_on_message(dur_min, dtek_cache, eco_data, ouk=ouk_data),
                reply_to=state.get("active_outage_message_id"),
                reply_markup=build_alert_miniapp_keyboard(cfg),
            )
        state["active_outage_message_id"] = None
    elif curr_effective_grid == "on":
        state["active_outage_message_id"] = None

    # Track deep discharge (<50%) for 100% recharged notification (zero spam on short outages)
    for st_snap in (eco_data, ouk_data):
        if st_snap and st_snap.get("api_ok") and st_snap.get("soc") is not None and int(st_snap["soc"]) < 50:
            state["deep_discharge_below_50"] = True

    if curr_effective_grid == "on" and state.get("deep_discharge_below_50"):
        req_count = (1 if cfg.ecoflow_active else 0) + (1 if cfg.oukitel_active else 0)
        online_snaps = [
            s
            for s in (eco_data, ouk_data)
            if s and s.get("api_ok") and s.get("grid_status") != "offline" and s.get("soc") is not None
        ]
        if req_count > 0 and len(online_snaps) == req_count and all(int(s["soc"]) >= 99 for s in online_snaps):
            if not args.force_report:
                _notify(
                    build_stations_recharged_message(eco_data, ouk_data),
                    reply_markup=build_alert_miniapp_keyboard(cfg),
                )
            state["deep_discharge_below_50"] = False

    # Refresh worker-owned flags if DTEK Playwright took noticeable time
    if need_dtek:
        state = store.refresh_worker_flags(state)

    # 5. Station Auto-Control (guarded by ECOFLOW_AUTO_CONTROL / OUKITEL_AUTO_CONTROL)
    ctrl_notes: list[str] = []
    slots_with_dt = _collect_slots_with_dt(dtek_cache, now_kyiv) if (
        (cfg.ecoflow_active and eco_data is not None) or (cfg.oukitel_active and ouk_data is not None)
    ) else []
    if cfg.ecoflow_active and eco_data is not None:
        ctrl_notes.extend(apply_ecoflow_actions(
            cfg,
            eco_data,
            slots_with_dt,
            now_kyiv,
            state["ecoflow"]["auto_ctrl"],
            state=state,
            now_ts=now_ts,
        ))
        eco_ctrl_st = state["ecoflow"]["auto_ctrl"]
        if eco_ctrl_st.get("survival_ac_auto_off") and not eco_ctrl_st.get("survival_notified"):
            if not args.force_report:
                _notify(
                    build_router_reserve_message(int(eco_data.get("soc") or 25)),
                    reply_to=state.get("active_outage_message_id"),
                    reply_markup=build_alert_miniapp_keyboard(cfg),
                )
            eco_ctrl_st["survival_notified"] = True
        elif not eco_ctrl_st.get("survival_ac_auto_off"):
            eco_ctrl_st["survival_notified"] = False
    if cfg.oukitel_active and ouk_data is not None:
        ctrl_notes.extend(apply_oukitel_actions(
            cfg,
            ouk_data,
            slots_with_dt,
            now_kyiv,
            state.setdefault("oukitel", {}),
            state=state,
            now_ts=now_ts,
        ))
    if ctrl_notes:
        print("AutoCtrl notes:", " | ".join(ctrl_notes))

    # 6. Manual --force-report
    if args.force_report:
        report_text = build_force_report_message(mode, dtek_cache, eco_data, ouk=ouk_data)
        if ctrl_notes:
            report_text += "\n" + "\n".join(ctrl_notes)
        _notify(report_text)

    # 7. Update Pinned Live Dashboard (rotating pin at ~09:00 Kyiv for Morning Briefing on outage days)
    voltage_anomaly = bool(state["ecoflow"].get("voltage_anomaly"))
    dashboard_html = build_pinned_dashboard(mode, dtek_cache, eco_data, now_kyiv, voltage_anomaly, state=state, ouk=ouk_data)
    today_slots_now = (dtek_cache or {}).get("schedule_today") or []
    should_morning_pin = bool(
        not args.force_report
        and not args.force_dtek
        and state.get("morning_briefing_enabled", True)
        and 9 <= now_kyiv.hour < 12
        and state.get("last_morning_briefing_date") != today_kyiv_str
        and len(today_slots_now) > 0
    )
    if should_morning_pin:
        dashboard_html = "☀️ <b>Доброе утро! План по свету на сегодня</b>\n\n" + dashboard_html
        state["last_morning_briefing_date"] = today_kyiv_str
    reply_markup = build_dashboard_keyboard(cfg, state)
    _pinned_id, dash_note, title_note = sync_dashboard_and_title(
        cfg,
        state,
        mode,
        dtek_cache,
        eco_data,
        dashboard_html,
        reply_markup=reply_markup,
        voltage_anomaly=voltage_anomaly,
        ouk=ouk_data,
        force_repin_morning=should_morning_pin,
    )

    state["last_mode"] = mode
    store.save(state)

    print(
        f"Mode: {mode} | DTEK: {dtek_log_status} | EcoFlow: {eco_log_status} | "
        f"OUKITEL: {ouk_log_status} | Dashboard: {dash_note} | Title: {title_note} | "
        f"AutoCtrl: {len(ctrl_notes)} | Notification sent: {notification_sent}"
    )
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        cfg_safe = None
        try:
            cfg_safe = load_config()
        except Exception:
            pass
        err_msg = f"{type(exc).__name__}: {redact_text(str(exc), cfg_safe)}"
        print(f"ERROR: {err_msg}", file=sys.stderr)
        ev_name = os.getenv("GITHUB_EVENT_NAME", "")
        kyiv_hour = datetime.now(KYIV_TZ).hour
        if ev_name in ("schedule", "repository_dispatch") and 0 <= kyiv_hour < 9:
            print(f"::warning::Suppressed night cron exit(1) (00:00-09:00 Kyiv) to prevent email spam: {err_msg}")
            sys.exit(0)
        sys.exit(1)
