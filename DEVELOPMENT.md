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
- Printer switched on (its light blinks blue while it waits for a connection and turns solid
  white once connected), connected by USB-C. Only one program can claim the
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
and both Bluetooth transports have their own floor, which the bridge applies again:
`assertSafeBluetoothFrames` in `guard.ts`. It passes only well-formed requests in plaintext
(type 0) or legacy (type 2) frames: JSON commands as single packages on channel 1, whose body
(decrypted, for type 2) gets exactly the checks above, and image frames on channel 2 with sane
package numbers and a 5–992-byte (plaintext) or 5–896-byte (legacy) body. `arc_msg_sn` must
equal `msg_sn` on plaintext frames and be 0 on legacy ones; plaintext file frames are split
only when there are several, legacy ones always. Without the printer's address a transport
refuses every legacy frame. The DH handshake (channel 255), the AES channels (3 and 4) and
every other encryption type, BLE and anything to do with Xiaomi registration are never sent.

## Bluetooth

The 1S speaks Hannto frames on RFCOMM channel 1, and this app fills them in one of two ways.
Neither needs an account, the cloud, a DH handshake or a BLE write, and nothing on the printer
changes:

- **Plaintext** (encryption type 0): the JSON as is. Only a printer that has been added to the
  Xiaomi Mi Home app ("activated") takes it. The official plugin starts every connection this
  way (and then upgrades to a DH/AES session, which this app does not do). A printer that was
  never added answers every such command with
  `{"method":"event.rpt_err","params":{"code":-8201,"message":"json parse error"}}`.
- **Legacy** (encryption type 2): standard RC4 keyed with eight bytes taken from the printer's
  public Bluetooth address. Works on every 1S, added to Mi Home or not. The key is public, so
  this is a compatibility codec, not security.

**One mode per connection** (seen live, firmware 2.1.2_0015, on a printer added to Mi Home):
the first frame on an RFCOMM connection fixes that connection's mode. After a plaintext frame
every legacy frame on it is refused, and after a legacy frame (even one with the wrong key)
every plaintext one. Nothing persists: a fresh connection starts over. Every refusal, whether
for the wrong mode, the wrong key or a printer not added to Mi Home, is the same plaintext
(type-0) frame, `{"method":"event.rpt_err","params":{"code":-8201,"message":"json parse error"}}`,
never a type-2 one. So a connection never carries both paths: trying the other one means
closing the link and opening a fresh one.

The reverse engineering behind both is in private research notes, not in this repository.

