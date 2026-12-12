import time
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo
import requests

from config import Config, redact_text
from dtek_parser import calculate_hours_off

KYIV_TZ = ZoneInfo("Europe/Kyiv")


def is_quiet_hours(now_kyiv: datetime | None = None) -> bool:
    now = now_kyiv or datetime.now(KYIV_TZ)
    return 0 <= now.hour < 9


def format_duration_minutes(minutes: int | None) -> str:
    if minutes is None or minutes < 0:
        return "неизвестно"
    hrs, mins = divmod(int(minutes), 60)
    if hrs > 0 and mins > 0:
        return f"{hrs} ч {mins} мин"
    if hrs > 0:
        return f"{hrs} ч"
    return f"{mins} мин"


def translate_dtek_text(text: str | None) -> str:
    if not text:
        return ""
    cleaned = " ".join(str(text).split())

    exact_map = {
        "Екстрені відключення": "Экстренное отключение",
        "Екстрене відключення": "Экстренное отключение",
        "Аварійне відключення": "Аварийное отключение",
        "Аварійні відключення": "Аварийные отключения",
        "Стабілізаційні відключення": "Стабилизационное отключение",
        "Стабілізаційне відключення": "Стабилизационное отключение",
        "Планові відключення": "Плановое отключение",
        "Планове відключення": "Плановое отключение",
        "Електроенергія є": "Свет есть",
        "Відключень не зафіксовано": "Отключений нет",
    }
    if cleaned in exact_map:
        return exact_map[cleaned]

    replacements = [
        ("Екстрені відключення (Аварійні)", "Экстренные (аварийные) отключения"),
        ("Екстрені відключення (Аварійне без застосування графіку погодинних відключень)", "Экстренные отключения (аварийные, без графика)"),
        ("Екстрені відключення", "Экстренные отключения"),
        ("Екстрене відключення", "Экстренное отключение"),
        ("Стабілізаційне відключення за графіком", "Стабилизационное отключение по графику"),
        ("Стабілізаційні відключення", "Стабилизационные отключения"),
        ("Стабілізаційне відключення", "Стабилизационное отключение"),
        ("Планові відключення", "Плановые отключения"),
        ("Планове відключення", "Плановое отключение"),
        ("Аварійно-відновлювальні роботи", "Аварийно-восстановительные работы"),
        ("Аварійні роботи", "Аварийные работы"),
        ("Планові роботи", "Плановые работы"),
        ("Планові ремонтні роботи", "Плановые ремонтные работы"),
        ("Ремонтні роботи", "Ремонтные работы"),
        ("За графіком", "По графику"),
        ("за графіком", "по графику"),
        ("Електроенергія відсутня", "Электроэнергия отсутствует"),
        ("Електроенергія є", "Электроэнергия есть"),
        ("Орієнтовний час відновлення", "Ориентировочное время восстановления"),
        ("Час відновлення", "Время восстановления"),
        ("Час початку", "Время начала"),
        ("причина відключення", "причина отключения"),
        ("Причина", "Причина"),
        ("Черга", "Очередь"),
        ("черга", "очередь"),
        ("відключення", "отключение"),
        ("Відключення", "Отключение"),
    ]
    res = cleaned
    for ua, ru in replacements:
        res = res.replace(ua, ru)
    return res


def status_to_ru(status: str) -> str:
    return {
        "on": "Свет есть",
        "stabilization": "Стабилизационное отключение",
        "planned": "Плановое отключение",
        "emergency": "Экстренное / аварийное отключение",
        "outage": "Отключение света",
        "dtek_unavailable": "Сайт ДТЭК временно недоступен",
    }.get(status, "Неизвестно")


def format_slots(slots: list[dict[str, str]] | None) -> str:
    if not slots:
        return "нет"
    return ", ".join(f"{s['start']}–{s['end']}" for s in slots)


def compute_schedule_diff(
    old_slots: list[dict[str, str]] | None,
    new_slots: list[dict[str, str]] | None,
) -> list[str]:
    old_list = [f"{s['start']}–{s['end']}" for s in (old_slots or [])]
    new_list = [f"{s['start']}–{s['end']}" for s in (new_slots or [])]
    removed = [x for x in old_list if x not in new_list]
    added = [x for x in new_list if x not in old_list]
    lines: list[str] = []
    if removed:
        lines.append(f"➖ <b>Убрали:</b> {', '.join(removed)}")
    if added:
        lines.append(f"➕ <b>Добавили:</b> {', '.join(added)}")
    if not removed and not added and old_list != new_list:
        lines.append(f"🔄 <b>Было:</b> {', '.join(old_list) or 'нет'} → <b>Стало:</b> {', '.join(new_list) or 'нет'}")
    return lines


def _format_voltage_suffix(include_voltage: bool, vol: float | None, freq: float | None) -> str:
    if not include_voltage or vol is None:
        return ""
    if freq is not None:
        return f" · {vol:.0f} В ({freq:.1f} Гц)"
    return f" · {vol:.0f} В"


def get_active_dtek_slot_id(dtek: dict[str, Any] | None, now_kyiv: datetime | None = None) -> str | None:
    if not isinstance(dtek, dict):
        return None
    now = now_kyiv or datetime.now(KYIV_TZ)
    today_str = dtek.get("date_today") or now.strftime("%Y-%m-%d")
    tmrw_str = dtek.get("date_tomorrow") or (now + timedelta(days=1)).strftime("%Y-%m-%d")
    for d_str, key in ((today_str, "schedule_today"), (tmrw_str, "schedule_tomorrow")):
        for slot in dtek.get(key) or []:
            s_str = slot.get("start")
            e_str = slot.get("end")
            if not s_str or not e_str:
                continue
            s_dt = _parse_slot_dt_kyiv(d_str, s_str)
            e_dt = _parse_slot_dt_kyiv(d_str, e_str)
            if not s_dt or not e_dt:
                continue
            if e_dt <= s_dt:
                e_dt += timedelta(days=1)
            if s_dt <= now < e_dt:
                return slot.get("slot_id") or f"{d_str}_{s_str}-{e_str}"
    return None


def is_dtek_off_suppressed(
    state: dict[str, Any] | None,
    dtek: dict[str, Any] | None,
    now_kyiv: datetime | None = None,
) -> bool:
    if not isinstance(state, dict):
        return False
    override_id = state.get("dtek_override_on_slot_id")
    if not override_id:
        return False
    dtek_status = (dtek or {}).get("status")
    if dtek_status in ("on", "emergency", None):
        return False
    active_id = get_active_dtek_slot_id(dtek, now_kyiv)
    if active_id is not None:
        return override_id == active_id
    return str(override_id).startswith("dtek_")


def resolve_effective_grid(
    mode: str,
    dtek: dict[str, Any] | None,
    eco: dict[str, Any] | None = None,
    ouk: dict[str, Any] | None = None,
    suppress_dtek_off: bool = False,
) -> str:
    """
    Unified 220V power-state resolver ("on" | "off" | "offline" | "unavailable").
    1. Physical proof of 220V input or discharge on EcoFlow -> EcoFlow state.
    2. Else physical proof on OUKITEL (only when fresh, not stale) -> OUKITEL state.
    3. Stations idle/float ("unknown") or DTEK_ONLY -> DTEK live status
       (keeping "on" if stations already proved early restoration within this DTEK slot).
    """
    if mode == "HYBRID":
        if eco and eco.get("grid_status") in ("on", "off"):
            return str(eco["grid_status"])
        if ouk and ouk.get("grid_status") in ("on", "off"):
            return str(ouk["grid_status"])

    dtek_status = (dtek or {}).get("status")
    if dtek_status == "emergency":
        return "off"
    if dtek_status in ("stabilization", "planned", "outage"):
        return "on" if suppress_dtek_off else "off"
    if dtek_status == "on":
        return "on"

    if mode == "HYBRID":
        stations = [s for s in (eco, ouk) if s]
        if stations and all(s.get("grid_status") == "offline" for s in stations):
            return "offline"
    return "unavailable"


_MONTHS_GEN = (
    "",
    "января",
    "февраля",
    "марта",
    "апреля",
    "мая",
    "июня",
    "июля",
    "августа",
    "сентября",
    "октября",
    "ноября",
    "декабря",
)


def _plural_raz(n: int) -> str:
    n_abs = abs(int(n))
    if 11 <= (n_abs % 100) <= 14:
        return "раз"
    if (n_abs % 10) in (2, 3, 4):
        return "раза"
    return "раз"


def _format_human_date(date_str: str | None) -> str:
    if not date_str or not isinstance(date_str, str):
        return ""
    parts = date_str.strip().split("-")
    if len(parts) != 3:
        return ""
    try:
        m = int(parts[1])
        d = int(parts[2])
    except ValueError:
        return ""
    if 1 <= m <= 12 and 1 <= d <= 31:
        return f", {d} {_MONTHS_GEN[m]}"
    return ""


