# Developer notes

Pocket Print for Xiaomi prints on a Xiaomi Portable Photo Printer 1S over **WebUSB**, and
connects over **Bluetooth** (directly through Web Serial where the browser can, on a Mac
through the printer's Apple accessory channel, otherwise through a small local bridge; see
[Bluetooth](#bluetooth)). It is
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
  (desktop Chrome or Edge, Firefox 151+, Chrome on Android; on macOS Chrome and Edge, through
  the printer's Apple accessory channel) or the local bridge. See [Bluetooth](#bluetooth).

## How the editor behaves

1. A photo is dropped on the sheet or picked with the file chooser. Landscape photos are
   turned to portrait; EXIF orientation is respected.
2. **Fill** (edge to edge, cropped), **Inset** (cropped to the safe area with a thin white
   margin, like the official app's collages) or **Fit** (whole photo, white border). Drag or
   use the position slider, rotate. The dashed **safe area** shows what survives the
   printer's edge trim.
3. **Connect over Bluetooth** (or **Connect by USB**), then **Print**. Progress: prepare → send (chunk n/N) → print → done.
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
| Bluetooth on a Mac (iAP2) | `IAP2.timing`: one file frame per 250 ms (~3.6 KB/s with 918-byte legacy frames, about 58 s for a photo; printed fine at 3.3 to 4.9 KB/s, the printer gave up near 10.6 KB/s), 50 ms after every acknowledgement, resends after 1.5 s, at most 6 per packet; `IAP2.printJobChannel` 16; see [the direct route on a Mac](#the-direct-route-on-a-mac-iap2) |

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
- `mixed_status {}` → `category`, `sub_category`, `error`, `battery-level` (%), `clean_remain`
  (prints until a cleaning is due: down by one per print, 2 after 18 prints; the official app
  suggests a cleaning every 20 prints and warns at 0).
- `clean ["mint"]` (print-head cleaning) → `{"job_id":n}` at once. While it runs,
  `mixed_status` adds `"job_type":500` and that `job_id`, then reports `processing` /
  `cleaning` for about 35 s. The printer sends `event.big_data` when it is done (the
  `cleaned` and `finished` counters both go up by one) and is back to `idle`. `clean_remain`
  stays where it was.
- `print_job {"job_type":0,"media_size":5011,"media_type":2010,"copies":1,"channel":2,"file_size":N}`
  → `{"job_id":n}`.
- Image data: the JPEG in chunks of ≤ 10208 bytes. Each packet is
  `"cmd data EXTLEN=<len+4>\n"` + job id as uint32 little-endian + chunk. After **each**
  packet wait for `cmd data EXTLEN=<same> OK`; stop on anything else.
- `job_info [job_id]` every 2 s until `finished` / `canceled` / `aborted` (3 min timeout).
  Out of paper shows as `pending` (seen on a 1S: yellow light, `print_time` 0, after a clean
  transfer; `mixed_status` and `big_data` had said nothing beforehand). The printer then
  waits for `resume_printer {}`, so time spent `pending` has its own budget of 15 minutes
  (`maxPendingMs`) and does not count against the 3; an interval that began pending (a frozen
  tab, say) counts as pending, and the 15 minutes apply only while the job still waits. When
  either runs out the app stops waiting and, if the job was pending, says to load paper and
  press Resume or Cancel.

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
   (today two more reads, `device_status {}` and `get_prop ["big_data"]`, and four actions
   the person starts: `clean ["mint"]`, `clean_data {"delay_times":20}`, `cancel_job [id]`
   and `resume_printer {}`).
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
resume on its own to "recover": those are the **Cancel** and **Resume** buttons under a
print. They are there once the printer has the whole photo (the transfer holds the link until
then), and still after the app stopped with the job on the printer (an error report, a
timeout), until the printer reports the job finished, cancelled or aborted; only for a job
printed on the current connection. Pressed on a stopped job, the app follows the job again
(`followJob`: `job_info` only), so the panel shows it print or end. The client refuses either
once it has seen the job end, even if pressed just before. A refusal of either (`-8201` in
`event.rpt_err`, the printer could not read the command) is that button's answer alone and is
shown under it; any other report that arrives meanwhile (a jam) is the job's error too. Every
verified write goes out only with the parameters its entry produces.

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

On the iAP2 route (Chrome or Edge on a Mac) the transport runs every Hannto frame through the
same floor before wrapping it (on a copy, so the bytes checked are the bytes sent), limited to
the link's path: on the legacy path (the usual one) type-2 frames only, the JSON commands
decrypting under the key of the address in use; on the plaintext path (only when no address is
known, below) type-0 frames only. File frames are opaque image data on both: their shape is
checked (channel, encoding, package numbers, split flag, size, `arc_msg_sn`), not their key.
Below that, `assertSafeIap2Packet` checks every packet
the link writes: the iAP2 detect, a SYN+ACK that echoes the printer's own link parameters, bare
ACKs, External Accessory data for the app's own session while it is started, and on the control
session exactly one of seven messages with exactly the app's parameters
(`IAP2_DEVICE_MESSAGES`: RequestAuthenticationCertificate, RequestAuthenticationChallengeResponse
with 32 bytes, AuthenticationSucceeded, StartIdentification, IdentificationAccepted,
Start/StopExternalAccessoryProtocolSession). The session may be started only once, after
identification, and only for the protocol id the printer gave `com.hannto.mint`; it may be
stopped only while started. Never RST, EAK, SLP, a SYN of its own, or anything before the
printer proposed the link.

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
closing the link and opening a fresh one. The lock belongs to the RFCOMM link, not to anything
inside it: on the Mac's iAP2 route (seen live, read-only, on a printer added to Mi Home),
plaintext first, then the External Accessory session stopped and started again (with the same
id or a new one), and legacy is still refused with -8201; and legacy first locks out plaintext
the same way.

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
| Plaintext over Web Serial on Windows / Linux | not yet tried on hardware |
| The -8201 trigger for the reconnect over Web Serial, with the address typed | **verified live** in Chrome 158 on Android 13 (2026-12-15), on a printer not added to Mi Home: refused, address asked for, then connected in legacy on a fresh link |
| The address from the printer's accessory channel on Android | **verified live** in Chrome 158 on Android 13 (2026-12-15), on a printer not added to Mi Home, no address typed or remembered: one chooser (the serial port); `getPorts()` then also listed the iAP2 and WeChat ports; plaintext probe refused (-8201), the address read from the iAP2 identification in about 1.7 s, the serial port reopened in legacy, status and device info read. Then, in a freshly reset Chrome, the same with real taps, and a phone photo picked in the app and printed (job 27: 417 file frames, 372 KB, transfer 19.9 s and print 53 s by the printer's `job_info`). Chrome's chooser listed no port at all until Chrome was restarted after Bluetooth and the nearby-devices permission were turned on |
| The local bridge on macOS | **verified live** (legacy): the app's own client → bridge → channel 1, no address typed |
| The direct route on a Mac: iAP2 on channel 22 through Web Serial, legacy with the address from the identification | **verified live** in Chrome 159 on macOS 27 (firmware 2.1.2_0015), on a printer added to Mi Home: the address read from identification parameter 17/3 (equal to `device_info.mac`), legacy `mixed_status` as the first frame and `device_info`, and the test pattern printed at 250 ms per file frame (job 21: 231 × 918-byte frames, one packet each, 57.8 s, no resends, acknowledgements flat at about 28 ms; `print_job` channel 16) |
| Plaintext inside the iAP2 session (the route before it went legacy-first) | **verified live**: status, device info and the test pattern printed at 300 and at 200 ms per file frame (jobs 19 and 20: 209 frames, no resends, acknowledgements flat at 40 / 47 ms) |
| The lock belongs to the RFCOMM link, not the External Accessory session | **verified live**, read-only: plaintext first, session stopped and started again (same or new id), then legacy: -8201; legacy first locks out plaintext the same way |
| The two macOS quirks (first open fails after 10 s, one open per Chrome run) and the app's handling of them | **verified live**: retry, Disconnect notice, the next connect through the bridge, a reloaded page falling back to the bridge, direct again after quitting Chrome |
| A refused bridge open right after Chrome's failed opens, retried | **verified live**: refused on every such attempt; one retry through a new session connected in two runs of three, hence up to three |
| The direct route on a Mac with a printer not added to Mi Home | **verified live** in Chrome 159 (2026-12-14): connected, status, and a whole photo sent (289 frames in 72.4 s, no resends); the job then waited for paper (`pending`) |
| The direct route on a Mac in Edge, on older macOS | not tried on hardware (tested against the fake printer) |
| Web Serial in Firefox on macOS | **cannot work**: it opens the system's tty for the printer, which passes no bytes (below) |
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
(and the OS's `/dev/cu.XiaomiPhotoPrinter1S-…` port) land on channel 22, which speaks Apple's
iAP2, not the print protocol. Chrome and Edge can still print through it: the app plays the
iPhone's side of iAP2 there ([below](#the-direct-route-on-a-mac-iap2)). Firefox's Web Serial
opens the `/dev/cu` port instead, which passes no bytes at all, so a Mac in Firefox uses the
bridge. Channels 1 and 2 both speak the print protocol (checked live with the smoke script).
Other OSes may resolve `0x1101` to the unnamed record (channel 2) and work; nobody has tried.

**What the app does** (`connectBluetooth` in `printer.svelte.ts`), behind one
"Connect over Bluetooth" button. First the route:

1. Not macOS, Web Serial available: try the printer's serial port directly, with or without
   an address. A port the site was already allowed is reused without the chooser. A port that
   does not open, a 5 s silence or an undecryptable reply counts as failure, and so does
   closing the chooser without a port (the printer may not have been listed). On a phone,
   closing the chooser just stops: there is no bridge to fall back to.
2. macOS in Chrome or Edge (Chromium, from the client hints): try the printer's Apple accessory
   channel through iAP2 (`#connectAccessory`), on the legacy path from the first frame, keyed
   from the Bluetooth address the printer names in its iAP2 identification: every 1S, added to
   Mi Home or not, nothing typed. (Should the identification name no usable address: the
   address remembered from an earlier connection, else plaintext; below.) Any failure there
   goes to the bridge, with the reason in the wire log: the chooser closed, the port not
   opening, no iAP2 within 8 s (the port is then forgotten: probably not the printer), the link
   or set-up failing, the first request refused (-8201: a wrong key, or plaintext on a printer
   not added to Mi Home) or not answered. A port this page has opened is not tried again
   (below).
3. Otherwise, or after that failure: the **Pocket Print bridge** on this computer (below). It
   reports the paired printers with their addresses, so nothing needs typing.
4. Only if the bridge was needed and is not running, the panel explains how to start it.

Then the path (`#attachBluetooth`, on the serial route and through the bridge; the Mac's iAP2
route is legacy from the start, below), one link per path and one wire per link
(`plainWireFormat` or `legacyWireFormat` in `bluetooth.ts`):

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
   chooser; an open that fails right away is retried for up to 6 s while the system lets go
   of the old link). Bridge: the bridge takes one open per session, so the app closes the
   session, waits until its socket has closed, and opens through a new one
   (`BridgeSession.reopen`); see the bridge below for how it hands the printer over. A late
   answer to the probe can only land on the closed link.
4. Without an address, on the serial route: -8201 makes the app close the link and read the
   address from the printer itself, on its Apple accessory channel (`#addressFromAccessory`).
   Chrome on Android grants a site every port of the device picked in the chooser, so once
   the user has picked the printer's serial port, `getPorts()` also returns its iAP2 port
   (service class `00000000-deca-fade-deca-deafdecacaff`, channel 22) and the WeChat one; no
   second chooser. The app opens that port only if exactly one is allowed, runs the iAP2 set-up
   as on the Mac's route (below), but only up to the identification
   (`Iap2Transport.readAddress`), takes the address from identification parameter 17/3, and
   closes the port again. No External Accessory session and no Hannto frame go there. It then reopens the serial port in legacy with that address, as in 3,
   and remembers the address once that connection works. Browsers cannot say which device a
   port belongs to, so a wrong address there (another accessory) is only refused by the printer
   (-8201), and nothing is remembered. Whether a failed legacy attempt brings up the address
   field (`questionsAddress`): yes for a refusal, an answer that does not decrypt, or silence;
   no when the link itself failed (the port did not reopen, a write failed) or the printer
   answered under the key (a decrypted reply of any shape, an error other than -8201); anything
   else (a dropped link) only for a typed or remembered address, as an address the printer
   named is read again on the next press. After a probe that failed some other way (no
   answer), a legacy attempt the printer refuses (-8201, or an answer that does not decrypt)
   brings up the field too, and counts as the printer having answered. A failed
   open there costs up to about 8 s (no iAP2 detect or SYN).
5. If that does not work either (no such port, iAP2 failing, no address named): the app asks
   for the address. The field only appears then; on a phone with a collapsed "Where do I find
   it?" (Settings → Connected devices → the printer; the address ends like the printer's name,
   `…1S-B146` → `…:B1:46`), on a computer with the note that connecting once by USB fills it
   in. A letter O in what is typed is read as the digit 0 (copying text off the screen, as
   Android's text selection does, can turn one into the other; O never occurs in an address).
   The port is kept, so the next press skips the chooser (and probes again, then reconnects for
   legacy).
   Anything else (no reply within 5 s, say) is a port that did not work, as before: bridge
   fallback where there is one.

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
appears when the app turns to the bridge (step 3), and the app waits up to 30 s for it to be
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

**The address** is only needed on the legacy path: on the serial port and through the bridge
only for a printer not added to Mi Home, on the Mac's iAP2 route for every printer. It is
taken from the bridge's pairing list, from the printer's own iAP2 identification (on the Mac's
route, and on the serial route where the browser allows the printer's accessory port: Chrome on
Android), filled in from USB `device_info`, or typed into the Printer panel when the app asks
for it (on the serial route only, when nothing else worked), and after a successful Bluetooth connection remembered in this
browser's `localStorage` (the plaintext `device_info` of a printer that was added only fills
that in when nothing is remembered yet). An address is remembered only once a connection with
it worked, so a refused one never replaces a proven one. Only the address: the key is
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

### The direct route on a Mac (iAP2)

Channel 22 is the printer's iAP2 accessory link, what an iPhone uses, and its External
Accessory protocol `com.hannto.mint` carries the ordinary Hannto frames. The app plays the
iPhone's side ([`iap2.ts`](src/lib/printer/iap2.ts) codec,
[`iap2-link.ts`](src/lib/printer/iap2-link.ts) link layer,
[`iap2-control.ts`](src/lib/printer/iap2-control.ts) control session,
[`iap2-transport.ts`](src/lib/printer/iap2-transport.ts) the `Transport` over Web Serial;
layouts from JJTech0130's public iAP2 dissector and handshake notes):

1. The printer sends the iAP2 detect `FF 55 02 00 EE 10` as the channel opens; the app echoes
   it (or sends its own after 4 s) and waits up to 4 s for the printer's SYN.
2. The SYN proposes the link: 4 packets outstanding, 960-byte packets, control session 10,
   External Accessory session 12. The app accepts by echoing those parameters in a SYN+ACK.
   From then on both sides acknowledge every data packet, in order (one out of order is dropped
   and the last in-order one acknowledged, so it comes again). The app resends a packet still
   unacknowledged 1.5 s after the port took it (above the printer's own 1 s cumulative-ACK
   timeout); on an EAK it resends at once the packets sent before the latest one listed that
   are not listed themselves, each at most once per second however many EAKs follow; and it
   gives the link up after 6 resends of one packet, or on a RST. It never has more packets in
   flight than the printer allows, and checks every packet of a message against the floor
   before writing the first.
3. Authentication: the app asks for the printer's certificate and a challenge response (it has
   a real MFi chip), checks neither, and reports authentication as succeeded. Identification:
   the protocol id of `com.hannto.mint` is taken from the printer's list by name (5 on the
   1S), and the printer's Bluetooth address from its Bluetooth transport component (parameter
   17, sub-parameter 3: 6 raw bytes in display order, the first octet first; the same as
   `mac` in its `device_info`). Every such component is looked at; one that says it carries
   iAP2 (sub-parameter 2) is preferred. The address is never logged, and it is read before
   the identification is accepted. Without a usable one (none, not 6 bytes, all zeros or all
   ones) the link has no Hannto mode yet, so it is not given up: the legacy path goes with the
   address remembered from an earlier connection (saved only once one worked), and with none
   remembered the link goes plaintext from its first frame, which a printer added to Mi Home
   takes (as this route did at first). The wire log says which was used, never the address.
   A refusal or silence on either goes to the bridge. Then
   StartExternalAccessoryProtocolSession, session id 1.