| | Status |
| --- | --- |
| Codecs (key, RC4, frames, stream parser) | checked against fixed vectors: legacy from the Python reference and Hannto's SDK, plaintext from the Python script that printed over it |
| Legacy, read-only JSON | **verified live** (firmware 2.1.2_0015): `mixed_status` and `get_prop ["device_info"]`, on RFCOMM channels 1 and 2; also on a printer added to Mi Home |
| Legacy, printing (`print_job` + file frames + `job_info`) | **verified live**: a photo printed on macOS through the bridge, with the values in `BLUETOOTH` in `config.ts` (from Hannto's SDK and the official plugin) |
| Plaintext, read-only JSON and printing | **verified live** on a printer added to Mi Home (firmware 2.1.2_0015), from a Python script through the bridge's macOS RFCOMM helper: `mixed_status`, `get_prop ["device_info"]`, and a printed photo (209 frames in 3.8 s, about 55 s to print) |
| The app's own plaintext flow | **verified live** through the bridge 0.2.0 on macOS (Chrome): detected without an address, status, and a printed photo (318 frames) |
| The app with a 0.1.x bridge | **verified live** on macOS: it stays on the legacy path and connects |
| The one-mode-per-connection rule and the plaintext refusal format | **verified live** on a printer added to Mi Home, read-only, through the bridge's macOS helper (above) |
| The bridge reconnect (plaintext probe link closed, a new session opens a fresh link in legacy) | **verified live** through the bridge 0.2.0 on macOS, read-only: the new session got the printer on its first open, about 1.2 s after the probe link closed, and legacy `mixed_status` answered on it. The app's own client restructured around it then connected in plaintext as before |
| The app's plaintext flow over Web Serial on Android | **verified live** in Chrome 158 on Android 13: connected without an address (plaintext), and printed a photo (299 frames, about 16 s to transfer). Chrome's chooser first said "No compatible devices found" for a printer that was paired long before; forgetting it and pairing again (printer on) fixed that, so Android's cached service list was stale |
| Plaintext over Web Serial on Windows / Linux; the -8201 trigger for the reconnect | not yet tried on hardware (the test printer is added to Mi Home, so it never refuses the plaintext probe) |
| The local bridge on macOS | **verified live** (legacy): the app's own client → bridge → channel 1, no address typed |
| Web Serial on macOS | **cannot work** with this printer, in Chrome or Firefox 162 (below) |
| Web Serial on Windows / Linux, the bridge on Windows / Linux | not tried |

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
"Connect over Bluetooth" button. First the route:

1. Not macOS, Web Serial available: try the printer's serial port directly, with or without
   an address. A port the site was already allowed is reused without the chooser. A port that
   does not open, a 5 s silence or an undecryptable reply counts as failure, and so does
   closing the chooser without a port (the printer may not have been listed). On a phone,
   closing the chooser just stops: there is no bridge to fall back to.
2. Otherwise, or after that failure: the **Pocket Print bridge** on this computer (below). It
   reports the paired printers with their addresses, so nothing needs typing.
3. Only if the bridge was needed and is not running, the panel explains how to start it.

Then the path (`#attachBluetooth`), one link per path and one wire per link (`plainWireFormat`
or `legacyWireFormat` in `bluetooth.ts`):

1. `get_prop ["device_info"]` in plaintext, as the first frame on the link that opened.
   Bridges before 0.2.0 end the session on a plaintext frame, so through one of those (the
   version is in its hello, compared by semver: a 0.2.0 prerelease counts as before) the app
   skips this and uses legacy from the first frame.
2. A reply: the printer was added to Mi Home. The connection stays plaintext on that link. On
   the direct route, if no address is remembered yet, the `mac` in the reply (the printer's
   Bluetooth address) is remembered for a later legacy connection; it never replaces a
   remembered one, which a connection proved.
3. If the address is known (the bridge's pairing, remembered, from USB `device_info`, or
   typed), anything else but the link closing ends that link and opens a **fresh** one, legacy
   from its first frame; its own `mixed_status` and `device_info` then decide. That covers the
   -8201 of a printer not added to Mi Home, and also an answer that cannot be read or no answer
   within 5 s, which such a printer has never been seen to give and can no longer be tried
   here. Direct route: the port is closed and the same, already allowed, port opened again (no
   chooser; an open that fails right away is retried for up to 3 s while the system lets go
   of the old link). Bridge: the bridge takes one open per session, so the app closes the
   session, waits until its socket has closed, and opens through a new one
   (`BridgeSession.reopen`); see the bridge below for how it hands the printer over. A late
   answer to the probe can only land on the closed link.
4. Without an address: -8201 makes the app close the link and ask for the address; the field
   only appears then, with a note that adding the printer in Mi Home removes the step. The
   port is kept, so the next press skips the chooser (and probes again, then reconnects for
   legacy). Anything else (no reply within 5 s, say) is a port that did not work, as before:
   bridge fallback where there is one.

**The bridge** ([`bridge/`](bridge/README.md), `npx pocket-print-bridge@latest`, or
`npm run bridge` from this repository) is a dependency-free Node CLI with a WebSocket server on
`127.0.0.1:47320/v1` and a small per-OS helper that opens RFCOMM **by channel number**:
a Swift binary on macOS (IOBluetooth), Python's standard library on Linux (BlueZ sockets),
Windows PowerShell with its built-in C# compiler on Windows (Winsock `AF_BTH`). It accepts
only the app's origins (the published site; `http://localhost` and `127.0.0.1` for
development; `--allow-origin` for more) through a loopback `Host`; lists and opens only
*paired* photo printers (no scanning); holds one connection at a time, and frees the printer
only once the helper of a closed link has exited (until then another session's `open` gets
`{"type":"error","code":"busy",…}`, and `reopen` retries for up to 10 s); and runs every frame
through the same `assertSafeBluetoothFrames` floor the app uses, bundled from `guard.ts` (from
0.2.0 it passes plaintext frames; 0.1.x refuses them, hence the version check above). The
protocol between them is in [`bridge-protocol.ts`](src/lib/printer/bridge-protocol.ts), the
app's side in [`local-bridge.ts`](src/lib/printer/local-bridge.ts). On the published site,
Chrome asks once before a page may reach `127.0.0.1` (Local Network Access); that prompt only
appears when the app turns to the bridge (step 2), and the app waits up to 30 s for it to be
answered.

**Wire** ([`hannto.ts`](src/lib/printer/hannto.ts), [`bluetooth.ts`](src/lib/printer/bluetooth.ts)):

- Frame: `7e 64 00 channel interactive encoding | arc_msg_sn u32 | msg_sn u32 | package total
  u16 | package number u16 | attribute u16 | body | checksum | 7e`, little-endian; attribute
  = body length | encryption << 10 | split << 13; checksum = sum of bytes 1 … last body byte.
  No byte stuffing, so frames are found by length; the stream parser resyncs on the next
  `7e` after a bad candidate.
- Plaintext command: compact JSON as is, channel 1, request 6, JSON encoding 3, package 1/1,
  no split flag, type 0, `arc_msg_sn` = `msg_sn` = a running sequence from 1, which is also the
  JSON `id` (as the official plugin numbers them). `{"method":"mixed_status","params":{},"id":1}`
  is the 66-byte frame `7e 64 00 01 06 03 01 00 00 00 01 00 00 00 01 00 01 00 2c 00`, the 44
  JSON bytes, `c1 7e`. Replies are type-0 frames; trailing NUL bytes are dropped before parsing.
