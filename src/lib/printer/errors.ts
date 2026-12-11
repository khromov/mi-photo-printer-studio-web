export type PrinterErrorCode =
	/** The command is not on the allowlist, or is on the denylist. Nothing was written. */
	| 'forbidden'
	/** A settings-registry entry that is not yet verified on the 1S. Nothing was written. */
	| 'unverified'
	/** No reply within the timeout (unknown methods are simply never answered). */
	| 'timeout'
	/** The printer answered with a JSON `error`. */
	| 'rpc'
	/** The printer answered with something other than what the protocol expects. */
	| 'unexpected-reply'
	/** `mixed_status` was not `category: "idle"` with `error: 0`. */
	| 'not-ready'
	/** The job ended as canceled/aborted/error, or did not finish in time. */
	| 'job-failed'
	/** Another print is already running on this connection. */
	| 'busy'
	/** The data handed to `print()` is not a usable JPEG. */
	| 'bad-image'
	/** The USB connection is gone. */
	| 'closed'
	/** The USB layer reported a failure. */
	| 'transport';

export class PrinterError extends Error {
	readonly code: PrinterErrorCode;
	/** Extra context (raw reply, status object, underlying error). */
	readonly detail?: unknown;

	constructor(code: PrinterErrorCode, message: string, detail?: unknown) {
		super(message);
		this.name = 'PrinterError';
		this.code = code;
		this.detail = detail;
	}
}

export function isPrinterError(error: unknown, code?: PrinterErrorCode): error is PrinterError {
	return error instanceof PrinterError && (code === undefined || error.code === code);
}
