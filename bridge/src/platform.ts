/**
 * The per-OS piece: list paired devices and open an RFCOMM channel by number. Each OS gets a
 * small helper that uses only what the OS provides (see native/):
 *
 *   macOS    pocket-print-rfcomm, a Swift binary (IOBluetooth), shipped prebuilt
 *   Linux    rfcomm-linux.py, Python 3 standard library (BlueZ sockets) + bluetoothctl
 *   Windows  rfcomm-windows.ps1, Windows PowerShell + its built-in C# compiler (Winsock AF_BTH)
 *
 * All three speak the same contract: `list` prints JSON; `connect <address> <channel>` prints
 * READY / ERROR / CLOSED on stderr and relays raw bytes on stdin/stdout.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, chmodSync, constants } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface PairedDevice {
	name: string;
	address: string;
}

export interface LinkEvents {
	data(chunk: Uint8Array): void;
	/** Once, when the link ends for any reason other than `close()`. */
	closed(reason: string): void;
}

export interface Link {
	/** False when the helper's input is full: wait for `onDrain` before writing more. */
	write(bytes: Uint8Array): boolean;
	onDrain(callback: () => void): void;
	/**
	 * Close the link. Resolves once the helper has let go of it (exited), so a new link to the
	 * same printer does not race the old one closing; at most ~3 s, then the helper is killed.
	 */
	close(): Promise<void>;
}

export interface Platform {
	readonly name: string;
	listPaired(): Promise<PairedDevice[]>;
	/** Resolves once the RFCOMM channel is open. */
	open(address: string, channel: number, events: LinkEvents): Promise<Link>;
}

/** Thrown for anything the user should read as is. */
export class BridgeError extends Error {}

const LIST_TIMEOUT_MS = 20000;
/** Opening the baseband link to a sleeping printer takes up to ~20 s before macOS gives up. */
const OPEN_TIMEOUT_MS = 40000;

interface Command {
	file: string;
	args: string[];
}

function helperCommand(baseDir: URL, platform: NodeJS.Platform): Command | null {
	const override = process.env.POCKET_PRINT_RFCOMM;
	if (override) return { file: override, args: [] };
	const path = (name: string) => fileURLToPath(new URL(name, baseDir));
	switch (platform) {
		case 'darwin': {
			const binary = path('pocket-print-rfcomm');
			ensureExecutable(binary);
			return { file: binary, args: [] };
		}
		case 'linux':
			return { file: 'python3', args: [path('rfcomm-linux.py')] };
		case 'win32':
			return {
				file: 'powershell.exe',
				args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path('rfcomm-windows.ps1')]
			};
		default:
			return null;
	}
}

/** Package managers do not always keep the execute bit; restore it (the file is ours). */
function ensureExecutable(file: string): void {
	try {
		accessSync(file, constants.X_OK);
	} catch {
		try {
			chmodSync(file, 0o755);
		} catch {
			// Missing or read-only: spawning reports it.
		}
	}
}

/** Turn a helper's "ERROR <stage> <detail>" line into something a person can act on. */
export function describeHelperError(line: string): string {
	const [, stage = '', detail = ''] = /^ERROR (\S+)\s*(.*)$/.exec(line) ?? [];
	switch (stage) {
		case 'baseband':
			return `The printer did not respond over Bluetooth (${detail || 'timeout'}). Is it switched on (its light blinks blue while it waits for a connection), in range, and not connected to a phone?`;
		case 'rfcomm':
			return `The printer refused the Bluetooth channel (${detail}). Switch it off and on, then try again.`;
		case 'address':
			return 'That Bluetooth address is not known to this computer.';
		case 'socket':
			return `This computer cannot open Bluetooth serial connections (${detail}).`;
		default:
			return `Bluetooth error: ${line}`;
	}
}

/** Helpers still running. They end when their stdin closes; this also covers one that is stuck. */
const running = new Set<ChildProcessWithoutNullStreams>();
let killOnExit = false;

