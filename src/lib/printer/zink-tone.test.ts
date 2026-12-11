import { describe, expect, it } from 'vitest';
import { COLOUR, ZINK_TONE, type ZinkToneParams } from './config';
import reference from './fixtures/zink_tone_v2.json';
import { adjustPixels, applyColour, isIdentityColour } from './image';
import { applyZinkTone, zinkToneHook, zinkTonePixel } from './zink-tone';

// fixtures/zink_tone_v2.json is the output of the Python reference (zink_tone2.py, spec v2):
// the parameters of every level and the same input → output vectors for each of them. The
// fixture also has an "extreme" level, which the app no longer offers, so it is not checked.

const LEVELS = ['medium', 'strong'] as const;
type Rgb = [number, number, number];

const through = (level: (typeof LEVELS)[number], pixel: number[]): Rgb => {
	const rgba = Uint8ClampedArray.of(pixel[0], pixel[1], pixel[2], 255);
	zinkToneHook(level)(rgba, 1, 1);
	return [rgba[0], rgba[1], rgba[2]];
};

const expectWithinOne = (actual: number[], expected: number[]) => {
	for (let channel = 0; channel < 3; channel++) {
		expect(Math.abs(actual[channel] - expected[channel])).toBeLessThanOrEqual(1);
	}
};

describe('ZINK tone constants', () => {
	it('match the reference implementation', () => {
		expect(reference.spec).toBe('zink-tone v2 (range mapping on HSV value + red deepening)');
		expect(ZINK_TONE.knee).toBe(reference.knee);
		expect(ZINK_TONE.redHueWidth).toBe(reference.red_hue_width);
		expect(ZINK_TONE.redSatStart).toBe(reference.red_sat_start);
		expect(Object.keys(ZINK_TONE.levels)).toEqual([...LEVELS]);
		for (const level of LEVELS) {
			expect(ZINK_TONE.levels[level]).toEqual(reference.levels[level].params);
		}
		expect(ZINK_TONE.levels).toEqual({
			medium: { floor: 30, ceiling: 225, red: 0.2 },
			strong: { floor: 55, ceiling: 210, red: 0.35 }
		});
	});

	it('starts off, so the defaults are the identity; Medium is recommended when on', () => {
		expect(COLOUR.defaults.zinkTone).toBe('off');
		expect(isIdentityColour(COLOUR.defaults)).toBe(true);
		expect(ZINK_TONE.recommended).toBe('medium');
		expect(ZINK_TONE.levels).toHaveProperty(ZINK_TONE.recommended);
		for (const level of LEVELS) {
			expect(isIdentityColour({ ...COLOUR.defaults, zinkTone: level })).toBe(false);
		}
	});
});

describe.each(LEVELS)('ZINK tone, %s', (level) => {
	const { params, vectors } = reference.levels[level];

	it('has the reference vectors', () => {
		expect(vectors.length).toBeGreaterThanOrEqual(36);
	});

	it.each(vectors.map((vector) => [vector.in, vector.out]))('%j → %j (±1 per channel)', (input, expected) => {
		expectWithinOne(through(level, input), expected);
		expectWithinOne(zinkTonePixel(input[0], input[1], input[2], params), expected);
	});

	it('raises black to the floor, lowers the knee to the ceiling and keeps paper white', () => {
		expect(through(level, [0, 0, 0])).toEqual([params.floor, params.floor, params.floor]);
		expect(through(level, [245, 245, 245])).toEqual([params.ceiling, params.ceiling, params.ceiling]);
		expect(through(level, [255, 255, 255])).toEqual([255, 255, 255]);
	});

	it('keeps greys grey and the grey ramp rising', () => {
		let previous = -1;
		for (let v = 0; v < 256; v++) {
			const [r, g, b] = through(level, [v, v, v]);
			expect(g).toBe(r);
			expect(b).toBe(r);
			expect(r).toBeGreaterThanOrEqual(previous);
			previous = r;
		}
	});

	it('keeps hue: channels scale together, the largest stays the largest', () => {
		const [r, g, b] = through(level, [12, 34, 56]);
		expect(g / b).toBeCloseTo(34 / 56, 1);
		expect(r / b).toBeCloseTo(12 / 56, 1);
		for (let i = 0; i < 3000; i++) {
			const input = [(i * 37) % 256, (i * 101 + 13) % 256, (i * 59 + 7) % 256];
			const output = through(level, input);
			const max = Math.max(...input);
			if (max > 0) expect(output[input.indexOf(max)]).toBe(Math.max(...output));
		}
	});

	it('deepens saturated reds only, fading out with hue distance and saturation', () => {
		const lift = (v: number) => through(level, [v, v, v])[0]; // step 1 alone
		// Pure red: darkened by the full factor.
		expect(through(level, [255, 0, 0])[0]).toBe(Math.round(255 * (1 - params.red)));
		// Hue 30° from red, or saturation 0.5: step 2 does nothing.
		expect(through(level, [255, 128, 0])[0]).toBeGreaterThanOrEqual(254);
		expectWithinOne(through(level, [200, 100, 100]), [lift(200), lift(200) / 2, lift(200) / 2]);
		// Other primaries are left to step 1.
		expect(through(level, [0, 255, 0])).toEqual([0, 255, 0]);
		expect(through(level, [0, 0, 255])).toEqual([0, 0, 255]);
		expect(through(level, [255, 0, 255])).toEqual([255, 0, 255]);
	});

	it('works in place on a whole buffer and leaves alpha alone', () => {
		const rgba = Uint8ClampedArray.from(vectors.flatMap((vector, i) => [...vector.in, (i * 7) % 256]));
		applyZinkTone(rgba, ZINK_TONE.levels[level]);
		vectors.forEach((vector, i) => {
			expect([...rgba.subarray(i * 4, i * 4 + 3)]).toEqual(through(level, vector.in));
			expect(rgba[i * 4 + 3]).toBe((i * 7) % 256);
		});
	});
});