- Plaintext image: file frames on channel 2, encoding 2, packages 1…N, the split flag when
  N > 1, the sequence running on (one per frame, then `job_info` after it), each body job id
  u32 LE + 988 JPEG bytes (the plugin's 992-byte body), three frames per write. A 205 KB
  1040 × 1560 JPEG is 209 frames.
- Legacy key from the address `m0…m5` in display order: `m2 m5 m3 (m0 & 0x0f) (m3 & 0xf0) m0
  m1 m4`. Fresh RC4 state for every frame body, in both directions; nothing carries over.
- Legacy command: compact JSON, RC4, channel 1, request 6, JSON encoding 3, package 1/1, type 2,
  `arc_msg_sn` 0, `msg_sn` counting from 1. `{"method":"mixed_status","params":{},"id":1}` is a
  66-byte frame here too. Replies come back the same way.
- Legacy image: file frames on channel 2, encoding 2, split flag, packages 1…N, `arc_msg_sn` 0,
  `msg_sn` = package number, each body RC4(job id u32 LE + 892 JPEG bytes), three frames per
  write.
- On both: `print_job` with `channel: 528` (what the official plugin sends over Classic
  Bluetooth on Android; USB uses 2). Replies are matched by `id`, exactly as over USB. Nothing
  acknowledges the file frames; a reported error stops the transfer. Then `job_info` polling;
  its result is a list, `[{"job_id":…,"job_state":"downloading"|"printing"|"finished",…}]`.
- A command the printer cannot take is answered with an id-less
  `{"method":"event.rpt_err","params":{"code":-8201,"message":"json parse error"}}` in a
  plaintext frame, whatever the path, which fails the waiting request at once. As the first
  plaintext frame on a link that means the printer is not added to Mi Home; on the legacy path,
  a wrong address. A legacy reply that does not decrypt to JSON fails the request too (also
  most likely a wrong address).

**The address** is only needed on the legacy path, so only for a printer not added to Mi Home.
It is taken from the bridge's pairing list, filled in from USB `device_info`, or typed into
the Printer panel when the app asks for it, and after a successful Bluetooth connection
remembered in this browser's `localStorage` (the plaintext `device_info` of a printer that was
added only fills that in when nothing is remembered yet). Only the address: the key is
recomputed from it every time.

**Live check without the browser.** [`scripts/bluetooth-smoke.ts`](scripts/bluetooth-smoke.ts)
loads the app's own `hannto.ts` into Node (23.6+), checks the offline vectors, and only with
`--live` sends one read-only `mixed_status` through the bridge's macOS helper
(`bridge/dist/pocket-print-rfcomm`, built by `npm run bridge:build`), on the legacy path, or
with `--plain` in plaintext (the helper still needs the address to open the link):

```sh
node scripts/bluetooth-smoke.ts --mac <address>                                   # offline only
node scripts/bluetooth-smoke.ts --mac <address> --live [--plain] [--channel 2] [--helper <path>]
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
  a Python script (626 × 939 and 1040 × 1560 both print). Over Bluetooth on the legacy path:
  status, device info and a printed photo through the bridge on macOS, and directly over Web
  Serial in Chrome on Android. In plaintext: status, device info and a printed photo from a
  Python script, then the app's own flow through the bridge 0.2.0 on macOS and directly over
  Web Serial in Chrome on Android (detected without an address, a printed photo on each), and
  the app staying on legacy through a 0.1.x bridge.
- Bluetooth, against the fake printer (added to Mi Home or not) and a mock Web Serial port: the
  codec vectors of both paths, fragmented / junk / truncated / bad-checksum input, NUL-ended
  replies, error events, wrong-address handling, the print flow's frames on both paths
  (chunk sizes, sequence numbers, split flag, frames per write), and the Bluetooth floor. The
  bridge over real sockets with a fake platform: the WebSocket server, origin / host refusal,
  pairing-list-only opens, the floor, one session at a time, link loss, and the app's client
  end to end (status and a print, plaintext and legacy), handing the printer over only once
  a closed link's helper has exited, and reconnecting through a new session meanwhile. The
  fake printer locks each connection to the mode of its first frame and refuses in plaintext,
  as the 1S does; against it, legacy on the probe's link is refused and a fresh link works.
  The route and path choice (serial first with or without an address, bridge fallback,
  instructions only when needed; plaintext, a fresh legacy link after -8201 or silence with a
  known address on both routes, asking for the address otherwise, legacy only through a 0.1.x
  bridge or a 0.2.0 prerelease).
- **Not yet tested on hardware:** every `unverified` settings entry (cancel, resume, clean head),
  USB on Windows, Linux and Android (see Browser requirements). Over Bluetooth: the plaintext
  flow over Web Serial on Windows and Linux, the -8201 trigger for the legacy reconnect (on a printer not added to
  Mi Home; the reconnect itself was checked through the bridge), Web Serial on Windows and Linux, and the bridge's Linux and Windows helpers.
