import os
import subprocess
import sys
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo
import requests
from playwright.sync_api import sync_playwright

from config import Config

DTEK_URL = "https://www.dtek-oem.com.ua/ua/shutdowns"
MIRROR_URL = "https://raw.githubusercontent.com/Baskerville42/outage-data-ua/main/data/odesa.json"
KYIV_TZ = ZoneInfo("Europe/Kyiv")

OFF_FULL = {"no", "maybe"}
OFF_FIRST_HALF = {"first", "mfirst"}
OFF_SECOND_HALF = {"second", "msecond"}


def hours_dict_to_slots(hours_map: dict[str, str], date_str: str) -> list[dict[str, str]]:
    """
    Convert DTEK 1..24 hour map (supporting 'yes', 'no', 'first', 'second',
    'maybe', 'mfirst', 'msecond') into merged half-hour outage slots.
    """
    if not isinstance(hours_map, dict):
        return []

    half_off = [False] * 48
    for h_idx in range(1, 25):
        val = str(hours_map.get(str(h_idx), "yes")).strip().lower()
        base = (h_idx - 1) * 2
        if val in OFF_FULL:
            half_off[base] = True
            half_off[base + 1] = True
        elif val in OFF_FIRST_HALF:
            half_off[base] = True
        elif val in OFF_SECOND_HALF:
            half_off[base + 1] = True

    def _fmt_bucket(idx: int) -> str:
        total_min = idx * 30
        hh, mm = divmod(total_min, 60)
        return f"{hh:02d}:{mm:02d}"

    slots: list[dict[str, str]] = []
    start_idx: int | None = None
    for idx, is_off in enumerate(half_off):
        if is_off and start_idx is None:
            start_idx = idx
        elif not is_off and start_idx is not None:
            s = _fmt_bucket(start_idx)
            e = _fmt_bucket(idx)
            slots.append({"start": s, "end": e, "slot_id": f"{date_str}_{s}-{e}"})
            start_idx = None

    if start_idx is not None:
        s = _fmt_bucket(start_idx)
        e = _fmt_bucket(48)
        slots.append({"start": s, "end": e, "slot_id": f"{date_str}_{s}-{e}"})

    return slots


def calculate_hours_off(slots: list[dict[str, str]] | None) -> float:
    """Calculate total hours without power from half-hour slots."""
    if not slots:
        return 0.0
    total_minutes = 0
    for s in slots:
        try:
            sh, sm = map(int, s["start"].split(":"))
            eh, em = map(int, s["end"].split(":"))
            diff = (eh * 60 + em) - (sh * 60 + sm)
            if diff > 0:
                total_minutes += diff
        except Exception:
            continue
    return round(total_minutes / 60.0, 1)


def _find_house_entry(homes_data: dict[str, Any], target_house: str) -> dict[str, Any] | None:
    if not isinstance(homes_data, dict):
        return None
    if target_house in homes_data:
        return homes_data[target_house]

    norm_target = target_house.strip().replace("\\", "/").lower()
    for key, val in homes_data.items():
        norm_key = str(key).strip().replace("\\", "/").lower()
        if norm_key == norm_target:
            return val
    return None


def _find_active_slot(slots: list[dict[str, str]], now_kyiv: datetime) -> dict[str, str] | None:
    now_hhmm = now_kyiv.strftime("%H:%M")
    for slot in slots:
        if slot["start"] <= now_hhmm < slot["end"]:
            return slot
    return None


def _classify_outage(
    house_entry: dict[str, Any] | None,
    active_slot: dict[str, str] | None,
    queue_label: str,
) -> tuple[str, str, str, str]:
    if house_entry:
        sub_type = str(house_entry.get("sub_type") or "").strip()
        o_type = str(house_entry.get("type") or "").strip()
        start_date = str(house_entry.get("start_date") or "").strip()
        end_date = str(house_entry.get("end_date") or "").strip()

        if sub_type or o_type:
            low = sub_type.lower()
            if "екстре" in low or "аварійн" in low:
                status = "emergency"
            elif o_type == "1" or "планов" in low or "ремонт" in low:
                status = "planned"
            elif "стабілізац" in low:
                status = "stabilization"
            else:
                status = "outage"

            reason = sub_type or ("Планові ремонтні роботи" if o_type == "1" else "Відключення електроенергії")
            return status, reason, start_date, end_date

    if active_slot is not None:
        label = f" ({queue_label})" if queue_label else ""
        return (
            "stabilization",
            f"Стабілізаційне відключення за графіком{label}",
            active_slot["start"],
            active_slot["end"],
        )

    return "on", "", "", ""


