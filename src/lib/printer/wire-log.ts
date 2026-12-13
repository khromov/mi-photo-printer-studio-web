/**
 * The wire log as text to paste into a bug report: a header that says which build and
 * browser produced it, then one timestamped line per entry. Device identifiers are redacted
 * (serial numbers, device id, Bluetooth addresses), so the text is safe to post publicly.
 */
import type { WireLogEntry } from './types';

export interface LogContext {
	/** Git commit of the build, or "dev". */
	commit: string;
	/** navigator.userAgent */
	userAgent: string;
	/** e.g. "bluetooth (bridge)", "usb", "not connected" */
	link: string;
}

const DIR_LABEL: Record<WireLogEntry['dir'], string> = { tx: 'TX', rx: 'RX', note: '··' };

/**
 * JSON members that identify one particular printer or phone. `TMD_code` comes in the
 * printer's `event.big_data` after a print, next to its `did`: a per-unit code, by all
 * appearances, so it is treated as one.
 */
const IDENTIFYING_KEYS = ['sn_pcba', 'sn_all', 'sn_alps', 'did', 'mac', 'bt-phone-mac', 'TMD_code'];
const KEY_VALUE = new RegExp(`"(${IDENTIFYING_KEYS.join('|')})"\\s*:\\s*"[^"]*"`, 'g');
const MAC = /\b[0-9A-Fa-f]{2}(?:[:-][0-9A-Fa-f]{2}){5}\b/g;

/** Replace serial numbers, device ids and Bluetooth addresses with placeholders. */
export function redactIdentifiers(text: string): string {
	return text.replace(KEY_VALUE, '"$1":"<redacted>"').replace(MAC, '<address>');
}

function clock(at: number): string {
	const date = new Date(at);
	const pad = (n: number, width = 2) => String(n).padStart(width, '0');
	return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

export function formatWireLog(entries: readonly WireLogEntry[], context: LogContext): string {
	const header = [
		`Pocket Print ${context.commit === 'dev' ? 'dev build' : context.commit.slice(0, 7)}`,
		`Browser: ${context.userAgent}`,
		`Link: ${context.link}`,
		`Entries: ${entries.length}`,
		''
	];
	const lines = entries.map((entry) => `[${clock(entry.at)}] ${DIR_LABEL[entry.dir]} ${entry.text}`);
	return redactIdentifiers([...header, ...lines].join('\n'));
}
