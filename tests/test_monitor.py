import json
import pathlib
import sys
import unittest
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

from config import Config
from dtek_parser import calculate_hours_off, hours_dict_to_slots
from dtek_tg_monitor import is_odesa_alert_post, parse_dtek_tg_posts
from ecoflow_client import _hmac_sha256, _pick_numeric, flatten_params, parse_ecoflow_quota
from ecoflow_controller import apply_ecoflow_actions, is_manual_override_active, plan_ecoflow_actions
from main import _is_slot_boundary_due, _rollover_daily_stats, main as run_main, should_notify_dtek_change
from notifier import (
    build_alert_miniapp_keyboard,
    build_dashboard_keyboard,
    build_overheat_message,
    build_pinned_dashboard,
    build_pre_outage_keyboard,
    build_pre_outage_warning,
    compute_schedule_diff,
    determine_chat_title,
    format_day_visual_schedule,
    format_dtek_countdown,
    is_quiet_hours,
    resolve_effective_grid,
    run_with_service_cleanup,
    sync_dashboard_and_title,
    translate_dtek_text,
    update_chat_title,
)
from unittest.mock import MagicMock, patch
from oukitel_client import (
    OukitelClient,
    aes_128_cbc_encrypt,
    apply_oukitel_actions,
    calculate_login_signature,
    encrypt_oukitel_password,
    has_valid_oukitel_token,
    parse_oukitel_telemetry,
    resolve_oukitel_wake_max_age_sec,
)
from state_store import StateStore, _merge_defaults, merge_worker_flags

KYIV_TZ = ZoneInfo("Europe/Kyiv")


