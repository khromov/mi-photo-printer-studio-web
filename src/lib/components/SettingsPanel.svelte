<script lang="ts">
	import { formatWireLog } from '../printer/wire-log';
	let copied = $state<'no' | 'yes' | 'failed'>('no');

	async function copyLog(): Promise<void> {
		const link =
			printer.link === 'bluetooth'
				? `bluetooth (${[printer.bluetoothRoute ?? 'connecting', printer.bluetoothPath].filter(Boolean).join(', ')})`
				: (printer.link ?? 'not connected');
		const text = formatWireLog(printer.log, { commit: COMMIT, userAgent: navigator.userAgent, link });
		try {
			await navigator.clipboard.writeText(text);
			copied = 'yes';
		} catch {
			copied = 'failed';
		}
		setTimeout(() => (copied = 'no'), 2500);
	}

	const REPO_URL = 'https://github.com/khromov/mi-photo-printer-studio-web';
	const COMMIT = __APP_COMMIT__;
	/** "2026-12-11 19:40 UTC" */
	const BUILT_AT = `${__APP_BUILT_AT__.slice(0, 10)} ${__APP_BUILT_AT__.slice(11, 16)} UTC`;

	import {
		CALIBRATION_HELP,
		SETTINGS,
		UNVERIFIED_LABEL,
		isSettingEnabled,
		type SettingEntry,
		type SettingValue
	} from '../printer/settings';
	import { printer } from '../state/printer.svelte';

	// Everything in this panel comes from the registry. Entries placed in the print-progress
	// UI (cancel, resume) are rendered there instead; 'hidden' entries have no UI at all.
	const entries = SETTINGS.filter((entry) => (entry.placement ?? 'settings') === 'settings');
	const groups = [...new Set(entries.map((entry) => entry.group))].map((name) => ({
		name,
		entries: entries.filter((entry) => entry.group === name)
	}));

	type Group = (typeof groups)[number];

	/** Rough height of a group, in rows: heading, entries, and their notes, badges and cautions. */
	const rows = (group: Group) =>
		group.entries.reduce(
			(sum, entry) =>
				sum +
				1 +
				(entry.note ? 0.5 : 0) +
				(entry.status !== 'verified' ? 0.5 : 0) +
				(entry.caution ? 1.5 : 0),
			1
		);
	const heaviest = (split: Group[][]) =>
		Math.max(...split.map((part) => part.reduce((sum, group) => sum + rows(group), 0)));

	/**
	 * The groups, in order, cut into at most `parts` stacks so that the tallest stack is as short
	 * as possible. A handful of groups, so trying every cut is fine.
	 */
	function splitEvenly(items: Group[], parts: number): Group[][] {
		if (parts <= 1 || items.length <= 1) return [items];
		let best: Group[][] = [items];
		for (let cut = 1; cut < items.length; cut++) {
			const split = [items.slice(0, cut), ...splitEvenly(items.slice(cut), parts - 1)];
			if (best.length === 1 || heaviest(split) < heaviest(best)) best = split;
		}
		return best;
	}

	// Up to three stacks side by side, wrapping to two or one on narrower screens. A grid, not
	// CSS columns: Firefox balanced the columns wrongly and let them spill out of the panel.
	const stacks = splitEvenly(groups, 3);

	const dirLabel = { tx: 'TX', rx: 'RX', note: '··' } as const;

	/** The panel is a disclosure, collapsed until asked for. */
	let open = $state(false);

	function display(entry: SettingEntry): string {
		const value = printer.settings[entry.id];
		if (value === undefined) return '––';
		if (value === null) return 'not reported';
		return entry.format ? entry.format(value) : `${value}${entry.unit ?? ''}`;
	}

	/**
	 * Controls are live only for verified entries, while connected and not mid-print; one that
	 * starts a job on the printer (a cleaning) only while it is idle with error 0.
	 */
	function locked(entry: SettingEntry): boolean {
		return (
			!isSettingEnabled(entry) ||
			!printer.connected ||
			printer.jobActive ||
			printer.settingBusy !== null ||
			(entry.needsIdle === true && !printer.ready)
		);
	}

	function apply(entry: SettingEntry, value: SettingValue) {
		// Anything flagged with a caution asks first.
		if (entry.caution && !confirm(`${entry.label}?\n\n${entry.caution}`)) return;
		void printer.applySetting(entry.id, value);
	}

	function optionIndex(entry: SettingEntry): number {
		const value = printer.settings[entry.id];
		return entry.options?.findIndex((option) => option.value === value) ?? -1;
	}
</script>