def _extract_schedules_from_fact(
    fact_data: dict[str, Any],
    gpv_key: str,
    now_kyiv: datetime,
) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    today_str = now_kyiv.strftime("%Y-%m-%d")
    tomorrow_str = (now_kyiv + timedelta(days=1)).strftime("%Y-%m-%d")
    schedule_today: list[dict[str, str]] = []
    schedule_tomorrow: list[dict[str, str]] = []

    if not gpv_key or not isinstance(fact_data, dict):
        return schedule_today, schedule_tomorrow

    for day_ts_str, groups in fact_data.items():
        try:
            day_dt = datetime.fromtimestamp(int(day_ts_str), KYIV_TZ)
            day_date_str = day_dt.strftime("%Y-%m-%d")
        except Exception:
            continue
        if not isinstance(groups, dict) or gpv_key not in groups:
            continue
        slots = hours_dict_to_slots(groups[gpv_key], day_date_str)
        if day_date_str == today_str:
            schedule_today = slots
        elif day_date_str == tomorrow_str:
            schedule_tomorrow = slots

    return schedule_today, schedule_tomorrow


def _normalize_group_num(gpv_key: str) -> str:
    s = str(gpv_key or "").strip()
    if s.upper().startswith("GPV"):
        return s[3:]
    return s


def fetch_mirror_status(gpv_key: str | None) -> dict[str, Any] | None:
    """
    Secondary fallback: fetch community-mirrored Odesa DTEK schedule JSON
    when official dtek-oem.com.ua is unavailable and group key is known.
    """
    if not gpv_key:
        return None
    norm_gpv = gpv_key if str(gpv_key).upper().startswith("GPV") else f"GPV{gpv_key}"
    try:
        resp = requests.get(MIRROR_URL, timeout=12)
        if not resp.ok:
            return None
        data = resp.json()
        fact = data.get("fact") or {}
        fact_data = fact.get("data") or {}
        if not fact_data:
            return None

        now_kyiv = datetime.now(KYIV_TZ)
        today_str = now_kyiv.strftime("%Y-%m-%d")
        tomorrow_str = (now_kyiv + timedelta(days=1)).strftime("%Y-%m-%d")

        schedule_today, schedule_tomorrow = _extract_schedules_from_fact(fact_data, norm_gpv, now_kyiv)
        if not schedule_today and str(now_kyiv.strftime("%Y-%m-%d")) not in {
            datetime.fromtimestamp(int(k), KYIV_TZ).strftime("%Y-%m-%d")
            for k in fact_data.keys()
            if str(k).isdigit()
        }:
            return None

        group_num = _normalize_group_num(norm_gpv)
        queue_label = f"Черга {group_num}" if group_num else norm_gpv
        active_slot = _find_active_slot(schedule_today, now_kyiv)
        status, reason_ua, start_time, end_time = _classify_outage(None, active_slot, queue_label)

        return {
            "status": status,
            "reason_ua": reason_ua,
            "start_time": start_time,
            "end_time": end_time,
            "queue": queue_label,
            "gpv_key": norm_gpv,
            "group_num": group_num,
            "fact_update": str(fact.get("update") or fact.get("updateFact") or ""),
            "date_today": today_str,
            "date_tomorrow": tomorrow_str,
            "schedule_today": schedule_today,
            "schedule_tomorrow": schedule_tomorrow,
            "hours_off_today": calculate_hours_off(schedule_today),
            "hours_off_tomorrow": calculate_hours_off(schedule_tomorrow),
            "source": "mirror",
            "is_cached_fallback": False,
        }
    except Exception:
        return None


def _ensure_playwright_chromium() -> None:
    """Lazily install Playwright Chromium + OS deps in GitHub Actions only when DTEK scraping is needed."""
    if os.getenv("GITHUB_ACTIONS") != "true":
        return
    marker = "/tmp/.pw_chromium_ready"
    if os.path.exists(marker):
        return
    try:
        subprocess.run(
            [sys.executable, "-m", "playwright", "install", "--with-deps", "chromium"],
            check=False,
            timeout=180,
        )
        with open(marker, "w", encoding="utf-8") as f:
            f.write("ok")
    except Exception:
        pass