def _calculate_minutes_off(slots: list[dict[str, str]] | None) -> int:
    total = 0
    for s in slots or []:
        sm = _slot_hhmm_to_min(s.get("start", ""))
        em = _slot_hhmm_to_min(s.get("end", ""))
        if sm is not None and em is not None and em > sm:
            total += em - sm
    return total


def evaluate_station_runway(
    station: dict[str, Any] | None,
    battery_wh: int,
    min_reserve_pct: int,
    dtek: dict[str, Any] | None,
    now_kyiv: datetime | None = None,
) -> dict[str, Any]:
    """Compare station battery runway against active/covering DTEK scheduled restoration time."""
    if not isinstance(station, dict):
        return {"est_remain_min": None, "min_until_on": None, "end_hhmm": None, "verdict": "", "status": "none"}

    now = now_kyiv or datetime.now(KYIV_TZ)
    rem_raw = station.get("remain_minutes")
    est_remain_min: int | None = None
    if rem_raw is not None:
        try:
            ri = int(round(float(rem_raw)))
            if 0 < ri < 5940:
                est_remain_min = ri
        except (TypeError, ValueError):
            pass

    if est_remain_min is None:
        soc = station.get("soc")
        w_out = station.get("watts_out")
        if soc is not None and w_out is not None and float(w_out) > 5.0:
            usable_wh = float(battery_wh) * max(0.0, (float(soc) - float(min_reserve_pct)) / 100.0) * 0.90
            est_remain_min = max(1, int(round((usable_wh / float(w_out)) * 60.0)))

    end_dt: datetime | None = None
    end_hhmm: str | None = None
    if isinstance(dtek, dict):
        today_str = dtek.get("date_today") or now.strftime("%Y-%m-%d")
        tmrw_str = dtek.get("date_tomorrow") or (now + timedelta(days=1)).strftime("%Y-%m-%d")
        for d_str, key in ((today_str, "schedule_today"), (tmrw_str, "schedule_tomorrow")):
            for slot in dtek.get(key) or []:
                s_dt = _parse_slot_dt_kyiv(d_str, slot.get("start", ""))
                e_dt = _parse_slot_dt_kyiv(d_str, slot.get("end", ""))
                if not s_dt or not e_dt:
                    continue
                if e_dt <= s_dt:
                    e_dt += timedelta(days=1)
                if (s_dt - timedelta(minutes=15)) <= now < e_dt:
                    end_dt = e_dt
                    end_hhmm = slot.get("end")
                    break
            if end_dt is not None:
                break

    min_until_on: int | None = None
    verdict = ""
    status = "none"
    if est_remain_min is not None and end_dt is not None and end_hhmm:
        min_until_on = max(1, int(round((end_dt - now).total_seconds() / 60.0)))
        if est_remain_min >= min_until_on + 20:
            verdict = f"✅ хватит до включения в {end_hhmm}"
            status = "ok"
        elif est_remain_min >= min_until_on - 15:
            verdict = f"🟡 впритык до {end_hhmm}"
            status = "tight"
        else:
            deplete_dt = now + timedelta(minutes=est_remain_min)
            verdict = f"⚠️ сядет раньше {end_hhmm} (~в {deplete_dt.strftime('%H:%M')})"
            status = "short"

    return {
        "est_remain_min": est_remain_min,
        "min_until_on": min_until_on,
        "end_hhmm": end_hhmm,
        "verdict": verdict,
        "status": status,
    }


def format_ecoflow_line(
    eco: dict[str, Any] | None,
    include_voltage: bool = False,
    effective_grid: str | None = None,
    dtek: dict[str, Any] | None = None,
    now_kyiv: datetime | None = None,
) -> str:
    if not eco:
        return ""
    gs = eco.get("grid_status")
    if gs == "offline":
        return "📡 <b>EcoFlow:</b> нет связи с облаком"

    soc = eco.get("soc")
    soc_str = f"{soc}%" if soc is not None else "?%"
    w_in = eco.get("watts_in")
    rem = eco.get("remain_minutes")
    ac_on = eco.get("ac_enabled")

    eff_gs = effective_grid if gs == "unknown" and effective_grid in ("on", "off") else gs
    if eff_gs == "off":
        head = f"🔋 <b>EcoFlow: {soc_str}</b> · от батареи"
        rw = evaluate_station_runway(eco, 768, 25, dtek, now_kyiv)
        sub_lines: list[str] = []
        if rw["est_remain_min"] is not None:
            sub_lines.append(f"хватит на ~{format_duration_minutes(rw['est_remain_min'])}")
        if rw["verdict"]:
            sub_lines.append(rw["verdict"])
        return f"{head}\n" + "\n".join(sub_lines) if sub_lines else head

    if eff_gs == "unknown":
        return f"🔋 <b>EcoFlow: {soc_str}</b> · в ожидании"

    if w_in is not None and w_in > 5 and (soc is None or int(soc) < 99):
        rem_tail = f" (~{format_duration_minutes(rem)})" if rem is not None else ""
        return f"🔋 <b>EcoFlow: {soc_str}</b> · заряжается{rem_tail}"

    ac_tail = " · розетки 220В вкл" if (ac_on is not None and int(ac_on) == 1) else ""
    return f"🔋 <b>EcoFlow: {soc_str}</b> · от сети{ac_tail}"


def format_oukitel_line(
    ouk: dict[str, Any] | None,
    include_voltage: bool = False,
    effective_grid: str | None = None,
    dtek: dict[str, Any] | None = None,
    now_kyiv: datetime | None = None,
) -> str:
    if not ouk:
        return ""
    gs = ouk.get("grid_status")
    if gs == "offline":
        return "📡 <b>OUKITEL:</b> нет связи с облаком"

    soc = ouk.get("soc")
    soc_str = f"{soc}%" if soc is not None else "?%"
    w_in = ouk.get("watts_in")
    rem = ouk.get("remain_minutes")
    ac_on = ouk.get("ac_enabled")

    eff_gs = effective_grid if gs == "unknown" and effective_grid in ("on", "off") else gs
    stale_line = ""
    if ouk.get("is_stale") and ouk.get("telemetry_age_sec"):
        age_min = max(1, int(round(float(ouk["telemetry_age_sec"]) / 60.0)))
        stale_line = f"обновлено ~{age_min} мин назад"

    if eff_gs == "off":
        head = f"🔋 <b>OUKITEL: {soc_str}</b> · от батареи"
        rw = evaluate_station_runway(ouk, 1536, 10, dtek, now_kyiv)
        sub_lines: list[str] = []
        if rw["est_remain_min"] is not None:
            sub_lines.append(f"хватит на ~{format_duration_minutes(rw['est_remain_min'])}")
        if rw["verdict"]:
            sub_lines.append(rw["verdict"])
        if stale_line:
            sub_lines.append(stale_line)
        return f"{head}\n" + "\n".join(sub_lines) if sub_lines else head

    if gs == "unknown" and eff_gs != "on":
        head = f"🔋 <b>OUKITEL: {soc_str}</b> · в ожидании"
        return f"{head}\n{stale_line}" if stale_line else head

    if eff_gs == "on" and w_in is not None and w_in > 5 and (soc is None or int(soc) < 99):
        rem_tail = f" (~{format_duration_minutes(rem)})" if rem is not None else ""
        head = f"🔋 <b>OUKITEL: {soc_str}</b> · заряжается{rem_tail}"
        return f"{head}\n{stale_line}" if stale_line else head

    ac_tail = " · розетки 220В вкл" if (ac_on is not None and int(ac_on) == 1) else ""
    head = f"🔋 <b>OUKITEL: {soc_str}</b> · от сети{ac_tail}"
    return f"{head}\n{stale_line}" if stale_line else head


def _pick_primary_station(eco: dict[str, Any] | None, ouk: dict[str, Any] | None) -> dict[str, Any] | None:
    if eco and eco.get("grid_status") in ("on", "off"):
        return eco
    if ouk and ouk.get("grid_status") in ("on", "off"):
        return ouk
    if eco and eco.get("grid_status") != "offline":
        return eco
    if ouk and ouk.get("grid_status") != "offline":
        return ouk
    return eco or ouk


def _format_station_lines(
    eco: dict[str, Any] | None,
    ouk: dict[str, Any] | None,
    include_voltage: bool = False,
    effective_grid: str | None = None,
    dtek: dict[str, Any] | None = None,
    now_kyiv: datetime | None = None,
) -> list[str]:
    lines: list[str] = []
    eco_line = format_ecoflow_line(
        eco,
        include_voltage=include_voltage,
        effective_grid=effective_grid,
        dtek=dtek,
        now_kyiv=now_kyiv,
    )
    if eco_line:
        lines.append(eco_line)
    ouk_line = format_oukitel_line(
        ouk,
        include_voltage=include_voltage,
        effective_grid=effective_grid,
        dtek=dtek,
        now_kyiv=now_kyiv,
    )
    if ouk_line:
        lines.append(ouk_line)
    return lines


