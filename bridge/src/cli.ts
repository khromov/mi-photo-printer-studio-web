/**
 * pocket-print-bridge: run the local Bluetooth bridge for Pocket Print for Xiaomi.
 *
 *   npx pocket-print-bridge@latest [--port 47320] [--allow-origin https://example.org]...
 */
import { BRIDGE } from '../../src/lib/printer/bridge-protocol';
import { helpersStopped, nativePlatform } from './platform';
import { createBridge } from './server';
import { VERSION } from './version';

const HELP = `${BRIDGE.name} ${VERSION}

Lets the Pocket Print web app talk to a Xiaomi Portable Photo Printer 1S over Bluetooth.
Pair the printer with this computer first, then keep this running and press
"Connect over Bluetooth" in the app.

Options:
  --port <n>            port on 127.0.0.1 (default ${BRIDGE.defaultPort}, the only one the
                        published app looks on; another port is for development)
  --allow-origin <url>  also accept pages from this origin (repeatable)
  --verbose             log every connection and refusal
  --help, --version
`;

function fail(text: string): never {
	console.error(`${BRIDGE.name}: ${text}`);
	process.exit(64);
}

const args = process.argv.slice(2);
let port: number = BRIDGE.defaultPort;
const allowOrigins: string[] = [];
let verbose = false;
for (let i = 0; i < args.length; i++) {
	const arg = args[i];
	if (arg === '--help' || arg === '-h') {
		console.log(HELP);
		process.exit(0);
	} else if (arg === '--version') {
		console.log(VERSION);
		process.exit(0);
	} else if (arg === '--verbose') {
		verbose = true;
	} else if (arg === '--port') {
		port = Number(args[++i]);
		if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port needs a number from 1 to 65535');
	} else if (arg === '--allow-origin') {
		const value = args[++i] ?? '';
		try {
			allowOrigins.push(new URL(value).origin);
		} catch {
			fail(`--allow-origin needs an origin like https://example.org, not ${JSON.stringify(value)}`);
		}
	} else {
		fail(`unknown option ${arg} (try --help)`);
	}
}

const platform = nativePlatform(new URL('.', import.meta.url));
const bridge = createBridge({
	platform,
	version: VERSION,
	port,
	allowOrigins,
	log: (line) => {
		if (verbose) console.log(`[${new Date().toLocaleTimeString()}] ${line}`);
	}
});

try {
	await bridge.listen();
} catch (error) {
	const code = (error as NodeJS.ErrnoException).code;
	fail(code === 'EADDRINUSE' ? `port ${port} is in use (is the bridge already running?)` : String(error));
}

console.log(`${BRIDGE.name} ${VERSION} is running on ws://${BRIDGE.host}:${port}${BRIDGE.path} (${platform.name}).`);
console.log('Open Pocket Print and press "Connect over Bluetooth". Press Ctrl+C to stop.');

const stop = () => {
	// Let a helper that was just told to close finish (it closes the printer's connection);
	// whatever is still running after that is killed on exit.
	void bridge
		.close()
		.then(() => helpersStopped(3000))
		.then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