4. Legacy Hannto frames (RC4 keyed from that address) go in that session, each packet's data
   prefixed with the session id, and the replies come back the same way: the same legacy wire
   as elsewhere (`iap2WireFormat`: one file frame per write, `print_job` with `channel: 16`,
   what the official plugin sends on iOS, i.e. over this route), `mixed_status` first. No
   plaintext probe: the printer fixes the link's mode with its first frame, a second link
   would need a browser restart here, and legacy works on every 1S. So every 1S connects
   directly on a Mac, added to Mi Home or not, with nothing to type. A -8201 here means a
   wrong key or an unexpected refusal; the bridge is tried next, and if it is not running the
   panel says that the bridge connects to every 1S and how to start it (there is no address to
   check: the user typed none).

**Pacing.** Link-level acknowledgements do not protect the printer: its External Accessory
path is slower than its iAP2 link. File frames about 95 ms apart (~10.6 KB/s) were
acknowledged at first, then after about 70 frames the printer stopped acknowledging and dropped
the channel (job aborted, no sheet used). So: every Hannto frame starts a packet of its own and
never shares one (two frames in one packet: neither is answered; a 918-byte legacy file frame
fits one 960-byte packet); the next frame goes only once the previous one is acknowledged,
plus 50 ms (a request within ~30 ms of the last acknowledgement can be dropped); and file
frames start at least `fileFrameIntervalMs` apart, 250 ms by default: about 3.6 KB/s, 58 s
for a 205 KB photo (231 frames). Measured on the test printer with the 1040 × 1560 test
pattern: in legacy at 250 ms (job 21) 231 frames went in 57.8 s, one packet each, no resends,
acknowledged in 28 ms on average and flat through the transfer (28 ms in the first quarter,
29 ms in the last); earlier, in plaintext (1,014-byte frames, two packets each), 300 ms
(62.6 s) and 200 ms (41.8 s) printed fine too, flat at 40 and 47 ms; about one frame a second
printed as well. A file frame acknowledged
slower than 500 ms, or resent, doubles the interval (up to 2 s) until 20 prompt frames halve it
again. The wire log ends each transfer with a summary line (frames, packets, resends,
acknowledgement times in the first and last quarter), meant for bug reports. A hidden tab's
timers are throttled to about one a second, which slows the transfer to roughly a frame a
second; that still prints.

