/**
 * The bridge: a WebSocket server on 127.0.0.1 that lets the Pocket Print web app reach a
 * paired Xiaomi photo printer over Classic Bluetooth (RFCOMM, by channel number).
 *
 * Who may use it: only pages from the app's origins (the published site, and http on
 * localhost / 127.0.0.1 for development, plus any --allow-origin), and only through a Host of
 * 127.0.0.1 or localhost (no DNS rebinding). One printer connection at a time: a session that
 * ends frees the printer only once its helper has let go of the link, and until then another
 * session's open is answered `busy` (it may retry).
 *
 * What it will do: list paired photo printers; open one of those (nothing else); and pass
 * on only well-formed plaintext (type 0) or legacy (type 2) frames whose commands clear the
 * app's own hard floor (`assertSafeBluetoothFrames`: denylist, job_type 0, JSON on channel 1,
 * image data on channel 2; legacy frames decrypted with the key of the printer it opened). It
 * never scans for devices and never contacts anything but the printer.
 */
import { createServer, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { BRIDGE, isPhotoPrinterName, type BridgeEvent, type PairedPrinter } from '../../src/lib/printer/bridge-protocol';
import { assertSafeBluetoothFrames } from '../../src/lib/printer/guard';
import { deriveLegacyKey, normalizeMac } from '../../src/lib/printer/hannto';
import { BridgeError, type Link, type Platform } from './platform';
import { CLOSE, WebSocketPeer, rejectUpgrade, upgradeKey } from './websocket';

/** The published app. Development pages on localhost are always allowed. */
export const APP_ORIGINS: readonly string[] = ['https://khromov.github.io'];

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export function originAllowed(origin: string | undefined, extra: readonly string[] = []): boolean {
	if (!origin) return false;
	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		return false;
	}
	if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return true;
	return [...APP_ORIGINS, ...extra].includes(url.origin);
}

export interface BridgeOptions {
	platform: Platform;
	version: string;
	/** 0 picks a free port (tests). */
	port?: number;
	/** Extra origins allowed besides APP_ORIGINS and localhost. */
	allowOrigins?: readonly string[];
	log?: (line: string) => void;
}

export interface Bridge {
	readonly server: Server;
	/** Resolves with the port. */
	listen(): Promise<number>;
	close(): Promise<void>;
}

function message(error: unknown): string {
	if (error instanceof BridgeError) return error.message;
	return error instanceof Error ? error.message : String(error);
}

