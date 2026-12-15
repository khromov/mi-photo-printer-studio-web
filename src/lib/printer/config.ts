/**
 * Every tunable print parameter lives in this file.
 *
 * We are still measuring how much the printer trims and how ZINK shifts colours, so nothing
 * else in the app hard-codes a size, a quality, an inset, a colour constant, a USB id or a
 * timeout. Change a value here and the preview, the JPEG and the protocol all follow.
 */

/** Fractions of the paper width/height, per edge (0.03 = 3 %). */
export interface EdgeInsets {
	top: number;
	right: number;
	bottom: number;
	left: number;
}

export interface ColourSettings {
	/** 1 = unchanged, 0 = greyscale, above 1 = more saturated. */
	saturation: number;
	/** 0 = unchanged, positive = warmer (more red, less blue), negative = cooler. */
	warmth: number;
	/** Printer compensation for ZINK paper (see ZINK_TONE). 'off' skips it. Runs last. */
	zinkTone: ZinkToneLevel;
}

/**
 * Optional last step of the colour pipeline. Receives the final 8-bit RGBA pixels of the
 * print (after the saturation/warmth sliders) and may modify them in place.
 */
export type PixelHook = (rgba: Uint8ClampedArray, width: number, height: number) => void;

/** JPEG sizes for the 2 × 3 in sheet (media_size 5011), portrait. */
export const OUTPUT_SIZES = {
	/**
	 * What the official Xiaomi 1S app renders (`outputSize = {width: 1040, height: 1560}`),
	 * 520 dpi. Printed fine over USB with the reference script on 2026-12-11 (~7 s transfer,
	 * ~46 s print); the browser path is the same protocol.
	 */
	'1040x1560': { width: 1040, height: 1560, dpi: 520 },
	/** Fallback: printed successfully over USB with the reference script, 313 dpi. */
	'626x939': { width: 626, height: 939, dpi: 313 }
} as const;

/**
 * The size in use. ONE-LINE SWITCH: set this to '626x939' to go back to the size that is
 * already proven over USB.
 */
export const OUTPUT_SIZE: keyof typeof OUTPUT_SIZES = '1040x1560';

/** The JPEG we send. Preview, safe area and encoder all follow this. */
export const OUTPUT = { ...OUTPUT_SIZES[OUTPUT_SIZE], paperLabel: '2 × 3 in' };

export const JPEG = {
	/** `canvas.toBlob` quality, 0..1. The reference script used PIL quality 92. */
	quality: 0.92
} as const;

/**
 * The inset the official 1S app uses for collages, straight from its cropper:
 *
 *   widthMargin  = width / 52                                     left and right
 *   heightMargin = (height - (width - widthMargin) * 3 / 2) / 2   top and bottom
 *
 * At 1040 × 1560 that is 20 px left/right and 15 px top/bottom.
 */
export function officialSafeMargins(size: { width: number; height: number }): {
	widthMargin: number;
	heightMargin: number;
} {
	const widthMargin = size.width / 52;
	const heightMargin = (size.height - ((size.width - widthMargin) * 3) / 2) / 2;
	return { widthMargin, heightMargin };
}

/**
 * Safe area, per edge, as fractions of the paper. Normal photos are printed full-bleed, so
 * the printer trims the edges (text 1–2 % from the edge vanished on a test print); keep faces
 * and text inside these insets. The default is exactly the official formula above. To tune
 * an edge after measuring a print, replace its value here.
 */
export const SAFE_AREA: EdgeInsets = (() => {
	const { widthMargin, heightMargin } = officialSafeMargins(OUTPUT);
	const x = widthMargin / OUTPUT.width;
	const y = heightMargin / OUTPUT.height;
	return { top: y, right: x, bottom: y, left: x };
})();

/**
 * The dashed "keep faces and text inside" guide in the preview. It only moves the guide:
 * prints stay full-bleed, and Inset mode keeps the official SAFE_AREA above.
 *
 * Measured on a real 1S print of the 1040 × 1560 calibration sheet (2026-12-11): the printer
 * trimmed about 25 px top, 15 px bottom, 35 px left and 28 px right. Paper feed shifts the
 * image a little from print to print, so the guide uses the larger value of each axis, rounded
 * up, on both sides of that axis. Stored as fractions, so it scales with OUTPUT_SIZE.
 */