def fetch_dtek_status(cfg: Config, fallback_gpv_key: str | None = None) -> dict[str, Any]:
    """
    Query live DTEK Odesa page via Playwright and return anonymized status + schedule.
    Falls back to community Odesa mirror if official site is unavailable and queue is known.
    Never includes address/street/house in return dict or exceptions.
    """
    try:
        _ensure_playwright_chromium()
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                args=[
                    "--disable-blink-features=AutomationControlled",
                    "--no-sandbox",
                    "--disable-dev-shm-usage",
                ],
            )
            context = browser.new_context(
                locale="uk-UA",
                timezone_id="Europe/Kyiv",
                viewport={"width": 1280, "height": 720},
            )
            context.add_init_script(
                "Object.defineProperty(navigator, 'webdriver', {get: () => undefined});"
            )
            page = context.new_page()

            def _route_filter(route: Any) -> None:
                url = route.request.url
                rtype = route.request.resource_type
                if rtype in ("image", "media", "font") or any(
                    domain in url
                    for domain in (
                        "googletagmanager",
                        "google-analytics",
                        "doubleclick",
                        "googleadservices",
                        "hotjar",
                        "facebook",
                    )
                ):
                    route.abort()
                else:
                    route.continue_()

            page.route("**/*", _route_filter)
            page.goto(DTEK_URL, wait_until="load", timeout=45000)
            page.wait_for_function(
                "() => typeof DisconSchedule !== 'undefined' && DisconSchedule.fact && DisconSchedule.fact.data",
                timeout=30000,
            )

            ajax_res = page.evaluate(
                """async ({city, street}) => {
                    const csrfMeta = document.querySelector('meta[name="csrf-token"]');
                    const csrf = csrfMeta ? csrfMeta.content : '';
                    const params = new URLSearchParams();
                    params.append('method', 'getHomeNum');
                    params.append('data[0][name]', 'city');
                    params.append('data[0][value]', city);
                    params.append('data[1][name]', 'street');
                    params.append('data[1][value]', street);
                    params.append('data[2][name]', 'updateFact');
                    params.append('data[2][value]', (DisconSchedule.fact && DisconSchedule.fact.update) ? DisconSchedule.fact.update : '');

                    const resp = await fetch('/ua/ajax', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                            'X-Requested-With': 'XMLHttpRequest',
                            'X-CSRF-Token': csrf
                        },
                        body: params.toString()
                    });
                    if (!resp.ok) {
                        return { ok: false, httpStatus: resp.status };
                    }
                    const json = await resp.json();
                    return {
                        ok: true,
                        ajax: json,
                        fact: DisconSchedule.fact,
                        schNames: (DisconSchedule.preset && DisconSchedule.preset.sch_names) ? DisconSchedule.preset.sch_names : {}
                    };
                }""",
                {"city": cfg.dtek_city, "street": cfg.dtek_street},
            )
            browser.close()

        if ajax_res and ajax_res.get("ok"):
            ajax_payload = ajax_res.get("ajax") or {}
            if ajax_payload.get("result"):
                homes_data = ajax_payload.get("data") or {}
                house_entry = _find_house_entry(homes_data, cfg.dtek_house)
                if house_entry:
                    fact = ajax_res.get("fact") or {}
                    fact_data = fact.get("data") or {}
                    sch_names = ajax_res.get("schNames") or {}

                    reasons = house_entry.get("sub_type_reason") or []
                    gpv_key = str(reasons[0]) if reasons else ""
                    group_num = _normalize_group_num(gpv_key)
                    queue_label = str(sch_names.get(gpv_key) or gpv_key or "")

                    now_kyiv = datetime.now(KYIV_TZ)
                    today_str = now_kyiv.strftime("%Y-%m-%d")
                    tomorrow_str = (now_kyiv + timedelta(days=1)).strftime("%Y-%m-%d")

                    schedule_today, schedule_tomorrow = _extract_schedules_from_fact(
                        fact_data, gpv_key, now_kyiv
                    )
                    active_slot = _find_active_slot(schedule_today, now_kyiv)
                    status, reason_ua, start_time, end_time = _classify_outage(
                        house_entry,
                        active_slot,
                        queue_label,
                    )

                    if "екстре" in reason_ua.lower() and "без застосування графіку" in reason_ua.lower():
                        schedule_today = []
                        schedule_tomorrow = []

                    return {
                        "status": status,
                        "reason_ua": reason_ua,
                        "start_time": start_time,
                        "end_time": end_time,
                        "queue": queue_label,
                        "gpv_key": gpv_key,
                        "group_num": group_num,
                        "fact_update": str(fact.get("update") or ""),
                        "date_today": today_str,
                        "date_tomorrow": tomorrow_str,
                        "schedule_today": schedule_today,
                        "schedule_tomorrow": schedule_tomorrow,
                        "hours_off_today": calculate_hours_off(schedule_today),
                        "hours_off_tomorrow": calculate_hours_off(schedule_tomorrow),
                        "source": "dtek",
                        "is_cached_fallback": False,
                    }
    except Exception:
        pass

    mirror_res = fetch_mirror_status(fallback_gpv_key)
    if mirror_res is not None:
        return mirror_res

    return {"status": "dtek_unavailable", "source": "none"}
