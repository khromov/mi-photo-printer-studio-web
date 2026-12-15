<script lang="ts">
	import { dev } from '$app/env';
	import { BRIDGE } from '../printer/bridge-protocol';
	import { describeErrorCode } from '../printer/error-codes';
	import { normalizeMac } from '../printer/hannto';
	import { printer } from '../state/printer.svelte';

	const ISSUES_URL = 'https://github.com/khromov/mi-photo-printer-studio-web/issues';
	/**
	 * How to start the Bluetooth bridge: from this repository while developing, else from npm.
	 * `@latest`, or npx may keep running an older copy from its cache.
	 */
	const BRIDGE_COMMAND = dev ? 'npm run bridge' : `npx ${BRIDGE.name}@latest`;

	type Led = 'off' | 'on' | 'blink' | 'fault';

	const readout = $derived.by((): { word: string; led: Led } => {
		if (!printer.supported) return { word: 'Unsupported', led: 'off' };
		if (printer.connection === 'connecting') return { word: 'Connecting', led: 'blink' };
		if (!printer.connected) return { word: 'Not connected', led: 'off' };
		if (printer.jobActive) return { word: 'Printing', led: 'blink' };
		const status = printer.status;
		if (printer.ready) return { word: 'Ready', led: 'on' };
		if (status?.error) return { word: `Error ${status.error}`, led: 'fault' };
		if (status?.sub_category === 'cleaning') return { word: 'Cleaning', led: 'blink' };
		return { word: String(status?.category ?? 'Unknown'), led: 'blink' };
	});

	const battery = $derived(printer.status?.['battery-level']);
	const fault = $derived(
		printer.connected && printer.status?.error ? describeErrorCode(printer.status.error) : null
	);
	const show = (value: unknown) => (value === undefined || value === null ? '––' : String(value));
	const linkName = $derived(
		printer.link === 'usb' ? 'USB' : printer.link === 'bluetooth' ? 'Bluetooth' : '––'
	);

	const connecting = $derived(printer.connection === 'connecting');
	const macTyped = $derived(printer.bluetoothMac.trim() !== '');
	/** A phone (no bridge) whose browser reaches the printer by itself: Chrome on Android. */
	const phoneBluetooth = $derived(printer.directBluetooth && !printer.bridgeSupported);
	/** "Chrome", "Edge" or "the browser", for the setup steps. */
	const browser = $derived(printer.browserName);

	// Seconds since a Bluetooth connection attempt started: the Mac's direct route can take a
	// while, and a running count shows it is not stuck.
	let connectingFor = $state(0);
	$effect(() => {
		if (!connecting || printer.link !== 'bluetooth') return;
		const started = Date.now();
		connectingFor = 0;
		const timer = setInterval(() => (connectingFor = Math.floor((Date.now() - started) / 1000)), 1000);
		return () => clearInterval(timer);
	});
	const macValid = $derived(normalizeMac(printer.bluetoothMac) !== null);
	/** The letter O typed for the digit 0: easy when copying text off the screen (Android's text selection). */
	const letterO = $derived(/o/i.test(printer.bluetoothMac));

	// mixed_status is not polled during a job, so show what job_info reports instead.
	const stateLabel = $derived.by(() => {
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
				<dd>{stateLabel}</dd>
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
			<div>
				<dt>Link</dt>
				<dd>{linkName}</dd>
			</div>
		</dl>
	</div>

	{#if fault}
		<p class="problem" role="alert">Printer error: {fault}</p>
	{/if}

	{#if printer.message}
		<p class="problem" role="alert">{printer.message}</p>
	{/if}

	{#if printer.notice}
		<p class="notice" role="status">{printer.notice}</p>
	{/if}

	{#if !printer.supported}
		<p class="problem">
			{#if printer.secureContext}
				This browser cannot reach the printer. The app works in Chrome, Edge or Firefox on a desktop
				computer and in Chrome on Android. It does not work on iPhone or iPad, because of limitations
				Apple places on browsers there. You can still load a photo and check the crop here.
			{:else}
				USB and Bluetooth only work on a secure page. Open this app over https:// or on
				http://localhost.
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
		{#if printer.bluetoothOffered}
			<form
				class="bluetooth"
				onsubmit={(event) => {
					event.preventDefault();
					void printer.connectBluetooth();
				}}
			>
				{#if phoneBluetooth && !printer.addressNeeded}
					<!-- Chrome on Android lists no printer if Bluetooth or its nearby-devices permission was
					     switched on while it ran (seen on a fresh install): hence step 3. -->
					<ol class="setup hint">
						<li>Switch the printer on and pair it in your phone's Bluetooth settings.</li>
						<li>Press <strong>Connect over Bluetooth</strong>. If {browser} asks to find nearby devices, allow it.</li>
						<li>
							Printer not in the list? Close {browser} completely (swipe it away from your recent apps), open it
							again and press <strong>Connect over Bluetooth</strong> again.
						</li>
					</ol>
				{/if}
				{#if printer.directBluetooth && printer.addressNeeded}
					<!-- Only for a printer not added to Mi Home: the legacy path is keyed from it. -->
					<label for="bt-address" class="eyebrow">Printer's Bluetooth address</label>
					<input
						id="bt-address"
						class="mono address"
						type="text"
						bind:value={printer.bluetoothMac}
						placeholder="XX:XX:XX:XX:XX:XX"
						maxlength="17"
						autocomplete="off"
						autocapitalize="characters"
						spellcheck="false"
						aria-invalid={macTyped && !macValid}
						aria-describedby="bt-help"
						disabled={connecting}
					/>
					<p id="bt-help" class="hint">
						{#if macTyped && !macValid && letterO}
							That's the letter&nbsp;<code>O</code>: the address only has the digit&nbsp;<code>0</code> (zero), with the
							letters A–F.
						{:else if macTyped && !macValid}
							Six pairs of hex digits, like 12:34:56:78:9A:BC.
						{:else if phoneBluetooth}
							It's in your phone's Bluetooth settings.
						{:else}
							Pair the printer with this computer first. Its address is in your Bluetooth settings{#if printer.usbSupported},
								and connecting once by USB fills it in{/if}.
						{/if}
					</p>
					{#if !(macTyped && !macValid && letterO)}
						<p class="hint">
							<strong>Zero, not the letter O:</strong> the address only has the digit&nbsp;<code>0</code>. Text
							copied from the screen can turn it into an&nbsp;<code>O</code>, so check it.
						</p>
					{/if}
					{#if phoneBluetooth}
						<details class="more hint">
							<summary>Where do I find it?</summary>
							<ol>
								<li>Open your phone's <strong>Settings</strong>, then <strong>Connected devices</strong> (on some phones, <strong>Bluetooth</strong>).</li>
								<li>Tap the printer, or the ⚙ next to it. If it isn't listed, look under <strong>Saved devices</strong> → <strong>See all</strong>.</li>
								<li>
									The address is near the bottom, like <code>12:34:56:78:9A:BC</code>. It ends like the printer's name: <em>…1S-B146</em>
									→ <code>…:B1:46</code>.
								</li>
							</ol>
						</details>
					{/if}
				{/if}
				<button type="submit" class="btn wide" disabled={connecting || (printer.addressNeeded && macTyped && !macValid)}>
					<svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
						<path d="m4.5 5.5 8 7L9 15.5v-13l3.5 3-8 7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
					</svg>
					{connecting && printer.link === 'bluetooth' ? 'Connecting…' : 'Connect over Bluetooth'}
				</button>
				{#if connecting && printer.link === 'bluetooth' && printer.connectStep}
					<p class="hint step" role="status">
						{printer.connectStep}
						{#if connectingFor > 0}<span class="mono elapsed">{connectingFor} s</span>{/if}
					</p>
				{/if}
			</form>
		{/if}

		{#if printer.usbSupported}
			<div class="actions">
				<button type="button" class="btn wide" disabled={connecting} onclick={() => printer.connect()}>
					<svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
						<path d="M9 1.5v9M5.5 4.5 9 1.5l3.5 3M4 8.5v2.2a5 5 0 0 0 10 0V8.5M9 15.7v1.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
					</svg>
					{connecting && printer.link === 'usb' ? 'Connecting…' : 'Connect by USB'}
				</button>
			</div>
		{/if}

		{#if printer.bluetoothChoices}
			<div class="choices" role="group" aria-labelledby="choose-title">
				<p id="choose-title" class="eyebrow">Which printer?</p>
				{#each printer.bluetoothChoices as choice (choice.address)}
					<button type="button" class="btn" onclick={() => printer.chooseBluetoothPrinter(choice)}>
						{choice.name}
					</button>
				{/each}
				<button type="button" class="btn btn-small" onclick={() => printer.cancelBluetoothChoice()}>
					Cancel
				</button>
			</div>
		{/if}

		{#if printer.bridgeHelp}
			<div class="bridge-help" role="status">
				<p><strong>Bluetooth needs the Pocket Print bridge on this computer.</strong></p>
				{#if !printer.accessoryBluetooth}
					<p class="tip">
						<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
							<circle cx="8" cy="8" r="6.75" stroke="currentColor" stroke-width="1.5" />
							<path d="M8 7.25v4M8 4.75v.01" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
						</svg>
						Want to connect without a bridge? Use Chrome on Android!
					</p>
				{/if}
				<ol>
					<li>Pair the printer with this computer in its Bluetooth settings.</li>
					<li>Run <code>{BRIDGE_COMMAND}</code> in a terminal and keep it open.</li>
					<li>Press <em>Connect over Bluetooth</em> again.</li>
				</ol>
			</div>
		{/if}
	{/if}

	<p class="hint">
		For the Xiaomi Portable Photo Printer 1S. Switch it on, then connect it by
		USB-C or over Bluetooth. Unofficial, not affiliated with Xiaomi.
		<a href={ISSUES_URL} target="_blank" rel="noopener noreferrer">Having issues? Report them on GitHub.</a>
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

	.bluetooth {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.address {
		min-height: 44px;
		padding: 0 12px;
		border: 1.5px solid var(--line-strong);
		border-radius: var(--radius-key);
		background: var(--key);
		font-size: 15px;
		letter-spacing: 0.04em;
		text-transform: uppercase;
	}

	.address::placeholder {
		color: var(--ink-soft);
		opacity: 0.6;
	}

	.address[aria-invalid='true'] {
		border-color: var(--accent);
	}

	.address:disabled {
		background: var(--well);
	}

	.choices {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.choices .btn-small {
		align-self: flex-start;
	}

	.bridge-help {
		padding: 12px 14px;
		border-radius: 12px;
		background: var(--well);
		font-size: 14px;
	}

	.tip {
		display: flex;
		align-items: center;
		gap: 8px;
		margin: 8px 0 0;
		padding: 7px 10px;
		border: 1px solid var(--line);
		border-radius: 10px;
		background: var(--key);
		font-size: 13px;
	}

	.tip svg {
		flex: none;
		color: var(--ink-soft);
	}

	.setup,
	.more ol {
		margin: 0;
		padding-left: 20px;
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	.more ol {
		margin-top: 6px;
	}

	.more summary {
		cursor: pointer;
		width: fit-content;
		color: var(--ink);
		font-weight: 600;
	}

	.bridge-help ol {
		margin: 6px 0 0;
		padding-left: 20px;
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	code {
		padding: 1px 6px;
		border-radius: 6px;
		background: var(--key);
		font-family: var(--font-mono);
		font-size: 12.5px;
		color: var(--ink);
	}

	.hint a {
		color: var(--ink);
		font-weight: 600;
	}

	.problem {
		padding: 10px 12px;
		border-radius: 12px;
		background: var(--accent-wash);
		color: var(--accent-deep);
		font-size: 14px;
		font-weight: 550;
	}

	.notice {
		padding: 10px 12px;
		border-radius: 12px;
		background: var(--well);
		font-size: 14px;
	}

	.step {
		margin: 0;
	}

	.elapsed {
		margin-left: 6px;
		color: var(--ink-soft);
	}
</style>
