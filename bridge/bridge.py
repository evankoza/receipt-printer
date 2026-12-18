#!/usr/bin/env python3
"""Paper Mail bridge — keeps one receipt printer connected to the relay.

Runs anywhere the printer can be reached:
  - a Windows or Mac computer the printer is paired with over Bluetooth
    (it shows up as a serial/COM port), started automatically at login;
  - a Linux box or server, talking Bluetooth directly (no rfcomm binding
    needed), as a systemd service or a Docker container;
  - any machine with a USB/serial ESC/POS printer.

    bridge setup       first-time setup: paste the code you were sent, pick
                       the printer, print a test, optionally start at login
    bridge run         run in the foreground (what the autostart runs)
    bridge test        print a test receipt and exit
    bridge printers    list the printers it can see
    bridge install     start automatically (login item / systemd service)
    bridge uninstall   stop starting automatically
    bridge status      show the saved settings and whether it's installed

    bridge check       say in plain words whether everything is working

With no command (a double-click): if a file called paper-mail-code.txt with
the setup code in it lies next to the program, it sets itself up without
asking anything: finds the printer, prints a test, starts itself from then on.
Without that file it asks its way through setup. Once set up, a double-click
starts it again if it isn't running, and says how it's doing.

Settings live in a small JSON file (see `bridge status` for where). For
Docker or servers they can come from the environment instead:
    PAPER_MAIL_RELAY    the bridge setup code (wss://…/device?token=…)
    PAPER_MAIL_PRINTER  auto | COM5 | /dev/cu.MPT-II | /dev/ttyUSB0 | bt:AA:BB:CC:DD:EE:FF[/channel]
    PAPER_MAIL_BRIDGE_DIR  folder for settings and the log

Liveness is proven, never assumed: Windows happily buffers COM writes to a
printer that has powered off, so a write "succeeding" means nothing. The
only trustworthy signal is a DLE EOT 1 status query answered with a real
byte from the printer. We probe while idle and after every job; a job whose
probe fails is handed back to the relay with {"type":"requeue"} so it prints
when the printer returns, instead of being falsely acked done.

Job protocol (must match server/server.js):
  - Relay streams a job as binary chunks:
      [0..1] uint16 LE widthBytes (48)
      [2..3] uint16 LE rows in this chunk
      [4..7] uint32 LE jobId
      [8.. ] widthBytes*rows bitmap bytes
  - Then a text frame {"type":"jobEnd","id":N}.
  - Each chunk prints as a GS v 0 raster block; feed is blank raster rows
    (the MPT-II ignores ESC d); ack {"type":"done"|"error"|"requeue","id":N}.
  - {"type":"status","printer":bool} goes up every few seconds; the relay
    only dispatches jobs while printer=true.
"""

import asyncio
import json
import logging
import os
import platform
import re
import select
import shutil
import socket
import subprocess
import sys
import threading
import time
from logging.handlers import RotatingFileHandler
from pathlib import Path

import serial
import serial.tools.list_ports
# Explicit submodule imports: websockets loads these lazily, which PyInstaller
# can't see, so a packaged .exe would otherwise crash on start.
import websockets.exceptions
from websockets.asyncio.client import connect as ws_connect

APP = "Paper Mail Bridge"
SYSTEM = platform.system()          # Windows | Darwin | Linux
FROZEN = getattr(sys, "frozen", False)

WIDTH_BYTES = 48
FEED_RASTER_ROWS = 40     # ~0.5 cm tail so the print clears the head
BT_WRITE_CHUNK = 256      # pace SPP; printer buffer is small
BT_WRITE_DELAY = 0.03
STATUS_INTERVAL = 5
PROBE_TIMEOUT = 3         # idle probe: an idle printer answers in well under a second
# The MPT-II answers DLE EOT in-line, BEHIND buffered raster data — after a
# job the status byte only arrives once the head finishes printing. So the
# post-job probe must outwait the mechanics (a full 400-row job takes ~10 s;
# generous margin for a cold, slow head).
JOB_PROBE_TIMEOUT = 45
LOCK_PORT = 47613         # one bridge per machine: two would kick each other off the relay

# Bluetooth names cheap ESC/POS printers advertise; used to pick one automatically.
PRINTER_HINTS = re.compile(r"MPT|PRINTER|POS|PT-?\d|MTP|GOOJPRT|PERIPAGE|BLUETOOTH ?PRINTER|58MM|THERMAL", re.I)

log = logging.getLogger("bridge")
InvalidStatus = websockets.exceptions.InvalidStatus   # the relay answered HTTP, not a websocket


# ---------------------------------------------------------------- settings --

def data_dir() -> Path:
    if os.environ.get("PAPER_MAIL_BRIDGE_DIR"):
        d = Path(os.environ["PAPER_MAIL_BRIDGE_DIR"])
    elif SYSTEM == "Windows":
        # Not %APPDATA%: apps like the Claude desktop app get a private copy of
        # that, so they would look at different settings than this program.
        old = Path(os.environ.get("APPDATA", Path.home())) / "PaperMailBridge"
        d = old if (old / "bridge-config.json").exists() else Path.home() / "PaperMailBridge"
    elif SYSTEM == "Darwin":
        d = Path.home() / "Library" / "Application Support" / "PaperMailBridge"
    else:
        d = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "paper-mail-bridge"
    d.mkdir(parents=True, exist_ok=True)
    return d