export const TRIM_GUIDE: EdgeInsets = (() => {
	const side = 36 / 1040;
	const end = 26 / 1560;
	return { top: end, right: side, bottom: end, left: side };
})();

export const FRAMING = {
	/** Turn landscape photos by a quarter turn so they fill the portrait paper. */
	autoRotateLandscape: true,
	/** Quarter turns clockwise used for that automatic rotation (1 = 90°, 3 = 270°). */
	autoRotateQuarterTurns: 1,
	/** Colour of the border in "fit" mode. */
	paperColour: '#ffffff'
} as const;

export const COLOUR = {
	/**
	 * Where the controls start, and what Reset goes back to: sliders neutral and ZINK tone off,
	 * so the default pipeline is the identity. When ZINK tone is switched on, Medium is the
	 * recommended level (ZINK_TONE.recommended).
	 */
	defaults: { saturation: 1, warmth: 0, zinkTone: 'off' } as ColourSettings,
	saturation: { min: 0, max: 1.6, step: 0.02 },
	warmth: { min: -1, max: 1, step: 0.02 },
	/** 8-bit levels added to red and taken from blue at warmth = 1. */
	warmthLevels: 28,
	/**
	 * Extra colour-adjust hook, identity. The official app applies no automatic colour
	 * correction (only optional user filters, all zero by default): pure red printing orange
	 * is native ZINK behaviour. Runs after the sliders and before ZINK tone, on the photo's
	 * pixels only (the white paper around it in Fit and Inset stays white).
	 */
	hook: null as PixelHook | null
};

/**
 * "ZINK tone" (spec v2): optional printer compensation for the 1S's ZINK paper. Off by
 * default, and applied as the very last step of the colour pipeline (see zink-tone.ts).
 *
 * Measured on the 1S: input greys 0–51 all print as black, and greys above about 215 vanish
 * into paper white. So the photo's brightness is mapped into the range the printer can show:
 *
 *   floor    brightness that input black is raised to
 *   ceiling  brightness that input `knee` is lowered to (above the knee it runs up to 255,
 *            so paper white stays white)
 *   red      how much saturated reds are darkened (darker reds read redder on ZINK)
 *
 * Tuned for the 1S. The levels come from the A/B test sheets printed on 2026-12-11. The
 * reference implementation is zink_tone2.py; its numbers are pinned in
 * fixtures/zink_tone_v2.json (which also holds an "extreme" level the app no longer offers).
 */
export interface ZinkToneParams {
	floor: number;
	ceiling: number;
	red: number;
}

export const ZINK_TONE = {
	/** Brightness (max of r, g, b) up to which the floor → ceiling mapping is linear. */
	knee: 245,
	/** Reds within this many degrees of hue 0° are deepened, fading out towards the limit. */
	redHueWidth: 30,
	/** No deepening below this HSV saturation; full strength at saturation 1. */
	redSatStart: 0.5,
	/**
	 * The level to use when ZINK tone is switched on (the app starts with it off, see
	 * COLOUR.defaults). Chosen from a printed comparison of all levels on the 1S (2026-12-11):
	 * Medium looked best. Stronger levels turn near-black areas grey-green, because multiplying
	 * a dark pixel's channels also multiplies its faint colour cast (a black parrot beak became
	 * teal); the strongest one tested, Extreme, was dropped for that reason.
	 */
	recommended: 'medium' as const,
	/** Strengths offered in the UI. "Off" is not a level: it skips the step altogether. */
	levels: {
		medium: { floor: 30, ceiling: 225, red: 0.2 },
		strong: { floor: 55, ceiling: 210, red: 0.35 }
	} satisfies Record<string, ZinkToneParams>
};

export type ZinkToneLevel = 'off' | keyof typeof ZINK_TONE.levels;