def _slot_hhmm_to_min(hhmm: str) -> int | None:
    s = str(hhmm or "").strip()
    if s == "24:00":
        return 1440
    parts = s.split(":")
    if len(parts) != 2:
        return None
    try:
        h, m = int(parts[0]), int(parts[1])
    except ValueError:
        return None
    return max(0, min(1440, h * 60 + m))


def format_day_visual_schedule(
    icon: str,
    day_title: str,
    date_str: str | None,
    slots: list[dict[str, str]] | None,
    now_hour: int | None = None,
    now_minute: int = 0,
    next_tomorrow_start: str | None = None,
) -> list[str]:
    slot_list = slots or []
    human_date = _format_human_date(date_str)
    header_line = f"{icon} <b>{day_title}{human_date}</b>"
    cur_min = (now_hour * 60 + int(now_minute)) if now_hour is not None else None

    if not slot_list:
        if cur_min is not None and next_tomorrow_start:
            return [
                header_line,
                f"<blockquote>✨ На сегодня отключений не планируется\nСледующее — завтра в <b>{next_tomorrow_start}</b></blockquote>",
            ]
        if cur_min is not None:
            return [header_line, "<blockquote>✨ На сегодня отключений не планируется</blockquote>"]
        return [header_line, "<blockquote>✨ По графику весь день со светом</blockquote>"]

    active_or_future: list[dict[str, str]] = []
    for s in slot_list:
        em = _slot_hhmm_to_min(s.get("end", ""))
        if cur_min is not None and em is not None and cur_min >= em:
            continue
        active_or_future.append(s)

    if cur_min is not None and not active_or_future:
        if next_tomorrow_start:
            return [
                header_line,
                f"<blockquote>✨ На сегодня отключений не планируется\nСледующее — завтра в <b>{next_tomorrow_start}</b></blockquote>",
            ]
        return [header_line, "<blockquote>✨ На сегодня отключений не планируется</blockquote>"]

    render_list = active_or_future if cur_min is not None else slot_list
    rem_off_min = _calculate_minutes_off(render_list)
    rem_str = format_duration_minutes(rem_off_min)
    had_passed = len(render_list) < len(slot_list)
    title_prefix = f"До конца дня (ещё <b>{rem_str}</b>):" if had_passed else f"Отключения (всего <b>{rem_str}</b>):"

    card_lines: list[str] = [title_prefix]
    for s in render_list:
        st = s.get("start", "")
        en = s.get("end", "")
        sm = _slot_hhmm_to_min(st)
        em = _slot_hhmm_to_min(en)
        dur_str = format_duration_minutes(max(1, em - sm)) if (sm is not None and em is not None and em > sm) else ""
        if cur_min is not None and sm is not None and em is not None and sm <= cur_min < em:
            tail = f" · <i>{dur_str} (сейчас)</i>" if dur_str else " · <i>сейчас</i>"
            card_lines.append(f"• 🔴 <b>{st}–{en}</b>{tail}")
        else:
            tail = f" · <i>на {dur_str}</i>" if dur_str else ""
            card_lines.append(f"• <b>{st}–{en}</b>{tail}")

    return [header_line, "<blockquote>" + "\n".join(card_lines) + "</blockquote>"]


def format_dtek_block(
    dtek: dict[str, Any] | None,
    include_schedule: bool = True,
    now_kyiv: datetime | None = None,
    compact_on_header: bool = False,
) -> list[str]:
    if not dtek:
        return ["⚡ <b>ДТЭК:</b> нет данных"]

    now = now_kyiv or datetime.now(KYIV_TZ)
    status = dtek.get("status", "dtek_unavailable")
    queue_ru = translate_dtek_text(dtek.get("queue"))
    queue_suffix = f" ({queue_ru})" if queue_ru else ""
    is_cached = bool(dtek.get("is_cached_fallback"))
    is_mirror = dtek.get("source") == "mirror"

    if status == "dtek_unavailable":
        lines = [f"⚡ <b>ДТЭК:</b> сайт временно недоступен (данные из кэша){queue_suffix}"]
        if include_schedule:
            today_slots = dtek.get("schedule_today") or []
            lines.append("")
            lines.extend(
                format_day_visual_schedule(
                    "📅",
                    "Сегодня (кэш)",
                    dtek.get("date_today"),
                    today_slots,
                    now_hour=now.hour,
                    now_minute=now.minute,
                )
            )
        return lines

    src_note = " <i>(резервное зеркало)</i>" if is_mirror else (" <i>(кэш)</i>" if is_cached else "")
    status_label = "по графику" if (status == "on" and compact_on_header) else status_to_ru(status)
    lines = [f"⚡ <b>ДТЭК:</b> {status_label}{queue_suffix}{src_note}"]
    reason = translate_dtek_text(dtek.get("reason_ua"))
    if reason and reason.lower() != status_to_ru(status).lower():
        lines.append(f"📝 <b>Детали:</b> {reason}")

    est_end = dtek.get("end_time")
    start_t = dtek.get("start_time")
    if status != "on":
        if start_t and est_end:
            lines.append(f"🕒 <b>Интервал:</b> {start_t} – {est_end}")
        elif est_end:
            lines.append(f"🕒 <b>Ожидаемое включение:</b> {est_end}")

    if include_schedule:
        today_slots = dtek.get("schedule_today") or []
        tomorrow_slots = dtek.get("schedule_tomorrow") or []
        next_tmrw_start = tomorrow_slots[0].get("start") if tomorrow_slots else None
        lines.append("")
        lines.extend(
            format_day_visual_schedule(
                "📅",
                "Сегодня",
                dtek.get("date_today"),
                today_slots,
                now_hour=now.hour,
                now_minute=now.minute,
                next_tomorrow_start=next_tmrw_start,
            )
        )
        if tomorrow_slots:
            lines.append("")
            lines.extend(
                format_day_visual_schedule(
                    "🗓", "Завтра", dtek.get("date_tomorrow"), tomorrow_slots, now_hour=None
                )
            )
    return lines


def _port_toggle_label(title: str, state_val: Any) -> str:
    if state_val == 1:
        return f"🟢 {title}: ВКЛ (выкл?)"
    if state_val == 0:
        return f"⭕ {title}: ВЫКЛ (вкл?)"
    return f"🔌 {title}: вкл/выкл"


def _ac_timer_label(title: str, off_at: Any, now_ts: float) -> str:
    if off_at is not None:
        try:
            exp = float(off_at)
            if exp > now_ts:
                until_s = datetime.fromtimestamp(exp, KYIV_TZ).strftime("%H:%M")
                return f"⏱ Таймер розеток {title}: выкл в {until_s} (отмена)"
        except (TypeError, ValueError):
            pass
    return f"⏱ Таймер 120 минут для розеток {title}"


def build_alert_miniapp_keyboard(cfg: Config) -> dict[str, Any] | None:
    miniapp_url = getattr(cfg, "telegram_miniapp_url", "") or ""
    if not miniapp_url:
        return None
    return {
        "inline_keyboard": [
            [{"text": "🎛 Пульт", "url": miniapp_url}],
        ]
    }


def build_richie_button_label(
    state: dict[str, Any] | None = None,
    now_ts: float | None = None,
) -> str:
    """Format the pinned dashboard button label for Richie's daily feeding timer."""
    cur_ts = float(now_ts) if now_ts is not None else time.time()
    today_str = datetime.fromtimestamp(cur_ts, KYIV_TZ).strftime("%Y-%m-%d")
    raw = state.get("richie") if isinstance(state, dict) else None
    if not isinstance(raw, dict) or raw.get("date") != today_str:
        return "🐶 Покормил Ричи (0/3)"

    try:
        count = max(0, min(3, int(raw.get("count") or 0)))
    except (TypeError, ValueError):
        count = 0

    if count >= 3:
        return "🐶 Ричи сыт (3/3)"

    next_raw = raw.get("next_remind_at")
    if next_raw is not None:
        try:
            next_at = float(next_raw)
            if next_at > cur_ts:
                hhmm = datetime.fromtimestamp(next_at, KYIV_TZ).strftime("%H:%M")
                if raw.get("remind_kind") == "snooze":
                    return f"🐶 Ричи {count}/3 · напомню в {hhmm}"
                return f"🐶 Ричи {count}/3 · след. в {hhmm}"
        except (TypeError, ValueError):
            pass

    if count > 0 and not bool(raw.get("breakfast_before_noon")):
        return f"🐶 Покормил Ричи ({count}/3 · без таймера)"
    if count > 0 and raw.get("active_remind_msg_id"):
        return f"🐶 Ричи ждёт еду ({count}/3)"
    return f"🐶 Покормил Ричи ({count}/3)"