**Two macOS quirks** (macOS 27, Chrome 159, seen live and handled):

- **The first `open()` fails after about 10 s** ("Failed to open serial port": an IOBluetooth
  SDP callback never fires), but the attempt brings the Bluetooth link up, and an immediate
  second `open()` succeeds in about 0.1 s. `Iap2Transport.open` tries once more at once; older
  macOS may open on the first try. A direct connection therefore takes about 12 s, and the
  panel says what it is doing, with a running count of seconds.
- **Chrome opens the port only once per run.** After the page closes it, every later open fails
  (each after about 10 s) until Chrome is quit and started again. So the app keeps the port
  open for the whole page session, also after printing. A port this page has opened (and
  closed: Disconnect, a lost link, a failed set-up) is not tried again; the next connect goes to
  the bridge, and the panel says that quitting Chrome (⌘Q) and reopening it brings the direct
  connection back. A reloaded page or another tab in the same Chrome run does not know this:
  every connect there tries the port, spends about 20 s on the two failing opens, and falls back
  with the same hint. That is deliberate: a port that does not open may just as well mean the
  printer is switched off, and nothing tells the two apart. Right after those failed opens the
  bridge's open is refused for a few seconds ("The printer refused the Bluetooth channel
  (0xe00002bc)"), so in that case, and for that refusal only, the app tries the bridge up to
  three more times, each through a new session; any other bridge error (the printer off or busy,
  a timeout) is reported at once. Live, the first bridge open was refused every time and a
  single retry connected in two runs out of three; with the retries it connected about 28 s
  after the click.