describe('ZINK tone off', () => {
	const { params, vectors } = reference.levels.original;

	it('equals the reference "original" level, which changes nothing', () => {
		expect(params).toEqual({ floor: 0, ceiling: 245, red: 0 });
		for (const vector of vectors) {
			expect(vector.out).toEqual(vector.in);
			expectWithinOne(zinkTonePixel(vector.in[0], vector.in[1], vector.in[2], params), vector.out);
		}
	});

	it('skips the step altogether', () => {
		const rgba = Uint8ClampedArray.from(vectors.flatMap((vector) => [...vector.in, 255]));
		const before = [...rgba];
		applyColour(rgba, vectors.length, 1, COLOUR.defaults);
		expect([...rgba]).toEqual(before);
	});
});

describe('ZINK tone parameters', () => {
	it.each<ZinkToneParams>([
		{ floor: -1, ceiling: 200, red: 0.2 },
		{ floor: 210, ceiling: 200, red: 0.2 },
		{ floor: 0, ceiling: 256, red: 0.2 },
		{ floor: 0, ceiling: 200, red: 1.5 },
		{ floor: Number.NaN, ceiling: 200, red: 0 }
	])('rejects %j', (params) => {
		expect(() => zinkTonePixel(10, 20, 30, params)).toThrow(RangeError);
	});
});

describe('colour pipeline order', () => {
	const photo = () => Uint8ClampedArray.from([200, 40, 40, 255, 30, 60, 90, 255, 250, 250, 250, 255]);

	it('does nothing with the defaults: neutral sliders and ZINK tone off', () => {
		const rgba = photo();
		applyColour(rgba, 3, 1, COLOUR.defaults);
		expect([...rgba]).toEqual([...photo()]);
	});

	it.each(LEVELS)('applies ZINK tone %s alone when only it is switched on', (level) => {
		const rgba = photo();
		applyColour(rgba, 3, 1, { ...COLOUR.defaults, zinkTone: level });
		const expected = photo();
		applyZinkTone(expected, ZINK_TONE.levels[level]);
		expect([...rgba]).toEqual([...expected]);
		expect([...rgba]).not.toEqual([...photo()]);
	});

	it('applies ZINK tone last, after the saturation and warmth sliders', () => {
		const settings = { saturation: 0.4, warmth: 0.5, zinkTone: 'strong' as const };
		const rgba = photo();
		applyColour(rgba, 3, 1, settings);

		const slidersThenTone = photo();
		adjustPixels(slidersThenTone, settings);
		applyZinkTone(slidersThenTone, ZINK_TONE.levels.strong);
		expect([...rgba]).toEqual([...slidersThenTone]);

		const toneThenSliders = photo();
		applyZinkTone(toneThenSliders, ZINK_TONE.levels.strong);
		adjustPixels(toneThenSliders, settings);
		expect([...rgba]).not.toEqual([...toneThenSliders]);
	});

	it('runs the optional hook between the sliders and ZINK tone', () => {
		const calls: string[] = [];
		const rgba = Uint8ClampedArray.from([10, 10, 10, 255]);
		COLOUR.hook = (pixels) => {
			calls.push(`hook saw ${pixels[0]}`);
			pixels[0] = pixels[1] = pixels[2] = 0;
		};
		try {
			applyColour(rgba, 1, 1, { ...COLOUR.defaults, zinkTone: 'medium' });
		} finally {
			COLOUR.hook = null;
		}
		expect(calls).toEqual(['hook saw 10']);
		expect([...rgba]).toEqual([30, 30, 30, 255]); // the hook's black, raised to the floor
	});
});