CONFIG_FILE = None


def config_path() -> Path:
    return CONFIG_FILE or data_dir() / "bridge-config.json"


def load_config() -> dict:
    cfg = {}
    if config_path().exists():
        try:
            cfg = json.loads(config_path().read_text())
        except Exception as e:
            print(f"Couldn't read {config_path()}: {e}")
    if os.environ.get("PAPER_MAIL_RELAY"):
        cfg["relay"] = os.environ["PAPER_MAIL_RELAY"].strip()
    if os.environ.get("PAPER_MAIL_PRINTER"):
        cfg["printer"] = os.environ["PAPER_MAIL_PRINTER"].strip()
    cfg.setdefault("printer", "auto")
    return cfg


def save_config(cfg: dict):
    p = config_path()
    p.write_text(json.dumps(cfg, indent=2) + "\n")
    try:
        os.chmod(p, 0o600)    # it holds the printer's token
    except OSError:
        pass


def valid_relay(code: str) -> bool:
    return bool(re.match(r"^wss?://[^/\s]+/device\?token=[A-Za-z0-9]+$", code or ""))


def write_state(**now):
    """What the running bridge last knew, for `check` to read."""
    try:
        tmp = data_dir() / "state.tmp"
        tmp.write_text(json.dumps({**now, "at": time.time()}))
        os.replace(tmp, data_dir() / "state.json")
    except OSError:
        pass


def read_state() -> dict:
    """The running bridge's state, or {} if it hasn't reported for a while."""
    try:
        st = json.loads((data_dir() / "state.json").read_text())
        return st if time.time() - st["at"] < 90 else {}
    except Exception:
        return {}


def setup_logging(to_file=True):
    handlers = [logging.StreamHandler(sys.stdout)] if sys.stdout else []
    if to_file:
        handlers.append(RotatingFileHandler(data_dir() / "bridge.log", maxBytes=500_000, backupCount=2))
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", handlers=handlers, force=True)


# -------------------------------------------------------------- transports --
# Two ways to reach a printer: a serial port (the virtual COM port Windows or
# macOS creates for a paired Bluetooth printer, or a real USB/serial one), or
# a direct Bluetooth RFCOMM socket (Linux). Both look the same to the rest.

class SerialTransport:
    def __init__(self, port):
        self.name = port
        self.s = serial.Serial(port, 115200, timeout=5, write_timeout=15)

    def write(self, data):
        self.s.write(data)
        self.s.flush()

    def drain_input(self):
        self.s.reset_input_buffer()

    def read_available(self):
        n = self.s.in_waiting
        return self.s.read(n) if n else b""

    def close(self):
        self.s.close()


class RfcommTransport:
    def __init__(self, mac, channel=1):
        if not hasattr(socket, "AF_BLUETOOTH"):
            raise OSError("this Python was built without Bluetooth sockets — run the bridge with the system's "
                          "own Python (e.g. /usr/bin/python3), or bind the printer to /dev/rfcomm0 and use that")
        self.name = f"bt:{mac}/{channel}"
        self.s = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_STREAM, socket.BTPROTO_RFCOMM)
        self.s.settimeout(10)
        try:
            self.s.connect((mac, channel))
        except Exception:
            self.s.close()
            raise
        self.s.settimeout(15)

    def write(self, data):
        self.s.sendall(data)

    def drain_input(self):
        while select.select([self.s], [], [], 0)[0]:
            if not self.s.recv(4096):
                raise OSError("printer closed the connection")

    def read_available(self):
        if select.select([self.s], [], [], 0)[0]:
            data = self.s.recv(4096)
            if not data:
                raise OSError("printer closed the connection")
            return data
        return b""

    def close(self):
        self.s.close()


def parse_bt(spec):
    m = re.match(r"^bt:([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})(?:/(\d+))?$", spec or "")
    return (m.group(1).upper(), int(m.group(2) or 1)) if m else None


def open_transport(spec):
    bt = parse_bt(spec)
    if bt:
        return RfcommTransport(*bt)
    return SerialTransport(spec)


# --------------------------------------------------------------- discovery --

def paired_bluetooth_linux():
    """[(mac, name)] of devices BlueZ has paired, via bluetoothctl."""
    if not shutil.which("bluetoothctl"):
        return []
    out = ""
    for args in (["bluetoothctl", "devices", "Paired"], ["bluetoothctl", "paired-devices"]):
        try:
            out = subprocess.run(args, capture_output=True, text=True, timeout=8).stdout
        except Exception:
            continue
        if out.strip():
            break
    found = []
    for line in out.splitlines():
        m = re.match(r"^Device ([0-9A-F:]{17}) (.*)$", line.strip(), re.I)
        if m:
            found.append((m.group(1).upper(), m.group(2).strip()))
    return found


def windows_bt_name(mac):
    """The name a paired Bluetooth device goes by ("MPT-II"), or ""."""
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                            rf"SYSTEM\CurrentControlSet\Services\BTHPORT\Parameters\Devices\{mac.lower()}") as k:
            return bytes(winreg.QueryValueEx(k, "Name")[0]).split(b"\0")[0].decode("utf-8", "replace").strip()
    except Exception:
        return ""


def windows_bt_mac(hwid):
    """The other end's address, from a Bluetooth COM port's hardware id."""
    m = re.search(r"&([0-9A-F]{12})_", (hwid or "").upper())
    return m.group(1) if m else ""


