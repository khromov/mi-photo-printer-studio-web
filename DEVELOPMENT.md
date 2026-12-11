# Developer notes

Pocket Print for Xiaomi prints on a Xiaomi Portable Photo Printer 1S over **WebUSB**, and
connects over **Bluetooth** (directly through Web Serial where the browser can, otherwise
through a small local bridge; see [Bluetooth](#bluetooth)). It is
SvelteKit + Svelte 5 + TypeScript, built as a static site (`adapter-static`, `ssr = false`).
Everything runs in the browser tab; the photo is never uploaded. For using the app, see the
[README](README.md).

## Run it

```sh
npm install
npm run dev        # http://localhost:5173, open it in Chrome or Edge
npm test           # unit tests (Vitest, mock USB device, no hardware touched)
npm run check      # svelte-check / TypeScript
npm run build      # static site in build/, host it anywhere with HTTPS
```

Without a printer you can still load a photo and check the crop, the preview and the tone
controls in any browser. Connecting and printing need the real printer.

## Deploy

Pushes to `main` (or a manual run) go through
[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml): `npm ci`, `npm run check`,
`npm test`, then `npm run build` with `BASE_PATH=/<repository name>`, and the `build/` folder is
published with `actions/upload-pages-artifact` and `actions/deploy-pages`. The Advanced panel
shows which commit is live: the build bakes in `GITHUB_SHA` (local builds say "dev"). In the repository
settings, **Pages → Source** must be **GitHub Actions**.

GitHub Pages serves the site from a sub-path, so `vite.config.ts` reads `BASE_PATH` from the
environment into SvelteKit's `paths.base`. It must be empty or start with `/` (the build fails
otherwise). Locally it is unset, so `npm run dev` and `npm run preview` work at the root. To
build exactly what Pages gets: `BASE_PATH=/mi-photo-printer-studio-web npm run build`.

Live: <https://khromov.github.io/mi-photo-printer-studio-web/>

## Browser requirements

- Chrome or Edge (any Chromium with WebUSB). Firefox and Safari have no WebUSB; the editor
  and preview still work there.
- A secure context: `https://` or `http://localhost`.
- Printer switched on (solid white LED), connected by USB-C. Only one program can claim the
  USB interface at a time, so close other tools first (or press **Disconnect** in the app to
  hand it back).
- Tested path: macOS. On Windows the interface is printer-class, so the stock printer driver
  will probably hold it and WebUSB cannot claim it without a WinUSB driver. Untested.
- Bluetooth needs the printer paired with the computer first, and either **Web Serial**
  (desktop Chrome or Edge, Firefox 151+, Chrome on Android; not on macOS) or the local bridge. See [Bluetooth](#bluetooth).

## How the editor behaves

1. A photo is dropped on the sheet or picked with the file chooser. Landscape photos are
   turned to portrait; EXIF orientation is respected.
2. **Fill** (edge to edge, cropped), **Inset** (cropped to the safe area with a thin white
   margin, like the official app's collages) or **Fit** (whole photo, white border). Drag or
   use the position slider, rotate. The dashed **safe area** shows what survives the
   printer's edge trim.
3. **Connect by USB** (or **Connect over Bluetooth**), then **Print**. Progress: prepare → send (chunk n/N) → print → done.
   A print takes about 50 s; the first one after loading a pack also ejects the orange card
   and takes about 90 s.

The preview canvas is the print: same renderer and same pixel size as the JPEG.

## Tuning: one config module

All print parameters are in [`src/lib/printer/config.ts`](src/lib/printer/config.ts):

| What | Default |
| --- | --- |
| Output size | `OUTPUT_SIZE = '1040x1560'` (520 dpi), what the official Xiaomi 1S app renders, and printed fine on a real 1S from the browser. One-line switch back to `'626x939'` (313 dpi) if ever needed |
| JPEG quality | 0.92 |
| Safe area, per edge | the official app's collage inset: `widthMargin = width / 52` left and right, `heightMargin = (height - (width - widthMargin) * 3 / 2) / 2` top and bottom, i.e. 20 px and 15 px at 1040 × 1560. Override any edge in `SAFE_AREA` after measuring a print |
| Safe-area guide | `TRIM_GUIDE`, the dashed line in the preview, from a measured print: 36 px at the sides and 26 px at top and bottom at 1040 × 1560. It only moves the guide; prints stay full-bleed |
| Colour | identity. The official app applies no automatic correction either; red printing orange is native ZINK behaviour. Saturation / warmth sliders are neutral by default, and `COLOUR.hook` is there for anything custom |
| ZINK tone | off. Levels `medium` / `strong` in `ZINK_TONE.levels` (floor, ceiling, red); `ZINK_TONE.recommended` is `medium` |
| Landscape auto-rotate | on, 90° clockwise |
| USB ids, chunk size, job parameters, timeouts | as verified |

### ZINK tone

Optional printer compensation (Tone section: Off / Medium / Strong, off by default and after
Reset, never remembered; Medium is the recommended level). Not for dark photos: near-black
areas can turn grey-green, more so at Strong.

On the 1S, greys 0–51 print black and greys above about 215 vanish into paper white, so
brightness is mapped into the printable range: `V = max(r, g, b)` goes linearly from
`[0, 245]` to `[floor, ceiling]` and from there up to 255, with r, g and b scaled together so
hue and saturation are kept. Saturated reds within 30° of pure red are then darkened by up to
`red`. It is the last step of the colour pipeline, after the sliders, and applies to the
preview and the JPEG alike. Code: [`zink-tone.ts`](src/lib/printer/zink-tone.ts), a port of
the reference script `zink_tone2.py` (spec v2, not in this repository), checked against its reference vectors in
`fixtures/zink_tone_v2.json` (the fixture also holds an `extreme` level, which the app no
longer offers and the tests no longer check).

## Protocol

Verified on real hardware with a Python script, ported in
[`src/lib/printer/protocol.ts`](src/lib/printer/protocol.ts).

- USB `302C:4012`, configuration 1, **interface 2 "HanntoUSB"** only: bulk OUT `0x06`,
  IN `0x86`. No handshake, no encryption, plain ASCII.
- Command: `"cmd json\n"` + `{"method":…,"params":…,"id":n}`. Reply: a bare JSON line
  `{"result":…,"id":n}`. **Unknown methods get no reply at all**, so every request has a timeout.
- `get_prop ["device_info"]` → firmware, hardware revision, SKU, MAC.
- `mixed_status {}` → `category`, `sub_category`, `error`, `battery-level` (%), `clean_remain`.
- `print_job {"job_type":0,"media_size":5011,"media_type":2010,"copies":1,"channel":2,"file_size":N}`
  → `{"job_id":n}`.
- Image data: the JPEG in chunks of ≤ 10208 bytes. Each packet is
  `"cmd data EXTLEN=<len+4>\n"` + job id as uint32 little-endian + chunk. After **each**
  packet wait for `cmd data EXTLEN=<same> OK`; stop on anything else.
- `job_info [job_id]` every 2 s until `finished` / `canceled` / `aborted` (3 min timeout).
  Out of paper reportedly shows as `pending`.

WebUSB specifics: `open()`, `selectConfiguration(1)` only if no configuration is active,
`claimInterface(2)`. `transferIn` cannot time out or be cancelled, so one reader loop
(`transferIn(6, 16384)`) feeds a buffer and requests wait on the buffer with their own
timeouts. One request is on the wire at a time. `disconnect` events and page unload close
the device.

## Safety rules

Three layers, each tested:

1. **Allowlist** (`protocol.ts`). The app sends only: `get_prop ["device_info"]`,
   `mixed_status {}`, `print_job` with `job_type: 0`, `cmd data` packets for the job it just
   created, `job_info [id]`, plus the calls of settings-registry entries marked `verified`
   (today two more reads: `device_status {}` and `get_prop ["big_data"]`; nothing writes).
2. **Idle check.** Before every job `mixed_status` must say `category: "idle"` and
   `error: 0`, inside the same uninterrupted turn that creates the job.
3. **Hard denylist** (`guard.ts`), applied by the USB transport to every outgoing frame
   whatever produced it. It refuses anything matching
   `ota|upgrade|firmware|update|reset|factory|restore|erase|format|producttest|otp|i2c|calib|reboot|mfg|service_mode|engine_init|log_file|upload`
   (that covers `factory_reset`, `user_reset`, `miIO.reboot`, `set_mfg_mode`, `service_mode`,
   `engine_init`, `reset_timing`, `log_file`, `upload_log`), any frame that is not
   `cmd json` / `cmd data` (so no debug-shell text such as `help`, `bt …`, `producttest`,
   `otp`), and any `job_type` other than 0 (`100` is a firmware upload).

When something goes wrong the app stops and reports where. It never sends a cancel or a
resume to "recover".

Over Bluetooth the same allowlist and idle check apply (one `PrinterClient` serves both links),
and the Web Serial transport has its own floor, `assertSafeLegacyFrames` in `guard.ts`: only
well-formed legacy type-2 frames, JSON requests on channel 1 and image frames on channel 2; the
decrypted command gets exactly the checks above. The DH handshake (channel 255), the AES
channels (3 and 4), BLE and anything to do with Xiaomi registration are never sent.

## Bluetooth

The 1S gates normal Bluetooth commands behind Xiaomi registration, but one legacy path is
open: **encryption type 2**, standard RC4 keyed with eight bytes taken from the printer's
public Bluetooth address. No account, cloud, DH handshake or BLE write, and nothing on the
printer changes. The key is public, so this is a compatibility codec, not security. The
reverse engineering behind it is in private research notes, not in this repository.

| | Status |
| --- | --- |
| Codec (key, RC4, frames, stream parser) | checked against fixed vectors from the Python reference and Hannto's SDK |
| Read-only JSON on this path | **verified live** (firmware 2.1.2_0015): `mixed_status` and `get_prop ["device_info"]`, on RFCOMM channels 1 and 2 |
| The local bridge on macOS | **verified live**: the app's own client → bridge → channel 1, no address typed |
| Web Serial on macOS | **cannot work** with this printer, in Chrome or Firefox 162 (below) |
| Web Serial on Windows / Linux, the bridge on Windows / Linux | not tried |
| Printing (`print_job` + file frames + `job_info`) | **verified live**: a photo printed on macOS through the bridge, with the values in `BLUETOOTH` in `config.ts` (from Hannto's SDK and the official plugin) |

The app itself shows none of this; it has a "Having issues? Report them on GitHub" link.

**Why browsers struggle.** Only Classic RFCOMM carries this protocol. Web Bluetooth cannot: it
speaks BLE only, and the printer's BLE channels need Xiaomi authentication. Web Serial can open
RFCOMM ports, but only by *service type*: Chromium calls the OS lookup for the Serial Port
Profile (`0x1101`; `getServiceRecordForUUID` on macOS) and connects to whatever channel that
record names. The printer's service records:

| Record | Service class | Profile list | RFCOMM channel |
| --- | --- | --- | --- |
| "Apple Inc." | Apple iAP2 | Serial Port 1.0 | 22 |
| "WeChat" | WeChat | Serial Port 1.2 | 23 |
| (unnamed) | Serial Port | Serial Port 1.2 | 2 |
| none | the print protocol | | **1** (not advertised) |

macOS matches `0x1101` anywhere in a record and the Apple record comes first, so Web Serial
(and the OS's `/dev/cu.XiaomiPhotoPrinter1S-…` port) land on channel 22, which refuses:
`NetworkError: Failed to open serial port`. Firefox's Web Serial lists that `/dev/cu` port and
opens it, but the link closes before the printer answers `mixed_status`. Channels 1 and 2 both speak the print protocol
(checked live with the smoke script). Other OSes may resolve `0x1101` to the unnamed record
(channel 2) and work; nobody has tried.

**What the app does** (`connectBluetooth` in `printer.svelte.ts`), behind one
"Connect over Bluetooth" button:

1. Not macOS, Web Serial available, an address in the field (pre-filled from USB
   `device_info` or an earlier bridge connection, then remembered): try the printer's serial
   port directly. A port the site was already allowed is reused without the chooser. Success
   is a `mixed_status` reply; a port that does not open, a 5 s silence or an undecryptable
   reply counts as failure, and so does closing the chooser without a port (the printer may
   not have been listed). On a phone, an empty field asks for the address and closing the
   chooser just stops: there is no bridge to fall back to.
2. Otherwise, or after that failure: the **Pocket Print bridge** on this computer (below). It
   reports the paired printers with their addresses, so nothing needs typing.
3. Only if the bridge was needed and is not running, the panel explains how to start it.

**The bridge** ([`bridge/`](bridge/README.md), `npx pocket-print-bridge@latest`, or
`npm run bridge` from this repository) is a dependency-free Node CLI with a WebSocket server on
`127.0.0.1:47320/v1` and a small per-OS helper that opens RFCOMM **by channel number**:
a Swift binary on macOS (IOBluetooth), Python's standard library on Linux (BlueZ sockets),
Windows PowerShell with its built-in C# compiler on Windows (Winsock `AF_BTH`). It accepts
only the app's origins (the published site; `http://localhost` and `127.0.0.1` for
development; `--allow-origin` for more) through a loopback `Host`; lists and opens only
*paired* photo printers (no scanning); holds one connection at a time; and runs every frame
through the same `assertSafeLegacyFrames` floor the app uses, bundled from `guard.ts`. The
protocol between them is in [`bridge-protocol.ts`](src/lib/printer/bridge-protocol.ts), the
app's side in [`local-bridge.ts`](src/lib/printer/local-bridge.ts). On the published site,
Chrome asks once before a page may reach `127.0.0.1` (Local Network Access); that prompt only
appears when the app turns to the bridge (step 2), and the app waits up to 30 s for it to be
answered.

**Wire** ([`hannto.ts`](src/lib/printer/hannto.ts), [`bluetooth.ts`](src/lib/printer/bluetooth.ts)):

- Key from the address `m0…m5` in display order: `m2 m5 m3 (m0 & 0x0f) (m3 & 0xf0) m0 m1 m4`.
  Fresh RC4 state for every frame body, in both directions; nothing carries over.
- Frame: `7e 64 00 channel interactive encoding | arc_msg_sn u32 | msg_sn u32 | package total
  u16 | package number u16 | attribute u16 | body | checksum | 7e`, little-endian; attribute
  = body length | encryption << 10 | split << 13; checksum = sum of bytes 1 … last body byte.
  No byte stuffing, so frames are found by length; the stream parser resyncs on the next
  `7e` after a bad candidate.
- Command: compact JSON, RC4, channel 1, request 6, JSON encoding 3, package 1/1, type 2.
  `{"method":"mixed_status","params":{},"id":1}` is a 66-byte frame. Replies come back the
  same way and are matched by `id`, exactly as over USB.
- A command the printer cannot take is answered with an id-less
  `{"method":"event.rpt_err","params":{"code":-8201,"message":"json parse error"}}`, which
  fails the waiting request at once. A reply that does not decrypt to JSON fails it too: both
  almost always mean a wrong address.
- Image: `print_job` with `channel: 528` (what the official plugin sends over
  Classic Bluetooth on Android; USB uses 2), then file frames on channel 2, encoding 2, split
  flag, packages 1…N, each body RC4(job id u32 LE + 892 JPEG bytes), three frames per write.
  Nothing acknowledges them; a reported error stops the transfer. Then `job_info` polling.

**The address** (direct route only) is typed into the Printer panel, filled in from USB
`device_info`, or taken from the bridge's pairing list, and after a successful Bluetooth
connection remembered in this browser's `localStorage`. Only the address: the key is
recomputed from it every time.

**Live check without the browser.** [`scripts/bluetooth-smoke.ts`](scripts/bluetooth-smoke.ts)
loads the app's own `hannto.ts` into Node (23.6+), checks the offline vectors, and only with
`--live` sends one read-only `mixed_status` through the bridge's macOS helper
(`bridge/dist/pocket-print-rfcomm`, built by `npm run bridge:build`):

```sh
node scripts/bluetooth-smoke.ts --mac <address>                                   # offline only
node scripts/bluetooth-smoke.ts --mac <address> --live [--channel 2] [--helper <path>]
```

It is dev-only and not part of the app. The tests never use a real address; they use a made-up,
locally administered one (`TEST_BLUETOOTH_MAC`).

## Advanced panel and the settings registry

The **Advanced** panel (collapsed by default) is generated from
[`src/lib/printer/settings.ts`](src/lib/printer/settings.ts). Its groups are laid out, in
order, in up to three stacks of similar height on a CSS grid that wraps to two or one column on
narrower screens. (It used CSS multi-column before, which Firefox balanced wrongly, letting the
last column spill out of the panel.) Each entry has a `status`:

- `verified`: confirmed on a real 1S over USB. All of these are read-only today:

  | Rows | Call |
  | --- | --- |
  | Firmware, hardware revision, SKU, MAC | `get_prop ["device_info"]` |
  | State, sub-state, error code, battery %, `clean_remain` (raw, meaning unclear) | `mixed_status {}` |
  | `time_left` (raw; likely ms until auto power-off) | `device_status {}` |
  | Twelve lifetime counters (printed, finished, cancelled, paper jam, …) | `get_prop ["big_data"]` |

- `unverified`: the exact call is known from the official 1S plugin but **not confirmed over
  USB**. The control is shown disabled, labelled "not yet verified on the 1S", and the
  protocol layer throws before anything is sent.

  | Entry | Call | Where |
  | --- | --- | --- |
  | Cancel current print | `cancel_job [job_id]` | print progress |
  | Resume after paper/error | `resume_printer {}` | print progress |
  | Clean print head | `clean ["mint"]`, with a caution: the orange calibration card must be under the paper | Advanced panel |
  | Confirm job | `confirm_job [job_id]` | no UI, documented only |
  | `clean_data` | `clean_data {"delay_times": 20}` | no UI, documented only |

- **Auto power-off is not available on the 1S** (`get_prop ["off_interval"]` answers `{}` and
  the official 1S client has no such method). The row says so; nothing is read or sent.

**To enable an unverified entry** once its call is confirmed: fix its `write` definition if
the real call differs, then change `status: 'unverified'` to `status: 'verified'` on that
entry. That one line is the switch; the UI control, the allowlist and the transport follow.

The verified print flow does not send `confirm_job`, so this app does not either.

This replaces the original blanket rule "never send `auto-off-interval`, `cancel_job`,
`resume_printer`": cancel and resume are still never sent, but now because their entries are
`unverified`. Firmware, OTA, reset and service commands stay refused by the denylist
regardless of the registry.

Printer error codes (`-7101` out of paper, `-7104` paper jam, `-7310` battery critical, …) are
translated in [`error-codes.ts`](src/lib/printer/error-codes.ts).

## Layout

```
src/lib/printer/     framework-free: config, protocol, guard, settings registry, error codes,
                     WebUSB transport, Bluetooth codec (hannto.ts), Bluetooth wire format,
                     Web Serial transport, image preparation, tests (fake printer in test-utils.ts)
bridge/              the local Bluetooth bridge (own npm package: CLI, WebSocket server, per-OS
                     RFCOMM helpers in native/, tests against a fake platform)
scripts/             dev-only Bluetooth smoke check (not part of the app)
src/lib/state/       Svelte 5 rune stores (printer connection, photo editor)
src/lib/components/  thin UI: paper preview, controls, device panel, print panel, Advanced panel
static/              favicon, PWA icons (any, maskable, apple-touch) and manifest.webmanifest:
                     installable to the home screen, deliberately without a service worker
docs/screenshots/    README screenshot
.github/workflows/   GitHub Pages deploy
```

The screenshot uses a generated test image with no printer connected, so it holds no real
photos and no device identifiers.

## What is and is not tested

- Tested (unit tests against a fake printer that replays replies captured from a real 1S, and
  a mock `USBDevice`): chunk framing bytes, ACK matching, timeouts for unanswered methods, the
  idle/error check, serialised requests, the reader loop, the allowlist, the registry gate, the
  denylist, the crop geometry and the safe-area formula.
- **Tested on a real printer (macOS, Chrome):** connecting over WebUSB, the status readout and
  printing a browser-encoded 1040 × 1560 JPEG end to end. The protocol was first worked out with
  a Python script (626 × 939 and 1040 × 1560 both print). Over Bluetooth: status, device info
  and a printed photo through the bridge on macOS, and directly over Web Serial in Chrome on
  Android.
- Bluetooth, against the fake printer speaking type-2 frames and a mock Web Serial port: the
  codec vectors, fragmented / junk / truncated / bad-checksum input, error events, wrong-address
  handling, the print flow's frames, and the Bluetooth floor. The bridge over real sockets with
  a fake platform: the WebSocket server, origin / host refusal, pairing-list-only opens, the
  floor, one session at a time, link loss, and the app's client end to end (status and a
  print). The route choice (serial first, bridge fallback, instructions only when needed).
- **Not yet tested on hardware:** every `unverified` settings entry (cancel, resume, clean head),
  USB on Windows, Linux and Android (see Browser requirements). Over Bluetooth: Web Serial on
  Windows and Linux, and the bridge's Linux and Windows helpers.
