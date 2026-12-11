/** `get_prop ["device_info"]` → first element of `result`. */
export interface DeviceInfo {
	fw_ver?: string;
	hw_ver?: string;
	sku?: string;
	mac?: string;
	did?: string;
	[key: string]: unknown;
}

/** `mixed_status {}` → `result`. */
export interface MixedStatus {
	category?: string;
	sub_category?: string;
	error?: number;
	/** Meaning unclear; `battery-level` is the percentage. */
	battery?: number;
	'battery-level'?: number;
	/** Meaning unclear (possibly sheets left). Shown raw. */
	clean_remain?: number;
	[key: string]: unknown;
}

/** `job_info [job_id]` → first element of `result`. */
export interface JobInfo {
	job_id?: number;
	job_state?: string;
	[key: string]: unknown;
}

export type PrintProgress =
	| { phase: 'checking' }
	| { phase: 'creating'; totalBytes: number }
	| {
			phase: 'sending';
			jobId: number;
			/** Chunks acknowledged so far. */
			chunk: number;
			totalChunks: number;
			bytesSent: number;
			totalBytes: number;
	  }
	| {
			phase: 'printing';
			jobId: number;
			/** Raw `job_state` from the last `job_info`, or null if that poll got no answer. */
			jobState: string | null;
	  };

export interface PrintResult {
	jobId: number;
	jobState: 'finished';
	bytes: number;
	chunks: number;
	/** `mixed_status` right after the job, if the printer answered. */
	status: MixedStatus | null;
}

export interface WireLogEntry {
	at: number;
	dir: 'tx' | 'rx' | 'note';
	text: string;
}
