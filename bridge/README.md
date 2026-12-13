# pocket-print-bridge

Lets [Pocket Print for Xiaomi](https://khromov.github.io/mi-photo-printer-studio-web/) reach a
Xiaomi Portable Photo Printer 1S over Bluetooth when the browser can't do it alone.

```sh
npx pocket-print-bridge@latest
```

Pair the printer with your computer first (your system's Bluetooth settings), keep the bridge
running, and press **Connect over Bluetooth** in the app.

## Why it exists

The printer speaks its print protocol on Bluetooth RFCOMM channel 1, which it does not
advertise. Browsers can only open Bluetooth serial ports by service type, and on a Mac that
lookup lands on the printer's Apple accessory channel instead. The bridge opens channel 1 by
number and relays bytes between it and the web page.

## What it does, and does not

- Listens on `127.0.0.1` only (default port 47320) and accepts only the Pocket Print site, plus
  `http://localhost` / `127.0.0.1` pages for development (`--allow-origin` adds more).
- Lists and opens only photo printers **already paired** with this computer. It never scans.
- Passes on only the app's print-protocol frames (plaintext for a printer added to the Mi Home
  app, otherwise the legacy ones keyed from its address), checked against the same hard limits
  the app uses (no firmware, reset or service commands; photo jobs only). Plaintext needs
  0.2.0 or later; with an older bridge the app keeps to the legacy frames.
- One printer connection at a time; the printer is handed to the next one only once the
  previous link has closed. No network access, no accounts, nothing stored.

## Platforms

| OS | How it opens the channel | Needs |
| --- | --- | --- |
| macOS 12+ | `pocket-print-rfcomm`, a small Swift binary (IOBluetooth), included | the terminal app allowed to use Bluetooth (macOS asks once) |
| Linux | `rfcomm-linux.py`, Python 3 standard library (BlueZ sockets) | `python3`, `bluetoothctl` |
| Windows 10+ | `rfcomm-windows.ps1`, Windows PowerShell's built-in C# compiler (Winsock) | nothing extra |

The Linux and Windows helpers have not been tried on hardware yet. Problems:
<https://github.com/khromov/mi-photo-printer-studio-web/issues>

## Options

```
--port <n>            port on 127.0.0.1 (default 47320)
--allow-origin <url>  also accept pages from this origin (repeatable)
--verbose             log every connection and refusal
```

The published app only looks for the bridge on port 47320; `--port` is for development and tests.

## Developing

From the repository root (Vite there does the bundling):

```sh
npm run bridge          # build into bridge/dist and run it
npm run bridge:build    # build only: dist/cli.js (one dependency-free file), the helpers,
                        # and on a Mac the universal pocket-print-rfcomm binary
npm test                # includes bridge/src/*.test.ts (a fake platform, no radio)
cd bridge && npm install && npm run check   # type-check (needs @types/node, bridge-only)
```

Publish from a Mac, so `dist/` holds the macOS binary: `cd bridge && npm publish`
(`prepack` builds first; `npm pack --dry-run` shows what would ship).
