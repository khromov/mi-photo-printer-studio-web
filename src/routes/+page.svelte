<script lang="ts">
	import { onMount } from 'svelte';
	import DevicePanel from '#lib/components/DevicePanel.svelte';
	import EditorControls from '#lib/components/EditorControls.svelte';
	import PaperStage from '#lib/components/PaperStage.svelte';
	import PrintPanel from '#lib/components/PrintPanel.svelte';
	import SettingsPanel from '#lib/components/SettingsPanel.svelte';
	import { TIMING } from '#lib/printer/config.ts';
	import { editor } from '#lib/state/editor.svelte.ts';
	import { printer } from '#lib/state/printer.svelte.ts';

	let fileInput = $state<HTMLInputElement>();
	let dragDepth = $state(0);
	let now = $state(Date.now());

	onMount(() => printer.init());

	// A clock for elapsed times and the progress estimate, only while a job runs.
	$effect(() => {
		if (!printer.jobActive) return;
		now = Date.now();
		const timer = setInterval(() => (now = Date.now()), 500);
		return () => clearInterval(timer);
	});

	/** Rough overall progress: sending is measured, printing is estimated from ~90 s. */
	const progress = $derived.by(() => {
		const job = printer.job;
		switch (job.phase) {
			case 'preparing':
				return 0.02;
			case 'checking':
				return 0.04;
			case 'sending':
				return 0.05 + 0.15 * ((job.chunk ?? 0) / Math.max(1, job.totalChunks ?? 1));
			case 'printing':
				return 0.2 + 0.78 * Math.min(1, (now - job.phaseSince) / TIMING.typicalPrintMs);
			case 'finished':
				return 1;
			default:
				return 0;
		}
	});

	/** How far down the sheet the print is, for the preview. Null when nothing is printing. */
	const printed = $derived.by(() => {
		const job = printer.job;
		if (job.phase === 'printing') {
			return Math.min(0.98, (now - job.phaseSince) / TIMING.typicalPrintMs);
		}
		return printer.jobActive ? 0 : null;
	});

	const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;

	function pick() {
		fileInput?.click();
	}

	function chosen(event: Event & { currentTarget: HTMLInputElement }) {
		const file = event.currentTarget.files?.[0];
		if (file && !printer.jobActive) void editor.load(file, file.name);
		event.currentTarget.value = '';
	}

	function drop(event: DragEvent) {
		if (!hasFiles(event)) return;
		event.preventDefault();
		dragDepth = 0;
		const file = event.dataTransfer?.files[0];
		if (file && !printer.jobActive) void editor.load(file, file.name);
	}
</script>

<svelte:window
	ondragenter={(event) => {
		if (hasFiles(event)) dragDepth++;
	}}
	ondragleave={(event) => {
		if (hasFiles(event)) dragDepth = Math.max(0, dragDepth - 1);
	}}
	ondragover={(event) => {
		if (hasFiles(event)) event.preventDefault();
	}}
	ondrop={drop}
/>

<input
	bind:this={fileInput}
	type="file"
	accept="image/*"
	class="visually-hidden"
	tabindex="-1"
	aria-hidden="true"
	onchange={chosen}
/>

<div class="page">
	<header class="masthead">
		<svg class="mark" width="44" height="44" viewBox="0 0 32 32" aria-hidden="true">
			<rect width="32" height="32" rx="9" fill="var(--accent)" />
			<rect x="9" y="5" width="14" height="19" rx="2" fill="#fffdf8" />
			<rect x="5" y="20" width="22" height="7" rx="3.5" fill="#26231f" />
			<circle cx="23" cy="23.5" r="1.3" fill="#fffdf8" />
		</svg>
		<h1>Pocket Print for Xiaomi</h1>
	</header>

	<main>
		<!-- Its own grid, so the sticky side column stops at the end of the editor. -->
		<div class="workspace">
			<div class="editor">
				<PaperStage
					onpick={pick}
					dropping={dragDepth > 0 && !printer.jobActive}
					locked={printer.jobActive}
					{printed}
				/>
				<EditorControls onpick={pick} locked={printer.jobActive} />
			</div>

			<div class="side">
				<DevicePanel />
				<PrintPanel {now} {progress} />
			</div>
		</div>

		<SettingsPanel />
	</main>
</div>

<style>
	.page {
		max-width: 1120px;
		margin: 0 auto;
		padding: 28px 24px 48px;
	}

	.masthead {
		display: flex;
		align-items: center;
		gap: 14px;
		margin-bottom: 24px;
	}

	.mark {
		flex: none;
		filter: drop-shadow(0 3px 0 var(--accent-deep));
	}

	h1 {
		font-size: 32px;
		font-weight: 800;
		line-height: 1.05;
		letter-spacing: -0.03em;
	}

	main {
		display: flex;
		flex-direction: column;
		gap: 24px;
	}

	.workspace {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(320px, 390px);
		gap: 24px;
		align-items: start;
	}

	.editor,
	.side {
		display: flex;
		flex-direction: column;
		gap: 16px;
		min-width: 0;
	}

	/* Keep the printer and the Print button in view while the photo controls scroll. */
	@media (min-width: 861px) and (min-height: 820px) {
		.side {
			position: sticky;
			top: 20px;
			z-index: 1;
		}
	}

	@media (max-width: 860px) {
		.page {
			padding: 20px 14px 40px;
		}

		.workspace {
			grid-template-columns: minmax(0, 1fr);
		}

		h1 {
			font-size: 27px;
		}
	}
</style>