class TestMonitor(unittest.TestCase):
    def test_half_hour_slots_and_hours_sum(self) -> None:
        hours_map = {str(h): "yes" for h in range(1, 25)}
        hours_map["7"] = "no"       # 06:00-07:00
        hours_map["8"] = "first"    # 07:00-07:30 -> merges to 06:00-07:30
        hours_map["13"] = "second"  # 12:30-13:00
        hours_map["14"] = "no"      # 13:00-14:00 -> merges to 12:30-14:00
        slots = hours_dict_to_slots(hours_map, "2026-12-02")
        self.assertEqual(
            [(s["start"], s["end"]) for s in slots],
            [("06:00", "07:30"), ("12:30", "14:00")],
        )
        self.assertEqual(calculate_hours_off(slots), 3.0)

    def test_schedule_diff(self) -> None:
        old = [{"start": "06:00", "end": "08:30"}, {"start": "15:00", "end": "18:00"}]
        new = [{"start": "06:00", "end": "08:30"}, {"start": "16:00", "end": "19:00"}]
        diff = compute_schedule_diff(old, new)
        self.assertTrue(any("15:00–18:00" in line for line in diff))
        self.assertTrue(any("16:00–19:00" in line for line in diff))

    def test_dtek_tg_channel_parsing_and_filter(self) -> None:
        html = """
        <div class="tgme_widget_message" data-post="dtek_ua/4918">
          <div class="tgme_widget_message_text">Київ: запроваджені екстрені відключення</div>
        </div>
        <div class="tgme_widget_message" data-post="dtek_ua/4921">
          <div class="tgme_widget_message_text">Одеса та Одеська область: за командою Укренерго запроваджені екстрені відключення, графіки не діють.</div>
        </div>
        """
        posts = parse_dtek_tg_posts(html)
        self.assertEqual(len(posts), 2)
        self.assertFalse(is_odesa_alert_post(posts[0]["text"]))
        self.assertTrue(is_odesa_alert_post(posts[1]["text"]))

    def test_ecoflow_mv_and_controller_safety(self) -> None:
        flat = flatten_params({
            "inv": {"acInVol": 228500, "acInFreq": 500, "slowChgWatts": 250},
            "pd": {"soc": 60, "wattsInSum": 0, "wattsOutSum": 55},
            "bms_emsStatus": {"minDsgSoc": 20, "maxChgSoc": 85},
        })
        self.assertEqual(_pick_numeric(flat, ["inv.acInVol"], "acInVol"), 228500.0)

        cfg = Config(
            telegram_bot_token="t",
            telegram_chat_id="-1",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="",
            gist_token="",
            ecoflow_access_key="ak",
            ecoflow_secret_key="sk",
            ecoflow_sn="sn",
            ecoflow_auto_control=True,
            ecoflow_survival_ac_off=True,
        )
        now = datetime(2026, 12, 2, 14, 0, tzinfo=KYIV_TZ)
        slots = [{
            "start_dt": datetime(2026, 12, 2, 15, 0, tzinfo=KYIV_TZ),
            "end_dt": datetime(2026, 12, 2, 18, 0, tzinfo=KYIV_TZ),
        }]
        eco = {
            "grid_status": "on",
            "soc": 60,
            "min_dsg_soc": 20,
            "max_chg_soc": 85,
            "slow_chg_watts": 250,
            "ac_enabled": 1,
        }
        actions = plan_ecoflow_actions(cfg, eco, slots, now, {})
        kinds = {a["kind"]: a["state_val"] for a in actions}
        self.assertEqual(kinds.get("max_chg_soc"), 100)
        self.assertEqual(kinds.get("ac_chg_watts"), 800)

        # Ensure zero DC-off logic exists in controller source
        ctrl_src = pathlib.Path(__file__).resolve().parent.parent.joinpath("ecoflow_controller.py").read_text(encoding="utf-8")
        self.assertNotIn("dcOutCfg", ctrl_src)
        self.assertNotIn("cfgDcOutSwitch", ctrl_src)

    def test_dashboard_title_quiet_hours_and_migration(self) -> None:
        self.assertTrue(is_quiet_hours(datetime(2026, 12, 2, 0, 0, tzinfo=KYIV_TZ)))
        self.assertTrue(is_quiet_hours(datetime(2026, 12, 2, 8, 59, tzinfo=KYIV_TZ)))
        self.assertFalse(is_quiet_hours(datetime(2026, 12, 2, 9, 0, tzinfo=KYIV_TZ)))
        self.assertIn("Очередь", translate_dtek_text("Стабілізаційне відключення (Черга 1.1)"))

        dtek = {
            "status": "on",
            "queue": "Черга 1.1",
            "schedule_today": [{"start": "15:00", "end": "18:00"}],
            "schedule_tomorrow": [],
        }
        eco = {"grid_status": "off", "soc": 74, "watts_out": 60, "remain_minutes": 300}
        title, key, soc, dyn = determine_chat_title("HYBRID", dtek, eco, False)
        self.assertEqual(title, "🔴 Света нет")
        self.assertEqual((key, soc, dyn), ("off", None, False))

        dash = build_pinned_dashboard("DTEK_ONLY", dtek, None, datetime(2026, 12, 2, 12, 0, tzinfo=KYIV_TZ))
        self.assertIn("3 ч", dash)
        self.assertNotIn("Станции", dash)
        self.assertNotIn("EcoFlow", dash)

        migrated = _merge_defaults({"warned_slot_ids": ["x"], "ecoflow": {"last_soc": 80}})
        self.assertIn("pinned_message_id", migrated)
        self.assertIn("auto_ctrl", migrated["ecoflow"])
        self.assertEqual(migrated["ecoflow"]["last_soc"], 80)

    def test_worker_sync_flags_keyboard_and_override(self) -> None:
        # HMAC parity with JS ecoflow.js vector
        self.assertEqual(
            _hmac_sha256("hello", "secret"),
            "88aab3ede8d3adf94d26ab90d3bafd4a2083070c3bcce9c014ee04a443847c0b",
        )

        # Keyboard in DTEK_ONLY vs HYBRID + auto-control
        cfg_dtek = Config(
            telegram_bot_token="t",
            telegram_chat_id="-1",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="",
            gist_token="",
            ecoflow_access_key="",
            ecoflow_secret_key="",
            ecoflow_sn="",
        )
        kb_dtek = build_dashboard_keyboard(cfg_dtek, {})
        self.assertEqual(len(kb_dtek["inline_keyboard"]), 2)
        self.assertEqual(kb_dtek["inline_keyboard"][0][0]["callback_data"], "cb:refresh_stations")
        self.assertEqual(kb_dtek["inline_keyboard"][1][0]["callback_data"], "cb:richie_panel")

        cfg_eco = Config(
            telegram_bot_token="t",
            telegram_chat_id="-1",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="",
            gist_token="",
            ecoflow_access_key="ak",
            ecoflow_secret_key="sk",
            ecoflow_sn="sn",
            ecoflow_auto_control=True,
        )
        kb_eco = build_dashboard_keyboard(cfg_eco, {"auto_control_paused": True})
        self.assertEqual(len(kb_eco["inline_keyboard"]), 8)
        self.assertEqual(kb_eco["inline_keyboard"][1][0]["callback_data"], "cb:ef_ac_ask")
        self.assertEqual(kb_eco["inline_keyboard"][2][0]["callback_data"], "cb:ef_ac_timer")
        self.assertIn("Таймер 120 минут для розеток", kb_eco["inline_keyboard"][2][0]["text"])
        self.assertEqual(
            [b["callback_data"] for b in kb_eco["inline_keyboard"][3]],
            ["cb:ef_quiet", "cb:ef_med", "cb:ef_turbo"],
        )
        self.assertEqual(kb_eco["inline_keyboard"][4][0]["callback_data"], "cb:ef_night_ac")
        self.assertEqual(kb_eco["inline_keyboard"][5][0]["callback_data"], "cb:toggle_economy")
        self.assertEqual(kb_eco["inline_keyboard"][6][0]["text"], "⏸ Авто-режим: НА ПАУЗЕ")
        self.assertEqual(kb_eco["inline_keyboard"][7][0]["callback_data"], "cb:richie_panel")

        # Minimalist pinned dashboard omits technical control banners and station SOC
        now = datetime(2026, 12, 2, 14, 0, tzinfo=KYIV_TZ)
        exp_ts = now.timestamp() + 3600
        dash = build_pinned_dashboard(
            "HYBRID",
            {"status": "on", "schedule_today": []},
            {"grid_status": "on", "soc": 80},
            now,
            state={
                "auto_control_paused": True,
                "manual_override": {"mode": "turbo", "watts": 800, "expires_at": exp_ts},
            },
        )
        self.assertIn("🟢 <b>Свет есть</b>", dash)
        self.assertNotIn("Авто-режим на паузе", dash)
        self.assertNotIn("Ручная зарядка", dash)
        self.assertNotIn("EcoFlow", dash)
        self.assertNotIn("80%", dash)

        # Auto-control pause & manual_override guards
        eco = {
            "grid_status": "on",
            "soc": 60,
            "min_dsg_soc": 20,
            "max_chg_soc": 85,
            "slow_chg_watts": 250,
            "ac_enabled": 1,
        }
        slots = [{
            "start_dt": datetime(2026, 12, 2, 15, 0, tzinfo=KYIV_TZ),
            "end_dt": datetime(2026, 12, 2, 18, 0, tzinfo=KYIV_TZ),
        }]
        self.assertEqual(
            apply_ecoflow_actions(
                cfg_eco, eco, slots, now, {}, state={"auto_control_paused": True}, now_ts=now.timestamp()
            ),
            [],
        )
        self.assertTrue(
            is_manual_override_active({"manual_override": {"expires_at": exp_ts}}, now.timestamp())
        )
        self.assertFalse(
            is_manual_override_active({"manual_override": {"expires_at": now.timestamp() - 1}}, now.timestamp())
        )

        # StateStore merge preserves worker flags written mid-run and picks fresher OUKITEL token
        local = _merge_defaults({
            "auto_control_paused": False,
            "pinned_message_id": 10,
            "oukitel": {"token": "old_tok", "token_expires_at": 1700001000},
        })
        remote = {
            "auto_control_paused": True,
            "manual_override": {"mode": "quiet", "watts": 250, "expires_at": exp_ts},
            "last_manual_dtek_trigger": 1700000000,
            "oukitel": {"token": "tok123", "token_expires_at": 1700009999},
        }
        merged = merge_worker_flags(local, remote)
        self.assertTrue(merged["auto_control_paused"])
        self.assertEqual(merged["manual_override"]["watts"], 250)
        self.assertEqual(merged["last_manual_dtek_trigger"], 1700000000)
        self.assertEqual(merged["oukitel"]["token"], "tok123")
        self.assertEqual(merged["pinned_message_id"], 10)

        # If local token is newer than remote, keep local token
        local_newer = _merge_defaults({"oukitel": {"token": "fresh_local", "token_expires_at": 1800000000}})
        merged_keep = merge_worker_flags(local_newer, remote)
        self.assertEqual(merged_keep["oukitel"]["token"], "fresh_local")

        # StateStore.refresh_worker_flags fetches remote flags without clobbering local dtek_cache
        cfg_gist = Config(
            telegram_bot_token="t",
            telegram_chat_id="-1",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="gid",
            gist_token="gtok",
            ecoflow_access_key="",
            ecoflow_secret_key="",
            ecoflow_sn="",
        )
        store = StateStore(cfg_gist)
        local_fresh = _merge_defaults({"dtek_cache": {"status": "on"}, "auto_control_paused": False})
        with patch.object(store, "_try_fetch_remote_raw", return_value={"auto_control_paused": True}):
            refreshed = store.refresh_worker_flags(local_fresh)
        self.assertTrue(refreshed["auto_control_paused"])
        self.assertEqual(refreshed["dtek_cache"]["status"], "on")

    def test_oukitel_crypto_telemetry_token_reuse_and_dashboard(self) -> None:
        # NIST SP 800-38A F.2.1 AES-128-CBC first block test vector
        nist_key = bytes.fromhex("2b7e151628aed2a6abf7158809cf4f3c")
        nist_iv = bytes.fromhex("000102030405060708090a0b0c0d0e0f")
        nist_pt = bytes.fromhex("6bc1bee22e409f96e93d7e117393172a")
        ct = aes_128_cbc_encrypt(nist_pt, nist_key, nist_iv)
        self.assertEqual(ct[:16].hex(), "7649abac8119b246cee98e9b12e9197d")

        # Known password encryption + signature vector for JS parity
        pwd_b64 = encrypt_oukitel_password("TestPass123", "AbCdEfGh12345678")
        sig = calculate_login_signature("user@example.com", pwd_b64, "AbCdEfGh12345678")
        self.assertEqual(pwd_b64, "eZDpv9tsHf9E7UhmhQSDyw==")
        self.assertEqual(sig, "ec28cbfee34453a9b2da13a81d4668c58832aa32581a69426de33921a6e257bb")

        # Telemetry parsing for p11uve (grid on bypass, sentinel 5940 filtered)
        attr_on = {
            "deviceData": {"signalStrength": -62},
            "customizeTslInfo": [
                {"resourceCode": "battery_percentage", "dataType": "INT", "resourceValce": "99"},
                {"resourceCode": "total_input_power", "dataType": "INT", "resourceValce": "42"},
                {"resourceCode": "total_output_power", "dataType": "INT", "resourceValce": "42"},
                {"resourceCode": "remain_time", "dataType": "INT", "resourceValce": "5940"},
                {"resourceCode": "remain_charging_time", "dataType": "INT", "resourceValce": "5940"},
                {"resourceCode": "ac_switch", "dataType": "BOOL", "resourceValce": "true"},
                {"resourceCode": "ACvoltage_Switchover", "dataType": "ENUM", "resourceValce": "230"},
            ],
        }
        parsed_on = parse_oukitel_telemetry(attr_on, device_online=True, reused_token=True)
        self.assertEqual(parsed_on["grid_status"], "on")
        self.assertEqual(parsed_on["soc"], 99)
        self.assertEqual(parsed_on["ac_enabled"], 1)
        self.assertEqual(parsed_on["watts_in"], 42)
        self.assertEqual(parsed_on["watts_out"], 42)
        self.assertIsNone(parsed_on["ac_in_vol_v"])
        self.assertIsNone(parsed_on["remain_minutes"])
        self.assertTrue(parsed_on["reused_token"])

        # Grid off discharging
        attr_off = {
            "deviceData": {},
            "customizeTslInfo": [
                {"resourceCode": "battery_percentage", "dataType": "INT", "resourceValce": "74"},
                {"resourceCode": "total_input_power", "dataType": "INT", "resourceValce": "0"},
                {"resourceCode": "total_output_power", "dataType": "INT", "resourceValce": "45"},
                {"resourceCode": "remain_time", "dataType": "INT", "resourceValce": "620"},
                {"resourceCode": "ac_switch", "dataType": "BOOL", "resourceValce": "true"},
            ],
        }
        parsed_off = parse_oukitel_telemetry(attr_off, device_online=True)
        self.assertEqual(parsed_off["grid_status"], "off")
        self.assertEqual(parsed_off["remain_minutes"], 620)

        # Minimalist dashboard & chat title for OUKITEL-only HYBRID mode (no station telemetry in chat)
        now = datetime(2026, 12, 2, 14, 0, tzinfo=KYIV_TZ)
        dtek = {"status": "on", "schedule_today": [{"start": "15:00", "end": "18:00"}]}
        dash = build_pinned_dashboard("HYBRID", dtek, None, now, ouk=parsed_on)
        self.assertIn("🟢 <b>Свет есть</b>", dash)
        self.assertNotIn("OUKITEL:", dash)
        self.assertNotIn("99%", dash)
        self.assertNotIn("42 Вт", dash)

        title, key, soc, dyn = determine_chat_title("HYBRID", dtek, None, False, ouk=parsed_off)
        self.assertEqual(title, "🔴 Света нет")
        self.assertEqual((key, soc, dyn), ("off", None, False))

        # Dual station title stays minimalist without battery percentages
        eco_on = {"grid_status": "on", "soc": 85, "watts_in": 0, "watts_out": 20}
        dual_title, _, _, _ = determine_chat_title("HYBRID", dtek, eco_on, False, ouk=parsed_on)
        self.assertEqual(dual_title, "🟢 Свет есть")

        # Cached token reuse + 5032 re-login + auto_control guard
        cfg_ouk = Config(
            telegram_bot_token="t",
            telegram_chat_id="-1",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="",
            gist_token="",
            ecoflow_access_key="",
            ecoflow_secret_key="",
            ecoflow_sn="",
            oukitel_email="u@e.c",
            oukitel_password="pw",
            oukitel_region="EU",
            oukitel_auto_control=False,
        )
        future_exp = int(datetime.now().timestamp()) + 3600
        st = _merge_defaults({"oukitel": {"token": "cached_tok", "token_expires_at": future_exp}})
        self.assertTrue(has_valid_oukitel_token(st))

        calls: list[str] = []

        def fake_request(method, url, **kwargs):
            calls.append(f"{method} {url}")
            resp = MagicMock()
            resp.status_code = 200
            if "userDeviceList" in url:
                resp.json.return_value = {
                    "code": 200,
                    "data": {"list": [{"productKey": "p11uve", "deviceKey": "dk1", "onlineStatus": 1}]},
                }
            elif "getDeviceBusinessAttributes" in url:
                resp.json.return_value = {"code": 200, "data": attr_on}
            else:
                raise AssertionError(f"Unexpected call {url}")
            return resp

        with patch("oukitel_client.requests.request", side_effect=fake_request):
            client = OukitelClient(cfg_ouk, state=st)
            res = client.fetch_status()
        self.assertTrue(res["api_ok"])
        self.assertTrue(res["reused_token"])
        self.assertFalse(any("emailPwdLogin" in c for c in calls))

        # Guarded by OUKITEL_AUTO_CONTROL=false
        ctrl_blocked = client.set_ac_enabled(False)
        self.assertFalse(ctrl_blocked["ok"])
        self.assertIn("OUKITEL_AUTO_CONTROL=false", ctrl_blocked["error"])

        # Ensure zero DC/USB off commands in EcoFlow controller (home router runs on EcoFlow DC)
        eco_ctrl_src = pathlib.Path(__file__).resolve().parent.parent.joinpath("ecoflow_controller.py").read_text(encoding="utf-8")
        self.assertNotIn("dcOutCfg", eco_ctrl_src)
        self.assertNotIn("dc_switch", eco_ctrl_src)

        # Bypass mode at 99% SOC (ac_input=0, dc_input=0, total_input_power=38) MUST be grid_status="on"
        parsed_bypass = parse_oukitel_telemetry(
            {
                "deviceData": {},
                "customizeTslInfo": [
                    {"resourceCode": "battery_percentage", "dataType": "INT", "resourceValce": "99"},
                    {"resourceCode": "ac_input", "dataType": "INT", "resourceValce": "0"},
                    {"resourceCode": "dc_input", "dataType": "INT", "resourceValce": "0"},
                    {"resourceCode": "total_input_power", "dataType": "INT", "resourceValce": "38"},
                    {"resourceCode": "total_output_power", "dataType": "INT", "resourceValce": "38"},
                    {"resourceCode": "ac_switch", "dataType": "BOOL", "resourceValce": "true"},
                    {"resourceCode": "dc_switch", "dataType": "BOOL", "resourceValce": "false"},
                ],
            },
            device_online=True,
        )
        self.assertEqual(parsed_bypass["grid_status"], "on")
        self.assertEqual(parsed_bypass["dc_enabled"], 0)
        self.assertEqual(parsed_bypass["ac_enabled"], 1)

        # Solar-only DC input with active output stays grid_status="off"; 0W/0W idle is "unknown"
        parsed_solar = parse_oukitel_telemetry(
            {
                "deviceData": {},
                "customizeTslInfo": [
                    {"resourceCode": "battery_percentage", "dataType": "INT", "resourceValce": "80"},
                    {"resourceCode": "ac_input", "dataType": "INT", "resourceValce": "0"},
                    {"resourceCode": "dc_input", "dataType": "INT", "resourceValce": "38"},
                    {"resourceCode": "total_input_power", "dataType": "INT", "resourceValce": "38"},
                    {"resourceCode": "total_output_power", "dataType": "INT", "resourceValce": "25"},
                ],
            },
            device_online=True,
        )
        self.assertEqual(parsed_solar["grid_status"], "off")

        parsed_idle = parse_oukitel_telemetry(
            {
                "deviceData": {},
                "customizeTslInfo": [
                    {"resourceCode": "battery_percentage", "dataType": "INT", "resourceValce": "98"},
                    {"resourceCode": "ac_input", "dataType": "INT", "resourceValce": "0"},
                    {"resourceCode": "total_input_power", "dataType": "INT", "resourceValce": "0"},
                    {"resourceCode": "total_output_power", "dataType": "INT", "resourceValce": "0"},
                    {"resourceCode": "remain_time", "dataType": "INT", "resourceValce": "5940"},
                ],
            },
            device_online=True,
        )
        self.assertEqual(parsed_idle["grid_status"], "unknown")
        idle_title, idle_key, _, _ = determine_chat_title("HYBRID", dtek, None, False, ouk=parsed_idle)
        self.assertEqual((idle_title, idle_key), ("🟢 Свет есть", "on"))

        # String ac_switch ("false"/"0") when dataType is ENUM/TEXT must parse as 0 (OFF)
        parsed_str_off = parse_oukitel_telemetry(
            {
                "deviceData": {},
                "customizeTslInfo": [
                    {"resourceCode": "battery_percentage", "dataType": "INT", "resourceValce": "90"},
                    {"resourceCode": "total_input_power", "dataType": "INT", "resourceValce": "0"},
                    {"resourceCode": "ac_switch", "dataType": "ENUM", "resourceValce": "false"},
                ],
            },
            device_online=True,
        )
        self.assertEqual(parsed_str_off["ac_enabled"], 0)

        # 5032 re-login retry in fetch_status and set_ac_enabled (when OUKITEL_AUTO_CONTROL=true)
        cfg_ouk_ctrl = Config(
            telegram_bot_token="t",
            telegram_chat_id="-1",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="",
            gist_token="",
            ecoflow_access_key="",
            ecoflow_secret_key="",
            ecoflow_sn="",
            oukitel_email="u@e.c",
            oukitel_password="pw",
            oukitel_region="EU",
            oukitel_auto_control=True,
        )
        st_retry = _merge_defaults({"oukitel": {"token": "stale_tok", "token_expires_at": future_exp}})
        retry_calls: list[str] = []
        control_bodies: list[dict] = []
        list_attempt = 0

        def fake_retry_request(method, url, **kwargs):
            nonlocal list_attempt
            retry_calls.append(f"{method} {url}")
            resp = MagicMock()
            resp.status_code = 200
            if "userDeviceList" in url:
                list_attempt += 1
                if list_attempt == 1:
                    resp.json.return_value = {"code": 5032, "msg": "token expired"}
                else:
                    resp.json.return_value = {
                        "code": 200,
                        "data": {"list": [{"productKey": "p11uve", "productName": "P1000PLUS", "deviceKey": "dk1", "onlineStatus": 1}]},
                    }
            elif "emailPwdLogin" in url:
                resp.json.return_value = {
                    "code": 200,
                    "data": {"accessToken": {"token": "fresh_tok_py", "expirationTime": ""}},
                }
            elif "getDeviceBusinessAttributes" in url:
                resp.json.return_value = {"code": 200, "data": attr_on}
            elif "batchControlDevice" in url:
                control_bodies.append(kwargs.get("json", {}))
                resp.json.return_value = {"code": 200}
            else:
                raise AssertionError(f"Unexpected call {url}")
            return resp

        with patch("oukitel_client.requests.request", side_effect=fake_retry_request):
            client_retry = OukitelClient(cfg_ouk_ctrl, state=st_retry)
            res_retry = client_retry.fetch_status()
            self.assertTrue(res_retry["api_ok"])
            self.assertFalse(res_retry["reused_token"])
            self.assertEqual(res_retry["token"], "fresh_tok_py")
            self.assertGreater(res_retry["token_expires_at"], future_exp)

            ac_res = client_retry.set_ac_enabled(False)
            self.assertTrue(ac_res["ok"])
            self.assertEqual(ac_res["ac_enabled"], 0)
            self.assertEqual(control_bodies[0]["data"], '[{"ac_switch": false}]')

            chg_res = client_retry.set_ac_charging_limit(25)
            self.assertTrue(chg_res["ok"])
            self.assertEqual(chg_res["ac_chg_limit"], 25)
            self.assertEqual(control_bodies[1]["data"], '[{"ac_charging_limit": 25}]')

            dc_res = client_retry.set_dc_enabled(True)
            self.assertTrue(dc_res["ok"])
            self.assertEqual(dc_res["dc_enabled"], 1)
            self.assertEqual(control_bodies[2]["data"], '[{"dc_switch": true}]')

            # OUKITEL auto-charging rule: pre-outage (<90m, SOC<85%) sets 100%, night sets 25%
            now_day = datetime(2026, 12, 2, 14, 0, tzinfo=KYIV_TZ)
            slots_soon = [{"start_dt": datetime(2026, 12, 2, 15, 0, tzinfo=KYIV_TZ)}]
            ouk_state_auto = {}
            notes = apply_oukitel_actions(
                cfg_ouk_ctrl,
                {"api_ok": True, "grid_status": "on", "soc": 60, "ac_chg_limit": 25},
                slots_soon,
                now_day,
                ouk_state_auto,
                state={"auto_control_paused": False},
                now_ts=now_day.timestamp(),
            )
            self.assertEqual(ouk_state_auto["ac_chg_limit"], 100)
            self.assertTrue(any("100%" in n for n in notes))

        # Legacy chat title with SOC heals to minimalist title; subsequent SOC shifts do not rename chat
        title_state = {
            "last_chat_title": "🟢 Свет | 100%/50%",
            "last_title_status": "on",
            "last_title_soc": 100,
        }
        eco_flat = {"grid_status": "on", "soc": 100, "watts_in": 0}
        ouk_chg = {"grid_status": "on", "soc": 56, "watts_in": 300}
        with patch("notifier.requests.post") as mock_post:
            mock_post.return_value.json.return_value = {"ok": True}
            note = update_chat_title(cfg_ouk_ctrl, title_state, "HYBRID", dtek, eco_flat, False, ouk=ouk_chg)
            note_same = update_chat_title(
                cfg_ouk_ctrl, title_state, "HYBRID", dtek, eco_flat, False, ouk={"grid_status": "on", "soc": 80}
            )
        self.assertEqual(note, "updated")
        self.assertEqual(title_state["last_chat_title"], "🟢 Свет есть")
        self.assertEqual(note_same, "unchanged")

        # Dashboard keyboard renders clear Russian AC + USB/12V buttons for OUKITEL
        kb_ouk = build_dashboard_keyboard(cfg_ouk_ctrl, {"oukitel": {"ac_enabled": 1, "dc_enabled": 0, "ac_chg_limit": 60}})
        btn_texts = [b["text"] for row in kb_ouk["inline_keyboard"] for b in row]
        self.assertIn("🟢 Розетки Oukitel: ВКЛ (выкл?)", btn_texts)
        self.assertIn("⭕ USB / 12В Oukitel: ВЫКЛ (вкл?)", btn_texts)
        self.assertIn("✓ ⚖️ Заряд 60%", btn_texts)

    def test_service_message_beacon_cleanup_and_grouping(self) -> None:
        cfg = Config(
            telegram_bot_token="tok",
            telegram_chat_id="-100999",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="",
            gist_token="",
            ecoflow_access_key="",
            ecoflow_secret_key="",
            ecoflow_sn="",
        )

        # Zero '.' beacon spam + grouped dashboard/title update
        st = _merge_defaults({"pinned_message_id": None, "last_chat_title": None})
        calls_sync: list[str] = []
        sent_texts: list[str] = []
        id_gen = iter([400])

        def fake_sync_post(url, json=None, timeout=10):
            ep = url.rsplit("/", 1)[-1]
            calls_sync.append(ep)
            resp = MagicMock()
            resp.ok = True
            resp.status_code = 200
            if ep == "sendMessage":
                sent_texts.append((json or {}).get("text", ""))
                resp.json.return_value = {"ok": True, "result": {"message_id": next(id_gen)}}
            else:
                resp.json.return_value = {"ok": True, "result": True}
            return resp

        with patch("notifier.requests.post", side_effect=fake_sync_post):
            pid, dnote, tnote = sync_dashboard_and_title(
                cfg, st, "DTEK_ONLY", {"status": "on"}, None, "<b>dash</b>"
            )
        self.assertEqual((pid, dnote, tnote), (400, "pinned_new", "updated"))
        self.assertEqual(sent_texts, ["<b>dash</b>"])
        self.assertNotIn(".", sent_texts)

        # Next run when title unchanged and pinned_message_id exists: editMessageText only
        calls_sync.clear()
        with patch("notifier.requests.post", side_effect=fake_sync_post):
            pid2, dnote2, tnote2 = sync_dashboard_and_title(
                cfg, st, "DTEK_ONLY", {"status": "on"}, None, "<b>dash2</b>"
            )
        self.assertEqual((pid2, dnote2, tnote2), (400, "edited", "unchanged"))
        self.assertEqual(calls_sync, ["editMessageText"])

    def test_night_ac_off_economy_mode_and_midnight_dtek_dedup(self) -> None:
        # 1. Midnight DTEK rollover (Dec 2 -> Dec 3 matching schedule_tomorrow) must NOT emit change notice
        cache_dec2 = {
            "date_today": "2026-12-02",
            "status": "on",
            "schedule_today": [],
            "schedule_tomorrow": [{"start": "11:00", "end": "15:00", "slot_id": "2026-12-03_11:00-15:00"}],
        }
        fresh_dec3 = {
            "date_today": "2026-12-03",
            "status": "on",
            "schedule_today": [{"start": "11:00", "end": "15:00", "slot_id": "2026-12-03_11:00-15:00"}],
            "schedule_tomorrow": [],
        }
        notify_mid, _ = should_notify_dtek_change("HYBRID", cache_dec2, fresh_dec3, "sig1", "sig2")
        self.assertFalse(notify_mid)

        # Same-day status flip on->planned without slot changes in HYBRID must NOT spam
        fresh_planned = {
            "date_today": "2026-12-03",
            "status": "planned",
            "reason_ua": "Стабілізаційне відключення",
            "schedule_today": [{"start": "11:00", "end": "15:00"}],
        }
        notify_flip, _ = should_notify_dtek_change("HYBRID", fresh_dec3, fresh_planned, "sig2", "sig3")
        self.assertFalse(notify_flip)

        # Real slot addition same-day MUST notify
        fresh_changed = {
            "date_today": "2026-12-03",
            "status": "on",
            "schedule_today": [{"start": "11:00", "end": "15:00"}, {"start": "18:00", "end": "20:00"}],
        }
        notify_real, old_sl = should_notify_dtek_change("HYBRID", fresh_dec3, fresh_changed, "sig2", "sig4")
        self.assertTrue(notify_real)
        self.assertEqual(len(old_sl), 1)

        # 2. EcoFlow Night AC-off (00:00-09:00) & Economy (23:00-06:00, daytime emergency <60%)
        cfg_eco = Config(
            telegram_bot_token="t",
            telegram_chat_id="-1",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="",
            gist_token="",
            ecoflow_access_key="ak",
            ecoflow_secret_key="sk",
            ecoflow_sn="SN1",
            ecoflow_auto_control=True,
        )
        # Night AC off at 01:30 turns AC OFF, restores at 09:05
        auto_st = {"night_ac_off": True, "ac_enabled": 1}
        acts_night = plan_ecoflow_actions(
            cfg_eco,
            {"grid_status": "on", "soc": 80, "max_chg_soc": 85, "slow_chg_watts": 200, "ac_enabled": 1},
            [],
            datetime(2026, 12, 3, 1, 30, tzinfo=KYIV_TZ),
            auto_st,
            state={"economy_mode": True},
        )
        kinds_night = {a["kind"]: a["state_val"] for a in acts_night}
        self.assertEqual(kinds_night["ac_enabled"], 0)
        self.assertEqual(kinds_night["max_chg_soc"], 100)  # Economy 23-06 allows full charge

        # Daytime Economy at 14:00 with SOC 75% pauses charging (RIVER 2 Pro min maxChgSoc=50 + chgPauseFlag=1)
        auto_st["night_ac_auto_off"] = True
        acts_day_pause = plan_ecoflow_actions(
            cfg_eco,
            {"grid_status": "on", "soc": 75, "max_chg_soc": 100, "slow_chg_watts": 250, "ac_enabled": 0},
            [],
            datetime(2026, 12, 3, 14, 0, tzinfo=KYIV_TZ),
            auto_st,
            state={"economy_mode": True},
        )
        kinds_day = {a["kind"]: a["state_val"] for a in acts_day_pause}
        self.assertEqual(kinds_day["ac_enabled"], 1)  # Auto-restored at 09:00+
        self.assertEqual(kinds_day["max_chg_soc"], 50)
        chg_pause_act = next(a for a in acts_day_pause if a["kind"] == "ac_chg_watts")
        self.assertEqual(chg_pause_act["payload"]["moduleType"], 5)
        self.assertEqual(chg_pause_act["payload"]["params"]["chgPauseFlag"], 1)

        # Daytime Economy at 14:00 with SOC 50% < 60% & imminent outage -> emergency charge to 60% turbo
        acts_day_emerg = plan_ecoflow_actions(
            cfg_eco,
            {"grid_status": "on", "soc": 50, "max_chg_soc": 30, "slow_chg_watts": 250, "ac_enabled": 1},
            [{"start_dt": datetime(2026, 12, 3, 15, 0, tzinfo=KYIV_TZ), "end_dt": datetime(2026, 12, 3, 18, 0, tzinfo=KYIV_TZ)}],
            datetime(2026, 12, 3, 14, 0, tzinfo=KYIV_TZ),
            {"night_ac_off": False},
            state={"economy_mode": True},
        )
        kinds_em = {a["kind"]: a["state_val"] for a in acts_day_emerg}
        self.assertEqual(kinds_em["max_chg_soc"], 60)
        self.assertEqual(kinds_em["ac_chg_watts"], 800)

        # 3. OUKITEL Night AC-off (00-09) + Economy (23-06 with 0% daytime pause & <60% emergency)
        cfg_ouk = Config(
            telegram_bot_token="t",
            telegram_chat_id="-1",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="",
            gist_token="",
            ecoflow_access_key="",
            ecoflow_secret_key="",
            ecoflow_sn="",
            oukitel_email="u@e.c",
            oukitel_password="pw",
            oukitel_region="EU",
            oukitel_auto_control=True,
        )
        sent_ouk_ctrl: list[dict] = []

        def fake_ouk_ctrl(method, url, **kwargs):
            resp = MagicMock()
            resp.status_code = 200
            if "userDeviceList" in url:
                resp.json.return_value = {"code": 200, "data": {"list": [{"productKey": "p11uve", "deviceKey": "dk1", "onlineStatus": 1}]}}
            elif "batchControlDevice" in url:
                sent_ouk_ctrl.append(json.loads(kwargs["json"]["data"]))
                resp.json.return_value = {"code": 200}
            return resp

        future_exp = int(datetime.now().timestamp()) + 3600
        with patch("oukitel_client.requests.request", side_effect=fake_ouk_ctrl):
            # Daytime Economy (SOC 80%): pauses AC charging to 0%
            st_day = _merge_defaults({"economy_mode": True, "dtek_cache": {"status": "on"}, "oukitel": {"token": "tok", "token_expires_at": future_exp}})
            ouk_s1 = {"ac_chg_limit": 60}
            notes1 = apply_oukitel_actions(
                cfg_ouk,
                {"api_ok": True, "grid_status": "unknown", "soc": 80, "ac_chg_limit": 60, "ac_enabled": 1},
                [],
                datetime(2026, 12, 3, 13, 0, tzinfo=KYIV_TZ),
                ouk_s1,
                state=st_day,
            )
            self.assertEqual(sent_ouk_ctrl[-1], [{"ac_charging_limit": 0}])
            self.assertTrue(any("0%" in n for n in notes1))

            # Daytime Economy (SOC 45% < 60% + emergency DTEK): emergency charge 100%
            st_em = _merge_defaults({"economy_mode": True, "dtek_cache": {"status": "emergency"}, "oukitel": {"token": "tok", "token_expires_at": future_exp}})
            ouk_s2 = {"ac_chg_limit": 0}
            notes2 = apply_oukitel_actions(
                cfg_ouk,
                {"api_ok": True, "grid_status": "on", "soc": 45, "ac_chg_limit": 0, "ac_enabled": 1},
                [],
                datetime(2026, 12, 3, 13, 0, tzinfo=KYIV_TZ),
                ouk_s2,
                state=st_em,
            )
            self.assertEqual(sent_ouk_ctrl[-1], [{"ac_charging_limit": 100}])
            self.assertTrue(any("<60%" in n for n in notes2))

            # Night AC-off at 02:00 while on battery -> turns AC OFF, then 09:10 restores AC ON
            st_night = _merge_defaults({"oukitel": {"token": "tok", "token_expires_at": future_exp}})
            ouk_s3 = {"night_ac_off": True, "ac_enabled": 1}
            notes3 = apply_oukitel_actions(
                cfg_ouk,
                {"api_ok": True, "grid_status": "off", "soc": 80, "ac_enabled": 1},
                [],
                datetime(2026, 12, 3, 2, 0, tzinfo=KYIV_TZ),
                ouk_s3,
                state=st_night,
            )
            self.assertEqual(sent_ouk_ctrl[-1], [{"ac_switch": False}])
            self.assertTrue(ouk_s3["night_ac_auto_off"])
            self.assertTrue(any("00:00–09:00" in n for n in notes3))

            notes4 = apply_oukitel_actions(
                cfg_ouk,
                {"api_ok": True, "grid_status": "on", "soc": 90, "ac_enabled": 0},
                [],
                datetime(2026, 12, 3, 9, 10, tzinfo=KYIV_TZ),
                ouk_s3,
                state=st_night,
            )
            self.assertIn([{"ac_switch": True}], sent_ouk_ctrl)
            self.assertFalse(ouk_s3["night_ac_auto_off"])
            self.assertTrue(any("09:00" in n for n in notes4))

            # 4. 2h AC timer blocks night AC-off while active and turns AC OFF upon expiry
            now_timer = datetime(2026, 12, 4, 1, 0, tzinfo=KYIV_TZ)
            ouk_s4 = {"night_ac_off": True, "ac_enabled": 1, "ac_timer_off_at": now_timer.timestamp() + 3600}
            sent_ouk_ctrl.clear()
            notes_active = apply_oukitel_actions(
                cfg_ouk,
                {"api_ok": True, "grid_status": "off", "soc": 80, "ac_enabled": 1},
                [],
                now_timer,
                ouk_s4,
                state=st_night,
                now_ts=now_timer.timestamp(),
            )
            self.assertEqual(sent_ouk_ctrl, [])
            self.assertEqual(notes_active, [])

            # Expired timer turns AC OFF
            ouk_s4["ac_timer_off_at"] = now_timer.timestamp() - 10
            notes_exp = apply_oukitel_actions(
                cfg_ouk,
                {"api_ok": True, "grid_status": "off", "soc": 80, "ac_enabled": 1},
                [],
                now_timer,
                ouk_s4,
                state=st_night,
                now_ts=now_timer.timestamp(),
            )
            self.assertEqual(sent_ouk_ctrl[-1], [{"ac_switch": False}])
            self.assertIsNone(ouk_s4["ac_timer_off_at"])
            self.assertTrue(any("таймер" in n for n in notes_exp))

            # 5. Overheat thermal throttle (>= 45°C) overrides manual_override and drops charge to 25%
            st_hot = _merge_defaults({
                "dtek_cache": {"status": "on"},
                "manual_override": {"mode": "turbo", "pct": 100, "expires_at": now_timer.timestamp() + 3600},
                "oukitel": {"token": "tok", "token_expires_at": future_exp},
            })
            ouk_hot_st = {"ac_chg_limit": 100}
            notes_hot = apply_oukitel_actions(
                cfg_ouk,
                {"api_ok": True, "grid_status": "on", "soc": 50, "ac_chg_limit": 100, "temp_c": 48},
                [],
                datetime(2026, 12, 4, 12, 0, tzinfo=KYIV_TZ),
                ouk_hot_st,
                state=st_hot,
                now_ts=now_timer.timestamp(),
            )
            self.assertEqual(sent_ouk_ctrl[-1], [{"ac_charging_limit": 25}])
            self.assertTrue(any("48°C" in n for n in notes_hot))

        # 6. Countdown, slot boundary, daily stats rollover, overheat & pre-outage checklist
        dtek_cd = {
            "date_today": "2026-12-03",
            "schedule_today": [{"start": "11:00", "end": "15:00"}, {"start": "21:30", "end": "24:00"}],
        }
        cd_before = format_dtek_countdown(dtek_cd, datetime(2026, 12, 3, 10, 0, tzinfo=KYIV_TZ))
        self.assertIn("До отключения по графику", cd_before)
        self.assertIn("1 ч", cd_before)
        cd_inside = format_dtek_countdown(dtek_cd, datetime(2026, 12, 3, 14, 15, tzinfo=KYIV_TZ))
        self.assertIn("Включение по графику", cd_inside)
        self.assertIn("45 мин", cd_inside)

        # Boundary check triggers 5 min after 15:00 if last_dtek_ts was at 14:50, and skips if checked at 15:02
        t_1450 = datetime(2026, 12, 3, 14, 50, tzinfo=KYIV_TZ).timestamp()
        t_1502 = datetime(2026, 12, 3, 15, 2, tzinfo=KYIV_TZ).timestamp()
        now_1505 = datetime(2026, 12, 3, 15, 5, tzinfo=KYIV_TZ)
        self.assertTrue(_is_slot_boundary_due(dtek_cd, t_1450, now_1505))
        self.assertFalse(_is_slot_boundary_due(dtek_cd, t_1502, now_1505))

        # Stats rollover moves today -> yesterday
        st_roll = {"stats": {"date": "2026-12-02", "outages_count": 2, "outage_minutes": 180}}
        rolled = _rollover_daily_stats(st_roll, "2026-12-03")
        self.assertEqual(rolled["date"], "2026-12-03")
        self.assertEqual(rolled["outages_count"], 0)
        self.assertEqual(rolled["yesterday_count"], 2)
        self.assertEqual(rolled["yesterday_minutes"], 180)

        warn_txt = build_pre_outage_warning(
            {"start": "21:30", "end": "24:00"},
            dtek_cd,
            None,
            ouk={"grid_status": "on", "soc": 55, "ac_enabled": 0, "ac_chg_limit": 25, "temp_c": 33},
        )
        self.assertIn("21:30–24:00", warn_txt)
        self.assertNotIn("ниже 80%", warn_txt)
        self.assertNotIn("Oukitel", warn_txt)
        self.assertNotIn("33°C", warn_txt)
        pre_kb = build_pre_outage_keyboard(
            cfg_ouk,
            None,
            ouk={"grid_status": "on", "soc": 55, "ac_enabled": 0, "ac_chg_limit": 25},
        )
        pre_cbs = [b["callback_data"] for r in pre_kb["inline_keyboard"] for b in r]
        self.assertIn("cb:ouk_chg_100", pre_cbs)
        self.assertIn("cb:ouk_ac_ask", pre_cbs)
        self.assertIn("49°C", build_overheat_message({"temp_c": 49, "grid_status": "on", "soc": 70}))

    def test_river2_pro_real_quota_and_unified_outage_notifications(self) -> None:
        # 1. Exact 20-key RIVER 2 Pro OpenAPI payload when sitting above maxChargeSoc=80% with 3W DC router
        r2p_raw = {
            "bms_bmsStatus.remainTime": 0,
            "bms_emsStatus.dsgRemainTime": 5999,
            "bms_emsStatus.maxChargeSoc": 80,
            "bms_emsStatus.minDsgSoc": 20,
            "inv.inputWatts": 0,
            "inv.outputWatts": 0,
            "mppt.cfgAcEnabled": 0,
            "mppt.cfgAcOutFreq": 50,
            "mppt.cfgAcOutVol": 230,
            "mppt.cfgAcXboost": 0,
            "mppt.inWatts": 0,
            "pd.bpPowerSoc": 50,
            "pd.carState": 1,
            "pd.carWatts": 3,
            "pd.soc": 87,
            "pd.typec1Watts": 0,
            "pd.typecChaWatts": 0,
            "pd.usb1Watts": 0,
            "pd.watchIsConfig": 0,
            "pd.wattsOutSum": 0,
        }
        parsed_r2p = parse_ecoflow_quota(r2p_raw, fallback_chg_watts=250)
        self.assertEqual(parsed_r2p["grid_status"], "unknown")
        self.assertEqual(parsed_r2p["soc"], 87)
        self.assertEqual(parsed_r2p["max_chg_soc"], 80)
        self.assertEqual(parsed_r2p["ac_enabled"], 0)
        self.assertEqual(parsed_r2p["car_state"], 1)
        self.assertEqual(parsed_r2p["watts_out"], 3)
        self.assertEqual(parsed_r2p["slow_chg_watts"], 250)
        self.assertIsNone(parsed_r2p["remain_minutes"])  # 5999 sentinel excluded

        # Charging on RIVER 2 Pro (inv.inputWatts=245) -> grid_status="on"
        r2p_chg = dict(r2p_raw, **{"inv.inputWatts": 245})
        self.assertEqual(parse_ecoflow_quota(r2p_chg)["grid_status"], "on")
        self.assertEqual(parse_ecoflow_quota(r2p_chg)["watts_in"], 245)

        # Low 3W DC float below maxChargeSoc (soc=75, maxChargeSoc=85, inv.inputWatts=0) stays "unknown" (no false outage)
        r2p_float_below = dict(r2p_raw, **{"pd.soc": 75, "bms_emsStatus.maxChargeSoc": 85, "bms_emsStatus.dsgRemainTime": 4500})
        self.assertEqual(parse_ecoflow_quota(r2p_float_below)["grid_status"], "unknown")

        # Real AC inverter output without AC bypass (inv.outputWatts=25, inv.inputWatts=0) -> grid_status="off"
        r2p_off = dict(r2p_raw, **{"inv.outputWatts": 25})
        self.assertEqual(parse_ecoflow_quota(r2p_off)["grid_status"], "off")

        # Survival mode MUST NOT force-enable AC sockets when user keeps AC=0 (survival_ac_auto_off=False)
        cfg_surv = Config(
            telegram_bot_token="t",
            telegram_chat_id="-1001",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="",
            gist_token="",
            ecoflow_access_key="ak",
            ecoflow_secret_key="sk",
            ecoflow_sn="SN_R2P",
            ecoflow_auto_control=True,
            ecoflow_survival_ac_off=True,
        )
        acts_no_force = plan_ecoflow_actions(
            cfg_surv,
            parsed_r2p,
            [],
            datetime(2026, 12, 4, 15, 0, tzinfo=KYIV_TZ),
            {"ac_enabled": 0, "survival_ac_auto_off": False},
            state={"dtek_cache": {"status": "on"}},
        )
        self.assertFalse(any(a["kind"] == "ac_enabled" for a in acts_no_force))

        # Ensure zero mpptCar DC-off command exists anywhere in Python EcoFlow files
        for fn in ("ecoflow_client.py", "ecoflow_controller.py"):
            src = pathlib.Path(__file__).resolve().parent.parent.joinpath(fn).read_text(encoding="utf-8")
            self.assertNotIn("mpptCar", src)

        # 2. OUKITEL high-SOC (91% >= 88%) with 8W standby load (<15W deadzone) -> "unknown", NOT latched "off"
        ouk_float = parse_oukitel_telemetry(
            {
                "deviceData": {},
                "customizeTslInfo": [
                    {"resourceCode": "battery_percentage", "dataType": "INT", "resourceValce": "91"},
                    {"resourceCode": "ac_charging_limit", "dataType": "INT", "resourceValce": "25"},
                    {"resourceCode": "total_input_power", "dataType": "INT", "resourceValce": "0"},
                    {"resourceCode": "ac_input", "dataType": "INT", "resourceValce": "0"},
                    {"resourceCode": "total_output_power", "dataType": "INT", "resourceValce": "8"},
                    {"resourceCode": "remain_time", "dataType": "INT", "resourceValce": "1680"},
                    {"resourceCode": "ac_switch", "dataType": "BOOL", "resourceValce": "true"},
                ],
            },
            device_online=True,
        )
        self.assertEqual(ouk_float["grid_status"], "unknown")
        self.assertEqual(resolve_effective_grid("HYBRID", {"status": "on"}, parsed_r2p, ouk_float), "on")
        self.assertEqual(resolve_effective_grid("HYBRID", {"status": "stabilization"}, parsed_r2p, ouk_float), "off")

        # 3. Title heals from legacy "🔴 Свет | 91%" -> minimalist "🟢 Свет есть"
        stuck_state = {
            "last_chat_title": "🔴 Свет | 91%",
            "last_title_status": "off",
            "last_title_soc": 91,
        }
        with patch("notifier.requests.post") as mock_tg:
            mock_tg.return_value.json.return_value = {"ok": True}
            note = update_chat_title(cfg_surv, stuck_state, "HYBRID", {"status": "on"}, parsed_r2p, False, ouk=ouk_float)
        self.assertEqual(note, "updated")
        self.assertEqual(stuck_state["last_chat_title"], "🟢 Свет есть")
        self.assertEqual(stuck_state["last_title_status"], "on")

        # 4. End-to-end main.py transition: idle float stations + DTEK on->stabilization->on sends BOTH chat messages
        sim_state = _merge_defaults({
            "effective_grid_status": "on",
            "last_dtek_check_ts": 0,
            "last_chat_title": "🟢 Свет | 87%/91%",
            "last_title_status": "on",
            "last_title_soc": 87,
            "pinned_message_id": 50,
            "dtek_cache": {"date_today": "2026-12-04", "status": "on", "schedule_today": [{"start": "08:00", "end": "12:00"}]},
            "last_dtek_signature": "sig_init",
        })
        sent_chat_msgs: list[str] = []
        set_titles: list[str] = []

        def fake_tg_post(url, json=None, timeout=15):
            resp = MagicMock()
            resp.ok = True
            resp.status_code = 200
            if url.endswith("/sendMessage"):
                sent_chat_msgs.append((json or {}).get("text", ""))
                resp.json.return_value = {"ok": True, "result": {"message_id": 200 + len(sent_chat_msgs)}}
            elif url.endswith("/setChatTitle"):
                set_titles.append((json or {}).get("title", ""))
                resp.json.return_value = {"ok": True, "result": True}
            else:
                resp.json.return_value = {"ok": True, "result": True}
            return resp

        cfg_dual = Config(
            telegram_bot_token="tok",
            telegram_chat_id="-1001",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="gid",
            gist_token="gtok",
            ecoflow_access_key="ak",
            ecoflow_secret_key="sk",
            ecoflow_sn="SN_R2P",
            oukitel_email="u@e.c",
            oukitel_password="pw",
            oukitel_region="EU",
        )
        with (
            patch("main.load_config", return_value=cfg_dual),
            patch.object(StateStore, "load", side_effect=lambda: sim_state),
            patch.object(StateStore, "save", side_effect=lambda s: None),
            patch.object(StateStore, "refresh_worker_flags", side_effect=lambda s: s),
            patch("main.EcoFlowClient.fetch_status", return_value=parsed_r2p),
            patch("main.OukitelClient.fetch_status", return_value=ouk_float),
            patch("main.check_dtek_telegram_channel", return_value=(100, [])),
            patch(
                "main.fetch_dtek_status",
                return_value={
                    "date_today": "2026-12-04",
                    "status": "stabilization",
                    "schedule_today": [{"start": "08:00", "end": "12:00"}],
                },
            ),
            patch("notifier.requests.post", side_effect=fake_tg_post),
            patch("sys.argv", ["main.py"]),
        ):
            rc1 = run_main()
        self.assertEqual(rc1, 0)
        self.assertEqual(sim_state["effective_grid_status"], "off")
        self.assertTrue(any("Свет пропал" in m for m in sent_chat_msgs))
        self.assertFalse(any("EcoFlow" in m or "OUKITEL" in m for m in sent_chat_msgs))
        self.assertEqual(set_titles[-1], "🔴 Света нет")

        # Now power restores (DTEK -> "on")
        sim_state["last_dtek_check_ts"] = 0
        sim_state["effective_outage_started_ts"] = datetime.now().timestamp() - 240 * 60
        sent_chat_msgs.clear()
        with (
            patch("main.load_config", return_value=cfg_dual),
            patch.object(StateStore, "load", side_effect=lambda: sim_state),
            patch.object(StateStore, "save", side_effect=lambda s: None),
            patch.object(StateStore, "refresh_worker_flags", side_effect=lambda s: s),
            patch("main.EcoFlowClient.fetch_status", return_value=parsed_r2p),
            patch("main.OukitelClient.fetch_status", return_value=ouk_float),
            patch("main.check_dtek_telegram_channel", return_value=(100, [])),
            patch(
                "main.fetch_dtek_status",
                return_value={
                    "date_today": "2026-12-04",
                    "status": "on",
                    "schedule_today": [{"start": "08:00", "end": "12:00"}],
                },
            ),
            patch("notifier.requests.post", side_effect=fake_tg_post),
            patch("sys.argv", ["main.py"]),
        ):
            rc2 = run_main()
        self.assertEqual(rc2, 0)
        self.assertEqual(sim_state["effective_grid_status"], "on")
        self.assertTrue(any("Свет появился" in m for m in sent_chat_msgs))
        self.assertFalse(any("EcoFlow" in m or "OUKITEL" in m for m in sent_chat_msgs))
        self.assertEqual(set_titles[-1], "🟢 Свет есть")

    def test_oukitel_hfr_wakeup_staleness_and_early_restoration_guard(self) -> None:
        # 1. Stale OUKITEL shadow (>10 min old) must force grid_status="unknown" & flag is_stale
        now_sec = 1_796_652_000.0
        stale_ms = str(int((now_sec - 3600) * 1000))
        fresh_ms = str(int((now_sec - 2) * 1000))
        attr_stale = {
            "deviceData": {},
            "customizeTslInfo": [
                {"resourceCode": "battery_percentage", "dataType": "INT", "resourceValce": "65", "createTime": stale_ms},
                {"resourceCode": "total_input_power", "dataType": "INT", "resourceValce": "0", "createTime": stale_ms},
                {"resourceCode": "total_output_power", "dataType": "INT", "resourceValce": "59", "createTime": stale_ms},
                {"resourceCode": "high_frequency_reporting", "dataType": "ENUM", "resourceValce": "0", "createTime": stale_ms},
            ],
        }
        attr_fresh = {
            "deviceData": {},
            "customizeTslInfo": [
                {"resourceCode": "battery_percentage", "dataType": "INT", "resourceValce": "57", "createTime": fresh_ms},
                {"resourceCode": "total_input_power", "dataType": "INT", "resourceValce": "0", "createTime": fresh_ms},
                {"resourceCode": "total_output_power", "dataType": "INT", "resourceValce": "63", "createTime": fresh_ms},
                {"resourceCode": "high_frequency_reporting", "dataType": "ENUM", "resourceValce": "0", "createTime": fresh_ms},
            ],
        }
        p_stale = parse_oukitel_telemetry(attr_stale, device_online=True, now_ts=now_sec)
        self.assertTrue(p_stale["is_stale"])
        self.assertEqual(p_stale["grid_status"], "unknown")
        self.assertGreaterEqual(p_stale["telemetry_age_sec"], 3599)

        # Active fetch_status triggers high_frequency_reporting=1 when stale (>90s) and re-fetches live 57%
        cfg_ouk = Config(
            telegram_bot_token="t",
            telegram_chat_id="-1",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="",
            gist_token="",
            ecoflow_access_key="",
            ecoflow_secret_key="",
            ecoflow_sn="",
            oukitel_email="u@e.c",
            oukitel_password="pw",
            oukitel_region="EU",
            oukitel_auto_control=False,
        )
        future_exp = int(datetime.now().timestamp()) + 3600
        st_tok = _merge_defaults({"oukitel": {"token": "tok", "token_expires_at": future_exp}})
        attr_calls = 0
        hfr_sent: list[dict] = []

        def fake_wake_req(method, url, **kwargs):
            nonlocal attr_calls
            resp = MagicMock()
            resp.status_code = 200
            if "userDeviceList" in url:
                resp.json.return_value = {"code": 200, "data": {"list": [{"productKey": "p11uve", "deviceKey": "dk1", "onlineStatus": 1}]}}
            elif "getDeviceBusinessAttributes" in url:
                attr_calls += 1
                resp.json.return_value = {"code": 200, "data": attr_stale if attr_calls == 1 else attr_fresh}
            elif "batchControlDevice" in url:
                hfr_sent.append(json.loads(kwargs["json"]["data"]))
                resp.json.return_value = {"code": 200}
            return resp

        with (
            patch("oukitel_client.requests.request", side_effect=fake_wake_req),
            patch("oukitel_client.time.sleep", return_value=None),
            patch("oukitel_client.time.time", return_value=now_sec),
        ):
            res_live = OukitelClient(cfg_ouk, state=st_tok).fetch_status()
        self.assertEqual(hfr_sent, [[{"high_frequency_reporting": 1}]])
        self.assertEqual(res_live["soc"], 57)
        self.assertEqual(res_live["grid_status"], "off")
        self.assertFalse(res_live["is_stale"])
        self.assertEqual(st_tok["oukitel"]["last_wake_ts"], now_sec)

        # 1b. LCD-friendly wake schedule: night never wakes, daytime throttles (30m normal / 20m outage), cooldown respected
        self.assertIsNone(resolve_oukitel_wake_max_age_sec(datetime(2026, 12, 9, 3, 15, tzinfo=KYIV_TZ)))
        self.assertEqual(resolve_oukitel_wake_max_age_sec(datetime(2026, 12, 9, 3, 15, tzinfo=KYIV_TZ), force_immediate=True), 90)
        self.assertEqual(resolve_oukitel_wake_max_age_sec(datetime(2026, 12, 9, 14, 0, tzinfo=KYIV_TZ)), 1800)
        self.assertEqual(resolve_oukitel_wake_max_age_sec(datetime(2026, 12, 9, 14, 0, tzinfo=KYIV_TZ), grid_is_off=True), 1200)
        self.assertEqual(resolve_oukitel_wake_max_age_sec(datetime(2026, 12, 9, 14, 0, tzinfo=KYIV_TZ), grid_transition=True), 90)
        self.assertIsNone(resolve_oukitel_wake_max_age_sec(datetime(2026, 12, 9, 14, 0, tzinfo=KYIV_TZ), wake_mode="manual"))
        self.assertEqual(resolve_oukitel_wake_max_age_sec(datetime(2026, 12, 9, 14, 0, tzinfo=KYIV_TZ), force_immediate=True, wake_mode="manual"), 90)
        self.assertEqual(resolve_oukitel_wake_max_age_sec(datetime(2026, 12, 9, 14, 0, tzinfo=KYIV_TZ), wake_mode="rare"), 3600)
        self.assertIsNone(resolve_oukitel_wake_max_age_sec(datetime(2026, 12, 9, 3, 15, tzinfo=KYIV_TZ), wake_mode="rare"))

        # merge_worker_flags preserves oukitel_wake_mode from Worker
        merged_wake = merge_worker_flags(_merge_defaults({}), {"oukitel_wake_mode": "manual"})
        self.assertEqual(merged_wake["oukitel_wake_mode"], "manual")

        # Compact Mini App dashboard keyboard + alert keyboard when TELEGRAM_MINIAPP_URL is set
        cfg_app = Config(
            telegram_bot_token="t",
            telegram_chat_id="-1",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="",
            gist_token="",
            ecoflow_access_key="ak",
            ecoflow_secret_key="sk",
            ecoflow_sn="sn",
            ecoflow_auto_control=True,
            telegram_miniapp_url="https://t.me/odesa_light_monitor_bot?startapp=panel",
        )
        kb_app = build_dashboard_keyboard(cfg_app, {})
        self.assertEqual(len(kb_app["inline_keyboard"]), 3)
        self.assertEqual(kb_app["inline_keyboard"][0][0]["url"], "https://t.me/odesa_light_monitor_bot?startapp=panel")
        self.assertEqual(kb_app["inline_keyboard"][1][0]["callback_data"], "cb:refresh_stations")
        self.assertEqual(kb_app["inline_keyboard"][1][1]["callback_data"], "cb:refresh_dtek")
        self.assertEqual(kb_app["inline_keyboard"][2][0]["callback_data"], "cb:richie_panel")
        self.assertIn("Покормил Ричи (0/3)", kb_app["inline_keyboard"][2][0]["text"])

        # Richie worker-owned state preservation & button label parity in Python
        now_richie = datetime(2026, 12, 12, 10, 0, tzinfo=KYIV_TZ)
        next_at = int((now_richie + timedelta(hours=6)).timestamp())
        richie_payload = {
            "date": "2026-12-12",
            "count": 1,
            "breakfast_before_noon": True,
            "next_remind_at": next_at,
            "remind_kind": "next_meal",
        }
        merged_richie = merge_worker_flags(_merge_defaults({}), {"richie": richie_payload})
        self.assertEqual(merged_richie["richie"], richie_payload)
        kb_richie = build_dashboard_keyboard(cfg_app, merged_richie, now_ts=now_richie.timestamp())
        self.assertEqual(kb_richie["inline_keyboard"][2][0]["text"], "🐶 Ричи 1/3 · след. в 16:00")

        # EcoFlow unknown (3W router float) + OUKITEL effective_grid_status='off' + stale DTEK 'on' still triggers router_reserve_25
        eco_unknown_low = {"grid_status": "unknown", "soc": 24, "min_dsg_soc": 20, "ac_enabled": 1}
        auto_st = {"router_reserve_25": True}
        st_eff_off = {"effective_grid_status": "off", "dtek_cache": {"status": "on"}}
        acts_reserve = plan_ecoflow_actions(
            cfg_app,
            eco_unknown_low,
            [],
            datetime(2026, 12, 14, 13, 0, tzinfo=KYIV_TZ),
            auto_st,
            state=st_eff_off,
        )
        self.assertTrue(any(a["kind"] == "ac_enabled" and a["state_val"] == 0 for a in acts_reserve))
        kb_alert = build_alert_miniapp_keyboard(cfg_app)
        self.assertEqual(kb_alert["inline_keyboard"][0][0]["url"], "https://t.me/odesa_light_monitor_bot?startapp=panel")

        # Human-first schedule cards: natural Russian dates, durations, no passed-slot clutter, no emoji grids or plug icons
        vis_today = format_day_visual_schedule(
            "📅",
            "Сегодня",
            "2026-12-09",
            [{"start": "14:00", "end": "18:00"}],
            now_hour=21,
            now_minute=30,
            next_tomorrow_start="11:00",
        )
        self.assertEqual(vis_today[0], "📅 <b>Сегодня, 9 декабря</b>")
        self.assertIn("На сегодня отключений не планируется", vis_today[1])
        self.assertIn("завтра в <b>11:00</b>", vis_today[1])
        self.assertNotIn("14:00–18:00", vis_today[1])
        self.assertNotIn("прошло", vis_today[1])
        self.assertNotIn("🟩", vis_today[1])
        self.assertNotIn("🔌", vis_today[1])

        vis_partial = format_day_visual_schedule(
            "📅",
            "Сегодня",
            "2026-12-09",
            [{"start": "08:00", "end": "10:00"}, {"start": "18:00", "end": "22:00"}],
            now_hour=14,
            now_minute=0,
        )
        self.assertIn("До конца дня (ещё <b>4 ч</b>):", vis_partial[1])
        self.assertIn("18:00–22:00", vis_partial[1])
        self.assertNotIn("08:00–10:00", vis_partial[1])

        vis_now = format_day_visual_schedule(
            "📅",
            "Сегодня",
            "2026-12-09",
            [{"start": "14:00", "end": "18:00"}],
            now_hour=15,
            now_minute=15,
        )
        self.assertIn("сейчас", vis_now[1])

        vis_tmrw = format_day_visual_schedule(
            "🗓",
            "Завтра",
            "2026-12-10",
            [{"start": "11:00", "end": "18:00"}, {"start": "21:30", "end": "24:00"}],
            now_hour=None,
        )
        self.assertEqual(vis_tmrw[0], "🗓 <b>Завтра, 10 декабря</b>")
        self.assertIn("Отключения (всего <b>9 ч 30 мин</b>):", vis_tmrw[1])
        self.assertIn("на 7 ч", vis_tmrw[1])
        self.assertIn("на 2 ч 30 мин", vis_tmrw[1])

        vis_clear = format_day_visual_schedule("📅", "Сегодня", "2026-12-11", [], now_hour=10)
        self.assertEqual(len(vis_clear), 2)
        self.assertIn("На сегодня отключений не планируется", vis_clear[1])

        vis_clear_tmrw = format_day_visual_schedule("🗓", "Завтра", "2026-12-12", [], now_hour=None)
        self.assertIn("По графику весь день со светом", vis_clear_tmrw[1])

        # 25-min old telemetry is NOT stale (<40 min) and does not wake under 30-min normal budget
        age25_ms = str(int((now_sec - 1500) * 1000))
        attr_25m = {
            "deviceData": {},
            "customizeTslInfo": [
                {"resourceCode": "battery_percentage", "dataType": "INT", "resourceValce": "98", "createTime": age25_ms},
                {"resourceCode": "total_input_power", "dataType": "INT", "resourceValce": "45", "createTime": age25_ms},
                {"resourceCode": "total_output_power", "dataType": "INT", "resourceValce": "45", "createTime": age25_ms},
                {"resourceCode": "high_frequency_reporting", "dataType": "ENUM", "resourceValce": "0", "createTime": age25_ms},
            ],
        }
        p_25m = parse_oukitel_telemetry(attr_25m, device_online=True, now_ts=now_sec)
        self.assertFalse(p_25m["is_stale"])
        self.assertEqual(p_25m["grid_status"], "on")

        # Hard cooldown: even if shadow is still stale (3600s), recent last_wake_ts (600s ago) blocks repeat wake
        hfr_sent.clear()
        attr_calls = 0
        st_cool = _merge_defaults({"oukitel": {"token": "tok", "token_expires_at": future_exp, "last_wake_ts": now_sec - 600}})
        with (
            patch("oukitel_client.requests.request", side_effect=fake_wake_req),
            patch("oukitel_client.time.sleep", return_value=None),
        ):
            OukitelClient(cfg_ouk, state=st_cool).fetch_status(force_wake=True, wake_max_age_sec=1800, now_ts=now_sec)
            OukitelClient(cfg_ouk, state=st_cool).fetch_status(force_wake=False, wake_max_age_sec=None, now_ts=now_sec)
        self.assertEqual(hfr_sent, [])

        # 2. Early-restoration slot guard: station proved "on" at 16:15 inside 12:30-16:30 slot,
        # then went "unknown" at 16:25 while DTEK still says "stabilization" -> MUST stay "on"!
        dtek_slot = {
            "date_today": "2026-12-06",
            "status": "stabilization",
            "schedule_today": [{"start": "12:30", "end": "16:30", "slot_id": "2026-12-06_12:30-16:30"}],
        }
        st_override = {"dtek_override_on_slot_id": "2026-12-06_12:30-16:30"}
        from notifier import is_dtek_off_suppressed
        sup = is_dtek_off_suppressed(st_override, dtek_slot, datetime(2026, 12, 6, 16, 25, tzinfo=KYIV_TZ))
        self.assertTrue(sup)
        eff = resolve_effective_grid(
            "HYBRID",
            dtek_slot,
            {"grid_status": "unknown", "soc": 100},
            {"grid_status": "unknown", "soc": 99},
            suppress_dtek_off=sup,
        )
        self.assertEqual(eff, "on")
        # In a DIFFERENT slot (19:30-20:00), old override does NOT apply!
        dtek_next = {
            "date_today": "2026-12-06",
            "status": "stabilization",
            "schedule_today": [{"start": "19:30", "end": "20:00", "slot_id": "2026-12-06_19:30-20:00"}],
        }
        self.assertFalse(is_dtek_off_suppressed(st_override, dtek_next, datetime(2026, 12, 6, 19, 35, tzinfo=KYIV_TZ)))

    def test_twelve_smart_features_and_clean_notifications(self) -> None:
        from ecoflow_controller import _in_soft_start_window
        from main import record_outage_history_entry
        from notifier import (
            build_router_reserve_message,
            build_stations_recharged_message,
            evaluate_station_runway,
        )
        from oukitel_client import apply_oukitel_actions

        # 1. Smart Battery Runway vs DTEK Restoration (ok / tight / short)
        dtek_off = {
            "date_today": "2026-12-09",
            "status": "stabilization",
            "schedule_today": [{"start": "14:00", "end": "18:00"}],
        }
        now_kyiv = datetime(2026, 12, 9, 15, 0, tzinfo=KYIV_TZ)  # 180 min until 18:00
        rw_ok = evaluate_station_runway(
            {"grid_status": "off", "soc": 85, "remain_minutes": 300, "watts_out": 80},
            768,
            20,
            dtek_off,
            now_kyiv=now_kyiv,
        )
        self.assertEqual(rw_ok["status"], "ok")
        self.assertIn("хватит", rw_ok["verdict"].lower())

        rw_tight = evaluate_station_runway(
            {"grid_status": "off", "soc": 55, "remain_minutes": 185, "watts_out": 150},
            768,
            20,
            dtek_off,
            now_kyiv=now_kyiv,
        )
        self.assertEqual(rw_tight["status"], "tight")
        self.assertIn("впритык", rw_tight["verdict"].lower())

        rw_short = evaluate_station_runway(
            {"grid_status": "off", "soc": 40, "remain_minutes": 90, "watts_out": 200},
            768,
            20,
            dtek_off,
            now_kyiv=now_kyiv,
        )
        self.assertEqual(rw_short["status"], "short")
        self.assertIn("сядет раньше", rw_short["verdict"].lower())

        # 2. Router Reserve (<25%) AC auto-off + notification
        cfg_eco = Config(
            telegram_bot_token="t",
            telegram_chat_id="-1",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="",
            gist_token="",
            ecoflow_access_key="ak",
            ecoflow_secret_key="sk",
            ecoflow_sn="SN_R2P",
            ecoflow_auto_control=True,
        )
        eco_low = {"grid_status": "off", "soc": 24, "ac_enabled": 1, "watts_out": 120, "watts_in": 0}
        auto_st = {"router_reserve_25": True, "survival_ac_auto_off": False}
        acts_rr = plan_ecoflow_actions(
            cfg_eco,
            eco_low,
            [],
            now_kyiv,
            auto_st,
            state={"dtek_cache": dtek_off},
            now_ts=1_700_000_000.0,
        )
        self.assertTrue(any(a["kind"] == "ac_enabled" and a["state_val"] == 0 for a in acts_rr))
        self.assertIn("24%", build_router_reserve_message(24))
        self.assertIn("Wi-Fi роутер", build_router_reserve_message(24))

        # 3. 10-min Soft Start after grid restoration (EcoFlow 250W cap & OUKITEL 25% cap)
        now_ts = 1_700_000_500.0
        st_soft = {
            "soft_start_enabled": True,
            "last_grid_restored_ts": now_ts - 180,  # 3 min ago (< 600s)
            "dtek_cache": {"status": "on"},
            "economy_mode_enabled": False,
        }
        self.assertTrue(_in_soft_start_window(st_soft, now_ts))
        self.assertFalse(_in_soft_start_window(st_soft, now_ts + 500))  # 680s > 600s

        eco_on_low = {
            "grid_status": "on",
            "soc": 55,
            "ac_enabled": 0,
            "ac_chg_watts": 800,
            "max_chg_soc": 80,
            "watts_in": 400,
            "watts_out": 10,
        }
        acts_soft = plan_ecoflow_actions(
            cfg_eco,
            eco_on_low,
            [],
            datetime(2026, 12, 9, 18, 5, tzinfo=KYIV_TZ),
            {"router_reserve_25": False},
            state=st_soft,
            now_ts=now_ts,
        )
        chg_acts = [a for a in acts_soft if a["kind"] == "ac_chg_watts"]
        self.assertTrue(chg_acts and chg_acts[0]["state_val"] == 250)

        cfg_ouk = Config(
            telegram_bot_token="t",
            telegram_chat_id="-1",
            dtek_city="м. Одеса",
            dtek_street="s",
            dtek_house="1",
            gist_id="",
            gist_token="",
            ecoflow_access_key="",
            ecoflow_secret_key="",
            ecoflow_sn="",
            oukitel_email="a@b.c",
            oukitel_password="pw",
            oukitel_region="eu",
            oukitel_auto_control=True,
        )
        ouk_on = {"api_ok": True, "grid_status": "on", "soc": 55, "ac_enabled": 0, "ac_chg_limit": 100}
        with patch("oukitel_client.OukitelClient.set_ac_charging_limit", return_value={"ok": True}) as mock_ouk_lim:
            res_ouk = apply_oukitel_actions(
                cfg_ouk,
                ouk_on,
                [],
                datetime(2026, 12, 9, 18, 5, tzinfo=KYIV_TZ),
                {},
                state=st_soft,
                now_ts=now_ts,
            )
            mock_ouk_lim.assert_called_once_with(25)
            self.assertTrue(any("мягкий старт" in x or "25%" in x for x in res_ouk))

        # 4. Fully recharged alert
        rech_msg = build_stations_recharged_message(
            {"grid_status": "on", "soc": 100, "watts_in": 0, "watts_out": 5},
            {"grid_status": "on", "soc": 99, "watts_in": 0, "watts_out": 10},
        )
        self.assertIn("Станции полностью зарядились", rech_msg)
        self.assertIn("100%", rech_msg)
        self.assertIn("99%", rech_msg)
        self.assertNotIn("Вт", rech_msg)

        # 5. Outage history verdicts & 7-day daily_history rollover
        st_hist = _merge_defaults({})
        dtek_h = {
            "date_today": "2026-12-09",
            "schedule_today": [{"start": "14:00", "end": "18:00"}],
        }
        t_1400 = datetime(2026, 12, 9, 14, 0, tzinfo=KYIV_TZ).timestamp()
        # Exact match -> По графику
        e1 = record_outage_history_entry(
            st_hist, dtek_h, t_1400, t_1400 + 4 * 3600 + 180, 243, datetime(2026, 12, 9, 18, 3, tzinfo=KYIV_TZ)
        )
        self.assertIn("По графику", e1["verdict"])
        # Early restoration -> раньше
        e2 = record_outage_history_entry(
            st_hist, dtek_h, t_1400, t_1400 + 3 * 3600 + 1800, 210, datetime(2026, 12, 9, 17, 30, tzinfo=KYIV_TZ)
        )
        self.assertIn("раньше", e2["verdict"])
        # Delay -> Задержка
        e3 = record_outage_history_entry(
            st_hist, dtek_h, t_1400, t_1400 + 4 * 3600 + 1500, 265, datetime(2026, 12, 9, 18, 25, tzinfo=KYIV_TZ)
        )
        self.assertIn("Задержка", e3["verdict"])
        # Unscheduled -> Вне графика
        t_0900 = datetime(2026, 12, 9, 9, 0, tzinfo=KYIV_TZ).timestamp()
        e4 = record_outage_history_entry(
            st_hist, dtek_h, t_0900, t_0900 + 1800, 30, datetime(2026, 12, 9, 9, 30, tzinfo=KYIV_TZ)
        )
        self.assertIn("Вне графика", e4["verdict"])
        self.assertEqual(len(st_hist["outage_history"]), 4)

        st_roll = _merge_defaults({
            "stats": {"date": "2026-12-08", "outages_count": 2, "outage_minutes": 210},
            "daily_history": [],
        })
        _rollover_daily_stats(st_roll, "2026-12-09")
        self.assertEqual(len(st_roll["daily_history"]), 1)
        self.assertEqual(st_roll["daily_history"][0]["date"], "2026-12-08")
        self.assertEqual(st_roll["daily_history"][0]["minutes"], 210)

        # 6. BMS health fields parsing (EcoFlow cycles/soh/cell_delta_mv & OUKITEL firmware versions)
        ef_health = parse_ecoflow_quota({
            "pd.soc": 90,
            "inv.acInVol": 225000,
            "bms_bmsStatus.cycles": 47,
            "bms_bmsStatus.soh": 99,
            "bms_bmsStatus.maxCellVol": 3340,
            "bms_bmsStatus.minCellVol": 3328,
        })
        self.assertEqual(ef_health["cycles"], 47)
        self.assertEqual(ef_health["soh"], 99)
        self.assertEqual(ef_health["cell_delta_mv"], 12)

        ouk_health = parse_oukitel_telemetry(
            {
                "deviceData": {},
                "customizeTslInfo": [
                    {"resourceCode": "battery_percentage", "dataType": "INT", "resourceValce": "92"},
                    {"resourceCode": "BMS_Version", "dataType": "INT", "resourceValce": "305"},
                    {"resourceCode": "AC_Version", "dataType": "INT", "resourceValce": "106"},
                ],
            },
            device_online=True,
        )
        self.assertEqual(ouk_health["bms_version"], 305)
        self.assertEqual(ouk_health["ac_version"], 106)

    def test_all_notification_builders_and_zero_unbound_globals(self) -> None:
        import builtins
        import symtable
        from notifier import (
            build_dtek_change_message,
            build_force_report_message,
            build_grid_off_message,
            build_grid_on_message,
            build_group_changed_message,
            build_low_soc_message,
            build_offline_message,
            build_outage_canceled_message,
            build_outage_rescheduled_message,
            build_tomorrow_schedule_message,
            build_voltage_alert_message,
        )

        # 1. Exercise every notification builder end-to-end
        dtek_sample = {
            "date_today": "2026-12-10",
            "date_tomorrow": "2026-12-11",
            "status": "on",
            "queue": "Черга 1.1",
            "schedule_today": [{"start": "11:00", "end": "18:00"}],
            "schedule_tomorrow": [{"start": "14:00", "end": "18:00"}],
        }
        eco_sample = {"grid_status": "on", "soc": 85, "ac_enabled": 1, "min_dsg_soc": 20}
        ouk_sample = {"grid_status": "on", "soc": 92, "ac_enabled": 0}

        msg_chg = build_dtek_change_message(
            dtek_sample,
            eco_sample,
            "on",
            old_today_slots=[{"start": "10:00", "end": "14:00"}],
            ouk=ouk_sample,
            now_kyiv=datetime(2026, 12, 10, 9, 30, tzinfo=KYIV_TZ),
        )
        self.assertIn("ДТЭК: обновился график отключений", msg_chg)
        self.assertIn("11:00–18:00", msg_chg)
        self.assertNotIn("EcoFlow", msg_chg)
        self.assertNotIn("OUKITEL", msg_chg)

        grid_off_msg = build_grid_off_message(dtek_sample, eco_sample, ouk=ouk_sample)
        self.assertIn("Свет пропал", grid_off_msg)
        self.assertNotIn("EcoFlow", grid_off_msg)
        self.assertNotIn("OUKITEL", grid_off_msg)
        grid_on_evening = build_grid_on_message(
            125,
            dtek_sample,
            eco_sample,
            ouk=ouk_sample,
            now_kyiv=datetime(2026, 12, 10, 22, 5, tzinfo=KYIV_TZ),
        )
        self.assertIn("Свет появился", grid_on_evening)
        self.assertIn("На сегодня отключений не планируется", grid_on_evening)
        self.assertIn("На завтра — в <b>14:00</b>", grid_on_evening)
        self.assertNotIn("11:00–18:00", grid_on_evening)
        self.assertNotIn("EcoFlow", grid_on_evening)
        self.assertNotIn("OUKITEL", grid_on_evening)

        cd_tmrw = format_dtek_countdown(dtek_sample, datetime(2026, 12, 10, 22, 5, tzinfo=KYIV_TZ))
        self.assertIn("завтра в 14:00", cd_tmrw)
        self.assertIn("График на завтра", build_tomorrow_schedule_message(dtek_sample))
        self.assertIn("перенесено", build_outage_rescheduled_message(
            {"start": "10:00", "end": "14:00"}, {"start": "11:00", "end": "18:00"}, dtek_sample, eco_sample, ouk=ouk_sample
        ))
        self.assertIn("отменено", build_outage_canceled_message(
            {"start": "10:00", "end": "14:00"}, dtek_sample, eco_sample, ouk=ouk_sample
        ))
        self.assertIn("Низкий заряд", build_low_soc_message(eco_sample, critical=False))
        self.assertIn("напряжение", build_voltage_alert_message(255.0, 50.0, False, eco_sample).lower())
        self.assertIn("снова в сети", build_offline_message(False, eco_sample, dtek_sample, ouk_sample))
        self.assertIn("изменил очередь", build_group_changed_message("1.1", "1.2"))
        self.assertTrue(len(build_force_report_message("HYBRID", dtek_sample, eco_sample, ouk=ouk_sample)) > 20)

        # 2. Static symtable check across ALL Python files so undefined variables can NEVER ship
        repo_root = pathlib.Path(__file__).resolve().parent.parent
        allowed_builtins = set(dir(builtins)) | {"__annotations__", "__file__", "__name__", "__doc__", "__package__"}
        unbound: list[str] = []

        def walk_tbl(tbl: symtable.SymbolTable, ancestors: set[str], rel_path: str) -> None:
            defined_here = {
                s.get_name()
                for s in tbl.get_symbols()
                if s.is_assigned() or s.is_imported() or s.is_parameter() or s.is_namespace()
            }
            vis = ancestors | defined_here
            for sym in tbl.get_symbols():
                name = sym.get_name()
                if sym.is_referenced() and not (
                    sym.is_assigned() or sym.is_imported() or sym.is_parameter() or sym.is_namespace()
                ):
                    if name not in vis and name not in allowed_builtins:
                        unbound.append(f"{rel_path}:{tbl.get_lineno()} ({tbl.get_name()}): {name}")
            for child in tbl.get_children():
                walk_tbl(child, vis, rel_path)

        for py_file in sorted(repo_root.rglob("*.py")):
            if ".venv" in py_file.parts:
                continue
            src = py_file.read_text(encoding="utf-8")
            top = symtable.symtable(src, str(py_file), "exec")
            walk_tbl(top, set(), str(py_file.relative_to(repo_root)))

        self.assertEqual(unbound, [], f"Unbound global variables detected: {unbound}")


if __name__ == "__main__":
    unittest.main()
