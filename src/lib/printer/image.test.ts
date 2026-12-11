import { describe, expect, it } from 'vitest';
import {
	COLOUR,
	JPEG,
	OUTPUT,
	OUTPUT_SIZE,
	OUTPUT_SIZES,
	SAFE_AREA,
	TRANSFER,
	officialSafeMargins
} from './config';
import {
	adjustPixels,
	computePlacement,
	defaultFraming,
	initialQuarterTurns,
	isIdentityColour,
	normaliseTurns,
	panBy,
	pannableAxes,
	photoPixels,
	renderPrint,
	safeAreaRect,
	turnedSize,
	type Framing
} from './image';

const framing = (overrides: Partial<Framing> = {}): Framing => ({
	mode: 'fill',
	quarterTurns: 0,
	panX: 0.5,
	panY: 0.5,
	...overrides
});

const SDK = OUTPUT_SIZES['1040x1560'];
const SMALL = OUTPUT_SIZES['626x939'];

describe('print parameters', () => {
	it('default to the size the official app renders, with the proven size one switch away', () => {
		expect(OUTPUT_SIZE).toBe('1040x1560');
		expect(OUTPUT).toMatchObject({ width: 1040, height: 1560, dpi: 520 });
		expect(SMALL).toEqual({ width: 626, height: 939, dpi: 313 });
		for (const size of Object.values(OUTPUT_SIZES)) {
			expect(size.width / size.height).toBeCloseTo(2 / 3, 3);
			expect(size.width / size.dpi).toBeCloseTo(2, 2);
			expect(size.height / size.dpi).toBeCloseTo(3, 2);
		}
	});

	it('keep the verified JPEG and transfer settings, and an identity colour pipeline', () => {
		expect(JPEG.quality).toBe(0.92);
		expect(TRANSFER.chunkSize).toBe(10208);
		// Sliders start neutral and ZINK tone starts off.
		expect(isIdentityColour(COLOUR.defaults)).toBe(true);
		expect(COLOUR.hook).toBeNull();
	});

	it('use the official safe-area formula: 20 px sides, 15 px top and bottom at 1040 x 1560', () => {
		expect(officialSafeMargins(SDK)).toEqual({ widthMargin: 20, heightMargin: 15 });
		// widthMargin = width / 52; heightMargin = (height - (width - widthMargin) * 3 / 2) / 2
		const small = officialSafeMargins(SMALL);
		expect(small.widthMargin).toBeCloseTo(626 / 52, 9);
		expect(small.heightMargin).toBeCloseTo((939 - (626 - 626 / 52) * 1.5) / 2, 9);

		expect(SAFE_AREA.left).toBeCloseTo(20 / 1040, 12);
		expect(SAFE_AREA.right).toBeCloseTo(20 / 1040, 12);
		expect(SAFE_AREA.top).toBeCloseTo(15 / 1560, 12);
		expect(SAFE_AREA.bottom).toBeCloseTo(15 / 1560, 12);
	});
});

