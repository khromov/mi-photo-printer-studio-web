/**
 * A byte pipe to the printer's "HanntoUSB" interface.
 *
 * Reading is push-based on purpose: WebUSB's `transferIn` has no timeout and cannot be
 * cancelled, so the transport runs one continuous reader loop and hands every chunk to the
 * receiver. Timeouts live one layer up, in the protocol.
 */
export interface Transport {
	/** Write one frame to the OUT endpoint. */
	send(data: Uint8Array<ArrayBuffer>): Promise<void>;

	/**
	 * Start delivering incoming bytes. `onClose` fires once, when the pipe ends: with an error
	 * if the device went away, without one after `close()`.
	 */
	start(onData: (chunk: Uint8Array) => void, onClose: (error?: Error) => void): void;

	/** Release the interface and close the device. Safe to call more than once. */
	close(): Promise<void>;
}
