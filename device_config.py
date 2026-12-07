"""
Device identification shared by the key mapper and the virtual gamepad.
Reads VID/PID and protocol values from key_config.json so a config exported by
the capture page (tools/capture/) for another model works without code changes.
"""

import glob
import json
import os

DEFAULT_VID = 0x3151
DEFAULT_PID = 0x5030
DEFAULT_NAME = "X68PRO HE"

DEFAULT_PROTOCOL = {
    "enable_cmd": [0x1B, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0xE3] + [0x00] * 56,
    "disable_cmd": [0x1B, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xE4] + [0x00] * 56,
    "report_id": 5,
    "prefix": 0x1B,
    "analog_byte_lo": 2,
    "analog_byte_hi": 3,
    "key_id_byte": 4,
    "analog_max": 350,
    # How commands reach the keyboard: "feature" (HidD_SetFeature, Sonix) or
    # "output" (WriteFile on the interrupt OUT endpoint, like WebHID sendReport;
    # falls back to HidD_SetOutputReport; e.g. ASUS ROG).
    "transport": "feature",
    # HID usage of the interface that receives the commands.
    "config_usage_page": 0xFFFF,
    "config_usage": 0x0002,
    # Seconds between re-sends of enable_cmd while analog mode is on; 0 = never.
    # ASUS keyboards drop analog mode unless it is renewed.
    "keepalive_s": 0,
}

TRANSPORTS = ("feature", "output")

# Sonix vendor config channel: usage page 0xFFFF, usage 0x0002 (feature report).
CONFIG_USAGE_PAGE = DEFAULT_PROTOCOL["config_usage_page"]
CONFIG_USAGE = DEFAULT_PROTOCOL["config_usage"]


def _read_json(path):
    try:
        with open(path) as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def load_device_ids(path):
    """Return (vid, pid, name) from the "device" section of key_config.json.

    Falls back to the X68PRO HE values when the file or a field is missing.
    """
    device = _read_json(path).get("device")
    if not isinstance(device, dict):
        return DEFAULT_VID, DEFAULT_PID, DEFAULT_NAME
    try:
        vid = int(device.get("vid_int", DEFAULT_VID))
        pid = int(device.get("pid_int", DEFAULT_PID))
    except (ValueError, TypeError):
        return DEFAULT_VID, DEFAULT_PID, DEFAULT_NAME
    return vid, pid, device.get("name") or DEFAULT_NAME


def load_protocol(path):
    """Return the "protocol" section merged over the X68PRO HE defaults.

    An empty disable_cmd means the keyboard has no disable command: nothing is sent.
    """
    protocol = dict(DEFAULT_PROTOCOL)
    section = _read_json(path).get("protocol")
    if isinstance(section, dict):
        for key, default in DEFAULT_PROTOCOL.items():
            value = section.get(key)
            if key == "transport":
                if value in TRANSPORTS:
                    protocol[key] = value
            elif isinstance(default, list):
                if isinstance(value, list) and (len(value) == 64 or (key == "disable_cmd" and not value)):
                    protocol[key] = [int(b) & 0xFF for b in value]
            elif isinstance(value, (int, float)) and value > 0:
                protocol[key] = int(value)
    return protocol


def resolve_config_path(base_dir, connected):
    """Pick the config for the keyboard that is plugged in.

    connected holds (vid, pid, product_name) tuples; (vid, pid) also works.
    Checks key_config.json first, then devices/*.json. Some models share
    VID and PID (R68 HE and X98 HE are both 0x3151:0x5029), so a config with
    "device.product_name" matches only the keyboard with that USB product
    name. Order of preference:
      1. VID, PID and product name match;
      2. VID and PID match, the config has no product name;
      3. VID and PID match, the product name differs (unknown model).
    Returns key_config.json when no VID/PID matches.
    """
    ids = {(c[0], c[1]) for c in connected}
    products = {(c[0], c[1], (c[2] or "").strip()) for c in connected if len(c) > 2}
    default = os.path.join(base_dir, "key_config.json")
    candidates = [default] + sorted(glob.glob(os.path.join(base_dir, "devices", "*.json")))
    generic = other = None
    for path in candidates:
        if not os.path.exists(path):
            continue
        vid, pid, _ = load_device_ids(path)
        if (vid, pid) not in ids:
            continue
        device = _read_json(path).get("device")
        product = device.get("product_name") if isinstance(device, dict) else None
        if not product:
            generic = generic or path
        elif (vid, pid, product.strip()) in products:
            return path
        else:
            other = other or path
    return generic or other or default


