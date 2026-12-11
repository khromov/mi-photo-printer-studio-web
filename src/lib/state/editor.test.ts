import { describe, expect, it } from 'vitest';
import { COLOUR } from '../printer/config';
import { isIdentityColour } from '../printer/image';
import { editor } from './editor.svelte';

describe('editor tone settings', () => {
	it('start neutral, with ZINK tone off: the identity', () => {
		expect(editor.colour).toEqual(COLOUR.defaults);
		expect(editor.zinkTone).toBe('off');
		expect(isIdentityColour(editor.colour)).toBe(true);
		expect(editor.colourChanged).toBe(false);
	});

	it('pass the chosen ZINK tone level to the colour pipeline', () => {
		editor.zinkTone = 'strong';
		expect(editor.colour).toEqual({ saturation: 1, warmth: 0, zinkTone: 'strong' });
		expect(editor.colourChanged).toBe(true);
		editor.resetColour();
	});

	it('Reset puts the sliders back and ZINK tone back to Off', () => {
		editor.saturation = 0.5;
		editor.warmth = -0.4;
		editor.zinkTone = 'medium';
		expect(editor.colourChanged).toBe(true);

		editor.resetColour();
		expect(editor.zinkTone).toBe('off');
		expect(editor.colour).toEqual(COLOUR.defaults);
		expect(editor.colourChanged).toBe(false);
	});
});
