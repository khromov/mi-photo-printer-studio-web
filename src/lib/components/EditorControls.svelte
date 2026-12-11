<script lang="ts">
	import { COLOUR, ZINK_TONE, type ZinkToneLevel } from '../printer/config';
	import type { FitMode } from '../printer/image';
	import { editor } from '../state/editor.svelte';

	interface Props {
		onpick: () => void;
		/** Controls are frozen while a print is running. */
		locked?: boolean;
	}

	let { onpick, locked = false }: Props = $props();

	const MODES: { id: FitMode; label: string }[] = [
		{ id: 'fill', label: 'Fill' },
		{ id: 'inset', label: 'Inset' },
		{ id: 'fit', label: 'Fit' }
	];

	// Off, then every strength defined in the config, in that order.
	const ZINK_LEVELS: ZinkToneLevel[] = [
		'off',
		...(Object.keys(ZINK_TONE.levels) as Exclude<ZinkToneLevel, 'off'>[])
	];
	const capitalise = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

	const disabled = $derived(locked || !editor.image);
	const position = $derived(editor.freeAxis === 'y' ? editor.panY : editor.panX);

	function setPosition(value: number) {
		if (editor.freeAxis === 'y') editor.panY = value;
		else if (editor.freeAxis === 'x') editor.panX = value;
	}

	const percent = (value: number) => `${Math.round(value * 100)}%`;
	const signed = (value: number) => `${value > 0 ? '+' : ''}${Math.round(value * 100)}`;
</script>