def build_dashboard_keyboard(
    cfg: Config,
    state: dict[str, Any] | None = None,
    now_ts: float | None = None,
) -> dict[str, Any]:
    cur_ts = float(now_ts) if now_ts is not None else time.time()
    richie_row = [{"text": build_richie_button_label(state, cur_ts), "callback_data": "cb:richie_panel"}]
    miniapp_url = getattr(cfg, "telegram_miniapp_url", "") or ""
    if miniapp_url:
        return {
            "inline_keyboard": [
                [{"text": "🎛 Открыть пульт", "url": miniapp_url}],
                [
                    {"text": "🔄 Обновить", "callback_data": "cb:refresh_stations"},
                    {"text": "📅 График ДТЭК", "callback_data": "cb:refresh_dtek"},
                ],
                richie_row,
            ]
        }
    st = state if isinstance(state, dict) else {}
    rows: list[list[dict[str, str]]] = [
        [
            {"text": "🔄 Обновить заряд" if cfg.mode == "HYBRID" else "🔄 Обновить статус", "callback_data": "cb:refresh_stations"},
            {"text": "📅 Свежий график ДТЭК", "callback_data": "cb:refresh_dtek"},
        ]
    ]
    if cfg.oukitel_active:
        ouk_st = st.get("oukitel") if isinstance(st.get("oukitel"), dict) else {}
        ouk_ac = ouk_st.get("ac_enabled")
        ouk_dc = ouk_st.get("dc_enabled")
        ouk_lim = ouk_st.get("ac_chg_limit")
        ouk_night = bool(ouk_st.get("night_ac_off"))
        ouk_timer = ouk_st.get("ac_timer_off_at")
        rows.append([{"text": _port_toggle_label("Розетки Oukitel", ouk_ac), "callback_data": "cb:ouk_ac_ask"}])
        rows.append([{"text": _ac_timer_label("Oukitel", ouk_timer, cur_ts), "callback_data": "cb:ouk_ac_timer"}])
        rows.append([{"text": _port_toggle_label("USB / 12В Oukitel", ouk_dc), "callback_data": "cb:ouk_dc_ask"}])
        rows.append([
            {"text": ("✓ " if ouk_lim == 25 else "") + "🌙 Заряд 25%", "callback_data": "cb:ouk_chg_25"},
            {"text": ("✓ " if ouk_lim == 60 else "") + "⚖️ Заряд 60%", "callback_data": "cb:ouk_chg_60"},
            {"text": ("✓ " if ouk_lim == 100 else "") + "⚡ Заряд 100%", "callback_data": "cb:ouk_chg_100"},
        ])
        rows.append([{
            "text": "✅ Ночь Oukitel (220В выкл 00–09): ВКЛ" if ouk_night else "🌙 Ночь Oukitel (220В выкл 00–09): ВЫКЛ",
            "callback_data": "cb:ouk_night_ac",
        }])
    if cfg.ecoflow_active:
        eco_st = st.get("ecoflow") if isinstance(st.get("ecoflow"), dict) else {}
        eco_ctrl = eco_st.get("auto_ctrl") if isinstance(eco_st.get("auto_ctrl"), dict) else {}
        eco_ac = eco_ctrl.get("ac_enabled")
        eco_watts = eco_ctrl.get("ac_chg_watts")
        eco_night = bool(eco_ctrl.get("night_ac_off"))
        eco_timer = eco_ctrl.get("ac_timer_off_at")
        rows.append([{"text": _port_toggle_label("Розетки EcoFlow", eco_ac), "callback_data": "cb:ef_ac_ask"}])
        rows.append([{"text": _ac_timer_label("EcoFlow", eco_timer, cur_ts), "callback_data": "cb:ef_ac_timer"}])
        rows.append([
            {"text": ("✓ " if eco_watts == cfg.ecoflow_quiet_watts else "") + f"🌙 EF {cfg.ecoflow_quiet_watts}Вт", "callback_data": "cb:ef_quiet"},
            {"text": ("✓ " if eco_watts == 500 else "") + "⚖️ EF 500Вт", "callback_data": "cb:ef_med"},
            {"text": ("✓ " if eco_watts == cfg.ecoflow_turbo_watts else "") + f"⚡ EF {cfg.ecoflow_turbo_watts}Вт", "callback_data": "cb:ef_turbo"},
        ])
        rows.append([{
            "text": "✅ Ночь EcoFlow (220В выкл 00–09): ВКЛ" if eco_night else "🌙 Ночь EcoFlow (220В выкл 00–09): ВЫКЛ",
            "callback_data": "cb:ef_night_ac",
        }])
    if cfg.has_auto_control:
        eco_mode = bool(st.get("economy_mode"))
        paused = bool(st.get("auto_control_paused"))
        rows.append([
            {
                "text": "✅ Экономия (заряд 23–06): ВКЛ" if eco_mode else "💸 Экономия (заряд 23–06): ВЫКЛ",
                "callback_data": "cb:toggle_economy",
            }
        ])
        rows.append([
            {
                "text": "⏸ Авто-режим: НА ПАУЗЕ" if paused else "🤖 Авто-режим: ВКЛ",
                "callback_data": "cb:toggle_auto",
            }
        ])
    rows.append(richie_row)
    return {"inline_keyboard": rows}


def _parse_slot_dt_kyiv(date_str: str, hhmm: str) -> datetime | None:
    try:
        base_date = datetime.strptime(date_str, "%Y-%m-%d").date()
        if hhmm == "24:00":
            return datetime.combine(base_date + timedelta(days=1), datetime.min.time(), tzinfo=KYIV_TZ)
        h, m = map(int, hhmm.split(":"))
        return datetime(base_date.year, base_date.month, base_date.day, h, m, tzinfo=KYIV_TZ)
    except Exception:
        return None


def format_dtek_countdown(dtek: dict[str, Any] | None, now_kyiv: datetime) -> str:
    if not isinstance(dtek, dict):
        return ""
    today_str = dtek.get("date_today") or now_kyiv.strftime("%Y-%m-%d")
    tmrw_str = dtek.get("date_tomorrow") or (now_kyiv + timedelta(days=1)).strftime("%Y-%m-%d")
    next_start: tuple[datetime, str, bool] | None = None

    for d_str, key in ((today_str, "schedule_today"), (tmrw_str, "schedule_tomorrow")):
        is_tmrw = d_str == tmrw_str
        for slot in dtek.get(key) or []:
            s_str = slot.get("start")
            e_str = slot.get("end")
            if not s_str or not e_str:
                continue
            s_dt = _parse_slot_dt_kyiv(d_str, s_str)
            e_dt = _parse_slot_dt_kyiv(d_str, e_str)
            if not s_dt or not e_dt:
                continue
            if e_dt <= s_dt:
                e_dt += timedelta(days=1)
            if s_dt <= now_kyiv < e_dt:
                rem = max(1, int(round((e_dt - now_kyiv).total_seconds() / 60.0)))
                return f"⏳ <b>Включение по графику:</b> через ~{format_duration_minutes(rem)} (в {e_str})"
            if s_dt > now_kyiv and (next_start is None or s_dt < next_start[0]):
                next_start = (s_dt, s_str, is_tmrw)

    if next_start is not None:
        rem = max(1, int(round((next_start[0] - now_kyiv).total_seconds() / 60.0)))
        when_lbl = f"завтра в {next_start[1]}" if next_start[2] else f"в {next_start[1]}"
        return f"⏳ <b>До отключения по графику:</b> {format_duration_minutes(rem)} ({when_lbl})"
    return ""