describe('framing', () => {
	it('turns landscape photos to portrait, and leaves portrait and square ones alone', () => {
		expect(initialQuarterTurns({ width: 4032, height: 3024 })).toBe(1);
		expect(initialQuarterTurns({ width: 3024, height: 4032 })).toBe(0);
		expect(initialQuarterTurns({ width: 2000, height: 2000 })).toBe(0);
		expect(defaultFraming({ width: 4032, height: 3024 })).toEqual(framing({ quarterTurns: 1 }));
	});

	it('swaps width and height on odd quarter turns', () => {
		expect(turnedSize({ width: 300, height: 200 }, 1)).toEqual({ width: 200, height: 300 });
		expect(turnedSize({ width: 300, height: 200 }, 2)).toEqual({ width: 300, height: 200 });
		expect(normaliseTurns(-1)).toBe(3);
		expect(normaliseTurns(5)).toBe(1);
	});

	it.each([SDK, SMALL])('fills the paper exactly with a 2:3 photo ($width wide)', (out) => {
		const p = computePlacement({ width: 3000, height: 2000 }, framing({ quarterTurns: 1 }), out);
		expect(p).toMatchObject({ quarterTurns: 1, x: 0, y: 0, slackX: 0, slackY: 0 });
		expect(p.width).toBeCloseTo(out.width, 6);
		expect(p.height).toBeCloseTo(out.height, 6);
		expect(p.frame).toEqual({ x: 0, y: 0, width: out.width, height: out.height });
	});

	it('fill covers the paper and centres the overflow', () => {
		const p = computePlacement({ width: 3024, height: 4032 }, framing(), SMALL);
		expect(p.height).toBeCloseTo(939, 6);
		expect(p.width).toBeCloseTo(704.25, 2);
		expect(p.slackX).toBeCloseTo(-78.25, 2);
		expect(p.x).toBeCloseTo(-39.125, 2);
		expect(p.y).toBe(0);

		const big = computePlacement({ width: 3024, height: 4032 }, framing(), SDK);
		expect(big.height).toBeCloseTo(1560, 6);
		expect(big.width).toBeCloseTo(1170, 6);
		expect(big.x).toBeCloseTo(-65, 6);
	});

	it('fit shows the whole photo with a border', () => {
		const p = computePlacement({ width: 3024, height: 4032 }, framing({ mode: 'fit' }), SMALL);
		expect(p.width).toBeCloseTo(626, 6);
		expect(p.height).toBeCloseTo(834.67, 2);
		expect(p.slackY).toBeCloseTo(104.33, 2);
		expect(p.y).toBeCloseTo(52.17, 2);
		expect(p.x).toBe(0);
	});

	it('colour changes cover the photo only, never the white paper around it', () => {
		const photo = { width: 3024, height: 4032 };
		// Fit: 626 x 834.67 at y 52.17; the bands above and below stay paper.
		expect(photoPixels(computePlacement(photo, framing({ mode: 'fit' }), SMALL), SMALL)).toEqual({
			x: 0,
			y: 52,
			width: 626,
			height: 835
		});
		// Inset: the photo overflows its frame sideways; only the frame is the photo.
		expect(photoPixels(computePlacement(photo, framing({ mode: 'inset' }), SDK), SDK)).toEqual({
			x: 20,
			y: 15,
			width: 1000,
			height: 1530
		});
		// Fill: everything.
		expect(photoPixels(computePlacement(photo, framing(), SDK), SDK)).toEqual({ x: 0, y: 0, width: SDK.width, height: SDK.height });
	});

	it('renderPrint reads and writes back only the photo when colour is adjusted', () => {
		const reads: number[][] = [];
		const noop = () => {};
		const ctx = {
			save: noop, restore: noop, setTransform: noop, fillRect: noop, beginPath: noop, rect: noop,
			clip: noop, translate: noop, rotate: noop, drawImage: noop, putImageData: noop,
			getImageData: (x: number, y: number, w: number, h: number) => {
				reads.push([x, y, w, h]);
				return { data: new Uint8ClampedArray(w * h * 4) };
			}
		} as unknown as CanvasRenderingContext2D;
		const image = { bitmap: {} as ImageBitmap, width: 3024, height: 4032, originalWidth: 3024, originalHeight: 4032 };
		renderPrint(ctx, image, framing({ mode: 'fit' }), { ...COLOUR.defaults, warmth: 0.5 });
		const area = photoPixels(computePlacement(image, framing({ mode: 'fit' })));
		expect(reads).toEqual([[area!.x, area!.y, area!.width, area!.height]]);
		expect(area!.y).toBeGreaterThan(0); // the paper bands are left alone
	});

	it('inset covers the safe area only, like the official collage inset', () => {
		const p = computePlacement({ width: 3024, height: 4032 }, framing({ mode: 'inset' }), SDK);
		expect(p.frame.x).toBeCloseTo(20, 9);
		expect(p.frame.y).toBeCloseTo(15, 9);
		expect(p.frame.width).toBeCloseTo(1000, 9);
		expect(p.frame.height).toBeCloseTo(1530, 9);
		// The photo covers the 1000 x 1530 frame: full height, overflow centred sideways.
		expect(p.height).toBeCloseTo(1530, 6);
		expect(p.width).toBeCloseTo(1147.5, 6);
		expect(p.y).toBeCloseTo(15, 6);
		expect(p.x).toBeCloseTo(20 - 147.5 / 2, 6);
		expect(p.slackX).toBeCloseTo(-147.5, 6);
	});

	it('pans within the free axis only and clamps at the edges', () => {
		const photo = { width: 3024, height: 4032 };
		expect(pannableAxes(photo, framing(), SMALL)).toEqual({ x: true, y: false });

		// Dragging right by 10 px moves the photo right by 10 px.
		const before = computePlacement(photo, framing(), SMALL);
		const moved = panBy(photo, framing(), 10, 25, SMALL);
		expect(moved.panY).toBe(0.5);
		const after = computePlacement(photo, framing(moved), SMALL);
		expect(after.x - before.x).toBeCloseTo(10, 6);

		// It stops when the photo's edge meets the paper's edge.
		const farRight = computePlacement(photo, framing(panBy(photo, framing(), 9999, 0, SMALL)), SMALL);
		expect(farRight.x).toBeCloseTo(0, 6);
		const farLeft = computePlacement(photo, framing(panBy(photo, framing(), -9999, 0, SMALL)), SMALL);
		expect(farLeft.x + farLeft.width).toBeCloseTo(SMALL.width, 6);
	});

	it('stops an inset photo at the edges of the safe area', () => {
		const photo = { width: 3024, height: 4032 };
		const inset = framing({ mode: 'inset' });
		const farRight = computePlacement(photo, { ...inset, ...panBy(photo, inset, 9999, 0, SDK) }, SDK);
		expect(farRight.x).toBeCloseTo(20, 6);
		const farLeft = computePlacement(photo, { ...inset, ...panBy(photo, inset, -9999, 0, SDK) }, SDK);
		expect(farLeft.x + farLeft.width).toBeCloseTo(1020, 6);
	});

	it('moves in the drag direction in fit mode as well', () => {
		const photo = { width: 3024, height: 4032 };
		const fit = framing({ mode: 'fit' });
		const before = computePlacement(photo, fit, SMALL);
		const after = computePlacement(photo, { ...fit, ...panBy(photo, fit, 0, -20, SMALL) }, SMALL);
		expect(after.y - before.y).toBeCloseTo(-20, 6);
	});

	it('computes the safe area rectangle from the per-edge insets', () => {
		const rect = safeAreaRect(SDK);
		expect(rect.x).toBeCloseTo(20, 9);
		expect(rect.y).toBeCloseTo(15, 9);
		expect(rect.width).toBeCloseTo(1000, 9);
		expect(rect.height).toBeCloseTo(1530, 9);
		expect(
			safeAreaRect({ width: 100, height: 200 }, { top: 0.1, right: 0.2, bottom: 0, left: 0.05 })
		).toEqual({ x: 5, y: 20, width: 75, height: 180 });
	});
});