**The printer switches itself off** after about 10 minutes without printing (the status poll
does not keep it awake). That ends a direct connection, and because of the second quirk the
next one goes through the bridge until Chrome is restarted. The lost connection is reported
with the same hint.

## Advanced panel and the settings registry

The **Advanced** panel (collapsed by default) is generated from
[`src/lib/printer/settings.ts`](src/lib/printer/settings.ts). Its groups are laid out, in
order, in up to three stacks of similar height on a CSS grid that wraps to two or one column on
narrower screens. (It used CSS multi-column before, which Firefox balanced wrongly, letting the
last column spill out of the panel.) Each entry has a `status`:

- `verified`: confirmed on a real 1S, or (the last three actions) taken from the official
  plugin and checked against the printer's firmware. All of these are reads except the
  actions:

  | Rows | Call |
  | --- | --- |
  | Firmware, hardware revision, SKU, MAC | `get_prop ["device_info"]` |
  | State, sub-state, error code, battery %, prints until cleaning (`clean_remain`) | `mixed_status {}` |
  | `time_left` (raw; likely ms until auto power-off) | `device_status {}` |
  | Twelve lifetime counters (printed, finished, cancelled, paper jam, …) | `get_prop ["big_data"]` |
  | Clean print head (Advanced panel) | `clean ["mint"]` |
  | Reset cleaning reminder (Advanced panel; also sent after every cleaning) | `clean_data {"delay_times": 20}` |
  | Cancel current print (under a print) | `cancel_job [job_id]` |
  | Resume after paper/error (under a print) | `resume_printer {}` |

  **Clean print head** is the official app's "Print head cleaning". It asks for confirmation
  with the official steps (photo paper out, only the orange calibration card in, barcode
  down; done when the card comes out). It is sent only while the printer is idle with error 0
  (`needsIdle`): the button stays locked otherwise, and the client asks `mixed_status` in the
  same turn on the wire before sending it, as it does before a print. While it runs, the
  printer panel shows **Cleaning**. Confirmed over Bluetooth on the Mac's direct route.
  Right after it starts, the client sends `clean_data` (the registry's `followUp`), as the
  official app does; a failure there is only logged.

  **Reset cleaning reminder** is the official app's "set cleaning count", which it sends
  right after a cleaning starts and when a due cleaning is skipped. In the firmware it sets
  `/PrintCount/next_clean` to the lifetime print total plus `delay_times`, so "Prints until
  cleaning" reads 20 again; nothing physical happens.

  **Cancel** and **Resume** sit under a print (see Safety rules). In the firmware,
  `cancel_job [id]` cancels that job, and `resume_printer {}` only sets the engine's
  "continue" flag (`/PrinterEngStatus/PrintingStatus/Continue`) and answers `OK`. Cancel
  refuses anything but a job id (`needsJob`, the same rule as for printing: an unsigned 32-bit
  integer). A cancelled job is reported as "The print was cancelled."

- `unverified`: the exact call is known from the official 1S plugin but not confirmed. The
  protocol layer throws before anything is sent. Only one entry is left, with no UI (the UI
  does not say what is tested; an unverified entry must stay `hidden`, which a test checks):

  | Entry | Call | Where |
  | --- | --- | --- |
  | Confirm job | `confirm_job [job_id]` | no UI, documented only |

  The official app's print flow never sends `confirm_job`; only its developer page has a
  button for it. In the firmware it checks that the printer got all of the job's data and
  answers `OK`, or marks the job failed with `receive error`. Printers print without it.

- **Auto power-off is not available on the 1S** (`get_prop ["off_interval"]` answers `{}` and
  the official 1S client has no such method). The row says so; nothing is read or sent.

**To enable an unverified entry** once its call is confirmed: fix its `write` definition if
the real call differs, then change `status: 'unverified'` to `status: 'verified'` on that
entry. That one line is the switch; the UI control, the allowlist and the transport follow.

This replaces the original blanket rule "never send `auto-off-interval`, `cancel_job`,
`resume_printer`": cancel and resume are sent only when the person presses them. Firmware,
OTA, reset and service commands stay refused by the denylist regardless of the registry.

Printer error codes (`-7101` out of paper, `-7104` paper jam, `-7310` battery critical, …) are
translated in [`error-codes.ts`](src/lib/printer/error-codes.ts).

## Layout

```
src/lib/printer/     framework-free: config, protocol, guard, settings registry, error codes,
                     WebUSB transport, Bluetooth codec (hannto.ts), Bluetooth wire format,
                     Web Serial transport, the Mac's iAP2 route (iap2*.ts), image preparation,
                     tests (fake printer and iAP2 accessory in test-utils.ts)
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
  the app staying on legacy through a 0.1.x bridge. In Chrome on Android, a printer not added to
  Mi Home: the -8201 reconnect with a typed address, and with the address read from the
  printer's accessory channel (iAP2), nothing typed, and a printed photo. On a Mac in Chrome, directly through iAP2:
  the open retry, the printer's address from its identification, legacy status and device info
  as the first frames, a printed photo on the legacy path (250 ms per file frame) and, before
  the route went legacy-first, two in plaintext (300 and 200 ms), the Disconnect notice, the
  bridge fallback after a direct connection and in a reloaded page (with the bridge retry),
  and a direct connection again after quitting Chrome. On that route, too, a print-head
  cleaning (`clean ["mint"]`) with only the orange card loaded: about 35 s, card ejected.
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
- The iAP2 route, against an iAP2 accessory simulator in front of the fake printer (it names
  the printer's address in its identification, keeps the printer's mode lock per link however
  often the session is restarted, and has the 1S's quirks: two frames in one packet go
  unanswered, a frame too soon after an acknowledgement is ignored, file frames too fast stop
  the acknowledgements) and a mock Web Serial port: the codec against the SYN a real 1S sent,
  link set-up, authentication, identification by protocol name, the address (several
  components, a malformed one, read before accepting), the External Accessory session, packet
  splitting, the window,
  acknowledgements and the gap after them, resends, the resend cap, EAK, RST, duplicates, the
  pacing and its back-off, a full legacy print (channel 16, frame numbering, 918-byte frames,
  one per packet), a printer not added to Mi Home, a wrong address (-8201), no usable address
  (a remembered one, else plaintext), the floor (the link's path only; commands under the
  printer's key, file frames opaque), the open retry, closing; and the Mac's route choice
  (Chromium only), its fallbacks (no iAP2, a port that will not open, a refusal, no answer, the
  chooser closed), the once-per-run handling, the bridge retry, and which address is
  remembered (a refused one never; a working one replaces a stale one).
- **Not yet tested on hardware:** Cancel, Resume and Reset cleaning reminder (switched on
  from the official plugin's calls and the firmware's handlers; the cleaning's `clean_data`
  follow-up likewise), the unverified `confirm_job`,
  USB on Windows, Linux and Android (see Browser requirements). Over Bluetooth: the plaintext
  flow over Web Serial on Windows and Linux, the address from the printer's accessory channel
  there (Android only so far), Web Serial on Windows and Linux, and the bridge's Linux and Windows helpers.
  On a Mac: the iAP2 route in Edge and on macOS before 27. (With a printer not added to Mi Home
  it connected and took a whole photo on 2026-12-14; that job then waited for paper.)