def _format_control_status_lines(state: dict[str, Any] | None, now_kyiv: datetime) -> list[str]:
    if not isinstance(state, dict):
        return []
    now_ts = now_kyiv.timestamp()
    lines: list[str] = []
    if state.get("auto_control_paused"):
        lines.append("⏸ <b>Авто-режим на паузе</b>")
    if state.get("economy_mode"):
        in_night = now_kyiv.hour >= 23 or now_kyiv.hour < 6
        phase = "ночная зарядка" if in_night else "днём зарядка на паузе"
        lines.append(f"💸 <b>Режим экономии:</b> {phase}")

    night_stations: list[str] = []
    if (state.get("oukitel") or {}).get("night_ac_off"):
        night_stations.append("Oukitel")
    if ((state.get("ecoflow") or {}).get("auto_ctrl") or {}).get("night_ac_off"):
        night_stations.append("EcoFlow")
    if night_stations:
        lines.append(f"🌙 <b>Ночное откл. розеток:</b> {', '.join(night_stations)}")

    for label, raw_exp in (
        ("Oukitel", (state.get("oukitel") or {}).get("ac_timer_off_at")),
        ("EcoFlow", ((state.get("ecoflow") or {}).get("auto_ctrl") or {}).get("ac_timer_off_at")),
    ):
        if raw_exp is not None:
            try:
                exp_f = float(raw_exp)
                if exp_f > now_ts:
                    u_str = datetime.fromtimestamp(exp_f, KYIV_TZ).strftime("%H:%M")
                    lines.append(f"⏱ <b>Таймер розеток {label}:</b> выкл в {u_str}")
            except (TypeError, ValueError):
                pass

    override = state.get("manual_override")
    if isinstance(override, dict) and override.get("expires_at") is not None:
        try:
            exp_ts = float(override["expires_at"])
            if exp_ts > now_ts:
                until_str = datetime.fromtimestamp(exp_ts, KYIV_TZ).strftime("%H:%M")
                watts = override.get("watts")
                pct = override.get("pct")
                suffix = f" ({watts} Вт)" if watts else (f" ({pct}%)" if pct is not None else "")
                lines.append(f"🖐 <b>Ручная зарядка до {until_str}</b>{suffix}")
        except (TypeError, ValueError):
            pass

    stats = state.get("stats")
    if isinstance(stats, dict):
        t_cnt = int(stats.get("outages_count") or 0)
        t_min = int(stats.get("outage_minutes") or 0)
        eff_started = state.get("effective_outage_started_ts")
        if state.get("effective_grid_status") == "off" and eff_started:
            try:
                t_min += max(0, int(round((now_ts - float(eff_started)) / 60.0)))
            except (TypeError, ValueError):
                pass
        else:
            for st_key in ("ecoflow", "oukitel"):
                s_obj = state.get(st_key) or {}
                if s_obj.get("grid_status") == "off" and s_obj.get("outage_started_ts"):
                    try:
                        t_min += max(0, int(round((now_ts - float(s_obj["outage_started_ts"])) / 60.0)))
                        break
                    except (TypeError, ValueError):
                        pass
        y_cnt = int(stats.get("yesterday_count") or 0)
        y_min = int(stats.get("yesterday_minutes") or 0)
        stat_lines: list[str] = []
        if t_cnt > 0 or t_min > 0:
            stat_lines.append(f"• Сегодня — <b>{t_cnt} {_plural_raz(t_cnt)}</b> ({format_duration_minutes(t_min)})")
        elif stats.get("date") and (y_cnt > 0 or y_min > 0):
            stat_lines.append("• Сегодня — без отключений")
        if y_cnt > 0 or y_min > 0:
            stat_lines.append(f"• Вчера — <b>{y_cnt} {_plural_raz(y_cnt)}</b> ({format_duration_minutes(y_min)})")
        if stat_lines:
            lines.append("📊 <b>Фактически отключали:</b>")
            lines.extend(stat_lines)

    return lines


def build_pinned_dashboard(
    mode: str,
    dtek: dict[str, Any] | None,
    eco: dict[str, Any] | None,
    now_kyiv: datetime | None = None,
    voltage_anomaly: bool = False,
    state: dict[str, Any] | None = None,
    ouk: dict[str, Any] | None = None,
) -> str:
    now = now_kyiv or datetime.now(KYIV_TZ)
    dtek_status = (dtek or {}).get("status", "dtek_unavailable")
    suppress_off = is_dtek_off_suppressed(state, dtek, now)
    eff_grid = resolve_effective_grid(mode, dtek, eco, ouk, suppress_dtek_off=suppress_off)

    if mode == "HYBRID" and eff_grid in ("on", "off"):
        if eff_grid == "off":
            header = "🔴 <b>Света нет</b>"
        elif voltage_anomaly:
            header = "⚡ <b>Свет есть (опасное напряжение!)</b>"
        elif dtek_status == "emergency":
            header = "⚠️ <b>Экстренные отключения (пока со светом)</b>"
        else:
            header = "🟢 <b>Свет есть</b>"
    else:
        if dtek_status == "emergency":
            header = "⚠️ <b>Экстренное / аварийное отключение</b>"
        elif dtek_status in ("stabilization", "planned", "outage"):
            header = "🔴 <b>Света нет (по данным ДТЭК)</b>"
        elif dtek_status == "on":
            header = "🟢 <b>Свет есть (по данным ДТЭК)</b>"
        else:
            header = "🟡 <b>Сайт ДТЭК временно недоступен</b>"

    lines = [header]
    countdown = format_dtek_countdown(dtek, now)
    if countdown:
        lines.append(countdown)
    lines.append("")
    lines.extend(format_dtek_block(dtek, include_schedule=True, now_kyiv=now, compact_on_header=True))

    if dtek and not dtek.get("schedule_tomorrow") and dtek_status != "dtek_unavailable":
        lines.append("")
        lines.append("🗓 <b>Завтра:</b> график ещё не опубликовали")

    station_lines = (
        _format_station_lines(
            eco, ouk, include_voltage=False, effective_grid=eff_grid, dtek=dtek, now_kyiv=now
        )
        if mode == "HYBRID"
        else []
    )
    if station_lines:
        lines.append("")
        lines.append("⚡ <b>Станции</b>")
        lines.append("<blockquote>" + "\n\n".join(station_lines) + "</blockquote>")

    ctrl_lines = _format_control_status_lines(state, now)
    if ctrl_lines:
        lines.append("")
        lines.extend(ctrl_lines)

    lines.append("")
    lines.append(f"🕒 <i>Обновлено: {now.strftime('%d.%m в %H:%M')}</i>")
    return "\n".join(lines)


def determine_chat_title(
    mode: str,
    dtek: dict[str, Any] | None,
    eco: dict[str, Any] | None,
    voltage_anomaly: bool = False,
    ouk: dict[str, Any] | None = None,
    suppress_dtek_off: bool = False,
) -> tuple[str, str, int | None, bool]:
    """
    Returns (target_title, status_key, soc, is_dynamic_soc_phase).
    """
    dtek_status = (dtek or {}).get("status", "dtek_unavailable")
    primary = _pick_primary_station(eco, ouk)
    eff_grid = resolve_effective_grid(mode, dtek, eco, ouk, suppress_dtek_off=suppress_dtek_off)
    active_stations = [s for s in (eco, ouk) if s]
    all_offline = bool(active_stations) and all(s.get("grid_status") == "offline" for s in active_stations)

    if mode == "HYBRID" and primary and (all_offline or eff_grid in ("on", "off")):
        soc = primary.get("soc")
        if eco and ouk and not (eco.get("grid_status") == "offline" and ouk.get("grid_status") == "offline"):
            eco_soc_s = f"{eco['soc']}%" if eco.get("soc") is not None else "?%"
            ouk_soc_s = f"{ouk['soc']}%" if ouk.get("soc") is not None else "?%"
            soc_str = f"{eco_soc_s}/{ouk_soc_s}"
        else:
            soc_str = f"{soc}%" if soc is not None else "?%"

        dynamic_soc = any(
            s.get("grid_status") == "off"
            or eff_grid == "off"
            or (s.get("grid_status") == "on" and (s.get("watts_in") or 0) > 5)
            for s in active_stations
        )

        if all_offline:
            return f"📡 Нет связи | {soc_str}", "offline", soc, False
        if eff_grid == "on" and voltage_anomaly:
            return f"⚡ Напряжение! | {soc_str}", "voltage", soc, dynamic_soc
        if dtek_status == "emergency" and eff_grid == "on":
            return f"⚠️ Авария | {soc_str}", "emergency", soc, dynamic_soc
        if eff_grid == "off":
            return f"🔴 Свет | {soc_str}", "off", soc, True
        return f"🟢 Свет | {soc_str}", "on", soc, dynamic_soc

    if dtek_status == "emergency":
        return "⚠️ Экстренные (ДТЭК)", "emergency", None, False
    if dtek_status in ("stabilization", "planned", "outage"):
        return "🔴 Нет света (ДТЭК)", "off", None, False
    if dtek_status == "on":
        return "🟢 Свет (ДТЭК)", "on", None, False
    return "🟡 ДТЭК недоступен", "unavailable", None, False


def build_pre_outage_warning(
    slot: dict[str, str],
    dtek: dict[str, Any],
    eco: dict[str, Any] | None,
    ouk: dict[str, Any] | None = None,
) -> str:
    hrs = calculate_hours_off(dtek.get("schedule_today"))
    lines = [
        "⚠️ <b>Скоро плановое отключение (~30 мин)</b>",
        f"🕒 Слот: <b>{slot['start']} – {slot['end']}</b> (свет вернётся ~{slot['end']})",
    ]
    if dtek.get("schedule_today"):
        dur_t = format_duration_minutes(_calculate_minutes_off(dtek["schedule_today"]))
        lines.append(f"📅 <b>Сегодня:</b> {format_slots(dtek['schedule_today'])} ({dur_t})")
    st_lines = _format_station_lines(eco, ouk)
    if st_lines:
        lines.append("")
        lines.extend(st_lines)

    tips: list[str] = []
    for label, st in (("EcoFlow", eco), ("Oukitel", ouk)):
        if not st or st.get("grid_status") == "offline":
            continue
        soc = st.get("soc")
        if soc is not None and int(soc) < 80:
            tips.append(f"💡 Заряд {label} ({soc}%) ниже 80% — можно ускорить зарядку кнопкой ниже.")
        if st.get("ac_enabled") == 0:
            tips.append(f"🔌 Розетки 220В на {label} сейчас выключены.")
    if tips:
        lines.extend(["", *tips])
    return "\n".join(lines)


