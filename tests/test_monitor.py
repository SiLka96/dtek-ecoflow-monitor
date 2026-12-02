import pathlib
import sys
import unittest
from datetime import datetime
from zoneinfo import ZoneInfo

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

from config import Config
from dtek_parser import calculate_hours_off, hours_dict_to_slots
from dtek_tg_monitor import is_odesa_alert_post, parse_dtek_tg_posts
from ecoflow_client import _hmac_sha256, _pick_numeric, flatten_params
from ecoflow_controller import apply_ecoflow_actions, is_manual_override_active, plan_ecoflow_actions
from notifier import (
    build_dashboard_keyboard,
    build_pinned_dashboard,
    compute_schedule_diff,
    determine_chat_title,
    is_quiet_hours,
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
        self.assertEqual(title, "🔴 Свет | 74%")
        self.assertEqual((key, soc, dyn), ("off", 74, True))

        dash = build_pinned_dashboard("DTEK_ONLY", dtek, None, datetime(2026, 12, 2, 12, 0, tzinfo=KYIV_TZ))
        self.assertIn("3.0 ч", dash)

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
        self.assertEqual(len(kb_dtek["inline_keyboard"]), 1)
        self.assertEqual(kb_dtek["inline_keyboard"][0][0]["callback_data"], "cb:refresh_stations")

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
        self.assertEqual(len(kb_eco["inline_keyboard"]), 4)
        self.assertEqual(kb_eco["inline_keyboard"][3][0]["text"], "⏸ Авто-режим: НА ПАУЗЕ")

        # Dashboard shows pause + manual override banner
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
        self.assertIn("Авто-режим на паузе", dash)
        self.assertIn("Ручная зарядка до 15:00", dash)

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

        # Dashboard & chat title for OUKITEL-only HYBRID mode
        now = datetime(2026, 12, 2, 14, 0, tzinfo=KYIV_TZ)
        dtek = {"status": "on", "schedule_today": [{"start": "15:00", "end": "18:00"}]}
        dash = build_pinned_dashboard("HYBRID", dtek, None, now, ouk=parsed_on)
        self.assertIn("🟢 <b>Свет есть</b>", dash)
        self.assertIn("OUKITEL:", dash)
        self.assertIn("99%", dash)
        self.assertIn("42 Вт", dash)

        title, key, soc, dyn = determine_chat_title("HYBRID", dtek, None, False, ouk=parsed_off)
        self.assertEqual(title, "🔴 Свет | 74%")
        self.assertEqual((key, soc, dyn), ("off", 74, True))

        # Dual station title (EcoFlow + OUKITEL)
        eco_on = {"grid_status": "on", "soc": 85, "watts_in": 0, "watts_out": 20}
        dual_title, _, _, _ = determine_chat_title("HYBRID", dtek, eco_on, False, ouk=parsed_on)
        self.assertEqual(dual_title, "🟢 Свет | 85%/99%")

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

        # Solar-only DC input (ac_input=0, dc_input=38, total_input_power=38) stays grid_status="off"
        parsed_solar = parse_oukitel_telemetry(
            {
                "deviceData": {},
                "customizeTslInfo": [
                    {"resourceCode": "battery_percentage", "dataType": "INT", "resourceValce": "80"},
                    {"resourceCode": "ac_input", "dataType": "INT", "resourceValce": "0"},
                    {"resourceCode": "dc_input", "dataType": "INT", "resourceValce": "38"},
                    {"resourceCode": "total_input_power", "dataType": "INT", "resourceValce": "38"},
                ],
            },
            device_online=True,
        )
        self.assertEqual(parsed_solar["grid_status"], "off")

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

        # Dual-station chat title updates when OUKITEL SOC shifts >= 5% even if EcoFlow SOC is flat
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
        self.assertEqual(note, "updated")
        self.assertEqual(title_state["last_chat_title"], "🟢 Свет | 100%/56%")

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

        # 1. Empty actions -> zero API calls
        with patch("notifier.requests.post") as mock_post:
            res_empty = run_with_service_cleanup(cfg, [])
        self.assertFalse(res_empty["ran"])
        mock_post.assert_not_called()

        # 2. Normal cleanup: m1=100, 1 action, m2=102 -> deletes 100, 101, 102
        deleted_ids: list[int] = []
        beacon_seq = [100, 102]

        def fake_post_normal(url, json=None, timeout=10):
            resp = MagicMock()
            resp.ok = True
            resp.status_code = 200
            if url.endswith("/sendMessage"):
                resp.json.return_value = {"ok": True, "result": {"message_id": beacon_seq.pop(0)}}
            elif url.endswith("/deleteMessage"):
                deleted_ids.append(int(json["message_id"]))
                resp.json.return_value = {"ok": True, "result": True}
            else:
                resp.json.return_value = {"ok": True}
            return resp

        with patch("notifier.requests.post", side_effect=fake_post_normal):
            res_norm = run_with_service_cleanup(cfg, [{"type": "setChatTitle", "run": lambda: True}])
        self.assertEqual(deleted_ids, [100, 101, 102])
        self.assertEqual(res_norm["deleted"], [100, 101, 102])

        # 3. Human interference between beacons (m1=200, 1 action, m2=203 -> gap=2 > 1 -> delete ONLY 200 and 203)
        deleted_human: list[int] = []
        beacon_human = [200, 203]

        def fake_post_human(url, json=None, timeout=10):
            resp = MagicMock()
            resp.ok = True
            resp.status_code = 200
            if url.endswith("/sendMessage"):
                resp.json.return_value = {"ok": True, "result": {"message_id": beacon_human.pop(0)}}
            elif url.endswith("/deleteMessage"):
                mid = int(json["message_id"])
                deleted_human.append(mid)
                if mid == 203:
                    resp.ok = False
                    resp.json.return_value = {"ok": False, "description": "message to delete not found"}
                else:
                    resp.json.return_value = {"ok": True, "result": True}
            return resp

        with patch("notifier.requests.post", side_effect=fake_post_human):
            res_human = run_with_service_cleanup(cfg, [{"type": "setChatTitle", "run": lambda: True}])
        self.assertEqual(deleted_human, [200, 203])
        self.assertEqual(res_human["deleted"], [200])

        # 4. Action failure still cleans up m1 in finally
        deleted_err: list[int] = []

        def fake_post_err(url, json=None, timeout=10):
            resp = MagicMock()
            resp.ok = True
            resp.status_code = 200
            if url.endswith("/sendMessage"):
                resp.json.return_value = {"ok": True, "result": {"message_id": 300}}
            elif url.endswith("/deleteMessage"):
                deleted_err.append(int(json["message_id"]))
                resp.json.return_value = {"ok": True, "result": True}
            return resp

        def boom():
            raise RuntimeError("boom")

        with patch("notifier.requests.post", side_effect=fake_post_err):
            with self.assertRaises(RuntimeError):
                run_with_service_cleanup(cfg, [{"type": "setChatTitle", "run": boom}])
        self.assertEqual(deleted_err, [300])

        # 5. sync_dashboard_and_title groups pinChatMessage + setChatTitle into ONE beacon pair
        st = _merge_defaults({"pinned_message_id": None, "last_chat_title": None})
        calls_sync: list[str] = []
        id_gen = iter([400, 401, 404])  # 400=dashboard msg, 401=beacon1, 404=beacon2
        deleted_sync: list[int] = []

        def fake_sync_post(url, json=None, timeout=10):
            ep = url.rsplit("/", 1)[-1]
            calls_sync.append(ep)
            resp = MagicMock()
            resp.ok = True
            resp.status_code = 200
            if ep == "sendMessage":
                resp.json.return_value = {"ok": True, "result": {"message_id": next(id_gen)}}
            elif ep == "deleteMessage":
                deleted_sync.append(int(json["message_id"]))
                resp.json.return_value = {"ok": True, "result": True}
            else:
                resp.json.return_value = {"ok": True, "result": True}
            return resp

        with patch("notifier.requests.post", side_effect=fake_sync_post):
            pid, dnote, tnote = sync_dashboard_and_title(
                cfg, st, "DTEK_ONLY", {"status": "on"}, None, "<b>dash</b>"
            )
        self.assertEqual((pid, dnote, tnote), (400, "pinned_new", "updated"))
        self.assertEqual(calls_sync.count("sendMessage"), 3)  # 1 dashboard + 2 beacons (not 4!)
        self.assertEqual(deleted_sync, [401, 402, 403, 404])

        # Next run when title unchanged and pinned_message_id exists: editMessageText only, ZERO beacons
        calls_sync.clear()
        with patch("notifier.requests.post", side_effect=fake_sync_post):
            pid2, dnote2, tnote2 = sync_dashboard_and_title(
                cfg, st, "DTEK_ONLY", {"status": "on"}, None, "<b>dash2</b>"
            )
        self.assertEqual((pid2, dnote2, tnote2), (400, "edited", "unchanged"))
        self.assertEqual(calls_sync, ["editMessageText"])


if __name__ == "__main__":
    unittest.main()
