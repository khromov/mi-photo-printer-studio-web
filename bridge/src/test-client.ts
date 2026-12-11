/** Test-only: a WebSocket client (Node's built-in one) that records what the bridge sends. */
import { parseBridgeEvent, type BridgeEvent } from '../../src/lib/printer/bridge-protocol';

export const DEV_ORIGIN = 'http://localhost:5173';

export interface TestClient {
	ws: WebSocket;
	events: BridgeEvent[];
	binaries: Uint8Array[];
	/** Resolves with the close code once the connection is gone. */
	closed: Promise<number>;
	/** The first event of `type` not yet taken (waits for it). */
	next<T extends BridgeEvent['type']>(type: T, timeoutMs?: number): Promise<Extract<BridgeEvent, { type: T }>>;
	/** Waits until at least `count` binary messages have arrived. */
	binary(count: number, timeoutMs?: number): Promise<Uint8Array[]>;
	request(message: unknown): void;
}

export function openClient(port: number, origin: string | null = DEV_ORIGIN, host = '127.0.0.1'): TestClient {
	const headers = origin ? { Origin: origin } : {};
	// Node's WebSocket takes headers as an extension; browsers set Origin themselves.
	const ws = new (WebSocket as unknown as new (url: string, init: unknown) => WebSocket)(
		`ws://${host}:${port}/v1`,
		{ headers }
	);
	ws.binaryType = 'arraybuffer';
	const events: BridgeEvent[] = [];
	const taken = new Set<BridgeEvent>();
	const binaries: Uint8Array[] = [];
	const waiters: Array<() => void> = [];
	const wake = () => waiters.splice(0).forEach((fn) => fn());

	ws.onmessage = (message: MessageEvent) => {
		if (typeof message.data === 'string') {
			const event = parseBridgeEvent(message.data);
			if (event) events.push(event);
		} else {
			binaries.push(new Uint8Array(message.data as ArrayBuffer));
		}
		wake();
	};
	const closed = new Promise<number>((resolve) => {
		ws.onclose = (event: CloseEvent) => {
			resolve(event.code);
			wake();
		};
	});

	const until = <T>(find: () => T | undefined, what: string, timeoutMs: number) =>
		new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), timeoutMs);
			const check = () => {
				const found = find();
				if (found !== undefined) {
					clearTimeout(timer);
					resolve(found);
				} else {
					waiters.push(check);
				}
			};
			check();
		});

	return {
		ws,
		events,
		binaries,
		closed,
		next: (type, timeoutMs = 2000) =>
			until(
				() => {
					const event = events.find((e) => e.type === type && !taken.has(e));
					if (event) taken.add(event);
					return event as Extract<BridgeEvent, { type: typeof type }> | undefined;
				},
				`"${type}"`,
				timeoutMs
			),
		binary: (count, timeoutMs = 2000) =>
			until(() => (binaries.length >= count ? binaries : undefined), `${count} binary message(s)`, timeoutMs),
		request: (message) => {
			const send = () => ws.send(JSON.stringify(message));
			if (ws.readyState === WebSocket.OPEN) send();
			else ws.addEventListener('open', send, { once: true });
		}
	};
}
