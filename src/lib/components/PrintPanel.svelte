<script lang="ts">
	import { describeErrorCode } from '../printer/error-codes';
	import { isEndedJobState } from '../printer/protocol';
	import { SETTINGS, isSettingEnabled } from '../printer/settings';
	import { editor } from '../state/editor.svelte';
	import { printer, type JobPhase } from '../state/printer.svelte';

	interface Props {
		/** Wall clock, ticking while a job runs. */
		now: number;
		/** 0..1 estimate of how far the current job is. */
		progress: number;
	}

	let { now, progress }: Props = $props();

	const STEPS: { id: JobPhase; label: string }[] = [
		{ id: 'preparing', label: 'Prepare' },
		{ id: 'sending', label: 'Send' },
		{ id: 'printing', label: 'Print' },
		{ id: 'finished', label: 'Done' }
	];
	const ORDER: JobPhase[] = ['preparing', 'checking', 'sending', 'printing', 'finished'];
	const stepOf = (phase: JobPhase) => (phase === 'checking' ? 'preparing' : phase);

	// Cancel / resume live in the settings registry and are shown only here.
	const jobActions = SETTINGS.filter((entry) => entry.placement === 'print-progress');

	const job = $derived(printer.job);
	/**
	 * Cancel and resume act on a job the printer has: from the end of the transfer (the data
	 * holds the link until then), and still after the app stopped (an error report, a timeout),
	 * until the printer says the job has ended.
	 */
	const showJobActions = $derived(
		job.jobId !== undefined &&
			(job.phase === 'printing' || job.phase === 'error') &&
			!isEndedJobState(job.jobState)
	);
	const jobActionError = $derived(
		jobActions.some((action) => action.id === printer.settingError?.id) ? printer.settingError : null
	);
	/** The step the job is in, or the one it failed in. */
	const reachedStep = $derived(
		stepOf(job.phase === 'error' ? (job.failedIn ?? 'preparing') : job.phase)
	);

	const blocker = $derived.by(() => {
		if (printer.jobActive) return null;
		if (!editor.image) return 'Pick a photo first.';
		if (!printer.supported) return 'Printing needs Chrome, Edge or Firefox on a desktop computer, or Chrome on Android.';
		if (!printer.connected) return 'Connect the printer to print.';
		if (!printer.ready) {
			const status = printer.status;
			return status?.error
				? `The printer reports a problem: ${describeErrorCode(status.error)}`
				: `The printer is busy (${status?.category ?? 'unknown state'}).`;
		}
		return null;
	});

	/** Why Print is disabled, or what to do while it runs. Nothing when the way is clear. */
	const note = $derived(
		blocker ?? (printer.jobActive ? 'Keep the printer connected and this tab open.' : null)
	);

	const kb = (bytes: number | undefined) => (bytes === undefined ? '–' : `${Math.round(bytes / 1024)} KB`);
	const clock = (ms: number) => {
		const total = Math.max(0, Math.round(ms / 1000));
		return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
	};
	const two = (n: number | undefined) => String(n ?? 0).padStart(2, '0');

	const line = $derived.by(() => {
		switch (job.phase) {
			case 'preparing':
				return 'Rendering JPEG';
			case 'checking':
				return `Checking printer · ${kb(job.totalBytes)}`;
			case 'sending':
				return `Chunk ${two(job.chunk)}/${two(job.totalChunks)} · ${kb(job.bytesSent)} of ${kb(job.totalBytes)}`;
			case 'printing': {
				const state = job.jobState ?? 'waiting';
				return `Job ${job.jobId} · ${state} · ${clock(now - job.phaseSince)}`;
			}
			case 'finished':
				return `Job ${job.jobId} finished in ${clock((job.endedAt ?? now) - job.startedAt)}`;
			default:
				return '';
		}
	});
</script>