def build_pre_outage_keyboard(
    cfg: Config,
    eco: dict[str, Any] | None,
    ouk: dict[str, Any] | None = None,
) -> dict[str, Any]:
    rows: list[list[dict[str, str]]] = []
    if cfg.oukitel_active and cfg.oukitel_auto_control and ouk and ouk.get("grid_status") != "offline":
        soc = ouk.get("soc")
        if (soc is None or int(soc) < 95) and ouk.get("ac_chg_limit") != 100:
            rows.append([{"text": "⚡ Дозарядить Oukitel 100%", "callback_data": "cb:ouk_chg_100"}])
        if ouk.get("ac_enabled") == 0:
            rows.append([{"text": "🔌 Включить розетки Oukitel", "callback_data": "cb:ouk_ac_ask"}])
    if cfg.ecoflow_active and cfg.ecoflow_auto_control and eco and eco.get("grid_status") != "offline":
        soc = eco.get("soc")
        if soc is None or int(soc) < 95:
            rows.append([{"text": "⚡ EcoFlow: Быстро 800Вт", "callback_data": "cb:ef_turbo"}])
        if eco.get("ac_enabled") == 0:
            rows.append([{"text": "🔌 Включить розетки EcoFlow", "callback_data": "cb:ef_ac_ask"}])
    rows.append([{"text": "🔄 Обновить заряд", "callback_data": "cb:refresh_stations"}])
    return {"inline_keyboard": rows}


def build_overheat_message(station: dict[str, Any], station_name: str = "OUKITEL") -> str:
    tc = station.get("temp_c", "?")
    lines = [
        f"🔥 <b>Перегрев {station_name} — {tc}°C!</b>",
        "Проверьте охлаждение и свободный доступ воздуха вокруг станции.",
        "⚙️ Мощность зарядки автоматически снижается для защиты батареи.",
    ]
    line = format_oukitel_line(station) if station_name == "OUKITEL" else format_ecoflow_line(station)
    if line:
        lines.extend(["", line])
    return "\n".join(lines)


def build_outage_canceled_message(
    slot: dict[str, str],
    dtek: dict[str, Any],
    eco: dict[str, Any] | None,
    ouk: dict[str, Any] | None = None,
    now_kyiv: datetime | None = None,
) -> str:
    now = now_kyiv or datetime.now(KYIV_TZ)
    tmrw_slots = dtek.get("schedule_tomorrow") or []
    next_tmrw = tmrw_slots[0].get("start") if tmrw_slots else None
    lines = [
        f"✅ <b>Отключение в {slot['start']} отменено</b>",
        "💡 По данным ДТЭК отключения не будет.",
        "",
        *format_day_visual_schedule(
            "📅",
            "Сегодня",
            dtek.get("date_today"),
            dtek.get("schedule_today") or [],
            now_hour=now.hour,
            now_minute=now.minute,
            next_tomorrow_start=next_tmrw,
        ),
    ]
    st_lines = _format_station_lines(eco, ouk)
    if st_lines:
        lines.append("")
        lines.extend(st_lines)
    return "\n".join(lines)


def build_outage_rescheduled_message(
    old_slot: dict[str, str],
    new_slot: dict[str, str],
    dtek: dict[str, Any],
    eco: dict[str, Any] | None,
    ouk: dict[str, Any] | None = None,
    now_kyiv: datetime | None = None,
) -> str:
    now = now_kyiv or datetime.now(KYIV_TZ)
    tmrw_slots = dtek.get("schedule_tomorrow") or []
    next_tmrw = tmrw_slots[0].get("start") if tmrw_slots else None
    lines = [
        "🔄 <b>Отключение перенесено</b>",
        f"🕒 Было: <b>{old_slot['start']}–{old_slot['end']}</b> → Стало: <b>{new_slot['start']}–{new_slot['end']}</b>",
        "",
        *format_day_visual_schedule(
            "📅",
            "Сегодня",
            dtek.get("date_today"),
            dtek.get("schedule_today") or [],
            now_hour=now.hour,
            now_minute=now.minute,
            next_tomorrow_start=next_tmrw,
        ),
    ]
    st_lines = _format_station_lines(eco, ouk)
    if st_lines:
        lines.append("")
        lines.extend(st_lines)
    return "\n".join(lines)


def build_grid_off_message(
    dtek: dict[str, Any] | None,
    eco: dict[str, Any] | None,
    ouk: dict[str, Any] | None = None,
) -> str:
    now = datetime.now(KYIV_TZ)
    lines = ["🔴 <b>Свет пропал</b>", ""]
    lines.extend(format_dtek_block(dtek, include_schedule=True, now_kyiv=now))
    st_lines = _format_station_lines(eco, ouk, effective_grid="off", dtek=dtek, now_kyiv=now)
    if st_lines:
        lines.append("")
        lines.extend(st_lines)
    return "\n".join(lines)


def build_grid_on_message(
    duration_minutes: int | None,
    dtek: dict[str, Any] | None,
    eco: dict[str, Any] | None,
    ouk: dict[str, Any] | None = None,
    now_kyiv: datetime | None = None,
) -> str:
    now = now_kyiv or datetime.now(KYIV_TZ)
    cur_min = now.hour * 60 + now.minute
    lines = ["🟢 <b>Свет появился</b>"]
    if duration_minutes is not None:
        lines.append(f"⏱ Света не было: <b>{format_duration_minutes(duration_minutes)}</b>")
    st_lines = _format_station_lines(eco, ouk)
    if st_lines:
        lines.append("")
        lines.extend(st_lines)
    if isinstance(dtek, dict) and dtek.get("status") != "dtek_unavailable":
        today_slots = dtek.get("schedule_today") or []
        rem_today = [
            s
            for s in today_slots
            if (_slot_hhmm_to_min(s.get("end", "")) or 0) > cur_min
        ]
        tmrw_slots = dtek.get("schedule_tomorrow") or []
        if rem_today:
            rem_dur = format_duration_minutes(_calculate_minutes_off(rem_today))
            lines.extend(["", f"📅 <b>Сегодня по графику ещё:</b> {format_slots(rem_today)} ({rem_dur})"])
        elif tmrw_slots:
            next_st = tmrw_slots[0].get("start", "")
            lines.extend([
                "",
                f"✨ <b>На сегодня отключений не планируется.</b> На завтра — в <b>{next_st}</b> ({format_slots(tmrw_slots)}).",
            ])
        elif today_slots or dtek.get("date_today"):
            lines.extend(["", "✨ <b>На сегодня отключений не планируется.</b>"])
    return "\n".join(lines)


def build_low_soc_message(
    station: dict[str, Any],
    critical: bool,
    station_name: str = "EcoFlow",
) -> str:
    soc = station.get("soc", "?")
    min_dsg = station.get("min_dsg_soc", 20)
    header = (
        f"🚨 <b>Критический заряд {station_name} — {soc}%</b>"
        if critical
        else f"🟡 <b>Низкий заряд {station_name} — {soc}%</b>"
    )
    lines = [header]
    if station_name == "EcoFlow" or "min_dsg_soc" in station:
        lines.append(f"⚙️ Защитный порог разряда: {min_dsg}%")
    line = format_oukitel_line(station) if station_name == "OUKITEL" else format_ecoflow_line(station)
    if line:
        lines.extend(["", line])
    return "\n".join(lines)


def build_voltage_alert_message(vol_v: float, freq_hz: float | None, restored: bool, eco: dict[str, Any]) -> str:
    freq_str = f" · {freq_hz:.1f} Гц" if freq_hz is not None else ""
    if restored:
        header = f"✅ <b>Напряжение в сети в норме: {vol_v:.0f} В</b>"
    else:
        header = f"⚡ <b>Опасное напряжение в сети: {vol_v:.0f} В</b>"
    lines = [header + freq_str]
    eco_line = format_ecoflow_line(eco)
    if eco_line:
        lines.append(eco_line)
    return "\n".join(lines)


