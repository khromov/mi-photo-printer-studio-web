/**
 * Image preparation: decode (respecting EXIF orientation), place the photo on the 2 × 3 paper
 * (fill or fit, pan, quarter turns), adjust colour, and encode the JPEG the printer gets.
 *
 * The preview canvas and the JPEG are drawn by the same `renderPrint`, at the same pixel size,
 * so the preview is exactly what is sent. The geometry and colour maths are pure functions.
 */
import {
	COLOUR,
	FRAMING,
	JPEG,
	OUTPUT,
	SAFE_AREA,
	type ColourSettings,
	type EdgeInsets
} from './config';
import { zinkToneHook } from './zink-tone';

/**
 * fill  = cover the whole sheet (full-bleed) and crop; the printer trims the outer edge.
 * inset = cover the safe area only, leaving a thin white margin, like the official app's
 *         collages: nothing of the crop is lost to the trim.
 * fit   = show the whole photo with a white border.
 */
export type FitMode = 'fill' | 'inset' | 'fit';

export interface Size {
	width: number;
	height: number;
}

export interface Framing {
	mode: FitMode;
	/** Clockwise quarter turns applied to the photo. */
	quarterTurns: number;
	/** Position along the free axis, 0..1 (0.5 = centred). */
	panX: number;
	panY: number;
}

export interface Placement {
	quarterTurns: 0 | 1 | 2 | 3;
	/** Output pixels per source pixel. */
	scale: number;
	/** Bounding box of the turned photo on the paper, in output pixels. */
	x: number;
	y: number;
	width: number;
	height: number;
	/** The area the photo is fitted to and clipped by: the sheet, or the safe area for inset. */
	frame: Rect;
	/** Frame size minus photo size. Negative: the photo overflows and is cropped. */
	slackX: number;
	slackY: number;
}

export interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/* --------------------------------------------------------------- geometry */

export function normaliseTurns(quarterTurns: number): 0 | 1 | 2 | 3 {
	return (((Math.round(quarterTurns) % 4) + 4) % 4) as 0 | 1 | 2 | 3;
}

export function turnedSize(source: Size, quarterTurns: number): Size {
	return normaliseTurns(quarterTurns) % 2 === 1
		? { width: source.height, height: source.width }
		: { width: source.width, height: source.height };
}

/** Landscape photos start turned by a quarter so they fill the portrait paper. */
export function initialQuarterTurns(source: Size): number {
	return FRAMING.autoRotateLandscape && source.width > source.height
		? FRAMING.autoRotateQuarterTurns
		: 0;
}

export function defaultFraming(source: Size): Framing {
	return { mode: 'fill', quarterTurns: initialQuarterTurns(source), panX: 0.5, panY: 0.5 };
}

export function computePlacement(
	source: Size,
	framing: Framing,
	out: Size = OUTPUT,
	insets: EdgeInsets = SAFE_AREA
): Placement {
	const quarterTurns = normaliseTurns(framing.quarterTurns);
	const turned = turnedSize(source, quarterTurns);
	const frame: Rect =
		framing.mode === 'inset'
			? safeAreaRect(out, insets)
			: { x: 0, y: 0, width: out.width, height: out.height };
	const scaleX = frame.width / turned.width;
	const scaleY = frame.height / turned.height;
	const scale = framing.mode === 'fit' ? Math.min(scaleX, scaleY) : Math.max(scaleX, scaleY);
	const width = turned.width * scale;
	const height = turned.height * scale;
	const snap = (slack: number) => (Math.abs(slack) < 1e-6 ? 0 : slack);
	const slackX = snap(frame.width - width);
	const slackY = snap(frame.height - height);
	return {
		quarterTurns,
		scale,
		width,
		height,
		frame,
		slackX,
		slackY,
		x: frame.x + slackX * clamp01(framing.panX),
		y: frame.y + slackY * clamp01(framing.panY)
	};
}

/** Move the photo by (dx, dy) output pixels, staying within the free range of each axis. */
export function panBy(
	source: Size,
	framing: Framing,
	dx: number,
	dy: number,
	out: Size = OUTPUT
): { panX: number; panY: number } {
	const { slackX, slackY } = computePlacement(source, framing, out);
	return {
		panX: Math.abs(slackX) < 0.5 ? 0.5 : clamp01(framing.panX + dx / slackX),
		panY: Math.abs(slackY) < 0.5 ? 0.5 : clamp01(framing.panY + dy / slackY)
	};
}

/** Which axes have room to move the photo. */
export function pannableAxes(
	source: Size,
	framing: Framing,
	out: Size = OUTPUT
): { x: boolean; y: boolean } {
	const { slackX, slackY } = computePlacement(source, framing, out);
	return { x: Math.abs(slackX) >= 0.5, y: Math.abs(slackY) >= 0.5 };
}

/** The safe area (what the official app keeps collage content inside), in output pixels. */
export function safeAreaRect(out: Size = OUTPUT, insets: EdgeInsets = SAFE_AREA): Rect {
	const x = out.width * insets.left;
	const y = out.height * insets.top;
	return {
		x,
		y,
		width: out.width * (1 - insets.left - insets.right),
		height: out.height * (1 - insets.top - insets.bottom)
	};
}

/* ----------------------------------------------------------------- colour */

/** True when the whole colour pipeline leaves the pixels alone. */
export function isIdentityColour(settings: ColourSettings): boolean {
	return settings.saturation === 1 && settings.warmth === 0 && settings.zinkTone === 'off';
}