<section class="card" aria-labelledby="print-title">
	<h2 id="print-title" class="visually-hidden">Print</h2>

	<button
		type="button"
		class="btn btn-accent print"
		disabled={blocker !== null || printer.jobActive}
		aria-describedby={note ? 'print-note' : undefined}
		onclick={() => printer.print(() => editor.encode())}
	>
		<svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
			<rect x="6.5" y="2.5" width="11" height="12" rx="1.5" stroke="currentColor" stroke-width="2" />
			<rect x="2.5" y="12.5" width="19" height="8" rx="3" fill="currentColor" />
		</svg>
		{#if printer.jobActive}
			Printing…
		{:else if job.phase === 'finished' || job.phase === 'error'}
			Print again
		{:else}
			Print
		{/if}
	</button>

	{#if note}
		<p id="print-note" class="hint">{note}</p>
	{/if}

	{#if job.phase !== 'idle'}
		<div class="progress">
			<ol class="steps">
				{#each STEPS as step (step.id)}
					{@const here = reachedStep === step.id}
					{@const failed = here && job.phase === 'error'}
					{@const finished = job.phase === 'finished'}
					<li
						class:done={finished || ORDER.indexOf(reachedStep) > ORDER.indexOf(step.id)}
						class:current={here && !failed && !finished}
						class:failed
						aria-current={here ? 'step' : undefined}
					>
						<span class="dot" aria-hidden="true"></span>
						{step.label}
					</li>
				{/each}
			</ol>

			{#if job.phase !== 'error'}
				<div
					class="bar"
					role="progressbar"
					aria-label="Print progress"
					aria-valuemin="0"
					aria-valuemax="100"
					aria-valuenow={Math.round(progress * 100)}
					aria-valuetext={line}
				>
					<span style:width="{progress * 100}%"></span>
				</div>
				<p class="line mono" aria-live={job.phase === 'finished' ? 'polite' : 'off'}>{line}</p>
				{#if job.phase === 'printing' && job.jobState === 'pending'}
					<p class="hint">
						The printer is waiting, most often because it is out of paper (its light turns yellow). Load
						paper, then press Resume.
					</p>
				{/if}
			{:else}
				<p class="problem" role="alert">
					<strong>Stopped while {reachedStep}.</strong>
					{job.message}
				</p>
			{/if}

			{#if showJobActions}
				<div class="job-actions">
					{#each jobActions.filter(isSettingEnabled) as action (action.id)}
						<button
							type="button"
							class="btn btn-small"
							disabled={!printer.connected || printer.settingBusy !== null}
							onclick={() => printer.applySetting(action.id, job.jobId ?? null)}
						>
							{action.label}
						</button>
					{/each}
					{#if jobActionError}
						<p class="problem" role="alert">{jobActionError.message}</p>
					{/if}
				</div>
			{/if}

			{#if job.phase === 'finished' || job.phase === 'error'}
				<button type="button" class="btn btn-small dismiss" onclick={() => printer.clearJob()}>
					{job.phase === 'finished' ? 'Clear' : 'Dismiss'}
				</button>
			{/if}
		</div>
	{/if}
</section>

<style>
	section {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}

	.print {
		min-height: 68px;
		border-radius: 20px;
		font-size: 24px;
		font-weight: 750;
		letter-spacing: -0.01em;
		box-shadow: 0 5px 0 var(--edge);
	}

	.print:active:not(:disabled) {
		transform: translateY(4px);
		box-shadow: 0 1px 0 var(--edge);
	}

	.print:disabled {
		transform: translateY(4px);
	}

	.progress {
		display: flex;
		flex-direction: column;
		gap: 10px;
		padding: 14px;
		border-radius: 16px;
		background: var(--well);
	}

	.steps {
		display: grid;
		grid-template-columns: repeat(4, 1fr);
		gap: 6px;
		margin: 0;
		padding: 0;
		list-style: none;
	}

	.steps li {
		display: flex;
		flex-direction: column;
		gap: 6px;
		font-size: 13px;
		font-weight: 600;
		color: var(--ink-soft);
	}

	.dot {
		height: 6px;
		border-radius: 999px;
		background: var(--line-strong);
	}

	.steps .done,
	.steps .current {
		color: var(--ink);
	}

	.done .dot {
		background: var(--ink);
	}

	.current .dot {
		background: var(--accent);
		animation: pulse 1.4s ease-in-out infinite;
	}

	.failed {
		color: var(--accent-deep);
	}

	.failed .dot {
		background: repeating-linear-gradient(90deg, var(--accent) 0 6px, transparent 6px 10px);
	}

	@keyframes pulse {
		50% {
			opacity: 0.45;
		}
	}

	.bar {
		height: 12px;
		border-radius: 999px;
		background: var(--card);
		box-shadow: inset 0 1px 2px rgb(60 45 20 / 0.3);
		overflow: hidden;
	}

	.bar span {
		display: block;
		height: 100%;
		border-radius: inherit;
		background: var(--accent);
		transition: width 500ms linear;
	}

	.line {
		font-size: 12.5px;
		letter-spacing: 0.03em;
		text-transform: uppercase;
	}

	.problem {
		padding: 10px 12px;
		border-radius: 12px;
		background: var(--accent-wash);
		color: var(--accent-deep);
		font-size: 14px;
		font-weight: 500;
	}

	.job-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}

	.job-actions .problem {
		flex-basis: 100%;
	}

	.dismiss {
		align-self: flex-start;
	}
</style>