def candidates():
    """Every printer this machine might reach: [(spec, description, likely)]."""
    out = []
    for p in serial.tools.list_ports.comports():
        hwid = (p.hwid or "").upper()
        desc = f"{p.device} — {p.description or ''}".strip(" —")
        if SYSTEM == "Windows":
            if "BTHENUM" in hwid:
                # The outgoing SPP port carries the remote MAC in its hwid;
                # the incoming one has 000000000000 and is useless to us.
                if "000000000000" in hwid:
                    continue
                name = windows_bt_name(windows_bt_mac(hwid))
                # 2 = named like a printer, 1 = some other Bluetooth device
                out.append((p.device, f"{name or 'Bluetooth device'} on {p.device}",
                            2 if PRINTER_HINTS.search(name) else 1))
            else:
                out.append((p.device, desc, False))
        elif SYSTEM == "Darwin":
            if not p.device.startswith("/dev/cu."):
                continue
            if re.search(r"Bluetooth-Incoming-Port|debug-console|wlan", p.device, re.I):
                continue
            out.append((p.device, desc, bool(PRINTER_HINTS.search(p.device))))
        else:
            if re.match(r"^/dev/ttyS\d+$", p.device):   # the motherboard's legacy UARTs: never a printer
                continue
            out.append((p.device, desc, "rfcomm" in p.device))
    if SYSTEM == "Linux" and hasattr(socket, "AF_BLUETOOTH"):
        for mac, name in paired_bluetooth_linux():
            out.append((f"bt:{mac}", f"{name} ({mac}, Bluetooth)", bool(PRINTER_HINTS.search(name))))
    # likely printers first
    return sorted(out, key=lambda c: -int(c[2]))


def lasting_spec(spec):
    """Windows can give a printer a new COM number when it's paired again, so
    remember it by its Bluetooth address instead where there is one."""
    if SYSTEM == "Windows":
        for p in serial.tools.list_ports.comports():
            if p.device == spec and windows_bt_mac(p.hwid):
                return f"btport:{windows_bt_mac(p.hwid)}"
    return spec


def resolve_spec(spec):
    """The port to open for a saved printer, or None if it isn't there."""
    if spec == "auto":
        return resolve_auto()
    if spec.startswith("btport:"):
        for p in serial.tools.list_ports.comports():
            if windows_bt_mac(p.hwid) == spec[7:]:
                return p.device
        return None
    return spec


def resolve_auto():
    likely = [c for c in candidates() if c[2]]
    return likely[0][0] if likely else None


# ----------------------------------------------------------------- printer --

printer = None                   # open transport or None
printer_lock = threading.Lock()  # probes and job writes must never interleave


def probe(timeout=PROBE_TIMEOUT):
    """DLE EOT 1: ask the printer for its status byte. A response can only
    come from a live, connected printer — buffers can't counterfeit it.
    Measured quirk: a query landing while the head is busy is DISCARDED, not
    queued — so re-ask every couple of seconds instead of asking once. The
    first answered query after a job doubles as proof the job was digested."""
    try:
        with printer_lock:
            end = time.time() + timeout
            while time.time() < end:
                printer.drain_input()
                printer.write(b"\x10\x04\x01")
                attempt_end = min(time.time() + 2, end)
                while time.time() < attempt_end:
                    if printer.read_available():
                        return True
                    time.sleep(0.05)
            return False
    except Exception:
        return False


def printer_connect(spec):
    global printer
    target = resolve_spec(spec)
    if not target:
        raise OSError("no printer found — is it paired and switched on? (try: bridge printers)")
    t = open_transport(target)
    try:
        t.write(b"\x1b\x40")  # ESC @ init
    except Exception:
        t.close()
        raise
    printer = t
    if not probe():           # opening a BT port can succeed with nobody home
        printer = None
        t.close()
        raise OSError(f"{target} opened but the printer did not answer (switched off?)")
    log.info(f"printer connected on {target}")


def printer_close():
    global printer
    if printer:
        try:
            printer.close()
        except Exception:
            pass
        printer = None


def printer_write_all(data: bytes):
    with printer_lock:
        view = memoryview(data)
        while view:
            printer.write(bytes(view[:BT_WRITE_CHUNK]))
            view = view[BT_WRITE_CHUNK:]
            time.sleep(BT_WRITE_DELAY)


def raster(rows: int, bits: bytes) -> bytes:
    return bytes([0x1D, 0x76, 0x30, 0x00, WIDTH_BYTES & 0xFF, WIDTH_BYTES >> 8, rows & 0xFF, rows >> 8]) + bits


def print_chunk(rows: int, bits: bytes):
    printer_write_all(raster(rows, bits))


def feed_paper():
    printer_write_all(raster(FEED_RASTER_ROWS, bytes(WIDTH_BYTES * FEED_RASTER_ROWS)))