def build_offline_message(
    is_offline: bool,
    eco: dict[str, Any] | None = None,
    dtek: dict[str, Any] | None = None,
    ouk: dict[str, Any] | None = None,
    station_name: str = "EcoFlow",
) -> str:
    if is_offline:
        return "\n".join([
            f"📡 <b>{station_name} не в сети (10+ мин)</b>",
            "Возможно, пропал интернет у провайдера или станция разрядилась/выключена.",
        ])
    lines = [f"📡 <b>{station_name} снова в сети</b>"]
    lines.extend(_format_station_lines(eco, ouk))
    if dtek and dtek.get("status"):
        lines.append(f"⚡ <b>ДТЭК:</b> {status_to_ru(dtek['status'])}")
    return "\n".join(lines)


def build_dtek_change_message(
    dtek: dict[str, Any],
    eco: dict[str, Any] | None,
    prev_status: str | None,
    old_today_slots: list[dict[str, str]] | None = None,
    ouk: dict[str, Any] | None = None,
    now_kyiv: datetime | None = None,
) -> str:
    now = now_kyiv or datetime.now(KYIV_TZ)
    status = dtek.get("status", "")
    if status == "emergency" and prev_status != "emergency":
        header = "🚨 <b>ДТЭК: экстренное отключение света</b>"
    elif status == "on" and prev_status and prev_status != "on":
        header = "✅ <b>ДТЭК: свет по графику / отключение завершено</b>"
    elif status != prev_status and status != "on":
        header = f"🔴 <b>ДТЭК: {status_to_ru(status).lower()}</b>"
    elif status != prev_status:
        header = f"📢 <b>ДТЭК: {status_to_ru(status).lower()}</b>"
    else:
        header = "📅 <b>ДТЭК: обновился график отключений</b>"

    lines = [header]
    countdown = format_dtek_countdown(dtek, now)
    if countdown:
        lines.append(countdown)
    lines.append("")
    lines.extend(format_dtek_block(dtek, include_schedule=True, now_kyiv=now))

    new_today_slots = dtek.get("schedule_today") or []
    if old_today_slots is not None and old_today_slots != new_today_slots:
        diff_lines = compute_schedule_diff(old_today_slots, new_today_slots)
        if diff_lines:
            lines.extend(["", *diff_lines])
        old_min = _calculate_minutes_off(old_today_slots)
        new_min = _calculate_minutes_off(new_today_slots)
        if old_min != new_min:
            lines.append(
                f"⏱ <b>Всего без света сегодня:</b> {format_duration_minutes(new_min)} (было {format_duration_minutes(old_min)})"
            )
        else:
            lines.append(f"⏱ <b>Всего без света сегодня:</b> {format_duration_minutes(new_min)}")

    st_lines = _format_station_lines(eco, ouk)
    if st_lines:
        lines.append("")
        lines.extend(st_lines)
    return "\n".join(lines)


def build_tomorrow_schedule_message(dtek: dict[str, Any]) -> str:
    slots = dtek.get("schedule_tomorrow") or []
    queue_ru = translate_dtek_text(dtek.get("queue"))
    queue_str = f" ({queue_ru})" if queue_ru else ""
    return "\n".join([
        f"🗓 <b>График на завтра{queue_str}</b>",
        "",
        *format_day_visual_schedule("🗓", "Завтра", dtek.get("date_tomorrow"), slots, now_hour=None),
    ])


def build_router_reserve_message(soc: int) -> str:
    return "\n".join([
        "🛡 <b>Резерв для Wi-Fi роутера</b>",
        f"Заряд EcoFlow снизился до <b>{int(soc)}%</b> — розетки 220В отключены автоматически, чтобы сохранить домашний интернет ещё на ~15–20 часов.",
    ])


def build_stations_recharged_message(
    eco: dict[str, Any] | None,
    ouk: dict[str, Any] | None = None,
) -> str:
    parts: list[str] = []
    if eco and eco.get("soc") is not None:
        parts.append(f"EcoFlow — <b>{int(eco['soc'])}%</b>")
    if ouk and ouk.get("soc") is not None:
        parts.append(f"OUKITEL — <b>{int(ouk['soc'])}%</b>")
    joined = " · ".join(parts) if parts else "100%"
    return "\n".join([
        "🔋 <b>Станции полностью зарядились</b>",
        f"{joined} — готовы к следующему отключению.",
    ])


def build_group_changed_message(prev_group: str, new_group: str) -> str:
    return "\n".join([
        "🔄 <b>ДТЭК изменил очередь (группу) дома</b>",
        f"Была: <b>{prev_group}</b> → Стала: <b>{new_group}</b>",
    ])


def build_tg_channel_alert_message(alert: dict[str, Any]) -> str:
    return "\n".join([
        "📣 <b>Срочное сообщение канала ДТЭК (Одесса)</b>",
        alert["summary_ru"],
        f"🔗 <a href=\"{alert['url']}\">Открыть пост в @dtek_ua</a>",
    ])


def build_force_report_message(
    mode: str,
    dtek: dict[str, Any] | None,
    eco: dict[str, Any] | None,
    ouk: dict[str, Any] | None = None,
) -> str:
    lines = ["📊 <b>Сводка по свету (Одесса)</b>"]
    lines.extend(format_dtek_block(dtek, include_schedule=True))
    if mode == "HYBRID":
        lines.extend(_format_station_lines(eco, ouk, include_voltage=True))
    return "\n".join(lines)


def send_telegram_message(
    cfg: Config,
    html_text: str,
    reply_to_message_id: int | None = None,
    disable_notification: bool | None = None,
    reply_markup: dict[str, Any] | None = None,
) -> int | None:
    if not cfg.telegram_bot_token or not cfg.telegram_chat_id:
        raise RuntimeError("Telegram credentials are missing")

    url = f"https://api.telegram.org/bot{cfg.telegram_bot_token}/sendMessage"
    silent = is_quiet_hours() if disable_notification is None else disable_notification
    payload: dict[str, Any] = {
        "chat_id": cfg.telegram_chat_id,
        "text": html_text,
        "parse_mode": "HTML",
        "disable_notification": silent,
        "disable_web_page_preview": True,
    }
    if reply_to_message_id is not None:
        payload["reply_to_message_id"] = int(reply_to_message_id)
        payload["allow_sending_without_reply"] = True
    if reply_markup is not None:
        payload["reply_markup"] = reply_markup

    try:
        resp = requests.post(url, json=payload, timeout=15)
        data = resp.json() if resp.content else {}
        if resp.status_code == 400 and isinstance(data.get("parameters"), dict) and data["parameters"].get("migrate_to_chat_id"):
            payload["chat_id"] = str(data["parameters"]["migrate_to_chat_id"])
            resp = requests.post(url, json=payload, timeout=15)
            data = resp.json() if resp.content else {}
        if not resp.ok or not data.get("ok"):
            desc = redact_text(str(data.get("description") or f"HTTP {resp.status_code}"), cfg)
            raise RuntimeError(f"Telegram API error ({data.get('error_code', resp.status_code)}): {desc}")
        return (data.get("result") or {}).get("message_id")
    except Exception as exc:
        raise RuntimeError(f"Failed to send Telegram message: {redact_text(str(exc), cfg)}")


def _safe_delete_telegram_message(cfg: Config, message_id: int | None) -> bool:
    if message_id is None or not cfg.telegram_bot_token or not cfg.telegram_chat_id:
        return False
    url = f"https://api.telegram.org/bot{cfg.telegram_bot_token}/deleteMessage"
    try:
        resp = requests.post(
            url,
            json={"chat_id": cfg.telegram_chat_id, "message_id": int(message_id)},
            timeout=10,
        )
        data = resp.json() if getattr(resp, "content", None) else {}
        if not getattr(resp, "ok", True) or (isinstance(data, dict) and data.get("ok") is False):
            desc = redact_text(str((data or {}).get("description") or f"HTTP {resp.status_code}"), cfg)
            print(f"WARN: deleteMessage({message_id}) skipped: {desc}")
            return False
        return True
    except Exception as exc:
        print(f"WARN: deleteMessage({message_id}) error: {redact_text(str(exc), cfg)}")
        return False


def run_with_service_cleanup(cfg: Config, actions: list[dict[str, Any]]) -> dict[str, Any]:
    """Execute profile/pin actions directly without sending noisy '.' beacons to notification trays."""
    if not actions:
        return {"ran": False, "expected_count": 0, "deleted": []}

    expected_count = 0
    for act in actions:
        if bool(act["run"]()):
            expected_count += 1

    return {
        "ran": True,
        "expected_count": expected_count,
        "m1": None,
        "m2": None,
        "deleted": [],
    }


