# Pocket Print for Xiaomi

Print your photos on a Xiaomi Portable Photo Printer 1S straight from the browser: no app, no
account, and your photo never leaves your computer.

### [Open Pocket Print for Xiaomi →](https://khromov.github.io/mi-photo-printer-studio-web/)

Unofficial: not affiliated with or endorsed by Xiaomi or Hannto.

![Pocket Print for Xiaomi with a photo loaded, ready to connect the printer](docs/screenshots/app.jpg)

## What you need

- A **Xiaomi Portable Photo Printer 1S**, with photo paper loaded
- A **USB-C cable** to connect it to your computer
- **Chrome or Edge on a desktop computer** (Firefox and Safari can't talk to USB devices).
  USB is tested on macOS; on Windows the system's printer driver may hold on to the printer
  and keep the browser from reaching it.

**Bluetooth.** Pair the printer with your computer, then press **Connect over Bluetooth**. This
works in Firefox too. If the printer has been added to the Xiaomi Mi Home app, that's all;
otherwise the app may ask for the printer's Bluetooth address (it's in your Bluetooth
settings). If the browser can't reach the printer by itself, the app asks you to run the small
Pocket Print bridge, `npx pocket-print-bridge@latest`, and keep it open while you print. The
bridge finds the address by itself.

**Mac.** Chrome and Edge connect over Bluetooth directly, whether or not the printer has been
added to the Mi Home app, and no address is needed: press **Connect over Bluetooth** and pick
the printer. Connecting takes about 15 seconds. In Firefox or Safari the app uses the bridge.
Chrome can connect directly only once each time it runs: after you disconnect, or after the
printer switches itself off (about 10 minutes after the last print), the app uses the bridge,
and quitting Chrome (⌘Q) and reopening it lets it connect directly again.

**Android.** Chrome on Android connects over Bluetooth by itself, no bridge needed:

1. Switch the printer on and pair it in your phone's Bluetooth settings.
2. Press **Connect over Bluetooth**. If Chrome asks to find nearby devices, allow it.
3. Printer not in the list (**No compatible devices found**)? Close Chrome completely (swipe it
   away from your recent apps), open it again and press **Connect over Bluetooth** again. Chrome
   can miss the printer when Bluetooth or its nearby-devices permission was switched on while it
   was running. If it's still missing, forget the printer in your Bluetooth settings and pair it
   again.

No address is needed, whether or not the printer has been added to the Mi Home app: the app
reads it from the printer. Only if that doesn't work does it ask for it. You'll find it in
**Settings → Connected devices → the printer** (on some phones under **Bluetooth**); it ends like
the printer's name, so a printer called `…1S-B146` has an address ending in `:B1:46`.

**iPhone and iPad** can't connect to the printer: Apple doesn't let browsers there use USB or
this kind of Bluetooth. You can still load a photo and check the crop.

## How to use it

1. Switch the printer on. Its light blinks blue while it waits for a connection and turns
   solid white once connected.
2. Connect it to your computer with the USB-C cable, open the app and press **Connect by
   USB**, then pick the printer in the browser's list.
3. **Pick a photo**: drop it on the sheet or click to choose one. Drag it to adjust the crop,
   or switch between Fill, Inset and Fit.
4. Press **Print** and keep the tab open until it's done. A print takes about a minute.

## Tips

- **Safe area.** The printer trims a thin, slightly uneven edge off every print. Keep faces
  and text inside the dashed line.
- **ZINK tone** lifts shadows and deepens reds for the printer's ZINK paper. **Medium** is
  recommended. Leave it off for dark photos: near-black areas can turn grey-green.
- **Keep the orange calibration card** that comes with each paper pack. If prints show white
  lines or scratches, put it under the photo paper to calibrate the printer.
- **Clean print head** (under **Advanced**) removes dust that causes stripes in prints. Take the
  photo paper out, load only the orange card with the barcode facing down, then click **Run**.
  It takes about 35 seconds and is done when the card comes out. **Prints until cleaning**
  shows how many prints are left before the official app would suggest a cleaning.

## Credits

The USB print flow follows [cabbagekobe/miotto](https://github.com/cabbagekobe/miotto), which
worked it out for the Xiaomi Portable Photo Printer Pro. The Bluetooth framing notes build on
[tuat-yate/xiaomi-photo-printer](https://github.com/tuat-yate/xiaomi-photo-printer). This app
contains no Xiaomi or Hannto code or assets.

## License

[MIT](LICENSE). "Xiaomi" and "Mi" are trademarks of their owners; this project is unofficial and
not affiliated with or endorsed by Xiaomi or Hannto.

---

Building it, the USB protocol, safety rules and settings: see the
[developer notes](DEVELOPMENT.md).
