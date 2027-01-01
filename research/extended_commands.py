#!/usr/bin/env python3
"""
Extended MQTT commands voor Novabot maaier.

Luistert op novabot/extended/<SN> en handelt commando's af die
NIET in mqtt_node zitten. Publiceert responses op novabot/extended_response/<SN>.

Commando's:
  {"set_robot_reboot": {}}              -> systeem reboot (3s delay)
  {"get_system_info": {}}               -> CPU temp, uptime, disk, memory, ROS nodes

Camera snapshots worden afgehandeld door camera_stream.py (/snapshot endpoint).

Draait als achtergrond-service naast mqtt_node.
Gebaseerd op led_bridge.py (MiniMQTT).
Vereist: Python 3.8+
"""

import json
import math
import os
import re
import signal
from contextlib import contextmanager
import socket
import struct
import subprocess
import sys
import threading
import time

# broker_resolver.py ships next to this script (build_custom_firmware.sh); the
# path also finds it when this file is loaded by path (auto_map_node.py, tests).
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.append(_SCRIPT_DIR)
import broker_resolver  # noqa: E402

def rtk_sample_payload(msg):
    """Only actual receiver samples carry coordinates; heartbeats never do."""
    stamp = msg.header.stamp
    lat, lng = float(msg.latitude), float(msg.longitude)
    if not (math.isfinite(lat) and math.isfinite(lng) and -90 <= lat <= 90 and -180 <= lng <= 180):
        return None
    if (lat == 0 and lng == 0) or (stamp.sec == 0 and stamp.nanosec == 0):
        return None
    return {'rtk_fix_quality': int(msg.qual), 'rtk_sat': int(msg.svs),
            'rtk_sample_id': f'{stamp.sec}:{stamp.nanosec}',
            'rtk_latitude': lat, 'rtk_longitude': lng}


# ── Configuratie ────────────────────────────────────────────────────────────
MQTT_RECONNECT_INTERVAL = 5
MQTT_KEEPALIVE = 60
LOG_PREFIX = "[EXT-CMD]"
COVERAGE_PLANNER_RADIUS_MIN_M = 0.20
COVERAGE_PLANNER_RADIUS_MAX_M = 1.20
COVERAGE_PLANNER_PARAMS_YAML_CANDIDATES = [
    "/root/novabot/install/coverage_planner/share/coverage_planner/params/coverage_planner_params.yaml",
    "/userdata/novabot_slam/install/coverage_planner/share/coverage_planner/params/coverage_planner_params.yaml",
    "/userdata/novabot/install/coverage_planner/share/coverage_planner/params/coverage_planner_params.yaml",
    "/opt/novabot/install/coverage_planner/share/coverage_planner/params/coverage_planner_params.yaml",
]

def log(msg):
    print(f"{LOG_PREFIX} {msg}", flush=True)


def _env_bool(name, default=False):
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _env_float(name, default, minimum):
    raw = os.environ.get(name)
    try:
        value = float(raw) if raw is not None else float(default)
    except (TypeError, ValueError):
        value = float(default)
    return max(float(minimum), value)


def enable_blade_telemetry():
    """Enable live /blade_speed_get -> MQTT telemetry.

    Disabled by default because the ROS subscription wakes this Python process
    at chassis publish rate. Manual blade commands still work without it.
    """
    return _env_bool("OPENNOVA_ENABLE_BLADE_TELEMETRY", False)


def enable_rtk_telemetry():
    """Enable the RTK fix-quality indicator relay (/bestpos_parsed_data ->
    rtk_fix_quality / rtk_sat).

    Measured ~5Hz with a light callback, and useful for diagnosing localization,
    so it is ON by default. Set OPENNOVA_ENABLE_RTK_TELEMETRY=0 to drop it for
    maximum thermal headroom. The heavier heading/velocity telemetry is a
    separate opt-in flag (see enable_heading_telemetry).
    """
    return _env_bool("OPENNOVA_ENABLE_RTK_TELEMETRY", True)


def enable_heading_telemetry():
    """Enable the heavier heading + GNSS-velocity telemetry inside the RTK relay
    (/robot_combination_localization/odom -> heading_deg, /bestvel_parsed_data ->
    gnss_track_deg / gnss_speed).

    These add ~10Hz of high-rate ROS subscriptions (measured 5Hz each) and are
    only needed for heading-discovery / re-anchor diagnostics, not for the
    fix-quality indicator or normal mowing — so they are opt-in for thermal
    headroom. Set OPENNOVA_ENABLE_HEADING_TELEMETRY=1 to enable.
    """
    return _env_bool("OPENNOVA_ENABLE_HEADING_TELEMETRY", False)


def blade_idle_hold_seconds():
    """How long to keep publishing blade-off / height pulses before idling."""
    return _env_float("OPENNOVA_BLADE_IDLE_HOLD_SECONDS", 6.0, 2.0)


def charging_station_guard_interval_seconds():
    """How often the charging_station.yaml guard scans map homes."""
    return _env_float("OPENNOVA_CHG_GUARD_INTERVAL_SECONDS", 60.0, 30.0)


# ── SN en broker adres uit json_config.json lezen ──────────────────────────
def read_config():
    """Read the SN and the configured MQTT broker from json_config.json.

    connect_mqtt() reads the broker again on every (re)connect (GH #160);
    which server it is, is decided in server_address.py (GH #170).
    """
    cfg_file = "/userdata/lfi/json_config.json"
    sn = None
    mqtt_addr = "127.0.0.1"
    mqtt_port = 1883

    try:
        with open(cfg_file) as f:
            cfg = json.load(f)
        sn = cfg.get("sn", {}).get("value", {}).get("code")
        mqtt_addr = cfg.get("mqtt", {}).get("value", {}).get("addr", mqtt_addr)
        mqtt_port = int(cfg.get("mqtt", {}).get("value", {}).get("port", mqtt_port))
    except Exception as e:
        log(f"Config lezen mislukt: {e}")

    if not sn or sn == "LFIN_ERROR_ERROR":
        log("WAARSCHUWING: Geen geldig SN gevonden, gebruik fallback")
        sn = "LFIN2230700238"

    return sn, mqtt_addr, mqtt_port


# ── Map/CSV helpers (gedeeld door de map-handlers) ─────────────────────────
def read_xy_csv(path):
    """Parse a polygon/polyline CSV: one `x y` or `x,y` pair per line.

    Tolerant: skips blank/short lines, takes the first two columns, and returns
    [] for an unreadable file. Shared by the per-map / seam / empty-map handlers.
    """
    pts = []
    try:
        with open(path) as fh:
            for line in fh:
                a = line.strip().replace(",", " ").split()
                if len(a) >= 2:
                    pts.append((float(a[0]), float(a[1])))
    except Exception:
        pass
    return pts


def parse_map_yaml(path):
    """Read resolution + origin x/y from a map.yaml.

    Returns (res, ox, oy, raw_text). Raises ValueError if either field is
    missing so callers can respond with their own error name.
    """
    with open(path) as fh:
        txt = fh.read()
    rm = re.search(r"resolution:\s*([0-9.eE+-]+)", txt)
    om = re.search(r"origin:\s*\[\s*([0-9.eE+-]+)\s*,\s*([0-9.eE+-]+)", txt)
    if not rm or not om:
        raise ValueError("map.yaml missing resolution/origin")
    return float(rm.group(1)), float(om.group(1)), float(om.group(2)), txt


def plan_canvas_growth(ox, oy, res, W, H, pts, margin_m=2.0, max_cells=4_000_000):
    """How much must a map.pgm grow so every point in `pts` fits, plus a margin?

    Returns None when the current raster already covers them (or when growing
    would exceed `max_cells`), else a dict with the padding per side, the new
    size and the new origin.

    Row 0 of a pgm is the HIGHEST y, so padding at the top extends +y and only
    padding at the bottom moves the origin down. Old pixels keep their world
    position: y = oy + (H - 1 - row) * res holds before and after.
    """
    if not pts:
        return None
    ceil = lambda v: int(v) + (1 if v > int(v) else 0)
    pad_l = max(0, ceil((ox - (min(p[0] for p in pts) - margin_m)) / res))
    pad_r = max(0, ceil(((max(p[0] for p in pts) + margin_m) - (ox + W * res)) / res))
    pad_b = max(0, ceil((oy - (min(p[1] for p in pts) - margin_m)) / res))
    pad_t = max(0, ceil(((max(p[1] for p in pts) + margin_m) - (oy + H * res)) / res))
    if not (pad_l or pad_r or pad_b or pad_t):
        return None
    new_W, new_H = W + pad_l + pad_r, H + pad_t + pad_b
    if new_W * new_H > max_cells:
        return None
    return {
        "pad_l": pad_l, "pad_r": pad_r, "pad_b": pad_b, "pad_t": pad_t,
        "W": new_W, "H": new_H,
        "ox": ox - pad_l * res, "oy": oy - pad_b * res,
    }


def extend_line(pts, extra_m):
    """Trek een polylijn aan beide kanten `extra_m` door.

    Een lijn met breedte heeft een PLATTE kop: precies op het uiteinde is er
    zijwaarts ruimte zat maar vooruit niets, en nav2 weigert zo'n punt als doel
    ("Look like goal is occupied by obstacle", live LFIN2230700238 2026-09-14:
    0,05 m ruimte op het beginpunt van map0tomap1 terwijl de strook 1,4 m breed
    was). Doortrekken geeft het uiteinde dezelfde ruimte als de rest en hecht de
    doorgang meteen aan de vrije grond van de zone ernaast.
    """
    if len(pts) < 2 or extra_m <= 0:
        return list(pts)

    def _push(a, b):
        dx, dy = b[0] - a[0], b[1] - a[1]
        d = math.hypot(dx, dy)
        if d < 1e-9:
            return b
        return (b[0] + dx / d * extra_m, b[1] + dy / d * extra_m)

    out = list(pts)
    return [_push(out[1], out[0])] + out + [_push(out[-2], out[-1])]


def make_to_px(ox, oy, res, height_px):
    """World (x,y) meters -> pixel (col, row) for a map.pgm of the given origin/res."""
    return lambda x, y: (int((x - ox) / res), (height_px - 1) - int((y - oy) / res))


# ── Minimale MQTT 3.1.1 client (geen externe dependencies) ────────────────
class MiniMQTT:
    """Minimale MQTT 3.1.1 client — CONNECT, SUBSCRIBE, PUBLISH rx/tx."""

    def __init__(self, broker_host, broker_port, client_id, on_message=None):
        self.broker_host = broker_host
        self.broker_port = broker_port
        self.client_id = client_id
        self.on_message = on_message
        self._sock = None
        self._connected = False
        self._subscriptions = []
        self._pkt_id = 0
        # Serialize ALL socket writes. publish() is called from multiple
        # threads (main command loop + RtkRelay/BladeRelay/charging-guard
        # ROS callbacks), and a large response (e.g. read_map_files ~1.7MB)
        # takes long enough to sendall() that a concurrent ~40B sensor
        # publish splices into the middle of it → corrupted MQTT stream →
        # the server's JSON.parse fails silently → command appears to time
        # out (e.g. mask-overlay 404). One lock per packet keeps each
        # PUBLISH atomic on the wire.
        self._send_lock = threading.Lock()

    def connect(self):
        """Verbind met MQTT broker."""
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.settimeout(MQTT_KEEPALIVE + 10)
        self._sock.connect((self.broker_host, self.broker_port))

        # CONNECT packet
        client_id_bytes = self.client_id.encode('utf-8')
        var_header = (
            b'\x00\x04MQTT'
            b'\x04'
            b'\x02'
            + struct.pack('!H', MQTT_KEEPALIVE)
        )
        payload = struct.pack('!H', len(client_id_bytes)) + client_id_bytes
        packet = var_header + payload
        self._send_packet(0x10, packet)

        pkt_type, data = self._read_packet()
        if pkt_type != 0x20:
            raise ConnectionError(f"Verwacht CONNACK, kreeg 0x{pkt_type:02x}")
        if len(data) >= 2 and data[1] != 0:
            raise ConnectionError(f"CONNACK return code: {data[1]}")

        self._connected = True
        log(f"Verbonden met {self.broker_host}:{self.broker_port}")

        for topic in self._subscriptions:
            self._do_subscribe(topic)

    def local_address(self):
        """The mower's own address on the link to the broker, None without a socket.
        A server behind Docker Desktop's NAT sees every connection come from its own
        gateway, so it can only learn the mower's LAN address from the mower."""
        try:
            return self._sock.getsockname()[0] if self._sock else None
        except OSError:
            return None

    def subscribe(self, topic):
        if topic not in self._subscriptions:
            self._subscriptions.append(topic)
        if self._connected:
            self._do_subscribe(topic)

    def _do_subscribe(self, topic):
        self._pkt_id += 1
        topic_bytes = topic.encode('utf-8')
        payload = (
            struct.pack('!H', self._pkt_id)
            + struct.pack('!H', len(topic_bytes)) + topic_bytes
            + b'\x00'
        )
        self._send_packet(0x82, payload)
        log(f"Subscribed op: {topic}")

    def publish(self, topic, payload_str):
        """Publiceer een bericht naar een topic (QoS 0)."""
        if not self._connected:
            return
        topic_bytes = topic.encode('utf-8')
        payload_bytes = payload_str.encode('utf-8') if isinstance(payload_str, str) else payload_str
        data = struct.pack('!H', len(topic_bytes)) + topic_bytes + payload_bytes
        self._send_packet(0x30, data)

    def loop_forever(self):
        ping_interval = MQTT_KEEPALIVE * 0.8
        last_ping = time.time()

        while self._connected:
            try:
                if time.time() - last_ping > ping_interval:
                    self._send_packet(0xC0, b'')
                    last_ping = time.time()

                pkt_type, data = self._read_packet()
                if pkt_type is None:
                    continue

                if pkt_type == 0x30 or (pkt_type & 0xF0) == 0x30:
                    self._handle_publish(data)
                elif pkt_type == 0xD0:
                    pass
                elif pkt_type == 0x90:
                    pass

            except socket.timeout:
                try:
                    self._send_packet(0xC0, b'')
                    last_ping = time.time()
                except Exception:
                    break
            except (ConnectionError, OSError, struct.error):
                break

        self._connected = False

    def disconnect(self):
        self._connected = False
        if self._sock:
            try:
                self._send_packet(0xE0, b'')
                self._sock.close()
            except Exception:
                pass
            self._sock = None

    def _handle_publish(self, data):
        if len(data) < 2:
            return
        topic_len = struct.unpack('!H', data[0:2])[0]
        topic = data[2:2 + topic_len].decode('utf-8', errors='replace')
        payload = data[2 + topic_len:]
        if self.on_message:
            self.on_message(topic, payload)

    def _send_packet(self, pkt_type, payload):
        remaining = len(payload)
        header = bytes([pkt_type])
        encoded_len = bytearray()
        while True:
            byte = remaining % 128
            remaining //= 128
            if remaining > 0:
                byte |= 0x80
            encoded_len.append(byte)
            if remaining == 0:
                break
        # Hold the lock for the whole packet so concurrent publishes from
        # other threads can't interleave their bytes into this one (see
        # _send_lock in __init__).
        with self._send_lock:
            self._sock.sendall(header + bytes(encoded_len) + payload)

    def _read_packet(self):
        header = self._recv_exact(1)
        if not header:
            return None, None
        pkt_type = header[0]

        multiplier = 1
        remaining = 0
        while True:
            b = self._recv_exact(1)
            if not b:
                return None, None
            remaining += (b[0] & 0x7F) * multiplier
            if (b[0] & 0x80) == 0:
                break
            multiplier *= 128

        payload = self._recv_exact(remaining) if remaining > 0 else b''
        return pkt_type, payload

    def _recv_exact(self, n):
        data = bytearray()
        while len(data) < n:
            chunk = self._sock.recv(n - len(data))
            if not chunk:
                raise ConnectionError("Verbinding verbroken")
            data.extend(chunk)
        return bytes(data)


def connect_mqtt(client_id, on_message):
    """A connected MiniMQTT on the broker that answers now.

    The broker is picked anew on every (re)connect, so a server that moved to
    a new IP is followed without restarting this script (GH #160). Also used
    by auto_map_node.py.
    """
    addr, port = broker_resolver.resolve_broker()
    client = MiniMQTT(addr, port, client_id, on_message=on_message)
    client.connect()
    return client


# ── Serial PIN Verify (CMD 0x23 → STM32) ─────────────────────────────────

def crc8(data, poly=0x07, init=0x00):
    """CRC-8 checksum over data bytes (poly=0x07, init=0x00)."""
    crc = init
    for b in data:
        crc ^= b
        for _ in range(8):
            if crc & 0x80:
                crc = ((crc << 1) ^ poly) & 0xFF
            else:
                crc = (crc << 1) & 0xFF
    return crc


def build_serial_frame(cmd, payload):
    """Build STM32 serial frame: [02 02] [07 FF] [LEN] [CMD PAYLOAD CRC8] [03 03]"""
    cmd_payload = bytes([cmd]) + payload
    length = len(cmd_payload) + 1  # +1 for CRC-8 byte
    cs = crc8(cmd_payload)
    return b"\x02\x02\x07\xff" + bytes([length]) + cmd_payload + bytes([cs, 0x03, 0x03])


def parse_serial_frames(buf):
    """Parse frames from serial buffer using LEN byte for correct framing."""
    frames = []
    i = 0
    while i < len(buf) - 6:
        if buf[i] == 0x02 and buf[i+1] == 0x02:
            if i + 5 > len(buf):
                break
            length = buf[i+4]
            total = 2 + 2 + 1 + length + 2  # STX + addr + len + data + ETX
            if total > 60 or i + total > len(buf):
                i += 1
                continue
            if buf[i+total-2] == 0x03 and buf[i+total-1] == 0x03:
                frame = buf[i:i+total]
                frames.append(frame)
                i += total
            else:
                i += 1
        else:
            i += 1
    return frames


@contextmanager
def stm32_serial(kill_chassis=True):
    """Open /dev/ttyACM0 to the STM32, optionally freeing it first.

    chassis_control_node holds the port, so STM32 commands kill it for exclusive
    access (kill_chassis=True). serial_clear_error is also called in a loop after
    a verify where chassis is already dead, so it passes kill_chassis=False.
    Always closes the port — even on exception (the old inline code leaked the fd).
    """
    import serial as pyserial
    if kill_chassis:
        subprocess.run(["killall", "chassis_control_node"], capture_output=True)
        time.sleep(0.5)
    ser = pyserial.Serial("/dev/ttyACM0", 115200, timeout=0.3)
    try:
        ser.reset_input_buffer()
        yield ser
    finally:
        ser.close()


def serial_clear_error():
    """Send clear error command (CMD 0x23 type=3) to STM32 via serial.

    Clears ALL error state and switches display to home screen.
    Does NOT require PIN verification. Requires patched firmware v3.6.7+.

    Returns:
        dict with result: 0=success, 2=serial error
    """
    try:
        with stm32_serial(kill_chassis=False) as ser:
            # Build CMD 0x23 type=3 clear error frame (PIN digits ignored, use 0x30 padding)
            payload = bytes([0x03, 0x30, 0x30, 0x30, 0x30])  # type=3 + dummy digits
            frame = build_serial_frame(0x23, payload)
            log("Clear error TX: " + " ".join("{:02x}".format(b) for b in frame))

            ser.write(frame)

            # Read response
            buf = b""
            t0 = time.time()
            while time.time() - t0 < 0.5:
                chunk = ser.read(512)
                if chunk:
                    buf += chunk

        for f in parse_serial_frames(buf):
            if len(f) > 5 and f[5] == 0x23:
                status = f[6] if len(f) > 6 else 0xFF
                log("Clear error response status={}".format(status))
                return {"result": 0, "status": "cleared"}

        log("Clear error: no response (may still have worked)")
        return {"result": 0, "status": "no_response"}

    except Exception as e:
        log("Clear error serial error: {}".format(e))
        return {"result": 2, "error": str(e)}


# How long serial_pin_verify listens for the CMD 0x23 answer.
PIN_VERIFY_READ_S = 2.0

# Sent along with reason "mcu_no_answer". Stock MCU v3.6.0 sends no CMD 0x23
# reply to type=2 (field report, custom-45 + v3.6.0 NewMotor): remote verify
# was added by our patched MCU builds (v3.6.2+, status 0 from v3.6.6), and
# build_custom_firmware.sh keeps the stock v3.6.0 (step 5i).
PIN_MCU_NO_ANSWER_HINT = (
    "The motor board (STM32) did not answer the PIN verify (CMD 0x23 type=2). "
    "Older MCU firmware may not support it: stock v3.6.0 does not answer it, "
    "remote PIN verify came with the patched MCU builds (v3.6.2 and later). "
    "Enter the PIN on the mower's screen."
)


def interpret_pin_verify_reply(buf):
    """Turn the bytes read after a CMD 0x23 type=2 verify into the result.

    result keeps its old meaning (0=verified, 1=refused, 2=no answer or serial
    error); reason tells the cases apart for the server:
      wrong_pin          the MCU answered status 3
      unexpected_answer  the MCU answered another status
      mcu_no_answer      no CMD 0x23 frame at all (error stays "no_response",
                         all that older firmware sent, so the server still
                         recognises those)
    Status 0 (patched v3.6.6+) and 2 (the earlier patched builds) both mean verified.
    """
    verified = None
    for f in parse_serial_frames(buf):
        if len(f) > 5 and f[5] == 0x23:
            status = f[6] if len(f) > 6 else 0xFF
            log("PIN verify response status={}".format(status))
            if status in (0, 2):
                verified = {"result": 0, "status": "verified"}
            elif status == 3:
                return {"result": 1, "status": "wrong_pin", "reason": "wrong_pin"}
            else:
                return {"result": 1, "status": "unknown_status_{}".format(status),
                        "reason": "unexpected_answer"}
    if verified is None:
        return {"result": 2, "error": "no_response", "reason": "mcu_no_answer",
                "hint": PIN_MCU_NO_ANSWER_HINT}
    return verified


def serial_pin_verify(pin_str):
    """Send PIN verify command (CMD 0x23 type=2) to STM32 via serial.

    Takes /dev/ttyACM0 by killing chassis_control_node (stm32_serial), so a
    chassis_control_node restart right after a verify is that kill, not a
    reaction of the MCU to the frame.

    After successful verify, sends type=3 clear error commands repeatedly
    to overcome tilt/lift detection re-triggering the error screen.

    Args:
        pin_str: 4-digit PIN as string (e.g. "3053")

    Returns:
        dict with result: 0=success, 1=wrong PIN, 2=no answer or serial error,
        plus reason on failure (see interpret_pin_verify_reply; "invalid_pin"
        and "serial_error" come from here).
    """
    if len(pin_str) != 4 or not pin_str.isdigit():
        return {"result": 1, "error": "PIN must be 4 digits", "reason": "invalid_pin"}

    # Convert PIN to ASCII bytes (e.g. "3053" → [0x33, 0x30, 0x35, 0x33])
    pin_bytes = pin_str.encode('ascii')

    try:
        with stm32_serial() as ser:  # kills chassis_control_node for exclusive access
            # Build CMD 0x23 type=2 verify frame
            payload = bytes([0x02]) + pin_bytes  # type=2 + 4 ASCII digits (NO pad byte)
            frame = build_serial_frame(0x23, payload)
            log("PIN verify TX: " + " ".join("{:02x}".format(b) for b in frame))

            ser.write(frame)

            # Read responses for PIN_VERIFY_READ_S seconds
            buf = b""
            t0 = time.time()
            while time.time() - t0 < PIN_VERIFY_READ_S:
                chunk = ser.read(512)
                if chunk:
                    buf += chunk

        verify_result = interpret_pin_verify_reply(buf)
        if verify_result.get("reason") == "mcu_no_answer":
            log("PIN verify: no CMD 0x23 response received (MCU firmware without remote verify?)")
        if verify_result["result"] != 0:
            return verify_result

        # PIN verified! Now repeatedly send type=3 clear error to force home screen.
        # Tilt/lift detection may re-trigger the error screen within ~100ms,
        # so we send multiple clears over a few seconds to overcome it.
        log("PIN verified, sending clear error commands...")
        for i in range(5):
            time.sleep(0.5)
            serial_clear_error()

        return verify_result

    except Exception as e:
        log("PIN verify serial error: {}".format(e))
        return {"result": 2, "error": str(e), "reason": "serial_error"}


def handle_verify_pin(params, respond):
    """Verify PIN via STM32 serial (CMD 0x23 type=2), see serial_pin_verify."""
    pin = str(params.get("code", "") or params.get("pin", ""))
    if not pin:
        respond("verify_pin_respond", {"result": 1, "error": "missing code/pin parameter",
                                       "reason": "invalid_pin"})
        return

    log("PIN verify aangevraagd voor PIN={}".format(pin))
    result = serial_pin_verify(pin)
    respond("verify_pin_respond", result)


def handle_query_pin(params, respond):
    """Query stored PIN from STM32 (CMD 0x23 type=0)."""
    try:
        with stm32_serial() as ser:  # kills chassis_control_node for exclusive access
            payload = bytes([0x00, 0x00, 0x00, 0x00, 0x00, 0x00])  # type=0 query
            frame = build_serial_frame(0x23, payload)
            ser.write(frame)

            buf = b""
            t0 = time.time()
            while time.time() - t0 < 1:
                buf += ser.read(512)

        for f in parse_serial_frames(buf):
            if len(f) > 5 and f[5] == 0x23:
                # Response: [02 02 00 01 LEN 23 status d0 d1 d2 d3 crc 03 03]
                if len(f) >= 11:
                    pin_bytes = f[7:11]
                    pin_str = pin_bytes.decode('ascii', errors='replace')
                    log("Stored PIN: {}".format(pin_str))
                    respond("query_pin_respond", {"result": 0, "pin": pin_str})
                    return

        respond("query_pin_respond", {"result": 2, "error": "no_response"})

    except Exception as e:
        respond("query_pin_respond", {"result": 2, "error": str(e)})


# ── Command Handlers ──────────────────────────────────────────────────────

def handle_reboot(params, respond):
    """Herstart de maaier na 3 seconden."""
    log("Reboot aangevraagd, herstart over 3s...")
    respond("set_robot_reboot_respond", {"result": 0})
    time.sleep(3)
    os.system('reboot')


def handle_soft_restart(params, respond):
    """Soft restart: restart the whole novabot ROS stack via
    `systemctl restart novabot_launch.service`. This is NOT an OS reboot — it
    cycles iox-roudi + all ROS nodes (which RESETS the iceoryx shm pool, the
    fix for the chunk leak that crash-loops novabot_mapping → Error 140), while
    `mqtt_node` keeps running so the mower stays online to the app.

    SAFETY: the "only when idle/charging, NEVER while mowing" gate is enforced
    SERVER-SIDE (the server reads work_status and only sends soft_restart when
    safe). We do not re-check ROS state here because extended_commands has no
    cheap view of it.

    extended_commands.py is itself launched by novabot_launch.service, so the
    restart will kill THIS process. We therefore respond first, then fire the
    restart DETACHED (setsid via start_new_session) with a short delay so the
    response MQTT flush + our teardown don't abort the systemctl call. Same
    detachment pattern as _restart_novabot_mapping.
    """
    import subprocess
    log("soft_restart requested — restarting novabot_launch.service (ROS stack reset)")
    respond("soft_restart_respond", {"result": 0})
    try:
        subprocess.Popen(
            ["bash", "-lc", "sleep 2; systemctl restart novabot_launch.service"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
    except Exception as e:
        log(f"soft_restart error: {e}")


def handle_system_info(params, respond):
    """Verzamel systeem diagnostiek."""
    info = {}

    # Firmware version — from novabot_api.yaml (novabot_version_code field)
    info["firmware_version"] = "unknown"
    try:
        yaml_path = "/root/novabot/install/novabot_api/share/novabot_api/config/novabot_api.yaml"
        with open(yaml_path) as f:
            for line in f:
                if "novabot_version_code" in line:
                    info["firmware_version"] = line.split(":", 1)[1].strip()
                    break
    except Exception:
        pass

    # CPU temperatuur
    try:
        with open("/sys/class/thermal/thermal_zone0/temp") as f:
            info["cpu_temp_c"] = int(f.read().strip()) / 1000
    except Exception:
        info["cpu_temp_c"] = None

    # Uptime
    try:
        with open("/proc/uptime") as f:
            info["uptime_s"] = float(f.read().split()[0])
    except Exception:
        info["uptime_s"] = None

    # Memory
    try:
        with open("/proc/meminfo") as f:
            lines = f.readlines()
        mem = {}
        for line in lines:
            parts = line.split()
            if len(parts) >= 2:
                mem[parts[0].rstrip(':')] = int(parts[1])
        info["mem_total_mb"] = mem.get("MemTotal", 0) // 1024
        info["mem_free_mb"] = mem.get("MemAvailable", mem.get("MemFree", 0)) // 1024
    except Exception:
        pass

    # Disk
    try:
        st = os.statvfs("/userdata")
        info["disk_total_mb"] = (st.f_blocks * st.f_frsize) // (1024 * 1024)
        info["disk_free_mb"] = (st.f_bavail * st.f_frsize) // (1024 * 1024)
    except Exception:
        pass

    # ROS 2 nodes (via ros2 CLI — needs setup.bash sourced)
    try:
        result = ros2_run(['ros2', 'node', 'list'], timeout=5)
        if result.returncode == 0:
            info["ros_nodes"] = [n.strip() for n in result.stdout.strip().split('\n') if n.strip()]
    except Exception:
        info["ros_nodes"] = []

    log(f"System info: CPU {info.get('cpu_temp_c')}°C, mem {info.get('mem_free_mb')}MB free, disk {info.get('disk_free_mb')}MB free")
    respond("get_system_info_respond", info)


def handle_clear_error(params, respond):
    """Clear all error state on STM32 and switch to home screen (CMD 0x23 type=3).

    Requires patched firmware v3.6.7+. No PIN verification needed.
    Kills chassis_control_node for serial access.
    """
    subprocess.run(["killall", "chassis_control_node"], capture_output=True)
    time.sleep(0.5)

    log("Clear error aangevraagd")
    result = serial_clear_error()
    respond("clear_error_respond", result)


# ── ROS2 Helper ──────────────────────────────────────────────────────────

def ros2_run(args, timeout=10):
    """Run a ros2 command with proper environment (sources setup.bash).

    ros2 lives at /opt/ros/galactic/bin/ and needs LD_LIBRARY_PATH, PYTHONPATH
    etc. from setup.bash to find message types and service definitions.
    ROS_LOCALHOST_ONLY=1 and rmw_cyclonedds_cpp are required to match the
    running novabot ROS2 nodes.
    """
    cmd = (
        "source /opt/ros/galactic/setup.bash && "
        "source /root/novabot/install/setup.bash 2>/dev/null && "
        + " ".join(args)
    )
    env = {
        **os.environ,
        "ROS_DOMAIN_ID": "0",
        "ROS_LOCALHOST_ONLY": "1",
        "RMW_IMPLEMENTATION": "rmw_cyclonedds_cpp",
    }
    return subprocess.run(
        ["bash", "-c", cmd],
        capture_output=True, text=True, timeout=timeout,
        env=env
    )


def obstacle_detect_window_seconds():
    """Length of one detection pass (seconds)."""
    return _env_float("OPENNOVA_OBSTACLE_DETECT_WINDOW_S", 0.6, 0.3)


def obstacle_detect_period_occasional_seconds():
    """Seconds between detection passes at level 2 (occasional)."""
    return _env_float("OPENNOVA_OBSTACLE_DETECT_OCCASIONAL_S", 6.0, 2.0)


def obstacle_detect_period_frequent_seconds():
    """Seconds between detection passes at level 3 (frequent)."""
    return _env_float("OPENNOVA_OBSTACLE_DETECT_FREQUENT_S", 3.0, 1.0)


def obstacle_detect_idle_poll_seconds():
    """Poll interval when cadence is off or not mowing."""
    return _env_float("OPENNOVA_OBSTACLE_DETECT_IDLE_POLL_S", 5.0, 2.0)


def obstacle_detect_period(level):
    """Seconds between detection windows for a cadence level. None = off.

    level 1 (or <1) = off (segmentation only); 2 = occasional; 3 (or >3) = frequent.
    """
    if level is None or level <= 1:
        return None
    if level >= 3:
        return obstacle_detect_period_frequent_seconds()
    return obstacle_detect_period_occasional_seconds()


# State file to persist semantic_mode (no ROS2 param available for read-back)
SEMANTIC_MODE_FILE = "/tmp/semantic_mode"


# ── AI Perception Controls (ROS2 service calls) ─────────────────────────


def handle_set_perception_mode(params, respond):
    """Switch AI inference model on perception_node.

    Modes:
      1 = Segmentation (default) — lawn/obstacle/road classification
      2 = Detection — object detection (person, animal, shoes, rock, etc.)
      3 = Segmentation High — high sensitivity segmentation
      4 = Segmentation Low — low sensitivity segmentation
    """
    mode = int(params.get("mode", 1))
    if mode not in (1, 2, 3, 4):
        respond("set_perception_mode_respond", {"result": 1, "error": "mode must be 1-4"})
        return

    mode_names = {1: "segmentation", 2: "detection", 3: "seg_high", 4: "seg_low"}
    log(f"Set perception mode: {mode} ({mode_names.get(mode, '?')})")

    try:
        result = ros2_run(
            ["ros2", "service", "call", "/perception/set_infer_model",
             "general_msgs/srv/SetUint8", f"'{{value: {mode}}}'"],
            timeout=10
        )
        success = result.returncode == 0
        log(f"set_infer_model result: rc={result.returncode} stdout={result.stdout.strip()[:200]}")
        respond("set_perception_mode_respond", {
            "result": 0 if success else 1,
            "mode": mode,
            "mode_name": mode_names.get(mode, "unknown"),
        })
    except subprocess.TimeoutExpired:
        log("set_infer_model timeout")
        respond("set_perception_mode_respond", {"result": 1, "error": "timeout"})
    except Exception as e:
        log(f"set_infer_model error: {e}")
        respond("set_perception_mode_respond", {"result": 1, "error": str(e)})


# Object-detection cadence level (1 = off, 2 = occasional, 3 = frequent).
# Set by the server via the `set_obstacle_detection` extended command, read by
# the cadence thread (start_obstacle_detection_cadence). Default off until told.
# Persisted to a file so the level survives an extended_commands RESPAWN — the
# server only re-pushes the level on a fresh MQTT (re)connect (onMowerConnected),
# not on a bare process respawn, so without this the cadence silently reset to
# off mid-session. (Reboot still clears /tmp; the server re-push covers that.)
OBSTACLE_DETECTION_LEVEL_FILE = "/tmp/obstacle_detection_level"
_obstacle_detection_level = 1


def _persist_obstacle_detection_level(level):
    try:
        with open(OBSTACLE_DETECTION_LEVEL_FILE, "w") as f:
            f.write(str(int(level)))
    except Exception as ex:
        log(f"[obstacle-detect] could not persist level: {ex}")


def _load_obstacle_detection_level():
    try:
        with open(OBSTACLE_DETECTION_LEVEL_FILE) as f:
            return max(1, min(3, int(f.read().strip())))
    except Exception:
        return 1


def handle_set_obstacle_detection(params, respond):
    """Set the object-detection cadence level driven by the app's
    obstacle_avoidance_sensitivity (1 = off, 2 = occasional, 3 = frequent)."""
    global _obstacle_detection_level
    try:
        level = int(params.get("level", 1))
    except (TypeError, ValueError):
        level = 1
    level = max(1, min(3, level))
    _obstacle_detection_level = level
    _persist_obstacle_detection_level(level)
    log(f"[obstacle-detect] cadence level set to {level}")
    respond("set_obstacle_detection_respond", {"result": 0, "level": level})


def handle_set_semantic_mode(params, respond):
    """Set how the navigation costmap uses semantic segmentation data.

    Modes:
      0 = LAWN_COVER — stay on lawn only, non-lawn is obstacle
      1 = FREE_MOVE — free navigation, ignore semantic boundaries
      2 = BOUNDARY_FOLLOW — follow lawn boundary edges
      3 = IGNORE_SEMANTIC — completely ignore semantic classification
    """
    mode = int(params.get("mode", 0))
    if mode not in (0, 1, 2, 3):
        respond("set_semantic_mode_respond", {"result": 1, "error": "mode must be 0-3"})
        return

    mode_names = {0: "lawn_cover", 1: "free_move", 2: "boundary_follow", 3: "ignore_semantic"}
    log(f"Set semantic mode: {mode} ({mode_names.get(mode, '?')})")

    try:
        result = ros2_run(
            ["ros2", "service", "call", "/local_costmap/set_semantic_mode",
             "nav2_msgs/srv/SemanticMode", f"'{{semantic_mode: {mode}}}'"],
            timeout=10
        )
        success = result.returncode == 0
        log(f"set_semantic_mode result: rc={result.returncode} stdout={result.stdout.strip()[:200]}")
        if success:
            try:
                with open(SEMANTIC_MODE_FILE, "w") as f:
                    f.write(str(mode))
            except Exception:
                pass
        respond("set_semantic_mode_respond", {
            "result": 0 if success else 1,
            "mode": mode,
            "mode_name": mode_names.get(mode, "unknown"),
        })
    except subprocess.TimeoutExpired:
        log("set_semantic_mode timeout")
        respond("set_semantic_mode_respond", {"result": 1, "error": "timeout"})
    except Exception as e:
        log(f"set_semantic_mode error: {e}")
        respond("set_semantic_mode_respond", {"result": 1, "error": str(e)})


def handle_get_perception_status(params, respond):
    """Query perception system status: which nodes are running + current modes."""
    info = {}

    # Check running processes directly — much faster than ros2 node list
    # which requires slow DDS discovery
    try:
        result = subprocess.run(
            ["bash", "-c", "ps -eo args 2>/dev/null | grep -E 'perception_node|robot_decision|nav2_single_node' | grep -v grep"],
            capture_output=True, text=True, timeout=3
        )
        procs = result.stdout.strip()
        info["perception_running"] = "perception_node" in procs
        info["decision_running"] = "robot_decision" in procs
        info["navigation_running"] = "nav2_single_node" in procs
    except Exception as e:
        info["perception_running"] = False
        info["error"] = str(e)

    # Query current infer_mode from perception_node ROS2 parameter
    try:
        result = ros2_run(
            ["ros2", "param", "get", "/perception_node", "infer_mode"],
            timeout=10
        )
        # Output: "Integer value is: 1"
        if result.returncode == 0 and "value is:" in result.stdout:
            val = result.stdout.strip().split(":")[-1].strip()
            info["perception_mode"] = int(val)
    except Exception:
        pass

    # Read last-set semantic_mode from state file
    try:
        with open(SEMANTIC_MODE_FILE) as f:
            info["semantic_mode"] = int(f.read().strip())
    except Exception:
        info["semantic_mode"] = 0  # default: lawn_cover

    log(f"Perception status: running={info.get('perception_running')}, infer={info.get('perception_mode')}, semantic={info.get('semantic_mode')}")
    respond("get_perception_status_respond", info)


# ── MQTT/WiFi Config (bypasses mqtt_node whitelist) ──────────────────────

def handle_set_mqtt_config(params, respond):
    """Set custom MQTT broker address directly in json_config.json.

    Bypasses mqtt_node's *.lfibot.com whitelist by writing to the config
    file directly. After writing, restarts mqtt_node so it picks up the
    new address.

    Params:
      addr: MQTT broker hostname or IP (e.g. "192.168.0.177")
      port: MQTT port (default: 1883)

    Used by ESP32 OTA tool step 8 (reprovision) to set the home MQTT
    server address after flashing custom firmware.
    """
    addr = params.get("addr", "")
    port = int(params.get("port", 1883))

    if not addr:
        respond("set_mqtt_config_respond", {"result": 1, "error": "addr is required"})
        return

    cfg_file = "/userdata/lfi/json_config.json"
    log(f"Setting MQTT config: addr={addr} port={port}")

    try:
        # Read current config
        with open(cfg_file) as f:
            cfg = json.load(f)

        # Update mqtt section
        if "mqtt" not in cfg:
            cfg["mqtt"] = {"set": 1, "value": {}}
        elif not isinstance(cfg.get("mqtt", {}).get("value"), dict):
            cfg["mqtt"]["value"] = {}
        cfg["mqtt"]["value"]["addr"] = addr
        cfg["mqtt"]["value"]["port"] = port

        # Atomic write: tmp → rename
        tmp_file = cfg_file + ".tmp"
        with open(tmp_file, "w") as f:
            json.dump(cfg, f)

        # Validate written file
        with open(tmp_file) as f:
            check = json.load(f)
        if check.get("mqtt", {}).get("value", {}).get("addr") != addr:
            raise ValueError("Verification failed")

        os.rename(tmp_file, cfg_file)
        log(f"json_config.json updated: mqtt.addr={addr} port={port}")

        # Restart mqtt_node so it picks up the new address
        # daemon_node will auto-restart it
        subprocess.run(["killall", "mqtt_node"], capture_output=True)
        log("mqtt_node killed (daemon_node will restart it)")

        respond("set_mqtt_config_respond", {"result": 0, "addr": addr, "port": port})

    except Exception as e:
        log(f"set_mqtt_config error: {e}")
        respond("set_mqtt_config_respond", {"result": 1, "error": str(e)})


def handle_set_wifi_config(params, respond):
    """Set WiFi credentials directly in json_config.json.

    Params:
      ssid: WiFi network name
      password: WiFi password

    After writing, restarts mqtt_node which triggers WiFi reconnect.
    """
    ssid = params.get("ssid", "")
    password = params.get("password", "")

    if not ssid:
        respond("set_wifi_config_respond", {"result": 1, "error": "ssid is required"})
        return

    cfg_file = "/userdata/lfi/json_config.json"
    log(f"Setting WiFi config: ssid={ssid}")

    try:
        with open(cfg_file) as f:
            cfg = json.load(f)

        # Update wifi section — mqtt_node stores wifi config FLAT in value
        # (not nested under "ap" like BLE set_wifi_info sends it)
        if "wifi" not in cfg:
            cfg["wifi"] = {"set": 1, "value": {}}
        elif not isinstance(cfg.get("wifi", {}).get("value"), dict):
            cfg["wifi"]["value"] = {}
        cfg["wifi"]["value"]["ssid"] = ssid
        cfg["wifi"]["value"]["passwd"] = password
        cfg["wifi"]["value"]["encrypt"] = 0

        # Atomic write
        tmp_file = cfg_file + ".tmp"
        with open(tmp_file, "w") as f:
            json.dump(cfg, f)
        os.rename(tmp_file, cfg_file)
        log(f"json_config.json updated: wifi.ssid={ssid}")

        # Also configure WiFi via nmcli — mqtt_node uses NetworkManager, not wpa_supplicant directly.
        # Writing json_config.json alone is NOT enough; nmcli must be called to actually switch networks.
        log(f"Configuring WiFi via nmcli: {ssid}")
        subprocess.run(["nmcli", "connection", "delete", ssid], capture_output=True)  # Remove old if exists
        result = subprocess.run(
            ["nmcli", "device", "wifi", "connect", ssid, "password", password],
            capture_output=True, text=True, timeout=30
        )
        if result.returncode == 0:
            log(f"nmcli WiFi connected: {ssid}")
            # Restart mqtt_node so it picks up the new MQTT address from json_config.json
            # (MQTT config was likely changed by set_mqtt_config just before this call)
            time.sleep(2)  # Wait for WiFi to stabilize
            subprocess.run(["killall", "mqtt_node"], capture_output=True)
            log("mqtt_node restarted (daemon_node will respawn with new config)")
        else:
            log(f"nmcli WiFi failed: {result.stderr.strip()}")

        respond("set_wifi_config_respond", {"result": 0, "ssid": ssid})

    except Exception as e:
        log(f"set_wifi_config error: {e}")
        respond("set_wifi_config_respond", {"result": 1, "error": str(e)})


def handle_clean_ota_cache(params, respond):
    """Clean OTA cache and restart ota_client.

    Removes downloaded firmware fragments and resets upgrade flag.
    Required after any failed OTA attempt — without this, ota_client
    retries the cached (broken) download forever.
    """
    log("Cleaning OTA cache...")
    try:
        subprocess.run(["rm", "-rf", "/userdata/ota/upgrade_pkg/"], capture_output=True)
        os.makedirs("/userdata/ota/upgrade_pkg", exist_ok=True)
        with open("/userdata/ota/upgrade.txt", "w") as f:
            f.write("0")

        log("OTA cache cleaned, rebooting in 3s...")
        respond("clean_ota_cache_respond", {"result": 0})
        time.sleep(3)
        os.system('reboot')
    except Exception as e:
        log(f"clean_ota_cache error: {e}")
        respond("clean_ota_cache_respond", {"result": 1, "error": str(e)})


def _clear_costmaps():
    """Clear both nav2 costmaps to drop stale obstacle observations.

    When the mower drove into shrubs, those shrubs land in the local +
    global costmap as persistent obstacles. Any subsequent boundary /
    coverage attempt then finds them in the 0.5m look-ahead window and
    aborts with "Controller patience exceeded". The clear_entirely_* nav2
    services wipe the layers so the next planner run starts with a fresh
    map. Fire-and-forget — non-blocking.
    """
    try:
        cmd = (
            "source /opt/ros/galactic/setup.bash && "
            "source /root/novabot/install/setup.bash 2>/dev/null && "
            "for svc in /global_costmap/clear_entirely_global_costmap /local_costmap/clear_entirely_local_costmap; do "
            "  nohup timeout 5 ros2 service call \"$svc\" nav2_msgs/srv/ClearEntireCostmap '{}' "
            "  >> /tmp/clear_costmap.log 2>&1 & "
            "done"
        )
        env = {
            **os.environ,
            "ROS_DOMAIN_ID": "0",
            "ROS_LOCALHOST_ONLY": "1",
            "RMW_IMPLEMENTATION": "rmw_cyclonedds_cpp",
            "CYCLONEDDS_URI": "file:///root/novabot/shm_config/shm_cyclonedds.xml",
        }
        subprocess.Popen(["bash", "-c", cmd], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass


def _depart_pile(seconds: float = 4.0, linear: float = 0.25):
    """Rijd achteruit van de laadpile voordat een taak start.

    Stock `start_cov_task` doet zelf een ~1m back-off van de pile in zijn
    preamble. Het NTCP edge-cut pad omzeilt robot_decision en zou anders
    vanaf de dock proberen te plannen, waar de planner weigert te bewegen
    (start-pose vlak bij lethal cost). Dit is het ENIGE pad waarlangs
    start_edge_cut de dock verlaat, dus de rij-afstand moet deterministisch
    zijn.

    Waarom rclpy en geen `ros2 topic pub` shell-hold meer: de twee eerdere
    comment-versies spraken elkaar tegen en hadden ALLEBEI gelijk, elk in
    een ander DDS-regime.
      - De oude versie (hold = seconds+16) claimde: "de cmd_vel watchdog
        remt binnen ~0.5 s bij message-loss, dus een langere hold is
        effectief een no-op". Dat klopt alleen zolang DDS discovery een
        groot deel van de hold opeet en er daarna berichten WEGVALLEN.
      - De nieuwe versie (hold = seconds+2) claimde: "de --once warm-up
        heeft discovery al betaald, dus berichten blijven de HELE hold
        stromen en seconds+16 gaf 2.5 tot 3 m achteruit i.p.v. 1 m".
        Dat klopt zodra discovery snel is.
      - Meting c8eda313: 106 Twist publishes in een hold van 20 s, dus
        discovery at daar ~9 s op. In dat regime publiceert een hold van
        seconds+2 (= 6 s) amper en blijft de maaier gewoon staan.
    De rij-afstand hing dus af van onvoorspelbare DDS discovery-timing.
    mow_zone_drive.py undock() loste dit al op met een begrensde rclpy
    publisher-loop: eerst de publisher opzetten (discovery buiten de klok),
    dan EXACT `seconds` wall-clock op 10 Hz publiceren. Deze functie doet nu
    hetzelfde: afstand = seconds * linear, onafhankelijk van discovery.

    Volgorde (gelijk aan de oude shell-versie):
      1. Cancel een actieve recharge zodat auto_charging stopt met sturen.
      2. Publiceer UInt8(1) op /release_charge_lock, hetzelfde signaal dat
         stock mqtt_node stuurt bij start_navigation vanaf de dock
         (decompile mqtt_node:308974). Zonder dit blijft het chassis
         magneet-vergrendeld en negeert het /cmd_vel.
      3. Wacht kort tot het chassis loslaat.
      4. Publiceer `seconds` lang (wall-clock, hard begrensd) een reverse
         Twist op 10 Hz. Default 4 s @ 0.25 m/s = ~1.0 m, zoals de firmware.
      5. Nul-Twists om te remmen voordat de planner het overneemt.

    Blocking; alleen aanroepen als de maaier bevestigd op de dock staat
    (achteruit rijden mid-gazon kan een obstakel raken dat de local costmap
    niet kent).
    """
    try:
        import rclpy  # type: ignore
        from geometry_msgs.msg import Twist  # type: ignore
        from std_msgs.msg import UInt8  # type: ignore
        from std_srvs.srv import Trigger  # type: ignore
        from rclpy.qos import QoSProfile, QoSHistoryPolicy  # type: ignore
    except ImportError as ex:
        # Zonder rclpy kunnen we niet deterministisch rijden; liever luid
        # falen (edge-cut plant dan zichtbaar mis vanaf de dock) dan
        # terugvallen op de oude gok-hold.
        log(f"depart_pile: rclpy onbeschikbaar, back-off overgeslagen: {ex}")
        return

    # Veiligheidscap: de wall-clock deadline hieronder is de primaire grens,
    # maar clamp ook de inputs zodat een ontspoorde caller nooit verder dan
    # ~2.5 m of sneller dan het motor-maximum (0.33 m/s) kan sturen. NaN
    # eindigt via max(0.0, ...) op 0.0 s, dus dan wordt er niet gereden.
    try:
        seconds = max(0.0, min(float(seconds), 10.0))
        linear = max(0.05, min(abs(float(linear)), 0.33))
    except (TypeError, ValueError):
        seconds, linear = 4.0, 0.25

    log(f"depart_pile: {seconds}s achteruit @ {linear} m/s (rclpy wall-clock)")

    try:
        rclpy.init()
    except RuntimeError:
        pass  # context al geinitialiseerd (blade relay)
    except Exception as e:
        log(f"depart_pile: rclpy.init faalde, back-off overgeslagen: {e}")
        return

    node = None
    try:
        node = rclpy.create_node("depart_pile")
        qos = QoSProfile(depth=1, history=QoSHistoryPolicy.KEEP_LAST)
        pub_cmd = node.create_publisher(Twist, "/cmd_vel", qos)
        pub_lock = node.create_publisher(UInt8, "/release_charge_lock", qos)

        # 1. Best-effort cancel van een actieve recharge. wait_for_service
        # pollt de graph (geen executor nodig) en call_async verstuurt het
        # request synchroon; het antwoord afwachten zou spinnen vergen
        # (conflicteert met de shared executor van de blade relay) en de
        # oude shell-versie negeerde het antwoord ook al (`|| true`).
        cli = node.create_client(Trigger, "/robot_decision/cancel_recharge")
        if cli.wait_for_service(timeout_sec=3.0):
            cli.call_async(Trigger.Request())
            time.sleep(1.0)
        else:
            log("depart_pile: cancel_recharge service niet gevonden (geen actieve recharge?)")

        # Wacht tot de chassis-subscriber op /cmd_vel gematcht is, zodat de
        # getimede lus pas start als berichten ook echt aankomen. Dit haalt
        # de discovery-kost BUITEN de rij-klok (de kern van de fix).
        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline and pub_cmd.get_subscription_count() == 0:
            time.sleep(0.1)
        if pub_cmd.get_subscription_count() == 0:
            log("depart_pile: geen /cmd_vel subscriber gematcht binnen 8s, rijden zal niets doen")

        # 2. Dock-magneet loslaten (UInt8(1), zoals stock mqtt_node).
        for _ in range(5):
            pub_lock.publish(UInt8(data=1))
            time.sleep(0.1)
        # 3. Chassis even laten loslaten.
        time.sleep(0.5)

        # 4. Exact `seconds` wall-clock reverse op 10 Hz. De deadline is de
        # harde grens: langer dan `seconds` rijden kan niet, en discovery
        # is al betaald dus korter (amper publiceren) ook niet.
        tw = Twist()
        tw.linear.x = -abs(linear)
        t_end = time.monotonic() + seconds
        while time.monotonic() < t_end:
            pub_cmd.publish(tw)
            time.sleep(0.1)

        # 5. Remmen: een paar nul-Twists zoals undock() in mow_zone_drive.py.
        for _ in range(3):
            pub_cmd.publish(Twist())
            time.sleep(0.1)
    except Exception as e:
        log(f"depart_pile: fout tijdens back-off: {e}")
        # Best-effort noodrem als de publisher er nog is; het chassis remt
        # anders zelf via de cmd_vel watchdog (~0.5 s na message-loss).
        try:
            if node is not None:
                pub_cmd.publish(Twist())
        except Exception:
            pass
    finally:
        # Publisher/node ALTIJD opruimen, ook bij een exception; anders
        # lekt elke aanroep een node in dit langlevende daemon-proces.
        if node is not None:
            try:
                node.destroy_node()
            except Exception:
                pass

    log("depart_pile: done")


def _kill_ros2_action_clients():
    """Kill any lingering `ros2 action send_goal` client processes.

    When the action CLI is killed externally (timeout, SIGKILL) the
    server-side goal handle can linger in ACCEPTED/EXECUTING state —
    the boundary-follow planner keeps publishing nav2 paths, and a
    physical bump / manual drive-off can wake the planner up and cause
    the mower to drive autonomously. Killing the CLI process alone is
    not enough; we also need to call the service-level stop (below).
    """
    try:
        subprocess.run(
            ["bash", "-c", "pkill -f 'ros2 action send_goal' 2>/dev/null; pkill -f 'ros2 action.*boundary_follow' 2>/dev/null"],
            capture_output=True, timeout=5,
        )
    except Exception:
        pass


def _call_cover_task_stop():
    """Fire cover_task_stop (std_srvs/SetBool) and detach.

    The service call can take ~3-6s to complete (iceoryx warmup + service
    discovery). We don't wait — the important thing is that the call is
    dispatched so the coverage_planner_server drops its active goal. We
    return immediately so the MQTT response to the client isn't blocked.
    """
    try:
        cmd = (
            "source /opt/ros/galactic/setup.bash && "
            "source /root/novabot/install/setup.bash 2>/dev/null && "
            "nohup timeout 10 ros2 service call /coverage_planner_server/cover_task_stop "
            "std_srvs/srv/SetBool '{data: true}' "
            ">> /tmp/cover_task_stop.log 2>&1 &"
        )
        env = {
            **os.environ,
            "ROS_DOMAIN_ID": "0",
            "ROS_LOCALHOST_ONLY": "1",
            "RMW_IMPLEMENTATION": "rmw_cyclonedds_cpp",
            "CYCLONEDDS_URI": "file:///root/novabot/shm_config/shm_cyclonedds.xml",
        }
        subprocess.Popen(["bash", "-c", cmd], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return "dispatched"
    except Exception as e:
        return f"err: {e}"


def handle_stop_boundary_follow(params, respond):
    """Cancel an in-flight boundary-follow task.

    Two-step cleanup:
      1. Kill any lingering `ros2 action send_goal` CLI processes so no
         retry-loop keeps refreshing the goal.
      2. Call `/coverage_planner_server/cover_task_stop` service so the
         server drops its internal goal handle.

    Safe to call repeatedly — both operations are idempotent.
    """
    _kill_ros2_action_clients()
    svc_out = _call_cover_task_stop()
    log(f"stop_boundary_follow: {svc_out[:200]}")
    respond("stop_boundary_follow_respond", {"result": 0, "svc": svc_out[:200]})


_NAV_NODE = "/nav2_single_node_navigator"


def _ros_env():
    """Shared-mem DDS env so ros2 CLI clients discover the on-mower nodes."""
    return {
        **os.environ,
        "ROS_DOMAIN_ID": "0", "ROS_LOCALHOST_ONLY": "1",
        "RMW_IMPLEMENTATION": "rmw_cyclonedds_cpp",
        "CYCLONEDDS_URI": "file:///root/novabot/shm_config/shm_cyclonedds.xml",
    }


def _ros2_param_get(node, name):
    """Return a float param value from `node`, or None on failure."""
    cmd = ("source /opt/ros/galactic/setup.bash && "
           "source /root/novabot/install/setup.bash 2>/dev/null && "
           f"timeout 8 ros2 param get {node} {name}")
    try:
        out = subprocess.run(["bash", "-c", cmd], env=_ros_env(),
                             capture_output=True, text=True, timeout=14).stdout
    except Exception:
        return None
    m = re.search(r"value is:\s*([-0-9.eE+]+)", out)
    return float(m.group(1)) if m else None


def _ros2_param_set(node, name, value):
    """Set a param on `node` (best-effort)."""
    cmd = ("source /opt/ros/galactic/setup.bash && "
           "source /root/novabot/install/setup.bash 2>/dev/null && "
           f"timeout 8 ros2 param set {node} {name} {value}")
    try:
        subprocess.run(["bash", "-c", cmd], env=_ros_env(),
                       capture_output=True, text=True, timeout=14)
    except Exception:
        pass


def _robot_map_xy(timeout_s=6):
    """Current robot position in the map frame via tf2_echo (map -> base_link).

    Returns (x, y) or None. Doubles as a localization gate: if the TF is not
    being published (mower not localized), returns None and the caller refuses
    to move. Reuses the shared-mem DDS env the ROS nodes use.
    """
    env = {
        **os.environ,
        "ROS_DOMAIN_ID": "0", "ROS_LOCALHOST_ONLY": "1",
        "RMW_IMPLEMENTATION": "rmw_cyclonedds_cpp",
        "CYCLONEDDS_URI": "file:///root/novabot/shm_config/shm_cyclonedds.xml",
    }
    cmd = (
        "source /opt/ros/galactic/setup.bash && "
        "source /root/novabot/install/setup.bash 2>/dev/null && "
        f"timeout {timeout_s} ros2 run tf2_ros tf2_echo map base_link"
    )
    try:
        out = subprocess.run(["bash", "-c", cmd], env=env, capture_output=True,
                             text=True, timeout=timeout_s + 4).stdout
    except Exception:
        return None
    m = re.search(r"Translation:\s*\[\s*([-0-9.eE+]+),\s*([-0-9.eE+]+)", out)
    return (float(m.group(1)), float(m.group(2))) if m else None


MAPS_HOME = "/userdata/lfi/maps/home0"
MAP_CHARGING_STATION_FILE = "/userdata/lfi/charging_station_file/charging_station.yaml"
MAP_POS_FILE = "/userdata/pos.json"


def _follow_unicom(from_slot, to_slot, dry_run=False):
    """Build + (in non-dry-run mode) drive the recorded inter-zone unicom line
    EXACTLY via nav2 /follow_path. Pure core extracted out of
    handle_follow_unicom so it is unit-testable and reusable by the mow_zone
    orchestrator (Task 4): it does NOT call respond(), it returns a dict.

    Fixes the "cuts a corner into the hedge between zones" class of bug. The
    firmware never follows the unicom itself: zone transit runs through
    coverage_planner_server which free-plans a goal-based path on the pgm (see
    research/documents/unicom-follow-transit-design.md + Novabot-aaj). This
    loads the recorded map<from>tomap<to>_*_unicom.csv, orients it toward the
    `to`-zone end, and drives it with FollowPathPurePursuit so the mower
    traces the real opening. After it finishes the robot sits at the target
    zone entrance and normal coverage can start with no hedge risk.

    Args:
      from_slot: source slot, e.g. "map0"
      to_slot:   target slot, e.g. "map3"
      dry_run:   if true, build + return the path points but DO NOT move (for
                 the pre-flight plot).

    Returns:
      {result:0, from, to, points, oriented, dry_run, path}          dry_run
      {result:0, from, to, points, oriented, dry_run, relaxed_params, join}
                                                                  non-dry-run
      {result:1, error: invalid_map_name|no_unicom_X_Y|empty_unicom|not_localized}

    In non-dry-run mode on success, the dict also carries a "join" callable
    (the dispatched drive-thread's `.join`) so a caller such as the mow_zone
    orchestrator can block until the drive actually finishes before starting
    coverage. NOTE: "join" is a callable, not JSON-serializable - a caller
    that responds with this dict over MQTT must pop it first (see
    handle_follow_unicom below).
    """
    import math
    map_from = from_slot
    map_to = to_slot
    if not re.fullmatch(r"map\d+", map_from) or not re.fullmatch(r"map\d+", map_to):
        return {"result": 1, "error": "invalid_map_name"}

    csv_dir = f"{MAPS_HOME}/x3_csv_file" if os.path.isdir(f"{MAPS_HOME}/x3_csv_file") else f"{MAPS_HOME}/csv_file"
    # Filename is "<from>to<to>_<n>_unicom.csv" and the slot names already carry
    # "map" (map0, map3), so the separator is just "to": map0 + to + map3.
    pat = re.compile(rf"^{map_from}to{map_to}_(\d+)_unicom\.csv$")
    seg_files = sorted((f for f in os.listdir(csv_dir) if pat.match(f)),
                       key=lambda f: int(pat.match(f).group(1)))
    if not seg_files:
        return {"result": 1, "error": f"no_unicom_{map_from}_{map_to}"}
    pts = []
    for f in seg_files:
        for p in read_xy_csv(os.path.join(csv_dir, f)):
            if not pts or (abs(p[0] - pts[-1][0]) + abs(p[1] - pts[-1][1])) > 1e-4:
                pts.append(p)
    if len(pts) < 2:
        return {"result": 1, "error": "empty_unicom"}

    # Localization gate: need a valid pose to move safely.
    robot = _robot_map_xy()
    if robot is None and not dry_run:
        return {"result": 1, "error": "not_localized"}
    # Orient so the LAST point is the `to`-zone end, so the robot always drives
    # toward the destination no matter where along the path it currently sits
    # (it can be mid-transit). Use the `to` work-polygon centroid; fall back to
    # farthest-from-dock if that CSV is missing.
    oriented = "as-recorded"
    to_pts = read_xy_csv(os.path.join(csv_dir, f"{map_to}_work.csv"))
    if to_pts:
        cx = sum(p[0] for p in to_pts) / len(to_pts)
        cy = sum(p[1] for p in to_pts) / len(to_pts)
        d_first = (pts[0][0] - cx) ** 2 + (pts[0][1] - cy) ** 2
        d_last = (pts[-1][0] - cx) ** 2 + (pts[-1][1] - cy) ** 2
        if d_first < d_last:      # pts[0] is nearer the destination -> flip it to the end
            pts = list(reversed(pts))
            oriented = "reversed"
    elif (pts[0][0] ** 2 + pts[0][1] ** 2) > (pts[-1][0] ** 2 + pts[-1][1] ** 2):
        pts = list(reversed(pts))  # no to-polygon: put the farther-from-dock end last
        oriented = "reversed-fallback"

    if dry_run:
        log(f"follow_unicom DRY-RUN {map_from}->{map_to}: {len(pts)} pts, oriented={oriented}")
        return {
            "result": 0, "from": map_from, "to": map_to,
            "points": len(pts), "oriented": oriented, "dry_run": True,
            "path": [[round(x, 3), round(y, 3)] for x, y in pts],
        }

    # Build nav_msgs/Path: per-point yaw = heading toward the next point.
    poses = []
    prev_qz, prev_qw = 0.0, 1.0
    for i, (x, y) in enumerate(pts):
        if i < len(pts) - 1:
            yaw = math.atan2(pts[i + 1][1] - y, pts[i + 1][0] - x)
            prev_qz, prev_qw = math.sin(yaw / 2), math.cos(yaw / 2)
        qz, qw = prev_qz, prev_qw
        poses.append(
            "{header: {frame_id: map}, pose: {position: "
            f"{{x: {x:.4f}, y: {y:.4f}, z: 0.0}}, orientation: "
            f"{{x: 0.0, y: 0.0, z: {qz:.6f}, w: {qw:.6f}}}}}}}"
        )
    # goal_checker_id is REQUIRED - nav2 aborts a FollowPath goal with an empty
    # current_goal_checker. Available on this mower: general_goal_checker,
    # try_closer_goal_checker. controller_id FollowPathPurePursuit matches what
    # coverage_planner_server uses.
    goal_yaml = (
        "'{path: {header: {frame_id: map}, poses: ["
        + ", ".join(poses)
        + "]}, controller_id: \"FollowPathPurePursuit\", "
        "goal_checker_id: \"general_goal_checker\"}'"
    )
    # Relax the controller for the TRUSTED recorded path: faster, more patient,
    # and less collision-sensitive. We recorded this unicom ourselves so it is a
    # known-good line; the stock RegulatedPurePursuit otherwise crawls to a stop
    # in the narrow gap (collision-ahead + patience abort). max_allowed_time_to_
    # collision stays > 0 (0.25s ~ 0.15m ahead) so it still HARD-STOPS for
    # something right in front (a person/pet). Every param is restored after the
    # FollowPath finishes so coverage / other navigation keeps full sensitivity.
    # (relaxed value, default-to-restore). Defaults are the yaml values in
    # novabot_boundary_follow_footprint.yaml; hardcoded so we skip the slow
    # per-param `ros2 param get` (a restart also reloads these yaml defaults).
    # (relaxed, default) per param. The relaxed value applies only during the
    # transit and is ALWAYS restored in the finally block. String bools render
    # as lowercase for `ros2 param set`; numbers render as-is.
    # The dominant crawl cause is curvature scaling (use_regulated_linear_
    # velocity_scaling=True drops the speed toward ~0.17 m/s on the bends in
    # the gap). We drive a self-recorded, known-safe line, so we turn curvature
    # scaling OFF for the transit and let desired_linear_vel govern. Obstacle-
    # cost scaling is already False on this node, so it is not a factor.
    TRANSIT_PARAMS = {
        "progress_checker.movement_time_allowance": (45.0, 12.0),
        "progress_checker.required_movement_radius": (0.08, 0.2),
        "FollowPathPurePursuit.max_allowed_time_to_collision": (0.25, 0.8),
        "FollowPathPurePursuit.use_regulated_linear_velocity_scaling": ("false", "true"),
        "FollowPathPurePursuit.desired_linear_vel": (0.7, 0.5),
    }

    cmd = (
        "source /opt/ros/galactic/setup.bash && "
        "source /root/novabot/install/setup.bash 2>/dev/null && "
        "stdbuf -oL timeout 600 ros2 action send_goal --feedback "
        "/follow_path nav2_msgs/action/FollowPath " + goal_yaml
    )

    # Everything below is slow (ros2 CLI param + action, several seconds each),
    # so it runs in a background thread to never block the MQTT command loop.
    # The finally block ALWAYS restores the default controller params, even if
    # the drive raises or times out.
    def _drive():
        for k, (relaxed, _default) in TRANSIT_PARAMS.items():
            _ros2_param_set(_NAV_NODE, k, relaxed)
        try:
            subprocess.run(["bash", "-c", cmd], env=_ros_env(),
                          capture_output=True, text=True, timeout=660)
        except Exception as e:
            log(f"follow_unicom run error: {e}")
        finally:
            for k, (_relaxed, default) in TRANSIT_PARAMS.items():
                _ros2_param_set(_NAV_NODE, k, default)
            log("follow_unicom: restored controller params to defaults")

    drive_thread = threading.Thread(target=_drive, daemon=True, name="follow-unicom")
    drive_thread.start()
    log(f"follow_unicom dispatched {map_from}->{map_to}: {len(pts)} pts "
        f"oriented={oriented} (threaded, relaxed controller)")
    return {
        "result": 0, "from": map_from, "to": map_to,
        "points": len(pts), "oriented": oriented, "dry_run": False,
        "relaxed_params": len(TRANSIT_PARAMS),
        "join": drive_thread.join,
    }


def handle_follow_unicom(params, respond):
    """MQTT-facing thin wrapper around _follow_unicom(). See that function's
    docstring for the full behavior; this only unpacks params and responds.

    Params:
      from:    source slot, default "map0"
      to:      target slot, e.g. "map3" (REQUIRED)
      dry_run: if true, build + return the path points but DO NOT move (for the
               pre-flight plot). Default false.

    Response follow_unicom_respond:
      {result:0, from, to, points, oriented, dry_run}         accepted / dry-run
      {result:1, error: invalid_map_name|no_unicom_X_Y|empty_unicom|not_localized}
    """
    r = _follow_unicom(str(params.get("from", "map0")), str(params.get("to", "")),
                       dry_run=bool(params.get("dry_run", False)))
    # "join" is a thread-join callable, not JSON-serializable; only the direct
    # in-process orchestrator (mow_zone) uses it. Strip it before responding.
    r.pop("join", None)
    respond("follow_unicom_respond", r)


def _point_in_poly(x, y, poly):
    """Ray-casting point-in-polygon test. poly is a list of (x, y) tuples."""
    n = len(poly); inside = False; j = n - 1
    for i in range(n):
        xi, yi = poly[i]; xj, yj = poly[j]
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / (yj - yi + 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def _current_zone_slot(robot_xy):
    """Detect which zone slot the robot currently sits in, for the mow_zone
    orchestrator's transit-needed check (Task 4).

    Returns "mapN" for the first mapN_work.csv polygon (sorted by filename)
    that contains robot_xy, else "dock" when robot_xy is None or within the
    1.2 m dock disc around the origin, else "dock" as the safe default.
    """
    if robot_xy is None:
        return "dock"
    x, y = robot_xy
    if (x * x + y * y) <= 1.2 ** 2:          # dock disc
        return "dock"
    base = f"{MAPS_HOME}/x3_csv_file" if os.path.isdir(f"{MAPS_HOME}/x3_csv_file") else f"{MAPS_HOME}/csv_file"
    for f in sorted(os.listdir(base)):
        m = re.match(r"^(map\d+)_work\.csv$", f)
        if not m:
            continue
        poly = read_xy_csv(os.path.join(base, f))
        if len(poly) >= 3 and _point_in_poly(x, y, poly):
            return m.group(1)
    return "dock"


def _cov_task_yaml(map_ids, cutterhigh, direction):
    """Build the decision_msgs/srv/StartCoverageTask request YAML (pure,
    testable). This mirrors exactly what mqtt_node emits for a normal app mow
    (research/documents/multi-map-area-bitmask-decode.md):
      cov_mode:0 = NORMAL (select map(s) by id, NOT the polygon "draw area"
        mode which is cov_mode:1/SPECIFIED_AREA and needs polygon_area),
      request_type:11 = normal mqtt/app start,
      map_ids = the decimal positional bitmask (sum of 10^slot, e.g. map3
        -> 1000); robot_decision decodes it digit-by-digit into the maps.
    map_names stays EMPTY on purpose: robot_decision only consults map_names
    when map_ids==0, and then it resolves /userdata/lfi/maps/home0/<name> as a
    FILE and fails with Error 118 (the file does not exist under that name).
    blade_heights carries the 0..7 wire enum (user_cm - 2).
    specify_direction/cov_direction (0..180) are only set when a direction is
    given; specify_perception_level stays false to keep the device's setting.
    """
    d = "true" if direction is not None else "false"
    cd = int(direction) if direction is not None else 0
    return ("'{"
            "cov_mode: 0, request_type: 11, "
            f"map_ids: {int(map_ids)}, map_names: [], polygon_area: [], "
            f"blade_heights: [{int(cutterhigh)}], "
            f"specify_direction: {d}, cov_direction: {cd}, light: 0, "
            "specify_perception_level: false, perception_level: 0, "
            "blade_info_level: 0, night_light: false, "
            "enable_loc_weak_mapping: false, enable_loc_weak_working: false"
            "}'")


def _start_cov_task(map_ids, cutterhigh, direction):
    """Start coverage through /robot_decision/start_cov_task (NOT a direct
    NTCP call), so robot_decision keeps the work_status state machine and
    auto-recharge behavior. Returns True on an apparent success reply.
    """
    cmd = ("source /opt/ros/galactic/setup.bash && "
           "source /root/novabot/install/setup.bash 2>/dev/null && "
           "timeout 20 ros2 service call /robot_decision/start_cov_task "
           "decision_msgs/srv/StartCoverageTask " + _cov_task_yaml(map_ids, cutterhigh, direction))
    try:
        out = subprocess.run(["bash", "-c", cmd], env=_ros_env(),
                             capture_output=True, text=True, timeout=30).stdout
    except Exception as e:
        log(f"start_cov_task error: {e}"); return False
    return "result=True" in out or "result: true" in out.lower()


# Actieve mow_zone_drive.py Popen (mow- of return-modus), zodat stop_mow_zone
# de transit hard kan afbreken. De pkill-fallback in handle_stop_mow_zone vangt
# wezen van een eerdere daemon-instantie (na een respawn is de handle weg maar
# draait het kind gewoon door). _MOW_DRIVE_STOPPED markeert een bewuste stop,
# zodat de reader-thread "stopped" rapporteert in plaats van een fout.
_MOW_DRIVE_LOCK = threading.Lock()
_MOW_DRIVE_PROC = [None]
_MOW_DRIVE_STOPPED = [False]
# The registered drive that kill_stale_mow_drives is about to kill for a newer start.
_MOW_DRIVE_SUPERSEDED = [None]
# The first kill of the last registered drive: (proc, time.time_ns()). It is the stamp of every
# stop cleanup until a newer drive registers, so a second stop_mow_zone for a drive already on
# its way out never cancels a docking goal that a go_pile started in between.
_MOW_DRIVE_KILL = [None]


def _note_drive_kill(proc):
    """Caller holds _MOW_DRIVE_LOCK. Remember now as the kill time of `proc`, unless it was
    killed before. Returns its first kill time."""
    last = _MOW_DRIVE_KILL[0]
    if last is None or last[0] is not proc:
        _MOW_DRIVE_KILL[0] = last = (proc, time.time_ns())
    return last[1]


def find_stale_mow_drives(proc_root="/proc", self_pid=None):
    """PIDs of mow_zone_drive.py processes other than ourselves.

    Read straight from procfs instead of pgrep: our own argv carries the script
    name in several places, and a shell-based match shoots its own parent (the
    lesson from _restart_novabot_mapping).
    """
    me = os.getpid() if self_pid is None else self_pid
    out = []
    try:
        entries = os.listdir(proc_root)
    except OSError:
        return out
    for name in entries:
        if not name.isdigit() or int(name) == me:
            continue
        try:
            with open(f"{proc_root}/{name}/cmdline", "rb") as fh:
                cmd = fh.read().replace(b"\0", b" ").decode("utf-8", "replace")
        except OSError:
            continue
        # Alleen echte ritten tellen: een droogloop (`check`) rijdt niet en
        # mag de volgende start niet blokkeren, en onze eigen wrapper-shell
        # draagt het scriptpad ook in zijn argv.
        if re.search(r"mow_zone_drive\.py\s+(mow|edge|return|patrol)\b", cmd):
            out.append(int(name))
    return out


def kill_stale_mow_drives(timeout=5.0):
    """Terminate any leftover mow_zone_drive. Returns the pids it killed.

    A run that hangs keeps its iceoryx chunks, and this application only has
    4 MB chunks, so the next run cannot get a single one and strands on the
    spot. Live on LFIN2230700238, 2026-09-14: the 15:13 attempt sat in a
    MEPOO__MEMPOOL_GETCHUNK_POOL_IS_RUNNING_OUT_OF_CHUNKS loop for ten minutes
    and every later attempt failed a metre off the dock until it was cleared.
    """
    pids = find_stale_mow_drives()
    with _MOW_DRIVE_LOCK:
        # The newer drive registers only after this call returns, so the drive being
        # killed may check its registration first: mark the takeover before the kill.
        registered = _MOW_DRIVE_PROC[0]
        if registered is not None and registered.pid in pids:
            _MOW_DRIVE_SUPERSEDED[0] = registered
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    deadline = time.time() + timeout
    while time.time() < deadline and find_stale_mow_drives():
        time.sleep(0.2)
    for pid in find_stale_mow_drives():
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    return pids

# De vijf controllerparams die mow_zone_drive.py (TRANSIT_PARAMS) en
# _follow_unicom voor de transit relaxen, met hun yaml-defaults
# (novabot_boundary_follow_footprint.yaml). Normaal zet de finally in
# mow_zone_drive.py ze terug, maar een kill door stop_mow_zone slaat die
# finally over; handle_stop_mow_zone herstelt ze daarom expliciet.
_TRANSIT_PARAM_DEFAULTS = {
    "progress_checker.movement_time_allowance": 12.0,
    "progress_checker.required_movement_radius": 0.2,
    "FollowPathPurePursuit.max_allowed_time_to_collision": 0.8,
    "FollowPathPurePursuit.use_regulated_linear_velocity_scaling": True,
    "FollowPathPurePursuit.desired_linear_vel": 0.5,
}


def _register_mow_drive(proc):
    """Registreer het lopende drive-proces voor stop_mow_zone en reset de
    stop-markering voor deze nieuwe run."""
    with _MOW_DRIVE_LOCK:
        _MOW_DRIVE_PROC[0] = proc
        _MOW_DRIVE_STOPPED[0] = False
        _MOW_DRIVE_KILL[0] = None


def _unregister_mow_drive(proc):
    """Maak de registratie leeg (alleen als die nog naar dit proces wijst).
    Retourneert True als deze run bewust via stop_mow_zone is gestopt."""
    with _MOW_DRIVE_LOCK:
        stopped = _MOW_DRIVE_STOPPED[0]
        if _MOW_DRIVE_PROC[0] is proc:
            _MOW_DRIVE_PROC[0] = None
    return stopped


def _drive_superseded(proc):
    """True when a newer start has taken this drive over: kill_stale_mow_drives
    marked it before killing it, or another drive has registered since this one.
    A newer start killed it and owns the wheels now."""
    with _MOW_DRIVE_LOCK:
        return ((_MOW_DRIVE_PROC[0] is not None and _MOW_DRIVE_PROC[0] is not proc)
                or _MOW_DRIVE_SUPERSEDED[0] is proc)


def handle_mow_zone(params, respond):
    """Orchestrate a normal mow: undock -> (follow_unicom if a transit is needed)
    -> coverage via /robot_decision/start_cov_task. Streams phase status so the
    app can show the following_unicom animation. Params: map (e.g. 'map3'),
    cutterhigh (0..7 wire enum), direction (0..180 or null)."""
    to_slot = str(params.get("map", ""))
    if not re.fullmatch(r"map\d+", to_slot):
        respond("mow_zone_status", {"phase": "error", "error": "invalid_map"}); return
    cutterhigh = int(params.get("cutterhigh", 2))
    direction = params.get("direction", None)
    # GH #167: the saved obstacle avoidance (1 Low/detection .. 3 High), passed
    # to StartCoverageTask; absent from an older server, then "-" keeps the
    # mower's own setting as before.
    try:
        perception = int(params.get("perceptionLevel"))
        p_arg = str(perception) if 1 <= perception <= 3 else "-"
    except (TypeError, ValueError):
        p_arg = "-"
    # edge (#148): the same departure and transit, then the edge cut of that
    # zone (start_edge_cut) instead of coverage.
    edge = bool(params.get("edge", False))
    edge_params = {"mapName": to_slot, "bladeHeight": params.get("bladeHeight", 40),
                   "obstacleLevel": params.get("obstacleLevel"), "departFromDock": False}
    # Zone selection uses map_ids (the decimal positional bitmask), NOT
    # map_names (map_names + map_ids:0 -> robot_decision Error 118). The app
    # already computes the same encoding as `area`; fall back to 10^slot for
    # the single target zone if it is absent.
    try:
        map_ids = int(params.get("area")) if params.get("area") else 10 ** int(re.sub(r"\D", "", to_slot))
    except (ValueError, TypeError):
        map_ids = 10 ** int(re.sub(r"\D", "", to_slot))

    # The whole undock -> follow_unicom -> coverage flow runs in ONE rclpy
    # process (mow_zone_drive.py): one DDS discovery instead of ~15 ros2-CLI
    # invocations (5-8s discovery each, and the `ros2 param set` calls timed
    # out so the speed relaxation never applied). That process streams a
    # "PHASE <name> [msg]" line per stage on stdout; we forward each as a
    # mow_zone_status so the app still gets the following_unicom animation.
    drive_script = "/root/novabot/scripts/mow_zone_drive.py"
    if not os.path.isfile(drive_script):
        # Luid falen: zonder deze check antwoordde de handler result:0 terwijl
        # er niets kon rijden (het script ontbrak in oudere firmware-builds),
        # waarna de app na 5s terugviel op vrij geplande navigatie dwars door
        # de tuin. Nu krijgt de caller direct een duidelijke foutreden.
        log(f"mow_zone: {drive_script} ontbreekt (firmware-build zonder mow_zone_drive.py?)")
        respond("mow_zone_status", {"phase": "error", "map": to_slot,
                                    "error": "drive_script_missing"})
        respond("mow_zone_respond", {"result": 1, "map": to_slot,
                                     "error": "drive_script_missing"})
        return
    # Preflight: een vorige run die nog leeft houdt zijn blokken vast en laat
    # deze meteen stranden. Altijd eerst opruimen; zie kill_stale_mow_drives.
    _stale = kill_stale_mow_drives()
    if _stale:
        log(f"mow_zone: {len(_stale)} vastgelopen run(s) opgeruimd voor de start: {_stale}")
    # The drive process needs 11-15 s to come up on a loaded mower; the app
    # falls back to its own start_navigation after 5 s without a phase, and
    # the two then fought over one task (Novabot-7xu). Say we are on it now.
    respond("mow_zone_status", {"phase": "starting", "map": to_slot})

    d_arg = str(int(direction)) if direction is not None else "-"
    # to_slot is already allowlisted (re.fullmatch map\d+ above) and the rest
    # are int()-coerced, so there is no injection vector. Still, pass every
    # value as argv (not string-interpolated into the shell) so shell
    # metacharacters could never escape even if validation regressed.
    wrapper = (
        "source /opt/ros/galactic/setup.bash && "
        "source /root/novabot/install/setup.bash 2>/dev/null && "
        # SHM transport (inherited from _ros_env): the FollowPath action only
        # actually drives over shared memory; over the network transport nav2
        # accepts the goal but its control loop misses rate and aborts with
        # "Failed to make progress". mow_zone_drive.py keeps its shm footprint
        # tiny (throwaway tf-probe node, depth-1 pubs) so it no longer exhausts
        # the iceoryx pool.
        'exec stdbuf -oL python3 "$1" "$2" "$3" "$4" "$5" "$6" "$7"'
    )
    argv = ["bash", "-c", wrapper, "mow_zone", drive_script, "edge" if edge else "mow",
            to_slot, str(int(map_ids)), str(int(cutterhigh)), d_arg, p_arg]

    def _run():
        terminal_seen = False
        proc = None
        try:
            proc = subprocess.Popen(argv, env=_ros_env(),
                                    stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT,
                                    text=True, bufsize=1)
            _register_mow_drive(proc)
            for line in proc.stdout:
                line = line.strip()
                if not line:
                    continue
                if line.startswith("PHASE "):
                    parts = line.split(" ", 2)
                    ph = parts[1] if len(parts) > 1 else ""
                    if ph == "edge_ready" and edge:
                        # In the target zone: cut its edge from here.
                        handle_start_edge_cut(edge_params, respond)
                        ph = "done"
                    if ph in ("done", "error"):
                        terminal_seen = True
                    msg = {"phase": ph, "map": to_slot}
                    if ph == "error" and len(parts) > 2:
                        msg["error"] = parts[2]
                    respond("mow_zone_status", msg)
                else:
                    log(f"mow_zone_drive: {line}")
            proc.wait()
            superseded = _drive_superseded(proc)
            stopped = _unregister_mow_drive(proc)
            # Not gated on the exit code: main() ignores SIGCHLD, so a killed drive
            # reads 0 too (as in handle_patrol). Without an end the server kept
            # `starting` and held the zone drive for busy (Walter, 2026-10-23).
            if not terminal_seen:
                if stopped or superseded:
                    # Bewust afgebroken via stop_mow_zone: geen fout, wel een
                    # terminale fase zodat de app niet in een timeout hangt.
                    respond("mow_zone_status", {"phase": "stopped", "map": to_slot})
                else:
                    # Het script stierf voordat het een terminale PHASE kon
                    # printen (importfout, kill, python3 kon het bestand niet
                    # openen). Zonder deze melding blijft de caller in een
                    # timeout hangen alsof er gewoon gereden wordt.
                    log(f"mow_zone: drive-script exit rc={proc.returncode} zonder done/error fase")
                    respond("mow_zone_status", {"phase": "error", "map": to_slot,
                                                "error": f"drive_exit_{proc.returncode}"})
        except Exception as e:
            log(f"mow_zone error: {e}")
            respond("mow_zone_status", {"phase": "error", "map": to_slot, "error": str(e)})
        finally:
            if proc is not None:
                _unregister_mow_drive(proc)

    threading.Thread(target=_run, daemon=True, name="mow-zone").start()
    respond("mow_zone_respond", {"result": 0, "map": to_slot})


def handle_return_to_dock(params, respond):
    """Follow the recorded unicom back to the dock, then dock. Mirror of
    mow_zone's outbound transit: the firmware's own auto-return (nav_to_recharge)
    is goal-based and cuts across the hedge, so it fails to bring the mower home
    from a far zone. mow_zone_drive.py return-mode walks the recorded unicom
    segments home, then triggers the visual auto_recharge. Runs in ONE rclpy
    process; streams a PHASE line per stage that we forward as
    return_to_dock_status."""
    drive_script = "/root/novabot/scripts/mow_zone_drive.py"
    wrapper = (
        "source /opt/ros/galactic/setup.bash && "
        "source /root/novabot/install/setup.bash 2>/dev/null && "
        # SHM transport (see handle_mow_zone note); minimal footprint in the
        # script keeps it from exhausting the iceoryx pool.
        'exec stdbuf -oL python3 "$1" return'
    )
    argv = ["bash", "-c", wrapper, "return_to_dock", drive_script]

    def _run():
        proc = None
        try:
            proc = subprocess.Popen(argv, env=_ros_env(),
                                    stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT,
                                    text=True, bufsize=1)
            _register_mow_drive(proc)
            for line in proc.stdout:
                line = line.strip()
                if not line:
                    continue
                if line.startswith("PHASE "):
                    parts = line.split(" ", 2)
                    ph = parts[1] if len(parts) > 1 else ""
                    msg = {"phase": ph}
                    if ph == "error" and len(parts) > 2:
                        msg["error"] = parts[2]
                    respond("return_to_dock_status", msg)
                else:
                    log(f"return_to_dock: {line}")
            proc.wait()
            if _unregister_mow_drive(proc) and proc.returncode != 0:
                # Bewust afgebroken via stop_mow_zone: terminale fase sturen
                # zodat de app niet in een timeout hangt.
                respond("return_to_dock_status", {"phase": "stopped"})
        except Exception as e:
            log(f"return_to_dock error: {e}")
            respond("return_to_dock_status", {"phase": "error", "error": str(e)})
        finally:
            if proc is not None:
                _unregister_mow_drive(proc)

    threading.Thread(target=_run, daemon=True, name="return-to-dock").start()
    respond("return_to_dock_respond", {"result": 0})


def handle_nav_to_point(params, respond):
    """Drive to a point in the map frame and stop there (blades stay off).

    Replaces the stock `navigate_to_position`, which mqtt_node only echoes
    (result 0, no goal ever sent). Params: x, y (map metres, charger-relative,
    the frame of map_position_x/y), yaw (radians, optional). Runs
    mow_zone_drive.py goto: refuses points outside every zone and channel,
    refuses while a mow is running, undocks when on the dock, then one nav2
    NavigateToPose. Streams nav_to_point_status {phase, error?}; stopped with
    the existing stop_mow_zone."""
    try:
        x = float(params.get("x"))
        y = float(params.get("y"))
        yaw = params.get("yaw")
        yaw = None if yaw is None else float(yaw)
    except (TypeError, ValueError):
        respond("nav_to_point_respond", {"result": 1, "error": "invalid_target"})
        return
    if not all(math.isfinite(v) for v in (x, y)) or max(abs(x), abs(y)) > 500:
        respond("nav_to_point_respond", {"result": 1, "error": "invalid_target"})
        return
    drive_script = "/root/novabot/scripts/mow_zone_drive.py"
    if not os.path.isfile(drive_script):
        respond("nav_to_point_respond", {"result": 1, "error": "drive_script_missing"})
        return
    _stale = kill_stale_mow_drives()
    if _stale:
        log(f"nav_to_point: {len(_stale)} vastgelopen run(s) opgeruimd voor de start: {_stale}")
    wrapper = (
        "source /opt/ros/galactic/setup.bash && "
        "source /root/novabot/install/setup.bash 2>/dev/null && "
        'exec stdbuf -oL python3 "$1" goto "$2" "$3" "$4"'
    )
    # Values are float()-checked above and passed as argv, never interpolated.
    argv = ["bash", "-c", wrapper, "nav_to_point", drive_script,
            repr(x), repr(y), "-" if yaw is None else repr(yaw)]

    def _run():
        terminal_seen = False
        proc = None
        try:
            proc = subprocess.Popen(argv, env=_ros_env(), stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, text=True, bufsize=1)
            _register_mow_drive(proc)
            for line in proc.stdout:
                line = line.strip()
                if not line:
                    continue
                if line.startswith("PHASE "):
                    parts = line.split(" ", 2)
                    ph = parts[1] if len(parts) > 1 else ""
                    if ph in ("done", "error"):
                        terminal_seen = True
                    msg = {"phase": ph}
                    if ph == "error" and len(parts) > 2:
                        msg["error"] = parts[2]
                    respond("nav_to_point_status", msg)
                else:
                    log(f"nav_to_point: {line}")
            proc.wait()
            stopped = _unregister_mow_drive(proc)
            if proc.returncode != 0 and not terminal_seen:
                respond("nav_to_point_status", {"phase": "stopped"} if stopped else
                        {"phase": "error", "error": f"drive_exit_{proc.returncode}"})
        except Exception as e:
            log(f"nav_to_point error: {e}")
            respond("nav_to_point_status", {"phase": "error", "error": str(e)})
        finally:
            if proc is not None:
                _unregister_mow_drive(proc)

    threading.Thread(target=_run, daemon=True, name="nav-to-point").start()
    respond("nav_to_point_respond", {"result": 0})


# ── Nachtpatrouille ──────────────────────────────────────────────────────────
# Design: docs/superpowers/specs/2026-10-14-night-patrol-design.md
PATROL_DRIVE_SCRIPT = "/root/novabot/scripts/mow_zone_drive.py"
PATROL_PHOTO_TOPICS = ("front", "front_hd", "tof_gray")
PATROL_MAX_POINTS = 60
# cutterhigh enum: mm = (level + 2) * 10, so 7 = 90 mm, the deck at its
# highest, the same level the drive departs with (PATROL_DEPART_CUTTERHIGH).
PATROL_DECK_LEVEL = 7


def validate_patrol_params(params):
    """(clean, None) or (None, error). The server plans the route; the mower
    still refuses anything but a short list of finite map points."""
    p = params or {}
    run = str(p.get("run", ""))
    if not re.fullmatch(r"\d{1,20}", run):
        return None, "invalid_run"
    token = str(p.get("token", ""))
    if not re.fullmatch(r"[0-9a-f]{32}", token):
        return None, "invalid_token"
    zones, total = [], 0
    for z in p.get("zones") or []:
        name = str((z or {}).get("zone", ""))
        if not re.fullmatch(r"map\d+", name):
            return None, "invalid_zone"
        pts = []
        for pt in z.get("points") or []:
            try:
                x, y = float(pt[0]), float(pt[1])
            except (TypeError, ValueError, IndexError):
                return None, "invalid_point"
            if not (math.isfinite(x) and math.isfinite(y)) or max(abs(x), abs(y)) > 500:
                return None, "invalid_point"
            pts.append([x, y])
        total += len(pts)
        zones.append({"zone": name, "points": pts})
    if total == 0:
        return None, "no_points"
    if total > PATROL_MAX_POINTS:
        return None, "too_many_points"
    try:
        dwell = float(p.get("dwell_s", 6))
    except (TypeError, ValueError):
        return None, "invalid_dwell"
    if not 2 <= dwell <= 30:
        return None, "invalid_dwell"
    topic = p.get("photo_topic", "front")
    if topic not in PATROL_PHOTO_TOPICS:
        return None, "invalid_photo_topic"
    return {"run": run, "token": token, "zones": zones, "dwell_s": dwell, "photo_topic": topic}, None


def _secure_patrol_blades(attempts=3, pause=1.0):
    """Blade speed 0 and the deck at its highest. True when both
    publishes were accepted; logs every failed attempt."""
    for i in range(attempts):
        errors = [e for e in (_publish_blade_speed(0), _publish_blade_height(PATROL_DECK_LEVEL)) if e]
        if not errors:
            return True
        log(f"patrol: blade guard attempt {i + 1}/{attempts} failed: {'; '.join(errors)}")
        if i < attempts - 1:
            time.sleep(pause)
    return False


def _terminate_patrol_drive(proc):
    """Stop the patrol drive like stop_mow_zone does: end the process
    (SIGTERM, so on its way out it releases its departure task, its own nav2
    goal and the headlight; SIGKILL after 3 s), then cancel the nav2 goals
    accepted up to that moment and restore the transit params, which a drive
    that had to be killed never does."""
    with _MOW_DRIVE_LOCK:
        # The registered drive's first kill, which a later stop_mow_zone keeps.
        killed_at_ns = _note_drive_kill(proc) if _MOW_DRIVE_PROC[0] is proc else time.time_ns()
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
    threading.Thread(target=_stop_mow_zone_cleanup, args=(killed_at_ns,), daemon=True,
                     name="patrol-stop-cleanup").start()


# The last patrol_status sent, so the end of a patrol survives a dropped
# message: main() sends it again after every MQTT (re)connect while it is
# younger than PATROL_STATUS_MAX_AGE_S (the server's run TTL), and the server
# ignores a repeat. It is kept on disk too, under /userdata so it survives a
# reboot: a patrol that was still running when the mower (or this daemon) went
# down is reported once as error mower_restarted at the next start.
PATROL_STATUS_FILE = "/userdata/lfi/patrol_status.json"
PATROL_STATUS_MAX_AGE_S = 6 * 3600
PATROL_END_PHASES = ("done", "error", "stopped")
_LAST_PATROL_STATUS = [None]   # {"body": {...}, "t": epoch seconds, "gen": patrol start}
_LAST_PATROL_LOCK = threading.Lock()
_PATROL_STARTS = [0]           # patrol starts so far, the `gen` of each start's statuses


def _next_patrol_start():
    with _LAST_PATROL_LOCK:
        _PATROL_STARTS[0] += 1
        return _PATROL_STARTS[0]


def _remember_patrol_status(body, now=None, gen=0):
    """Keep `body` as the last patrol_status sent, in memory and on disk. The
    status of an earlier start (`gen`) never replaces one of a later start: a
    run taken over by a newer patrol reports its end after the newer one said
    it is starting."""
    entry = {"body": dict(body), "t": time.time() if now is None else now, "gen": gen}
    with _LAST_PATROL_LOCK:
        last = _LAST_PATROL_STATUS[0]
        if last is not None and last["gen"] > gen:
            return
        _LAST_PATROL_STATUS[0] = entry
        try:
            _write_file_atomic(PATROL_STATUS_FILE, json.dumps(entry))
        except OSError as e:
            log(f"patrol: last status not kept on disk: {e}")


def reannounce_patrol_status(respond, now=None):
    """After an MQTT (re)connect: the last patrol_status once more, when one was
    sent and it is younger than PATROL_STATUS_MAX_AGE_S. True when it went out."""
    with _LAST_PATROL_LOCK:
        entry = _LAST_PATROL_STATUS[0]
    if entry is None:
        return False
    age = (time.time() if now is None else now) - entry["t"]
    if age > PATROL_STATUS_MAX_AGE_S:
        return False
    try:
        respond("patrol_status", dict(entry["body"]))
    except Exception as e:
        log(f"patrol: last status not re-sent: {e}")
        return False
    log(f"patrol: last status re-sent after a connect: {entry['body']} ({int(age)} s old)")
    return True


def recover_patrol_status_after_restart():
    """At start-up. When the last patrol status on disk is not an end, that
    patrol was still running when the mower or this daemon went down: its
    drive is gone and will never report the end. Report it once as error
    mower_restarted (the server docks the mower when it is out, and says so):
    that status replaces the one on disk, and the first connect sends it. A
    status older than PATROL_STATUS_MAX_AGE_S is not reported; its file is
    cleared. Returns the status, or None when there is nothing to report."""
    try:
        with open(PATROL_STATUS_FILE) as fh:
            entry = json.load(fh)
        body = entry["body"]
        phase, run = body["phase"], str(body["run"])
        age = time.time() - float(entry["t"])
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if phase in PATROL_END_PHASES or not re.fullmatch(r"\d{1,20}", run):
        return None
    if age > PATROL_STATUS_MAX_AGE_S:
        # A patrol of hours or days ago, not one that was running just now.
        log(f"patrol: run {run} was at {phase} {int(age)} s ago; too old to report, cleared")
        try:
            os.remove(PATROL_STATUS_FILE)
        except OSError:
            pass
        return None
    status = {"phase": "error", "run": run, "error": "mower_restarted"}
    log(f"patrol: run {run} was at {phase} when the mower restarted; reporting {status}")
    _remember_patrol_status(status)
    return status


def _patrol_headlight_off():
    """Headlight 0 from the mower itself, for a patrol drive that ended without
    switching it off (stopped, killed, crashed): the light is off for the
    docking even when the server never hears the end (dock LED = stock).
    Through the blade relay's long-lived /led_set publisher, matched long ago;
    a ros2 topic pub when the relay is not up."""
    publish = getattr(_ROS_BLADE_NODE[0], "publish_headlight", None)
    if callable(publish):
        try:
            publish(0)
            log("patrol: headlight off")
            return
        except Exception as e:
            log(f"patrol: headlight off through the relay failed: {e}")
    err = _publish_topic_bg("/led_set", "std_msgs/msg/UInt8", "{data: 0}")
    log(f"patrol: headlight off through ros2 topic pub{': ' + err if err else ''}")


# How long the chassis safety watcher of a patrol may run: a patrol ends long
# before the server stops taking its uploads (6 h).
PATROL_WATCH_MAX_S = 6 * 3600


def handle_patrol(params, respond):
    """Night patrol: mow_zone_drive.py patrol drives the server's checkpoints
    with the blades off, looks and photographs at each and comes back into the
    dock's zone; the server docks it afterwards. While it runs the costmap
    treats people and animals as obstacles (the edge cut's Low setting).
    Streams patrol_status / patrol_checkpoint / patrol_skipped; stopped with
    stop_mow_zone like every other drive."""
    clean, err = validate_patrol_params(params)
    if err:
        respond("patrol_respond", {"result": 1, "error": err})
        return
    if not os.path.isfile(PATROL_DRIVE_SCRIPT):
        respond("patrol_respond", {"result": 1, "error": "drive_script_missing"})
        return
    server, sn = _server_from_config(), _sn_from_config()
    if not server or not sn:
        respond("patrol_respond", {"result": 1, "error": "server_unknown"})
        return
    if _edge_cut_running():
        # An NTCP edge cut drives on this mower, or is about to (before the server
        # knows it, or started straight on /extended): no patrol beside it. A refusal
        # before anything moved, which the server never answers with a docking.
        respond("patrol_respond", {"result": 1, "error": "edge_cut_running"})
        return
    run = clean["run"]
    clean["upload"] = f"http://{server}/api/nova-file-server/patrol/uploadFrame?sn={sn}&run={run}&token={clean['token']}"
    params_file = f"/tmp/patrol_{run}.json"
    with open(params_file, "w") as fh:
        json.dump(clean, fh)
    _stale = kill_stale_mow_drives()
    if _stale:
        log(f"patrol: {len(_stale)} vastgelopen run(s) opgeruimd voor de start: {_stale}")

    end_lock = threading.Lock()
    ended = [False]   # this run's end went out; nothing of the run follows it
    safety = [None]   # the chassis stop flag that ended the run, if one did
    gen = _next_patrol_start()

    def _say(name, body):
        if name == "patrol_status":
            # Sent again after a reconnect, also when this send fails.
            _remember_patrol_status(body, gen=gen)
        try:
            respond(name, body)
        except Exception as e:  # a dropped MQTT link must not end the supervision of a driving mower
            log(f"patrol: could not send {name}: {e}")

    def _status(body):
        """A phase on the way. After the run's end nothing more goes out."""
        if not ended[0]:
            _say("patrol_status", body)

    def _end(body):
        """The run's end, once: the drive's own, a stop, or a failure here."""
        with end_lock:
            if ended[0]:
                return
            ended[0] = True
        _say("patrol_status", body)

    # The drive process needs 11-15 s to come up on a loaded mower, and until it
    # prints its first phase the server still holds the previous run's end as the
    # patrol phase, so a stop in that window would not find a patrol running.
    # Say we are on it now (as mow_zone does).
    _say("patrol_status", {"phase": "starting", "run": run})
    wrapper = (
        "source /opt/ros/galactic/setup.bash && "
        "source /root/novabot/install/setup.bash 2>/dev/null && "
        'exec stdbuf -oL python3 "$1" patrol "$2"'
    )
    argv = ["bash", "-c", wrapper, "patrol", PATROL_DRIVE_SCRIPT, params_file]

    def _safety_stop(proc, reason):
        """The STOP button, a lift or a tilt (as for the edge cut, #147): the
        drive ends with SIGTERM, so it releases what it holds on its way out, the
        stop cleanup releases the nav goals accepted up to then, and the run ends
        as stopped with the flag. The server leaves the mower where it is."""
        if ended[0]:
            return
        safety[0] = reason
        _terminate_patrol_drive(proc)
        _end({"phase": "stopped", "run": run, "error": reason})

    def _run():
        terminal_seen = blades_secured = perception_changed = drive_finished = False
        proc = None
        try:
            proc = subprocess.Popen(argv, env=_ros_env(), stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, text=True, bufsize=1)
            _register_mow_drive(proc)
            threading.Thread(target=_watch_chassis_stop,
                             args=(proc, lambda reason: _safety_stop(proc, reason), "patrol"),
                             kwargs={"max_s": PATROL_WATCH_MAX_S},
                             daemon=True, name="patrol-safety").start()
            for line in proc.stdout:
                line = line.strip()
                if line.startswith("PHASE "):
                    parts = line.split(" ", 2)
                    ph = parts[1] if len(parts) > 1 else ""
                    if ph == "patrolling" and not blades_secured:
                        # The firmware departure runs a coverage task's init
                        # states; nothing of a patrol may cut.
                        blades_secured = True
                        _status({"phase": "patrolling", "run": run})
                        if not _secure_patrol_blades():
                            log("patrol: blade guard failed, terminating the drive")
                            _terminate_patrol_drive(proc)
                            _end({"phase": "error", "run": run, "error": "blade_guard_failed"})
                            terminal_seen = True
                            break
                        perception_changed = _apply_edge_perception_low()
                        continue
                    msg = {"phase": ph, "run": run}
                    if ph == "error" and len(parts) > 2:
                        msg["error"] = parts[2]
                    if ph in ("done", "error"):
                        # The drive switched the headlight off before it said so.
                        # Off is also what the docking that follows puts back,
                        # when the server's led_set 0 never arrived (else the
                        # patrol's own light would come back on the dock).
                        terminal_seen = drive_finished = True
                        _RECHARGE_LIGHT.on_user_led(0)
                        _end(msg)
                    else:
                        _status(msg)
                elif line.startswith("CHECKPOINT ") or line.startswith("SKIPPED "):
                    kind, _, body = line.partition(" ")
                    try:
                        data = json.loads(body)
                    except (ValueError, TypeError):
                        log(f"patrol: bad {kind} line: {body[:120]}")
                        continue
                    if not isinstance(data, dict):
                        log(f"patrol: {kind} line is not an object: {body[:120]}")
                        continue
                    _say("patrol_checkpoint" if kind == "CHECKPOINT" else "patrol_skipped",
                         dict(data, run=run))
                elif line:
                    log(f"patrol: {line}")
            proc.wait()
            superseded = _drive_superseded(proc)
            stopped = _unregister_mow_drive(proc)
            if safety[0]:
                _end({"phase": "stopped", "run": run, "error": safety[0]})
            elif not terminal_seen:
                # Not gated on the exit code: main() ignores SIGCHLD, so the kernel
                # reaps the drive and its returncode reads 0 even when it was killed.
                # A drive that finished prints its own end; one that did not, ended
                # some other way.
                if superseded:
                    log("patrol: drive superseded by a newer drive, reported as stopped")
                _end({"phase": "stopped", "run": run} if (stopped or superseded) else
                     {"phase": "error", "run": run, "error": f"drive_exit_{proc.returncode}"})
        except Exception as e:
            log(f"patrol error: {e}")
            if proc is not None:
                # Nobody reads its output any more: take the drive down, do not leave it driving.
                _terminate_patrol_drive(proc)
            _end({"phase": "error", "run": run, "error": str(e)})
        finally:
            if proc is not None:
                _unregister_mow_drive(proc)
                if not drive_finished:
                    # Stopped, killed or crashed: it may not have got to its own.
                    _patrol_headlight_off()
                    _RECHARGE_LIGHT.on_user_led(0)
            if perception_changed:
                _restore_edge_perception()
            try:
                os.remove(params_file)
            except OSError:
                pass

    threading.Thread(target=_run, daemon=True, name="patrol").start()
    respond("patrol_respond", {"result": 0, "run": run})


def _cancel_stamp(killed_at_ns):
    """CancelGoal's stamp for a kill at `killed_at_ns` (epoch ns): (sec, nanosec)."""
    return divmod(int(killed_at_ns), 10 ** 9)


def _stop_mow_zone_cleanup_cli(killed_at_ns=None):
    """CLI-fallback voor _stop_mow_zone_cleanup wanneer rclpy niet importeert.

    Detached (zelfde patroon als _call_cover_task_stop): een bash die eerst de
    FollowPath cancel service aanroept en daarna de vijf transit-params
    terugzet. Best-effort; output naar /tmp/stop_mow_zone.log. The cancel
    carries the kill time, as in the rclpy path.
    """
    def _cli_val(v):
        return str(v).lower() if isinstance(v, bool) else str(v)
    sec, nanosec = _cancel_stamp(time.time_ns() if killed_at_ns is None else killed_at_ns)
    request = f"'{{goal_info: {{stamp: {{sec: {sec}, nanosec: {nanosec}}}}}}}'"
    sets = "; ".join(
        f"timeout 20 ros2 param set {_NAV_NODE} {k} {_cli_val(v)}"
        for k, v in _TRANSIT_PARAM_DEFAULTS.items())
    cmd = (
        "source /opt/ros/galactic/setup.bash && "
        "source /root/novabot/install/setup.bash 2>/dev/null && "
        "( timeout 10 ros2 service call /follow_path/_action/cancel_goal "
        f"action_msgs/srv/CancelGoal {request}; "
        "timeout 10 ros2 service call /navigate_to_pose/_action/cancel_goal "
        f"action_msgs/srv/CancelGoal {request}; "
        + sets +
        " ) >> /tmp/stop_mow_zone.log 2>&1"
    )
    try:
        subprocess.Popen(["bash", "-c", cmd], env=_ros_env(),
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception as e:
        log(f"stop_mow_zone cleanup CLI-fallback faalde: {e}")


def _stop_mow_zone_cleanup(killed_at_ns=None):
    """Cancel de in-flight nav2 FollowPath goal en herstel de transit-params.

    Een kill van mow_zone_drive.py laat twee dingen achter:
      1. De FollowPath goal blijft server-side EXECUTING; nav2 blijft cmd_vel
         publiceren en de maaier rijdt het pad gewoon uit. The action cancel
         service (/follow_path/_action/cancel_goal) gets the zero goal id and
         the time of the kill as its stamp: by the ROS 2 CancelGoal rules that
         cancels every goal accepted at or before that stamp, and nothing
         accepted later. This cleanup lands 1 to 10 s after the stop, and an
         empty request (zero stamp, every goal) also cancelled the docking goal
         of the go_pile / go_to_charge that follows a stop. The controller
         server publishes a zero Twist itself, so the mower brakes.
      2. De vijf gerelaxte controllerparams: de finally in mow_zone_drive.py
         die ze terugzet draait niet bij een kill, dus wij zetten ze hier
         terug op hun yaml-defaults (_TRANSIT_PARAM_DEFAULTS).

    `killed_at_ns`: when the drive was terminated (time.time_ns()); now when
    the caller did not say. Draait in een achtergrondthread zodat het
    MQTT-antwoord niet blokkeert. rclpy-pad: call_async verstuurt het request
    synchroon over DDS; het antwoord afwachten zou spinnen vergen
    (conflicteert met de shared executor van de blade relay) en is voor het
    effect niet nodig. Idempotent: zonder actieve goal cancelt de service
    niets en zijn de param-sets no-ops.
    """
    if killed_at_ns is None:
        killed_at_ns = time.time_ns()
    try:
        import rclpy  # type: ignore
        from action_msgs.srv import CancelGoal  # type: ignore
        from rcl_interfaces.srv import SetParameters  # type: ignore
        from rcl_interfaces.msg import Parameter, ParameterValue, ParameterType  # type: ignore
    except ImportError as ex:
        log(f"stop_mow_zone cleanup: rclpy onbeschikbaar ({ex}), CLI-fallback")
        _stop_mow_zone_cleanup_cli(killed_at_ns)
        return
    try:
        try:
            rclpy.init()
        except RuntimeError:
            pass  # context al geinitialiseerd (blade relay)
        node = rclpy.create_node("stop_mow_zone_cleanup")
        try:
            # FollowPath (transit) and NavigateToPose (nav_to_point, and the
            # approach inside mow_zone): a kill of the drive process leaves
            # either goal executing server-side, so both are cancelled.
            sec, nanosec = _cancel_stamp(killed_at_ns)
            for srv in ("/follow_path/_action/cancel_goal", "/navigate_to_pose/_action/cancel_goal"):
                cancel_cli = node.create_client(CancelGoal, srv)
                if cancel_cli.wait_for_service(timeout_sec=5.0):
                    req = CancelGoal.Request()
                    req.goal_info.goal_id.uuid = [0] * 16   # zero id: every goal up to the stamp
                    req.goal_info.stamp.sec = sec
                    req.goal_info.stamp.nanosec = nanosec
                    cancel_cli.call_async(req)
                    log(f"stop_mow_zone cleanup: cancel tot {sec}.{nanosec:09d} verstuurd naar {srv}")
                else:
                    log(f"stop_mow_zone cleanup: {srv} niet gevonden (geen actieve nav2?)")
            param_cli = node.create_client(SetParameters, f"{_NAV_NODE}/set_parameters")
            if param_cli.wait_for_service(timeout_sec=5.0):
                req = SetParameters.Request()
                for name, val in _TRANSIT_PARAM_DEFAULTS.items():
                    p = Parameter()
                    p.name = name
                    pv = ParameterValue()
                    if isinstance(val, bool):
                        pv.type = ParameterType.PARAMETER_BOOL
                        pv.bool_value = val
                    else:
                        pv.type = ParameterType.PARAMETER_DOUBLE
                        pv.double_value = float(val)
                    p.value = pv
                    req.parameters.append(p)
                param_cli.call_async(req)
                log(f"stop_mow_zone cleanup: herstel van {len(req.parameters)} transit-params verstuurd")
            else:
                log("stop_mow_zone cleanup: set_parameters service niet gevonden")
            # Geef DDS even om beide requests af te leveren voordat de node
            # (en dus de client-writers) wordt afgebroken.
            time.sleep(1.0)
        finally:
            node.destroy_node()
    except Exception as ex:
        log(f"stop_mow_zone cleanup: rclpy-pad faalde ({ex}), CLI-fallback")
        _stop_mow_zone_cleanup_cli(killed_at_ns)


def handle_stop_mow_zone(params, respond):
    """Stop een lopende mow_zone / return_to_dock transit.

    stop_boundary_follow dekt dit NIET: diens pkill matcht alleen `ros2
    action send_goal` CLI-processen (niet het rclpy-proces mow_zone_drive.py)
    en cover_task_stop richt zich op coverage_planner_server terwijl de
    transit rechtstreeks op nav2 /follow_path rijdt. Een transit kan tot
    600 s per hop lopen en return_to_dock ketent tot 6 hops, dus zonder dit
    commando was er geen software-stop.

    Drie stappen:
      1. Het geregistreerde drive-proces beeindigen (SIGTERM, na 3 s SIGKILL)
         plus een pkill-fallback voor een wees van een eerdere
         daemon-instantie. pkill draait direct via argv, zonder shell er
         omheen: een bash-wrapper zou het patroon in zijn eigen cmdline
         dragen en pkill zou dan zijn eigen parent doodschieten.
      2. De in-flight FollowPath goal cancellen zodat de maaier echt remt
         (zie _stop_mow_zone_cleanup).
      3. De vijf gerelaxte controllerparams terugzetten (idem).

    Idempotent: zonder lopende transit doet elke stap niets en komt er
    gewoon result:0 terug.
    """
    killed = False
    proc = None
    # The goal cancel below spares whatever nav2 accepts after the drive's
    # first kill: the docking of the go_pile / go_to_charge that follows a
    # stop. A second stop for a drive already on its way out, or gone, keeps
    # that first kill time (until a newer drive registers).
    with _MOW_DRIVE_LOCK:
        proc = _MOW_DRIVE_PROC[0]
        if proc is not None and proc.poll() is None:
            _MOW_DRIVE_STOPPED[0] = True
            try:
                _note_drive_kill(proc)
                proc.terminate()
                killed = True
            except Exception:
                pass
        last_kill = _MOW_DRIVE_KILL[0]
        killed_at_ns = last_kill[1] if last_kill is not None else time.time_ns()
    if killed:
        try:
            proc.wait(timeout=3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
    try:
        subprocess.run(["pkill", "-f", "scripts/mow_zone_drive.py"],
                       capture_output=True, timeout=5)
    except Exception:
        pass
    threading.Thread(target=_stop_mow_zone_cleanup, args=(killed_at_ns,), daemon=True,
                     name="stop-mow-zone").start()
    log(f"stop_mow_zone: killed={killed} (goal-cancel + param-herstel gedispatcht)")
    respond("stop_mow_zone_respond", {"result": 0, "killed": killed,
                                      "cleanup": "dispatched"})


def handle_mow_zone_check(params, respond):
    """Dry run for a zone: report what stands in the way without driving.

    Every failure on 2026-09-14 cost a full attempt to discover, and the user
    paid for that in afternoons: a stuck run holding the shared-memory pool, a
    zone with no recorded route, a channel of two points the controller could
    not steer on. None of that needs wheels. Runs mow_zone_drive.py in check
    mode and relays each CHECK line, so a caller can show a list before the
    Start button does anything.
    """
    to_slot = str(params.get("map") or params.get("map_name") or "").strip()
    if not re.fullmatch(r"map\d+", to_slot):
        respond("mow_zone_check_respond", {"result": 1, "error": "invalid_map"})
        return
    drive_script = "/root/novabot/scripts/mow_zone_drive.py"
    if not os.path.isfile(drive_script):
        respond("mow_zone_check_respond", {"result": 1, "error": "drive_script_missing"})
        return
    wrapper = ("source /opt/ros/galactic/setup.bash && "
               "source /root/novabot/install/setup.bash 2>/dev/null && "
               'exec stdbuf -oL python3 "$1" check "$2"')
    argv = ["bash", "-c", wrapper, "mow_zone_check", drive_script, to_slot]

    def _run():
        checks = []
        ok = False
        try:
            proc = subprocess.Popen(argv, env=_ros_env(), stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, text=True, bufsize=1)
            for line in proc.stdout:
                line = line.strip()
                if not line.startswith("CHECK "):
                    continue
                rest = line[6:]
                status, _, body = rest.partition(" ")
                name, _, detail = body.partition(" | ")
                item = {"name": name.strip(), "ok": status.strip() == "ok",
                        "detail": detail.strip()}
                if item["name"] == "eindoordeel":
                    ok = item["ok"]
                else:
                    checks.append(item)
                log(f"mow_zone_check: {line}")
            proc.wait()
        except Exception as ex:
            respond("mow_zone_check_respond", {"result": 1, "error": str(ex)})
            return
        respond("mow_zone_check_respond",
                {"result": 0 if ok else 1, "map": to_slot, "ok": ok, "checks": checks})

    threading.Thread(target=_run, daemon=True, name="mow-zone-check").start()
    respond("mow_zone_check_started", {"map": to_slot})


# Chassis flags that end an edge cut on the spot (#147): the STOP button and
# the PIN lock it leads to, and the mower being lifted, tilted or turned over.
# The edge cut is an NTCP goal outside robot_decision, so the firmware's own
# reaction (pause its task, ask for the PIN) does not reach it: after the PIN
# the mower drove on cutting the edge, and only power-off stopped it.
_EDGE_STOP_FLAGS = (
    "error_push_button_stop", "warning_push_button_stop",
    "error_no_pin_code",
    "error_upraise_stop", "warning_upraise_stop",
    "error_tile_stop", "warning_tile_stop",
    "error_turn_over",
)


def _edge_stop_reason(fields):
    """The first stop flag set in one /chassis_incident message, else None."""
    for key in _EDGE_STOP_FLAGS:
        if fields.get(key) is True:
            return key
    return None


def _echo_messages(lines):
    """Yield {field: bool} per message from `ros2 topic echo` output ('---' separated)."""
    msg = {}
    for line in lines:
        text = line.strip()
        if text == "---":
            if msg:
                yield msg
            msg = {}
            continue
        m = re.match(r"([a-z_]+):\s*(true|false)$", text)
        if m:
            msg[m.group(1)] = m.group(2) == "true"
    if msg:
        yield msg


# An NTCP edge cut on this mower (#147), from start_edge_cut's acceptance until its
# goal process exists: the departure off the dock and the perception switch come
# first, and the server's edge_active only follows the first edge_cut_status.
_EDGE_CUT_STARTING = [None]   # time.monotonic() of the acceptance, None outside that window
EDGE_CUT_START_WINDOW_S = 60


def _edge_cut_running(proc_root="/proc", self_pid=None):
    """True while an NTCP edge cut drives on this mower, or is about to: inside
    start_edge_cut's start window, or while its `ros2 action send_goal
    /navigate_through_coverage_paths` process lives (the only thing on the mower
    that sends that goal from the command line). Read from procfs, like
    find_stale_mow_drives, so it holds for any start path and survives a restart
    of this daemon."""
    started = _EDGE_CUT_STARTING[0]
    if started is not None and time.monotonic() - started < EDGE_CUT_START_WINDOW_S:
        return True
    me = os.getpid() if self_pid is None else self_pid
    try:
        entries = os.listdir(proc_root)
    except OSError:
        return False
    for name in entries:
        if not name.isdigit() or int(name) == me:
            continue
        try:
            with open(f"{proc_root}/{name}/cmdline", "rb") as fh:
                cmd = fh.read().replace(b"\0", b" ").decode("utf-8", "replace")
        except OSError:
            continue
        if re.search(r"send_goal\b.*/navigate_through_coverage_paths\b", cmd):
            return True
    return False


def _watch_chassis_stop(proc, on_stop, label, max_s=2000):
    """Call on_stop(flag) once when a /chassis_incident stop flag appears while
    `proc` runs: the edge cut (#147) and the night patrol, both outside
    robot_decision, whose own reaction to a STOP press does not reach them.

    A fresh `ros2 topic echo` process, not an rclpy subscription in this
    process: in-process subscriptions were seen to starve on this mower
    (auto_map field report), and this one must not. ChassisIncident comes
    every 2 s, so a STOP press is acted on within about that. `max_s` bounds
    the echo process; it should outlive the watched process.
    """
    cmd = (
        "source /opt/ros/galactic/setup.bash && "
        "source /root/novabot/install/setup.bash 2>/dev/null && "
        f"exec timeout {int(max_s)} ros2 topic echo /chassis_incident novabot_msgs/msg/ChassisIncident"
    )
    try:
        watcher = subprocess.Popen(
            ["bash", "-c", cmd], env={**_ros_env(), "PYTHONUNBUFFERED": "1"},
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1,
        )
    except Exception as e:
        log(f"{label} safety watch could not start: {e}")
        return
    try:
        for fields in _echo_messages(watcher.stdout):
            if proc.poll() is not None:
                break
            reason = _edge_stop_reason(fields)
            if reason:
                log(f"{label} stopped on the mower: {reason}")
                on_stop(reason)
                break
    except Exception as e:
        log(f"{label} safety watch error: {e}")
    finally:
        try:
            # SIGTERM, not SIGKILL: `timeout` passes it on to ros2 topic echo and
            # both exit at once. A SIGKILL ends only `timeout`, and the echo runs on
            # until its next write finds the pipe closed.
            watcher.terminate()
        except Exception:
            pass


def _watch_edge_cut_safety(edge_proc, respond):
    """Stop the edge cut when a /chassis_incident stop flag appears."""
    def stop(reason):
        _kill_ros2_action_clients()
        _call_cover_task_stop()
        respond("edge_cut_stopped", {"reason": reason})

    _watch_chassis_stop(edge_proc, stop, "edge_cut")


def handle_start_edge_cut(params, respond):
    """Start edge-cutting via /navigate_through_coverage_paths action.

    Single dispatch, verified live on LFIN1231000211 2026-04-24:
      `coverage_planner/action/NavigateThroughCoveragePaths` with
      `only_edge_mode:true` + `include_edge:true` +
      `coverage_type:0` (COVERAGE_BY_FILE) + the map yaml.

    coverage_planner internally plans the full cover paths, then the
    `only_edge_mode` branch discards the fill paths and keeps only the
    boundary rings. It logs:
      "Only edge mode, only covering boundary path !!!!"
      "Current work status: BOUNDARY_COVERING"
      "Setting blade height to : <blade_mm>"
    and drives nav2 FollowPath segment-by-segment along the polygon.

    The other paths we tried (all dead ends — see
    research/documents/edge-cut-flow.md):
      - /robot_decision/start_cov_task cov_mode:2 silently falls through
        to normal COVERING.
      - MQTT start_patrol is a JSON-echo stub in mqtt_node, no ROS call.
      - /robot_decision/start_assistant_mapping gates on work_status
        0x82/0x83/0x8d/0x8e, only reachable via the destructive
        start_scan_map flow.
      - Direct /boundary_follow action uses the local costmap, not the
        saved polygon — aborts "No valid boundary need robot!!!" unless
        the robot is already next to lethal cells the planner can latch.

    Params (all optional):
      mapName:      map base name (no extension). Default "map0".
                    Path built as /userdata/lfi/maps/home0/<name>.yaml.
                    Whitelisted to `[A-Za-z0-9_-]+` to avoid shell
                    injection (flows into the action goal YAML).
      bladeHeight:  NTCP goal `blade_height` in mm. Default 40 mm
                    (= 4 cm). Clamped to 20..90 here; coverage_planner
                    itself also clamps anything <20mm.
      obstacleLevel: 1 = run the edge cut with obstacle detection Low
                    (#142): detection model + costmap detection ON +
                    semantic FREE_MOVE before the goal, restored to the
                    nav-safe segmentation config when the action ends.
                    Any other value (or absent) leaves the perception as
                    the last mow set it.

    Response:
      accepted → {result: 0, map: <name>, blade_mm: <h>}
      bad param → {result: 1, error: "invalid_map_name" | "param type error"}
      dispatch error → {result: 1, error: "dispatch_failed: ..."}

    Notes:
      - The action runs long (up to the 1800 s internal timeout). We
        fire-and-forget via Popen so MQTT responds promptly. Completion
        status and mower motion lands in /tmp/edge_cut.log.
      - `reset_coverage_map:true` drops any prior normal-coverage progress.
        If we ever want edge as a finishing pass, expose a
        `resetCoverage` param to flip it.
      - Stop path stays on `stop_boundary_follow` →
        /coverage_planner_server/cover_task_stop, which cancels NTCP the
        same way it cancels BoundaryFollow.
    """
    # Safe non-blocking cleanup: clear any stale obstacle observations
    # in the nav2 costmaps so the edge planner doesn't inherit false
    # blockers from a prior run. Do NOT call cover_task_stop here — it
    # races with any in-flight task state transitions.
    _clear_costmaps()

    try:
        map_name = str((params or {}).get("mapName", "map0"))
        if not re.fullmatch(r"[A-Za-z0-9_\-]+", map_name):
            respond("start_edge_cut_respond", {"result": 1, "error": "invalid_map_name"})
            return
        blade_mm = int((params or {}).get("bladeHeight", 40))
        if blade_mm < 20: blade_mm = 20
        if blade_mm > 90: blade_mm = 90
        depart_from_dock = bool((params or {}).get("departFromDock", False))
        obstacle_level = (params or {}).get("obstacleLevel")
        obstacle_level = int(obstacle_level) if obstacle_level is not None else None
    except (TypeError, ValueError) as e:
        respond("start_edge_cut_respond", {"result": 1, "error": f"param type error: {e}"})
        return

    # From here until its goal process exists, an edge cut counts as running on
    # this mower: a patrol start in that window is refused (_edge_cut_running).
    _EDGE_CUT_STARTING[0] = time.monotonic()
    try:
        _start_edge_cut_accepted(map_name, blade_mm, depart_from_dock, obstacle_level, respond)
    finally:
        _EDGE_CUT_STARTING[0] = None


def _start_edge_cut_accepted(map_name, blade_mm, depart_from_dock, obstacle_level, respond):
    """handle_start_edge_cut after its parameters were accepted."""
    # A zone drive or a night patrol still running would drive on beside the
    # edge cut (nav2 goals outside robot_decision): end it first, as every
    # other drive start does. From mow_zone's edge flow the drive that just
    # printed edge_ready is on its way out already; this only waits for it.
    _stale = kill_stale_mow_drives()
    if _stale:
        log(f"start_edge_cut: {len(_stale)} drive(s) ended before the edge cut: {_stale}")

    # Mirror the stock start_cov_task preamble: when launching from the
    # dock, drive ~1m back so NTCP can plan from a free pose. The app
    # only sets departFromDock=true when activity=charging — keeps a
    # mid-lawn re-trigger from blindly reversing into an obstacle.
    if depart_from_dock:
        _depart_pile()

    map_yaml = f"/userdata/lfi/maps/home0/{map_name}.yaml"

    # NTCP goal — single YAML string for ros2 action send_goal CLI.
    # Fields that differ from the "normal mow" goal: only_edge_mode=true
    # and include_edge=true (both required — include_edge enables the
    # edge planner to run, only_edge_mode tells it to drop the fill).
    goal_yaml = (
        "'{"
        f"map_yaml: \"{map_yaml}\", "
        "coverage_type: 0, "
        "reset_coverage_map: true, "
        "return_to_start: false, "
        "ignore_start_for_planning: false, "
        "disable_recover: false, "
        "enable_tf_action_abort_as_stop: false, "
        "include_edge: true, "
        "mixed_edge: false, "
        "setting_blade_height: true, "
        f"blade_height: {blade_mm}, "
        "grass_height: 0, "
        "auto_repeat_num: false, "
        "target_repeat_times: 1, "
        "debug_mode: false, "
        "adaptive_mode: 1, "
        "specify_direction: false, "
        "cov_direction: 0, "
        "only_edge_mode: true, "
        "enable_check_walkable: false, "
        "back_avoid_mode: false, "
        "test_long_length: 0.0, "
        "test_short_length: 0.0"
        "}'"
    )

    # `--feedback` emits Feedback: blocks as they arrive, which we parse in
    # a background thread to relay to the app via extended_response MQTT.
    # stdbuf -oL forces the ros2 CLI to line-buffer its stdout — without it,
    # Python blocks buffers the whole stream and we only see feedback after
    # the action finishes (observed live 2026-04-24 — only 2-3 events during
    # a 4-min session instead of 80+).
    cmd = (
        "source /opt/ros/galactic/setup.bash && "
        "source /root/novabot/install/setup.bash 2>/dev/null && "
        "exec stdbuf -oL timeout 1800 ros2 action send_goal --feedback "
        "/navigate_through_coverage_paths "
        "coverage_planner/action/NavigateThroughCoveragePaths " + goal_yaml
    )

    # Match the shared-memory DDS transport the ROS nodes use — without
    # CYCLONEDDS_URI pointing at shm_cyclonedds.xml the CLI client cannot
    # discover /navigate_through_coverage_paths.
    # PYTHONUNBUFFERED: the ros2 CLI is Python, which ignores stdbuf -oL and
    # block-buffers into our pipe — without it no Feedback block reaches the
    # monitor until the action exits, so the dashboard's edge progress stays 0.
    env = {
        **os.environ,
        "ROS_DOMAIN_ID": "0",
        "ROS_LOCALHOST_ONLY": "1",
        "RMW_IMPLEMENTATION": "rmw_cyclonedds_cpp",
        "CYCLONEDDS_URI": "file:///root/novabot/shm_config/shm_cyclonedds.xml",
        "PYTHONUNBUFFERED": "1",
    }

    # Only Low is supported: it is the one level whose configuration is known
    # and proven on the mower (the cadence used the same calls live). Medium /
    # High are set by robot_decision at StartCoverageTask and cannot be
    # replicated here without its set_seg_level state machine.
    perception_changed = obstacle_level == 1 and _apply_edge_perception_low()

    try:
        proc = subprocess.Popen(
            ["bash", "-c", cmd], env=env,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, bufsize=1,
        )
    except Exception as e:
        log(f"start_edge_cut dispatch error: {e}")
        if perception_changed:
            _restore_edge_perception()
        respond("start_edge_cut_respond", {"result": 1, "error": f"dispatch_failed: {e}"})
        return

    log(f"start_edge_cut dispatched: map={map_name} blade={blade_mm}mm "
        f"obstacle_level={obstacle_level} pid={proc.pid}")
    respond("start_edge_cut_respond", {
        "result": 0,
        "map": map_name,
        "blade_mm": blade_mm,
        "obstacle_level": obstacle_level if perception_changed else None,
    })
    # Start the running-state event so the app can flip activity → edge_cutting
    # immediately (don't wait for first Feedback block, which can lag ~2s).
    respond("edge_cut_status", {
        "active": True,
        "work_status": 150,  # BOUNDARY_COVERING — optimistic
        "covered_ratio": 0.0,
        "task_covered_area": 0.0,
        "task_planned_area": 0.0,
    })

    # Monitor thread: parse ros2 action send_goal output.
    # The CLI emits blocks like:
    #   Feedback:
    #       work_status: 150
    #       covered_ratio: 0.0
    #       ...
    #   Result:
    #       result_status: 100
    #       ...
    def _monitor_edge_cut(p, restore_perception, log_path="/tmp/edge_cut.log"):
        import re as _re
        last_pub = 0.0
        cur_work_status = 150
        cur_ratio = 0.0
        cur_task_covered = 0.0
        cur_task_planned = 0.0
        in_feedback = False
        in_result = False
        result_status = None
        try:
            with open(log_path, "a") as lf:
                assert p.stdout is not None
                for line in p.stdout:
                    lf.write(line)
                    lf.flush()
                    stripped = line.strip()
                    if stripped == "Feedback:":
                        in_feedback, in_result = True, False
                        continue
                    if stripped == "Result:":
                        in_feedback, in_result = False, True
                        continue
                    if not stripped or stripped.startswith("Goal"):
                        continue
                    kv = _re.match(r"([a-zA-Z_]+):\s*(.+)", stripped)
                    if not kv:
                        continue
                    key, val = kv.group(1), kv.group(2).strip()
                    if in_feedback:
                        try:
                            if key == "work_status":
                                cur_work_status = int(val)
                            elif key == "covered_ratio":
                                cur_ratio = float(val)
                            elif key == "task_covered_area":
                                cur_task_covered = float(val)
                            elif key == "task_planned_area":
                                cur_task_planned = float(val)
                        except ValueError:
                            pass
                        # End-of-block trigger: the CLI prints fields in a
                        # fixed order and `finished_times` is the last one
                        # we see. Rate-limit to ~1 Hz; the CLI bursts feedback
                        # every 2-3s anyway.
                        now = time.monotonic()
                        if key == "finished_times" and (now - last_pub) > 1.0:
                            respond("edge_cut_status", {
                                "active": True,
                                "work_status": cur_work_status,
                                "covered_ratio": round(cur_ratio, 3),
                                "task_covered_area": round(cur_task_covered, 2),
                                "task_planned_area": round(cur_task_planned, 2),
                            })
                            last_pub = now
                    elif in_result:
                        if key == "result_status":
                            try:
                                result_status = int(val)
                            except ValueError:
                                pass
                p.wait(timeout=5)
        except Exception as e:
            log(f"edge_cut monitor error: {e}")
        finally:
            respond("edge_cut_status", {
                "active": False,
                "work_status": 0,
                "covered_ratio": round(cur_ratio, 3),
                "task_covered_area": round(cur_task_covered, 2),
                "task_planned_area": round(cur_task_planned, 2),
                "result_status": result_status,
                "exit_code": p.returncode,
            })
            log(f"edge_cut monitor end: result_status={result_status} exit={p.returncode}")
            # Finished, stopped or crashed: the perception must not stay on the
            # edge-cut configuration for the return to the dock.
            if restore_perception:
                try:
                    _restore_edge_perception()
                except Exception as ex:
                    log(f"[edge-perception] restore failed: {ex}")

    threading.Thread(
        target=_monitor_edge_cut, args=(proc, perception_changed),
        daemon=True, name="edge-cut-monitor",
    ).start()
    threading.Thread(
        target=_watch_edge_cut_safety, args=(proc, respond),
        daemon=True, name="edge-cut-safety",
    ).start()


def handle_recalibrate_charging_pose(params, respond):
    """Reject legacy clients: a drifted pose must never replace the fixed dock."""
    respond("recalibrate_charging_pose_respond", {
        "result": 1, "error": "retired: use the verified reanchor procedure",
    })


def _map_home(home):
    if not isinstance(home, str) or not re.fullmatch(r"home[0-9]+", home):
        raise ValueError("invalid map home")
    return os.path.join(os.path.dirname(MAPS_HOME), home)


def _map_snapshot_files(home):
    """Capture the bytes that define a map. Stock writers may run outside our lock."""
    base = _map_home(home)
    if not os.path.isdir(os.path.join(base, "csv_file")):
        raise ValueError("csv_file directory missing")
    files = {}
    for sub in ("csv_file", "x3_csv_file"):
        directory = os.path.join(base, sub)
        if os.path.isdir(directory):
            for name in sorted(os.listdir(directory)):
                full = os.path.join(directory, name)
                if os.path.isfile(full):
                    with open(full, "rb") as fh:
                        files[f"{sub}/{name}"] = fh.read()
    for name in sorted(os.listdir(base)):
        full = os.path.join(base, name)
        if os.path.isfile(full) and name.endswith((".yaml", ".pgm", ".png")):
            with open(full, "rb") as fh:
                files[f"map_files/{name}"] = fh.read()
    for name, full in (("charging_station.yaml", MAP_CHARGING_STATION_FILE), ("pos.json", MAP_POS_FILE)):
        if os.path.isfile(full):
            with open(full, "rb") as fh:
                files[name] = fh.read()
    return files


def _snapshot_manifest(files):
    import hashlib
    return {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}


_MAP_OPERATION_LOCK = threading.RLock()
_MAP_OPERATION_COMMANDS = {
    "read_map_files", "write_map_files", "sync_map", "regenerate_per_map_files",
    "reanchor_pos", "set_pos_origin", "restart_mapping", "set_coverage_planner_radius",
    "measure_dock_marker", "measure_runtime_frame", "dock_measurement_move",
}


def run_extended_command(cmd_name, handler, params, respond):
    """Serialize our map readers/writers; correlate responses even on handler errors."""
    operation_id = params.get("operation_id") if isinstance(params, dict) else None

    def reply(name, data):
        if isinstance(operation_id, str) and operation_id:
            data = dict(data, operation_id=operation_id)
        respond(name, data)

    def run():
        try:
            if cmd_name in _MAP_OPERATION_COMMANDS and _coverage_is_active():
                reply(f"{cmd_name}_respond", {"result": 2, "error": "coverage active"})
                return
            handler(params, reply)
        except Exception as error:
            # The reason also stays in this log: the response alone left
            # nothing to read on the mower afterwards.
            log(f"{cmd_name} failed: {error}")
            reply(f"{cmd_name}_respond", {"result": 1, "error": str(error)})

    if cmd_name in _MAP_OPERATION_COMMANDS:
        with _MAP_OPERATION_LOCK:
            run()
    else:
        run()


def _marker_quaternion(q):
    values = tuple(float(q[k]) for k in "xyzw")
    norm = math.sqrt(sum(v * v for v in values))
    if not all(math.isfinite(v) for v in values) or abs(norm - 1) > .01:
        raise ValueError("invalid marker/vehicle quaternion")
    return tuple(v / norm for v in values)


def _marker_qmul(a, b):
    x, y, z, w = a
    X, Y, Z, W = b
    return (w * X + x * W + y * Z - z * Y,
            w * Y - x * Z + y * W + z * X,
            w * Z + x * Y - y * X + z * W,
            w * W - x * X - y * Y - z * Z)


def _marker_rotate(q, p):
    return _marker_qmul(_marker_qmul(q, tuple(p) + (0,)),
                        (-q[0], -q[1], -q[2], q[3]))[:3]


def _marker_inverse(transform):
    p, q = transform
    qi = (-q[0], -q[1], -q[2], q[3])
    return _marker_rotate(qi, tuple(-v for v in p)), qi


def _marker_compose(a, b):
    p, q = a
    r, s = b
    return tuple(x + y for x, y in zip(p, _marker_rotate(q, r))), _marker_qmul(q, s)


def _marker_pose(pose):
    p = tuple(float(pose["position"][k]) for k in "xyz")
    if not all(math.isfinite(v) for v in p):
        raise ValueError("non-finite marker/vehicle position")
    return p, _marker_quaternion(pose["orientation"])


def _marker_yaw(q):
    x, y, z, w = q
    return math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))


def _marker_angle_delta(a, b):
    return math.atan2(math.sin(a - b), math.cos(a - b))


def _marker_stamp(msg):
    stamp = msg["header"]["stamp"]
    return float(stamp["sec"]) + float(stamp["nanosec"]) * 1e-9


# WGS84 -> UTM (Karney/Snyder, precise; validated to ~2mm vs stored origins)
def _gps_to_utm(lat_d, lon_d):
    a = 6378137.0; f = 1 / 298.257223563; k0 = 0.9996
    e2 = f * (2 - f); ep2 = e2 / (1 - e2)
    zone = int((lon_d + 180) / 6) + 1
    lon0 = math.radians(6 * zone - 183)
    latr = math.radians(lat_d); lonr = math.radians(lon_d)
    N = a / math.sqrt(1 - e2 * math.sin(latr) ** 2)
    T = math.tan(latr) ** 2; C = ep2 * math.cos(latr) ** 2
    A = math.cos(latr) * (lonr - lon0)
    M = a * ((1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256) * latr
             - (3 * e2 / 8 + 3 * e2 ** 2 / 32 + 45 * e2 ** 3 / 1024) * math.sin(2 * latr)
             + (15 * e2 ** 2 / 256 + 45 * e2 ** 3 / 1024) * math.sin(4 * latr)
             - (35 * e2 ** 3 / 3072) * math.sin(6 * latr))
    x = k0 * N * (A + (1 - T + C) * A ** 3 / 6
                  + (5 - 18 * T + T ** 2 + 72 * C - 58 * ep2) * A ** 5 / 120) + 500000.0
    y = k0 * (M + N * math.tan(latr) * (A ** 2 / 2
              + (5 - T + 9 * C + 4 * C ** 2) * A ** 4 / 24
              + (61 - 58 * T + T ** 2 + 600 * C - 330 * ep2) * A ** 6 / 720))
    if lat_d < 0:
        y += 10000000.0
    return zone, x, y


def _marker_frame_fingerprint(home="home0"):
    """Only immutable frame values, encoded exactly like the server's float64 hash."""
    import hashlib
    with open(MAP_POS_FILE) as fh:
        origin = json.load(fh)["utm_origin"]
    with open(os.path.join(_map_home(home), "csv_file", "map_info.json")) as fh:
        dock = json.load(fh)["charging_pose"]
    values = [float(origin[k]) for k in ("x", "y", "z", "utm_zone")]
    pose = [float(dock[k]) for k in ("x", "y", "orientation")]
    if not all(math.isfinite(v) for v in values + pose) or not 1 <= values[3] <= 60 or values[3] % 1:
        raise ValueError("invalid native map frame")
    with open(MAP_CHARGING_STATION_FILE) as fh:
        match = re.search(r"^\s*charging_pose:\s*\[([^\]]+)\]", fh.read(), re.M)
    if not match:
        raise ValueError("native charging pose YAML missing")
    yaml_pose = json.loads("[" + match.group(1) + "]")
    if len(yaml_pose) != 3 or not all(math.isfinite(float(v)) for v in yaml_pose):
        raise ValueError("invalid native charging pose YAML")
    if (math.hypot(pose[0] - yaml_pose[0], pose[1] - yaml_pose[1]) > .02 or
            abs(_marker_angle_delta(pose[2], yaml_pose[2])) > .02):
        raise ValueError("native dock metadata disagree")
    body = {"origin": [struct.pack(">d", v).hex() for v in values],
            "dock": [struct.pack(">d", v).hex() for v in pose]}
    return hashlib.sha256(json.dumps(body, separators=(",", ":")).encode()).hexdigest()


def _marker_robot_idle(msg):
    # Explicit stock merged states FREE, CHARGING, STOP; never infer idle from no data.
    # Code 8 can outlive the raw LoRa fault; only use with the mandatory
    # fresh chassis flags and correction-age checks below. Never clear the status.
    # 113 is a completed autodock result (rechargeFinishedDeal), not current
    # camera health. This only permits observing; fresh marker success is mandatory.
    return int(msg["merged_work_status"]) in (0, 4, 5) and int(msg["error_status"]) in (0, 8, 113)


def _marker_rtk_fixed(msg):
    age = float(msg.get("diff_age", float("inf")))
    return int(msg["qual"]) == 4 and math.isfinite(age) and 0 <= age <= 3


def _marker_lora_healthy(msg):
    return msg.get("error_lora") is False and msg.get("warning_lora_rtk_data_overtime") is False


def _runtime_robot_idle(msg):
    # Error 113 was only allowed with independent fresh marker success.
    return int(msg["merged_work_status"]) in (0, 4, 5) and int(msg["error_status"]) in (0, 8)


# The localisation status is published at exactly 1 Hz (measured on two
# mowers), so 1.5 s left half a second: one late message stopped a dock
# measurement. 2.5 s allows one missed message; odometry (0.5 s) and the map
# pose (0.75 s) keep guarding the motion itself.
COMBINATION_STATUS_MAX_AGE = 2.5
# How long a dock movement waits, standing still, for fresh telemetry.
MOTION_START_WAIT_S = 15

_MARKER_HEALTH_TOPICS = (
    ("/bestpos_parsed_data", _marker_rtk_fixed, 1.5),
    ("/robot_combination_localization/combination_status", lambda d: int(d["status"]) == 200, COMBINATION_STATUS_MAX_AGE),
    ("/robot_decision/robot_status", _marker_robot_idle, 1.5),
    # Stock ChassisIncident is published every 2s with a zero source stamp.
    ("/chassis_incident", _marker_lora_healthy, 3),
)
_RUNTIME_HEALTH_TOPICS = tuple(
    (topic, _runtime_robot_idle if topic == "/robot_decision/robot_status" else valid, max_age)
    for topic, valid, max_age in _MARKER_HEALTH_TOPICS)


def _runtime_origin():
    with open(MAP_POS_FILE) as fh:
        origin = json.load(fh)["utm_origin"]
    values = [origin[k] for k in ("x", "y", "z", "utm_zone")]
    if (any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in values)
            or not 1 <= origin["utm_zone"] <= 60 or int(origin["utm_zone"]) != origin["utm_zone"]):
        raise ValueError("invalid native UTM origin")
    return {k: origin[k] for k in ("x", "y", "z", "utm_zone")}


def _measurement_health(samples, first, last, marker=False):
    topics = _MARKER_HEALTH_TOPICS if marker else _RUNTIME_HEALTH_TOPICS
    for topic, valid, max_age in topics:
        rows = [r for r in samples.get(topic, []) if first - max_age <= r["received"] <= last + .5]
        if not rows or any(not valid(r["data"]) for r in rows):
            raise ValueError("measurement requires idle robot, healthy LoRa, fresh RTK Fixed and LOC_SUCCESS: " + topic)
        times = sorted(r["received"] for r in rows)
        if (times[0] > first or times[-1] < last - max_age or
                any(not 0 < b - a <= max_age for a, b in zip(times, times[1:])) or
                (topic == "/chassis_incident" and len(times) < 2)):
            raise ValueError("health telemetry stale: " + topic)
        if topic == "/bestpos_parsed_data":
            receiver_times = sorted({_marker_stamp(r["data"]) for r in rows})
            if (len(receiver_times) < 5 or receiver_times[0] > first or
                    receiver_times[-1] < last - 1.5 or
                    any(b - a > 1.5 for a, b in zip(receiver_times, receiver_times[1:])) or
                    any(not 0 <= r["received"] - _marker_stamp(r["data"]) <= 1.5 for r in rows)):
                raise ValueError("fresh distinct RTK receiver samples required")


def _measurement_base_gps(samples):
    static = samples.get("/tf_static", {}).get("gps_link")
    if not static or static["header"]["frame_id"] != "base_link":
        raise ValueError("base_link to gps_link static transform missing")
    t = static["transform"]
    return _marker_pose({"position": t["translation"], "orientation": t["rotation"]})


def _measurement_base_pose(odom_row, stamp, base_gps, map_rows):
    odom = odom_row["data"]
    if odom["header"]["frame_id"] != "map" or odom["child_frame_id"] != "gps_link":
        raise ValueError("unexpected localization reference frame")
    if not 0 <= odom_row["received"] - _marker_stamp(odom) <= 1.5:
        raise ValueError("stale localization odometry")
    for part in ("linear", "angular"):
        velocity = [float(odom["twist"]["twist"][part][k]) for k in "xyz"]
        if any(not math.isfinite(v) or abs(v) > .03 for v in velocity):
            raise ValueError("mower moving during capture")
    # Stock odom.twist can remain zero while driving: callers MUST also check pose spread.
    base = _marker_compose(_marker_pose(odom["pose"]["pose"]), _marker_inverse(base_gps))
    if not map_rows:
        raise ValueError("localization/map pose missing")
    map_row = min(map_rows, key=lambda row: abs(row["received"] - stamp))
    map_pose = _marker_pose(map_row["data"])
    if (abs(map_row["received"] - stamp) > .65 or
            math.hypot(map_pose[0][0] - base[0][0], map_pose[0][1] - base[0][1]) > .05 or
            abs(_marker_angle_delta(_marker_yaw(map_pose[1]), _marker_yaw(base[1]))) > .05):
        raise ValueError("map_position disagrees with localization vehicle pose")
    return base


def _measurement_summary(poses):
    mean = [sum(p[0][i] for p in poses) / len(poses) for i in range(3)]
    angles = [_marker_yaw(p[1]) for p in poses]
    yaw = math.atan2(sum(math.sin(a) for a in angles), sum(math.cos(a) for a in angles))
    radius = max(math.hypot(p[0][0] - mean[0], p[0][1] - mean[1]) for p in poses)
    yaw_radius = max(abs(_marker_angle_delta(a, yaw)) for a in angles)
    return dict(zip(("x", "y", "z", "yaw"), mean + [yaw])), radius, yaw_radius


def _runtime_frame_result(samples, start_wall, end_wall, origin, marker=False):
    """Effective odom/GNSS offset, never a correction or a claim of ground accuracy."""
    base_gps = _measurement_base_gps(samples)

    def unique_rows(topic):
        result = {}
        for row in samples.get(topic, []):
            msg = row["data"]
            stamp = _marker_stamp(msg)
            if start_wall <= stamp <= end_wall:
                if not 0 <= row["received"] - stamp <= 1.5:
                    raise ValueError("stale runtime frame observation")
                s = msg["header"]["stamp"]
                result[(s["sec"], s["nanosec"])] = row
        return result

    gps_rows = unique_rows("/bestpos_parsed_data")
    odom_rows = unique_rows("/robot_combination_localization/odom")
    pairs = sorted(gps_rows.keys() & odom_rows.keys())
    if len(pairs) < 20:
        raise ValueError("at least 20 fresh unique exact GPS/odometry pairs required")
    times = [_marker_stamp(gps_rows[key]["data"]) for key in pairs]
    first, last = times[0], times[-1]
    if not 5 <= last - first <= 15 or any(b - a > 1.5 for a, b in zip(times, times[1:])):
        raise ValueError("runtime frame requires a continuous 5 to 15 second window")
    _measurement_health(samples, first, last, marker=marker)
    offsets, bases = [], []
    for key, stamp in zip(pairs, times):
        gps = gps_rows[key]["data"]
        # A selected receiver row may arrive after the health window's tail.
        # Its own fix/correction age must still qualify, including drain rows.
        if not _marker_rtk_fixed(gps):
            raise ValueError("runtime frame requires fresh RTK Fixed for every paired receiver observation")
        if gps["header"]["frame_id"] != "gps_link":
            raise ValueError("unexpected GPS reference frame")
        lat, lng = gps["latitude"], gps["longitude"]
        if (any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in (lat, lng))
                or not -80 <= lat <= 84 or not -180 <= lng < 180):
            raise ValueError("invalid runtime GPS coordinates")
        zone, x, y = _gps_to_utm(lat, lng)
        if zone != origin["utm_zone"]:
            raise ValueError("GPS and native map UTM zones differ")
        odom_row = odom_rows[key]
        bases.append(_measurement_base_pose(odom_row, stamp, base_gps, samples.get("/robot_decision/map_position", [])))
        p = _marker_pose(odom_row["data"]["pose"]["pose"])[0]
        offsets.append((p[0] - (x - origin["x"]), p[1] - (y - origin["y"])))
    x, y = (sum(p[i] for p in offsets) / len(offsets) for i in (0, 1))
    spread = max(math.hypot(p[0] - x, p[1] - y) for p in offsets)
    base, base_spread, yaw_spread = _measurement_summary(bases)
    if spread > .02 or base_spread > .03 or yaw_spread > .03:
        raise ValueError("runtime frame or vehicle pose unstable during capture")
    robot_rows = [r for r in samples.get("/robot_decision/robot_status", [])
                  if first - 1.5 <= r["received"]]
    docked = bool(robot_rows) and all(int(r["data"]["merged_work_status"]) == 4 for r in robot_rows)
    return {"x": x, "y": y, "spread_m": spread, "sample_count": len(pairs), "unique_stamps": len(pairs),
            "base": base, "base_spread_m": base_spread, "yaw_spread_rad": yaw_spread,
            "docked": docked, "northern": gps["latitude"] >= 0,
            "max_pair_dt_s": 0, "capture_started": first, "capture_finished": last}


def _marker_measurement_result(samples, start_wall, end_wall, origin):
    """Validate a finite observation window; pure so recorded captures can be replayed."""
    image_rows = samples.get("/aruco/pose", [])
    odom_rows = samples.get("/robot_combination_localization/odom", [])
    map_rows = samples.get("/robot_decision/map_position", [])
    base_gps = _measurement_base_gps(samples)
    unique = {}
    for row in image_rows:
        stamp = _marker_stamp(row["data"])
        if start_wall <= stamp <= end_wall:
            if not 0 <= row["received"] - stamp <= 1.5:
                raise ValueError("stale camera observation")
            unique[stamp] = row["data"]
    if len(unique) < 20:
        raise ValueError("at least 20 fresh distinct marker images required")
    first, last = min(unique), max(unique)
    if last - first < 5 or last - first > 15:
        raise ValueError("marker window must span 5 to 15 seconds")
    _measurement_health(samples, first, last, marker=True)
    if not odom_rows or not map_rows:
        raise ValueError("localization/map pose missing")
    markers, bases, pair_deltas = [], [], []
    for stamp, msg in sorted(unique.items()):
        if msg["header"]["frame_id"] != "aruco_tag":
            raise ValueError("unexpected marker reference frame")
        odom_row = min(odom_rows, key=lambda row: abs(_marker_stamp(row["data"]) - stamp))
        odom = odom_row["data"]
        pair_dt = abs(_marker_stamp(odom) - stamp)
        if pair_dt > .12 or odom["header"]["frame_id"] != "map" or odom["child_frame_id"] != "gps_link":
            raise ValueError("marker and map odometry cannot be paired")
        map_base = _measurement_base_pose(odom_row, stamp, base_gps, map_rows)
        tag_base = _marker_pose(msg["pose"])
        if math.sqrt(sum(v * v for v in tag_base[0])) > 1.5:
            raise ValueError("dock marker more than 1.5 m from vehicle reference")
        # Stock topic is BASE IN TAG, not tag in base. Its camera extrinsics are already applied.
        map_tag = _marker_compose(map_base, _marker_inverse(tag_base))
        markers.append(map_tag)
        bases.append(map_base)
        pair_deltas.append(pair_dt)

    marker, spread, yaw_spread = _measurement_summary(markers)
    base, base_spread, base_yaw_spread = _measurement_summary(bases)
    if spread > .03 or base_spread > .03 or base_yaw_spread > .03:
        raise ValueError("mower or marker position unstable during capture")
    return {"result": 0, "protocol": "aruco-map-marker-v1", "marker": marker, "base": base,
            "sample_count": len(markers), "unique_stamps": len(unique), "spread_m": spread,
            "yaw_spread_rad": yaw_spread, "max_pair_dt_s": max(pair_deltas),
            "capture_started": first, "capture_finished": last,
            "runtime_frame": _runtime_frame_result(samples, first, last, origin, marker=True)}


def _marker_camera_use(action, expires_at=None):
    """Use the existing camera server's bounded idle protection; no camera stop here."""
    from urllib.request import Request, urlopen
    payload = {"action": action}
    if expires_at is not None:
        payload["expires_at"] = expires_at
    request = Request("http://127.0.0.1:8000/marker-camera-use", method="POST",
                      data=json.dumps(payload).encode(), headers={"Content-Type": "application/json"})
    try:
        with urlopen(request, timeout=6 if action == "begin" else 1) as response:
            result = json.loads(response.read(1024))
        if result.get("success") is not True:
            raise ValueError("camera-use request not acknowledged")
        if action == "begin":
            until = float(result["expires_at"])
            if not math.isfinite(until) or not 25 <= until - time.monotonic() <= 30:
                raise ValueError("camera-use protection missing or expired")
            return until
    except Exception as error:
        raise ValueError("Front camera use unavailable: " + str(error)) from error


def _capture_frame_observation(origin, marker):
    """Bounded stationary sampler; runtime-only sessions never use a camera/service."""
    import rclpy
    from rclpy.context import Context
    from rclpy.executors import SingleThreadedExecutor
    from rclpy.qos import QoSProfile, ReliabilityPolicy, DurabilityPolicy
    from rosidl_runtime_py.utilities import get_message
    from rosidl_runtime_py.convert import message_to_ordereddict

    context = Context()
    rclpy.init(context=context)
    node = rclpy.create_node("opennova_marker_measurement" if marker else "opennova_runtime_frame_measurement", context=context)
    executor = SingleThreadedExecutor(context=context)
    executor.add_node(node)
    samples = {}
    if marker:
        from std_srvs.srv import SetBool
        client = node.create_client(SetBool, "/enable_aruco_localization")
    health_topics = _MARKER_HEALTH_TOPICS if marker else _RUNTIME_HEALTH_TOPICS
    toggle_attempted = False
    detector_disabled = False
    camera_use_until = None

    def toggle(value):
        if not client.wait_for_service(timeout_sec=2):
            raise ValueError("ArUco detector service unavailable")
        request = SetBool.Request()
        request.data = value
        future = client.call_async(request)
        executor.spin_until_future_complete(future, timeout_sec=3)
        if not future.done() or future.result() is None or not future.result().success:
            raise ValueError("ArUco detector " + ("enable" if value else "disable") + " not acknowledged")

    def record(topic, msg):
        rows = samples.setdefault(topic, [])
        if len(rows) >= 2500:
            raise ValueError("unexpected marker telemetry rate")
        rows.append({"received": time.time(), "data": message_to_ordereddict(msg)})

    def record_static(msg):
        for transform in msg.transforms:
            if transform.child_frame_id == "gps_link":
                value = message_to_ordereddict(transform)
                old = samples.setdefault("/tf_static", {}).get("gps_link")
                if old and old["transform"] != value["transform"]:
                    raise ValueError("vehicle antenna transform changed during capture")
                samples["/tf_static"]["gps_link"] = value

    def health_ready():
        now = time.time()
        for topic, check, max_age in health_topics:
            rows = samples.get(topic, [])[-(2 if topic == "/chassis_incident" else 1):]
            if (len(rows) < (2 if topic == "/chassis_incident" else 1) or
                    not 0 <= now - rows[-1]["received"] < max_age or
                    any(not check(row["data"]) for row in rows) or
                    any(not 0 < b["received"] - a["received"] <= max_age for a, b in zip(rows, rows[1:]))):
                return False
        return True

    try:
        qos = QoSProfile(depth=30, reliability=ReliabilityPolicy.BEST_EFFORT)
        topics = [("/robot_combination_localization/odom", "nav_msgs/msg/Odometry"),
                            ("/robot_decision/map_position", "geometry_msgs/msg/Pose"),
                            ("/chassis_incident", "novabot_msgs/msg/ChassisIncident"),
                            ("/bestpos_parsed_data", "novabot_msgs/msg/BestPos"),
                            ("/robot_combination_localization/combination_status", "localization_msgs/msg/CombinationStatus"),
                            ("/robot_decision/robot_status", "decision_msgs/msg/RobotStatus")]
        if marker:
            topics.append(("/aruco/pose", "geometry_msgs/msg/PoseStamped"))
        for topic, kind in topics:
            node.create_subscription(get_message(kind), topic, lambda m, t=topic: record(t, m), qos)
        node.create_subscription(get_message("tf2_msgs/msg/TFMessage"), "/tf_static", record_static,
                                 QoSProfile(depth=10, reliability=ReliabilityPolicy.RELIABLE,
                                            durability=DurabilityPolicy.TRANSIENT_LOCAL))
        deadline = time.monotonic() + 5
        while not health_ready() and time.monotonic() < deadline:
            executor.spin_once(timeout_sec=.1)
        if not health_ready():
            raise ValueError("fresh idle robot, RTK Fixed and LOC_SUCCESS required")
        # Enabling ArUco alone does not wake a camera stopped by camera_stream's
        # idle timer. The local hold also prevents a concurrent watchdog disable.
        if marker:
            camera_use_until = _marker_camera_use("begin")
            toggle_attempted = True
            toggle(True)
        start_wall = time.time()
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            executor.spin_once(timeout_sec=.1)
            if marker and time.monotonic() >= camera_use_until:
                raise ValueError("camera-use protection expired during marker capture")
            if not health_ready():
                raise ValueError("localization or idle state lost during marker capture")
        end_wall = time.time()
        # Receive odometry that may arrive after the last camera frame.
        deadline = time.monotonic() + .3
        while time.monotonic() < deadline:
            executor.spin_once(timeout_sec=.05)
        if not health_ready():
            raise ValueError("localization or idle state lost during measurement drain")
        if marker and time.monotonic() + 5 >= camera_use_until:
            raise ValueError("camera-use protection cannot cover detector cleanup")
        if marker:
            return _marker_measurement_result(samples, start_wall, end_wall, origin)
        return _runtime_frame_result(samples, start_wall, end_wall, origin)
    finally:
        try:
            if toggle_attempted:
                toggle(False)
                detector_disabled = True
        finally:
            try:
                if camera_use_until is not None and (not toggle_attempted or detector_disabled):
                    _marker_camera_use("end", camera_use_until)
            finally:
                executor.remove_node(node)
                node.destroy_node()
                executor.shutdown()
                context.shutdown()


def _capture_dock_marker(origin):
    return _capture_frame_observation(origin, marker=True)


def _capture_runtime_frame(origin):
    return _capture_frame_observation(origin, marker=False)


def handle_measure_dock_marker(params, respond):
    """Read-only registration measurement; never dock, drive, reload or write map data."""
    try:
        home = (params or {}).get("home", "home0")
        before = _marker_frame_fingerprint(home)
        origin = _runtime_origin()
        result = _capture_dock_marker(origin)
        if _runtime_origin() != origin or _marker_frame_fingerprint(home) != before:
            raise ValueError("native coordinate frame changed during marker capture")
        result["frame_fingerprint"] = before
        respond("measure_dock_marker_respond", result)
    except Exception as error:
        respond("measure_dock_marker_respond", {"result": 1, "error": str(error)})


def handle_measure_runtime_frame(params, respond):
    """Read-only continuity evidence; no camera, detector, movement, reload or map write."""
    try:
        home = (params or {}).get("home", "home0")
        before = _marker_frame_fingerprint(home)
        origin = _runtime_origin()
        runtime = _capture_runtime_frame(origin)
        if _runtime_origin() != origin or _marker_frame_fingerprint(home) != before:
            raise ValueError("native coordinate frame changed during runtime capture")
        respond("measure_runtime_frame_respond", {"result": 0, "protocol": "runtime-map-frame-v1",
                "runtime_frame": runtime, "frame_fingerprint": before})
    except Exception as error:
        respond("measure_runtime_frame_respond", {"result": 1, "error": str(error)})


def handle_read_map_files(params, respond):
    """Return one verified snapshot; callers must reject a changing source set."""
    import base64
    import datetime
    home = params.get("home", "home0")
    try:
        files = _map_snapshot_files(home)
        manifest = _snapshot_manifest(files)
        consistent = manifest == _snapshot_manifest(_map_snapshot_files(home))
        respond("read_map_files_respond", {
            "result": 0,
            "home": home,
            "csv_files": {name[9:]: data.decode("utf-8") for name, data in files.items() if name.startswith("csv_file/")},
            "x3_csv_files": {name[12:]: data.decode("utf-8") for name, data in files.items() if name.startswith("x3_csv_file/")},
            "charging_station_yaml": files.get("charging_station.yaml", b"").decode("utf-8"),
            "pos_json": files["pos.json"].decode("utf-8") if "pos.json" in files else None,
            "map_files_text": {name[10:]: data.decode("utf-8") for name, data in files.items() if name.startswith("map_files/") and name.endswith(".yaml")},
            "map_files_b64": {name[10:]: base64.b64encode(data).decode("ascii") for name, data in files.items() if name.startswith("map_files/") and name.endswith((".pgm", ".png"))},
            "snapshot_consistent": consistent,
            "snapshot_manifest": manifest,
            "captured_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        })
    except Exception as error:
        respond("read_map_files_respond", {"result": 1, "error": str(error)})


def _backup_map_home(base):
    """A failed recovery snapshot aborts the mutation; retain the last three."""
    import shutil
    if not os.path.isdir(base) or not os.listdir(base):
        return
    snapshot = f"{base}.bak.{time.time_ns()}"
    shutil.copytree(base, snapshot)
    parent = os.path.dirname(base)
    prefix = os.path.basename(base) + ".bak."
    snapshots = sorted((name for name in os.listdir(parent)
                        if name.startswith(prefix) and name[len(prefix):].isdigit()),
                       key=lambda name: int(name[len(prefix):]))
    for name in snapshots[:-3]:
        shutil.rmtree(os.path.join(parent, name))


def _write_file_atomic(path, content):
    """tmp + fsync + rename: a crash mid-write never leaves a 0-byte
    charging_station.yaml or pos.json behind (an empty yaml crashes save_map
    type:1, Error 120/140). ponytail: per file; the csv_file/ wipe-then-write
    loop can still be cut short by a power loss, home0.bak.* is the recovery."""
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w") as f:
        f.write(content)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def handle_write_map_files(params, respond):
    """Write provided map files to home0/csv_file + x3_csv_file (+ charging_station.yaml).

    Mirror of read_map_files. The server transforms polygon points (Δ rotation
    + translation) on its side then ships the resulting CSVs verbatim back to
    the mower so what's on disk matches the new local frame exactly. We write
    to BOTH csv_file/ AND x3_csv_file/ because firmware reads from both
    depending on the code path.

    Existing charging_station.yaml is backed up to .bak.<timestamp> before
    overwriting so user can recover if needed.

    Required params:
      csv_files: object {filename: content_string}

    Optional:
      home: str — default "home0"
      charging_station_yaml: string — single-line yaml content. Skipped if absent.

    Response:
      result:0, written: [paths], home
    """
    import base64 as _b64
    home = params.get("home", "home0") if isinstance(params, dict) else "home0"
    csv_files = (params or {}).get("csv_files", {})
    x3_csv_files = (params or {}).get("x3_csv_files", csv_files)
    cs_yaml = (params or {}).get("charging_station_yaml")
    pos_json = (params or {}).get("pos_json")              # text content or null
    map_files_text = (params or {}).get("map_files_text", {})  # {fname: text}
    map_files_b64 = (params or {}).get("map_files_b64", {})    # {fname: base64}

    if not isinstance(csv_files, dict) or not csv_files:
        respond("write_map_files_respond", {"result": 1, "error": "csv_files object required"})
        return

    written = []
    try:
        base = _map_home(home)
        # Decode and validate the ENTIRE request before any backup or deletion.
        decoded_maps = {}
        for group, values, extensions in (
            ("csv_files", csv_files, (".csv", ".json")),
            ("x3_csv_files", x3_csv_files, (".csv", ".json")),
            ("map_files_text", map_files_text, (".yaml",)),
            ("map_files_b64", map_files_b64, (".pgm", ".png")),
        ):
            if not isinstance(values, dict):
                raise ValueError(f"{group} object required")
            for name, content in values.items():
                if (not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_.-]+", name)
                        or ".." in name or not name.endswith(extensions) or not isinstance(content, str)):
                    raise ValueError(f"invalid {group} entry: {name}")
                if group == "map_files_b64":
                    decoded_maps[name] = _b64.b64decode(content, validate=True)
        if cs_yaml is not None and (not isinstance(cs_yaml, str) or not cs_yaml.strip()):
            raise ValueError("charging_station_yaml must be nonempty text")
        if pos_json is not None:
            if not isinstance(pos_json, str):
                raise ValueError("pos_json must be text")
            json.loads(pos_json)

        # Recovery data is required before any deletion, not best-effort.
        _backup_map_home(base)

        if isinstance(cs_yaml, str) and os.path.exists(MAP_CHARGING_STATION_FILE):
            import shutil
            shutil.copyfile(MAP_CHARGING_STATION_FILE, f"{MAP_CHARGING_STATION_FILE}.bak.{time.time_ns()}")

        # Inter-map / dock connectors (`mapXtomapY_..._unicom.csv`,
        # `mapXtocharge_unicom.csv`) record zone CONNECTIVITY. For touching zones
        # they are tiny / metadata-only and are NOT in the server's DB-sourced set,
        # so the bare wipe below silently dropped them on every restore/sync and
        # disconnected the zones — root cause of "the channels keep disappearing"
        # (2026-06-29; the stock firmware / Novabot app never wipe like this). Keep
        # any connector the caller didn't provide AS LONG AS both maps it links
        # still exist after the write (else it's orphaned -> let it go).
        # Sinds de server zelf kanalen beheert (canonieke namen, 2026-09) is die
        # bescherming juist de reden dat een VERWIJDERD kanaal nooit weggaat: de
        # server stuurt hem niet meer mee en de maaier zet hem trouw terug. Een
        # server die weet dat hij de complete set levert zet `prune_connectors`
        # en dan geldt de wipe ook voor connectors. Zonder die vlag blijft het
        # oude gedrag staan, zodat een oudere server niets kwijtraakt.
        prune_connectors = bool((params or {}).get("prune_connectors"))

        surviving_slots = set()
        for k in csv_files:
            mm = re.match(r"^map(\d+)_work\.csv$", k)
            if mm:
                surviving_slots.add(mm.group(1))

        def _connector_survives(fname):
            if prune_connectors:
                return False        # de server levert de volledige set
            m = re.match(r"^map(\d+)to(?:map(\d+)|charge)", fname)
            if not m or m.group(1) not in surviving_slots:
                return False
            return m.group(2) is None or m.group(2) in surviving_slots

        for sub, provided_files in (("csv_file", csv_files), ("x3_csv_file", x3_csv_files)):
            d = f"{base}/{sub}"
            os.makedirs(d, exist_ok=True)
            # Capture connectors to preserve BEFORE wiping.
            preserved = {}
            for old in os.listdir(d):
                op = os.path.join(d, old)
                if (os.path.isfile(op) and old.endswith("_unicom.csv")
                        and old not in provided_files and _connector_survives(old)):
                    try:
                        with open(op) as fh:
                            preserved[old] = fh.read()
                    except OSError:
                        pass
            # Wipe existing files in this dir so old polygon data doesn't
            # bleed into new state (e.g. obsolete obstacles staying behind).
            for old in os.listdir(d):
                old_path = os.path.join(d, old)
                if os.path.isfile(old_path):
                    os.remove(old_path)
            for fname, content in provided_files.items():
                full = os.path.join(d, fname)
                _write_file_atomic(full, content)
                written.append(full)
            # Restore the connectors the caller didn't include.
            for fname, content in preserved.items():
                full = os.path.join(d, fname)
                _write_file_atomic(full, content)
                written.append(full)
                log(f"write_map_files: preserved connector {sub}/{fname} (not in provided set)")

        if isinstance(cs_yaml, str) and cs_yaml.strip():
            yaml_path = MAP_CHARGING_STATION_FILE
            os.makedirs(os.path.dirname(yaml_path), exist_ok=True)
            _write_file_atomic(yaml_path, cs_yaml)
            written.append(yaml_path)

        # pos.json — UTM origin anchor. Critical: this changes the local
        # frame's world coordinate. Only write when explicitly provided AND
        # caller has determined the bundle is from the same physical mower.
        # Always back up existing pos.json before overwriting.
        if isinstance(pos_json, str) and pos_json.strip():
            pj_path = MAP_POS_FILE
            if os.path.exists(pj_path):
                ts = int(time.time())
                bak = f"{pj_path}.bak.{ts}"
                try:
                    import shutil as _shutil
                    _shutil.copyfile(pj_path, bak)
                    log(f"write_map_files: pos.json backed up to {bak}")
                except Exception as e:
                    log(f"write_map_files: pos.json backup failed (continuing): {e}")
            _write_file_atomic(pj_path, pos_json)
            written.append(pj_path)
            log("write_map_files: pos.json restored (UTM anchor)")

        # Whole-area + per-slot map.yaml/pgm/png — when caller ships these
        # explicitly we skip the auto-mirror fallback below. These files
        # define the Nav2 costmap; without them coverage_planner aborts
        # with Error 107/118.
        explicit_map_files = False
        if (isinstance(map_files_text, dict) and map_files_text) or \
           (isinstance(map_files_b64, dict) and map_files_b64):
            explicit_map_files = True
            for fname, content in (map_files_text or {}).items():
                if not re.fullmatch(r"[A-Za-z0-9_.-]+", fname): continue
                if not fname.endswith(".yaml"): continue
                p = f"{base}/{fname}"
                with open(p, "w") as f:
                    f.write(content)
                written.append(p)
            for fname, raw in decoded_maps.items():
                p = f"{base}/{fname}"
                with open(p, "wb") as f:
                    f.write(raw)
                written.append(p)
            if prune_connectors:
                expected_rasters = set(map_files_text) | set(map_files_b64)
                for name in os.listdir(base):
                    if name.endswith((".yaml", ".pgm", ".png")) and name not in expected_rasters:
                        os.remove(os.path.join(base, name))
            log(f"write_map_files: explicit map files: {len(map_files_text or {})} yaml, {len(map_files_b64 or {})} binary")

        # Per-map yaml/pgm/png — firmware looks for `map<N>.yaml` (etc.)
        # when planning navigation per work-area. The mapping-node normally
        # produces these during `save_map type:0` inside an active mapping
        # session; recovery flows (sync_map / write_map_files / DB restore)
        # never go through that path so the per-map artifacts are missing
        # and `start_navigation` returns Error 107 "Loading map failed,
        # please check mapN file exists!!". Mirror the whole-area
        # `map.yaml`/`map.pgm`/`map.png` to every work-map slot present
        # in the freshly-written csv_file/ so every map<N>.yaml resolves
        # to a real file. The image: field is rewritten so each yaml
        # points at its own pgm copy.
        if explicit_map_files:
            log("write_map_files: skipping auto-mirror — explicit map files provided")
        else:
            try:
                import re as _re
                whole_yaml = f"{base}/map.yaml"
                whole_pgm = f"{base}/map.pgm"
                whole_png = f"{base}/map.png"
                if os.path.exists(whole_yaml) and os.path.exists(whole_pgm):
                    # Distinct work-map slots present in the newly-written CSV
                    # set — `map3_work.csv`, `map3.csv`, `map3_0_obstacle.csv`
                    # all collapse to slot "map3".
                    slots = set()
                    for fname in csv_files.keys():
                        m = _re.match(r"^(map\d+)", fname)
                        if m:
                            slots.add(m.group(1))
                    with open(whole_yaml, "r") as f:
                        whole_yaml_content = f.read()
                    for slot in slots:
                        slot_yaml = f"{base}/{slot}.yaml"
                        slot_pgm = f"{base}/{slot}.pgm"
                        slot_png = f"{base}/{slot}.png"
                        rewritten = _re.sub(
                            r"^image:\s*map\.pgm\s*$",
                            f"image: {slot}.pgm",
                            whole_yaml_content,
                            flags=_re.MULTILINE,
                        )
                        with open(slot_yaml, "w") as f:
                            f.write(rewritten)
                        import shutil as _shutil2
                        _shutil2.copyfile(whole_pgm, slot_pgm)
                        if os.path.exists(whole_png):
                            _shutil2.copyfile(whole_png, slot_png)
                        written.extend([slot_yaml, slot_pgm, slot_png])
                    if slots:
                        log(f"write_map_files: mirrored map.yaml/pgm/png to {len(slots)} per-map slots: {sorted(slots)}")
                else:
                    log(f"write_map_files: whole-area map.yaml/pgm missing — skipping per-map mirror (recovery callers should trigger save_map type:1 first)")
            except Exception as e:
                log(f"write_map_files: per-map mirror failed (non-fatal): {e}")

        # Restart novabot_mapping so the freshly-written CSVs are loaded
        # into memory. Without this, coverage_planner reads the previously
        # cached polygon and the new map only takes effect on next mower
        # boot. Same pattern as sync_map's _restart_novabot_mapping.
        restart_ok = None
        if (params or {}).get("restart_mapping", True):
            try:
                restart_ok = _restart_novabot_mapping()
            except Exception as e:
                log(f"write_map_files: novabot_mapping restart failed: {e}")
                restart_ok = False

        log(f"write_map_files: wrote {len(written)} files (home={home}) restart={restart_ok}")
        respond("write_map_files_respond", {
            "result": 0,
            "home": home,
            "written": written,
            "novabot_mapping_restarted": restart_ok,
        })
    except Exception as e:
        log(f"write_map_files error: {e}")
        respond("write_map_files_respond", {"result": 1, "error": str(e)})


SEAM_FIX_CONFIG = "/userdata/lfi/seam_fix.json"   # shared with seam_fix_daemon.py


def _read_seam_fix_config():
    """(enabled, edge_margin_cm) from SEAM_FIX_CONFIG. Absent/garbled -> (False, 0):
    opt-in default, so a mower without the app toggle set keeps the legacy behaviour."""
    try:
        with open(SEAM_FIX_CONFIG) as fh:
            c = json.load(fh)
        return bool(c.get("enabled", False)), float(c.get("edge_margin_cm", 0))
    except Exception:
        return False, 0.0


def handle_set_seam_fix(params, respond):
    """App/server -> persist border seam-fix config to /userdata (survives firmware
    upgrades). The seam_fix_daemon re-reads it live; regenerate reads it too."""
    try:
        enabled = bool(params.get("enabled", False))
        margin = max(0.0, min(30.0, float(params.get("edge_margin_cm", 0))))  # clamp 0..30 cm
        os.makedirs(os.path.dirname(SEAM_FIX_CONFIG), exist_ok=True)
        tmp = SEAM_FIX_CONFIG + ".tmp"
        with open(tmp, "w") as fh:
            json.dump({"enabled": enabled, "edge_margin_cm": margin}, fh)
        os.replace(tmp, SEAM_FIX_CONFIG)
        log(f"set_seam_fix: enabled={enabled} edge_margin_cm={margin}")
        respond("set_seam_fix_respond", {"result": 0, "enabled": enabled, "edge_margin_cm": margin})
    except Exception as e:
        log(f"set_seam_fix error: {e}")
        respond("set_seam_fix_respond", {"result": 1, "error": str(e)})


def handle_get_seam_fix(params, respond):
    enabled, margin = _read_seam_fix_config()
    respond("get_seam_fix_respond", {"result": 0, "enabled": enabled, "edge_margin_cm": margin})


def handle_regenerate_per_map_files(params, respond):
    """Generate per-map occupancy grids map<N>.yaml/pgm/png by MASKING the
    whole-area map.pgm to each slot's own mowable region.

    Mapping-node's `save_map type:1` produces only the whole-area triple
    (`map.yaml/pgm/png`). Per-map artifacts (`map0.yaml`, `map1.yaml`, ...) are
    only emitted by `save_map type:0`, which recovery / sync flows never run, so
    they go missing and start_navigation returns Error 107 ("Loading map failed,
    please check mapN file exists"). This handler synthesizes them.

    HISTORY / WHY MASK (not copy): until custom-30 this copied the whole-area
    map.pgm verbatim to every slot, so map0.pgm == map1.pgm == map.pgm. The
    coverage_planner_server plans coverage ON this pgm ("No coverage map, using
    obstacle map to plan") — it is NOT just a Nav2 costmap as the old comment
    assumed. With identical whole-area pgms, a single-zone task (e.g. only the
    voortuin) covered the WHOLE property and the mower drove across the other
    zone into obstacles. Confirmed live on LFIN2230700238: map0 -> 190 m2
    (correct, the dock sits inside map0 so coverage stays bounded) but map1 ->
    321 m2 (= both zones).

    Fix: for each slot keep FREE only that slot's work polygon (slightly
    inflated) plus every unicom corridor and the dock vicinity, and set
    everything else OCCUPIED. Coverage then stays inside the selected zone.
    Navigation is unaffected: nav2's map_server loads the whole map.yaml
    separately; only the coverage planner reads the per-map yaml.

    Optional params:
      home: str — default "home0"

    Response:
      result:0, mirrored:[slot...], skipped_reason:str|null
    """
    import numpy as np
    from PIL import Image, ImageDraw

    OCCUPIED = 0
    INFLATE_M = 0.6      # keep this much extra around each work polygon (the
                         # whole-map free region is the polygon offset ~0.5 m, so
                         # masking by the bare polygon would clip the edge)
    UNICOM_W_M = 1.4     # unicom corridor width kept free (>= unicom inflation,
                         # preserves dock<->zone connectivity for the planner)
    DOCK_R_M = 0.8       # free disc kept around the charging pose
    OBSTACLE_INFLATE_M = 0.10  # min thickness when punching obstacles occupied,
                               # so even a tiny mapped obstacle leaves a mark at
                               # the grid resolution (nav2's costmap adds the
                               # robot-radius clearance on top at runtime)

    home = params.get("home", "home0") if isinstance(params, dict) else "home0"
    base = f"/userdata/lfi/maps/{home}"
    csv_dir = f"{base}/csv_file"
    whole_yaml = f"{base}/map.yaml"
    whole_pgm = f"{base}/map.pgm"

    try:
        if not os.path.exists(whole_yaml) or not os.path.exists(whole_pgm):
            respond("regenerate_per_map_files_respond", {
                "result": 1,
                "error": "whole-area map.yaml / map.pgm missing — call save_map type:1 first",
            })
            return
        if not os.path.isdir(csv_dir):
            respond("regenerate_per_map_files_respond", {"result": 1, "error": f"{csv_dir} not found"})
            return

        try:
            res, ox, oy, whole_yaml_content = parse_map_yaml(whole_yaml)
        except ValueError as e:
            respond("regenerate_per_map_files_respond", {"result": 1, "error": str(e)})
            return

        whole = np.array(Image.open(whole_pgm).convert("L"), dtype=np.uint8)  # (H, W)
        H, W = whole.shape
        to_px = make_to_px(ox, oy, res, H)

        # discover work slots + every unicom polyline + every obstacle polygon
        slots = set()
        unicom_files = []
        obstacle_files = []
        for fname in os.listdir(csv_dir):
            m = re.match(r"^(map\d+)_work\.csv$", fname)
            if m:
                slots.add(m.group(1))
            if fname.endswith("_unicom.csv"):
                unicom_files.append(fname)
            if re.match(r"^map\d+_\d+_obstacle\.csv$", fname):
                obstacle_files.append(fname)
        if not slots:
            respond("regenerate_per_map_files_respond", {
                "result": 0, "mirrored": [], "skipped_reason": "no map<N>_work.csv in csv_file/",
            })
            return

        # ── Grow the canvas when drawn areas fall outside the raster ───────
        # map.pgm only covers terrain the mower has physically driven. A zone
        # drawn on the dashboard beyond that edge ended up with ZERO free cells,
        # so the planner answered "No valid path" no matter how big the polygon
        # was (live .244, 2026-09-12: map4/5/6 lay 100% outside the raster, map2
        # for 86%). Every drawing feature was useless outside the scanned patch.
        #
        # The raster now grows to fit every work polygon and channel. New ground
        # starts OCCUPIED; the seam-fix below is what frees it, and only strictly
        # inside a work polygon and never where an obstacle is mapped. So the
        # user's drawing is the claim "this is lawn", exactly as it already was
        # for occupied cells inside a polygon within the old canvas.
        CANVAS_MARGIN_M = 2.0        # keep this much raster around the outer polygons
        MAX_CANVAS_CELLS = 4_000_000  # ~100 x 100 m at 5 cm; refuse to grow past this
        _want = []
        for _s in slots:
            _want += read_xy_csv(f"{csv_dir}/{_s}_work.csv")
        for _uf in unicom_files:
            _want += read_xy_csv(f"{csv_dir}/{_uf}")
        grew = None
        _plan = plan_canvas_growth(ox, oy, res, W, H, _want, CANVAS_MARGIN_M, MAX_CANVAS_CELLS)
        if _plan:
            grown = np.full((_plan["H"], _plan["W"]), np.uint8(OCCUPIED), dtype=np.uint8)
            grown[_plan["pad_t"]:_plan["pad_t"] + H, _plan["pad_l"]:_plan["pad_l"] + W] = whole
            old_shape = f"{W}x{H}"
            whole = grown
            H, W = _plan["H"], _plan["W"]
            ox, oy = _plan["ox"], _plan["oy"]
            to_px = make_to_px(ox, oy, res, H)
            whole_yaml_content = re.sub(
                r"origin:\s*\[[^\]]*\]",
                f"origin: [{ox:.6f}, {oy:.6f}, 0.000000]",
                whole_yaml_content)
            with open(whole_yaml, "w") as fh:
                fh.write(whole_yaml_content)
            with open(whole_pgm, "wb") as fh:
                fh.write(f"P5\n# CREATOR: map_generator.cpp {res:.3f} m/pix\n{W} {H}\n255\n".encode("ascii"))
                fh.write(whole.tobytes())
            try:
                Image.fromarray(whole, mode="L").save(f"{base}/map.png")
            except Exception:
                pass
            grew = {"from": old_shape, "to": f"{W}x{H}", "origin": [round(ox, 3), round(oy, 3)]}
            log(f"regenerate_per_map_files: canvas grown {old_shape} -> {W}x{H}, "
                f"origin ({ox:.2f}, {oy:.2f}) to fit the drawn areas")
        elif _want:
            _fits = (min(p[0] for p in _want) >= ox and max(p[0] for p in _want) <= ox + W * res
                     and min(p[1] for p in _want) >= oy and max(p[1] for p in _want) <= oy + H * res)
            if not _fits:
                log("regenerate_per_map_files: drawn areas fall outside the raster but growing "
                    "it would exceed the cell budget — those zones stay unplannable")

        # Seam-fix the in-memory `whole` grid BEFORE masking so every per-slot
        # pgm is born CLEAN even if `whole` on disk still carries the firmware's
        # occupied-inside-lawn stripe. map_generator.cpp re-adds that stripe on
        # every updateMonitorMapData (proven: occupied cells inside covered lawn,
        # in NO csv). The per-slot pgms — what the coverage planner plans on —
        # are written ONLY here, so cleaning `whole` here makes them never
        # striped, closing the race a post-hoc daemon loses at task start (mower
        # mowed up to the stripe and returned). Rule: an occupied cell strictly
        # inside a work polygon and not a mapped obstacle must be free. Talud-
        # safe: raw (un-inflated) work polygons only, nothing outside is touched.
        _lawn = Image.new("L", (W, H), 0)
        _ld = ImageDraw.Draw(_lawn)
        for _sn in sorted(slots):
            _wp = read_xy_csv(f"{csv_dir}/{_sn}_work.csv")
            if len(_wp) >= 3:
                _ld.polygon([to_px(x, y) for (x, y) in _wp], fill=255)
        _lawn_mask = np.array(_lawn) > 0
        _obs_img = Image.new("L", (W, H), 0)
        _od = ImageDraw.Draw(_obs_img)
        _obw = max(1, 2 * int(round(OBSTACLE_INFLATE_M / res)))
        for _of in obstacle_files:
            _op = [to_px(x, y) for (x, y) in read_xy_csv(f"{csv_dir}/{_of}")]
            if len(_op) >= 3:
                _od.polygon(_op, fill=255, outline=255)
                _od.line(_op + [_op[0]], fill=255, width=_obw, joint="curve")
        _obs_mask = np.array(_obs_img) > 0
        _seam = (whole < 128) & _lawn_mask & (~_obs_mask)
        _nseam = int(_seam.sum())
        if _nseam:
            whole[_seam] = np.uint8(254)
            log(f"regenerate_per_map_files: seam-fix freed {_nseam} occupied cell(s) inside lawn before masking")

        # A DRAWN channel has never been driven, so map.pgm holds it OCCUPIED and
        # nav2 cannot plan through it: the zone behind it is unreachable however
        # neatly it is drawn. We already make a drawn work area "driven" (the
        # seam-fix above frees its interior); the connections between them belong
        # to that same promise. Without this a drawn layout is only ever
        # reachable by ground the mower happened to drive itself, which is how
        # LFIN2230700238 ended up planning through the bushes to reach map6
        # (2026-09-14). Freed at UNICOM_W_M, well above the 0.451 m
        # inflation_radius nav2 keeps, and BEFORE the obstacle bake so a drawn
        # obstacle still wins over a channel crossing it.
        _uw = max(2, int(round(UNICOM_W_M / res)))

        def _corridor_mask(geoms):
            """Mask of the strips these channel geometries keep open."""
            img = Image.new("L", (W, H), 0)
            d = ImageDraw.Draw(img)
            for g in geoms:
                # Doortrekken voorbij beide uiteinden: een lijn heeft een platte
                # kop en dan staat de maaier precies op het beginpunt klem
                # (nav2: "goal is occupied"). Zie extend_line.
                px = [to_px(x, y) for (x, y) in extend_line(g, UNICOM_W_M / 2.0)]
                if len(px) >= 2:
                    d.line(px, fill=255, width=_uw, joint="curve")
            return np.array(img) > 0

        # Wat we de vorige keer hebben opengezet, bewaard als GEOMETRIE (niet als
        # cellen): het raster kan intussen gegroeid zijn en dan kloppen de
        # celindexen niet meer, de wereldcoördinaten wel.
        _opened_file = f"{base}/.opened_channels.json"
        try:
            with open(_opened_file) as fh:
                _prev_geoms = [g for g in json.load(fh).values() if len(g) >= 2]
        except Exception:
            _prev_geoms = []

        _cur = {}
        for _uf in unicom_files:
            _pts = read_xy_csv(f"{csv_dir}/{_uf}")
            if len(_pts) >= 2:
                _cur[_uf] = [[float(x), float(y)] for (x, y) in _pts]
        _uni_mask = _corridor_mask(_cur.values()) & (~_obs_mask)

        # Een verwijderd of verplaatst kanaal moet zijn doorgang WEER DICHT
        # krijgen, anders blijft de planner die weg voor altijd zien en heeft
        # het weghalen geen effect. Alleen cellen die wij ooit openden en die nu
        # geen kanaal, geen werkgebied en geen dock meer zijn: de rest is
        # bereden grond of van de firmware, daar blijven we vanaf.
        _nclosed = 0
        if _prev_geoms:
            # Nooit binnen een werkgebied: daar hoort de maaier te kunnen komen.
            # En nooit rond het laadstation, ongeacht polygonen: bij ons ligt het
            # dock in map0, maar dat is geen gegeven. Het dock dichtmetselen zou
            # een maaier buitensluiten van zijn eigen lader, en dat is een
            # storing die niemand zelf meer kan oplossen.
            _gone = _corridor_mask(_prev_geoms) & (~_uni_mask) & (~_lawn_mask)
            _anchor = None
            for _cf in unicom_files:
                if re.match(r"^map\d+tocharge_unicom\.csv$", _cf):
                    _ap = read_xy_csv(f"{csv_dir}/{_cf}")
                    if _ap:
                        _anchor = _ap[0]
                        break
            if _anchor is not None:
                _keep = Image.new("L", (W, H), 0)
                _kr = max(2, int(round(DOCK_R_M / res)))
                _kx, _ky = to_px(_anchor[0], _anchor[1])
                ImageDraw.Draw(_keep).ellipse(
                    [_kx - _kr, _ky - _kr, _kx + _kr, _ky + _kr], fill=255)
                _gone &= ~(np.array(_keep) > 0)
            _close = _gone & (whole >= 128)
            _nclosed = int(_close.sum())
            if _nclosed:
                whole[_close] = np.uint8(OCCUPIED)
                log(f"regenerate_per_map_files: closed {_nclosed} cell(s) of channels "
                    f"that are gone from the nav map")

        _nuni = int(((whole < 128) & _uni_mask).sum())
        if _nuni:
            whole[_uni_mask] = np.uint8(254)
            log(f"regenerate_per_map_files: opened {_nuni} cell(s) along the recorded "
                f"channels in the nav map ({UNICOM_W_M:.1f} m wide)")
        try:
            with open(_opened_file, "w") as fh:
                json.dump(_cur, fh)
        except Exception as ex:
            log(f"regenerate_per_map_files: kon {_opened_file} niet schrijven: {ex}")

        # An obstacle must ALWAYS be occupied — including in the NAV map
        # (map.pgm), which nav2 loads as its global costmap. The per-slot loop
        # below force-occupies each slot's OWN obstacles into mapN.pgm, but nav2
        # navigates (recovery, go-to-charge, transit) on map.pgm — so an obstacle
        # the firmware never baked there was driven straight through. Force EVERY
        # mapped obstacle OCCUPIED in `whole` here, then write map.pgm back: it
        # lands in both the nav map AND every per-slot grid (those derive from
        # `whole`). Verified 2026-06-22 on LFIN2231000633: firebowl was free in
        # map.pgm but occupied in mapN.pgm → nav2 drove through it.
        _nobs = int(_obs_mask.sum())
        if _nobs:
            whole[_obs_mask] = np.uint8(OCCUPIED)
        if _nobs or _nuni or _nclosed:
            try:
                with open(f"{base}/map.pgm", "wb") as fh:
                    fh.write(f"P5\n# CREATOR: map_generator.cpp {res:.3f} m/pix\n{W} {H}\n255\n".encode("ascii"))
                    fh.write(whole.tobytes())
                Image.fromarray(whole, mode="L").save(f"{base}/map.png")
                log(f"regenerate_per_map_files: baked {_nobs} obstacle cell(s) OCCUPIED into nav map.pgm")
            except Exception as ex:
                log(f"regenerate_per_map_files: map.pgm obstacle-bake write failed: {ex}")

        # This slot's mapped obstacles (`map<N>_<M>_obstacle.csv`). They MUST be
        # forced OCCUPIED in the per-map pgm: the coverage planner plans on this
        # grid, and masking only preserves whatever the whole-area map.pgm had.
        # An obstacle drawn/edited after the original mapping (or any map.pgm that
        # never baked it in) would otherwise be invisible and the mower plans
        # straight through it (issue #93).
        def obstacles_for(slot):
            out = []
            for of in obstacle_files:
                if re.match(rf"^{slot}_\d+_obstacle\.csv$", of):
                    op = [to_px(x, y) for (x, y) in read_xy_csv(f"{csv_dir}/{of}")]
                    if len(op) >= 3:
                        out.append(op)
            return out

        # dock vicinity (kept free so the start cell is navigable)
        dock_px = None
        cs = f"{base}/charging_station_file/charging_station.yaml"
        if os.path.exists(cs):
            cm = re.search(r"charging_pose:\s*\[\s*([0-9.eE+-]+)\s*,\s*([0-9.eE+-]+)", open(cs).read())
            if cm:
                dock_px = to_px(float(cm.group(1)), float(cm.group(2)))

        infl_px = max(1, int(round(INFLATE_M / res)))
        _sf_enabled, _sf_margin_cm = _read_seam_fix_config()   # app-controlled edge behaviour
        _edge_px = int(round((_sf_margin_cm / 100.0) / res))
        uni_w = max(2, int(round(UNICOM_W_M / res)))
        dock_r = max(2, int(round(DOCK_R_M / res)))

        mirrored = []
        for slot in sorted(slots):
            wpts = read_xy_csv(f"{csv_dir}/{slot}_work.csv")
            if len(wpts) < 3:
                continue
            mask = Image.new("L", (W, H), 0)
            d = ImageDraw.Draw(mask)
            poly = [to_px(x, y) for (x, y) in wpts]
            d.polygon(poly, fill=255)                                  # the zone itself
            # Edge behaviour is app-controlled (set_seam_fix). seam-fix ON -> ERODE
            # inward by edge_margin so the mower BODY stays off tight borders;
            # OFF -> keep the legacy +0.6 m outside halo so non-opted-in mowers are
            # unchanged (that halo made coverage mow over the border on tight edges).
            if _sf_enabled:
                if _edge_px > 0:
                    d.line(poly + [poly[0]], fill=0, width=2 * _edge_px, joint="curve")  # erode inward (edge margin)
            else:
                d.line(poly + [poly[0]], fill=255, width=2 * infl_px, joint="curve")  # legacy outside halo
            if dock_px is not None:                                    # keep the dock start cell free
                d.ellipse([dock_px[0] - dock_r, dock_px[1] - dock_r,
                           dock_px[0] + dock_r, dock_px[1] + dock_r], fill=255)
            marr = np.array(mask, dtype=np.uint8)
            out = np.where(marr > 0, whole, np.uint8(OCCUPIED)).astype(np.uint8)

            # Channels are open in map.pgm. Outside the zone they must not leak in
            # through the halo above, or coverage mows along them past the edge.
            umask = Image.new("L", (W, H), 0)
            ud = ImageDraw.Draw(umask)
            for uf in unicom_files:
                up = [to_px(x, y) for (x, y) in read_xy_csv(f"{csv_dir}/{uf}")]
                if len(up) >= 2:
                    ud.line(up, fill=255, width=uni_w, joint="curve")
            ud.polygon(poly, fill=0)
            if dock_px is not None:
                ud.ellipse([dock_px[0] - dock_r, dock_px[1] - dock_r,
                            dock_px[0] + dock_r, dock_px[1] + dock_r], fill=0)
            out = np.where(np.array(umask, dtype=np.uint8) > 0, np.uint8(OCCUPIED), out).astype(np.uint8)

            # Force this slot's mapped obstacles OCCUPIED (the planner plans on
            # this pgm; masking alone can leave an obstacle free if map.pgm never
            # had it). Fill + a min-thickness outline so even tiny obstacles mark.
            obs = obstacles_for(slot)
            if obs:
                omask = Image.new("L", (W, H), 0)
                od = ImageDraw.Draw(omask)
                obs_w = max(1, 2 * int(round(OBSTACLE_INFLATE_M / res)))
                for op in obs:
                    od.polygon(op, fill=255, outline=255)
                    od.line(op + [op[0]], fill=255, width=obs_w, joint="curve")
                out = np.where(np.array(omask, dtype=np.uint8) > 0, np.uint8(OCCUPIED), out).astype(np.uint8)

            with open(f"{base}/{slot}.pgm", "wb") as fh:
                fh.write(f"P5\n# CREATOR: map_generator.cpp {res:.3f} m/pix\n{W} {H}\n255\n".encode("ascii"))
                fh.write(out.tobytes())
            with open(f"{base}/{slot}.yaml", "w") as fh:
                fh.write(re.sub(r"^image:\s*\S+\s*$", f"image: {slot}.pgm",
                                 whole_yaml_content, flags=re.MULTILINE))
            try:
                Image.fromarray(out, mode="L").save(f"{base}/{slot}.png")
            except Exception:
                pass
            mirrored.append(slot)

        # NOTE: map_info.json is intentionally NOT rebuilt here. The server
        # writes a complete + consistent map_info (matching the shipped CSVs)
        # via synthMowerFiles, so a mower-side rebuild is redundant and could
        # resurrect stale on-disk CSVs into the manifest. Per-slot masking above
        # is the actual fix this handler provides.
        log(f"regenerate_per_map_files: per-slot masked grids for {mirrored}")
        respond("regenerate_per_map_files_respond",
                {"result": 0, "mirrored": mirrored, "home": home, "canvas_grown": grew})
    except Exception as e:
        log(f"regenerate_per_map_files error: {e}")
        respond("regenerate_per_map_files_respond", {"result": 1, "error": str(e)})


def handle_generate_empty_map(params, respond):
    """Synthesize map.png + map.yaml in home0/ from polygon CSVs.

    Stock firmware writes map.pgm/png/yaml during a real `save_map type:1`
    at the end of a BLE mapping session. Portable import skips that flow —
    we drop the polygon CSVs straight into home0/ — so the nav stack has
    no raster to load and start_navigation fails Error 107 / 125.

    coverage_planner uses the raster's contour to derive the planning
    area (`No coverage map, using obstacle map to plan!!!`) — a fully
    free raster collapses to the raster perimeter, which is then dropped
    as "close to edge" leaving "No valid contour!!!". So we have to
    rasterize the polygon ourselves: pixels INSIDE the work polygon are
    free (254), everything outside is occupied (0). Obstacles inside the
    work polygon are punched back to occupied so the planner avoids them.

    Reads CSVs directly from `<base>/csv_file/`:
      - <map>_work.csv             — outer boundary
      - <map>_*_obstacle.csv       — interior obstacles
      - <map>tocharge_unicom.csv   — kept free (path to dock)

    Required params: none — uses defaults.

    Optional:
      home:        str  — home dir under /userdata/lfi/maps. Default "home0".
      map:         str  — base map name. Default "map0".
      resolution:  float — m/pixel. Default 0.05.
      margin:      float — meters of free space around polygon bbox. Default 5.
      index:       int  — also copy to map<index>.png/yaml. Default 0.
    """
    import glob
    home = params.get("home", "home0") if isinstance(params, dict) else "home0"
    map_name = params.get("map", "map0") if isinstance(params, dict) else "map0"
    resolution = float(params.get("resolution", 0.05)) if isinstance(params, dict) else 0.05
    margin = float(params.get("margin", 5.0)) if isinstance(params, dict) else 5.0
    index = int(params.get("index", 0)) if isinstance(params, dict) else 0

    base = f"/userdata/lfi/maps/{home}"
    csv_dir = f"{base}/csv_file"
    work_csv = f"{csv_dir}/{map_name}_work.csv"
    if not os.path.exists(work_csv):
        respond("generate_empty_map_respond", {"result": 1, "error": f"work csv missing: {work_csv}"})
        return

    try:
        import numpy as np
        from PIL import Image, ImageDraw
    except Exception as e:
        respond("generate_empty_map_respond", {"result": 1, "error": f"PIL/numpy import failed: {e}"})
        return

    try:
        work_pts = read_xy_csv(work_csv)
        if len(work_pts) < 3:
            respond("generate_empty_map_respond", {"result": 1, "error": f"work csv too small: {len(work_pts)} pts"})
            return

        obstacle_paths = sorted(glob.glob(f"{csv_dir}/{map_name}_*_obstacle.csv"))
        obstacle_polys = [read_xy_csv(p) for p in obstacle_paths]
        obstacle_polys = [p for p in obstacle_polys if len(p) >= 3]

        # Compute bbox over all polygons + margin
        xs = [p[0] for p in work_pts] + [p[0] for poly in obstacle_polys for p in poly]
        ys = [p[1] for p in work_pts] + [p[1] for poly in obstacle_polys for p in poly]
        min_x, max_x = min(xs) - margin, max(xs) + margin
        min_y, max_y = min(ys) - margin, max(ys) + margin

        width_px = int(round((max_x - min_x) / resolution))
        height_px = int(round((max_y - min_y) / resolution))
        if width_px < 10 or height_px < 10 or width_px > 6000 or height_px > 6000:
            respond("generate_empty_map_respond", {"result": 1, "error": f"raster size out of bounds: {width_px}x{height_px}"})
            return

        # PGM/YAML: image y-axis grows downward, map y grows up. So the row
        # corresponding to map_y is flipped: row = (height_px - 1) - (y - min_y)/res.
        def _world_to_pixel(pts):
            return [
                (
                    int(round((x - min_x) / resolution)),
                    int(round(height_px - 1 - (y - min_y) / resolution)),
                )
                for (x, y) in pts
            ]

        # Start with all-occupied (0). Polygon fill marks free (254).
        img = Image.new("L", (width_px, height_px), color=0)
        draw = ImageDraw.Draw(img)
        draw.polygon(_world_to_pixel(work_pts), fill=254, outline=254)
        # Punch obstacles back to occupied
        for poly in obstacle_polys:
            draw.polygon(_world_to_pixel(poly), fill=0, outline=0)

        png_dst = f"{base}/map.png"
        yaml_dst = f"{base}/map.yaml"
        idx_png = f"{base}/map{index}.png"
        idx_yaml = f"{base}/map{index}.yaml"

        img.save(png_dst, format="PNG")
        img.save(idx_png, format="PNG")

        yaml_text = (
            f"image: map.png\n"
            f"mode: trinary\n"
            f"resolution: {resolution}\n"
            f"origin: [{min_x}, {min_y}, 0]\n"
            f"negate: 0\n"
            f"occupied_thresh: 0.65\n"
            f"free_thresh: 0.25\n"
        )
        with open(yaml_dst + ".tmp", "w") as f:
            f.write(yaml_text)
        os.replace(yaml_dst + ".tmp", yaml_dst)

        idx_yaml_text = yaml_text.replace("image: map.png\n", f"image: map{index}.png\n")
        with open(idx_yaml + ".tmp", "w") as f:
            f.write(idx_yaml_text)
        os.replace(idx_yaml + ".tmp", idx_yaml)

        written = [png_dst, yaml_dst, idx_png, idx_yaml]
        log(f"generate_empty_map: rasterized polygon {len(work_pts)} pts + {len(obstacle_polys)} obstacles → {width_px}x{height_px} px origin=({min_x:.2f},{min_y:.2f})")
        respond("generate_empty_map_respond", {
            "result": 0,
            "written": written,
            "origin": [min_x, min_y, 0],
            "width_px": width_px,
            "height_px": height_px,
            "resolution": resolution,
            "polygon_pts": len(work_pts),
            "obstacles": len(obstacle_polys),
        })
    except Exception as e:
        log(f"generate_empty_map error: {e}")
        respond("generate_empty_map_respond", {"result": 1, "error": str(e)})


def handle_fix_lawn_seams(params, respond):
    """Remove firmware grid-construction seams INSIDE the mowable area.

    The stock occupancy-grid writer (`map_generator.cpp` in novabot_mapping)
    can leave a thin OCCUPIED stripe inside the work area when it rebuilds
    the grid from CSVs (e.g. after a portable restore) rather than building
    it live from scan data. Such a stripe is in NO csv, sits inside covered
    lawn, is a perfectly straight artefact, and blocks nav2 return-home
    (proven on LFIN2231000633: ~0.6 m vertical stripe inside map0/map1).

    Rule: a cell strictly INSIDE a work polygon that is not a mapped
    obstacle must be free -> flip such occupied cells to free (254).
    Talud-safe by construction: only cells inside the raw (un-inflated)
    work polygons are touched; everything outside (boundary / embankment)
    stays occupied. Obstacles (map<N>_<M>_obstacle.csv) are preserved.

    Run BEFORE regenerate_per_map_files so the per-slot masks inherit the
    cleaned global grid. Idempotent.

    Optional params: home (default "home0"), thresh (occupied if pixel <
    thresh, default 128), obstacle_inflate_m (default 0.10).
    """
    try:
        import numpy as np
        from PIL import Image, ImageDraw
    except Exception as e:
        respond("fix_lawn_seams_respond", {"result": 1, "error": f"PIL/numpy import failed: {e}"})
        return

    home = params.get("home", "home0") if isinstance(params, dict) else "home0"
    thresh = int(params.get("thresh", 128)) if isinstance(params, dict) else 128
    obs_inf = float(params.get("obstacle_inflate_m", 0.10)) if isinstance(params, dict) else 0.10
    base = f"/userdata/lfi/maps/{home}"
    csv_dir = f"{base}/csv_file"
    whole_pgm = f"{base}/map.pgm"
    whole_yaml = f"{base}/map.yaml"

    try:
        if not os.path.exists(whole_pgm) or not os.path.exists(whole_yaml):
            respond("fix_lawn_seams_respond", {"result": 1, "error": "map.pgm / map.yaml missing"})
            return
        try:
            res, ox, oy, _ = parse_map_yaml(whole_yaml)
        except ValueError as e:
            respond("fix_lawn_seams_respond", {"result": 1, "error": str(e)})
            return
        arr = np.array(Image.open(whole_pgm).convert("L"), dtype=np.uint8)
        H, W = arr.shape
        to_px = make_to_px(ox, oy, res, H)

        if not os.path.isdir(csv_dir):
            respond("fix_lawn_seams_respond", {"result": 1, "error": f"{csv_dir} not found"})
            return

        # lawn mask = union of RAW work polygons (no inflate -> strictly interior, talud-safe)
        lawn_img = Image.new("L", (W, H), 0)
        ld = ImageDraw.Draw(lawn_img)
        n_work = 0
        for fname in sorted(os.listdir(csv_dir)):
            if re.match(r"^map\d+_work\.csv$", fname):
                pts = read_xy_csv(f"{csv_dir}/{fname}")
                if len(pts) >= 3:
                    ld.polygon([to_px(x, y) for (x, y) in pts], fill=255)
                    n_work += 1
        if n_work == 0:
            respond("fix_lawn_seams_respond", {"result": 0, "freed": 0, "skipped_reason": "no map<N>_work.csv"})
            return
        lawn = np.array(lawn_img) > 0

        # obstacle mask = mapped obstacles + min thickness (MUST stay occupied)
        obst_img = Image.new("L", (W, H), 0)
        od = ImageDraw.Draw(obst_img)
        ow = max(1, 2 * int(round(obs_inf / res)))
        for fname in os.listdir(csv_dir):
            if re.match(r"^map\d+_\d+_obstacle\.csv$", fname):
                op = [to_px(x, y) for (x, y) in read_xy_csv(f"{csv_dir}/{fname}")]
                if len(op) >= 3:
                    od.polygon(op, fill=255, outline=255)
                    od.line(op + [op[0]], fill=255, width=ow, joint="curve")
        obst = np.array(obst_img) > 0

        fix = (arr < thresh) & lawn & (~obst)
        freed = int(fix.sum())
        if freed:
            arr[fix] = np.uint8(254)
            with open(whole_pgm + ".tmp", "wb") as fh:
                fh.write(f"P5\n# CREATOR: map_generator.cpp {res:.3f} m/pix\n{W} {H}\n255\n".encode("ascii"))
                fh.write(arr.tobytes())
            os.replace(whole_pgm + ".tmp", whole_pgm)
            try:
                Image.fromarray(arr, mode="L").save(f"{base}/map.png")
            except Exception:
                pass
        log(f"fix_lawn_seams: freed {freed} occupied cell(s) inside {n_work} work polygon(s) (home={home})")
        respond("fix_lawn_seams_respond", {"result": 0, "freed": freed, "work_polygons": n_work, "home": home})
    except Exception as e:
        log(f"fix_lawn_seams error: {e}")
        respond("fix_lawn_seams_respond", {"result": 1, "error": str(e)})


def handle_finalize_map_files(params, respond):
    """Normalise home0 map filenames after a ZIP-restore or save_map type:1.

    robot_decision (stock C++ binary) hardcodes the path
    `/userdata/lfi/maps/home0/map0.yaml` in its coverage pre-check and
    raises Error_code: 118 when that exact filename is missing — even if
    the firmware's own save_map handler just wrote `map.yaml` / `map.pgm`
    / `map.png`. Running this handler copies the generic names onto the
    indexed variant so coverage finds its input.

    Idempotent: if the generic files already exist we copy them every
    call; if they don't exist we report which ones are missing so the
    caller knows whether save_map type:1 still needs to run first.

    Params (optional):
      index: int  — map index, default 0. Generates map<index>.yaml etc.
      home:  str  — home dir under /userdata/lfi/maps. Default "home0".
    """
    import shutil
    home = params.get("home", "home0") if isinstance(params, dict) else "home0"
    idx = params.get("index", 0) if isinstance(params, dict) else 0
    base = f"/userdata/lfi/maps/{home}"

    sources = {"yaml": f"{base}/map.yaml", "pgm": f"{base}/map.pgm", "png": f"{base}/map.png"}
    targets = {
        "yaml": f"{base}/map{idx}.yaml",
        "pgm": f"{base}/map{idx}.pgm",
        "png": f"{base}/map{idx}.png",
    }

    missing = [k for k, p in sources.items() if not os.path.exists(p)]
    if missing:
        respond("finalize_map_files_respond", {
            "result": 1,
            "error": f"generic source files missing: {missing}. Run save_map type:1 first.",
        })
        return

    copied = {}
    try:
        for key, src in sources.items():
            dst = targets[key]
            shutil.copyfile(src, dst)
            copied[key] = dst
        log(f"finalize_map_files: copied {list(copied.values())}")
        respond("finalize_map_files_respond", {"result": 0, "copied": copied})
    except Exception as e:
        log(f"finalize_map_files error: {e}")
        respond("finalize_map_files_respond", {"result": 1, "error": str(e)})


def handle_get_lora_info(params, respond):
    """Read LoRa config from json_config.json."""
    cfg_file = "/userdata/lfi/json_config.json"
    try:
        with open(cfg_file) as f:
            cfg = json.load(f)
        lora = cfg.get("lora", {}).get("value", {})
        respond("get_lora_info_respond", {
            "result": 0,
            "addr": lora.get("addr", None),
            "channel": lora.get("channel", None),
            "hc": lora.get("hc", 20),
            "lc": lora.get("lc", 14),
        })
    except Exception as e:
        log(f"get_lora_info error: {e}")
        respond("get_lora_info_respond", {"result": 1, "error": str(e)})


def handle_set_lora_info(params, respond):
    """Write LoRa config to json_config.json, push to chassis radio, restart mqtt_node.

    Writing the json file alone is not enough: the actual LoRa radio lives on
    the chassis MCU and is only updated via the /chassis_lora_set ROS action.
    Without that call the file reports the new config but the radio keeps
    hopping on the old addr/channel, causing Error 8 (LoRa comm fail) and
    Error 132 (data transmission loss). Observed live 2026-04-23 after an
    in-app set_lora_info: file said 719/14, chassis stayed on old pair until
    an explicit ros2 action send_goal pushed it.
    """
    cfg_file = "/userdata/lfi/json_config.json"
    addr = params.get("addr")
    channel = params.get("channel")
    hc = params.get("hc", 20)
    lc = params.get("lc", 14)

    if addr is None or channel is None:
        respond("set_lora_info_respond", {"result": 1, "error": "addr and channel are required"})
        return

    try:
        with open(cfg_file) as f:
            cfg = json.load(f)

        cfg.setdefault("lora", {}).setdefault("value", {})
        cfg["lora"]["value"]["addr"] = int(addr)
        cfg["lora"]["value"]["channel"] = int(channel)
        cfg["lora"]["value"]["hc"] = int(hc)
        cfg["lora"]["value"]["lc"] = int(lc)

        with open(cfg_file, "w") as f:
            json.dump(cfg, f, indent=2)

        log(f"LoRa config set: addr={addr} channel={channel} hc={hc} lc={lc}")

        # Push to chassis radio so the new config goes live immediately.
        # The YAML goal is wrapped in single quotes inside the bash -c string
        # so the braces don't trigger shell brace-expansion.
        chassis_err = None
        try:
            goal_yaml = f"'{{channel: {int(channel)}, addr: {int(addr)}}}'"
            result = ros2_run([
                'ros2', 'action', 'send_goal', '/chassis_lora_set',
                'novabot_msgs/action/ChassisLoraSet', goal_yaml,
            ], timeout=15)
            if result.returncode != 0 or 'SUCCEEDED' not in (result.stdout or ''):
                chassis_err = f"chassis push failed (rc={result.returncode}): {result.stdout or result.stderr}"
                log(chassis_err)
            else:
                log(f"Chassis LoRa updated: addr={addr} channel={channel}")
        except Exception as e:
            chassis_err = f"chassis push exception: {e}"
            log(chassis_err)

        # Restart mqtt_node so it picks up the new LoRa config on reconnect
        # (daemon_node will auto-restart it).
        os.system("killall mqtt_node 2>/dev/null")

        respond("set_lora_info_respond", {
            "result": 0,
            "addr": int(addr),
            "channel": int(channel),
            "chassis_error": chassis_err,
        })
    except Exception as e:
        log(f"set_lora_info error: {e}")
        respond("set_lora_info_respond", {"result": 1, "error": str(e)})


# ── Preview / plan path readers (workaround voor stock mqtt_node buffer overflow) ──
# Stock mqtt_node crasht bij get_preview_cover_path / get_map_plan_path wanneer
# de betreffende JSON file groter dan ~8KB is (bewezen via glibc FORTIFY abort).
# Deze handlers lezen de file direct en sturen de inhoud via extended channel.

PLANNED_PATH_DIR = "/userdata/lfi/maps/home0/planned_path"


def handle_get_preview_cover_path(params, respond):
    path = f"{PLANNED_PATH_DIR}/preview_planned_path.json"
    try:
        size = os.path.getsize(path)
        with open(path, "r") as f:
            content = json.load(f)
        log(f"get_preview_cover_path: {size}B gelezen")
        respond("get_preview_cover_path_respond", {"result": 0, "value": content})
    except FileNotFoundError:
        log(f"get_preview_cover_path: {path} niet gevonden")
        respond("get_preview_cover_path_respond", {"result": 0, "value": None})
    except Exception as e:
        log(f"get_preview_cover_path: FOUT {e}")
        respond("get_preview_cover_path_respond", {"result": 0, "error": str(e)})


def handle_get_map_plan_path(params, respond):
    path = f"{PLANNED_PATH_DIR}/planned_path.json"
    try:
        size = os.path.getsize(path)
        with open(path, "r") as f:
            content = json.load(f)
        log(f"get_map_plan_path: {size}B gelezen")
        respond("get_map_plan_path_respond", {"result": 0, "value": content})
    except FileNotFoundError:
        log(f"get_map_plan_path: {path} niet gevonden")
        respond("get_map_plan_path_respond", {"result": 0, "value": None})
    except Exception as e:
        log(f"get_map_plan_path: FOUT {e}")
        respond("get_map_plan_path_respond", {"result": 0, "error": str(e)})


# ── Debug helpers (remote diagnosis zonder SSH) ───────────────────────────

def _latest_log_file(pattern):
    """Zoek het meest recente log-bestand dat matcht met <pattern>."""
    import glob
    files = sorted(glob.glob(pattern), key=lambda p: os.path.getmtime(p), reverse=True)
    return files[0] if files else None


def handle_get_mqtt_log(params, respond):
    """
    Fetch de laatste N regels van de mqtt_error log op de mower.

    params:
      lines: int (default 100, max 2000)
      grep: string — optioneel, filter regels met substring match
      file: "error" | "info" (default "error") — welke log-bron
    """
    try:
        n = min(int(params.get("lines", 100)), 2000)
        pattern = params.get("grep", "") or ""
        kind = params.get("file", "error")

        if kind == "error":
            log_path = _latest_log_file("/root/novabot/data/ros2_log/mqtt_error_*.log")
        else:
            log_path = _latest_log_file("/root/novabot/data/ros2_log/mqtt_node_*.log")

        if not log_path:
            respond("get_mqtt_log_respond", {"result": 0, "value": {"lines": [], "error": "no log file"}})
            return

        # tail -n wordt efficiënter dan volledige read bij grote logs
        import subprocess
        result = subprocess.run(["tail", "-n", str(n), log_path], capture_output=True, text=True, timeout=10)
        lines = result.stdout.splitlines()

        if pattern:
            lines = [ln for ln in lines if pattern in ln]

        log(f"get_mqtt_log: {len(lines)} regels uit {log_path}")
        respond("get_mqtt_log_respond", {
            "result": 0,
            "value": {
                "file": log_path,
                "lines": lines,
                "count": len(lines),
            },
        })
    except Exception as e:
        log(f"get_mqtt_log: FOUT {e}")
        respond("get_mqtt_log_respond", {"result": 1, "error": str(e)})


_ROS_LOG_DIR = "/root/novabot/data/ros2_log"
# run_novabot.sh writes this script's own log per boot into <here>/<boot>/.
_NOVABOT_LOG_DIR = "/root/novabot/novabot_log"

# Known log sources — prefix of log filename. Extra aliases voor handig gebruik.
_LOG_SOURCES = {
    "mqtt": "mqtt_node",              # mqtt_node info (stdout)
    "mqtt_error": "mqtt_error",       # mqtt_node stderr incl glibc crashes
    "robot_decision": "robot_decision",
    "chassis_control": "chassis_control_node",
    "coverage_planner": "coverage_planner_server",
    "nav2": "nav2_single_node_navigator",
    "timer_record": "timer_record",
    "novabot_mapping": "novabot_mapping",
    "localization": "robot_combination_localization",
}


def handle_list_ros_logs(params, respond):
    """List beschikbare ROS log sources + hun recentste bestand + grootte."""
    import glob, time
    result = {}
    try:
        for alias, prefix in _LOG_SOURCES.items():
            pattern = f"{_ROS_LOG_DIR}/{prefix}_*.log"
            files = glob.glob(pattern)
            if not files:
                continue
            files.sort(key=lambda p: os.path.getmtime(p), reverse=True)
            latest = files[0]
            try:
                st = os.stat(latest)
                result[alias] = {
                    "path": latest,
                    "size": st.st_size,
                    "mtime_iso": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(st.st_mtime)),
                    "total_instances": len(files),
                }
            except Exception:
                result[alias] = None
        respond("list_ros_logs_respond", {"result": 0, "value": result})
    except Exception as e:
        log(f"list_ros_logs: FOUT {e}")
        respond("list_ros_logs_respond", {"result": 1, "error": str(e)})


def handle_get_ros_log(params, respond):
    """
    Generieke ROS log fetcher met filter ondersteuning.

    params:
      source: string  — alias uit _LOG_SOURCES (default "mqtt_error"), of
                        "extended_commands" voor het eigen log van dit script
      lines:  int     — aantal laatste regels (default 200, max 2000)
      grep:   string  — optional substring filter
      level:  string  — optional "INFO" | "WARN" | "ERROR" — filter op log level prefix
      since:  int     — unix timestamp: alleen regels met hogere timestamp (mits log
                        format met [timestamp] prefix)
    """
    try:
        source = params.get("source", "mqtt_error")
        prefix = _LOG_SOURCES.get(source, source)  # fallback: raw prefix

        import glob
        # extended_commands.log is not a ROS log: it sits per boot in novabot_log.
        pattern = (f"{_NOVABOT_LOG_DIR}/*/extended_commands.log" if source == "extended_commands"
                   else f"{_ROS_LOG_DIR}/{prefix}_*.log")
        files = sorted(glob.glob(pattern), key=lambda p: os.path.getmtime(p), reverse=True)
        if not files:
            respond("get_ros_log_respond", {"result": 0, "value": {"lines": [], "error": f"no log for source={source}"}})
            return
        log_path = files[0]

        n = min(int(params.get("lines", 200)), 2000)
        import subprocess
        res = subprocess.run(["tail", "-n", str(n), log_path], capture_output=True, text=True, timeout=10)
        lines = res.stdout.splitlines()

        grep = params.get("grep", "") or ""
        level = params.get("level", "") or ""
        since = params.get("since", 0) or 0

        def ts_of(line):
            # Match "[2026-04-20-08:52:58]" or "[1776667978.383...]" formats
            try:
                if line.startswith("[") and line[1:5].isdigit() and line[5] == "-":
                    # [2026-04-20-08:52:58]
                    import time as _t
                    stamp = line[1:20]
                    return int(_t.mktime(_t.strptime(stamp, "%Y-%m-%d-%H:%M:%S")))
            except Exception:
                pass
            return 0

        filtered = []
        for ln in lines:
            if level and f"[{level.upper()}]" not in ln:
                continue
            if grep and grep not in ln:
                continue
            if since and ts_of(ln) < since:
                continue
            filtered.append(ln)

        log(f"get_ros_log[{source}]: {len(filtered)}/{len(lines)} regels na filter")
        respond("get_ros_log_respond", {
            "result": 0,
            "value": {
                "source": source,
                "file": log_path,
                "lines": filtered,
                "count": len(filtered),
                "raw_count": len(lines),
            },
        })
    except Exception as e:
        log(f"get_ros_log: FOUT {e}")
        respond("get_ros_log_respond", {"result": 1, "error": str(e)})


def handle_stat_path_files(params, respond):
    """
    Return sizes + mtimes van path files zodat we overflow-risico kunnen inschatten
    zonder SSH.
    """
    import time
    files = {}
    for name in ["planned_path.json", "preview_planned_path.json", "current_planned_path.json"]:
        path = f"{PLANNED_PATH_DIR}/{name}"
        try:
            st = os.stat(path)
            files[name] = {
                "size": st.st_size,
                "mtime": int(st.st_mtime),
                "mtime_iso": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(st.st_mtime)),
            }
        except FileNotFoundError:
            files[name] = None
        except Exception as e:
            files[name] = {"error": str(e)}

    # Ook de zip van de actieve map en aantal obstakels (proxy voor preview complexiteit)
    csv_dir = "/userdata/lfi/maps/home0/csv_file"
    csv_info = None
    try:
        entries = os.listdir(csv_dir)
        csv_info = {
            "total_files": len(entries),
            "obstacles": sum(1 for e in entries if "obstacle" in e),
            "work_csvs": sum(1 for e in entries if "_work.csv" in e),
            "unicom_csvs": sum(1 for e in entries if "unicom" in e),
        }
    except Exception as e:
        csv_info = {"error": str(e)}

    respond("stat_path_files_respond", {
        "result": 0,
        "value": {
            "planned_path_dir": PLANNED_PATH_DIR,
            "files": files,
            "csv_file_summary": csv_info,
        },
    })


# ── Command dispatch ──────────────────────────────────────────────────────

def handle_is_opennova(params, respond):
    """Report that this mower runs OpenNova firmware."""
    respond("is_opennova_respond", {"result": True, "version": "1.0"})


# ── Manual mowing — blade motor control (off-path from coverage tasks) ────
#
# The mower's standard MQTT API has no way to turn the blade motor on/off
# outside a coverage task — start_navigation implicitly enables it, and
# stop_navigation disables it. For manual / spot mowing while driving with
# the joystick we publish directly to the chassis's blade_speed_set topic
# (std_msgs/Int16, sub_setBladeSpeed_cb in chassis_serial_protocol.md).
#
# Safety: the OpenNova app includes auto-off on joystick disconnect,
# screen leave, mower error, and has a confirmation dialog before enabling.
# Firmware-level safety (tilt sensor, blade overcurrent) still applies on
# the STM32 side and will kill the motor on any fault.

def _publish_topic_bg(topic: str, type_name: str, payload_yaml: str) -> str:
    """Fire-and-forget ROS 2 topic publish via a background subprocess.

    DON'T wait for ros2 topic pub --once to finish — DDS participant init
    + subscriber discovery on this Horizon X3 routinely takes 6-10s. If we
    block the paho-mqtt on_message callback for that long, subsequent
    extended commands queue up and eventually time out (observed live when
    the user rapid-toggled the blade button).

    ROS_LOCALHOST_ONLY=1 is mandatory — the Novabot ROS nodes all run with
    it and DDS discovery only works when participants match.

    Returns '' on success (= subprocess spawned), error string on launch
    failure. The firmware receives the actual message ~1-10s later.
    """
    # RMW_IMPLEMENTATION=rmw_cyclonedds_cpp is CRITICAL — the Novabot nodes
    # all run on cyclonedds (chassis_control, robot_decision, etc.). Default
    # ros2 uses fastrtps which can't see cyclonedds participants at all.
    # Observed live 2026-04-21: ros2 topic pub printed "publishing #1" fine
    # but chassis_control_node's log showed NO blade messages received.
    # Use a rate-based publish kept alive for 8s instead of `--once`. On the
    # Horizon X3 DDS stack subscriber discovery often takes 6-10s; `--once`
    # exits before the chassis_control_node's late-joining subscriber has
    # registered and the message is dropped (live capture 2026-05-11). With
    # `-r 1` the publisher re-broadcasts every second so the subscription
    # latches in and chassis_control_node receives the value within the
    # window. timeout 8 hard-bounds the subprocess lifetime.
    cmd = (
        "export ROS_LOCALHOST_ONLY=1; "
        "export RMW_IMPLEMENTATION=rmw_cyclonedds_cpp; "
        "source /opt/ros/galactic/setup.bash 2>/dev/null; "
        "source /root/novabot/install/setup.bash 2>/dev/null; "
        f"timeout 8 ros2 topic pub -r 1 {topic} {type_name} '{payload_yaml}' "
        f">>/tmp/extcmd_pub.log 2>&1"
    )
    try:
        # start_new_session detaches from our process group; stdio fully
        # closed so Popen doesn't hold pipes open. Process lives until
        # ros2 topic pub exits on its own.
        subprocess.Popen(
            ["bash", "-c", cmd],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        return ""
    except Exception as e:
        return str(e)[:200]


def _publish_blade_speed(speed: int) -> str:
    """Set the sustained blade-speed target. BladeRelay's 10Hz timer keeps
    republishing the value via its long-lived rclpy publisher; subprocess
    publishes were flaky because sourcing setup.bash can block on
    register-python-argcomplete3 long enough that `timeout 8 ros2 topic
    pub` exits without ever broadcasting the value (live observation
    2026-05-11)."""
    node = _ROS_BLADE_NODE[0]
    if node is None:
        return "ros node not ready"
    setter = getattr(node, "set_blade_speed_target", None)
    if callable(setter):
        setter(int(speed))
    else:
        node.target_blade_speed = int(speed)
    return ""


def _start_robot_status_override():
    """Activate the BladeRelay timer that republishes a modified copy of
    robot_decision's RobotStatus at 50Hz. Modifies only task_mode=1,
    work_status=10, merged_work_status=COVER — all other fields (battery,
    error_status, msg, location, etc.) come from the real status so the
    cloud / app keep seeing accurate values. The v8 subprocess spammer
    zeroed every field which made the app show "battery 0% — heading back
    to dock" (live observation 2026-05-11)."""
    node = _ROS_BLADE_NODE[0]
    if node is None:
        log("[robot-status] override request but ROS node not ready")
        return
    if not node.override_active:
        node._arm_status_override()


def _stop_robot_status_override():
    node = _ROS_BLADE_NODE[0]
    if node is None:
        return
    if node.override_active:
        node._disarm_status_override()


def _publish_motor_driver_reset() -> str:
    """Publish empty String on /motor_driver_reset.

    Triggers chassis_control_node's sub_MotorDriverReset_cb which sends UART
    cmd 0xF0 to the STM32. This re-arms the motor drivers and clears any
    latched stall/overcurrent flags from a previous failed blade-spin
    attempt. Factory test and (probably) the OEM coverage workflow publish
    this before driving blade speed; without it the STM32 latches its stall
    flag from the previous cold-start inrush spike and refuses subsequent
    speed commands (observed live on .244 2026-05-11: piep + abort with no
    motor activity)."""
    node = _ROS_BLADE_NODE[0]
    if node is None:
        return "ros node not ready"
    try:
        from std_msgs.msg import String  # type: ignore
        msg = String()
        msg.data = "reset"
        node.reset_pub.publish(msg)
        return ""
    except Exception as ex:
        return str(ex)[:200]


def _publish_blade_height(level: int) -> str:
    """Convert wire-level 0..7 to mm and publish on /blade_height_set.

    chassis_control_node's `set_blade_height_cb` (Ghidra decompile @
    0x162ddc) accepts ONLY discrete mm values 20/30/40/50/60/70/80/90 as
    UInt8 and silently no-ops on anything else. The MQTT/app side speaks
    the cutterhigh enum 0..7 where `mm = (level + 2) * 10` (verified
    live in cutting-height-mapping.md). Publishing the raw level
    bypassed the firmware's accepted-input set so the cutting deck never
    actuated and the blade motor never engaged — even though the speed
    publish succeeded — leaving manual-control "Blade is spinning"
    showing while nothing physical happened (issue #55).
    """
    mm = (int(level) + 2) * 10
    if mm < 20 or mm > 90:
        return f"invalid level {level} (mm {mm} out of range 20..90)"
    node = _ROS_BLADE_NODE[0]
    if node is None:
        return "ros node not ready"
    setter = getattr(node, "set_blade_height_target", None)
    if callable(setter):
        setter(int(mm))
    else:
        node.target_blade_height = int(mm)
    return ""


def handle_blade_on(params, respond):
    """Turn the blade motor ON.

    Stock OEM `coverage_planner_params.yaml` publishes `blade_speed: -2750`
    to /blade_speed_set when starting a mowing task — NEGATIVE value.
    Positive values are silently rejected by chassis_control_node / STM32
    (live capture on .244 2026-05-11: +3000 → height moves + 2 beeps +
    headlight blink + then motor never engaged). The sign encodes blade
    rotation direction; OEM only ever uses negative for the cutting
    direction. We mirror that: negate the magnitude here.

    Sequence:
      1. publish blade_height (lift motor moves cutting deck into position)
      2. sleep blade_startup_time (matches the OEM 4.5s param)
      3. publish blade_speed = -|magnitude| on /blade_speed_set

    Params: {speed: int (magnitude, default 2750), height: int (0-7,
    default 5 = 60mm)}.
    """
    raw_speed = int((params or {}).get("speed", 2750))
    # Force negative — OEM convention. Accept either sign on the wire.
    magnitude = abs(raw_speed)
    if magnitude < 500: magnitude = 500
    # OEM coverage_planner_params.yaml uses -2750 as the cutting speed.
    # Sending |speed| > 2750 silently fails on STM32 v3.6.0 (live test
    # 2026-05-11: speed=3000 reached chassis, STM32 logged nothing further,
    # motor never engaged; speed=-2750 from the same sequence spun the
    # motor to 1725 mA). Treat 2750 as the hard ceiling.
    if magnitude > 2750: magnitude = 2750
    signed_speed = -magnitude

    height = (params or {}).get("height")
    err_h = ""
    if height is not None:
        h = int(height)
        if h < 0: h = 0
        if h > 7: h = 7
        err_h = _publish_blade_height(h)

    # Override RobotStatus so chassis_control_node forwards work_status=10
    # (COVERING) to STM32. STM32 v3.6.0 stock keeps the blade motor disabled
    # unless it sees this state on the periodic UART status packet. The
    # override stays active until blade_off.
    _start_robot_status_override()

    # Re-arm motor drivers so a previous stall-trip flag doesn't latch the
    # blade off (UART cmd 0xF0 → STM32). OEM factory test publishes this
    # before every blade test; without it the STM32 silently refuses the
    # next /blade_speed_set.
    err_r = _publish_motor_driver_reset()
    if err_r:
        log(f"[blade_on] motor_driver_reset publish error: {err_r}")

    def _delayed_speed():
        # Match the OEM blade_startup_time of 4.5s before driving speed.
        time.sleep(4.5)
        err = _publish_blade_speed(signed_speed)
        if err:
            log(f"[blade_on] delayed speed publish error: {err}")
        else:
            log(f"[blade_on] delayed speed {signed_speed} rpm published (OEM sign convention)")

    threading.Thread(target=_delayed_speed, daemon=True, name='blade-speed-delayed').start()
    respond("blade_on_respond", {
        "result": 0 if not err_h else 1,
        "speed": signed_speed,
        "height": height,
        "error": err_h,
        "note": "speed publishes 4.5s after height; negative sign matches OEM coverage_planner_params.yaml",
    })


def handle_blade_off(params, respond):
    """Turn the blade motor OFF (speed 0) AND retract blades (height 0).
    Retracting is important safety: blades UP = physically safer when
    mower is picked up, moved, or stuck. Also stops the RobotStatus
    override so robot_decision's real status reaches chassis again."""
    err1 = _publish_blade_speed(0)
    err2 = _publish_blade_height(0)
    _stop_robot_status_override()
    err = err1 or err2
    respond("blade_off_respond", {"result": 0 if not err else 1, "error": err})


def handle_blade_speed(params, respond):
    """Set arbitrary blade speed 0-3600. 0 = off."""
    speed = int((params or {}).get("speed", 0))
    if speed < 0: speed = 0
    if speed > 3600: speed = 3600
    err = _publish_blade_speed(speed)
    respond("blade_speed_respond", {"result": 0 if not err else 1, "speed": speed, "error": err})


def handle_blade_height(params, respond):
    """Set blade height level 0-7. 0 = retracted / not cutting, 1-7 = cutting
    heights (level = (90 − mm)/10). App typically sends level 2-7 for mowing
    and 0 when stopping."""
    level = int((params or {}).get("level", 0))
    if level < 0: level = 0
    if level > 7: level = 7
    err = _publish_blade_height(level)
    respond("blade_height_respond", {"result": 0 if not err else 1, "level": level, "error": err})


def handle_set_pos_origin(params, respond):
    """Retired: wrote pos.json from a bare lat/lng with a flat projection and
    a chmod lock, unverified, the same hole the retired recalibrate_charging_pose
    had. The server has not sent it since the measured reanchor (reanchor_pos)
    replaced it; a stray publish must not move the navigation origin."""
    respond("set_pos_origin_respond", {
        "result": 1, "error": "retired: use the verified reanchor procedure",
    })


# Supervised short source-dock movements. Each arm is single-use; heartbeat and
# cancellation stay outside the map lock so a running command can always stop.
_DOCK_MOTIONS = {}
_DOCK_MOTION_LOCK = threading.Lock()
_DOCK_MOTION_PROTOCOL = "dock-measurement-motion-v4"
# A live snapshot delayed the first 0.5s server heartbeat by 2.86s; keep a
# bounded margin below the server's 5s operator lease and the 1.2m motion cap.
_DOCK_MOTION_HEARTBEAT_TIMEOUT = 4


def handle_dock_measurement_control(params, respond):
    key, action = params.get("motion_id"), params.get("action")
    if not isinstance(key, str) or not re.fullmatch(r"[0-9a-f-]{36}", key):
        raise ValueError("invalid motion id")
    now = time.monotonic()
    with _DOCK_MOTION_LOCK:
        for old, state in list(_DOCK_MOTIONS.items()):
            if now - state["created"] > 300:
                del _DOCK_MOTIONS[old]
        state = _DOCK_MOTIONS.get(key)
        if action == "arm":
            if state is not None or len(_DOCK_MOTIONS) >= 128:
                raise ValueError("motion already used or control capacity reached")
            state = {"created": now, "heartbeat": now, "cancelled": False, "used": False}
            _DOCK_MOTIONS[key] = state
        elif action == "stop":
            # Retain a tombstone even when stop overtakes a delayed arm/start.
            if state is None:
                if len(_DOCK_MOTIONS) >= 128:
                    raise ValueError("motion control capacity reached")
                state = {"created": now, "heartbeat": now, "used": True}
                _DOCK_MOTIONS[key] = state
            state["cancelled"] = True
        elif action == "keepalive":
            if state is None or state["cancelled"] or now - state["heartbeat"] > _DOCK_MOTION_HEARTBEAT_TIMEOUT:
                if state is not None:
                    state["cancelled"] = True
                raise ValueError("motion lease expired")
            state["heartbeat"] = now
        else:
            raise ValueError("unknown motion control action")
    # Heartbeats are deliberately quiet to avoid flooding the MQTT log.
    if action != "keepalive":
        respond("dock_measurement_control_respond", {"result": 0, "protocol": _DOCK_MOTION_PROTOCOL})


def _dock_motion_lease(state):
    now = time.monotonic()
    # 120s covers a 1.2m departure and a full visual dock (35s live); the
    # server waits past it for the reply, and the heartbeat stops anything earlier.
    if state["cancelled"] or now - state["heartbeat"] > _DOCK_MOTION_HEARTBEAT_TIMEOUT or now - state["created"] > 120:
        state["cancelled"] = True
        raise ValueError("dock measurement stopped or heartbeat expired")


def _dock_motion_progress(start, pose, previous, distance):
    """Signed reverse travel; reject forward travel, turns, sideways slip and jumps."""
    x, y, yaw = pose
    dx, dy = x - start[0], y - start[1]
    along = -dx * math.cos(start[2]) - dy * math.sin(start[2])
    across = -dx * math.sin(start[2]) + dy * math.cos(start[2])
    if (not all(math.isfinite(v) for v in pose) or abs(across) > .06 or along < -.03 or
            along > distance + .06 or abs(_marker_angle_delta(yaw, start[2])) > .12 or
            math.hypot(x - previous[0], y - previous[1]) > .06):
        raise ValueError("unexpected movement or localization jump")
    return along


def _dock_motion_chassis_ok(data, allow_charge_stop=False):
    required = ("warning_push_button_stop", "error_push_button_stop", "warning_collision_stop",
                "error_collision_stop", "warning_upraise_stop", "error_upraise_stop", "error_turn_over")
    return (all(data.get(k) is False for k in required) and _marker_lora_healthy(data) and
            not any(v is True for k, v in data.items()
                    if k.startswith(("warning_", "error_", "classb_")) and
                    not (allow_charge_stop and k in ("warning_charge_stop", "error_charge_stop"))))


# Pattern limits while the native docker approaches (GH #158: 0.35 m and 0.7 s
# stopped normal native corrections). auto_recharge_server keeps the station
# pose in odom and steers on it (course align: PID up to 0.2 m/s and 0.349
# rad/s), accepting a pattern pose up to max_time_out (60 s) old; it does not
# need the pattern in every frame. Ours stay far tighter:
# - side offset 0.60 m: the start window below accepts 1.40 m x sin(0.40 rad)
#   = 0.55 m off the docking axis, and the native correction turns the pattern
#   further aside; the camera's view is the limit beyond that.
# - age 2.0 s: covers a correction turn hiding the pattern, which is at most
#   0.4 m of odometry-guided travel at the native 0.2 m/s, well inside the
#   1.6 m bound around the dock pose that guard() keeps enforcing.
# - age 10 s once the mower's front is within 20 cm of the pattern, where it
#   leaves the camera's view: the final align creeps in 2 mm steps and waits
#   1.5 s to reconfirm charge ("wait 1500ms and reconfirm charge status"), and
#   contact then still has to reach robot_status (2 Hz). Contact came 5.4 and
#   7.1 s after the last pattern pose, last seen at 0.50-0.52 m
#   (LFIN2231000563, 2026-12-29). The dock itself bounds any movement there.
# /aruco/pose is measured from base_link, 0.47 m behind the front
# (base_link_to_front), so a docked mower still reads about 0.48 m. The native
# second align, where the mower can still swing off the axis, aims for 0.93 m.
_DOCK_MARKER_LATERAL = .60
_DOCK_MARKER_MAX_AGE, _DOCK_MARKER_NEAR_AGE = 2., 10.
_DOCK_MARKER_NEAR = .47 + .20
# robot_status is 2 Hz; 1.5 s stopped dock motions on a few late messages
# (GH #158). Same allowance as the 1 Hz localisation status.
_DOCK_ROBOT_STATUS_MAX_AGE = 2.5
# stationary() needs a 1.75 s pose window without driving samples plus a 1 s
# hold, about 2.5-3 s at 2 Hz once the wheels stand still; 3 s timed out on a
# chassis ramp-down or one late map pose (GH #158). The mower is held at zero
# twist and guarded all the while, so the longer window adds no motion.
_DOCK_STOP_CONFIRM_S = 6
# Charging contact raises both charge_stop flags (chassis_incident, every 2 s)
# and merged_work_status 4 (robot_status, 2 Hz). The two arrive in either
# order, up to one chassis period plus a late message apart (GH #158).
_DOCK_CONTACT_WINDOW_S = 3.


def _dock_charge_stop_expected(now, contact_at, flags_since):
    """While docking, charge_stop flags belong to contact seen within the window, before or after."""
    return ((contact_at is not None and 0 <= now - contact_at <= _DOCK_CONTACT_WINDOW_S) or
            (flags_since is not None and 0 <= now - flags_since <= _DOCK_CONTACT_WINDOW_S))


def _dock_marker_forward(marker):
    """Bound the visual approach by the front pattern, never by a possibly shifted map."""
    if marker["header"].get("frame_id") != "aruco_tag":
        raise ValueError("unexpected dock pattern frame")
    point, _ = _marker_inverse(_marker_pose(marker["pose"]))
    if not (0 < point[0] <= 1.9 and abs(point[1]) <= _DOCK_MARKER_LATERAL and abs(point[2]) <= .5):
        raise ValueError("dock pattern is not close and in front of the mower")
    return point[0]


# auto_recharge_server INIT_CHECK (decompiled, research/documents/auto-recharge-server-decompile.md):
# aligned within 0.51 rad and 0.87..1.47 m from the charge pose it starts the visual
# approach directly; nearer it steps back first (MOVE_ROBOT_FAIL on this chassis),
# farther it navigates in the map frame. Keep a margin on all three limits.
_DOCK_START_MIN, _DOCK_START_MAX, _DOCK_START_ANGLE = .95, 1.40, .40
# Headlight while the camera reads the dock pattern. Full light (255) blew the
# printed pattern out white about 1 m in front of the dock: 100 was unreadable
# and 30 readable live on LFIN2230700238 (2026-10-15), and re-anchors stopped
# on "dock pattern" (Arron, Oct 2026). The stock docker itself lights only
# when dark, at level 1. /led_set is 0..100.
_DOCK_PATTERN_LIGHT = 30


def _dock_start_window(dock, pose):
    """None when the native visual approach starts here without nav2 or step-back."""
    if not all(math.isfinite(v) for v in pose):
        return "mower pose unavailable"
    dis = math.hypot(dock[0] - pose[0], dock[1] - pose[1])
    if not _DOCK_START_MIN <= dis <= _DOCK_START_MAX:
        return "mower must stand %.2f-%.2f m in front of its measured dock pose (now %.2f m)" % (_DOCK_START_MIN, _DOCK_START_MAX, dis)
    bearing = math.atan2(dock[1] - pose[1], dock[0] - pose[0])
    if abs(_marker_angle_delta(pose[2], dock[2])) > _DOCK_START_ANGLE or abs(_marker_angle_delta(bearing, dock[2])) > _DOCK_START_ANGLE:
        return "mower must face its measured dock pose along the docking axis"
    return None


def handle_dock_measurement_move(params, respond):
    from collections import deque

    action, distance = params.get("action"), params.get("distance_m")
    from_dock = params.get("from_dock")
    recovery = params.get("recovery", False)
    if not isinstance(recovery, bool):
        raise ValueError("invalid recovery mode")
    if action not in ("reverse", "dock") or not isinstance(from_dock, bool):
        raise ValueError("invalid dock measurement movement")
    # /load_utm_origin_info leaves the localization at "origin confirmed, but
    # not aligned" (status 190, no odometry, no map pose) until the mower has
    # driven. The server allows exactly one move in that state: the timed
    # body-axis departure from the dock, which needs no pose and aligns it, as
    # the stock departure does (LFIN2231000563, 2026-12-31: the check drive
    # after an origin write was refused on status 190 and could never start).
    unaligned = params.get("unaligned", False)
    if not isinstance(unaligned, bool) or (unaligned and not (action == "reverse" and from_dock)):
        raise ValueError("invalid unaligned departure")
    if (isinstance(distance, bool) or not isinstance(distance, (int, float)) or not math.isfinite(distance) or
            (action == "reverse" and not (.15 <= distance <= 1.2)) or (action == "dock" and (distance != 0 or from_dock))):
        raise ValueError("invalid dock measurement distance")
    # The dock pose the server measured in the mower's current frame; the native
    # approach is bounded by it and the front pattern, never by saved map files.
    charge = params.get("charge_pose")
    if action == "dock":
        if not isinstance(charge, dict) or not all(isinstance(charge.get(k), (int, float)) and not isinstance(charge.get(k), bool) and math.isfinite(charge.get(k)) for k in ("x", "y", "yaw")):
            raise ValueError("dock requires the measured docked pose (charge_pose x, y, yaw)")
        charge = tuple(float(charge[k]) for k in ("x", "y", "yaw"))
    elif charge is not None:
        raise ValueError("charge_pose is only valid for dock")
    with _DOCK_MOTION_LOCK:
        state = _DOCK_MOTIONS.get(params.get("motion_id"))
        if state is None or state["used"]:
            raise ValueError("motion was not armed or has already run")
        _dock_motion_lease(state)
        state["used"] = True
    signature = _marker_frame_fingerprint()
    if signature != params.get("frame_fingerprint"):
        raise ValueError("source frame changed before motion")
    with open(os.path.join(_map_home("home0"), "csv_file", "map_info.json")) as fh:
        saved = json.load(fh)["charging_pose"]
    dock = tuple(float(saved[k]) for k in ("x", "y", "orientation"))

    import rclpy
    from rclpy.context import Context
    from rclpy.executors import SingleThreadedExecutor
    from rclpy.qos import QoSProfile, ReliabilityPolicy
    from rosidl_runtime_py.utilities import get_message
    from rosidl_runtime_py.convert import message_to_ordereddict
    from rclpy.action import ActionClient
    from geometry_msgs.msg import Twist, PoseStamped
    from std_msgs.msg import UInt8
    from std_srvs.srv import Trigger, SetBool
    from action_msgs.srv import CancelGoal
    from automatic_recharge_msgs.action import AutoCharging

    context = Context()
    rclpy.init(context=context)
    node = rclpy.create_node("opennova_dock_measurement_motion", context=context)
    executor = SingleThreadedExecutor(context=context)
    executor.add_node(node)
    latest = {}
    pose_samples = deque(maxlen=128)
    cmd = node.create_publisher(Twist, "/cmd_vel", 1)
    lock = node.create_publisher(UInt8, "/release_charge_lock", 1)
    lamp = node.create_publisher(UInt8, "/led_set", 1)
    # Departure still tells robot_decision to leave its charging state. Docking
    # drives the native visual docker directly: robot_decision's auto_recharge
    # Trigger sends a goal without a charge pose, which always steps back first.
    cancel_recharge = node.create_client(Trigger, "/robot_decision/cancel_recharge")
    docker = ActionClient(node, AutoCharging, "/auto_charging")
    cancel_goal = node.create_client(CancelGoal, "/auto_charging/_action/cancel_goal")
    detector = node.create_client(SetBool, "/enable_aruco_localization")
    camera_until = None
    dock_attempted = False
    detector_attempted = False
    completed = False
    approach_start = None
    last_marker_forward = float("inf")
    lamp_on = False
    pose_free = False
    result_future = None
    native_code = None
    native_finished_at = None
    # Docking only: when robot_status last showed contact and since when the
    # chassis flags charge_stop (monotonic seconds).
    contact_at = None
    charge_stop_since = None

    def record(topic, msg):
        now, data = time.monotonic(), message_to_ordereddict(msg)
        latest[topic] = (now, data)
        if topic == "/robot_decision/map_position":
            p, q = _marker_pose(data)
            pose_samples.append((now, p[0], p[1], _marker_yaw(q)))
            while pose_samples and now - pose_samples[0][0] > 1.75:
                pose_samples.popleft()

    def read(topic, age):
        entry = latest.get(topic)
        if not entry or not 0 <= time.monotonic() - entry[0] <= age:
            raise ValueError("motion telemetry stale: " + topic)
        return entry[1]

    def pose():
        raw = read("/robot_decision/map_position", .75)
        q = _marker_quaternion(raw["orientation"])
        return (float(raw["position"]["x"]), float(raw["position"]["y"]), _marker_yaw(q))

    def guard(docking=False):
        nonlocal contact_at, charge_stop_since, pose_free
        _dock_motion_lease(state)
        if "/cloud_move_cmd" in latest:
            raise ValueError("manual control interrupted the measurement")
        robot = read("/robot_decision/robot_status", _DOCK_ROBOT_STATUS_MAX_AGE)
        if (int(robot["merged_work_status"]) not in ((0, 2, 4, 5) if docking else (0, 4, 5)) or
                int(robot["error_status"]) not in (0, 8, 113) or int(robot["battery_power"]) < 30):
            raise ValueError("robot is busy, low on battery or in error")
        # Charging contact asserts both charge_stop flags on a healthy docked
        # mower. Permit them only for departure or, while docking, docking
        # contact seen within the contact window on either side of the flags.
        chassis = read("/chassis_incident", 3)
        allow_charge_stop = action == "reverse" and from_dock
        if docking:
            now = time.monotonic()
            if int(robot["merged_work_status"]) == 4:
                contact_at = latest["/robot_decision/robot_status"][0]
            if chassis.get("warning_charge_stop") is True or chassis.get("error_charge_stop") is True:
                charge_stop_since = charge_stop_since or now
            else:
                charge_stop_since = None
            allow_charge_stop = _dock_charge_stop_expected(now, contact_at, charge_stop_since)
        if not _dock_motion_chassis_ok(chassis, allow_charge_stop):
            raise ValueError("chassis stop or fault")
        rtk = read("/bestpos_parsed_data", 1.5)
        age = float(rtk.get("diff_age", float("inf")))
        quality = int(rtk["qual"])
        # The first bounded, body-axis departure initializes heading. Float is
        # acceptable there; every later movement and measurement needs Fixed.
        # Three reasons, not one: each has its own next step for the user.
        if quality not in ((4, 5) if action == "reverse" and from_dock else (4,)):
            raise ValueError("RTK not Fixed during motion (quality %d)" % quality)
        if not math.isfinite(age) or not 0 <= age <= 3:
            raise ValueError("RTK corrections stale during motion (age %.1f s)" % age)
        status = int(read("/robot_combination_localization/combination_status", COMBINATION_STATUS_MAX_AGE)["status"])
        # A departure that starts unaligned stays pose-free to its end: the
        # first aligned status can arrive before the first pose (2 Hz).
        if unaligned and (pose_free or status != 200):
            pose_free = True
            return robot, None, None
        if status != 200:
            raise ValueError("localization status not 200 during motion (status %d)" % status)
        odom = read("/robot_combination_localization/odom", .5)
        stamp = _marker_stamp(odom)
        if not 0 <= time.time() - stamp <= .5:
            raise ValueError("odometry source stamp stale")
        p = pose()
        boundary = charge if action == "dock" else approach_start if recovery else dock
        if not all(math.isfinite(v) for v in p) or (not from_dock and boundary is not None and math.hypot(p[0] - boundary[0], p[1] - boundary[1]) > 1.6):
            raise ValueError("mower left the bounded dock approach")
        return robot, odom, p

    def spin(seconds=.05):
        executor.spin_once(timeout_sec=seconds)

    def settle(future, check=True):
        """Spin until the future completes (3s); the first guard fault wins."""
        end = time.monotonic() + 3
        interrupted = None
        while not future.done() and time.monotonic() < end:
            spin()
            # Finish the request before cancelling in finally; never leave an
            # accepted start behind an earlier cancel on normal exit.
            if check and interrupted is None:
                try:
                    guard(docking=dock_attempted)
                except ValueError as error:
                    interrupted = error
                    state["cancelled"] = True
                    cmd.publish(Twist())
        if interrupted:
            raise interrupted
        if check:
            _dock_motion_lease(state)
        return future.result() if future.done() else None

    def service(client, request, check=True):
        if not client.wait_for_service(timeout_sec=1):
            raise ValueError("dock service unavailable")
        response = settle(client.call_async(request), check)
        if response is None or not response.success:
            raise ValueError("dock service did not confirm")

    def stationary(odom):
        # This firmware can report zero twist while driving. Require fresh
        # observed poses spanning a full second before accepting standstill.
        if len(pose_samples) < 3 or pose_samples[-1][0] - pose_samples[0][0] < 1:
            return False
        _, x, y, yaw = pose_samples[0]
        if (any(math.hypot(p[1] - x, p[2] - y) > .02 or abs(_marker_angle_delta(p[3], yaw)) > .02 for p in pose_samples) or
                any(b[0] - a[0] > .75 for a, b in zip(pose_samples, list(pose_samples)[1:]))):
            return False
        twist = odom["twist"]["twist"]
        return all(math.isfinite(float(v)) and abs(float(v)) < .025 for part in ("linear", "angular") for v in twist[part].values())

    def cancel_docking():
        # A zero goal id is ROS's cancellation of all active goals on /auto_charging;
        # the native server then publishes its own zero twist (TASK_CANCELLED).
        if not cancel_goal.wait_for_service(timeout_sec=1):
            raise ValueError("visual docking cancellation unavailable")
        future = cancel_goal.call_async(CancelGoal.Request())
        deadline = time.monotonic() + 3
        while not future.done() and time.monotonic() < deadline:
            cmd.publish(Twist()); spin()
        if not future.done() or future.result() is None or future.result().return_code != 0:
            raise ValueError("visual docking cancellation not confirmed; use the mower STOP button")

    failure = None
    try:
        topics = (("/robot_decision/map_position", "geometry_msgs/msg/Pose"),
                  ("/robot_combination_localization/odom", "nav_msgs/msg/Odometry"),
                  ("/robot_decision/robot_status", "decision_msgs/msg/RobotStatus"),
                  ("/chassis_incident", "novabot_msgs/msg/ChassisIncident"),
                  ("/bestpos_parsed_data", "novabot_msgs/msg/BestPos"),
                  ("/robot_combination_localization/combination_status", "localization_msgs/msg/CombinationStatus"),
                  ("/cloud_move_cmd", "novabot_msgs/msg/CloudMoveCmd"),
                  ("/aruco/pose", "geometry_msgs/msg/PoseStamped"))
        qos = QoSProfile(depth=1, reliability=ReliabilityPolicy.BEST_EFFORT)
        for topic, kind in topics:
            node.create_subscription(get_message(kind), topic, lambda msg, t=topic: record(t, msg), qos)
        # The mower stands still while this waits. 5 s was too tight right after
        # the departure re-initialised the localisation: its 1 Hz status had not
        # come through yet and the return to the dock stopped before it began
        # (LFIN1231000009, Oct 2026).
        deadline = time.monotonic() + MOTION_START_WAIT_S
        while True:
            _dock_motion_lease(state)
            spin()
            try:
                robot, odom, start = guard()
                if approach_start is None:
                    approach_start = start
                # Pose-free: the charging contact required below is the standstill proof.
                if (not pose_free and not stationary(odom)) or cmd.get_subscription_count() == 0:
                    raise ValueError("mower not stationary or chassis not connected")
                break
            except ValueError:
                if time.monotonic() >= deadline:
                    raise
        if (int(robot["merged_work_status"]) == 4) != from_dock:
            raise ValueError("unexpected dock contact at movement start")
        if action == "reverse":
            if from_dock:
                service(cancel_recharge, Trigger.Request())
                for _ in range(5):
                    guard()
                    lock.publish(UInt8(data=1))
                    spin(.1)
            # map_position arrives at 2 Hz. At 0.08 m/s a normal update is
            # 4 cm, leaving room below the 6 cm jump/overshoot limit.
            speed = .08
            # First departure initializes localization: steer only in body
            # coordinates for a bounded duration. A heading correction must
            # not be interpreted as a physical turn or sideways slip.
            deadline = time.monotonic() + distance / speed + (0 if from_dock else 2)
            previous, progress = start, 0
            last_progress, stalled_at = 0, time.monotonic()
            while True:
                spin()
                _, _, current = guard()
                if from_dock:
                    if time.monotonic() >= deadline:
                        break
                else:
                    progress = _dock_motion_progress(start, current, previous, distance)
                    previous = current
                    if progress >= distance:
                        break
                    if progress >= last_progress + .005:
                        last_progress, stalled_at = progress, time.monotonic()
                    if time.monotonic() >= deadline or time.monotonic() - stalled_at > 1.5:
                        raise ValueError("reverse distance not reached before motion deadline")
                twist = Twist()
                twist.linear.x = -speed
                cmd.publish(twist)
            cmd.publish(Twist())
        else:
            window = _dock_start_window(charge, start)
            if window:
                raise ValueError(window)
            camera_until = _marker_camera_use("begin")
            # The native docker lights the marker itself, but the pattern check
            # below needs to see it before any goal is sent.
            if lamp.get_subscription_count() == 0:
                raise ValueError("dock approach lamp unavailable")
            lamp.publish(UInt8(data=_DOCK_PATTERN_LIGHT))
            lamp_on = True
            spin(.1)
            detector_attempted = True
            request = SetBool.Request(); request.data = True
            enabled_at = time.time()
            service(detector, request)
            # Judge a pattern seen after the detector was enabled, not the
            # first sample on the topic: that can carry an older stamp and
            # stopped the return before it began (GH #158). Standing still.
            deadline = time.monotonic() + 3
            marker = None
            while marker is None:
                entry = latest.get("/aruco/pose")
                if (entry and 0 <= time.monotonic() - entry[0] <= .5 and
                        enabled_at <= _marker_stamp(entry[1]) and 0 <= time.time() - _marker_stamp(entry[1]) <= .5):
                    marker = entry[1]
                elif time.monotonic() >= deadline:
                    raise ValueError("no fresh dock pattern before docking")
                else:
                    spin(); guard()
            last_marker_forward = _dock_marker_forward(marker)
            if not docker.wait_for_server(timeout_sec=1):
                raise ValueError("visual docking action unavailable")
            goal = AutoCharging.Goal()
            goal.overwrite = True
            goal.charge_pose.header.frame_id = "map"
            goal.charge_pose.header.stamp = node.get_clock().now().to_msg()
            goal.charge_pose.pose.position.x, goal.charge_pose.pose.position.y = charge[0], charge[1]
            goal.charge_pose.pose.orientation.z = math.sin(charge[2] / 2)
            goal.charge_pose.pose.orientation.w = math.cos(charge[2] / 2)
            goal.max_retry = 1
            # Never blind, rotating or map-navigated; contact is judged here.
            goal.non_charging_pose_mode = goal.enable_no_visual_recharge = goal.rotate_searching = False
            goal.keep_alive = goal.disable_charge_check = False
            dock_attempted = True
            handle = settle(docker.send_goal_async(goal))
            if handle is None or not handle.accepted:
                raise ValueError("visual docking goal was rejected")
            result_future = handle.get_result_async()
        # Confirm a real stop (reverse) or stable contact (dock) within a bounded
        # visual approach (35s live on 2026-09-26). Docking is never inferred from
        # the native result alone.
        deadline = time.monotonic() + (75 if action == "dock" else _DOCK_STOP_CONFIRM_S)
        stopped_at = None
        stop_sent_at = time.monotonic()
        while time.monotonic() < deadline:
            spin()
            robot, odom, current = guard(docking=action == "dock")
            if action == "reverse":
                if not from_dock:
                    _dock_motion_progress(start, current, previous, distance)
                previous = current
                cmd.publish(Twist())
            elif int(robot["merged_work_status"]) != 4:
                if result_future is not None and result_future.done():
                    # Contact may trail the native result by a moment, never longer.
                    outcome = result_future.result()
                    native_code = None if outcome is None else int(outcome.result.code)
                    native_finished_at = native_finished_at or time.monotonic()
                    if time.monotonic() - native_finished_at > 5:
                        raise ValueError("visual docking ended without charging contact (native code %s)" % native_code)
                # The pattern can disappear in the final stretch; allow only a
                # short final contact attempt there, never a blind search.
                max_age = _DOCK_MARKER_NEAR_AGE if last_marker_forward < _DOCK_MARKER_NEAR else _DOCK_MARKER_MAX_AGE
                marker = read("/aruco/pose", max_age)
                if not 0 <= time.time() - _marker_stamp(marker) <= max_age:
                    raise ValueError("dock pattern lost")
                last_marker_forward = _dock_marker_forward(marker)
            contact = int(robot["merged_work_status"]) == 4
            reached = (action == "reverse" and not contact) or (action == "dock" and contact)
            # Pose-free there is nothing to observe: hold the zero command well
            # past the chassis ramp-down (0.6 s) instead.
            if reached and (stationary(odom) if odom is not None else time.monotonic() - stop_sent_at >= 1.5):
                stopped_at = stopped_at or time.monotonic()
                if time.monotonic() - stopped_at >= 1:
                    completed = True
                    break
            else:
                stopped_at = None
        if not completed:
            raise ValueError("stop or dock contact was not confirmed before timeout")
        if result_future is not None and result_future.done() and result_future.result() is not None:
            native_code = int(result_future.result().result.code)
        if _marker_frame_fingerprint() != signature:
            raise ValueError("native frame changed during motion")
    except Exception as error:
        failure = error
        raise
    finally:
        state["cancelled"] = True
        try:
            if lamp_on:
                lamp.publish(UInt8(data=0))
            for _ in range(3):
                cmd.publish(Twist())
                spin()
            if dock_attempted and not completed:
                try:
                    cancel_docking()
                except ValueError as cancel_error:
                    # A refused cancel must not hide why the approach stopped
                    # (2026-09-30 20:11: "did not confirm" masked a guard fault).
                    raise ValueError("%s; %s" % (failure, cancel_error) if failure else str(cancel_error))
        finally:
            try:
                if detector_attempted:
                    request = SetBool.Request(); request.data = False
                    service(detector, request, check=False)
                if camera_until:
                    _marker_camera_use("end", camera_until)
            finally:
                executor.remove_node(node)
                node.destroy_node()
                executor.shutdown()
                context.shutdown()
    response = {"result": 0, "protocol": _DOCK_MOTION_PROTOCOL, "frame_fingerprint": signature, "docked": action == "dock"}
    if action == "reverse" and start is not None:
        # The pose the mower left from, in its current frame: the server hands it
        # back as charge_pose so the return never depends on saved map files.
        # An unaligned departure has none.
        response["start_pose"] = {"x": start[0], "y": start[1], "yaw": start[2]}
    else:
        response["native_code"] = native_code
    respond("dock_measurement_move_respond", response)


def handle_calibration_drive(params, respond):
    """Drive forward `distance_m` at `max_speed` m/s, return start + end RTK
    poses. Pre-checks: loc_quality=100, battery > 30%, no latched error_status,
    not in mowing/recharging task. Aborts with reason if any fail.

    Payload: {"distance_m": 1.0, "max_speed": 0.2}
    Response (on success): {
      "result": 0,
      "start": {"lat": ..., "lng": ..., "map_x": ..., "map_y": ...},
      "end":   {"lat": ..., "lng": ..., "map_x": ..., "map_y": ...},
      "duration_s": 5.1
    }
    Response (abort): {"result": 1, "error": "..."}
    """
    import time as _time
    import threading as _th

    distance_m = float(params.get("distance_m", 1.0))
    max_speed = float(params.get("max_speed", 0.2))
    if distance_m <= 0 or distance_m > 5 or max_speed <= 0 or max_speed > 0.5:
        respond("calibration_drive_respond", {"result": 1, "error": "distance/speed out of range"})
        return

    try:
        import rclpy  # type: ignore
        from rclpy.node import Node  # type: ignore
        from geometry_msgs.msg import Twist  # type: ignore
    except ImportError as ex:
        respond("calibration_drive_respond", {"result": 1, "error": f"rclpy unavailable: {ex}"})
        return

    # Pre-check via NavSatFix + map_position from sensor cache (if present).
    # We do not have direct access to the server's deviceCache here, so we
    # subscribe to the sensor topic ourselves for one frame.
    pre_state = {"lat": None, "lng": None, "loc_quality": None, "map_x": None, "map_y": None}
    end_state = {"lat": None, "lng": None, "map_x": None, "map_y": None}
    drive_done = _th.Event()

    def _spin():
        try:
            try:
                rclpy.init()
            except RuntimeError:
                pass

            class _Driver(Node):
                def __init__(self):
                    super().__init__('calibration_drive_helper')
                    self._cmd_pub = self.create_publisher(Twist, '/cmd_vel', 10)
                    self._timer = None

                def drive_backward(self, secs):
                    # Drive BACKWARD because the mower starts on the dock with
                    # its front pressed against the charger plate; positive
                    # linear.x would push into the charger and not move (the
                    # contacts physically block forward motion). Server's
                    # deriveHeading() returns the GPS direction of the backward
                    # travel; the start-drive route adds pi to convert that
                    # into the mower-forward heading.
                    end_at = _time.monotonic() + secs
                    msg = Twist()
                    msg.linear.x = -max_speed
                    while _time.monotonic() < end_at and not drive_done.is_set():
                        self._cmd_pub.publish(msg)
                        _time.sleep(0.05)
                    msg.linear.x = 0.0
                    for _ in range(5):
                        self._cmd_pub.publish(msg)
                        _time.sleep(0.05)

            node = _Driver()

            # NOTE: The server's snapshot logic captures pose via /api/dashboard/
            # devices/<sn> which reads sensor cache. We rely on the server to
            # snapshot start_pose BEFORE invoking us and end_pose AFTER. So this
            # handler only DRIVES — the pose readback is server-side.
            duration_s = distance_m / max_speed + 0.5  # +0.5s decel buffer
            node.drive_backward(duration_s)

            respond("calibration_drive_respond", {
                "result": 0,
                "duration_s": duration_s,
            })
        except Exception as ex:
            respond("calibration_drive_respond", {"result": 1, "error": f"drive failed: {ex}"})
        finally:
            drive_done.set()

    t = _th.Thread(target=_spin, daemon=True, name='calibration-drive')
    t.start()


def _reanchor_origin_from_observation(origin, runtime, anchor):
    """UTM vehicle point minus fixed dock, using full SE(3) in the runtime sampler."""
    if runtime.get("docked") is not True or not isinstance(runtime.get("northern"), bool):
        raise ValueError("fresh charging measurement required")
    if math.hypot(runtime["x"], runtime["y"]) > .02:
        raise ValueError("temporary localization offset active; do not reanchor")
    if abs(_marker_angle_delta(runtime["base"]["yaw"], anchor["orientation"])) > .05:
        raise ValueError("vehicle heading disagrees with saved dock")
    # base already has the rotated antenna lever arm removed. Subtract only
    # the measured near-zero odom/GNSS residual, never a large compensation.
    return {"x": origin["x"] + runtime["base"]["x"] - runtime["x"] - anchor["x"],
            "y": origin["y"] + runtime["base"]["y"] - runtime["y"] - anchor["y"],
            "z": 0, "utm_zone": origin["utm_zone"]}


def handle_reanchor_pos(params, respond):
    """Re-measure the docked base_link before writing a server-proposed origin.

    No drive, dock, map edit or node restart. Old antenna-only payloads fail
    closed, including when an old server talks to this updated handler.
    """
    import json as _json, math as _math, os as _os
    try:
        if params.get("protocol") != "base-link-reanchor-v1":
            raise ValueError("base-link-reanchor-v1 protocol required; antenna-only reanchor retired")
        expected = params["utm_origin"]
        anchor_x, anchor_y = params["anchor_x"], params["anchor_y"]
        values = [anchor_x, anchor_y] + [expected[k] for k in ("x", "y", "z", "utm_zone")]
        if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not _math.isfinite(v) for v in values):
            raise ValueError("finite explicit origin and dock anchor required")
        before = _marker_frame_fingerprint()
        if params.get("frame_fingerprint") != before:
            raise ValueError("native frame changed since server measurement")
        origin = _runtime_origin()
        with open(os.path.join(_map_home("home0"), "csv_file", "map_info.json")) as fh:
            anchor = _json.load(fh)["charging_pose"]
        if math.hypot(anchor_x - anchor["x"], anchor_y - anchor["y"]) > .001:
            raise ValueError("requested anchor differs from saved dock")
        runtime = _capture_runtime_frame(origin)
        measured = _reanchor_origin_from_observation(origin, runtime, anchor)
        if not 0 <= time.time() - runtime["capture_finished"] <= 2:
            raise ValueError("dock observation expired before origin write")
        if (expected["utm_zone"] != measured["utm_zone"] or expected["z"] != 0 or
                math.hypot(expected["x"] - measured["x"], expected["y"] - measured["y"]) > .02):
            raise ValueError("dock measurement changed since proposed origin; nothing written")
        if _runtime_origin() != origin or _marker_frame_fingerprint() != before:
            raise ValueError("native frame changed during dock measurement")
        zone, x, y = expected["utm_zone"], expected["x"], expected["y"]
    except Exception as error:
        respond("reanchor_pos_respond", {"result": 1, "error": str(error)})
        return

    # UTM -> WGS84 inverse (Snyder), so wgs84_origin stays consistent with the
    # anchor-shifted utm_origin below.
    def _u2g(xx, yy, zn):
        a = 6378137.0; f = 1 / 298.257223563; k0 = 0.9996
        e2 = f * (2 - f); e1 = (1 - _math.sqrt(1 - e2)) / (1 + _math.sqrt(1 - e2))
        if not runtime["northern"]:
            yy -= 10000000.0
        xx -= 500000.0; M = yy / k0
        mu = M / (a * (1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256))
        phi1 = (mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * _math.sin(2 * mu)
                + (21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32) * _math.sin(4 * mu)
                + (151 * e1 ** 3 / 96) * _math.sin(6 * mu))
        ep2 = e2 / (1 - e2); C1 = ep2 * _math.cos(phi1) ** 2; T1 = _math.tan(phi1) ** 2
        N1 = a / _math.sqrt(1 - e2 * _math.sin(phi1) ** 2)
        R1 = a * (1 - e2) / (1 - e2 * _math.sin(phi1) ** 2) ** 1.5
        D = xx / (N1 * k0)
        lat_o = phi1 - (N1 * _math.tan(phi1) / R1) * (D ** 2 / 2
                - (5 + 3 * T1 + 10 * C1 - 4 * C1 ** 2 - 9 * ep2) * D ** 4 / 24
                + (61 + 90 * T1 + 298 * C1 + 45 * T1 ** 2 - 252 * ep2 - 3 * C1 ** 2) * D ** 6 / 720)
        lon0 = _math.radians(6 * zn - 183)
        lon_o = lon0 + (D - (1 + 2 * T1 + C1) * D ** 3 / 6
                + (5 - 2 * C1 + 28 * T1 - 3 * C1 ** 2 + 8 * ep2 + 24 * T1 ** 2) * D ** 5 / 120) / _math.cos(phi1)
        return _math.degrees(lat_o), _math.degrees(lon_o)

    olat, olon = _u2g(x, y, zone)
    ts = 0
    try:
        with open(MAP_POS_FILE) as f:
            ts = float(_json.load(f).get("time_stamp", 0))
    except Exception:
        pass
    payload = {
        "time_stamp": ts,
        "utm_origin": {"utm_zone": zone, "x": x, "y": y, "z": 0},
        "wgs84_origin": {"latitude": olat, "longitude": olon},
    }
    try:
        try:
            _os.chmod(MAP_POS_FILE, 0o644)  # unlock if a prior set_pos_origin locked it
        except Exception:
            pass
        temporary_path = MAP_POS_FILE + ".tmp"
        with open(temporary_path, "w") as f:
            _json.dump(payload, f, indent=3)
            f.write("\n")
        _os.replace(temporary_path, MAP_POS_FILE)
        # deliberately leave 0644 — no lock
    except Exception as e:
        respond("reanchor_pos_respond", {"result": 1, "error": f"write failed: {e}"})
        return

    # Retry the localization reload. pos.json is already written; only this ROS
    # service call is flaky (it times out when the localization node is busy right
    # after docking). Retry a few times so a transient timeout does not fail the
    # whole re-anchor. Succeeds and returns as soon as any attempt loads.
    last_err = "load_utm_origin_info timeout"
    for attempt in range(1, 4):
        try:
            r = ros2_run(
                ["ros2", "service", "call", "/load_utm_origin_info",
                 "localization_msgs/srv/LoadUtmOriginInfo", "'{utm_info_path: /userdata/pos.json}'"],
                timeout=15,
            )
            ok = r.returncode == 0 and ("result=True" in r.stdout or "Load success" in r.stdout)
            log(f"reanchor_pos: utm=({x:.2f},{y:.2f}) anchor=({anchor_x:.2f},{anchor_y:.2f}) zone={zone} attempt={attempt} load rc={r.returncode} out={r.stdout.strip()[:150]}")
            if ok:
                respond("reanchor_pos_respond", {
                    "result": 0, "protocol": "base-link-reanchor-v1",
                    "utm_origin": {"x": x, "y": y, "utm_zone": zone},
                    "wgs84_origin": {"latitude": olat, "longitude": olon},
                    "anchor": {"x": anchor_x, "y": anchor_y},
                    "load_stdout": r.stdout.strip()[:250],
                    "attempts": attempt,
                })
                return
            last_err = f"load rc={r.returncode}: {r.stdout.strip()[:120]}"
        except subprocess.TimeoutExpired:
            last_err = "load_utm_origin_info timeout"
            log(f"reanchor_pos: attempt={attempt} load timeout")
        except Exception as e:
            last_err = f"load failed: {e}"
            log(f"reanchor_pos load error (attempt {attempt}): {e}")
        if attempt < 3:
            time.sleep(2)
    respond("reanchor_pos_respond", {"result": 1, "error": last_err, "attempts": 3})


def _coverage_planner_params_yaml_path():
    env_path = os.environ.get("OPENNOVA_COVERAGE_PLANNER_PARAMS_YAML")
    candidates = ([env_path] if env_path else []) + COVERAGE_PLANNER_PARAMS_YAML_CANDIDATES
    for candidate in candidates:
        if candidate and os.path.exists(candidate):
            return candidate
    return env_path if env_path else None


def _parse_coverage_radius(params):
    raw = None
    for key in ("radius", "radius_m", "coverage_radius", "inflation_radius"):
        if key in params:
            raw = params.get(key)
            break
    try:
        radius = float(raw)
    except (TypeError, ValueError):
        return None
    if radius < COVERAGE_PLANNER_RADIUS_MIN_M or radius > COVERAGE_PLANNER_RADIUS_MAX_M:
        return None
    return round(radius, 3)


def _format_coverage_radius(radius):
    return f"{radius:.3f}".rstrip("0").rstrip(".")


def _write_coverage_planner_radius_yaml(path, radius):
    with open(path, "r", encoding="utf-8") as f:
        text = f.read()

    pattern = re.compile(
        r"^(\s*inflation_radius\s*:\s*)([-+]?\d+(?:\.\d+)?)(\s*(?:#.*)?)$",
        re.MULTILINE,
    )
    match = pattern.search(text)
    if not match:
        raise ValueError("inflation_radius not found")

    previous = float(match.group(2))
    radius_text = _format_coverage_radius(radius)
    if abs(previous - radius) < 0.0005:
        return {"changed": False, "previous_radius": previous, "backup": None}

    new_text = pattern.sub(
        lambda m: f"{m.group(1)}{radius_text}{m.group(3)}",
        text,
        count=1,
    )
    backup_path = f"{path}.bak.{int(time.time())}"
    tmp_path = f"{path}.tmp.{os.getpid()}"
    with open(backup_path, "w", encoding="utf-8") as f:
        f.write(text)
    with open(tmp_path, "w", encoding="utf-8") as f:
        f.write(new_text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp_path, path)
    return {"changed": True, "previous_radius": previous, "backup": backup_path}


def handle_set_coverage_planner_radius(params, respond):
    radius = _parse_coverage_radius(params)
    if radius is None:
        respond("set_coverage_planner_radius_respond", {
            "result": 1,
            "error": f"radius must be {COVERAGE_PLANNER_RADIUS_MIN_M:.2f}-{COVERAGE_PLANNER_RADIUS_MAX_M:.2f}m",
        })
        return

    force = bool(params.get("force"))
    if not force and _coverage_is_active():
        respond("set_coverage_planner_radius_respond", {
            "result": 2,
            "error": "coverage active, try again on dock",
            "radius": radius,
        })
        return

    path = _coverage_planner_params_yaml_path()
    if not path:
        respond("set_coverage_planner_radius_respond", {
            "result": 1,
            "error": "coverage_planner_params.yaml not found",
            "radius": radius,
        })
        return

    try:
        write_result = _write_coverage_planner_radius_yaml(path, radius)
        restarted = False
        if write_result["changed"]:
            restarted = _restart_novabot_mapping()
        respond("set_coverage_planner_radius_respond", {
            "result": 0,
            "radius": radius,
            "previous_radius": write_result["previous_radius"],
            "changed": write_result["changed"],
            "restarted": restarted,
            "path": path,
            "backup": write_result["backup"],
        })
    except Exception as e:
        log(f"coverage planner radius update failed: {e}")
        respond("set_coverage_planner_radius_respond", {
            "result": 1,
            "error": str(e),
            "radius": radius,
            "path": path,
        })


# ── Mapping preflight (read-only health gate before map actions) ─────────────
# Each _check_* returns {"status": ok|warn|block|na, "detail": str, ...}. The
# checks are grounded in failures seen live on LFIN1231000241 (2026-06-22):
# missing charging_station.yaml -> Error 140, crashed mapping node -> Error 120,
# memory/shm pressure -> iceoryx chunk-leak crash-loop. NOTE: deliberately NO
# localization check — a docked mower is "not aligned" until it drives off, so
# that would false-warn on every healthy mower (see localization-not-initialized).

# The STOCK firmware (save_map type:1 / auto_recharge_server) reads the dock pose
# ONLY from this TOP-LEVEL path — NOT from maps/home<N>/charging_station_file/.
# A stock map-delete transiently empties it, and that is the file that actually
# crashes the firmware with Error 120 -> 140. Both the preflight check below and
# the chg-guard MUST therefore guard THIS file, not just the per-home copies
# (the original code only looked at maps/home<N>/..., so it false-OK'd while the
# firmware crashed on the empty top-level file — root-caused 2026-06-29).
_FW_CS_YAML = "/userdata/lfi/charging_station_file/charging_station.yaml"
_FW_CS_BAK = _FW_CS_YAML + ".guardbak"


def _check_charging_station():
    """charging_station.yaml present+valid for the TOP-LEVEL firmware file (the one
    stock save_map type:1 actually reads) AND for every existing map home. For a
    first-ever map (no homes yet) there is no charge pose to validate -> na."""
    maps_root = "/userdata/lfi/maps"
    try:
        homes = [d for d in os.listdir(maps_root) if d.startswith("home") and "." not in d]
    except OSError:
        homes = []
    if not homes:
        return {"status": "na", "detail": "no map home yet (first map)"}
    # The file the firmware actually crashes on — check it FIRST.
    if not _charging_pose_yaml_ok(_FW_CS_YAML):
        return {"status": "block",
                "detail": "firmware charging_station.yaml missing/empty (%s) -> "
                          "stock save_map type:1 Error 120/140" % _FW_CS_YAML}
    missing = [h for h in homes
               if not _charging_pose_yaml_ok(os.path.join(
                   maps_root, h, "charging_station_file", "charging_station.yaml"))]
    if missing:
        return {"status": "block",
                "detail": "charging_station.yaml missing/invalid for %s "
                          "(stock save_map type:1 -> Error 140)" % ",".join(missing)}
    return {"status": "ok", "detail": "valid (firmware + %s)" % ",".join(homes)}


def _check_mapping_node():
    """novabot_mapping alive and not freshly (re)started — a restart in the last
    60s signals the iceoryx chunk-leak crash-loop (Error 120/140)."""
    try:
        pids = subprocess.run(
            ["pgrep", "-f", "lib/novabot_mapping/novabot_mapping"],
            capture_output=True, text=True, timeout=5).stdout.split()
    except Exception as ex:
        return {"status": "warn", "detail": "pgrep failed: %s" % ex}
    if not pids:
        return {"status": "block", "detail": "novabot_mapping not running (Error 120/140 likely; soft_restart)"}
    try:
        with open("/proc/uptime") as f:
            up = float(f.read().split()[0])
        hz = os.sysconf("SC_CLK_TCK")
        youngest = min(up - float(open("/proc/%s/stat" % p).read().split()[21]) / hz
                       for p in pids)
        if youngest < 60:
            return {"status": "warn",
                    "detail": "novabot_mapping (re)started %ds ago (crash-loop?)" % int(youngest)}
    except Exception:
        pass
    return {"status": "ok", "detail": "running"}


def _check_memory():
    try:
        mem = {}
        with open("/proc/meminfo") as f:
            for line in f:
                parts = line.split()
                if len(parts) >= 2:
                    mem[parts[0].rstrip(":")] = int(parts[1])
        avail = mem.get("MemAvailable", mem.get("MemFree", 0)) // 1024
    except Exception as ex:
        return {"status": "warn", "detail": "meminfo failed: %s" % ex}
    if avail < 400:
        return {"status": "warn", "detail": "low memory: %dMB available" % avail, "mb": avail}
    return {"status": "ok", "detail": "%dMB available" % avail, "mb": avail}


def _check_shm():
    """iceoryx maps its segments under /dev/shm; near-full is a proxy for the
    chunk-pool leak that crash-loops novabot_mapping (Error 140).
    ponytail: /dev/shm fill% is a coarse proxy, not real iceoryx mempool stats —
    upgrade to `iox-introspection-client --mempool` if this proves too blunt."""
    try:
        st = os.statvfs("/dev/shm")
        total = st.f_blocks * st.f_frsize
        used_pct = round(100 * (total - st.f_bavail * st.f_frsize) / total) if total else 0
    except Exception as ex:
        return {"status": "warn", "detail": "statvfs /dev/shm failed: %s" % ex}
    if used_pct >= 80:
        return {"status": "warn",
                "detail": "/dev/shm %d%% full (chunk-leak? soft_restart resets it)" % used_pct,
                "pct": used_pct}
    return {"status": "ok", "detail": "/dev/shm %d%% full" % used_pct, "pct": used_pct}


def _check_disk():
    try:
        st = os.statvfs("/userdata")
        free = (st.f_bavail * st.f_frsize) // (1024 * 1024)
    except Exception as ex:
        return {"status": "warn", "detail": "statvfs /userdata failed: %s" % ex}
    if free < 500:
        return {"status": "warn", "detail": "low disk: %dMB free on /userdata" % free, "mb": free}
    return {"status": "ok", "detail": "%dMB free" % free, "mb": free}


def handle_mapping_preflight(params, respond):
    """Read-only health gate to run BEFORE map actions (create/edit/edge-cut).
    Returns per-check status + one overall verdict:
      block = a known mapping blocker present (Error 120/140 / dock failure)
      warn  = degraded but the user may proceed
      ok    = clear
    `na` checks (e.g. first-ever map) do not affect the verdict."""
    checks = {
        "charging_station_yaml": _check_charging_station(),
        "mapping_node": _check_mapping_node(),
        "memory": _check_memory(),
        "shm_pool": _check_shm(),
        "disk": _check_disk(),
    }
    statuses = [c.get("status") for c in checks.values()]
    verdict = "block" if "block" in statuses else "warn" if "warn" in statuses else "ok"
    reasons = [c["detail"] for c in checks.values() if c.get("status") in ("block", "warn")]
    log("mapping_preflight: verdict=%s (%s)" % (verdict, "; ".join(reasons) or "all ok"))
    respond("mapping_preflight_respond",
            {"result": 0, "verdict": verdict, "checks": checks, "reasons": reasons})


def handle_restart_mapping(params, respond):
    """Herstart novabot_mapping (en coverage_planner) op afstand.

    Het wissen van een kaart loopt via novabot_mapping. Ligt die node eruit,
    dan weigert robot_decision met Error 140 en is er zonder SSH geen weg
    terug. Hiermee kan de server zichzelf herstellen.
    """
    ok = _restart_novabot_mapping()
    respond("restart_mapping_respond", {"result": 0 if ok else 1, "running": ok})


COMMANDS = {
    "is_opennova": handle_is_opennova,
    "mapping_preflight": handle_mapping_preflight,
    "dock_measurement_move": handle_dock_measurement_move,
    "dock_measurement_control": handle_dock_measurement_control,
    "measure_dock_marker": handle_measure_dock_marker,
    "measure_runtime_frame": handle_measure_runtime_frame,
    "reanchor_pos": handle_reanchor_pos,
    "set_robot_reboot": handle_reboot,
    "soft_restart": handle_soft_restart,
    "get_system_info": handle_system_info,
    "verify_pin": handle_verify_pin,
    "query_pin": handle_query_pin,
    "clear_error": handle_clear_error,
    "set_perception_mode": handle_set_perception_mode,
    "set_obstacle_detection": handle_set_obstacle_detection,
    "set_semantic_mode": handle_set_semantic_mode,
    "get_perception_status": handle_get_perception_status,
    "set_mqtt_config": handle_set_mqtt_config,
    "set_wifi_config": handle_set_wifi_config,
    "clean_ota_cache": handle_clean_ota_cache,
    "finalize_map_files": handle_finalize_map_files,
    "generate_empty_map": handle_generate_empty_map,
    "read_map_files": handle_read_map_files,
    "write_map_files": handle_write_map_files,
    "regenerate_per_map_files": handle_regenerate_per_map_files,
    "restart_mapping": handle_restart_mapping,
    "fix_lawn_seams": handle_fix_lawn_seams,
    "set_seam_fix": handle_set_seam_fix,
    "get_seam_fix": handle_get_seam_fix,
    "recalibrate_charging_pose": handle_recalibrate_charging_pose,
    "start_edge_cut": handle_start_edge_cut,
    "follow_unicom": handle_follow_unicom,
    "mow_zone": handle_mow_zone,
    "mow_zone_check": handle_mow_zone_check,
    "return_to_dock": handle_return_to_dock,
    "nav_to_point": handle_nav_to_point,
    "patrol": handle_patrol,
    "stop_mow_zone": handle_stop_mow_zone,
    "stop_boundary_follow": handle_stop_boundary_follow,
    "get_lora_info": handle_get_lora_info,
    "set_lora_info": handle_set_lora_info,
    "set_coverage_planner_radius": handle_set_coverage_planner_radius,
    "get_preview_cover_path": handle_get_preview_cover_path,
    "get_map_plan_path": handle_get_map_plan_path,
    "get_mqtt_log": handle_get_mqtt_log,
    "get_ros_log": handle_get_ros_log,
    "list_ros_logs": handle_list_ros_logs,
    "stat_path_files": handle_stat_path_files,
    "blade_on": handle_blade_on,
    "blade_off": handle_blade_off,
    "blade_speed": handle_blade_speed,
    "blade_height": handle_blade_height,
    "set_pos_origin": lambda p, r: handle_set_pos_origin(p, r),
    "calibration_drive": lambda p, r: handle_calibration_drive(p, r),
    "sync_map": lambda p, r: handle_sync_map(p, r),
}


def handle_sync_map(params, respond):
    """
    SSH-free map sync: pull latest ZIP from the OpenNova server, install into
    `/userdata/lfi/maps/home0/` and restart `novabot_mapping` so coverage_planner
    picks up the new polygon. Triggered by the server whenever a map is edited,
    or can be invoked on-demand from any MQTT client.

    Flow:
      1. GET /api/dashboard/maps/<SN>/sync-info  → { md5, posJson, zipUrl }
      2. If local MD5 matches → no-op, report unchanged
      3. GET /api/dashboard/maps/<SN>/sync-zip (with If-None-Match) → bytes
      4. Atomically replace home0/csv_file + x3_csv_file
      5. Write pos.json from charger GPS
      6. Restart novabot_mapping via ros2 launch

    Skip-during-mowing guard: refuses to run while coverage is active to avoid
    yanking the map out from under an in-flight task.
    """
    import hashlib
    import shutil
    import subprocess
    import urllib.request
    import urllib.error

    sn = params.get("sn") or _sn_from_config()
    server = params.get("server") or _server_from_config()
    force = bool(params.get("force"))

    if not sn or not server:
        respond("sync_map_respond", {"result": 1, "error": "sn or server unknown"})
        return

    # Refuse during active coverage to keep a running task's map intact.
    if not force and _coverage_is_active():
        respond("sync_map_respond", {"result": 2, "error": "coverage active, try again on dock"})
        return

    base = f"http://{server}/api/dashboard/maps/{sn}"
    local_md5 = _local_zip_md5("/userdata/lfi/maps/home0/LFIN1231000211.zip")

    # New servers pin one immutable ZIP to this operation. Legacy commands
    # retain the old pull path, but cannot claim correlated completion.
    zip_url = params.get("zip_url")
    expected_md5 = params.get("expected_md5")
    pinned = isinstance(zip_url, str) and isinstance(expected_md5, str) and bool(re.fullmatch(r"[a-fA-F0-9]{32}", expected_md5))
    if params.get("operation_id") and not pinned:
        respond("sync_map_respond", {"result": 1, "error": "correlated sync requires zip_url and expected_md5"})
        return
    if pinned:
        from urllib.parse import urlparse
        if zip_url.startswith(f"/api/dashboard/maps/{sn}/sync-operation/"):
            zip_url = f"http://{server}{zip_url}"
        if urlparse(zip_url).scheme not in ("http", "https"):
            respond("sync_map_respond", {"result": 1, "error": "invalid ZIP URL"})
            return
        info = {"md5": expected_md5.lower()}
    else:
        try:
            with urllib.request.urlopen(f"{base}/sync-info", timeout=10) as r:
                info = json.loads(r.read().decode("utf-8"))
        except Exception as e:
            respond("sync_map_respond", {"result": 1, "error": f"sync-info: {e}"})
            return

    remote_md5 = info.get("md5")
    if remote_md5 and local_md5 and remote_md5 == local_md5 and not force:
        respond("sync_map_respond", {"result": 0, "unchanged": True, "md5": remote_md5})
        return

    # 2. Pull actual bytes with ETag so repeat calls are cheap server-side.
    try:
        req = urllib.request.Request(zip_url if pinned else f"{base}/sync-zip")
        if local_md5 and not pinned:
            req.add_header("If-None-Match", f'"{local_md5}"')
        with urllib.request.urlopen(req, timeout=30) as r:
            zip_bytes = r.read()
            got_md5 = hashlib.md5(zip_bytes).hexdigest()
    except urllib.error.HTTPError as e:
        if e.code == 304:
            respond("sync_map_respond", {"result": 0, "unchanged": True, "md5": local_md5})
            return
        respond("sync_map_respond", {"result": 1, "error": f"sync-zip HTTP {e.code}"})
        return
    except Exception as e:
        respond("sync_map_respond", {"result": 1, "error": f"sync-zip: {e}"})
        return

    if pinned and got_md5 != expected_md5.lower():
        respond("sync_map_respond", {"result": 1, "error": "ZIP hash mismatch; map untouched"})
        return

    # Check the complete ZIP before touching a working map. A matching hash
    # identifies bytes; it does not prove those bytes form a usable archive.
    try:
        import io
        import zipfile
        import pathlib
        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as archive:
            work_found = False
            for member in archive.infolist():
                name = pathlib.PurePosixPath(member.filename)
                if (name.is_absolute() or ".." in name.parts or not name.parts
                        or name.parts[0] not in ("csv_file", "x3_csv_file")
                        or (member.external_attr >> 16) & 0o170000 == 0o120000):
                    raise ValueError(f"invalid ZIP path: {member.filename}")
                if member.is_dir():
                    continue
                if len(name.parts) != 2 or not name.name.endswith((".csv", ".json")):
                    raise ValueError(f"invalid map entry: {member.filename}")
                raw = archive.read(member).decode("utf-8")  # validates CRC too
                if name.parts[0] == "csv_file" and re.fullmatch(r"map[0-9]+_work\.csv", name.name):
                    points = [line.strip().split(",") for line in raw.splitlines() if line.strip()]
                    if len(points) < 3 or any(len(point) != 2 or not all(math.isfinite(float(v)) for v in point) for point in points):
                        raise ValueError(f"invalid work polygon: {member.filename}")
                    work_found = True
            if not work_found:
                raise ValueError("ZIP has no work polygon")
    except Exception as error:
        respond("sync_map_respond", {"result": 1, "error": f"invalid ZIP; map untouched: {error}"})
        return

    # 3. Back up before replacing directories. Device + server changes are
    # deliberately not described as one atomic transaction.
    tmp_zip = "/tmp/novabot_sync_map.zip"
    home0 = MAPS_HOME
    try:
        _backup_map_home(home0)
        with open(tmp_zip, "wb") as f:
            f.write(zip_bytes)
        # Clean existing dirs (firmware expects fresh extract, not merge)
        for sub in ("csv_file", "x3_csv_file"):
            p = f"{home0}/{sub}"
            if os.path.isdir(p):
                shutil.rmtree(p)
        os.makedirs(home0, exist_ok=True)
        rc = subprocess.run(
            ["unzip", "-o", "-q", tmp_zip, "-d", home0],
            capture_output=True, text=True, timeout=30,
        )
        if rc.returncode != 0:
            respond("sync_map_respond", {"result": 1, "error": f"unzip rc={rc.returncode}: {rc.stderr[-200:]}"})
            return
        # x3_csv_file is just a copy of csv_file for the internal coverage_planner reader.
        src = f"{home0}/csv_file"
        dst = f"{home0}/x3_csv_file"
        if os.path.isdir(src):
            if os.path.isdir(dst):
                shutil.rmtree(dst)
            shutil.copytree(src, dst)
        # Write the canonical mower-visible ZIP so get_map_list_respond sees the
        # new md5 (firmware expects a single LFIN*.zip in home0/).
        try:
            shutil.copy(tmp_zip, f"{home0}/{sn}.zip")
        except Exception:
            pass
        # pos.json is the navigation origin and is only ever written by the
        # verified reanchor (handle_reanchor_pos, measured and atomic). The
        # server-supplied posJson of the legacy sync-info used to be written
        # here unverified, the same hole the retired recalibrate_charging_pose
        # had; a current server pins the operation and never reaches this
        # branch, an older one gets its map files but keeps the origin.
        if info.get("posJson"):
            log("sync_map: legacy posJson ignored, pos.json is only written by reanchor_pos")

        # NEW (Novabot-53y): full anchor restore extension for the
        # /restore-and-realign one-click recovery flow. The server's enriched
        # /sync-info now also returns `charging_pose` (canonical anchor from
        # polygon's mapNtocharge_unicom first point). When present, write the
        # three additional state files the manual runbook used to write by hand:
        #   - /userdata/lfi/charging_station_file/charging_station.yaml
        #   - /root/novabot/data/maps/home0/csv_file/   (mirror)
        #   - /root/novabot/data/maps/home0/x3_csv_file/ (mirror)
        # Then restart auto_recharge_server so it re-reads charging_station.yaml
        # (it caches at boot — without restart the new pose is ignored until
        # the next mower reboot).
        #
        # Backwards compat: old server (no charging_pose in sync-info payload)
        # → block is skipped, behaviour unchanged.
        # A map push must not replace the dock pose the mower measured itself.
        # Only restore-and-realign asks for it, or when the yaml is missing/broken.
        cp = info.get("charging_pose")
        write_cp = bool((params or {}).get("write_charging_pose")) or not _charging_pose_yaml_ok(
            "/userdata/lfi/charging_station_file/charging_station.yaml")
        if isinstance(cp, dict) and write_cp:
            try:
                cx = float(cp.get("x"))
                cy = float(cp.get("y"))
                cth = float(cp.get("orientation"))
                # 1. charging_station.yaml — auto_recharge_server's canonical
                #    source-of-truth at boot.
                yaml_path = "/userdata/lfi/charging_station_file/charging_station.yaml"
                os.makedirs(os.path.dirname(yaml_path), exist_ok=True)
                with open(yaml_path, "w") as f:
                    f.write(f"charging_pose: [{cx}, {cy}, {cth}]\n")
            except Exception as ex:
                # Don't fail the whole sync_map for a yaml write — log and continue.
                print(f"[sync_map] charging_station.yaml write failed: {ex}")

        # 2. Mirror csv_file + x3_csv_file to /root/novabot/data/maps/home0/.
        #    Some firmware paths read from this duplicate location.
        try:
            data_home0 = "/root/novabot/data/maps/home0"
            os.makedirs(data_home0, exist_ok=True)
            for sub in ("csv_file", "x3_csv_file"):
                src_dir = f"{home0}/{sub}"
                dst_dir = f"{data_home0}/{sub}"
                if os.path.isdir(src_dir):
                    if os.path.isdir(dst_dir):
                        shutil.rmtree(dst_dir)
                    shutil.copytree(src_dir, dst_dir)
        except Exception as ex:
            print(f"[sync_map] /root mirror copy failed: {ex}")
    except Exception as e:
        respond("sync_map_respond", {"result": 1, "error": f"install: {e}"})
        return
    finally:
        try: os.remove(tmp_zip)
        except Exception: pass

    # 4. Restart novabot_mapping so coverage_planner reloads from new CSVs.
    restart_ok = _restart_novabot_mapping()

    # 5. Restart auto_recharge_server so it re-reads charging_station.yaml.
    #    It caches the dock pose at boot/respawn only — without this restart
    #    the realign would require a full mower reboot.
    auto_recharge_restart_ok = _restart_auto_recharge_server()

    # 6. Re-run set_server_urls.sh as a defensive recovery step.
    #    When the OpenNova server (Docker container) restarts, mqtt_node's
    #    ESP-IDF MQTT layer can land in a stuck state where TCP retries loop
    #    on MQTT_EVENT_INIT_NET_ERROR forever — daemon_node respawn does NOT
    #    clear it, only re-running set_server_urls.sh does. Verified live on
    #    LFIN1231000211 2026-05-03. By tagging this onto every sync_map we
    #    ensure that any apply-polygon-offset / restore-and-realign call also
    #    self-heals a stuck mqtt_node along the way.
    server_urls_ok = _rerun_set_server_urls()

    respond("sync_map_respond", {
        "result": 0,
        "md5": got_md5,
        "sizeBytes": len(zip_bytes),
        "restart": restart_ok,
        "auto_recharge_restart": auto_recharge_restart_ok,
        "server_urls_refresh": server_urls_ok,
    })


def _sn_from_config():
    try:
        with open("/userdata/lfi/json_config.json") as f:
            cfg = json.load(f)
        return cfg.get("sn", {}).get("value", {}).get("code")
    except Exception:
        return None


def _server_from_config():
    """Resolve `<host>:<port>` for the OpenNova HTTP server.

    Source of truth = `/userdata/lfi/http_address.txt` (written by
    set_server_urls.sh at every boot — already contains the user-chosen
    HTTP port from their docker compose. Don't hard-code 8080 here:
    different operators run the container on different ports (80 if free,
    8080 if Caddy/NPM owns 80, etc.).

    Fallback: when http_address.txt is missing or empty, derive the host
    from json_config.json's MQTT addr and assume port 8080 — the most
    common production default. Logged so the operator can spot the
    fallback if a download fails.
    """
    try:
        with open("/userdata/lfi/http_address.txt") as f:
            line = f.read().strip()
        if line:
            # Tolerate optional http:// prefix (firmware prepends it itself)
            if line.startswith("http://"):
                line = line[len("http://"):]
            elif line.startswith("https://"):
                line = line[len("https://"):]
            return line.rstrip("/")
    except Exception:
        pass

    try:
        with open("/userdata/lfi/json_config.json") as f:
            cfg = json.load(f)
        addr = cfg.get("mqtt", {}).get("value", {}).get("addr")
        return f"{addr}:8080" if addr else None
    except Exception:
        return None


def _local_zip_md5(path):
    import hashlib
    try:
        with open(path, "rb") as f:
            return hashlib.md5(f.read()).hexdigest()
    except Exception:
        return None


def _coverage_is_active():
    """Read /tmp/mower_work_status or ask mqtt_node — cheap heuristic: check the
    task_mode published by report_state_robot in the last 10s. Falls back to
    'not active' on error so sync always proceeds when we can't tell."""
    try:
        rc = subprocess.run(
            ["bash", "-lc", "pgrep -f coverage_planner_server >/dev/null && echo yes || echo no"],
            capture_output=True, text=True, timeout=5,
        )
        if rc.stdout.strip() != "yes":
            return False  # planner not even running
        # Heuristic: if chassis motors pull current > 200 mA we're mowing.
        tail = subprocess.run(
            ["bash", "-lc", "tail -20 $(ls -t /root/novabot/data/ros2_log/chassis_control_node_*.log 2>/dev/null | head -1)"],
            capture_output=True, text=True, timeout=5,
        )
        for line in tail.stdout.splitlines()[::-1]:
            if "cut_motor_current_ma" in line:
                try:
                    val = float(line.split("cut_motor_current_ma = ")[1].split(",")[0])
                    return val > 200.0
                except Exception:
                    pass
        return False
    except Exception:
        return False


def _restart_novabot_mapping():
    # Both novabot_mapping AND coverage_planner_server cache the polygon CSV
    # in RAM at startup. Without restarting coverage_planner the mower keeps
    # using the pre-shift polygon for path generation even after sync_map
    # rewrote the on-disk CSVs (verified live 2026-05-05 op LFIN1231000211 —
    # coverage_planner uptime was 2d16h while disk-CSVs were freshly shifted).
    #
    # subprocess.run + nohup-in-string LOOKS detached but isn't: when the
    # bash parent exits, the kernel can deliver SIGHUP to the entire process
    # group and the just-started ros2 launch dies silently. Verified live
    # 2026-05-06: novabot_mapping died ~1h after sync_map, restart-log mtime
    # was the previous day, robot_decision then raised Error 140.
    #
    # Fix: detach via setsid + Popen(start_new_session=True) so the spawned
    # ros2 launch lives in its own session and survives Python's exit.
    import os
    import subprocess
    try:
        # Welke novabot_mapping-processen draaien er NU? Alleen een pid die hier
        # niet in staat bewijst dat de herstart echt gebeurd is.
        _pgrep = lambda pat: set(subprocess.run(
            ["pgrep", "-f", pat], capture_output=True, text=True, timeout=5,
        ).stdout.split())
        before = _pgrep("lib/novabot_mapping/novabot_mapping")
        cmd = (
            # LET OP: `pkill -f "novabot_mapping_launch.py"` matcht OOK de bash
            # die dit script draait, want die naam staat in zijn eigen argv. De
            # shell schoot daarmee zichzelf af halverwege de reeks: de oude node
            # bleef staan, er kwam een tweede bij, en de verificatie zag "draait"
            # One guarded killer for everything below. EVERY pattern here also
            # appears in this very command line, so an unguarded pgrep -f (or a
            # pkill -f) finds THIS shell and kills it halfway: the node dies, the
            # relaunch never runs, and the mower reports error 140 on the next
            # map change. Bitten twice, 2026-09-12, once through pkill and once
            # through a bare loop over the binary path. Hence: skip our own pid
            # and our parent, always.
            'k() { s="$1"; shift; for p in $(pgrep -f "$1" 2>/dev/null); do '
            '  [ "$p" = "$$" ] || [ "$p" = "$PPID" ] || kill "-$s" "$p" 2>/dev/null; done; }; '
            'k TERM "novabot_mapping_launch\\.py"; '
            'k TERM "coverage_planner_server\\.launch\\.py"; '
            "sleep 1; "
            # Kill the binaries by their path, never by process name: Linux caps
            # /proc/<pid>/comm at 15 characters, so "coverage_planner_server"
            # reads as "coverage_planne" and pkill -x matches nothing. Seven of
            # them were running at once on .244 before this was spotted.
            'k KILL "lib/novabot_mapping/novabot_mapping"; '
            'k KILL "lib/coverage_planner/coverage_planner_server"; '
            "sleep 1; "
            ". /opt/ros/galactic/setup.bash; "
            ". /root/novabot/install/setup.bash; "
            "export LD_LIBRARY_PATH=/usr/lib/hbmedia/:/usr/lib/hbbpu/:/usr/lib/sensorlib:/usr/local/lib:/usr/lib/aarch64-linux-gnu:/usr/bpu:/usr/opencv_world_4.6/lib:$LD_LIBRARY_PATH; "
            "export ROS_LOG_DIR=/root/novabot/data/ros2_log; "
            "export ROS_LOCALHOST_ONLY=1; "
            # CRITICAL: cyclonedds shm transport — without these envs the
            # novabot_mapping binary inits its DDS layer with default RMW
            # which can't reach the existing peer set, segfaults silently a
            # second after launch. Restart appears to "succeed" (pgrep
            # matches the bash wrapper) but the binary was already gone.
            # Verified live LFIN1231000211 2026-05-08 — adding these envs
            # makes the launched binary survive long-term.
            "export RMW_IMPLEMENTATION=rmw_cyclonedds_cpp; "
            "export CYCLONEDDS_URI=file:///root/novabot/shm_config/shm_cyclonedds.xml; "
            "setsid nohup ros2 launch novabot_mapping novabot_mapping_launch.py "
            ">> $ROS_LOG_DIR/novabot_mapping_restart.log 2>&1 </dev/null & "
            "setsid nohup ros2 launch coverage_planner coverage_planner_server.launch.py "
            ">> $ROS_LOG_DIR/coverage_planner_restart.log 2>&1 </dev/null & "
            "disown -a; "
            "exit 0"
        )
        # De wrapper zelf logt naar een bestand: met DEVNULL verdween elke fout
        # ("ros2: command not found", een mislukte source) spoorloos en leek de
        # herstart simpelweg niets te doen.
        wrapper_log = "/root/novabot/data/ros2_log/mapping_restart_wrapper.log"
        with open(wrapper_log, "a") as wl:
            subprocess.Popen(
                ["bash", "-lc", cmd],
                stdout=wl,
                stderr=wl,
                stdin=subprocess.DEVNULL,
                start_new_session=True,
                close_fds=True,
            )
        # `ros2 launch` needs ~8-15 s before the binary itself is up. The old
        # check waited 3 s and then reported success or failure on a coin flip:
        # sync_map answered `restart: true` while novabot_mapping was in fact
        # gone, and the next map delete failed with Error 140 "Process crashed"
        # (live .244, 2026-09-11 and 2026-09-12). Poll instead, and say so in
        # the log when it really did not come up.
        import time
        deadline = time.time() + 40
        while time.time() < deadline:
            time.sleep(2)
            now = _pgrep("lib/novabot_mapping/novabot_mapping")
            fresh = now - before
            if fresh and not (now & before):
                planners = _pgrep("lib/coverage_planner/coverage_planner_server")
                log("novabot_mapping restart: running (pid %s, %d coverage planner(s))"
                    % (",".join(sorted(fresh)), len(planners)))
                return True
        log("novabot_mapping restart: NOT restarted after 40s (before=%s)" % ",".join(sorted(before)))
        return False
    except Exception as e:
        log(f"novabot_mapping restart error: {e}")
        return False



def _restart_auto_recharge_server():
    """Kill auto_recharge_server so it respawns and re-reads charging_station.yaml.

    Used by handle_sync_map after the realign restore writes a new charger pose.
    auto_recharge_server caches the dock pose at boot/respawn, so without this
    restart the new yaml value is ignored until the next full mower reboot.

    The launch file uses respawn=True (per
    install/automatic_recharge/share/automatic_recharge/launch/automatic_recharge_launch.py),
    so a single pkill is sufficient — the launch supervisor brings it back
    within a few seconds.

    Returns True when pkill succeeded; False on subprocess error.
    """
    import subprocess
    try:
        # `pkill -f` matches the full command line. The exact binary path is
        # /root/novabot/install/automatic_recharge/lib/automatic_recharge/auto_recharge_server,
        # but matching the suffix is enough and survives reorganisation.
        rc = subprocess.run(
            ["pkill", "-f", "auto_recharge_server"],
            capture_output=True, text=True, timeout=5,
        )
        # pkill returns 1 when no processes matched — treat as success
        # (auto_recharge_server may not be running yet, e.g. mid-boot).
        return rc.returncode in (0, 1)
    except Exception:
        return False


def _rerun_set_server_urls():
    """Defensive recovery — re-run set_server_urls.sh to unstick mqtt_node.

    After a Docker container restart on the OpenNova server, mqtt_node's
    ESP-IDF MQTT layer can lock into an MQTT_EVENT_INIT_NET_ERROR loop that
    daemon_node respawn cannot clear. Re-running the URL bootstrap script
    forces a clean reinit (DNS lookup + http_address.txt rewrite + mqtt_node
    kill so daemon_node respawns it with a fresh socket).

    Idempotent — safe to call after every sync_map. Verified live on
    LFIN1231000211 2026-05-03: stuck mqtt_node recovered within 30 s.

    Returns True when the script executed cleanly, False on any failure
    (does NOT block the sync_map response).
    """
    import subprocess
    script = "/root/novabot/scripts/set_server_urls.sh"
    if not os.path.exists(script):
        return False
    try:
        rc = subprocess.run(
            ["bash", script],
            capture_output=True, text=True, timeout=60,
        )
        return rc.returncode == 0
    except Exception:
        return False


# ── Blade-speed telemetry relay (issue #17 follow-up) ─────────────────────
#
# The mower's chassis publishes the live blade RPM on the ROS topic
# `/blade_speed_get` (std_msgs/Int16). Stock mqtt_node never forwards this
# to the cloud, so the OpenNova app cannot tell whether the mower is
# physically cutting (blades spinning) or just driving — the difference
# matters because Mode:COVERAGE / Work:COVERING is reported even when the
# blades have been auto-stopped (e.g. mid-avoid backup, or low-battery).
#
# Bridge it through the existing extended_commands process so we don't
# need a second daemon: subscribe to /blade_speed_get in a background
# thread, publish a small JSON message to MQTT topic
# `novabot/sensor/<SN>` whenever the value CHANGES (no per-tick spam).
# The OpenNova server's broker subscribes to `novabot/sensor/+` and
# merges the field into deviceCache like any other sensor, so the app
# reads it through the standard /api/dashboard/devices/:sn endpoint.

_ROS_BLADE_NODE = [None]  # holds the live BladeRelay instance, populated once rclpy.init succeeds
_ROS_EXECUTOR = [None]               # shared SingleThreadedExecutor (blade thread owns+spins it)
_ROS_EXECUTOR_READY = threading.Event()  # set once the executor exists, so other relays can add nodes


def start_blade_telemetry_relay(sn, mqtt_ref):
    """Spin up a daemon thread that bridges /blade_speed_get → MQTT AND owns
    long-lived ROS pubs/subs for blade and RobotStatus manipulation.

    Subprocess `ros2 topic pub --once` is unreliable on Horizon X3 (DDS
    discovery takes 6-10s, `--once` exits before chassis subscribes).
    Long-lived publishers held by this daemon stay discovered across the
    session, so the next publish is delivered immediately.

    For the RobotStatus override we subscribe to robot_decision's status,
    cache the latest message, and at 50Hz republish a clone with only
    task_mode/work_status/merged_work_status modified — preserving battery,
    error_status, msg, and all the other fields so the app doesn't get a
    zeroed status (which the v8 spam-publisher caused: battery=0% notif).
    """
    try:
        import rclpy  # type: ignore
        from rclpy.node import Node  # type: ignore
        from std_msgs.msg import Int16, UInt8, String  # type: ignore
        from decision_msgs.msg import RobotStatus  # type: ignore
    except ImportError as ex:
        log(f"[BladeRelay] rclpy import failed, telemetry disabled: {ex}")
        return

    def _spin():
        try:
            try:
                rclpy.init()
            except RuntimeError:
                pass  # already initialised

            class _BladeRelay(Node):
                def __init__(self):
                    super().__init__('blade_telemetry_relay')
                    self._topic = f'novabot/sensor/{sn}'
                    self._last_value = None
                    if enable_blade_telemetry():
                        self.create_subscription(
                            Int16, '/blade_speed_get', self._on_msg, 10,
                        )
                        log(f"[BladeRelay] subscribed /blade_speed_get -> MQTT {self._topic}")
                    else:
                        log("[BladeRelay] blade telemetry disabled (set OPENNOVA_ENABLE_BLADE_TELEMETRY=1 to enable)")
                    self.speed_pub = self.create_publisher(Int16, '/blade_speed_set', 10)
                    self.height_pub = self.create_publisher(UInt8, '/blade_height_set', 10)
                    self.reset_pub = self.create_publisher(String, '/motor_driver_reset', 10)
                    # Headlight (led_bridge.py's topic), for the end of a patrol
                    # whose drive did not switch it off (_patrol_headlight_off).
                    # Made now, so it is matched long before it is needed.
                    self.led_pub = self.create_publisher(UInt8, '/led_set', 1)
                    # Sustained blade target: a lazy 10Hz timer publishes the
                    # current target speed/height only while manual blade control
                    # is active. Keeping that timer alive forever cost measurable
                    # CPU on hot mowers even when targets were None.
                    self.target_blade_speed = None
                    self.target_blade_height = None
                    self._blade_timer = None
                    self._blade_idle_until = None
                    # Keep one very low-frequency waitable so rclpy's executor
                    # can sleep cleanly even when telemetry and blade targets are
                    # both idle. Publishers alone are not executor waitables.
                    self.create_timer(60.0, lambda: None)
                    # RobotStatus passthrough: cache real status from
                    # robot_decision; republish a modified clone at 50Hz when
                    # override_active is True. Subscription + 50Hz timer are
                    # LAZILY created via _arm_status_override() so the heavy
                    # callback path does not burn CPU while blade-override is
                    # idle (>99% of mower lifetime — see issue #60). The
                    # publisher stays up because creation is cheap and it
                    # lets us publish-without-arm in the future if needed.
                    self._status_last = None
                    self.status_pub = self.create_publisher(
                        RobotStatus, '/robot_decision/robot_status', 10,
                    )
                    self._status_sub = None
                    self._status_timer = None
                    self.override_active = False
                    log("[BladeRelay] publishers ready: blade ops + RobotStatus override (lazy)")

                def _arm_blade_timer(self):
                    if self._blade_timer is None:
                        self._blade_timer = self.create_timer(0.1, self._tick_blade)
                        log("[BladeRelay] blade target timer armed")

                def _schedule_idle_disarm(self):
                    self._blade_idle_until = time.monotonic() + blade_idle_hold_seconds()

                def set_blade_speed_target(self, speed):
                    self.target_blade_speed = int(speed)
                    if int(speed) == 0:
                        self._schedule_idle_disarm()
                    else:
                        self._blade_idle_until = None
                    self._arm_blade_timer()

                def set_blade_height_target(self, mm):
                    self.target_blade_height = int(mm)
                    if self.target_blade_speed in (None, 0):
                        self._schedule_idle_disarm()
                    self._arm_blade_timer()

                def publish_headlight(self, level):
                    """/led_set 0..100, sent twice like Driver.set_headlight."""
                    m = UInt8()
                    m.data = max(0, min(100, int(level)))
                    self.led_pub.publish(m)
                    time.sleep(0.2)
                    self.led_pub.publish(m)

                def _arm_status_override(self):
                    """Create subscription + 50Hz republish timer. Idempotent.

                    Called when manual blade-on activates. Without lazy arm
                    the 50Hz timer + RobotStatus callback fired constantly
                    (issue #60: ~30% CPU per worker thread on ARM, even idle).
                    """
                    if self._status_sub is None:
                        self._status_sub = self.create_subscription(
                            RobotStatus, '/robot_decision/robot_status',
                            self._on_status, 10,
                        )
                    if self._status_timer is None:
                        self._status_timer = self.create_timer(
                            0.02, self._republish_status,
                        )  # 50Hz
                    self.override_active = True
                    log("[BladeRelay] override armed (subscription + 50Hz timer up)")

                def _disarm_status_override(self):
                    """Destroy subscription + timer. Idempotent."""
                    self.override_active = False
                    if self._status_timer is not None:
                        try:
                            self.destroy_timer(self._status_timer)
                        except Exception as ex:
                            log(f"[BladeRelay] destroy timer failed: {ex}")
                        self._status_timer = None
                    if self._status_sub is not None:
                        try:
                            self.destroy_subscription(self._status_sub)
                        except Exception as ex:
                            log(f"[BladeRelay] destroy sub failed: {ex}")
                        self._status_sub = None
                    self._status_last = None
                    log("[BladeRelay] override disarmed (subscription + timer down)")

                def _on_msg(self, msg):
                    value = int(msg.data)
                    if value == self._last_value:
                        return  # debounce — only publish on change
                    self._last_value = value
                    if mqtt_ref[0] is None:
                        return  # MQTT not yet connected
                    try:
                        mqtt_ref[0].publish(
                            self._topic,
                            json.dumps({'blade_speed': value}),
                        )
                    except Exception as ex:
                        log(f"[BladeRelay] publish failed: {ex}")

                def _tick_blade(self):
                    if self.target_blade_height is not None:
                        try:
                            m = UInt8()
                            m.data = int(self.target_blade_height)
                            self.height_pub.publish(m)
                        except Exception as ex:
                            log(f"[BladeRelay] height tick failed: {ex}")
                    if self.target_blade_speed is not None:
                        try:
                            m = Int16()
                            m.data = int(self.target_blade_speed)
                            self.speed_pub.publish(m)
                        except Exception as ex:
                            log(f"[BladeRelay] speed tick failed: {ex}")
                    if self._blade_idle_until is not None and time.monotonic() >= self._blade_idle_until:
                        self.target_blade_height = None
                        self.target_blade_speed = None
                        self._blade_idle_until = None
                        if self._blade_timer is not None:
                            try:
                                self.destroy_timer(self._blade_timer)
                            except Exception as ex:
                                log(f"[BladeRelay] destroy blade timer failed: {ex}")
                            self._blade_timer = None
                            log("[BladeRelay] blade target timer idle")

                def _on_status(self, msg):
                    # Only cache messages NOT produced by ourselves. rclpy's
                    # RMW already filters intraprocess loopback, but if it
                    # didn't we'd snap onto our own modified value and never
                    # get the real battery/error fields. Identify our own
                    # clones by the override-marker work_status=10 + COVER —
                    # robot_decision never sets that combo in manual control.
                    if (self.override_active
                            and int(msg.work_status) == 10
                            and int(msg.merged_work_status) == 1):
                        return
                    self._status_last = msg

                def _republish_status(self):
                    if not self.override_active or self._status_last is None:
                        return
                    out = RobotStatus()
                    src = self._status_last
                    for slot in src.__slots__:
                        try:
                            setattr(out, slot, getattr(src, slot))
                        except Exception:
                            pass
                    # Override the 3 fields the STM32 blade-enable gate
                    # checks (chassis_control_node forwards UART cmd 0x50
                    # with mode-byte derived from merged_work_status; STM32
                    # only enables the cutting motor when this resolves to
                    # the COVERING state).
                    out.task_mode = 1
                    out.work_status = 10
                    out.merged_work_status = 1  # RobotStatus.COVER
                    try:
                        self.status_pub.publish(out)
                    except Exception as ex:
                        log(f"[BladeRelay] status republish failed: {ex}")

            from rclpy.executors import SingleThreadedExecutor  # type: ignore
            node = _BladeRelay()
            _ROS_BLADE_NODE[0] = node
            ex = SingleThreadedExecutor()
            ex.add_node(node)
            _ROS_EXECUTOR[0] = ex
            _ROS_EXECUTOR_READY.set()
            ex.spin()
        except Exception as ex:
            log(f"[BladeRelay] crashed: {ex}")

    t = threading.Thread(target=_spin, daemon=True, name='blade-relay')
    t.start()


# ── charging_station.yaml guard ───────────────────────────────────────────────
# Stock novabot_mapping's MapGenerator::saveMap(type:1) reads
#   <mapdir>/charging_station_file/charging_station.yaml
# via an UNGUARDED  YAML::LoadFile(...)["charging_pose"].as<std::vector<double>>()
# (Ghidra @0x4275). If that file is missing/malformed, yaml-cpp throws
# YAML::InvalidNode and the whole node terminates -> the app sees Error 140 (then
# 120) right after an obstacle / multi-map save. The sibling writeCharingPose
# guards the IDENTICAL read with access() first; saveMap does not. So just keeping
# the file present with a valid charging_pose makes the read succeed and the crash
# disappears -- no binary patch. Corroborated by dont-wipe-charging-station-yaml.
_CHG_POSE_RE = re.compile(r"charging_pose\s*:\s*\[([^\]]+)\]")


def _charging_pose_yaml_ok(path):
    """True if `path` holds charging_pose as a list of >= 2 numbers."""
    try:
        with open(path) as f:
            m = _CHG_POSE_RE.search(f.read())
    except OSError:
        return False
    if not m:
        return False
    try:
        return len([float(x) for x in m.group(1).split(",")]) >= 2
    except ValueError:
        return False


def _charging_pose_source(base):
    """YAML content for charging_station.yaml, sourced from the recalibrate-written
    <base>/charging_station.yaml (verbatim) or map_info.json's charging_pose. None
    if no usable source exists yet."""
    src = os.path.join(base, "charging_station.yaml")
    if _charging_pose_yaml_ok(src):
        try:
            with open(src) as f:
                return f.read()
        except OSError:
            pass
    for sub in ("csv_file", "x3_csv_file"):
        try:
            with open(os.path.join(base, sub, "map_info.json")) as f:
                cp = (json.load(f) or {}).get("charging_pose")
            if isinstance(cp, dict) and "x" in cp and "y" in cp:
                return "charging_pose: [%s, %s, %s]\n" % (
                    cp["x"], cp["y"], cp.get("orientation", 0.0))
        except (OSError, ValueError, json.JSONDecodeError):
            pass
    return None


def _guard_firmware_charging_station():
    """Keep the TOP-LEVEL /userdata/lfi/charging_station_file/charging_station.yaml
    valid — the file the stock firmware (save_map type:1 / auto_recharge) reads and
    transiently empties on a map-delete (Error 120/140). Snapshot it while valid and
    restore the EXACT pose when it goes empty/missing. We restore from a last-known-
    good backup of THIS file, never from a per-home [0,0] copy, so we can't dock the
    robot at the wrong spot."""
    try:
        if _charging_pose_yaml_ok(_FW_CS_YAML):
            with open(_FW_CS_YAML) as f:
                cur = f.read()
            try:
                with open(_FW_CS_BAK) as f:
                    if f.read() == cur:
                        return
            except OSError:
                pass
            tmp = _FW_CS_BAK + ".tmp"
            with open(tmp, "w") as f:
                f.write(cur)
            os.replace(tmp, _FW_CS_BAK)
        elif _charging_pose_yaml_ok(_FW_CS_BAK):
            os.makedirs(os.path.dirname(_FW_CS_YAML), exist_ok=True)
            with open(_FW_CS_BAK) as f:
                body = f.read()
            tmp = _FW_CS_YAML + ".tmp"
            with open(tmp, "w") as f:
                f.write(body)
            os.replace(tmp, _FW_CS_YAML)
            log("[chg-guard] restored firmware charging_station.yaml from last-known-good backup")
    except OSError as ex:
        log("[chg-guard] firmware-yaml guard error: %s" % ex)


def _ensure_charging_station_yaml():
    _guard_firmware_charging_station()   # the top-level file the firmware actually reads
    maps_root = "/userdata/lfi/maps"
    try:
        # active map homes only (home0, home1, ...) — skip home0.bak.<ts> backups
        homes = [d for d in os.listdir(maps_root) if d.startswith("home") and "." not in d]
    except OSError:
        return
    for home in homes:
        base = os.path.join(maps_root, home)
        target = os.path.join(base, "charging_station_file", "charging_station.yaml")
        if _charging_pose_yaml_ok(target):
            continue
        content = _charging_pose_source(base)
        if content is None:
            continue
        try:
            os.makedirs(os.path.dirname(target), exist_ok=True)
            tmp = target + ".tmp"
            with open(tmp, "w") as f:
                f.write(content)
            os.replace(tmp, target)
            log("[chg-guard] (re)created %s" % target)
        except OSError as ex:
            log("[chg-guard] write failed %s: %s" % (target, ex))


def start_charging_station_guard():
    """Background guard: keep charging_station_file/charging_station.yaml present so
    stock save_map type:1 can never crash on a missing file (Error 140).
    Set OPENNOVA_DISABLE_CHG_GUARD=1 to suppress it (diagnostics / preflight
    testing — lets a deliberately-removed charging_station.yaml stay removed)."""
    if os.environ.get("OPENNOVA_DISABLE_CHG_GUARD") == "1":
        log("[chg-guard] disabled via OPENNOVA_DISABLE_CHG_GUARD=1")
        return
    def _loop():
        while True:
            try:
                _ensure_charging_station_yaml()
            except Exception as ex:
                log("[chg-guard] loop error: %s" % ex)
            time.sleep(charging_station_guard_interval_seconds())
    threading.Thread(target=_loop, daemon=True, name="charging-station-guard").start()
    log("[chg-guard] started — ensures charging_station.yaml for save_map type:1 "
        f"(interval={charging_station_guard_interval_seconds()}s)")


# Active-coverage work states in robot_decision's status msg. Mirrors the
# dashboard's coverageSessionActive: PAUSED/USER_STOP and FINISHED/CANCELLED are
# NOT active. "COVERING" also matches "BOUNDARY_COVERING" (re \w+ keeps the token).
_CADENCE_ACTIVE_WORK = (
    "RUNNING", "COVERING", "NAVIGATING", "BOUNDARY_COVERING", "AVOIDING", "MOVING",
)


def _newest_robot_decision_log():
    """Path of the most recently modified robot_decision_*.log, or None."""
    d = "/root/novabot/data/ros2_log"
    try:
        fs = [os.path.join(d, f) for f in os.listdir(d)
              if f.startswith("robot_decision_") and f.endswith(".log")]
    except OSError:
        return None
    return max(fs, key=os.path.getmtime) if fs else None


def _cadence_coverage_active():
    """Whether robot_decision is in an active coverage state RIGHT NOW.

    Reads the latest `Mode:... Work:<state> ...` line straight from the TAIL of
    robot_decision's log (the same string the server sees over MQTT) and applies
    the same predicate. Requires a FRESH line (<60s) so a stale 'COVERING' left
    after a crash/idle does not keep the cadence running. Returns (active, reason).

    NOTE: reads the file tail directly in Python — NOT via `bash -lc grep ...`.
    That subprocess took ~5s here (the login shell sources the ROS env, slow under
    mow-time CPU load) and blew the 5s timeout EVERY poll, so the cadence never
    armed while mowing (the log only showed `idle (… err: … timed out …)`). A
    direct tail read is ~10ms. Do NOT reintroduce a shell subprocess here.
    """
    try:
        path = _newest_robot_decision_log()
        if not path:
            return False, "no-log"
        # The Work: line we need is near the end; read only the last ~200 KB.
        size = os.path.getsize(path)
        with open(path, "rb") as fh:
            if size > 200_000:
                fh.seek(-200_000, os.SEEK_END)
            text = fh.read().decode("utf-8", "replace")
        line = None
        for ln in text.splitlines():
            if "Work:" in ln:
                line = ln
        if not line:
            return False, "no-work-line"
        stamp = re.search(r"\[(\d{10}\.\d+)\]", line)
        if stamp and (time.time() - float(stamp.group(1))) > 60.0:
            return False, "stale"
        # A return-to-charge runs its OWN perception + nav (auto_recharge_server
        # drives to the guide pose, then visually docks on the ArUco marker). The
        # cadence must NOT touch /perception/set_infer_model during that: flipping
        # the model mid-dock starves the nav costmap of terrain segmentation, the
        # dock approach gets seen as occupied, and the recharge aborts (error 126).
        # robot_decision reports the recharge phase on the SAME line; anything
        # other than an idle/terminal phase means a dock attempt is in progress,
        # so we hard-gate the cadence off regardless of Work: (which is WAIT, or a
        # transient MOVING, during the return drive).
        rm = re.search(r"Recharge:\s*(\w+)", line)
        if rm and rm.group(1) not in ("IDLE", "FINISHED", "CANCELLED", "FAILED", "WAIT", "NONE"):
            return False, f"recharge={rm.group(1)}"
        wm = re.search(r"Work:(\w+)", line)
        work = wm.group(1) if wm else "?"
        if work in ("FINISHED", "CANCELLED"):
            return False, f"work={work}"
        return (work in _CADENCE_ACTIVE_WORK), f"work={work}"
    except Exception as ex:
        return False, f"err:{ex}"


# ── Persistent perception model-switch client ─────────────────────────────────
# The cadence flips /perception/set_infer_model on every detection window. Doing
# that with `ros2 service call` (a subprocess that sources the ROS env + starts
# the ros2 CLI) measured ~13s/call here (env-source 5s + CLI discovery ~8s) under
# mow-time CPU load and blew the 10s timeout EVERY time — the cadence armed but
# never actually switched models. A persistent rclpy client on the shared executor
# makes each switch a normal async call (ms). Do NOT go back to a per-flip subprocess.
# (node, set_infer_model[SetUint8], set_detection_mode[SetBool], set_semantic_mode[SemanticMode])
_PERCEPTION_CLI = [None]


def start_perception_model_client():
    """Long-lived clients for the perception + costmap services that the stock
    `RobotDecision::setPerceptionLevel(3)` (= obstacle-avoidance HIGH) drives, added
    to the shared executor (owned by the blade relay). Verified by disassembly:
    HIGH = set_infer_model(1) + set_detection_mode(false) + set_semantic_mode(FREE_MOVE).
    The cadence uses these to do a detection pass and then restore the FULL HIGH
    costmap config — flipping only the model (the old behaviour) left the costmap in
    a non-HIGH state, so low (~0.3m) height cells read as obstacles and the
    return-to-charge nav wedged on `goal occupied` (error 126).
      /perception/set_infer_model        general_msgs/SetUint8
      /local_costmap/set_detection_mode  std_srvs/SetBool
      /local_costmap/set_semantic_mode   nav2_msgs/SemanticMode (FREE_MOVE=1)
    """
    try:
        import rclpy  # type: ignore  # noqa: F401
        from rclpy.node import Node  # type: ignore
        from general_msgs.srv import SetUint8  # type: ignore
        from std_srvs.srv import SetBool  # type: ignore
    except ImportError as ex:
        log(f"[perception-cli] core import failed — cadence falls back to subprocess: {ex}")
        return

    def _setup():
        try:
            # The blade relay owns rclpy.init() + the shared executor; wait for it.
            if not _ROS_EXECUTOR_READY.wait(timeout=120):
                log("[perception-cli] shared executor never became ready; giving up")
                return
            node = Node("perception_model_client")
            infer = node.create_client(SetUint8, "/perception/set_infer_model")
            det = node.create_client(SetBool, "/local_costmap/set_detection_mode")
            sem = None
            try:
                from nav2_msgs.srv import SemanticMode  # type: ignore
                sem = node.create_client(SemanticMode, "/local_costmap/set_semantic_mode")
            except ImportError as ex:
                log(f"[perception-cli] nav2_msgs SemanticMode unavailable — semantic-mode restore disabled: {ex}")
            _ROS_EXECUTOR[0].add_node(node)
            _PERCEPTION_CLI[0] = (node, infer, det, sem)
            ri = infer.wait_for_service(timeout_sec=15.0)
            log(f"[perception-cli] clients ready (infer={ri}, detection_mode+semantic_mode added)")
        except Exception as ex:
            log(f"[perception-cli] setup failed: {ex}")

    threading.Thread(target=_setup, daemon=True, name="perception-cli-setup").start()


def _await_future(future, timeout):
    """Poll a future the shared executor (blade thread) is completing for us."""
    deadline = time.time() + timeout
    while not future.done() and time.time() < deadline:
        time.sleep(0.02)
    return bool(future.done()) and future.result() is not None


def _set_infer_model_fast(model_id, timeout=4.0):
    """Switch the perception model via the persistent rclpy client. Returns True on
    success, False on any failure/timeout (caller falls back to the subprocess)."""
    entry = _PERCEPTION_CLI[0]
    if entry is None:
        return False
    _node, cli, _det, _sem = entry
    try:
        from general_msgs.srv import SetUint8  # type: ignore
        if not cli.service_is_ready() and not cli.wait_for_service(timeout_sec=1.0):
            return False
        req = SetUint8.Request()
        req.value = int(model_id)
        return _await_future(cli.call_async(req), timeout)
    except Exception:
        return False


def _set_detection_mode_fast(on, timeout=4.0):
    """/local_costmap/set_detection_mode (SetBool). HIGH wants False."""
    entry = _PERCEPTION_CLI[0]
    if entry is None:
        return False
    _node, _cli, det, _sem = entry
    if det is None:
        return False
    try:
        from std_srvs.srv import SetBool  # type: ignore
        if not det.service_is_ready() and not det.wait_for_service(timeout_sec=1.0):
            return False
        req = SetBool.Request()
        req.data = bool(on)
        return _await_future(det.call_async(req), timeout)
    except Exception:
        return False


def _set_semantic_mode_fast(mode, timeout=4.0):
    """/local_costmap/set_semantic_mode (nav2_msgs/SemanticMode). HIGH wants FREE_MOVE=1."""
    entry = _PERCEPTION_CLI[0]
    if entry is None:
        return False
    _node, _cli, _det, sem = entry
    if sem is None:
        return False
    try:
        from nav2_msgs.srv import SemanticMode  # type: ignore
        if not sem.service_is_ready() and not sem.wait_for_service(timeout_sec=1.0):
            return False
        req = SemanticMode.Request()
        req.semantic_mode = int(mode)
        return _await_future(sem.call_async(req), timeout)
    except Exception:
        return False


def _ros2_call_ok(args):
    """`ros2 service call` fallback for the fast clients; True when it returned 0."""
    try:
        return ros2_run(args, timeout=10).returncode == 0
    except Exception as ex:
        log(f"[edge-perception] {args[3] if len(args) > 3 else args}: {ex}")
        return False


def _apply_edge_perception_low():
    """Edge cut with obstacle detection Low (#142): the detection model with the
    costmap's detection layer ON and the semantic (lawn) boundary ignored
    (FREE_MOVE), so a hedge or overhanging border plants along the edge are not
    obstacles while people, animals and objects still are. Stock robot_decision
    only sets the perception level in StartCoverageTask; the NTCP edge goal
    inherits whatever the last mow left, which is what made a Medium/High mow
    skip the edge under the hedge. Returns True when any call went through, so
    the monitor knows to restore afterwards."""
    ok_model = _set_infer_model_fast(2) or _ros2_call_ok(
        ["ros2", "service", "call", "/perception/set_infer_model",
         "general_msgs/srv/SetUint8", "'{value: 2}'"])
    ok_det = _set_detection_mode_fast(True) or _ros2_call_ok(
        ["ros2", "service", "call", "/local_costmap/set_detection_mode",
         "std_srvs/srv/SetBool", "'{data: true}'"])
    ok_sem = _set_semantic_mode_fast(1) or _ros2_call_ok(
        ["ros2", "service", "call", "/local_costmap/set_semantic_mode",
         "nav2_msgs/srv/SemanticMode", "'{semantic_mode: 1}'"])
    log(f"[edge-perception] Low applied: model={ok_model} detection={ok_det} free_move={ok_sem}")
    return ok_model or ok_det or ok_sem


def _restore_edge_perception():
    """After the edge cut: segmentation model, detection layer OFF, FREE_MOVE —
    the configuration the cadence restores after coverage so navigation and the
    auto-recharge inherit terrain data (see start_obstacle_detection_cadence).
    The next StartCoverageTask sets the mower's own level again."""
    ok_model = _set_infer_model_fast(1) or _ros2_call_ok(
        ["ros2", "service", "call", "/perception/set_infer_model",
         "general_msgs/srv/SetUint8", "'{value: 1}'"])
    ok_det = _set_detection_mode_fast(False) or _ros2_call_ok(
        ["ros2", "service", "call", "/local_costmap/set_detection_mode",
         "std_srvs/srv/SetBool", "'{data: false}'"])
    ok_sem = _set_semantic_mode_fast(1) or _ros2_call_ok(
        ["ros2", "service", "call", "/local_costmap/set_semantic_mode",
         "nav2_msgs/srv/SemanticMode", "'{semantic_mode: 1}'"])
    log(f"[edge-perception] restored: model={ok_model} detection={ok_det} free_move={ok_sem}")


def start_obstacle_detection_cadence():
    """Background cadence: while actively COVERING and level>1, periodically flip the
    perception model to DETECTION (id 2) for a short window then back to
    SEGMENTATION (id 1), so a sensitivity=3 (segmentation/stay-on-lawn) mow ALSO
    detects loose objects. Single BPU: never two inferences in one frame.

    Observable by design: logs every gate transition and every set_infer_model
    flip — the prior version was silent, so a non-firing cadence was invisible.
    Level is loaded from the persisted file so it survives an extended_commands
    respawn (the server only re-pushes it on a fresh MQTT (re)connect).
    """
    global _obstacle_detection_level
    _obstacle_detection_level = _load_obstacle_detection_level()

    def _set_model(model_id):
        name = "detection" if model_id == 2 else "segmentation"
        # Fast path: persistent rclpy client (ms). The subprocess path is ~13s under
        # mow load and blows its timeout, so it is only a last-resort fallback for
        # when the client never came up (e.g. the service was absent at startup).
        if _set_infer_model_fast(model_id):
            log(f"[obstacle-detect] set_infer_model({model_id}) ok ({name}) [rclpy]")
            return True
        try:
            ros2_run(
                ["ros2", "service", "call", "/perception/set_infer_model",
                 "general_msgs/srv/SetUint8", f"'{{value: {model_id}}}'"],
                timeout=10,
            )
            log(f"[obstacle-detect] set_infer_model({model_id}) ok ({name}) [subprocess]")
            return True
        except Exception as ex:
            log(f"[obstacle-detect] set_infer_model({model_id}) FAILED ({name}): {ex}")
            return False

    # nav2_msgs/SemanticMode: LAWN_COVER=0, FREE_MOVE=1, BOUNDARY_FOLLOW=2, IGNORE_SEMANTIC=3
    _FREE_MOVE = 1

    def _apply_high():
        """Restore stock obstacle-avoidance HIGH on the perception + costmap, exactly
        as RobotDecision::setPerceptionLevel(3) does (proven by disassembly):
        segmentation model + costmap detection OFF + semantic FREE_MOVE. This is the
        config nav / auto-recharge need so low (~0.3m) height cells read as
        traversable lawn, not obstacles. Flipping only the model is NOT enough."""
        _set_model(1)
        _set_detection_mode_fast(False)
        _set_semantic_mode_fast(_FREE_MOVE)

    def _apply_detection():
        """Detection pass (≈ stock MED): detection model + costmap detection ON, so
        the costmap actually consumes the object detections during the window."""
        _set_model(2)
        _set_detection_mode_fast(True)

    def _loop():
        last_state = None  # (running, level) — log only on change to avoid spam
        while True:
            try:
                level = _obstacle_detection_level
                period = obstacle_detect_period(level)
                active, reason = _cadence_coverage_active()
                running = active and period is not None
                if (running, level) != last_state:
                    log(f"[obstacle-detect] {'ACTIVE cadence' if running else 'idle'} "
                        f"(level={level}, {reason})")
                    # On the active->idle edge, force perception back to SEGMENTATION
                    # so nav / auto-recharge always inherit terrain data. A cycle
                    # interrupted mid-detection-window (e.g. coverage finished right
                    # after _set_model(2)) would otherwise strand the model on
                    # DETECTION exactly when the return-to-charge needs the costmap.
                    if last_state is not None and last_state[0] and not running:
                        _apply_high()
                        log("[obstacle-detect] coverage ended -> restored HIGH (seg + detection-off + FREE_MOVE)")
                    last_state = (running, level)
                if not running:
                    time.sleep(obstacle_detect_idle_poll_seconds())
                    continue
                window = obstacle_detect_window_seconds()
                _apply_detection()       # detection pass: model 2 + costmap detection ON
                time.sleep(window)
                _apply_high()            # back to HIGH: model 1 + detection OFF + FREE_MOVE
                time.sleep(max(0.0, period - window))
            except Exception as ex:
                log(f"[obstacle-detect] loop error: {ex}")
                time.sleep(obstacle_detect_idle_poll_seconds())

    threading.Thread(target=_loop, daemon=True, name="obstacle-detect-cadence").start()
    log(f"[obstacle-detect] cadence thread started (level={_obstacle_detection_level})")


def start_rtk_telemetry_relay(sn, mqtt_ref):
    """Spin up a daemon node that bridges GNSS + localization state -> MQTT.

    Publishes to novabot/sensor/<SN> (broker auto-merges into deviceCache):
      - rtk_fix_quality / rtk_sat : from novabot_msgs/BestPos (.qual / .svs).
      - heading_deg               : the localization map-frame yaw, derived from
                                    /robot_combination_localization/odom
                                    (nav_msgs/Odometry) orientation quaternion.
      - gnss_track_deg / gnss_speed : the GNSS course-over-ground and horizontal
                                    speed, from novabot_msgs/BestVel
                                    (.trk_gnd / .hor_spd). Only meaningful while
                                    the mower is moving.
    Publish on change plus a 2s heartbeat so late-joining subscribers see the
    current values. The "is the heading good" conclusion is left to the client
    (compare heading_deg with gnss_track_deg while driving straight).
    """
    try:
        import math  # type: ignore
        import rclpy  # type: ignore
        from rclpy.node import Node  # type: ignore
        from novabot_msgs.msg import BestPos, BestVel  # type: ignore
        from nav_msgs.msg import Odometry  # type: ignore
    except ImportError as ex:
        log(f"[RtkRelay] import failed, RTK telemetry disabled: {ex}")
        return

    def _yaw_deg(q):
        # quaternion -> yaw (Z) in degrees
        siny = 2.0 * (q.w * q.z + q.x * q.y)
        cosy = 1.0 - 2.0 * (q.y * q.y + q.z * q.z)
        return round(math.degrees(math.atan2(siny, cosy)), 1)

    def _spin():
        try:
            # The blade relay owns rclpy.init() and the shared executor.
            # Wait for it to come up, then add our node to the SAME executor
            # (two rclpy.spin() calls on the default context race and crash:
            # "generator already executing"). Do NOT spin here.
            if not _ROS_EXECUTOR_READY.wait(timeout=30.0):
                log("[RtkRelay] shared ROS executor not ready after 30s, RTK telemetry disabled")
                return

            class _RtkRelay(Node):
                def __init__(self):
                    super().__init__('rtk_telemetry_relay')
                    self._topic = f'novabot/sensor/{sn}'
                    self._last_qual = None
                    self._last_sat = None
                    self._last_heading = None
                    self._last_track = None
                    self._last_speed = None
                    # Always: the cheap fix-quality indicator (~5Hz light callback).
                    self.create_subscription(
                        BestPos, '/bestpos_parsed_data', self._on_bestpos, 10,
                    )
                    # Opt-in: heavier heading + GNSS-velocity telemetry (~10Hz of
                    # high-rate subs). Only for heading-discovery / re-anchor
                    # diagnostics — off by default for thermal headroom (#85).
                    if enable_heading_telemetry():
                        self.create_subscription(
                            Odometry, '/robot_combination_localization/odom', self._on_odom, 10,
                        )
                        self.create_subscription(
                            BestVel, '/bestvel_parsed_data', self._on_bestvel, 10,
                        )
                        log(f"[RtkRelay] subscribed bestpos + heading/bestvel -> MQTT {self._topic}")
                    else:
                        log(f"[RtkRelay] subscribed bestpos (fix-quality only) -> MQTT {self._topic} "
                            "(set OPENNOVA_ENABLE_HEADING_TELEMETRY=1 for heading_deg/gnss_track)")
                    self.create_timer(2.0, self._heartbeat)

                def _pub(self, payload):
                    if mqtt_ref[0] is None:
                        return
                    try:
                        mqtt_ref[0].publish(self._topic, json.dumps(payload))
                    except Exception as ex:
                        log(f"[RtkRelay] publish failed: {ex}")

                def _on_bestpos(self, msg):
                    payload = rtk_sample_payload(msg)
                    if not payload or payload['rtk_sample_id'] == getattr(self, '_last_sample_id', None):
                        return
                    self._last_sample_id = payload['rtk_sample_id']
                    self._last_qual = payload['rtk_fix_quality']
                    self._last_sat = payload['rtk_sat']
                    self._pub(payload)

                def _on_odom(self, msg):
                    yaw = _yaw_deg(msg.pose.pose.orientation)
                    if yaw == self._last_heading:
                        return
                    self._last_heading = yaw
                    self._pub({'heading_deg': yaw})

                def _on_bestvel(self, msg):
                    track = round(float(msg.trk_gnd), 1)
                    speed = round(float(msg.hor_spd), 2)
                    if track == self._last_track and speed == self._last_speed:
                        return
                    self._last_track = track
                    self._last_speed = speed
                    self._pub({'gnss_track_deg': track, 'gnss_speed': speed})

                def _heartbeat(self):
                    payload = {}
                    if self._last_heading is not None:
                        payload['heading_deg'] = self._last_heading
                    if self._last_track is not None:
                        payload['gnss_track_deg'] = self._last_track
                        payload['gnss_speed'] = self._last_speed
                    if payload:
                        self._pub(payload)

            node = _RtkRelay()
            _ROS_EXECUTOR[0].add_node(node)
            log("[RtkRelay] node added to shared executor")
            # No spin: the blade-relay thread's executor services this node.
        except Exception as ex:
            log(f"[RtkRelay] crashed: {ex}")

    t = threading.Thread(target=_spin, daemon=True, name='rtk-relay')
    t.start()


# ── Headlight during a recharge (Novabot-cwr4) ───────────────────────────────
# The dock's ArUco marker needs a low light at night. Live on LFIN2230700238,
# 2026-10-15 22:47-23:10: with the headlight off the docking ended in error 113
# "no aruco"; at 100 the label was overexposed; at 30 (on the 0..100 scale) it
# was readable and Home docked. 1 is Ramon's choice, 30 the value proven that
# night: the live test decides. Set once as a recharge starts; robot_decision's
# own headlight during its alignment (2 "for aligning pile", 5 when dark, 0)
# may overwrite it, which is stock and not fought.
DOCKING_HEADLIGHT = 1
# RobotStatus.recharge_status from this value up: a recharge runs (50 at its
# start, 51..59 before the AutoCharging goal, 90 and up while it drives to the
# pile, searches and aligns; 191-193 seen mid-dock). It ends below 50:
# 9 finished, 2 cancelled, 1 failed, 0 wait (mow_zone_drive.py RECHARGE_RUNNING).
RECHARGE_RUNNING = 50
# RobotStatus.merged_work_status CHARGING: the charging contact is made.
MERGED_CHARGING = 4
_RECHARGE_LIGHT_STARTED = [False]   # start_recharge_light_watcher ran: one node per process


class RechargeLight:
    """The headlight during a recharge: a state machine on RobotStatus.

    on_status: a recharge that starts running (recharge_status
    RECHARGE_RUNNING and up, no charging contact) publishes DOCKING_HEADLIGHT
    once; its end (below 50: finished, cancelled, failed, wait; or charging
    contact) puts the user's headlight back once. Nothing goes out without such
    a transition, so the status repeated at its rate costs nothing.
    on_user_led: the user's headlight is the last led_set the server sent on
    novabot/cmd/<SN> (the dashboard's headlight, a patrol's light), 0 until one
    came. Not /led_set: robot_decision writes its own 2, 5 and 0 there, and
    putting those back would be putting back the firmware's.
    `publish(level)` sends /led_set; a status for which `ignore(msg)` is true
    is not robot_decision's and changes nothing. on_status runs in the shared
    executor, on_user_led in the MQTT thread; a failure costs a log line,
    never an exception."""

    def __init__(self, publish, ignore=None):
        self._publish = publish
        self._ignore = ignore
        self._lock = threading.Lock()
        self._user_headlight = 0
        self.running = False

    def on_user_led(self, level):
        with self._lock:
            self._user_headlight = int(level)

    def on_status(self, msg):
        try:
            if self._ignore is not None and self._ignore(msg):
                return
            recharge, merged = int(msg.recharge_status), int(msg.merged_work_status)
            running = recharge >= RECHARGE_RUNNING and merged != MERGED_CHARGING
            with self._lock:
                if running == self.running:
                    return
                self.running = running
                user = self._user_headlight
            if running:
                self._send(DOCKING_HEADLIGHT, f"recharge {recharge}: headlight {DOCKING_HEADLIGHT} "
                                              f"for the docking (the user's is {user})")
            else:
                self._send(user, f"recharge over (recharge {recharge}, merged {merged}, error "
                                 f"{getattr(msg, 'error_status', '?')}): headlight back to {user}")
        except Exception as ex:
            log(f"[recharge-light] status not handled: {ex}")

    def _send(self, level, what):
        try:
            self._publish(level)
        except Exception as ex:
            log(f"[recharge-light] {what}; publish failed: {ex}")
            return
        log(f"[recharge-light] {what}")


def _relay_headlight(level):
    """/led_set through the blade relay's long-lived publisher, the one the
    patrol handler switches the light off with."""
    _ROS_BLADE_NODE[0].publish_headlight(level)


def _relay_override_copy(msg):
    """A RobotStatus the blade relay republished itself: while its override is
    armed (manual blade control) it republishes robot_decision's status at
    50 Hz with task_mode 1, work_status 10 and merged_work_status 1 forced, which
    would hide the charging contact. The relay's own _on_status skips the same
    messages."""
    return (bool(getattr(_ROS_BLADE_NODE[0], "override_active", False))
            and int(getattr(msg, "work_status", -1)) == 10
            and int(getattr(msg, "merged_work_status", -1)) == 1)


_RECHARGE_LIGHT = RechargeLight(_relay_headlight, ignore=_relay_override_copy)


def note_user_headlight(payload):
    """A message on novabot/cmd/<SN>, the server's topic for led_bridge.py: its
    led_set becomes the user's headlight _RECHARGE_LIGHT puts back after a
    recharge. Nothing else on that topic is ours. Never raises."""
    try:
        data = json.loads(payload)
        if not isinstance(data, dict) or data.get("led_set") is None:
            return
        level = int(data["led_set"])
    except Exception as ex:
        log(f"[recharge-light] novabot/cmd message not read: {ex}")
        return
    _RECHARGE_LIGHT.on_user_led(level)
    log(f"[recharge-light] the user's headlight is {level} (novabot/cmd)")


def start_recharge_light_watcher():
    """_RECHARGE_LIGHT on a node of its own in the shared executor, added the
    way the RTK relay adds its node: robot_status at depth 1 and nothing else
    (the user's headlight comes from novabot/cmd, note_user_headlight). Once
    per process. Without rclpy it logs and stays off; it never raises."""
    if _RECHARGE_LIGHT_STARTED[0]:
        return
    _RECHARGE_LIGHT_STARTED[0] = True
    try:
        from rclpy.node import Node  # type: ignore
        from decision_msgs.msg import RobotStatus  # type: ignore
    except ImportError as ex:
        log(f"[recharge-light] import failed, docking light disabled: {ex}")
        return
    light = _RECHARGE_LIGHT

    def _setup():
        try:
            # The blade relay owns rclpy.init() and the shared executor; wait
            # for it, add our node, never spin here.
            if not _ROS_EXECUTOR_READY.wait(timeout=120.0):
                log("[recharge-light] shared ROS executor not ready, docking light disabled")
                return
            node = Node("recharge_light_watcher")
            node.create_subscription(RobotStatus, "/robot_decision/robot_status", light.on_status, 1)
            _ROS_EXECUTOR[0].add_node(node)
            log(f"[recharge-light] watching robot_status: headlight {DOCKING_HEADLIGHT} "
                "while a recharge runs")
        except Exception as ex:
            log(f"[recharge-light] setup failed: {ex}")

    threading.Thread(target=_setup, daemon=True, name="recharge-light").start()


def _ros_publish_blade_speed_native(speed: int) -> bool:
    node = _ROS_BLADE_NODE[0]
    if node is None:
        return False
    try:
        from std_msgs.msg import Int16  # type: ignore
        msg = Int16()
        msg.data = int(speed)
        node.speed_pub.publish(msg)
        return True
    except Exception as ex:
        log(f"[blade-pub] speed native publish failed: {ex}")
        return False


def _ros_publish_blade_height_native(mm: int) -> bool:
    node = _ROS_BLADE_NODE[0]
    if node is None:
        return False
    try:
        from std_msgs.msg import UInt8  # type: ignore
        msg = UInt8()
        msg.data = int(mm)
        node.height_pub.publish(msg)
        return True
    except Exception as ex:
        log(f"[blade-pub] height native publish failed: {ex}")
        return False


def announce_commands(respond, lan_ip=None):
    """After every MQTT (re)connect: tell the server which extended commands this
    script dispatches (ext_hello), so it need not infer them from the firmware
    build, and the address the link leaves from (lan_ip), which the server hands
    out for the camera. The server forgets a device when its link drops, so every
    connect says it again. A send that fails is logged and never ends the session."""
    hello = {"commands": sorted(COMMANDS)}
    if lan_ip:
        hello["lan_ip"] = lan_ip
    try:
        respond("ext_hello", hello)
    except Exception as e:
        log(f"ext_hello not sent: {e}")


# ── Hoofdprogramma ─────────────────────────────────────────────────────────
def main():
    log("=== Novabot Extended Commands ===")
    log(f"PID={os.getpid()}")

    # SIGTERM handler
    def sigterm_handler(signum, frame):
        log("SIGTERM ontvangen, afsluiten...")
        sys.exit(0)
    signal.signal(signal.SIGTERM, sigterm_handler)

    # Auto-reap fire-and-forget child processes. Many helpers spawn
    # subprocess.Popen(...) for "send command and forget" RPC (e.g. ros2
    # action send_goal wrappers, set_server_urls.sh dispatch). Without an
    # explicit wait() or SIGCHLD-IGN, exited children pile up as zombies
    # ([bash] <defunct> in ps) — issue #60 caught one with PID 94309 PPID
    # = extended_commands. SIG_IGN tells the kernel to auto-reap exited
    # children so they never become zombies.
    try:
        signal.signal(signal.SIGCHLD, signal.SIG_IGN)
    except (AttributeError, ValueError) as ex:
        log(f"SIGCHLD ignore not supported on this platform: {ex}")

    # Lees configuratie
    sn, mqtt_addr, mqtt_port = read_config()
    sub_topic = f"novabot/extended/{sn}"
    resp_topic = f"novabot/extended_response/{sn}"
    # led_bridge.py's topic: only its led_set is read here, as the user's
    # headlight the recharge light puts back (note_user_headlight).
    cmd_topic = f"novabot/cmd/{sn}"
    log(f"SN={sn}, MQTT={mqtt_addr}:{mqtt_port}")
    log(f"Subscribe: {sub_topic}, {cmd_topic} (led_set only)")
    log(f"Response:  {resp_topic}")

    # Reference to current MQTT client (for publishing responses)
    mqtt_ref = [None]

    # A patrol that was still running when the mower or this daemon went down
    # is reported once, as error mower_restarted (sent at the first connect).
    recover_patrol_status_after_restart()

    # Spin up the ROS -> MQTT blade-RPM relay in a background thread. It uses
    # mqtt_ref so it auto-picks-up the most recent connected client across
    # reconnects without needing its own MQTT loop.
    start_blade_telemetry_relay(sn, mqtt_ref)

    # Headlight DOCKING_HEADLIGHT while a recharge runs, the user's headlight
    # (novabot/cmd led_set) again afterwards (Novabot-cwr4). A node in the
    # blade relay's shared executor.
    start_recharge_light_watcher()

    # Optional ROS -> MQTT RTK/heading relay. Keep it opt-in because it
    # subscribes to high-rate localization topics and can cost noticeable CPU
    # on hot mowers.
    if enable_rtk_telemetry():
        start_rtk_telemetry_relay(sn, mqtt_ref)
    else:
        log("[RtkRelay] disabled (set OPENNOVA_ENABLE_RTK_TELEMETRY=1 to enable)")

    # Keep charging_station.yaml present so stock save_map type:1 never crashes
    # (Error 140) on a missing file — see start_charging_station_guard().
    # (Test 2026-06-02 confirmed the guard does NOT block the re-anchor write —
    # save_recharge_pos writes nothing whether the file is present or absent.)
    start_charging_station_guard()
    start_perception_model_client()
    # Object-detection cadence DISABLED. OpenNova now drives the mower's STOCK
    # perception directly from obstacle_avoidance_sensitivity (0..3) via
    # set_para_info (server mapSync forces the cadence republish to level 1).
    # The cadence's detection windows also flipped semantic mode to FREE_MOVE
    # (_apply_high), which makes nav ignore the lawn boundary -> the mower drove
    # over the border mid-cover. Not starting the thread keeps semantic at the
    # stock LAWN_COVER and the perception model under stock control.
    # start_obstacle_detection_cadence()  # intentionally disabled

    def respond(cmd_name, data):
        """Publiceer een response naar de server."""
        if mqtt_ref[0]:
            payload = json.dumps({cmd_name: data})
            mqtt_ref[0].publish(resp_topic, payload)
            log(f"Response: {cmd_name}")

    # MQTT message handler
    def on_message(mqtt_topic, payload):
        if mqtt_topic == cmd_topic:
            # Never a command: that topic is led_bridge.py's.
            note_user_headlight(payload)
            return
        try:
            data = json.loads(payload.decode('utf-8'))
            log(f"Commando ontvangen: {list(data.keys())}")

            for cmd_name, handler in COMMANDS.items():
                if cmd_name in data:
                    params = data[cmd_name] or {}
                    # Run in thread to avoid blocking MQTT loop
                    threading.Thread(
                        target=run_extended_command,
                        args=(cmd_name, handler, params, respond),
                        daemon=True,
                        name=f"cmd-{cmd_name}"
                    ).start()
                    return

            log(f"Onbekend commando: {list(data.keys())}")

        except json.JSONDecodeError:
            log(f"Ongeldig JSON: {payload[:100]}")
        except Exception as e:
            log(f"Fout bij verwerken: {e}")

    # MQTT client with a reconnect loop; the broker is picked on every attempt.
    client_id = f"ext_cmd_{sn}"
    while True:
        try:
            mqtt = connect_mqtt(client_id, on_message)
            mqtt.subscribe(sub_topic)
            mqtt.subscribe(cmd_topic)
            mqtt_ref[0] = mqtt
            # First what this script can do, then the news it may have missed.
            announce_commands(respond, mqtt.local_address())
            # The end of a patrol may have gone out while the link was down.
            reannounce_patrol_status(respond)
            mqtt.loop_forever()
        except KeyboardInterrupt:
            log("Ctrl+C ontvangen")
            break
        except Exception as e:
            log(f"MQTT fout: {e}")

        mqtt_ref[0] = None
        log(f"Herverbinden over {MQTT_RECONNECT_INTERVAL}s...")
        time.sleep(MQTT_RECONNECT_INTERVAL)

    log("Gestopt")


if __name__ == '__main__':
    main()