function run(command: Command, args: string[]): ChildProcessWithoutNullStreams {
	const child = spawn(command.file, [...command.args, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
	running.add(child);
	child.on('close', () => running.delete(child));
	child.on('error', () => running.delete(child));
	if (!killOnExit) {
		killOnExit = true;
		process.on('exit', () => {
			for (const helper of running) helper.kill();
		});
	}
	return child;
}

/** Resolves once no helper is running, or after `timeoutMs`: give a closing one time to finish. */
export function helpersStopped(timeoutMs: number): Promise<void> {
	return new Promise((resolve) => {
		const deadline = Date.now() + timeoutMs;
		const check = () => {
			if (running.size === 0 || Date.now() >= deadline) resolve();
			else setTimeout(check, 50);
		};
		check();
	});
}

function missingHelper(error: NodeJS.ErrnoException, command: Command): BridgeError {
	return new BridgeError(
		error.code === 'ENOENT'
			? `The Bluetooth helper could not be started (${command.file} not found).`
			: `The Bluetooth helper could not be started: ${error.message}`
	);
}

export function nativePlatform(baseDir: URL, platform: NodeJS.Platform = process.platform): Platform {
	const command = helperCommand(baseDir, platform);

	return {
		name: platform,

		listPaired() {
			if (!command) return Promise.reject(new BridgeError(`Bluetooth is not supported on ${platform}.`));
			return new Promise((resolve, reject) => {
				const child = run(command, ['list']);
				let out = '';
				let err = '';
				const timer = setTimeout(() => {
					child.kill();
					reject(new BridgeError('Listing paired Bluetooth devices took too long.'));
				}, LIST_TIMEOUT_MS);
				child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
				child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')));
				child.on('error', (error) => {
					clearTimeout(timer);
					reject(missingHelper(error, command));
				});
				child.on('close', (code) => {
					clearTimeout(timer);
					if (code !== 0) {
						reject(new BridgeError(`Could not list paired Bluetooth devices: ${err.trim() || `exit ${code}`}`));
						return;
					}
					try {
						const parsed: unknown = JSON.parse(out);
						if (!Array.isArray(parsed)) throw new Error('not a list');
						resolve(
							parsed.filter(
								(d): d is PairedDevice =>
									typeof d === 'object' && d !== null && typeof d.name === 'string' && typeof d.address === 'string'
							)
						);
					} catch {
						reject(new BridgeError('The Bluetooth helper returned an unreadable device list.'));
					}
				});
			});
		},

		open(address, channel, events) {
			if (!command) return Promise.reject(new BridgeError(`Bluetooth is not supported on ${platform}.`));
			return new Promise((resolve, reject) => {
				const child = run(command, ['connect', address, String(channel)]);
				let ready = false;
				let ended = false;
				let closing = false;
				let pending = '';
				let lastLine = '';

				const end = (reason: string) => {
					if (ended) return;
					ended = true;
					if (!closing) events.closed(reason);
				};
				const timer = setTimeout(() => {
					if (ready) return;
					child.kill();
					reject(
						new BridgeError(
							'Opening the Bluetooth connection took too long. Is the printer switched on? Its light blinks blue while it waits for a connection.'
						)
					);
				}, OPEN_TIMEOUT_MS);

				const exited = new Promise<void>((done) => child.once('close', () => done()));
				const link: Link = {
					write: (bytes) => child.stdin.write(bytes),
					onDrain: (callback) => void child.stdin.once('drain', callback),
					close: () => {
						closing = true;
						child.stdin.end();
						setTimeout(() => child.kill(), 3000).unref();
						return exited;
					}
				};

				child.stderr.on('data', (chunk: Buffer) => {
					pending += chunk.toString('utf8');
					const lines = pending.split(/\r?\n/);
					pending = lines.pop() ?? '';
					for (const line of lines.map((l) => l.trim()).filter(Boolean)) {
						lastLine = line;
						if (!ready && line.startsWith('READY')) {
							ready = true;
							clearTimeout(timer);
							resolve(link);
						} else if (!ready && line.startsWith('ERROR')) {
							clearTimeout(timer);
							reject(new BridgeError(describeHelperError(line)));
						} else if (ready && line.startsWith('ERROR')) {
							end(describeHelperError(line));
						} else if (ready && line === 'CLOSED') {
							end('The printer closed the Bluetooth connection.');
						}
					}
				});
				child.stdout.on('data', (chunk: Buffer) => {
					if (ready) events.data(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
				});
				child.stdin.on('error', () => {
					// The helper went away mid-write; 'close' below reports it.
				});
				child.on('error', (error) => {
					clearTimeout(timer);
					if (!ready) reject(missingHelper(error, command));
					else end(`The Bluetooth helper failed: ${error.message}`);
				});
				child.on('close', (code) => {
					clearTimeout(timer);
					if (!ready) {
						reject(new BridgeError(lastLine.startsWith('ERROR') ? describeHelperError(lastLine) : `The Bluetooth helper stopped (exit ${code}).`));
						return;
					}
					end('The Bluetooth connection ended.');
				});
			});
		}
	};
}