def _try_edit_or_send_dashboard(
    cfg: Config,
    pinned_message_id: int | None,
    dashboard_html: str,
    reply_markup: dict[str, Any] | None = None,
) -> tuple[int | None, str, dict[str, Any] | None]:
    """
    Edit existing pinned dashboard in-place, or send a new message and return a pin action
    (note becomes final status once pin action runs).
    """
    base = f"https://api.telegram.org/bot{cfg.telegram_bot_token}"
    if pinned_message_id is not None:
        try:
            edit_payload: dict[str, Any] = {
                "chat_id": cfg.telegram_chat_id,
                "message_id": int(pinned_message_id),
                "text": dashboard_html,
                "parse_mode": "HTML",
                "disable_web_page_preview": True,
            }
            if reply_markup is not None:
                edit_payload["reply_markup"] = reply_markup
            resp = requests.post(
                f"{base}/editMessageText",
                json=edit_payload,
                timeout=15,
            )
            data = resp.json() if resp.content else {}
            if data.get("ok"):
                return int(pinned_message_id), "edited", None
            desc = str(data.get("description") or "").lower()
            if "message is not modified" in desc:
                return int(pinned_message_id), "unchanged", None
            # If deleted/invalid, fall through to creating a new pinned message
        except Exception:
            return int(pinned_message_id), "edit_error", None

    try:
        new_id = send_telegram_message(
            cfg,
            dashboard_html,
            disable_notification=True,
            reply_markup=reply_markup,
        )
        if new_id is not None:
            result_box = {"note": "created_pin_failed"}

            def _do_pin() -> bool:
                try:
                    pin_resp = requests.post(
                        f"{base}/pinChatMessage",
                        json={
                            "chat_id": cfg.telegram_chat_id,
                            "message_id": int(new_id),
                            "disable_notification": True,
                        },
                        timeout=15,
                    )
                    pin_data = pin_resp.json() if pin_resp.content else {}
                    if pin_data.get("ok"):
                        result_box["note"] = "pinned_new"
                        return True
                    result_box["note"] = "created_no_pin_rights"
                    return False
                except Exception:
                    result_box["note"] = "created_pin_failed"
                    return False

            return int(new_id), "pending_pin", {"type": "pinChatMessage", "run": _do_pin, "result_box": result_box}
    except Exception:
        pass
    return pinned_message_id, "dashboard_failed", None


def update_pinned_dashboard(
    cfg: Config,
    pinned_message_id: int | None,
    dashboard_html: str,
    reply_markup: dict[str, Any] | None = None,
) -> tuple[int | None, str]:
    """
    Edit existing pinned dashboard or create & pin a new silent message (cleaning service notices).
    Returns (pinned_message_id, status_note).
    """
    new_id, note, pin_act = _try_edit_or_send_dashboard(
        cfg, pinned_message_id, dashboard_html, reply_markup=reply_markup
    )
    if pin_act is not None:
        run_with_service_cleanup(cfg, [pin_act])
        note = pin_act["result_box"]["note"]
    return new_id, note


def _extract_dual_title_socs(title: str | None) -> tuple[int | None, int | None] | None:
    if not title or not isinstance(title, str) or "|" not in title:
        return None
    tail = title.rsplit("|", 1)[-1].strip()
    if "/" not in tail:
        return None
    parts = [p.strip().rstrip("%") for p in tail.split("/", 1)]
    if len(parts) != 2:
        return None
    out: list[int | None] = []
    for p in parts:
        if p == "?":
            out.append(None)
        elif p.isdigit():
            out.append(int(p))
        else:
            return None
    return (out[0], out[1])


def _prepare_chat_title_action(
    cfg: Config,
    state: dict[str, Any],
    mode: str,
    dtek: dict[str, Any] | None,
    eco: dict[str, Any] | None,
    voltage_anomaly: bool = False,
    ouk: dict[str, Any] | None = None,
) -> tuple[str, dict[str, Any] | None]:
    suppress_off = is_dtek_off_suppressed(state, dtek)
    new_title, status_key, soc, _dynamic_soc = determine_chat_title(
        mode, dtek, eco, voltage_anomaly, ouk=ouk, suppress_dtek_off=suppress_off
    )
    last_title = state.get("last_chat_title")
    last_status = state.get("last_title_status")
    last_soc = state.get("last_title_soc")

    if new_title == last_title:
        return "unchanged", None

    status_changed = status_key != last_status
    format_changed = False
    if isinstance(last_title, str):
        last_head = last_title.split("|", 1)[0].strip()
        new_head = new_title.split("|", 1)[0].strip()
        if last_head != new_head or ("|" in last_title) != ("|" in new_title):
            format_changed = True

    prev_pair = _extract_dual_title_socs(last_title)
    cur_pair = _extract_dual_title_socs(new_title)
    if last_title is not None and (prev_pair is None) != (cur_pair is None):
        format_changed = True

    soc_shifted = False
    if prev_pair and cur_pair:
        for prev_v, cur_v in zip(prev_pair, cur_pair):
            if cur_v is not None and (
                prev_v is None
                or abs(cur_v - prev_v) >= 5
                or (cur_v == 100 and prev_v != 100)
            ):
                soc_shifted = True
                break
    elif soc is not None:
        if (
            last_soc is None
            or abs(int(soc) - int(last_soc)) >= 5
            or (int(soc) == 100 and int(last_soc) != 100)
        ):
            soc_shifted = True

    if last_title is not None and not status_changed and not format_changed and not soc_shifted:
        return "throttled", None

    result_box = {"note": "title_error"}
    url = f"https://api.telegram.org/bot{cfg.telegram_bot_token}/setChatTitle"

    def _do_title() -> bool:
        try:
            resp = requests.post(
                url,
                json={"chat_id": cfg.telegram_chat_id, "title": new_title},
                timeout=15,
            )
            data = resp.json() if resp.content else {}
            if data.get("ok"):
                state["last_chat_title"] = new_title
                state["last_title_status"] = status_key
                state["last_title_soc"] = soc
                result_box["note"] = "updated"
                return True
            code = data.get("error_code")
            desc = redact_text(str(data.get("description") or f"HTTP {resp.status_code}"), cfg)
            print(f"WARN: setChatTitle failed ({code}): {desc}")
            if code in (400, 403):
                result_box["note"] = "no_rights"
            elif code == 429:
                result_box["note"] = "rate_limited"
            else:
                result_box["note"] = f"err_{code}"
            return False
        except Exception as exc:
            print(f"WARN: setChatTitle error: {redact_text(str(exc), cfg)}")
            result_box["note"] = "title_error"
            return False

    return "pending_title", {"type": "setChatTitle", "run": _do_title, "result_box": result_box}


def update_chat_title(
    cfg: Config,
    state: dict[str, Any],
    mode: str,
    dtek: dict[str, Any] | None,
    eco: dict[str, Any] | None,
    voltage_anomaly: bool = False,
    ouk: dict[str, Any] | None = None,
) -> str:
    """
    Safely update Telegram group title when status changes or SOC shifts >= 5% (cleaning service notices).
    Returns anonymized status note.
    """
    note, act = _prepare_chat_title_action(cfg, state, mode, dtek, eco, voltage_anomaly, ouk=ouk)
    if act is not None:
        run_with_service_cleanup(cfg, [act])
        return act["result_box"]["note"]
    return note


def unpin_telegram_message(cfg: Config, message_id: int | None) -> None:
    if not message_id or not cfg.telegram_bot_token or not cfg.telegram_chat_id:
        return
    try:
        requests.post(
            f"https://api.telegram.org/bot{cfg.telegram_bot_token}/unpinChatMessage",
            json={"chat_id": cfg.telegram_chat_id, "message_id": int(message_id)},
            timeout=10,
        )
    except Exception:
        pass


def sync_dashboard_and_title(
    cfg: Config,
    state: dict[str, Any],
    mode: str,
    dtek: dict[str, Any] | None,
    eco: dict[str, Any] | None,
    dashboard_html: str,
    reply_markup: dict[str, Any] | None = None,
    voltage_anomaly: bool = False,
    ouk: dict[str, Any] | None = None,
    force_repin_morning: bool = False,
) -> tuple[int | None, str, str]:
    """Update pinned dashboard in-place cleanly (or rotate pin for morning briefing); only touch chat title if AUTO_CHAT_TITLE=true."""
    existing_pin = state.get("pinned_message_id")
    if force_repin_morning and existing_pin:
        unpin_telegram_message(cfg, existing_pin)
        existing_pin = None
    new_pinned_id, dash_note, pin_act = _try_edit_or_send_dashboard(
        cfg,
        existing_pin,
        dashboard_html,
        reply_markup=reply_markup,
    )
    if getattr(cfg, "auto_chat_title", False):
        title_note, title_act = _prepare_chat_title_action(
            cfg, state, mode, dtek, eco, voltage_anomaly, ouk=ouk
        )
    else:
        title_note, title_act = "disabled", None
    actions = [a for a in (pin_act, title_act) if a is not None]
    if actions:
        run_with_service_cleanup(cfg, actions)
        if pin_act is not None:
            dash_note = pin_act["result_box"]["note"]
        if title_act is not None:
            title_note = title_act["result_box"]["note"]
    state["pinned_message_id"] = new_pinned_id
    return new_pinned_id, dash_note, title_note