describe('colour', () => {
	const pixels = () => Uint8ClampedArray.from([200, 100, 50, 255, 10, 250, 128, 77]);

	it('leaves pixels untouched at the default (identity) settings', () => {
		const rgba = pixels();
		adjustPixels(rgba, COLOUR.defaults);
		expect([...rgba]).toEqual([...pixels()]);
	});

	it('removes colour at saturation 0 and keeps alpha', () => {
		const rgba = pixels();
		adjustPixels(rgba, { saturation: 0, warmth: 0 });
		const luma = Math.round(0.2126 * 200 + 0.7152 * 100 + 0.0722 * 50);
		expect([...rgba.subarray(0, 4)]).toEqual([luma, luma, luma, 255]);
		expect(rgba[7]).toBe(77);
	});

	it('warms by shifting red up and blue down, clamped to 0..255', () => {
		const rgba = Uint8ClampedArray.from([200, 100, 50, 255, 250, 100, 5, 255]);
		adjustPixels(rgba, { saturation: 1, warmth: 1 });
		expect([...rgba]).toEqual([
			200 + COLOUR.warmthLevels,
			100,
			50 - COLOUR.warmthLevels,
			255,
			255,
			100,
			0,
			255
		]);
	});

	it('pushes channels away from grey when saturation is raised', () => {
		const rgba = Uint8ClampedArray.from([200, 100, 50, 255]);
		adjustPixels(rgba, { saturation: 1.5, warmth: 0 });
		expect(rgba[0]).toBeGreaterThan(200);
		expect(rgba[2]).toBeLessThan(50);
	});
});