/** The printer on USB. Only interface 2 ("HanntoUSB") is ever claimed. */
export const USB = {
	vendorId: 0x302c,
	productId: 0x4012,
	configuration: 1,
	interfaceNumber: 2,
	/** Endpoint numbers as WebUSB wants them: address 0x06 is OUT 6, 0x86 is IN 6. */
	endpointOut: 6,
	endpointIn: 6,
	/** Bytes requested per `transferIn` in the reader loop. */
	readLength: 16384
} as const;

/**
 * The printer over Classic Bluetooth (see hannto.ts), through Web Serial or the local bridge, on
 * either path: plaintext (encryption type 0, for a printer added to the Mi Home app) or legacy
 * (type 2, RC4 keyed from the address). Both verified on a real 1S (firmware 2.1.2_0015, macOS):
 * status, device info, and printing a photo with the values below, which come from Hannto's SDK
 * and the official 1S plugin. Web Serial cannot reach the print channel on macOS; there Chrome
 * reaches the printer through its Apple accessory channel instead (IAP2 below; see
 * DEVELOPMENT.md, Bluetooth).
 */
export const BLUETOOTH = {
	/** Serial Port Profile. The port chooser only lists Bluetooth ports with this service. */
	sppServiceClassId: '00001101-0000-1000-8000-00805f9b34fb',
	/**
	 * The printer's Apple accessory record (RFCOMM channel 22, iAP2). Where the browser opens
	 * ports by this id (Chrome on Android), the app reads the printer's Bluetooth address there
	 * when a printer not added to Mi Home needs one. Chrome on Android grants a site every
	 * port of the printer picked in the chooser, this one included, so no second chooser.
	 */
	accessoryServiceClassId: '00000000-deca-fade-deca-deafdecacaff',
	/** Web Serial requires a baud rate; RFCOMM ignores it. */
	baudRate: 115200,
	/** Web Serial receive buffer, bytes. */
	readBufferSize: 16384,
	/**
	 * Image bytes per plaintext file frame. The official plugin sends 988 (a 992-byte body with
	 * the job id, a 1014-byte frame); a 1040 × 1560 photo went over in 3.8 s and printed fine.
	 */
	plainFileChunkSize: 988,
	/** Image bytes per legacy file frame. Hannto's SDK sends 892 on that path (a 918-byte frame). */
	legacyFileChunkSize: 892,
	/** File frames per write, on both paths. The official 1S plugin sends 3 at a time. */
	framesPerWrite: 3,
	/**
	 * `print_job` `channel` over Classic Bluetooth. The official 1S plugin sends 528 on Android
	 * (16 on iOS, where the printer connects back); over USB it is 2. Printed fine with 528.
	 */
	printJobChannel: 528,
	/**
	 * How long one write may wait for the printer before the connection is given up. Over
	 * Android's Web Serial a 1040 × 1560 photo stalled for over 10 s at about 80 %: the printer
	 * stops reading for a while mid-transfer. A dropped link is reported by the transport anyway.
	 */
	writeTimeoutMs: 45000
} as const;

/**
 * The direct route on macOS (iap2*.ts): Chrome's Web Serial lands on the 1S's Apple accessory
 * channel (RFCOMM 22), where the page plays the iPhone's side of iAP2 and sends legacy Hannto
 * frames inside an External Accessory session, keyed from the Bluetooth address the printer
 * names in its iAP2 identification: every 1S, added to Mi Home or not, nothing typed. Anything
 * that does not work there goes through the bridge.
 *
 * The printer's External Accessory path is slower than its iAP2 link, and link-level ACKs do
 * not hold it back: file frames sent about 95 ms apart (~10.6 KB/s) were acknowledged at first,
 * then after about 70 frames the printer stopped acknowledging and dropped the channel (job
 * aborted, no sheet used), while 200 ms, 300 ms and about one second apart all printed fine
 * (plaintext frames of 1,014 bytes, before the route went legacy-first).
 * So every Hannto frame goes in packets of its own, the next only after the previous one is
 * acknowledged plus `frameGapMs`, and file frames at most one per `fileFrameIntervalMs`.
 */
