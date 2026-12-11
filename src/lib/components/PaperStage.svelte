<script lang="ts">
	import { OUTPUT, TRIM_GUIDE } from '../printer/config';
	import { renderPrint, safeAreaRect } from '../printer/image';
	import { editor } from '../state/editor.svelte';

	interface Props {
		/** Open the file picker. */
		onpick: () => void;
		/** A file is being dragged over the window. */
		dropping?: boolean;
		/** The photo cannot be moved right now (a print is running). */
		locked?: boolean;
		/** 0..1 while a print is running: how far down the sheet the print has got. */
		printed?: number | null;
	}

	let { onpick, dropping = false, locked = false, printed = null }: Props = $props();

	let canvas = $state<HTMLCanvasElement>();
	let grab = $state<{ pointer: number; x: number; y: number } | null>(null);

	const { width: W, height: H } = OUTPUT;
	const safe = safeAreaRect(OUTPUT, TRIM_GUIDE);

	const movable = $derived(editor.freeAxis !== null && !locked);

	// The preview canvas has the exact pixel size of the print and is drawn by the same
	// function that renders the JPEG.
	$effect(() => {
		const image = editor.image;
		const framing = editor.framing;
		const colour = editor.colour;
		if (!canvas || !image) return;
		const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
		if (ctx) renderPrint(ctx, image, framing, colour);
	});

	function pointerdown(event: PointerEvent) {
		if (!movable || event.button !== 0) return;
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
		grab = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
	}

	function pointermove(event: PointerEvent) {
		if (!grab || event.pointerId !== grab.pointer) return;
		const scale = W / (event.currentTarget as HTMLElement).clientWidth;
		editor.moveBy((event.clientX - grab.x) * scale, (event.clientY - grab.y) * scale);
		grab = { pointer: grab.pointer, x: event.clientX, y: event.clientY };
	}

	function pointerup(event: PointerEvent) {
		if (grab && event.pointerId === grab.pointer) grab = null;
	}
</script>

