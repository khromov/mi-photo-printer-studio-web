/** What the user is about to print: the photo, how it sits on the paper, and its tone. */
import { COLOUR, type ColourSettings, type ZinkToneLevel } from '../printer/config';
import {
	computePlacement,
	decodeImage,
	defaultFraming,
	encodePrintJpeg,
	panBy,
	type FitMode,
	type Framing,
	type LoadedImage
} from '../printer/image';

class Editor {
	image = $state.raw<LoadedImage | null>(null);
	fileName = $state<string | null>(null);
	loading = $state(false);
	error = $state<string | null>(null);

	mode = $state<FitMode>('fill');
	quarterTurns = $state(0);
	panX = $state(0.5);
	panY = $state(0.5);
	showSafeArea = $state(true);

	saturation = $state(COLOUR.defaults.saturation);
	warmth = $state(COLOUR.defaults.warmth);
	/** Printer compensation for ZINK paper. Starts off; not remembered between visits. */
	zinkTone = $state<ZinkToneLevel>(COLOUR.defaults.zinkTone);

	readonly framing: Framing = $derived({
		mode: this.mode,
		quarterTurns: this.quarterTurns,
		panX: this.panX,
		panY: this.panY
	});

	readonly colour: ColourSettings = $derived({
		saturation: this.saturation,
		warmth: this.warmth,
		zinkTone: this.zinkTone
	});

	/** The one axis along which the photo can be moved, if any. */
	readonly freeAxis: 'x' | 'y' | null = $derived.by(() => {
		if (!this.image) return null;
		const { slackX, slackY } = computePlacement(this.image, this.framing);
		if (Math.abs(slackX) >= 0.5) return 'x';
		if (Math.abs(slackY) >= 0.5) return 'y';
		return null;
	});

	readonly colourChanged = $derived(
		this.saturation !== COLOUR.defaults.saturation ||
			this.warmth !== COLOUR.defaults.warmth ||
			this.zinkTone !== COLOUR.defaults.zinkTone
	);

	#loadToken = 0;

	async load(file: Blob, name = 'photo'): Promise<void> {
		const token = ++this.#loadToken;
		this.loading = true;
		this.error = null;
		try {
			const image = await decodeImage(file);
			if (token !== this.#loadToken) {
				image.bitmap.close();
				return;
			}
			this.image?.bitmap.close();
			const framing = defaultFraming(image);
			this.image = image;
			this.fileName = name;
			this.mode = framing.mode;
			this.quarterTurns = framing.quarterTurns;
			this.panX = framing.panX;
			this.panY = framing.panY;
		} catch {
			if (token !== this.#loadToken) return;
			this.error =
				'That file could not be read as an image. JPEG, PNG and WebP work; HEIC photos need converting first.';
		} finally {
			if (token === this.#loadToken) this.loading = false;
		}
	}

	setMode(mode: FitMode): void {
		this.mode = mode;
		this.recentre();
	}

	rotate(): void {
		this.quarterTurns = (this.quarterTurns + 1) % 4;
		this.recentre();
	}

	recentre(): void {
		this.panX = 0.5;
		this.panY = 0.5;
	}

	/** Move the photo by this many output pixels (used while dragging). */
	moveBy(dx: number, dy: number): void {
		if (!this.image) return;
		const next = panBy(this.image, this.framing, dx, dy);
		this.panX = next.panX;
		this.panY = next.panY;
	}

	/** Sliders back to neutral, ZINK tone back to off. */
	resetColour(): void {
		this.saturation = COLOUR.defaults.saturation;
		this.warmth = COLOUR.defaults.warmth;
		this.zinkTone = COLOUR.defaults.zinkTone;
	}

	/** The exact JPEG bytes for the printer, from the same renderer as the preview. */
	async encode(): Promise<Uint8Array<ArrayBuffer>> {
		if (!this.image) throw new Error('Pick a photo first.');
		return encodePrintJpeg(this.image, this.framing, this.colour);
	}
}

export const editor = new Editor();