export const IAP2 = {
	/** The External Accessory protocol the 1S offers for the print protocol. */
	protocolName: 'com.hannto.mint',
	/** The External Accessory session id this app starts (any u16; the device picks it). */
	eaSessionId: 1,
	/**
	 * `print_job` `channel` over iAP2, whichever Hannto path carries it: what the official plugin
	 * sends on iOS, i.e. over this route (16 printed fine here; 528 is for SPP, 2 for USB).
	 */
	printJobChannel: 16,
	/** First packet sequence number of this side of the link (any byte; this one is proven). */
	initialPsn: 0x2b,
	timing: {
		/** After the port opens: how long to wait for the printer's iAP2 detect, then its SYN. */
		detectMs: 4000,
		synMs: 4000,
		/** How long to wait for the printer to acknowledge the SYN+ACK before carrying on anyway. */
		synAckMs: 3000,
		/** How long to wait for each control-session answer (certificate, identification, …). */
		controlReplyMs: 6000,
		/** Pause after identification, before the External Accessory session is started. */
		settleMs: 300,
		/**
		 * Resend a packet the printer has not acknowledged after this long. Must stay above the
		 * printer's own cumulative ACK timeout (1000 ms in its SYN), which lets it hold an ACK back.
		 */
		retransmitMs: 1500,
		/** Give up on the link once one packet has been resent this often. */
		maxRetransmissions: 6,
		/**
		 * After a frame is acknowledged, wait this long before the next one. Seen live: a request
		 * within ~30 ms of the previous ACK can be dropped; 150 ms later it is answered.
		 */
		frameGapMs: 50,
		/**
		 * File frames start at least this far apart. On the legacy path that is one 918-byte frame
		 * (892 image bytes) per 250 ms, ~3.6 KB/s: a 205 KB 1040 × 1560 photo is 231 frames, about
		 * 58 s. Measured on a real 1S (macOS, Chrome) with 988-byte plaintext frames: at 300 ms
		 * (3.3 KB/s) and at 200 ms (4.9 KB/s) a photo printed fine with no resends,
		 * acknowledgements flat through the transfer (40 ms and 47 ms on average); at ~95 ms
		 * (10.6 KB/s) the printer stopped acknowledging after ~70 frames. 250 ms keeps the byte
		 * rate inside the proven range, below the fastest.
		 */
		fileFrameIntervalMs: 250,
		/**
		 * A file frame acknowledged slower than `slowAckMs`, or resent, doubles the interval, up to
		 * `maxFileFrameIntervalMs`; after `speedUpAfterFrames` prompt ones it halves again, down to
		 * `fileFrameIntervalMs`.
		 */
		slowAckMs: 500,
		maxFileFrameIntervalMs: 2000,
		speedUpAfterFrames: 20,
		/** On disconnect: how long stopping the External Accessory session may take. */
		closeMs: 1000
	}
} as const;

/** `print_job` parameters, as verified on hardware. `file_size` is added per job. */
export const JOB = {
	job_type: 0,
	media_size: 5011,
	media_type: 2010,
	copies: 1,
	channel: 2
} as const;

export const TRANSFER = {
	/** Largest JPEG slice per `cmd data` packet. */
	chunkSize: 10208
} as const;

/** Milliseconds. Unknown methods get no reply at all, so every request has a timeout. */
export const TIMING = {
	rpcMs: 5000,
	jobInfoMs: 3000,
	writeMs: 10000,
	ackMs: 5000,
	/** After a reply that is not the expected ACK, wait this long for the rest, then stop. */
	ackSettleMs: 300,
	pollIntervalMs: 2000,
	/** Unacknowledged (Bluetooth) image writes slower than this are noted in the wire log. */
	slowWriteNoteMs: 2000,
	jobTimeoutMs: 180000,
	/**
	 * A job the printer reports as `pending` waits for the person (out of paper: load it, then
	 * Resume), so that time does not count against `jobTimeoutMs`, up to this much in all. After
	 * it the app stops waiting (the job stays on the printer, and Cancel / Resume stay offered).
	 */
	maxPendingMs: 15 * 60_000,
	/** How often the UI refreshes `mixed_status` while idle. */
	statusPollMs: 5000,
	/**
	 * Only for the progress display. A 1040 × 1560 print took ~46 s after a ~7 s transfer; the
	 * first print after loading a pack also ejects the orange card and takes ~90 s.
	 */
	typicalPrintMs: 50000
} as const;