# A tiny 5x7 font (2x) for the test receipt — no image libraries needed.
FONT = {
    "A": "01110100011000111111100011000110001", "B": "11110100011000111110100011000111110",
    "C": "01110100011000010000100001000101110", "D": "11110100011000110001100011000111110",
    "E": "11111100001000011110100001000011111", "F": "11111100001000011110100001000010000",
    "G": "01110100011000010111100011000101111", "H": "10001100011000111111100011000110001",
    "I": "01110001000010000100001000010001110", "J": "00111000100001000010000101001001100",
    "K": "10001100101010011000101001001010001", "L": "10000100001000010000100001000011111",
    "M": "10001110111010110101100011000110001", "N": "10001100011100110101100111000110001",
    "O": "01110100011000110001100011000101110", "P": "11110100011000111110100001000010000",
    "Q": "01110100011000110001101011001001101", "R": "11110100011000111110101001001010001",
    "S": "01111100001000001110000010000111110", "T": "11111001000010000100001000010000100",
    "U": "10001100011000110001100011000101110", "V": "10001100011000110001100010101000100",
    "W": "10001100011000110101101011010101010", "X": "10001100010101000100010101000110001",
    "Y": "10001100010101000100001000010000100", "Z": "11111000010001000100010001000011111",
    "0": "01110100011001110101110011000101110", "1": "00100011000010000100001000010001110",
    "2": "01110100010000100010001000100011111", "3": "11111000100010000010000011000101110",
    "4": "00010001100101010010111110001000010", "5": "11111100001111000001000011000101110",
    "6": "00110010001000011110100011000101110", "7": "11111000010001000100010000100001000",
    "8": "01110100011000101110100011000101110", "9": "01110100011000101111000010001001100",
    "-": "00000000000000011111000000000000000", " ": "00000000000000000000000000000000000",
    ":": "00000011000110000000011000110000000", ".": "00000000000000000000000000110001100",
    "!": "00100001000010000100001000000000100",
}