<div class="stage" class:dropping style:--ratio={W / H}>
	<div class="slot" aria-hidden="true"><span class="led"></span></div>

	{#if editor.image}
		<!-- Dragging is a pointer shortcut; the "position" slider in the controls does the same
		     from the keyboard. -->
		<div
			class="paper photo"
			class:movable
			class:grabbing={grab !== null}
			style:touch-action={movable ? (editor.freeAxis === 'x' ? 'pan-y' : 'pan-x') : 'auto'}
			role="img"
			aria-label="Print preview of {editor.fileName ?? 'your photo'}, cropped to the paper"
			onpointerdown={pointerdown}
			onpointermove={pointermove}
			onpointerup={pointerup}
			onpointercancel={pointerup}
		>
			<canvas bind:this={canvas} width={W} height={H} aria-hidden="true"></canvas>

			{#if editor.showSafeArea}
				<svg class="safe" viewBox="0 0 {W} {H}" preserveAspectRatio="none" aria-hidden="true">
					<path
						class="trim"
						fill-rule="evenodd"
						d="M0 0H{W}V{H}H0Z M{safe.x} {safe.y}h{safe.width}v{safe.height}h{-safe.width}Z"
					/>
					<rect class="edge under" x={safe.x} y={safe.y} width={safe.width} height={safe.height} />
					<rect class="edge" x={safe.x} y={safe.y} width={safe.width} height={safe.height} />
				</svg>
			{/if}

			{#if printed !== null}
				<div class="unprinted" style:top="{Math.round(printed * 1000) / 10}%" aria-hidden="true"></div>
			{/if}
		</div>
	{:else}
		<button type="button" class="paper empty" onclick={onpick} disabled={editor.loading}>
			<svg width="44" height="44" viewBox="0 0 44 44" fill="none" aria-hidden="true">
				<rect x="5" y="9" width="34" height="26" rx="5" stroke="currentColor" stroke-width="2.5" />
				<circle cx="15.5" cy="18.5" r="3" stroke="currentColor" stroke-width="2.5" />
				<path
					d="M6 30l9-8 7 6 5-4 11 9"
					stroke="currentColor"
					stroke-width="2.5"
					stroke-linejoin="round"
				/>
			</svg>
			<span class="empty-title">{editor.loading ? 'Reading photo…' : 'Drop a photo here'}</span>
			<span class="empty-sub">or click to choose one</span>
			<span class="eyebrow">JPEG · PNG · WebP</span>
		</button>
	{/if}

	<p class="caption mono">
		<span>{OUTPUT.paperLabel} · {W} × {H} px · {OUTPUT.dpi} dpi</span>
		{#if editor.image}
			<span class="file" title={editor.fileName}>{editor.fileName}</span>
		{/if}
	</p>

	{#if editor.error}
		<p class="problem" role="alert">{editor.error}</p>
	{/if}

	{#if dropping}
		<div class="drop-veil" aria-hidden="true"><span>Drop to load</span></div>
	{/if}
</div>

<style>
	.stage {
		--paper-w: min(100%, calc(clamp(330px, 62vh, 600px) * var(--ratio)));
		position: relative;
		display: flex;
		flex-direction: column;
		align-items: center;
		padding: 26px 20px 18px;
		border-radius: 28px;
		background:
			radial-gradient(120% 80% at 50% 0%, rgb(255 255 255 / 0.5), transparent 60%), var(--well);
		border: 1px solid var(--line);
		box-shadow: inset 0 2px 6px rgb(80 60 30 / 0.12);
		overflow: hidden;
	}

	/* The printer's paper slot: the sheet hangs out of it. */
	.slot {
		position: relative;
		z-index: 2;
		width: calc(var(--paper-w) + 44px);
		max-width: 100%;
		height: 18px;
		border-radius: 10px;
		background: linear-gradient(#fdfbf6, #e6dfd1);
		border: 1px solid var(--line-strong);
		box-shadow:
			0 6px 10px -6px rgb(60 45 20 / 0.45),
			inset 0 -5px 0 -1px rgb(38 35 31 / 0.82);
	}

	.led {
		position: absolute;
		top: 4px;
		right: 14px;
		width: 5px;
		height: 5px;
		border-radius: 50%;
		background: #fff;
		box-shadow: 0 0 0 1px var(--line-strong);
	}

	.paper {
		position: relative;
		z-index: 1;
		width: var(--paper-w);
		aspect-ratio: var(--ratio);
		margin-top: -3px;
		border-radius: 0 0 7px 7px;
		background: #fff;
		box-shadow:
			0 1px 0 rgb(38 35 31 / 0.08),
			0 22px 34px -18px rgb(60 45 20 / 0.5);
		overflow: hidden;
	}

	.photo {
		user-select: none;
		-webkit-user-select: none;
	}

	.photo.movable {
		cursor: grab;
	}

	.photo.grabbing {
		cursor: grabbing;
	}

	canvas {
		display: block;
		width: 100%;
		height: 100%;
	}

	.safe {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		pointer-events: none;
	}

	.trim {
		fill: rgb(38 35 31 / 0.3);
	}

	.edge {
		fill: none;
		stroke: #fff;
		stroke-width: 1.5px;
		stroke-dasharray: 7 6;
		vector-effect: non-scaling-stroke;
	}

	.edge.under {
		stroke: rgb(38 35 31 / 0.55);
		stroke-dasharray: none;
	}

	/* While printing: the part of the sheet the print has not reached yet. */
	.unprinted {
		position: absolute;
		inset: 0;
		background: rgb(255 255 255 / 0.62);
		border-top: 2px solid var(--accent);
		pointer-events: none;
		transition: top 600ms linear;
	}

	.empty {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 6px;
		padding: 24px;
		border: 0;
		color: var(--ink-soft);
		cursor: pointer;
		text-align: center;
	}

	.empty::before {
		content: '';
		position: absolute;
		inset: 14px;
		border: 2px dashed var(--line-strong);
		border-radius: 10px;
		transition: border-color 120ms ease;
	}

	.empty:hover::before,
	.stage.dropping .empty::before {
		border-color: var(--accent);
	}

	.empty:focus-visible {
		outline-offset: -8px;
	}

	.empty svg {
		margin-bottom: 8px;
		color: var(--accent);
	}

	.empty-title {
		font-size: 21px;
		font-weight: 700;
		letter-spacing: -0.01em;
		color: var(--ink);
	}

	.empty-sub {
		margin-bottom: 14px;
		font-size: 15px;
	}

	.caption {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		gap: 4px 16px;
		width: var(--paper-w);
		margin-top: 16px;
		font-size: 11.5px;
		letter-spacing: 0.04em;
		text-transform: uppercase;
		color: var(--ink-soft);
	}

	.file {
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		text-transform: none;
	}

	.problem {
		width: var(--paper-w);
		margin-top: 10px;
		padding: 10px 12px;
		border-radius: 12px;
		background: var(--accent-wash);
		color: var(--accent-deep);
		font-size: 14px;
		font-weight: 550;
	}

	.drop-veil {
		position: absolute;
		inset: 0;
		z-index: 3;
		display: grid;
		place-items: center;
		background: rgb(243 238 229 / 0.82);
		border: 3px dashed var(--accent);
		border-radius: inherit;
	}

	.drop-veil span {
		padding: 10px 18px;
		border-radius: 999px;
		background: var(--ink);
		color: var(--paper);
		font-weight: 700;
	}
</style>
