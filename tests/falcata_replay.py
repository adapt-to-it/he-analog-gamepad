"""
Headless check of the ASUS ROG Falcata protocol in virtual_gamepad.

A fake Falcata is "connected" with the three HID interfaces seen in issue #19.
Reports have the shape of the Gear Link capture: report 3 "7e <key> 00 <lo> <hi>".

    python tests/falcata_replay.py   (any Python with tkinter, e.g. python3.14 on macOS)
"""

import ctypes
import os
import sys
import tempfile
import time
import types

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

SENT = []  # (call, first two bytes, path)
ctypes.WinDLL = lambda name: types.SimpleNamespace(
    timeBeginPeriod=lambda x: 0, timeEndPeriod=lambda x: 0,
    CreateFileW=lambda path, *a: path, CloseHandle=lambda h: 1,
    HidD_SetFeature=lambda h, buf, n: SENT.append(("feature", bytes(buf._obj)[1:3], h)) or 1,
    HidD_SetOutputReport=lambda h, buf, n: SENT.append(("set-output", bytes(buf._obj)[1:3], h)) or 1,
    # Overlapped WriteFile: completes immediately unless WRITE_OK is False
    CreateEventW=lambda *a: 7, GetLastError=lambda: 5, WaitForSingleObject=lambda *a: 0,
    CancelIo=lambda h: 1, GetOverlappedResult=lambda *a: 1,
    WriteFile=lambda h, buf, n, w, ov: WRITE_OK and (SENT.append(("output", bytes(buf._obj)[1:3], h)) or 1))
WRITE_OK = True


class FakeDevice:
    vendor_id, product_id, product_name = 0x0B05, 0x1C2F, "ROG FALCATA"

    def __init__(self, path, page, usage):
        self.device_path = path
        self.hid_caps = types.SimpleNamespace(usage_page=page, usage=usage)

    def is_plugged(self): return True
    def open(self): pass
    def close(self): pass
    def set_raw_data_handler(self, h): pass


DEVICES = [FakeDevice("kbd", 0x0001, 6), FakeDevice("ffc0", 0xFFC0, 1), FakeDevice("ff00", 0xFF00, 1)]
hid = types.ModuleType("pywinusb.hid")
hid.find_all_hid_devices = lambda: list(DEVICES)
pywinusb = types.ModuleType("pywinusb")
pywinusb.hid = hid
vg = types.ModuleType("vgamepad")
vg.XUSB_BUTTON = types.SimpleNamespace()
vg.VX360Gamepad = lambda: types.SimpleNamespace(**{n: (lambda *a, **k: None) for n in (
    "left_joystick_float", "right_joystick_float", "left_trigger_float",
    "right_trigger_float", "press_button", "release_button", "update", "reset")})
sys.modules.update({"pywinusb": pywinusb, "pywinusb.hid": hid, "vgamepad": vg})

import tkinter as tk  # noqa: E402
import virtual_gamepad as V  # noqa: E402

V.GAMEPAD_CONFIG_PATH = os.path.join(tempfile.mkdtemp(), "gamepad_config.json")
failures = []


def check(cond, msg):
    print(("ok   " if cond else "FAIL ") + msg)
    if not cond:
        failures.append(msg)


def pump(seconds):
    end = time.time() + seconds
    while time.time() < end:
        root.update()
        time.sleep(0.02)


def report(*data):
    return list(data) + [0] * (21 - len(data))


root = tk.Tk()
app = V.GamepadApp(root)
check(V.DEVICE_NAME == "ROG Falcata", f"Falcata config loaded ({V.DEVICE_NAME})")
check(app.config_path == "ff00", f"commands go to the 0xFF00 interface ({app.config_path})")

app._activate()
check(SENT and SENT[-1] == ("output", b"\x51\x61", "ff00"), f"ENABLE is output report 51 61 ({SENT})")

# Gear Link capture: W pressed to 1.08 mm, then to 3.50 mm, then released
app._hid_handler(report(3, 0x7E, 0x12, 0, 0x6C, 0))
check(app.kb_state.snapshot().get("W") == 108, "W at 108")
app._hid_handler(report(3, 0x7E, 0x12, 0, 0x5E, 0x01))
check(app.kb_state.snapshot().get("W") == 350, "W at 350")
app._hid_handler(report(3, 0x71, 0, 0, 0x10))       # digital NKRO report: ignored
app._hid_handler(report(0, 0xFF, 0xAA))              # vendor status report: ignored
check(app.kb_state.snapshot().get("W") == 350, "other reports ignored")
app._hid_handler(report(3, 0x7E, 0x12, 0, 0, 0))
check(app.kb_state.snapshot().get("W") == 0, "W released")

# Keep-alive: ENABLE renewed once keepalive_s has passed
app.enable_retries = 0
count = len(SENT)
app.enable_sent -= V.KEEPALIVE_S + 1
pump(1.3)
check(len(SENT) == count + 1 and SENT[-1][1] == b"\x51\x61", f"keep-alive re-sends ENABLE ({SENT[count:]})")
pump(1.3)
check(len(SENT) == count + 1, "no extra keep-alive before the interval")

# No disable command known: deactivate sends nothing
count = len(SENT)
app._deactivate()
check(len(SENT) == count, "deactivate sends no command")
check(all(c == "output" for c, _, _ in SENT), "no feature report ever sent")

# WriteFile failing: falls back to HidD_SetOutputReport
WRITE_OK = False
SENT.clear()
app._send_feature(V.ENABLE_CMD)
check(SENT == [("set-output", b"Qa", "ff00")], f"WriteFile failure falls back to SetOutputReport ({SENT})")

app.running = False
root.destroy()

# key_mapper_gui saving the mapping keeps the ASUS protocol (issue #19: the saved
# file lost "transport", so virtual_gamepad sent a feature report and showed ENABLE FAILED)
import json  # noqa: E402
import shutil  # noqa: E402
import key_mapper_gui as K  # noqa: E402
from device_config import load_protocol  # noqa: E402

saved_path = os.path.join(tempfile.mkdtemp(), "rog_falcata_1c2f.json")
shutil.copy(os.path.join(ROOT, "devices", "rog_falcata_1c2f.json"), saved_path)
original = load_protocol(saved_path)
K.CONFIG_PATH = saved_path
K.messagebox.showinfo = lambda *a, **k: None
mapper = types.SimpleNamespace(mapping={"W": 18, "A": 31}, max_peak=350,
                               instr_label=types.SimpleNamespace(config=lambda **k: None),
                               _saved_note=K.KeyMapperGUI._saved_note)
K.KeyMapperGUI._save_config(mapper)
check(load_protocol(saved_path) == original, "mapper save keeps every protocol field")
saved_note = json.load(open(saved_path))["protocol"]["note"]
check(saved_note.startswith("From ROG Gear Link"), "mapper save keeps the protocol note")
print(f"\n{len(failures)} failure(s)")
sys.exit(1 if failures else 0)
