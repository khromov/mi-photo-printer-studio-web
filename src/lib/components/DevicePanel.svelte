<script lang="ts">
	import { describeErrorCode } from '../printer/error-codes';
	import { printer } from '../state/printer.svelte';

	type Led = 'off' | 'on' | 'blink' | 'fault';

	const readout = $derived.by((): { word: string; led: Led } => {
		if (!printer.supported) return { word: 'No WebUSB', led: 'off' };
		if (printer.connection === 'connecting') return { word: 'Connecting', led: 'blink' };
		if (!printer.connected) return { word: 'Not connected', led: 'off' };
		if (printer.jobActive) return { word: 'Printing', led: 'blink' };
		const status = printer.status;
		if (printer.ready) return { word: 'Ready', led: 'on' };
		if (status?.error) return { word: `Error ${status.error}`, led: 'fault' };
		return { word: String(status?.category ?? 'Unknown'), led: 'blink' };
	});

	const battery = $derived(printer.status?.['battery-level']);
	const fault = $derived(
		printer.connected && printer.status?.error ? describeErrorCode(printer.status.error) : null
	);
	const show = (value: unknown) => (value === undefined || value === null ? '––' : String(value));

	// mixed_status is not polled during a job, so show what job_info reports instead.
	const state = $derived.by(() => {
		if (printer.jobActive) return printer.job.jobState ?? printer.job.phase;
		const status = printer.status;
		if (!status) return '––';
		const { category, sub_category } = status;
		return sub_category && sub_category !== category ? `${category} / ${sub_category}` : show(category);
	});
</script>

<section class="card" aria-labelledby="device-title">
	<header>
		<h2 id="device-title" class="card-title">Printer</h2>
		{#if printer.demo}
			<span class="tag mono">Demo · simulated</span>
		{/if}
	</header>

	<div class="lcd mono">
		<div class="headline">
			<span class="led {readout.led}" aria-hidden="true"></span>
			<span class="word" role="status">{readout.word}</span>
			<span class="battery" class:dim={battery === undefined}>
				<span class="visually-hidden">Battery</span>
				<svg width="26" height="13" viewBox="0 0 26 13" aria-hidden="true">
					<rect x="0.75" y="0.75" width="21.5" height="11.5" rx="3" fill="none" stroke="currentColor" stroke-width="1.5" />
					<rect x="23.5" y="4" width="2.5" height="5" rx="1" fill="currentColor" />
					{#if typeof battery === 'number'}
						<rect x="3" y="3" width={Math.max(1, (Math.min(100, battery) / 100) * 17)} height="7" rx="1.2" fill="currentColor" />
					{/if}
				</svg>
				{typeof battery === 'number' ? `${battery}%` : '––%'}
			</span>
		</div>
		<dl>
			<div>
				<dt>State</dt>
				<dd>{state}</dd>
			</div>
			<div>
				<dt>Error</dt>
				<dd>{show(printer.status?.error)}</dd>
			</div>
			<div>
				<dt>FW</dt>
				<dd>{show(printer.info?.fw_ver)}</dd>
			</div>
			<div>
				<dt>SKU</dt>
				<dd>{show(printer.info?.sku)}</dd>
			</div>
		</dl>
	</div>

	{#if fault}
		<p class="problem" role="alert">Printer error: {fault}</p>
	{/if}

	{#if printer.message}
		<p class="problem" role="alert">{printer.message}</p>
	{/if}

	{#if !printer.supported}
		<p class="problem">
			{#if printer.secureContext}
				This browser has no WebUSB. Open the page in Chrome or Edge to connect the printer. You can
				still load a photo and check the crop here.
			{:else}
				WebUSB only works on a secure page. Open this app over https:// or on http://localhost.
			{/if}
		</p>
	{:else if printer.connected}
		<div class="actions">
			<button type="button" class="btn" disabled={printer.jobActive} onclick={() => printer.refresh(true)}>
				Refresh
			</button>
			<button type="button" class="btn" disabled={printer.jobActive} onclick={() => printer.disconnect()}>
				Disconnect
			</button>
		</div>
	{:else}
		<div class="actions">
			<button
				type="button"
				class="btn wide"
				disabled={printer.connection === 'connecting'}
				onclick={() => printer.connect()}
			>
				<svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
					<path d="M9 1.5v9M5.5 4.5 9 1.5l3.5 3M4 8.5v2.2a5 5 0 0 0 10 0V8.5M9 15.7v1.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
				</svg>
				{printer.connection === 'connecting' ? 'Connecting…' : 'Connect printer'}
			</button>
		</div>
	{/if}

	<p class="hint">
		For the Xiaomi Portable Photo Printer 1S. Switch it on (solid white LED) and connect it by
		USB-C. Chrome or Edge only. Unofficial, not affiliated with Xiaomi.
	</p>
</section>

<style>
	section {
		display: flex;
		flex-direction: column;
		gap: 14px;
	}

	header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
	}

	.tag {
		padding: 3px 9px;
		border-radius: 999px;
		background: var(--ink);
		color: var(--paper);
		font-size: 11px;
		letter-spacing: 0.08em;
		text-transform: uppercase;
	}

	/* The device readout. */
	.lcd {
		padding: 14px 16px 12px;
		border-radius: 14px;
		background: var(--lcd);
		color: var(--lcd-ink);
		box-shadow:
			inset 0 2px 6px rgb(0 0 0 / 0.6),
			0 1px 0 #fff;
	}

	.headline {
		display: flex;
		align-items: center;
		gap: 10px;
	}

	.word {
		flex: 1;
		min-width: 0;
		font-size: 19px;
		font-weight: 600;
		letter-spacing: 0.06em;
		text-transform: uppercase;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.led {
		flex: none;
		width: 10px;
		height: 10px;
		border-radius: 50%;
		background: #4a4741;
	}

	.led.on,
	.led.blink {
		background: #fff;
		box-shadow: 0 0 8px 1px rgb(255 255 255 / 0.75);
	}

	.led.blink {
		animation: blink 1.2s steps(2, jump-none) infinite;
	}

	.led.fault {
		background: var(--lcd-accent);
		box-shadow: 0 0 8px 1px rgb(255 122 82 / 0.7);
	}

	@keyframes blink {
		50% {
			opacity: 0.25;
		}
	}

	.battery {
		display: inline-flex;
		align-items: center;
		gap: 7px;
		font-size: 14px;
		font-weight: 500;
	}

	.battery.dim {
		color: var(--lcd-dim);
	}

	dl {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 6px 16px;
		margin: 12px 0 0;
		padding-top: 10px;
		border-top: 1px dashed rgb(242 237 227 / 0.22);
		font-size: 12.5px;
	}

	dl div {
		display: flex;
		gap: 8px;
		min-width: 0;
	}

	dt {
		flex: none;
		color: var(--lcd-dim);
		letter-spacing: 0.08em;
		text-transform: uppercase;
	}

	dd {
		margin: 0;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.actions {
		display: flex;
		gap: 10px;
	}

	.actions .btn {
		flex: 1;
	}

	.problem {
		padding: 10px 12px;
		border-radius: 12px;
		background: var(--accent-wash);
		color: var(--accent-deep);
		font-size: 14px;
		font-weight: 550;
	}
</style>
