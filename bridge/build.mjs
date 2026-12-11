// Builds bridge/dist: the CLI bundled into one dependency-free file (including the app's codec
// and guard it imports), the Linux and Windows helper scripts, and on macOS the universal
// pocket-print-rfcomm binary. Uses Vite from the repository root, so run it from a checkout
// with the root dependencies installed: `npm run bridge:build` (or `npm run build` in bridge/).
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const here = fileURLToPath(new URL('.', import.meta.url));
const dist = join(here, 'dist');
const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
const version = readFileSync(join(here, 'src/version.ts'), 'utf8').match(/'([^']+)'/)?.[1];
if (version !== pkg.version) {
	throw new Error(`src/version.ts (${version}) and package.json (${pkg.version}) disagree`);
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

await build({
	configFile: false,
	root: join(here, '..'),
	logLevel: 'warn',
	build: {
		ssr: join(here, 'src/cli.ts'),
		outDir: dist,
		emptyOutDir: false,
		target: 'node20',
		minify: false,
		rollupOptions: {
			output: { entryFileNames: 'cli.js', format: 'es', banner: '#!/usr/bin/env node' }
		}
	},
	ssr: { noExternal: true, target: 'node' }
});
chmodSync(join(dist, 'cli.js'), 0o755);

copyFileSync(join(here, 'native/linux/rfcomm.py'), join(dist, 'rfcomm-linux.py'));
copyFileSync(join(here, 'native/windows/rfcomm.ps1'), join(dist, 'rfcomm-windows.ps1'));

if (process.platform === 'darwin') {
	const source = join(here, 'native/macos/rfcomm.swift');
	const work = join(tmpdir(), `pocket-print-rfcomm-${process.pid}`);
	mkdirSync(work, { recursive: true });
	const slices = ['arm64', 'x86_64'].map((arch) => {
		const out = join(work, arch);
		execFileSync('swiftc', ['-O', '-target', `${arch}-apple-macos12`, '-o', out, source], { stdio: 'inherit' });
		return out;
	});
	const binary = join(dist, 'pocket-print-rfcomm');
	execFileSync('lipo', ['-create', '-output', binary, ...slices], { stdio: 'inherit' });
	// Ad-hoc sign every slice: Apple Silicon refuses to run unsigned code, and only the linker's
	// own arm64 output is signed. npm downloads are not quarantined, so no notarization needed.
	execFileSync('codesign', ['--force', '--sign', '-', binary], { stdio: 'inherit' });
	execFileSync('codesign', ['--verify', '--strict', binary], { stdio: 'inherit' });
	rmSync(work, { recursive: true, force: true });
	console.log('built dist/cli.js, dist/pocket-print-rfcomm (universal), helper scripts');
} else if (process.env.npm_lifecycle_event === 'prepack') {
	// dist/ was just emptied, so a package packed here would ship without the macOS helper.
	throw new Error('pack and publish the bridge on a Mac: the macOS helper binary can only be built there');
} else {
	console.warn('built dist/cli.js and helper scripts; the macOS binary must be built on a Mac before publishing');
}
