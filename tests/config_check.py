"""
Checks that every connected model loads its own config.

    python tests/config_check.py
"""

import os
import sys
import types

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from device_config import (  # noqa: E402
    DEFAULT_PROTOCOL, find_config_interface, load_protocol, resolve_config_path, send_command,
)

V = 0x3151
CASES = [
    ({(V, 0x5030, "X68PRO HE")}, "key_config.json"),
    ({(V, 0x502D, "X68HE")}, "x68he_502d.json"),
    # Same VID/PID: the USB product name picks the model
    ({(V, 0x5029, "Gaming Keyboard")}, "x98he_5029.json"),
    ({(V, 0x5029, "R68HE")}, "r68he_5029.json"),
    ({(V, 0x5029, "R85HE")}, "r85he_5029.json"),
    ({(V, 0x5029)}, "r68he_5029.json"),  # no product name: first 0x5029 config
    ({(0x0B05, 0x1C2F, "ROG FALCATA")}, "rog_falcata_1c2f.json"),
    (set(), "key_config.json"),
]

failures = 0
for connected, expected in CASES:
    got = os.path.basename(resolve_config_path(ROOT, connected))
    ok = got == expected
    failures += not ok
    print(("ok   " if ok else "FAIL ") + f"{sorted(connected)} -> {got} (expected {expected})")


def check(name, ok):
    global failures
    failures += not ok
    print(("ok   " if ok else "FAIL ") + name)


# Protocol fields of the ASUS ROG Falcata (output report, keep-alive, no disable)
falcata = load_protocol(os.path.join(ROOT, "devices", "rog_falcata_1c2f.json"))
check("falcata transport output", falcata["transport"] == "output")
check("falcata enable 51 61", falcata["enable_cmd"][:2] == [0x51, 0x61] and len(falcata["enable_cmd"]) == 64)
check("falcata no disable", falcata["disable_cmd"] == [])
check("falcata keep-alive", falcata["keepalive_s"] == 25)
check("falcata interface 0xFF00", (falcata["config_usage_page"], falcata["config_usage"]) == (0xFF00, 1))
sonix = load_protocol(os.path.join(ROOT, "devices", "r68he_5029.json"))
check("sonix keeps defaults", sonix["transport"] == "feature" and sonix["keepalive_s"] == 0
      and len(sonix["disable_cmd"]) == 64)
check("missing file gives defaults", load_protocol("/nonexistent") == DEFAULT_PROTOCOL)


# Interface selection
def dev(path, page, usage):
    return types.SimpleNamespace(device_path=path, hid_caps=types.SimpleNamespace(usage_page=page, usage=usage))


asus = [dev("kbd", 0x0001, 6), dev("ffc0", 0xFFC0, 1), dev("ff00", 0xFF00, 1)]
check("falcata interface found", find_config_interface(asus, 0xFF00, 1) == "ff00")
check("no mi_02 fallback for other pages",
      find_config_interface([dev("x&mi_02", 0, 0)], 0xFF00, 1) is None)
check("sonix mi_02 fallback", find_config_interface([dev("x&mi_02", 0, 0)]) == "x&mi_02")

# send_command picks the HID call from the transport
calls = []
fake_hid = types.SimpleNamespace(HidD_SetFeature=lambda h, b, n: calls.append("feature") or 1,
                                 HidD_SetOutputReport=lambda h, b, n: calls.append("output") or 1)
flags = []
pending = {"error": 997, "wait": 0}  # WriteFile returns pending, then completes
fake_k32 = types.SimpleNamespace(
    CreateFileW=lambda path, acc, share, sec, disp, fl, tmpl: flags.append(fl) or 1,
    CloseHandle=lambda h: 1, CreateEventW=lambda *a: 9, CancelIo=lambda h: calls.append("cancel"),
    WriteFile=lambda *a: calls.append("write") and 0, GetLastError=lambda: pending["error"],
    WaitForSingleObject=lambda *a: pending["wait"], GetOverlappedResult=lambda *a: 1)
check("output transport uses overlapped WriteFile",
      send_command(fake_hid, fake_k32, "p", falcata["enable_cmd"], "output")
      and calls == ["write"] and flags == [0x40000000])
pending["wait"] = 0x102  # WAIT_TIMEOUT
calls.clear()
check("write timeout cancels and falls back to SetOutputReport",
      send_command(fake_hid, fake_k32, "p", falcata["enable_cmd"], "output")
      and calls == ["write", "cancel", "output"])
calls.clear()
check("feature transport", send_command(fake_hid, fake_k32, "p", sonix["enable_cmd"], "feature") and calls[-1] == "feature")
check("empty command sends nothing", send_command(fake_hid, fake_k32, "p", [], "output") and len(calls) == 1)
check("no path fails", not send_command(fake_hid, fake_k32, None, falcata["enable_cmd"], "output"))

print(f"\n{failures} failure(s)")
sys.exit(1 if failures else 0)
