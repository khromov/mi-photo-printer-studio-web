# Developer notes

Pocket Print for Xiaomi prints on a Xiaomi Portable Photo Printer 1S over **WebUSB**. It is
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
published with `actions/upload-pages-artifact` and `actions/deploy-pages`. In the repository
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

## How the editor behaves

1. A photo is dropped on the sheet or picked with the file chooser. Landscape photos are
   turned to portrait; EXIF orientation is respected.
2. **Fill** (edge to edge, cropped), **Inset** (cropped to the safe area with a thin white
   margin, like the official app's collages) or **Fit** (whole photo, white border). Drag or
   use the position slider, rotate. The dashed **safe area** shows what survives the
   printer's edge trim.
3. **Connect printer**, then **Print**. Progress: prepare → send (chunk n/N) → print → done.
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
`zink_tone2.py` (spec v2), checked against its reference vectors in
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
                     WebUSB transport, image preparation, tests (fake printer in test-utils.ts)
src/lib/state/       Svelte 5 rune stores (printer connection, photo editor)
src/lib/components/  thin UI: paper preview, controls, device panel, print panel, Advanced panel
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
  a Python script (626 × 939 and 1040 × 1560 both print).
- **Not yet tested on hardware:** every `unverified` settings entry (cancel, resume, clean head),
  Windows and Linux (see Browser requirements), and Android.