export function createBridge(options: BridgeOptions): Bridge {
	const { platform, version } = options;
	const log = options.log ?? (() => {});
	let port = options.port ?? BRIDGE.defaultPort;
	/** The session holding the printer, if any. */
	let owner: object | null = null;
	const peers = new Set<WebSocketPeer>();
	/** Upgrade sockets, refused or accepted, leave the HTTP server's bookkeeping; close() needs them. */
	const sockets = new Set<Duplex>();

	/** One listing at a time, shared by every request that arrives while it runs. */
	let listing: Promise<PairedPrinter[]> | null = null;

	function photoPrinters(): Promise<PairedPrinter[]> {
		listing ??= platform
			.listPaired()
			.then((devices) =>
				devices.flatMap((device) => {
					const address = normalizeMac(device.address);
					return address && isPhotoPrinterName(device.name) ? [{ name: device.name, address }] : [];
				})
			)
			.finally(() => {
				listing = null;
			});
		return listing;
	}

	const server = createServer((request, response) => {
		response.writeHead(request.url === '/' ? 200 : 404, { 'Content-Type': 'text/plain' });
		response.end(request.url === '/' ? `${BRIDGE.name} ${version}: WebSocket at ${BRIDGE.path}\n` : 'Not found\n');
	});

	server.on('upgrade', (request, socket, head) => {
		// Node drops its own error listener before 'upgrade': without one, a client that resets
		// the connection while it is being refused would crash the bridge.
		socket.on('error', () => socket.destroy());
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
		const host = String(request.headers.host ?? '');
		const origin = request.headers.origin;
		// Compared as text: any page can send a request target that URL parsing throws on.
		if ((request.url ?? '').split('?')[0] !== BRIDGE.path) {
			return rejectUpgrade(socket, 404, 'Not found');
		}
		if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
			log(`refused: Host ${JSON.stringify(host)}`);
			return rejectUpgrade(socket, 403, 'Forbidden host');
		}
		if (!originAllowed(origin, options.allowOrigins)) {
			log(`refused: Origin ${JSON.stringify(origin ?? null)}`);
			return rejectUpgrade(socket, 403, 'Forbidden origin');
		}
		const key = upgradeKey(request);
		if (typeof key !== 'string') return rejectUpgrade(socket, key.status, key.reason);

		const peer = new WebSocketPeer(socket, key, head, { maxMessageBytes: BRIDGE.maxMessageBytes });
		peers.add(peer);
		session(peer, origin ?? '');
	});

	function session(peer: WebSocketPeer, origin: string): void {
		const self = {};
		let link: Link | null = null;
		let key: Uint8Array | null = null;
		let opening = false;
		let ended = false;
		/** Waiting for the helper to take more input; one drain listener at a time. */
		let draining = false;

		const send = (event: BridgeEvent) => {
			if (!peer.closed) peer.sendText(JSON.stringify(event));
		};
		const release = () => {
			if (owner === self) owner = null;
		};
		const fatal = (text: string, code: number = CLOSE.policy) => {
			send({ type: 'error', message: text });
			peer.close(code, 'error');
		};

		async function open(address: unknown, channel: unknown): Promise<void> {
			if (link || opening) return fatal('A printer is already open in this session.');
			const wanted = typeof address === 'string' ? normalizeMac(address) : null;
			if (!wanted) return fatal('Not a Bluetooth address.');
			if (!Number.isInteger(channel) || (channel as number) < 1 || (channel as number) > 30) {
				return fatal('Not an RFCOMM channel.');
			}
			if (owner && owner !== self) {
				send({ type: 'error', code: 'busy', message: 'The printer is already in use by another page or tab.' });
				return;
			}
			owner = self;
			opening = true;
			try {
				const printers = await photoPrinters();
				if (ended) return;
				if (!printers.some((printer) => printer.address === wanted)) {
					throw new BridgeError('That is not a photo printer paired with this computer.');
				}
				log(`opening ${wanted} channel ${channel} for ${origin}`);
				const opened = await platform.open(wanted, channel as number, {
					data: (chunk) => {
						if (!peer.closed) peer.sendBinary(chunk);
					},
					closed: (reason) => {
						log(`link closed: ${reason}`);
						// Let the helper finish too before the printer is free for another session.
						const ending = link?.close();
						link = null;
						void (ending ?? Promise.resolve()).finally(release);
						send({ type: 'closed', reason });
						peer.close(CLOSE.normal, 'link closed');
					}
				});
				if (ended) {
					await opened.close();
					return;
				}
				link = opened;
				key = deriveLegacyKey(wanted);
				send({ type: 'opened', address: wanted, channel: channel as number });
			} catch (error) {
				release();
				send({ type: 'error', message: message(error) });
			} finally {
				opening = false;
				// The page went away meanwhile: only now is the printer free for another one.
				if (ended && !link) release();
			}
		}

		peer.start({
			text(text) {
				let parsed: unknown;
				try {
					parsed = JSON.parse(text);
				} catch {
					return fatal('Not JSON.', CLOSE.invalidData);
				}
				if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
					return fatal('Not a request.', CLOSE.invalidData);
				}
				const request = parsed as Record<string, unknown>;
				if (request.type === 'list') {
					photoPrinters().then(
						(printers) => send({ type: 'printers', printers }),
						(error: unknown) => send({ type: 'error', message: message(error) })
					);
				} else if (request.type === 'open') {
					void open(request.address, request.channel);
				} else {
					fatal('Unknown request.');
				}
			},
			binary(bytes) {
				if (!link || !key) return fatal('No printer is open.');
				try {
					// The app checks this too; the bridge does not rely on it.
					assertSafeBluetoothFrames(bytes, key);
				} catch (error) {
					log(`refused frame from ${origin}: ${message(error)}`);
					return fatal(`Refused by the bridge: ${message(error)}`);
				}
				if (!link.write(bytes) && !draining) {
					draining = true;
					peer.pause();
					link.onDrain(() => {
						draining = false;
						peer.resume();
					});
				}
			},
			close() {
				ended = true;
				peers.delete(peer);
				const closing = link?.close();
				link = null;
				// The printer is free once the helper has let go of the link, not before: a new link
				// must not race the old one closing. While opening, open() releases it once settled.
				if (closing) void closing.finally(release);
				else if (!opening) release();
			}
		});
		send({ type: 'hello', bridge: BRIDGE.name, version, platform: platform.name });
	}

	return {
		server,
		listen: () =>
			new Promise((resolve, reject) => {
				server.once('error', reject);
				server.listen(port, BRIDGE.host, () => {
					const address = server.address();
					port = typeof address === 'object' && address ? address.port : port;
					resolve(port);
				});
			}),
		close: async () => {
			for (const peer of peers) peer.close(CLOSE.goingAway, 'bridge stopping');
			// Upgraded sockets do not hold up server.close(): wait for them too, so the close
			// frames go out and every session has closed its printer link before this resolves.
			const open = [...sockets].map((socket) => new Promise<void>((resolve) => socket.once('close', () => resolve())));
			const force = setTimeout(() => {
				server.closeAllConnections();
				for (const socket of sockets) socket.destroy();
			}, 500);
			force.unref();
			await Promise.all([new Promise<void>((resolve) => server.close(() => resolve())), ...open]);
			clearTimeout(force);
		}
	};
}
