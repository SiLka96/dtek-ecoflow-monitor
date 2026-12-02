import pathlib
import sys
import unittest
from datetime import datetime
from zoneinfo import ZoneInfo

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

from config import Config
from dtek_parser import calculate_hours_off, hours_dict_to_slots
from dtek_tg_monitor import is_odesa_alert_post, parse_dtek_tg_posts
from ecoflow_client import _pick_numeric, flatten_params
from ecoflow_controller import plan_ecoflow_actions
from notifier import (
    build_pinned_dashboard,
    compute_schedule_diff,
    determine_chat_title,
    is_quiet_hours,
    translate_dtek_text,
)
from state_store import _merge_defaults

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


if __name__ == "__main__":
    unittest.main()