<section class="card controls" aria-label="Photo">
	<div class="row top">
		<fieldset class="segmented" {disabled}>
			<legend class="visually-hidden">How the photo fits the paper</legend>
			{#each MODES as mode (mode.id)}
				<label>
					<input
						type="radio"
						name="fit-mode"
						checked={editor.mode === mode.id}
						onchange={() => editor.setMode(mode.id)}
					/>
					<span>{mode.label}</span>
				</label>
			{/each}
		</fieldset>

		<button type="button" class="btn" {disabled} onclick={() => editor.rotate()}>
			<svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
				<path
					d="M14.5 9a5.5 5.5 0 1 1-1.8-4.07"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
				/>
				<path d="M13.2 1.6v3.6H9.6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
			</svg>
			Rotate 90°
		</button>

		<button type="button" class="btn" disabled={locked || editor.loading} onclick={onpick}>
			{editor.image ? 'Change photo' : 'Choose photo'}
		</button>
	</div>

	<div class="row slider">
		<label for="position" class="eyebrow">Position</label>
		<span class="ends mono" aria-hidden="true">{editor.freeAxis === 'y' ? 'Top' : 'Left'}</span>
		<input
			id="position"
			type="range"
			min="0"
			max="1"
			step="0.005"
			value={position}
			disabled={disabled || editor.freeAxis === null}
			aria-valuetext={percent(position)}
			oninput={(event) => setPosition(event.currentTarget.valueAsNumber)}
		/>
		<span class="ends mono" aria-hidden="true">{editor.freeAxis === 'y' ? 'Bottom' : 'Right'}</span>
	</div>
	<p class="hint">
		{#if editor.image && editor.freeAxis === null}
			This photo fits the sheet exactly, so there is nothing to move.
		{:else}
			Or drag the photo on the sheet.
		{/if}
	</p>

	<!-- The hint is always there, whatever the switch says, so toggling moves nothing. -->
	<label class="switch">
		<input
			type="checkbox"
			role="switch"
			aria-labelledby="safe-area-title"
			aria-describedby="safe-area-hint"
			bind:checked={editor.showSafeArea}
		/>
		<span class="track" aria-hidden="true"></span>
		<span>
			<span id="safe-area-title" class="switch-title">Safe area</span>
			<span id="safe-area-hint" class="hint">
				Shows what the printer may trim off. Keep faces and text inside the dashed line.
			</span>
		</span>
	</label>

	<div class="tone">
		<div class="tone-head">
			<span class="eyebrow">Tone</span>
			<button
				type="button"
				class="btn btn-small"
				disabled={disabled || !editor.colourChanged}
				onclick={() => editor.resetColour()}
			>
				Reset
			</button>
		</div>
		<div class="row slider">
			<label for="saturation">Saturation</label>
			<input
				id="saturation"
				type="range"
				min={COLOUR.saturation.min}
				max={COLOUR.saturation.max}
				step={COLOUR.saturation.step}
				bind:value={editor.saturation}
				{disabled}
				aria-valuetext={percent(editor.saturation)}
			/>
			<output class="mono" for="saturation">{percent(editor.saturation)}</output>
		</div>
		<div class="row slider">
			<label for="warmth">Warmth</label>
			<input
				id="warmth"
				type="range"
				min={COLOUR.warmth.min}
				max={COLOUR.warmth.max}
				step={COLOUR.warmth.step}
				bind:value={editor.warmth}
				{disabled}
				aria-valuetext={signed(editor.warmth)}
			/>
			<output class="mono" for="warmth">{signed(editor.warmth)}</output>
		</div>

		<!-- Printer compensation, applied after the sliders. Starts off, never remembered. -->
		<div class="zink">
			<span id="zink-tone-label" class="zink-title">ZINK tone</span>
			<fieldset
				class="segmented"
				aria-labelledby="zink-tone-label"
				aria-describedby="zink-tone-hint"
				{disabled}
			>
				{#each ZINK_LEVELS as level (level)}
					<label>
						<input
							type="radio"
							name="zink-tone"
							checked={editor.zinkTone === level}
							onchange={() => (editor.zinkTone = level)}
						/>
						<span>{capitalise(level)}</span>
					</label>
				{/each}
			</fieldset>
			<p id="zink-tone-hint" class="hint">
				Lifts shadows, keeps highlight detail and deepens reds for ZINK paper. Medium is
				recommended. Not for dark photos: near-black areas can turn grey-green, more so at
				Strong.
			</p>
		</div>
	</div>
</section>

<style>
	.controls {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}

	.row {
		display: flex;
		align-items: center;
		gap: 10px;
	}

	.top {
		flex-wrap: wrap;
	}

	.segmented {
		display: inline-flex;
		margin: 0;
		padding: 3px;
		border: 1.5px solid var(--line-strong);
		border-radius: var(--radius-key);
		background: var(--well);
		min-width: 0;
	}

	.segmented label {
		position: relative;
		cursor: pointer;
	}

	.segmented input {
		position: absolute;
		inset: 0;
		opacity: 0;
		margin: 0;
		cursor: inherit;
	}

	.segmented span {
		display: grid;
		place-items: center;
		min-width: 54px;
		min-height: 36px;
		padding: 0 12px;
		border-radius: 10px;
		font-size: 15px;
		font-weight: 650;
		color: var(--ink-soft);
		transition:
			background-color 120ms ease,
			color 120ms ease;
	}

	.segmented input:checked + span {
		background: var(--ink);
		color: var(--paper);
	}

	.segmented input:focus-visible + span {
		outline: 3px solid var(--ink);
		outline-offset: 3px;
	}

	.segmented:disabled label {
		cursor: not-allowed;
		opacity: 0.6;
	}

	.slider label {
		flex: none;
		width: 88px;
	}

	.slider label:not(.eyebrow) {
		font-size: 14.5px;
		font-weight: 550;
	}

	.slider input {
		flex: 1;
		min-width: 0;
	}

	.ends,
	output {
		flex: none;
		font-size: 11.5px;
		color: var(--ink-soft);
	}

	.ends {
		text-transform: uppercase;
		letter-spacing: 0.06em;
	}

	output {
		width: 44px;
		text-align: right;
		font-size: 12.5px;
	}

	.switch {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 12px 0 2px;
		border-top: 1px solid var(--line);
		cursor: pointer;
	}

	.zink {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px 12px;
		padding-top: 10px;
	}

	.zink-title {
		font-weight: 650;
	}

	.zink .hint {
		flex-basis: 100%;
	}

	.switch input {
		position: absolute;
		opacity: 0;
		width: 46px;
		height: 28px;
		margin: 0;
		cursor: inherit;
	}

	.track {
		position: relative;
		flex: none;
		width: 46px;
		height: 28px;
		border: 1.5px solid var(--line-strong);
		border-radius: 999px;
		background: var(--well);
		transition: background-color 120ms ease;
	}

	.track::after {
		content: '';
		position: absolute;
		top: 2px;
		left: 2px;
		width: 21px;
		height: 21px;
		border-radius: 50%;
		background: var(--key);
		box-shadow:
			0 0 0 1.5px var(--line-strong),
			0 2px 0 var(--line-strong);
		transition: transform 120ms ease;
	}

	.switch input:checked + .track {
		background: var(--accent);
		border-color: var(--accent-deep);
	}

	.switch input:checked + .track::after {
		transform: translateX(18px);
		box-shadow:
			0 0 0 1.5px var(--accent-deep),
			0 2px 0 var(--accent-deep);
	}

	.switch input:focus-visible + .track {
		outline: 3px solid var(--ink);
		outline-offset: 3px;
	}

	.switch-title {
		display: block;
		font-weight: 650;
	}

	.switch .hint {
		display: block;
		text-wrap: pretty;
	}

	.tone {
		display: flex;
		flex-direction: column;
		gap: 4px;
		padding-top: 12px;
		border-top: 1px solid var(--line);
	}

	.tone-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}
</style>
