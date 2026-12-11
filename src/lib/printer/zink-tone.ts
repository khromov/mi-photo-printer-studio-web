/**
 * ZINK tone (spec v2, a port of zink_tone2.py): optional printer compensation that maps the
 * photo's brightness into the range the 1S can actually print, and deepens reds. The
 * parameters are in config.ts, the reference numbers in fixtures/zink_tone_v2.json.
 *
 *   1. On HSV value only, so hue and saturation are kept. V = max(r, g, b):
 *         V' = floor + (ceiling - floor) · V / knee                      for V ≤ knee
 *         V' = ceiling + (255 - ceiling) · (V - knee) / (255 - knee)     for V > knee
 *      r, g and b are scaled by V'/V (for V = 0 they all become V').
 *   2. Deepen reds, on that result:
 *         w_hue = max(0, 1 - |hue distance from 0°| / redHueWidth)
 *         w_sat = clamp((s - redSatStart) / (1 - redSatStart), 0, 1)
 *         rgb  *= 1 - red · w_hue · w_sat
 *   Channels stay unrounded until the end, then are rounded and clamped to 0..255.
 */
import { ZINK_TONE, type PixelHook, type ZinkToneLevel, type ZinkToneParams } from './config';

/**
 * Per brightness V: the factor V'/V to scale the pixel by. Entry 0 holds V' itself (what
 * black becomes), since there is nothing to scale. Built once per set of parameters.
 */
const GAIN_TABLES = new WeakMap<ZinkToneParams, Float64Array>();

function gainTable(params: ZinkToneParams): Float64Array {
	const cached = GAIN_TABLES.get(params);
	if (cached) return cached;

	const { floor, ceiling, red } = params;
	if (!(floor >= 0 && floor <= ceiling && ceiling <= 255 && red >= 0 && red <= 1)) {
		throw new RangeError('ZINK tone needs 0 ≤ floor ≤ ceiling ≤ 255 and 0 ≤ red ≤ 1');
	}
	const { knee } = ZINK_TONE;
	const table = new Float64Array(256);
	for (let v = 0; v < 256; v++) {
		const mapped =
			v <= knee
				? floor + ((ceiling - floor) * v) / knee
				: ceiling + ((255 - ceiling) * (v - knee)) / (255 - knee);
		table[v] = v === 0 ? mapped : mapped / v;
	}
	GAIN_TABLES.set(params, table);
	return table;
}

/**
 * Apply ZINK tone with the given parameters to 8-bit RGBA pixels, in place (alpha untouched).
 *
 * The maths is inline and nothing is allocated per pixel: a 1040 × 1560 print is about
 * 1.6 million pixels. Only pixels whose largest channel is red can be within 30° of hue 0°,
 * and for those the hue distance in degrees is 60 · |g − b| / (max − min), so no full HSV
 * conversion is needed. (The reference caps channels at 255 before its HSV conversion; with
 * ceiling ≤ 255 the largest channel is V' ≤ 255, so there is nothing to cap.) Storing into a
 * Uint8ClampedArray rounds half to even and clamps, exactly like the reference.
 */
export function applyZinkTone(rgba: Uint8ClampedArray, params: ZinkToneParams): void {
	const gain = gainTable(params);
	const black = gain[0];
	const { red } = params;
	const { redHueWidth, redSatStart } = ZINK_TONE;
	const satSpan = 1 - redSatStart;

	for (let i = 0; i < rgba.length; i += 4) {
		let r = rgba[i];
		let g = rgba[i + 1];
		let b = rgba[i + 2];

		// 1. Map brightness into the printable range.
		const v = r > g ? (r > b ? r : b) : g > b ? g : b;
		if (v === 0) {
			rgba[i] = rgba[i + 1] = rgba[i + 2] = black;
			continue;
		}
		const k = gain[v];
		r *= k;
		g *= k;
		b *= k;

		// 2. Deepen saturated reds.
		if (red !== 0 && r >= g && r >= b) {
			const range = r - (g < b ? g : b);
			const saturation = range / r;
			if (saturation > redSatStart) {
				const hueDistance = (60 * (g > b ? g - b : b - g)) / range;
				if (hueDistance < redHueWidth) {
					const wHue = 1 - hueDistance / redHueWidth;
					const wSat = Math.min(1, (saturation - redSatStart) / satSpan);
					const factor = 1 - red * wHue * wSat;
					r *= factor;
					g *= factor;
					b *= factor;
				}
			}
		}

		rgba[i] = r;
		rgba[i + 1] = g;
		rgba[i + 2] = b;
	}
}

/**
 * ZINK tone at one of the configured strengths, as a pixel hook: the last step of the
 * colour pipeline. There is no hook for 'off'; off means the step is skipped.
 */
export function zinkToneHook(level: Exclude<ZinkToneLevel, 'off'>): PixelHook {
	const params = ZINK_TONE.levels[level];
	return (rgba) => applyZinkTone(rgba, params);
}

/** One pixel through ZINK tone. For tests and tools; images go through `applyZinkTone`. */
export function zinkTonePixel(
	r: number,
	g: number,
	b: number,
	params: ZinkToneParams
): [number, number, number] {
	const pixel = Uint8ClampedArray.of(r, g, b, 255);
	applyZinkTone(pixel, params);
	return [pixel[0], pixel[1], pixel[2]];
}
