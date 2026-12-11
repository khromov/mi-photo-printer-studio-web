#!/usr/bin/env python3
"""pocket-print-rfcomm (Linux): the bridge's link to the printer, via BlueZ RFCOMM sockets.

    rfcomm.py list
        Paired Bluetooth devices as JSON on stdout: [{"name": ..., "address": "AA:BB:..."}].
        Asks `bluetoothctl` for the paired list; no scan.

    rfcomm.py connect <address> <channel>
        Opens RFCOMM channel <channel> to <address> and relays raw bytes: stdin -> printer,
        printer -> stdout. Status lines on stderr: READY mtu=0 / ERROR <stage> <detail> /
        CLOSED. EOF on stdin closes the socket (exit 0).

Standard library only (socket.AF_BLUETOOTH needs CPython built with BlueZ headers, which
distribution Pythons are). Same contract as the macOS helper.
"""
import errno
import json
import os
import re
import socket
import subprocess
import sys
import threading

ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
DEVICE = re.compile(r"^Device ([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}) (.*)$")
# connect() failures that mean the printer did not answer at all (off, asleep, out of range).
UNREACHABLE = {errno.EHOSTDOWN, errno.EHOSTUNREACH, errno.ETIMEDOUT}


def status(line):
    sys.stderr.write(line + "\n")
    sys.stderr.flush()


def write_all(fd, data):
    # os.write may take only part of the bytes; the rest must not be dropped.
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]


def paired_devices():
    # BlueZ >= 5.65 has `devices Paired`; older versions have `paired-devices`.
    for args in (["bluetoothctl", "devices", "Paired"], ["bluetoothctl", "paired-devices"]):
        try:
            out = subprocess.run(args, capture_output=True, text=True, timeout=10)
        except FileNotFoundError:
            status("bluetoothctl was not found: install BlueZ (the bluez package)")
            sys.exit(69)
        except (OSError, subprocess.TimeoutExpired):
            continue
        devices = []
        for line in ANSI.sub("", out.stdout).splitlines():
            match = DEVICE.match(line.strip())
            if match:
                devices.append({"name": match.group(2).strip(), "address": match.group(1).upper()})
        if out.returncode == 0 and devices:
            return devices
    return []


def connect(address, channel):
    try:
        sock = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_STREAM, socket.BTPROTO_RFCOMM)
    except (AttributeError, OSError) as error:
        status("ERROR socket %s" % error)
        sys.exit(4)
    sock.settimeout(30)
    try:
        sock.connect((address, channel))
    except socket.timeout:
        status("ERROR baseband timeout")
        sys.exit(3)
    except OSError as error:
        stage = "baseband" if error.errno in UNREACHABLE else "rfcomm"
        status("ERROR %s %s" % (stage, error.strerror or error))
        sys.exit(3 if stage == "baseband" else 4)
    sock.settimeout(None)
    status("READY mtu=0")

    def pump_stdin():
        while True:
            data = os.read(0, 4096)
            if not data:
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                finally:
                    sock.close()
                    os._exit(0)
            try:
                sock.sendall(data)
            except OSError as error:
                status("ERROR write %s" % error)
                os._exit(5)

    threading.Thread(target=pump_stdin, daemon=True).start()
    while True:
        try:
            data = sock.recv(4096)
        except OSError:
            data = b""
        if not data:
            status("CLOSED")
            os._exit(2)
        write_all(1, data)


def main():
    args = sys.argv[1:]
    if args == ["list"]:
        print(json.dumps(paired_devices()))
        return
    if len(args) == 3 and args[0] == "connect" and args[2].isdigit() and 1 <= int(args[2]) <= 30:
        connect(args[1], int(args[2]))
        return
    status("usage: rfcomm.py list | connect <address> <channel>")
    sys.exit(64)


if __name__ == "__main__":
    main()