<section class="card" aria-labelledby="advanced-title">
	<header>
		<h2 class="card-title">
			<button
				id="advanced-title"
				type="button"
				class="disclosure"
				aria-expanded={open}
				aria-controls="advanced-body"
				onclick={() => (open = !open)}
			>
				<svg class="chevron" width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
					<path d="M6.5 3.5 12 9l-5.5 5.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
				</svg>
				Advanced
			</button>
		</h2>
		{#if !printer.connected}
			<span class="eyebrow">Not connected</span>
		{:else if printer.jobActive}
			<span class="eyebrow">Paused while printing</span>
		{/if}
	</header>

	<div id="advanced-body" class="body" hidden={!open}>
		<div class="groups">
			{#each stacks as stack, i (i)}
				<div class="stack">
					{#each stack as group (group.name)}
						<div class="group">
							<h3 class="eyebrow">{group.name}</h3>
							<ul>
								{#each group.entries as entry (entry.id)}
									{@const unverified = entry.status !== 'verified'}
									{@const control = `setting-${entry.id}`}
									<li class:unverified>
										<div class="row">
											{#if entry.unavailable}
												<span class="label">{entry.label}</span>
												<span class="value">{entry.unavailable}</span>
											{:else if entry.kind === 'info'}
												<span class="label">{entry.label}</span>
												<span class="value mono">{display(entry)}</span>
											{:else if entry.kind === 'select'}
												<label class="label" for={control}>{entry.label}</label>
												<select
													id={control}
													disabled={locked(entry)}
													value={optionIndex(entry)}
													onchange={(event) => {
														const option = entry.options?.[Number(event.currentTarget.value)];
														if (option) apply(entry, option.value);
													}}
												>
													<option value={-1} disabled>––</option>
													{#each entry.options ?? [] as option, i (option.value)}
														<option value={i}>{option.label}</option>
													{/each}
												</select>
											{:else if entry.kind === 'toggle'}
												<label class="label" for={control}>{entry.label}</label>
												<input
													id={control}
													type="checkbox"
													role="switch"
													disabled={locked(entry)}
													checked={printer.settings[entry.id] === true}
													onchange={(event) => apply(entry, event.currentTarget.checked)}
												/>
											{:else if entry.kind === 'number'}
												<label class="label" for={control}>{entry.label}</label>
												<span class="number">
													<input
														id={control}
														type="number"
														class="mono"
														disabled={locked(entry)}
														min={entry.range?.min}
														max={entry.range?.max}
														step={entry.range?.step}
														value={printer.settings[entry.id] ?? ''}
														onchange={(event) => {
															const value = event.currentTarget.valueAsNumber;
															if (Number.isFinite(value)) apply(entry, value);
														}}
													/>
													{#if entry.unit}<span class="mono">{entry.unit}</span>{/if}
												</span>
											{:else}
												<span class="label">{entry.label}</span>
												<button
													type="button"
													class="btn btn-small"
													disabled={locked(entry)}
													onclick={() => apply(entry, null)}
												>
													Run
												</button>
											{/if}
										</div>
										{#if unverified}
											<p class="badge mono">{UNVERIFIED_LABEL}</p>
										{/if}
										{#if entry.note}
											<p class="hint">{entry.note}</p>
										{/if}
										{#if entry.caution}
											<p class="hint caution"><strong>Caution.</strong> {entry.caution}</p>
										{/if}
										{#if printer.settingError?.id === entry.id}
											<p class="problem" role="alert">{printer.settingError.message}</p>
										{/if}
									</li>
								{/each}
							</ul>
						</div>
					{/each}
				</div>
			{/each}
		</div>

		<p class="hint"><strong>Tip.</strong> {CALIBRATION_HELP}</p>

		<p class="hint">
			Only settings verified on a real 1S are read or changed. Firmware, OTA, reset and service
			commands are never sent.
		</p>

		<details>
			<summary class="eyebrow">Wire log ({printer.log.length})</summary>
			{#if printer.log.length > 0}
				<div class="log-actions">
					<button type="button" class="btn btn-small" onclick={copyLog}>
						{copied === 'yes' ? 'Copied' : 'Copy log'}
					</button>
					<span class="hint">
						{#if copied === 'failed'}
							The browser did not allow copying.
						{:else}
							Serial numbers and addresses are left out, so it is safe to paste into an issue.
						{/if}
					</span>
				</div>
			{/if}
			{#if printer.log.length === 0}
				<p class="hint">Commands and replies appear here once a printer is connected.</p>
			{:else}
				<ol class="log mono">
					{#each printer.log as entry, i (i)}
						<li class={entry.dir}><span>{dirLabel[entry.dir]}</span>{entry.text}</li>
					{/each}
				</ol>
			{/if}
		</details>

		<p class="version mono">
			Version
			{#if COMMIT === 'dev'}
				dev
			{:else}
				<a href="{REPO_URL}/commit/{COMMIT}" target="_blank" rel="noopener noreferrer">{COMMIT.slice(0, 7)}</a>
			{/if}
			· built {BUILT_AT}
		</p>
	</div>
</section>

<style>
	.log-actions {
		display: flex;
		align-items: center;
		gap: 10px;
		margin: 8px 0;
	}

	.log-actions .hint {
		font-size: 12.5px;
	}

	.version {
		font-size: 12px;
		color: var(--ink-soft);
	}

	.version a {
		color: inherit;
	}

	section,
	.body {
		display: flex;
		flex-direction: column;
		gap: 14px;
	}

	/* `display: flex` above would otherwise override the hidden attribute. */
	.body[hidden] {
		display: none;
	}

	header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
	}

	h2 {
		flex: 1;
		min-width: 0;
	}

	/* The whole title row is the toggle: a big target, with the global focus ring. */
	.disclosure {
		display: flex;
		align-items: center;
		gap: 8px;
		width: calc(100% + 8px);
		margin: -6px 0 -6px -8px;
		padding: 6px 8px;
		border: 0;
		border-radius: 10px;
		background: none;
		font: inherit;
		text-align: left;
		cursor: pointer;
	}

	/* Hug the padded row, so the ring stays clear of the status label beside it. */
	.disclosure:focus-visible {
		outline-offset: 0;
	}

	.disclosure:hover .chevron {
		color: var(--ink);
	}

	.chevron {
		flex: none;
		color: var(--ink-soft);
		transition: transform 120ms ease;
	}

	.disclosure[aria-expanded='true'] .chevron {
		transform: rotate(90deg);
	}

	/* The stacks sit side by side while they fit, then wrap; rows grow with their content. */
	.groups {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr));
		gap: 18px 32px;
		align-items: start;
	}

	.stack {
		min-width: 0;
	}

	.group {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	.group + .group {
		margin-top: 18px;
	}

	ul,
	ol {
		margin: 0;
		padding: 0;
		list-style: none;
	}

	.group li {
		padding: 9px 0;
		border-top: 1px solid var(--line);
	}

	.row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		min-height: 26px;
	}

	.label {
		font-size: 14.5px;
		font-weight: 550;
	}

	.value {
		min-width: 0;
		font-size: 13px;
		text-align: right;
		overflow-wrap: anywhere;
		color: var(--ink-soft);
	}

	.value.mono {
		color: var(--ink);
	}

	.unverified .label {
		color: var(--ink-soft);
	}

	select,
	input[type='number'] {
		min-height: 36px;
		padding: 0 10px;
		border: 1.5px solid var(--line-strong);
		border-radius: 10px;
		background: var(--key);
		font-size: 14px;
	}

	input[type='number'] {
		width: 96px;
	}

	select:disabled,
	input:disabled {
		background: var(--well);
		color: var(--ink-soft);
		cursor: not-allowed;
	}

	.number {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-size: 13px;
	}

	.badge {
		display: inline-block;
		margin-top: 6px;
		padding: 2px 8px;
		border: 1px dashed var(--line-strong);
		border-radius: 999px;
		font-size: 11px;
		letter-spacing: 0.04em;
		color: var(--ink-soft);
	}

	li .hint {
		margin-top: 4px;
		font-size: 12.5px;
	}

	li .caution {
		margin-top: 6px;
		padding: 6px 10px;
		border-left: 3px solid var(--accent);
		border-radius: 4px 10px 10px 4px;
		background: var(--accent-wash);
		color: var(--accent-deep);
	}

	.problem {
		margin-top: 6px;
		padding: 8px 10px;
		border-radius: 10px;
		background: var(--accent-wash);
		color: var(--accent-deep);
		font-size: 13.5px;
	}

	summary {
		cursor: pointer;
		padding: 4px 0;
	}

	.log {
		max-height: 220px;
		margin-top: 8px;
		padding: 10px 12px;
		overflow: auto;
		border-radius: 12px;
		background: var(--lcd);
		color: var(--lcd-ink);
		font-size: 11.5px;
		line-height: 1.5;
	}

	.log li {
		display: flex;
		gap: 8px;
		overflow-wrap: anywhere;
	}

	.log span {
		flex: none;
		color: var(--lcd-dim);
	}

	.log .tx {
		color: var(--lcd-ink);
	}

	.log .rx,
	.log .note {
		color: var(--lcd-dim);
	}
</style>