/** The user's saturation and warmth sliders on 8-bit RGBA pixels, in place. */
export function adjustPixels(
	rgba: Uint8ClampedArray,
	settings: Pick<ColourSettings, 'saturation' | 'warmth'>
): void {
	if (settings.saturation === 1 && settings.warmth === 0) return;
	const { saturation } = settings;
	const shift = settings.warmth * COLOUR.warmthLevels;
	for (let i = 0; i < rgba.length; i += 4) {
		const r = rgba[i];
		const g = rgba[i + 1];
		const b = rgba[i + 2];
		const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
		rgba[i] = luma + (r - luma) * saturation + shift;
		rgba[i + 1] = luma + (g - luma) * saturation;
		rgba[i + 2] = luma + (b - luma) * saturation - shift;
	}
}

/**
 * The whole colour pipeline on 8-bit RGBA pixels, in place, in this order:
 *   1. the user's saturation / warmth sliders
 *   2. the optional COLOUR.hook
 *   3. ZINK tone, unless it is off: printer compensation always comes last
 */
export function applyColour(
	rgba: Uint8ClampedArray,
	width: number,
	height: number,
	settings: ColourSettings
): void {
	adjustPixels(rgba, settings);
	COLOUR.hook?.(rgba, width, height);
	if (settings.zinkTone !== 'off') zinkToneHook(settings.zinkTone)(rgba, width, height);
}

/* ----------------------------------------------------------------- canvas */

export interface LoadedImage extends Size {
	/** Working copy, already turned according to EXIF. */
	bitmap: ImageBitmap;
	originalWidth: number;
	originalHeight: number;
}

/**
 * The working copy keeps about twice the print resolution on the tighter axis. That is
 * plenty for a 626 × 939 print and keeps dragging smooth with 50-megapixel photos.
 */
function workingScale(source: Size): number {
	const long = Math.max(source.width, source.height);
	const short = Math.min(source.width, source.height);
	const outLong = Math.max(OUTPUT.width, OUTPUT.height);
	const outShort = Math.min(OUTPUT.width, OUTPUT.height);
	return Math.min(1, Math.max((2 * outLong) / long, (2 * outShort) / short));
}

export async function decodeImage(file: Blob): Promise<LoadedImage> {
	const full = await createImageBitmap(file, { imageOrientation: 'from-image' });
	const original = { originalWidth: full.width, originalHeight: full.height };
	const scale = workingScale(full);
	if (scale >= 1) return { bitmap: full, width: full.width, height: full.height, ...original };

	try {
		const bitmap = await createImageBitmap(full, {
			resizeWidth: Math.round(full.width * scale),
			resizeHeight: Math.round(full.height * scale),
			resizeQuality: 'high'
		});
		return { bitmap, width: bitmap.width, height: bitmap.height, ...original };
	} finally {
		full.close();
	}
}

type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * The whole canvas pixels the photo covers, inside its frame; null if it covers none. The
 * paper around it (Fit and Inset) is outside, so colour changes leave that white.
 */
export function photoPixels(placement: Placement, out: Size = OUTPUT): Rect | null {
	const { frame } = placement;
	const x0 = Math.max(0, Math.floor(Math.max(frame.x, placement.x)));
	const y0 = Math.max(0, Math.floor(Math.max(frame.y, placement.y)));
	const x1 = Math.min(out.width, Math.ceil(Math.min(frame.x + frame.width, placement.x + placement.width)));
	const y1 = Math.min(out.height, Math.ceil(Math.min(frame.y + frame.height, placement.y + placement.height)));
	return x1 > x0 && y1 > y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
}

/** Draw the print, at output size, onto a canvas of exactly OUTPUT.width × OUTPUT.height. */
export function renderPrint(
	ctx: Context2D,
	image: LoadedImage,
	framing: Framing,
	colour: ColourSettings
): void {
	const { width, height } = OUTPUT;
	const placement = computePlacement(image, framing);

	ctx.save();
	ctx.setTransform(1, 0, 0, 1, 0, 0);
	ctx.fillStyle = FRAMING.paperColour;
	ctx.fillRect(0, 0, width, height);
	ctx.imageSmoothingEnabled = true;
	ctx.imageSmoothingQuality = 'high';
	// Inset mode: whatever overflows the safe area stays white.
	const { frame } = placement;
	ctx.beginPath();
	ctx.rect(frame.x, frame.y, frame.width, frame.height);
	ctx.clip();
	ctx.translate(placement.x + placement.width / 2, placement.y + placement.height / 2);
	ctx.rotate((placement.quarterTurns * Math.PI) / 2);
	const w = image.width * placement.scale;
	const h = image.height * placement.scale;
	ctx.drawImage(image.bitmap, -w / 2, -h / 2, w, h);
	ctx.restore();

	// Only the photo: warmth would otherwise tint the white paper of Fit and Inset.
	const area = photoPixels(placement);
	if (area && (!isIdentityColour(colour) || COLOUR.hook)) {
		const pixels = ctx.getImageData(area.x, area.y, area.width, area.height);
		applyColour(pixels.data, area.width, area.height, colour);
		ctx.putImageData(pixels, area.x, area.y);
	}
}

/** Render and encode the JPEG that is sent to the printer. */
export async function encodePrintJpeg(
	image: LoadedImage,
	framing: Framing,
	colour: ColourSettings
): Promise<Uint8Array<ArrayBuffer>> {
	const canvas = document.createElement('canvas');
	canvas.width = OUTPUT.width;
	canvas.height = OUTPUT.height;
	const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
	if (!ctx) throw new Error('This browser could not create a canvas.');
	renderPrint(ctx, image, framing, colour);
	const blob = await new Promise<Blob | null>((resolve) =>
		canvas.toBlob(resolve, 'image/jpeg', JPEG.quality)
	);
	if (!blob) throw new Error('This browser could not encode the JPEG.');
	return new Uint8Array(await blob.arrayBuffer());
}