def text_raster(lines, scale=2, pad=6):
    line_h = 7 * scale + pad * 2
    buf = bytearray(WIDTH_BYTES * line_h * len(lines))
    for li, text in enumerate(lines):
        chars = [c for c in text.upper() if c in FONT][:32]
        cw = 6 * scale
        x0 = max(0, (384 - len(chars) * cw + scale) // 2)
        for ci, c in enumerate(chars):
            g = FONT[c]
            for gy in range(7):
                for gx in range(5):
                    if g[gy * 5 + gx] != "1":
                        continue
                    for sy in range(scale):
                        for sx in range(scale):
                            px, py = x0 + ci * cw + gx * scale + sx, li * line_h + pad + gy * scale + sy
                            if px < 384:
                                buf[py * WIDTH_BYTES + (px >> 3)] |= 0x80 >> (px & 7)
    return len(buf) // WIDTH_BYTES, bytes(buf)


def print_test():
    rows, bits = text_raster(["PAPER MAIL", "", "THIS PRINTER IS", "CONNECTED!", "",
                              time.strftime("%b %d %I:%M %p").upper()])
    print_chunk(rows, bits)
    feed_paper()
    return probe(JOB_PROBE_TIMEOUT)


# ------------------------------------------------------------------ bridge --

async def bridge(cfg):
    failed_job = 0    # real error (bad dimensions) — relay should mark it failed
    requeue_job = 0   # printer trouble — relay should put it back in the queue
    printing = False
    last_err = None
    async with ws_connect(cfg["relay"], ping_interval=20, ping_timeout=20,
                                  max_size=2**22, open_timeout=20) as ws:
        log.info("relay connected")
        RECONNECT["delay"] = 5      # it works: if it drops later, come back quickly

        async def send_status():
            write_state(relay=True, printer=printer is not None, note=last_err or "")
            await ws.send(json.dumps({"type": "status", "printer": printer is not None}))

        async def status_loop():
            nonlocal last_err
            while True:
                if printer is None:
                    try:
                        await asyncio.to_thread(printer_connect, cfg["printer"])
                        last_err = None
                    except Exception as e:
                        if str(e) != last_err:   # don't fill the log with the same line
                            log.info(f"printer not reachable: {e}")
                            last_err = str(e)
                elif not printing:
                    if not await asyncio.to_thread(probe):
                        log.info("printer stopped answering, marking offline")
                        printer_close()
                await send_status()
                await asyncio.sleep(STATUS_INTERVAL)

        status_task = asyncio.create_task(status_loop())
        try:
            async for msg in ws:
                if isinstance(msg, bytes):
                    if len(msg) < 8:
                        continue
                    width = msg[0] | (msg[1] << 8)
                    rows = msg[2] | (msg[3] << 8)
                    job_id = int.from_bytes(msg[4:8], "little")
                    if job_id in (failed_job, requeue_job):
                        continue
                    if width != WIDTH_BYTES or len(msg) - 8 != width * rows:
                        failed_job = job_id
                        continue
                    if printer is None:
                        requeue_job = job_id
                        continue
                    printing = True
                    try:
                        await asyncio.to_thread(print_chunk, rows, bytes(msg[8:]))
                    except Exception as e:
                        log.info(f"print write failed: {e}")
                        printer_close()
                        requeue_job = job_id
                else:
                    m = json.loads(msg)
                    if m.get("type") == "jobEnd":
                        job_id = m["id"]
                        if job_id == failed_job:
                            reply = {"type": "error", "id": job_id, "message": "bad job data"}
                        elif job_id == requeue_job or printer is None:
                            reply = {"type": "requeue", "id": job_id}
                            log.info(f"job {job_id} handed back (printer offline)")
                        else:
                            try:
                                await asyncio.to_thread(feed_paper)
                            except Exception as e:
                                log.info(f"feed write failed: {e}")
                            # the verdict: the status byte only arrives after
                            # the head finishes, so this outwaits the mechanics
                            if await asyncio.to_thread(probe, JOB_PROBE_TIMEOUT):
                                reply = {"type": "done", "id": job_id}
                                log.info(f"job {job_id} done")
                            else:
                                log.info(f"job {job_id} unconfirmed — printer gone, handing back for reprint")
                                printer_close()
                                reply = {"type": "requeue", "id": job_id}
                        printing = False
                        # forget this id: when the relay re-dispatches the
                        # requeued job it must print, not be skipped again
                        failed_job = requeue_job = 0
                        await send_status()   # printer=false halts dispatch now
                        await ws.send(json.dumps(reply))
        finally:
            status_task.cancel()


def single_instance():
    """Hold a localhost port for as long as we run; a second copy can't."""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.bind(("127.0.0.1", LOCK_PORT))
        s.listen(1)
        return s
    except OSError:
        s.close()
        return None


RECONNECT = {"delay": 5}


async def run_forever(cfg):
    while True:
        why = "the connection dropped"
        try:
            await bridge(cfg)
        except InvalidStatus as e:
            why = f"relay refused the connection ({e}) — is the address right?"
        except websockets.exceptions.ConnectionClosed as e:
            code = e.rcvd.code if e.rcvd else None
            if code == 4001:
                why = "the relay doesn't recognise this printer's token — run setup with a new code"
                RECONNECT["delay"] = 60
            elif code == 4000:
                why = "another bridge for this printer connected elsewhere; retrying in a minute"
                RECONNECT["delay"] = 60
            else:
                why = f"relay connection dropped: {e}"
        except Exception as e:
            why = f"relay connection dropped: {e}"
        log.info(why)
        printer_close()
        write_state(relay=False, printer=False, note=why)
        await asyncio.sleep(RECONNECT["delay"])
        RECONNECT["delay"] = min(30 if RECONNECT["delay"] < 60 else 60, RECONNECT["delay"] * 2)


def cmd_run():
    cfg = load_config()
    if not valid_relay(cfg.get("relay", "")):
        print("Not set up yet — run:  bridge setup")
        return 2
    lock = single_instance()
    if not lock:
        print("The bridge is already running on this computer (probably started automatically).")
        if FROZEN and SYSTEM == "Windows":
            ask("Press Enter to close this window")
        return 0
    setup_logging()
    log.info(f"{APP} starting; printer: {cfg['printer']}; relay: {cfg['relay'].split('?')[0]}")
    try:
        asyncio.run(run_forever(cfg))
    except KeyboardInterrupt:
        pass
    return 0


# ------------------------------------------------------------ autostart --

def self_command():
    """How to start this program again, as a list of arguments."""
    if FROZEN:
        return [sys.executable]
    return [sys.executable, str(Path(__file__).resolve())]


def installed_command():
    """self_command(), but a downloaded single-file build is first copied
    next to its settings, so autostart survives the download being deleted."""
    if not FROZEN:
        return self_command()
    home = data_dir() / Path(sys.executable).name
    if Path(sys.executable).resolve() != home.resolve():
        try:
            shutil.copy2(sys.executable, home)
        except OSError as e:            # e.g. the installed copy is running right now
            if not home.exists():
                print(f"(couldn't copy the program to {home}: {e}; using it where it is)")
                return self_command()
    return [str(home)]


def windows_startup_file():
    return Path(os.environ["APPDATA"]) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup" / "Paper Mail Bridge.vbs"


MAC_PLIST = Path.home() / "Library" / "LaunchAgents" / "com.papermail.bridge.plist"
LINUX_UNIT = "paper-mail-bridge.service"


def linux_unit_path():
    if os.geteuid() == 0:
        return Path("/etc/systemd/system") / LINUX_UNIT
    return Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "systemd" / "user" / LINUX_UNIT


def installed():
    if SYSTEM == "Windows":
        return windows_startup_file().exists()
    if SYSTEM == "Darwin":
        return MAC_PLIST.exists()
    return linux_unit_path().exists()


def cmd_install():
    cmd = installed_command()
    if SYSTEM == "Windows":
        exe = cmd[0]
        if not FROZEN:  # pythonw: no console window
            w = Path(exe).with_name("pythonw.exe")
            exe = str(w) if w.exists() else exe
        args = " ".join(f'""{a}""' for a in [exe, *cmd[1:], "run"])
        # window style 0 = hidden, False = don't wait
        windows_startup_file().write_text(f'CreateObject("WScript.Shell").Run "{args}", 0, False\r\n')
        subprocess.Popen(["wscript.exe", str(windows_startup_file())])
        print("Installed: the bridge now starts by itself whenever you log in to Windows,")
        print("and it's running in the background now. (Remove with:  bridge uninstall)")
    elif SYSTEM == "Darwin":
        MAC_PLIST.parent.mkdir(parents=True, exist_ok=True)
        prog = "".join(f"<string>{a}</string>" for a in [*cmd, "run"])
        MAC_PLIST.write_text(f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.papermail.bridge</string>
  <key>ProgramArguments</key><array>{prog}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>{data_dir() / 'bridge-stderr.log'}</string>
</dict></plist>
""")
        subprocess.run(["launchctl", "unload", str(MAC_PLIST)], capture_output=True)
        subprocess.run(["launchctl", "load", "-w", str(MAC_PLIST)])
        print("Installed: the bridge starts whenever you log in, and it's running now.")
    else:
        unit = linux_unit_path()
        unit.parent.mkdir(parents=True, exist_ok=True)
        system = os.geteuid() == 0
        exec_start = " ".join(f'"{a}"' if " " in a else a for a in [*cmd, "run"])
        unit.write_text(f"""[Unit]
Description={APP} (receipt printer <-> relay)
After=network-online.target bluetooth.target
Wants=network-online.target

[Service]
Type=simple
Environment=PAPER_MAIL_BRIDGE_DIR={data_dir()}
Environment=PYTHONUNBUFFERED=1
ExecStart={exec_start}
Restart=always
RestartSec=10

[Install]
WantedBy={'multi-user.target' if system else 'default.target'}
""")
        sc = ["systemctl"] if system else ["systemctl", "--user"]
        subprocess.run([*sc, "daemon-reload"])
        subprocess.run([*sc, "enable", "--now", LINUX_UNIT])
        print(f"Installed {unit} and started it.")
        print(f"Logs:  journalctl {'' if system else '--user '}-u {LINUX_UNIT} -f")
        if not system:
            print("So it keeps running while you're logged out, run once:  sudo loginctl enable-linger $USER")
    return 0


def cmd_uninstall():
    if SYSTEM == "Windows":
        f = windows_startup_file()
        if f.exists():
            f.unlink()
        print("Removed from startup. (A copy running right now keeps going until you log out"
              " or end it in Task Manager.)")
    elif SYSTEM == "Darwin":
        if MAC_PLIST.exists():
            subprocess.run(["launchctl", "unload", "-w", str(MAC_PLIST)])
            MAC_PLIST.unlink()
        print("Removed from login items and stopped.")
    else:
        unit = linux_unit_path()
        sc = ["systemctl"] if os.geteuid() == 0 else ["systemctl", "--user"]
        subprocess.run([*sc, "disable", "--now", LINUX_UNIT])
        if unit.exists():
            unit.unlink()
        subprocess.run([*sc, "daemon-reload"])
        print("Service stopped and removed.")
    return 0


# ------------------------------------------------------------------- setup --

def ask(prompt, default=""):
    try:
        ans = input(f"{prompt}{f' [{default}]' if default else ''}: ").strip()
    except EOFError:            # input closed (not a person at a keyboard): stop, don't loop
        print("\nSetup cancelled.")
        sys.exit(1)
    return ans or default


def yes(prompt, default=True):
    return ask(f"{prompt} ({'Y/n' if default else 'y/N'})", "").lower() in (("", "y", "yes") if default else ("y", "yes"))


async def check_relay(code):
    """None if the relay accepts this code, else a reason."""
    try:
        async with ws_connect(code, open_timeout=15) as ws:
            await ws.send(json.dumps({"type": "status", "printer": False}))
            try:
                await asyncio.wait_for(ws.recv(), 2)
            except asyncio.TimeoutError:
                return None          # still open after 2 s: accepted
    except websockets.exceptions.ConnectionClosed as e:
        if e.rcvd and e.rcvd.code == 4001:
            return "the relay didn't recognise that code (ask for a fresh one)"
        if e.rcvd and e.rcvd.code == 4000:
            return None              # accepted, then replaced by our own second connection
        return f"connection closed: {e}"
    except Exception as e:
        return str(e)
    return None


def linux_pair_helper():
    if not shutil.which("bluetoothctl"):
        print("  bluetoothctl isn't installed (Debian/Ubuntu: sudo apt install bluez).")
        return
    print("\nScanning for Bluetooth devices for 15 seconds — make sure the printer is switched on…")
    subprocess.run(["bluetoothctl", "--timeout", "15", "scan", "on"], capture_output=True)
    out = subprocess.run(["bluetoothctl", "devices"], capture_output=True, text=True).stdout
    devs = [m.groups() for m in re.finditer(r"Device ([0-9A-F:]{17}) (.*)", out, re.I)]
    if not devs:
        print("  Nothing found. Is Bluetooth on? (bluetoothctl power on)")
        return
    devs.sort(key=lambda d: not PRINTER_HINTS.search(d[1]))
    for i, (mac, name) in enumerate(devs, 1):
        print(f"  {i}. {name}  ({mac})")
    pick = ask("Which one is the printer? (number, or Enter to skip)")
    if not pick.isdigit() or not 1 <= int(pick) <= len(devs):
        return
    mac = devs[int(pick) - 1][0]
    print("Pairing… if it asks for a PIN, it's usually 0000 or 1234.")
    subprocess.run(["bluetoothctl", "pair", mac])
    subprocess.run(["bluetoothctl", "trust", mac])


def cmd_setup():
    print(f"\n=== {APP} setup ===\n")
    cfg = load_config()

    # 1. the relay
    while True:
        code = ask("Paste the bridge setup code you were sent (starts with wss://)", cfg.get("relay", ""))
        if not valid_relay(code):
            print("  That doesn't look right — it should look like wss://something/device?token=…\n")
            continue
        print("  Checking it with the relay…")
        err = asyncio.run(check_relay(code))
        if err:
            print(f"  Couldn't connect: {err}")
            if not yes("  Use it anyway?", False):
                continue
        else:
            print("  ✓ The relay knows this printer.")
        cfg["relay"] = code
        break

    # 2. the printer
    global printer
    while True:
        print("\nLooking for printers…")
        found = candidates()
        if SYSTEM == "Linux" and not any(c[0].startswith("bt:") for c in found) and hasattr(socket, "AF_BLUETOOTH"):
            print("  No paired Bluetooth printer yet.")
            if yes("  Scan and pair one now?"):
                linux_pair_helper()
                found = candidates()
        if not found:
            print("  No printers found.")
            if SYSTEM == "Windows":
                print("  Pair it first: Settings → Bluetooth & devices → Add device → Bluetooth,")
                print("  pick the printer (PIN is usually 0000 or 1234), then come back here.")
            elif SYSTEM == "Darwin":
                print("  Pair it first in System Settings → Bluetooth (PIN usually 0000 or 1234).")
            pick = ask("Press Enter to look again (or type a port name / bt:address)")
        else:
            for i, (spec, desc, likely) in enumerate(found, 1):
                print(f"  {i}. {desc}{'   ← looks like a printer' if likely else ''}")
            print("  r. look again        (or type a port name / bt:XX:XX:XX:XX:XX:XX yourself)")
            pick = ask("Which one is your receipt printer?", "1")
        if pick.isdigit() and 1 <= int(pick) <= len(found):
            spec = found[int(pick) - 1][0]
        elif parse_bt(pick) or re.match(r"^(COM\d+|/dev/\S+)$", pick, re.I):
            spec = pick
        else:
            continue
        print(f"  Connecting to {spec}… (switch the printer on if it isn't)")
        try:
            printer_connect(spec)
        except Exception as e:
            print(f"  ✗ {e}")
            if yes("  Try a different one?"):
                continue
            if not yes("  Save it anyway and keep trying in the background?", False):
                continue
            cfg["printer"] = spec
            break
        print("  ✓ The printer answered. Printing a test receipt…")
        ok = print_test()
        printer_close()
        print("  ✓ Test receipt printed." if ok else "  The printer stopped answering during the test.")
        if not yes("  Did a receipt come out?"):
            if yes("  Try a different one?"):
                continue
        cfg["printer"] = lasting_spec(spec)
        break

    save_config(cfg)
    print(f"\nSaved settings to {config_path()}")

    # 3. autostart
    if os.environ.get("PAPER_MAIL_IN_DOCKER"):
        print("Running in Docker — the container's restart policy keeps it going.")
        return 0
    if yes("\nStart the bridge automatically from now on (recommended)?"):
        cmd_install()
        print("\nAll done! Messages sent to this printer will print whenever it's on.")
    elif yes("Run it now in this window instead?"):
        return cmd_run()
    return 0


# ---------------------------------------------------- setup without questions --

CODE_FILE = "paper-mail-code.txt"


def code_from_file():
    """The setup code from paper-mail-code.txt next to the program, or ""."""
    here = Path(sys.executable if FROZEN else __file__).resolve().parent
    for f in (here / CODE_FILE, here / (CODE_FILE + ".txt")):     # Windows hides a doubled .txt
        try:
            raw = f.read_bytes()
        except OSError:
            continue
        # Notepad and PowerShell like to save UTF-16
        text = raw.decode("utf-16" if raw[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8-sig", "replace")
        m = re.search(r"wss?://[^/\s]+/device\?token=[A-Za-z0-9]+", text)
        if m:
            return m.group(0)
    return ""


def open_bluetooth_settings():
    try:
        if SYSTEM == "Windows":
            os.startfile("ms-settings:bluetooth")
        elif SYSTEM == "Darwin":
            subprocess.run(["open", "x-apple.systempreferences:com.apple.BluetoothSettings"], capture_output=True)
    except Exception:
        pass


def find_printer(give_up_after=3600):
    """Try every likely printer until one really answers. Connects to it and
    returns its spec, or None after an hour."""
    end = time.time() + give_up_after
    said, opened = None, False
    while time.time() < end:
        found = [c for c in candidates() if c[2]]
        for spec, desc, _ in found:
            print(f"   Trying {desc}...")
            try:
                printer_connect(spec)
                return spec
            except Exception as e:
                log.info(f"{spec}: {e}")
        stage = "silent" if found else "none"
        if stage != said:
            said = stage
            if found:
                print("\n   It's connected to this computer but isn't answering. Please check that:")
                print("     - the printer is switched on and charged")
                print("     - it's close to this computer")
                print("     - no phone is connected to it")
            else:
                print("\n   This computer doesn't know the printer yet. Please:")
                print("     1. Switch the printer on.")
                if SYSTEM == "Windows":
                    print("     2. In the Bluetooth window that just opened, choose Add device, then Bluetooth.")
                elif SYSTEM == "Darwin":
                    print("     2. Look in the Bluetooth settings that just opened.")
                else:
                    print("     2. Pair it in this computer's Bluetooth settings.")
                print("     3. Pick the printer. It's often called MPT-11, MPT-II, or something with Printer in it.")
                print("     4. If it asks for a PIN, type 0000. If that's wrong, try 1234.")
            print("   Leave this window open. It carries on by itself once the printer answers.\n")
        if not found and not opened:
            opened = True
            open_bluetooth_settings()
        time.sleep(4)
    return None


def wait_until_working(since, seconds=75):
    """Wait for the background bridge to report that everything is connected."""
    end = time.time() + seconds
    while time.time() < end:
        st = read_state()
        if st.get("at", 0) >= since and st.get("relay") and st.get("printer"):
            return True
        time.sleep(1)
    return False


def cmd_quick(code):
    """Everything setup does, without asking anything."""
    global printer
    logging.getLogger().setLevel(logging.WARNING)
    print(f"\n=== {APP} ===\n\nSetting up your printer. This takes a minute or two.\n")

    print("1. Connecting to Paper Mail...")
    said = False
    while True:
        err = asyncio.run(check_relay(code))
        if not err:
            break
        if "recognise" in err:
            print("   The code in paper-mail-code.txt isn't accepted. Ask for a fresh setup file.")
            return 1
        if not said:
            print(f"   Can't reach it yet. Is this computer online? Still trying... ({err})")
            said = True
        time.sleep(8)
    print("   OK\n")

    print("2. Looking for the printer...")
    while True:
        spec = find_printer()
        if not spec:
            print("   Gave up looking. Open this program again when the printer is ready.")
            return 1
        print("   Found it. Printing a test receipt...")
        ok = print_test()
        printer_close()
        if ok:
            break
        print("   It stopped answering halfway. Is there paper in it, and is it charged? Trying again...\n")
        time.sleep(5)
    print("   OK\n")

    cfg = load_config()
    cfg.update(relay=code, printer=lasting_spec(spec))
    save_config(cfg)

    print("3. Making it start by itself...")
    return start_and_confirm()


def start_and_confirm():
    since = time.time()
    cmd_install()
    if wait_until_working(since):
        print("\nALL DONE. The printer is connected, and messages will print by themselves.")
        print("You can close this window.")
        return 0
    print("\nIt's installed, but it isn't fully connected yet:")
    return cmd_check()


def cmd_check():
    """Plain words on how things are, for a person or for their Claude."""
    cfg = load_config()
    if not valid_relay(cfg.get("relay", "")):
        print("NOT SET UP: open the program and let it finish setting up.")
        return 1
    lock = single_instance()
    if lock:
        lock.close()
        print("NOT RUNNING: open the program again and it will start by itself.")
        return 1
    st = read_state()
    if not st:
        print("STARTING: it's running but hasn't reported yet. Look again in a minute.")
        return 1
    if not st["relay"]:
        print(f"NO CONNECTION to Paper Mail: {st['note']}")
        print("Check this computer's internet. It keeps trying by itself.")
        return 1
    if not st["printer"]:
        print(f"PRINTER NOT ANSWERING: {st['note'] or 'still looking for it'}")
        print("Switch it on, charge it, bring it closer. It reconnects by itself.")
        return 1
    print("WORKING: connected to Paper Mail, and the printer answers.")
    return 0


# --------------------------------------------------------------- the rest --

def cmd_printers():
    found = candidates()
    if not found:
        print("No printers found.")
    for spec, desc, likely in found:
        print(f"{spec:28} {desc}{'   ← looks like a printer' if likely else ''}")
    return 0


def cmd_test():
    cfg = load_config()
    try:
        printer_connect(cfg["printer"])
    except Exception as e:
        print(f"✗ {e}")
        return 1
    if single_instance() is None:
        print("(Note: the background bridge is also running; if this fails, that's why.)")
    ok = print_test()
    printer_close()
    print("✓ Test receipt printed." if ok else "✗ Sent, but the printer didn't confirm it.")
    return 0 if ok else 1


def cmd_status():
    cfg = load_config()
    relay = cfg.get("relay", "")
    print(f"Settings file: {config_path()}{'' if config_path().exists() else ' (none yet)'}")
    print(f"Relay:         {relay.split('?')[0] if relay else '(not set — run setup)'}")
    print(f"Printer:       {cfg['printer']}")
    print(f"Starts itself: {'yes' if installed() else 'no'}")
    print(f"Running now:   {'no' if single_instance() else 'yes'}")
    print(f"Log:           {data_dir() / 'bridge.log'}")
    return 0


def main():
    global CONFIG_FILE
    for stream in (sys.stdout, sys.stderr):     # piped output on Windows can't encode every character
        if stream and hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    args = sys.argv[1:]
    if "--config" in args:
        i = args.index("--config")
        CONFIG_FILE = Path(args[i + 1])
        del args[i:i + 2]
    cmd = args[0] if args else None
    commands = {"setup": cmd_setup, "run": cmd_run, "test": cmd_test, "printers": cmd_printers,
                "install": cmd_install, "uninstall": cmd_uninstall, "status": cmd_status, "check": cmd_check}
    if cmd is None:
        # double-clicked
        configured = valid_relay(load_config().get("relay", ""))
        code = code_from_file()
        if configured and not FROZEN:
            return cmd_run()
        try:
            if configured:
                lock = single_instance()
                if lock:
                    lock.close()
                    rc = start_and_confirm()
                else:
                    rc = cmd_check()
            else:
                rc = cmd_quick(code) if code else cmd_setup()
        except KeyboardInterrupt:
            return 1
        except Exception as ex:        # never let the window vanish with the reason in it
            print(f"\nSomething went wrong: {type(ex).__name__}: {ex}")
            rc = 1
        if FROZEN and SYSTEM == "Windows" and sys.stdin and sys.stdin.isatty():
            ask("\nPress Enter to close this window")
        return rc
    if cmd not in commands:
        print(__doc__)
        return 2
    return commands[cmd]() or 0


if __name__ == "__main__":
    sys.exit(main())