def find_config_interface(opened_devices, usage_page=CONFIG_USAGE_PAGE, usage=CONFIG_USAGE):
    """Return the device path of the vendor config channel, or None.

    Matches the HID usage first. For the Sonix channel, falls back to the
    mi_02 interface used by the X68PRO HE when the capabilities are not available.
    """
    for d in opened_devices:
        caps = getattr(d, "hid_caps", None)
        if caps and caps.usage_page == usage_page and caps.usage == usage:
            return d.device_path
    if (usage_page, usage) != (CONFIG_USAGE_PAGE, CONFIG_USAGE):
        return None
    for d in opened_devices:
        if "mi_02" in d.device_path.lower():
            return d.device_path
    return None


def send_command(hid_dll, kernel32, path, cmd, transport):
    """Send a 64-byte command with report ID 0 to the HID interface at path.

    hid_dll and kernel32 are the ctypes WinDLLs of the caller. An empty cmd
    sends nothing and counts as sent. Returns True on success.
    """
    if not cmd:
        return True
    if not path:
        return False
    import ctypes
    overlapped = 0x40000000 if transport == "output" else 0  # FILE_FLAG_OVERLAPPED
    h = kernel32.CreateFileW(path, 0xC0000000, 0x03, None, 3, overlapped, None)
    if h in (-1, ctypes.c_void_p(-1).value):
        return False
    buf = (ctypes.c_byte * 65)()
    for i in range(64):
        buf[i + 1] = ctypes.c_byte(cmd[i] & 0xFF).value
    try:
        if transport == "output":
            # WriteFile goes to the interrupt OUT endpoint, like WebHID sendReport
            # (ROG Gear Link). Some firmware ignores SET_REPORT on the control pipe.
            if _write_report(kernel32, h, buf):
                return True
            return bool(hid_dll.HidD_SetOutputReport(h, ctypes.byref(buf), 65))
        return bool(hid_dll.HidD_SetFeature(h, ctypes.byref(buf), 65))
    finally:
        kernel32.CloseHandle(h)


def _write_report(kernel32, h, buf, timeout_ms=1000):
    """Overlapped WriteFile of buf on h, waiting at most timeout_ms. Returns True on success."""
    import ctypes

    class OVERLAPPED(ctypes.Structure):
        _fields_ = [("Internal", ctypes.c_size_t), ("InternalHigh", ctypes.c_size_t),
                    ("Offset", ctypes.c_uint32), ("OffsetHigh", ctypes.c_uint32),
                    ("hEvent", ctypes.c_void_p)]

    ov = OVERLAPPED()
    ov.hEvent = kernel32.CreateEventW(None, 1, 0, None)
    if not ov.hEvent:
        return False
    try:
        written = ctypes.c_uint32(0)
        if kernel32.WriteFile(h, ctypes.byref(buf), len(buf), None, ctypes.byref(ov)):
            return True
        if kernel32.GetLastError() != 997:  # ERROR_IO_PENDING
            return False
        if kernel32.WaitForSingleObject(ov.hEvent, timeout_ms) != 0:  # WAIT_OBJECT_0
            kernel32.CancelIo(h)
            return False
        return bool(kernel32.GetOverlappedResult(h, ctypes.byref(ov), ctypes.byref(written), 0))
    finally:
        kernel32.CloseHandle(ov.hEvent)
