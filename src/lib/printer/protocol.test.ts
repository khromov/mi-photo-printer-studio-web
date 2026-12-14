import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB, TIMING, TRANSFER } from './config';
import {
	PrinterClient,
	assertAllowedCommand,
	assertReadyToPrint,
	dataAckLine,
	encodeDataPacket,
	encodeJsonCommand,
	findJsonReply,
	isEndedJobState,
	isReadyToPrint,
	splitChunks
} from './protocol';
import { assertSafeFrame } from './guard';
import { SETTINGS, type SettingEntry } from './settings';
import {
	FakePrinter,
	SAMPLE_BIG_DATA,
	SAMPLE_DEVICE_INFO,
	SAMPLE_STATUS,
	SAMPLE_TIME_LEFT
} from './test-utils';
import type { PrintProgress } from './types';

const ascii = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const sameBytes = (a: Uint8Array, b: Uint8Array) =>
	a.length === b.length && a.every((byte, i) => byte === b[i]);

/** Something that starts like a JPEG and has recognisable content. */
function fakeJpeg(length: number): Uint8Array {
	const data = new Uint8Array(length);
	for (let i = 0; i < length; i++) data[i] = (i * 31 + 7) & 0xff;
	data.set([0xff, 0xd8, 0xff, 0xe0]);
	return data;
}

/** Let `ms` of fake time pass (replies, timeouts, polls), then hand back the promise. */
async function after<T>(ms: number, promise: Promise<T>): Promise<T> {
	promise.catch(() => {});
	await vi.advanceTimersByTimeAsync(ms);
	return promise;
}

function connect(options: ConstructorParameters<typeof FakePrinter>[0] = {}, firstId = 1) {
	const printer = new FakePrinter(options);
	const client = new PrinterClient(printer, { firstId });
	return { printer, client };
}

const methods = (printer: FakePrinter) => printer.commands.map((command) => command.method);

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe('framing', () => {
	it('encodes a command as "cmd json\\n" + compact JSON', () => {
		expect(ascii(encodeJsonCommand('mixed_status', {}, 2))).toBe(
			'cmd json\n{"method":"mixed_status","params":{},"id":2}'
		);
		expect(ascii(encodeJsonCommand('get_prop', ['device_info'], 1))).toBe(
			'cmd json\n{"method":"get_prop","params":["device_info"],"id":1}'
		);
	});

	it('frames a data packet: header string, job id as uint32 LE, then the chunk', () => {
		const chunk = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x42]);
		const packet = encodeDataPacket(1, chunk);
		const header = 'cmd data EXTLEN=9\n'; // 5 bytes + 4 for the job id
		expect(ascii(packet.subarray(0, header.length))).toBe(header);
		expect([...packet.subarray(header.length, header.length + 4)]).toEqual([1, 0, 0, 0]);
		expect([...packet.subarray(header.length + 4)]).toEqual([...chunk]);
		expect(packet.length).toBe(header.length + 4 + chunk.length);
	});

	it('writes the job id little-endian', () => {
		const packet = encodeDataPacket(0x0a0b0c0d, Uint8Array.from([1]));
		const at = 'cmd data EXTLEN=5\n'.length;
		expect([...packet.subarray(at, at + 4)]).toEqual([0x0d, 0x0c, 0x0b, 0x0a]);
	});

	it('uses EXTLEN = chunk length + 4 for a full chunk', () => {
		const packet = encodeDataPacket(1, new Uint8Array(TRANSFER.chunkSize));
		expect(ascii(packet.subarray(0, 22))).toBe('cmd data EXTLEN=10212\n');
		expect(dataAckLine(10212)).toBe('cmd data EXTLEN=10212 OK');
	});

	it('splits into chunks of at most 10208 bytes, in order', () => {
		const data = fakeJpeg(25000);
		const chunks = splitChunks(data);
		expect(chunks.map((chunk) => chunk.length)).toEqual([10208, 10208, 4584]);
		expect([...chunks.flatMap((chunk) => [...chunk])]).toEqual([...data]);
		expect(splitChunks(fakeJpeg(10208))).toHaveLength(1);
		expect(splitChunks(fakeJpeg(10209)).map((chunk) => chunk.length)).toEqual([10208, 1]);
	});
});

describe('findJsonReply', () => {
	it('finds a complete reply with the matching id, newline or not', () => {
		const text = '{"result":{"category":"idle"},"id":7}';
		expect(findJsonReply(text, 7)).toEqual({
			reply: { result: { category: 'idle' }, id: 7 },
			end: text.length
		});
		expect(findJsonReply(`${text}\n`, 7)?.end).toBe(text.length);
	});

	it('waits for the rest of a partial reply', () => {
		expect(findJsonReply('{"result":{"category":"id', 7)).toBeNull();
		expect(findJsonReply('{"result":[{"job_id":1}]', 7)).toBeNull();
	});

	it('skips complete replies that carry another id', () => {
		const late = '{"result":{"category":"busy"},"id":6}\n';
		const mine = '{"result":{"category":"idle"},"id":7}';
		const found = findJsonReply(late + mine, 7);
		expect(found?.reply.result).toEqual({ category: 'idle' });
		expect(found?.end).toBe(late.length + mine.length);
		expect(findJsonReply(late, 7)).toBeNull();
	});

	it('is not confused by braces and quotes inside strings', () => {
		const text = '{"result":{"note":"a } b { \\" c"},"id":3}';
		expect(findJsonReply(text, 3)?.reply.result).toEqual({ note: 'a } b { " c' });
	});
});

describe('requests', () => {
	it('reads device_info and mixed_status with exactly the verified commands', async () => {
		const { printer, client } = connect();
		const info = await after(1, client.getDeviceInfo());
		const status = await after(1, client.getStatus());

		expect(info).toEqual(SAMPLE_DEVICE_INFO);
		expect(status).toEqual(SAMPLE_STATUS);
		expect(status['battery-level']).toBe(67);
		expect(printer.frames.map(ascii)).toEqual([
			'cmd json\n{"method":"get_prop","params":["device_info"],"id":1}',
			'cmd json\n{"method":"mixed_status","params":{},"id":2}'
		]);
	});

	it('reassembles replies that arrive in small pieces, with or without a newline', async () => {
		for (const trailingNewline of [false, true]) {
			const { client } = connect({ fragmentBytes: 5, trailingNewline });
			expect(await after(1, client.getDeviceInfo())).toEqual(SAMPLE_DEVICE_INFO);
			expect(await after(1, client.getStatus())).toEqual(SAMPLE_STATUS);
		}
	});

	it('times out when the printer does not know a method (no reply at all)', async () => {
		const { printer, client } = connect({ silentMethods: ['mixed_status'] });
		const request = client.getStatus();
		request.catch(() => {});

		await vi.advanceTimersByTimeAsync(TIMING.rpcMs - 1);
		let settled = false;
		void request.then(
			() => (settled = true),
			() => (settled = true)
		);
		await Promise.resolve();
		expect(settled).toBe(false);

		await vi.advanceTimersByTimeAsync(1);
		await expect(request).rejects.toMatchObject({ code: 'timeout' });
		expect(methods(printer)).toEqual(['mixed_status']);

		// The connection stays usable, and the next request is not answered by leftovers.
		expect(await after(1, client.getDeviceInfo())).toEqual(SAMPLE_DEVICE_INFO);
	});

	it('ignores a late reply to an earlier request', async () => {
		const { printer, client } = connect({ silentMethods: ['mixed_status'], replyDelayMs: 20 }, 10);
		await expect(after(TIMING.rpcMs, client.getStatus())).rejects.toMatchObject({ code: 'timeout' });

		printer.silentMethods.clear();
		const next = client.getStatus(); // id 11
		next.catch(() => {});
		await vi.advanceTimersByTimeAsync(5); // request 11 is on the wire, its reply is not
		printer.inject('{"result":{"category":"stale","error":9},"id":10}\n');
		expect(await after(20, next)).toEqual(SAMPLE_STATUS);
	});

	it('sends one request at a time', async () => {
		const { printer, client } = connect({ replyDelayMs: 50 });
		const all = Promise.all([client.getStatus(), client.getDeviceInfo(), client.getStatus()]);
		await vi.advanceTimersByTimeAsync(1);
		expect(methods(printer)).toEqual(['mixed_status']);
		await vi.advanceTimersByTimeAsync(50);
		expect(methods(printer)).toEqual(['mixed_status', 'get_prop']);
		await vi.advanceTimersByTimeAsync(50);
		expect(methods(printer)).toEqual(['mixed_status', 'get_prop', 'mixed_status']);
		await after(50, all);
	});

	it('fails pending and later requests once the printer is unplugged', async () => {
		const { printer, client } = connect({ replyDelayMs: 100 });
		const closed = vi.fn();
		client.onClose = closed;
		const pending = client.getStatus();
		pending.catch(() => {});
		await vi.advanceTimersByTimeAsync(10);
		printer.unplug();
		await expect(pending).rejects.toMatchObject({ code: 'closed' });
		await expect(client.getStatus()).rejects.toMatchObject({ code: 'closed' });
		expect(closed).toHaveBeenCalledTimes(1);
		expect(client.closed).toBe(true);
	});
});

describe('idle / error pre-check', () => {
	it('accepts only category "idle" with error 0', () => {
		expect(isReadyToPrint(SAMPLE_STATUS)).toBe(true);
		expect(isReadyToPrint({ ...SAMPLE_STATUS, category: 'printing' })).toBe(false);
		expect(isReadyToPrint({ ...SAMPLE_STATUS, error: 3 })).toBe(false);
		expect(isReadyToPrint({ category: 'idle' })).toBe(false); // error missing is not "0"
		expect(isReadyToPrint({ category: 'idle', error: '0' as unknown as number })).toBe(false);
		expect(isReadyToPrint(null)).toBe(false);
		expect(() => assertReadyToPrint({ ...SAMPLE_STATUS, error: 3 })).toThrowError(/not ready/);
	});

	it('names known error codes in the refusal', async () => {
		const { printer, client } = connect({ status: { ...SAMPLE_STATUS, error: -7101 } });
		await expect(after(10, client.print(fakeJpeg(3000)))).rejects.toMatchObject({
			code: 'not-ready',
			message: expect.stringContaining('Out of paper (-7101)')
		});
		expect(methods(printer)).toEqual(['mixed_status']);
	});

	it.each([
		['busy printer', { ...SAMPLE_STATUS, category: 'printing' }],
		['error code', { ...SAMPLE_STATUS, error: 12 }],
		['missing fields', {}]
	])('refuses to print with a %s and sends no job', async (_name, status) => {
		const { printer, client } = connect({ status });
		await expect(after(10, client.print(fakeJpeg(3000)))).rejects.toMatchObject({
			code: 'not-ready'
		});
		expect(methods(printer)).toEqual(['mixed_status']);
		expect(printer.dataPackets).toHaveLength(0);
	});
});

describe('print job', () => {
	it('checks, creates the job, sends every chunk and polls until finished', async () => {
		const jpeg = fakeJpeg(25000);
		const { printer, client } = connect({
			jobId: 0x0a0b0c0d,
			jobStates: ['printing', 'printing', 'finished']
		});
		const progress: PrintProgress[] = [];
		const result = await after(
			3 * TIMING.pollIntervalMs,
			client.print(jpeg, (p) => progress.push(p))
		);

		expect(result).toMatchObject({ jobId: 0x0a0b0c0d, jobState: 'finished', bytes: 25000, chunks: 3 });
		expect(result.status).toMatchObject({ category: 'idle', error: 0 });

		expect(methods(printer)).toEqual([
			'mixed_status',
			'print_job',
			'job_info',
			'job_info',
			'job_info',
			'mixed_status'
		]);
		expect(printer.commands[1].params).toEqual({
			job_type: 0,
			media_size: 5011,
			media_type: 2010,
			copies: 1,
			channel: 2,
			file_size: 25000
		});
		expect(printer.commands[1].params).toEqual({ ...JOB, file_size: jpeg.length });
		expect(printer.commands[2].params).toEqual([0x0a0b0c0d]);

		// Data packets: header, little-endian job id, payload.
		expect(printer.dataPackets.map((packet) => packet.header)).toEqual([
			'cmd data EXTLEN=10212',
			'cmd data EXTLEN=10212',
			'cmd data EXTLEN=4588'
		]);
		expect(printer.dataPackets.every((packet) => packet.jobId === 0x0a0b0c0d)).toBe(true);
		const firstData = printer.frames[2];
		expect(ascii(firstData.subarray(0, 22))).toBe('cmd data EXTLEN=10212\n');
		expect([...firstData.subarray(22, 26)]).toEqual([0x0d, 0x0c, 0x0b, 0x0a]);
		expect([...firstData.subarray(26, 30)]).toEqual([0xff, 0xd8, 0xff, 0xe0]);
		expect(firstData.length).toBe(22 + 4 + 10208);
		expect(sameBytes(printer.receivedImage, jpeg)).toBe(true);

		expect(progress.map((p) => p.phase)).toEqual([
			'checking',
			'creating',
			'sending',
			'sending',
			'sending',
			'sending',
			'printing',
			'printing',
			'printing'
		]);
		expect(progress.filter((p) => p.phase === 'sending').map((p) => p.chunk)).toEqual([0, 1, 2, 3]);
		expect(progress[5]).toMatchObject({ totalChunks: 3, bytesSent: 25000, totalBytes: 25000 });
		expect(progress.at(-1)).toMatchObject({ phase: 'printing', jobState: 'finished' });
		expect(printer.rawFrames).toEqual([]);
	});

	it('waits for the OK of each chunk before sending the next', async () => {
		const { printer, client } = connect({ replyDelayMs: 20, jobStates: ['finished'] });
		const job = client.print(fakeJpeg(25000));
		job.catch(() => {});

		await vi.advanceTimersByTimeAsync(40); // mixed_status and print_job answered
		expect(printer.dataPackets).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(19); // no OK yet
		expect(printer.dataPackets).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(printer.dataPackets).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(20);
		expect(printer.dataPackets).toHaveLength(3);
		await after(100, job);
	});

	it('matches an OK that arrives in pieces', async () => {
		const { printer, client } = connect({ fragmentBytes: 3, trailingNewline: true, jobStates: ['finished'] });
		await after(100, client.print(fakeJpeg(21000)));
		expect(printer.dataPackets).toHaveLength(3);
	});

	it.each([
		['an error line', 'cmd data EXTLEN=10212 ERROR'],
		['an OK for another length', 'cmd data EXTLEN=1021 OK'],
		['a JSON error', '{"error":{"code":-1},"id":0}']
	])('stops on %s instead of the expected OK', async (_name, text) => {
		const { printer, client } = connect({ badAck: { chunk: 1, text } });
		await expect(after(TIMING.ackSettleMs + 50, client.print(fakeJpeg(30000)))).rejects.toMatchObject(
			{ code: 'unexpected-reply' }
		);
		expect(printer.dataPackets).toHaveLength(2); // chunk 3 was never sent
		expect(methods(printer)).toEqual(['mixed_status', 'print_job']); // and nothing was "cancelled"
		expect(client.printing).toBe(false);
	});

	it('stops when a chunk is not acknowledged at all', async () => {
		const { printer, client } = connect({ silentChunk: 0 });
		const job = client.print(fakeJpeg(30000));
		await expect(after(TIMING.ackMs + 50, job)).rejects.toMatchObject({ code: 'timeout' });
		expect(printer.dataPackets).toHaveLength(1);
		expect(methods(printer)).toEqual(['mixed_status', 'print_job']);
	});

	it('sends no data when print_job returns no job_id', async () => {
		const { printer, client } = connect({ printJobReply: { result: {} } });
		await expect(after(10, client.print(fakeJpeg(3000)))).rejects.toMatchObject({
			code: 'unexpected-reply'
		});
		expect(printer.dataPackets).toHaveLength(0);
	});

	it('reports a JSON error from print_job and sends no data', async () => {
		const { printer, client } = connect({ printJobReply: { error: { code: -5, message: 'busy' } } });
		await expect(after(10, client.print(fakeJpeg(3000)))).rejects.toMatchObject({ code: 'rpc' });
		expect(printer.dataPackets).toHaveLength(0);
	});

	it('translates SDK error codes in a JSON error reply', async () => {
		const { client } = connect({ printJobReply: { error: { code: -8002 } } });
		await expect(after(10, client.print(fakeJpeg(3000)))).rejects.toMatchObject({
			code: 'rpc',
			message: expect.stringContaining('Print queue full (-8002)')
		});
	});

	it.each(['aborted', 'canceled'])('fails when the job ends as "%s"', async (state) => {
		const { printer, client } = connect({ jobStates: ['printing', state] });
		await expect(after(TIMING.pollIntervalMs + 50, client.print(fakeJpeg(3000)))).rejects.toMatchObject(
			{ code: 'job-failed' }
		);
		expect(methods(printer).slice(2)).toEqual(['job_info', 'job_info']);
	});

	it('says a cancelled job was cancelled', async () => {
		const { client } = connect({ jobStates: ['printing', 'cancelled'] });
		await expect(after(TIMING.pollIntervalMs + 50, client.print(fakeJpeg(3000)))).rejects.toMatchObject({
			code: 'job-failed',
			message: 'The print was cancelled.'
		});
	});

	it('waits on a pending job past the job timeout (out of paper), sending nothing of its own', async () => {
		// Pending for about 4 minutes, longer than the timeout, then it prints.
		const polls = Math.ceil((TIMING.jobTimeoutMs + 60000) / TIMING.pollIntervalMs);
		const { printer, client } = connect({
			jobStates: [...Array<string>(polls).fill('pending'), 'printing', 'finished']
		});
		const seen: (string | null)[] = [];
		const job = client.print(fakeJpeg(3000), (p) => {
			if (p.phase === 'printing') seen.push(p.jobState);
		});
		await expect(after((polls + 5) * (TIMING.pollIntervalMs + 100), job)).resolves.toMatchObject({
			jobState: 'finished'
		});
		expect(seen.filter((state) => state === 'pending').length).toBe(polls);
		expect(new Set(methods(printer))).toEqual(new Set(['mixed_status', 'print_job', 'job_info']));
	});

	it('runs the clock again once the job is no longer pending', async () => {
		const polls = 50; // about 100 s pending
		const { printer, client } = connect({
			jobStates: [...Array<string>(polls).fill('pending'), 'printing']
		});
		let settled = false;
		const job = client.print(fakeJpeg(3000));
		job.then(
			() => (settled = true),
			() => (settled = true)
		);
		// Past the timeout counted from the start, but not from the end of `pending`.
		await vi.advanceTimersByTimeAsync(TIMING.jobTimeoutMs + 20000);
		expect(settled).toBe(false);
		await expect(after(polls * TIMING.pollIntervalMs + 20000, job)).rejects.toMatchObject({
			code: 'job-failed',
			message: expect.stringContaining('"printing"')
		});
		expect(methods(printer)).not.toContain('cancel_job');
	});

	it('cancels job 0 like any other: the same job id rule as printing', async () => {
		const { printer, client } = connect({ methods: { cancel_job: () => ['OK'] } });
		await after(5, client.writeSetting('cancel_job', 0));
		expect(printer.frames.map(ascii)).toEqual(['cmd json\n{"method":"cancel_job","params":[0],"id":1}']);
	});

	it('stops waiting on a job pending for too long, says why, and cancels nothing', async () => {
		const { printer, client } = connect({ jobStates: ['pending'] });
		let settled = false;
		const job = client.print(fakeJpeg(3000));
		job.then(
			() => (settled = true),
			() => (settled = true)
		);
		// Well past the plain timeout: still waiting for paper.
		await vi.advanceTimersByTimeAsync(TIMING.jobTimeoutMs * 3);
		expect(settled).toBe(false);
		await expect(after(TIMING.maxPendingMs, job)).rejects.toMatchObject({
			code: 'job-failed',
			message: expect.stringMatching(/"pending".*out of paper.*Resume/)
		});
		expect(new Set(methods(printer))).toEqual(new Set(['mixed_status', 'print_job', 'job_info']));
	});

	it('counts a long gap that began while pending (a frozen tab) as waiting, not printing', async () => {
		const { client } = connect({ jobStates: ['pending', 'printing', 'printing', 'finished'] });
		let frozen = false;
		const job = client.print(fakeJpeg(3000), (p) => {
			if (p.phase === 'printing' && p.jobState === 'pending' && !frozen) {
				frozen = true;
				// Timers stood still for 3.5 minutes (more than the job timeout); the clock did not.
				vi.setSystemTime(Date.now() + 210_000);
			}
		});
		await expect(after(10 * TIMING.pollIntervalMs, job)).resolves.toMatchObject({ jobState: 'finished' });
	});

	it('gives a job resumed late in its pending wait the whole print budget', async () => {
		// Pending for 14 minutes, then printing for 2.5: neither budget runs out.
		const pendingPolls = Math.floor((14 * 60_000) / TIMING.pollIntervalMs);
		const printingPolls = Math.floor(150_000 / TIMING.pollIntervalMs);
		const { client } = connect({
			jobStates: [
				...Array<string>(pendingPolls).fill('pending'),
				...Array<string>(printingPolls).fill('printing'),
				'finished'
			]
		});
		const job = client.print(fakeJpeg(3000));
		await expect(after((pendingPolls + printingPolls + 5) * (TIMING.pollIntervalMs + 100), job)).resolves.toMatchObject({
			jobState: 'finished'
		});
	});

	it('keeps following a job resumed right at the end of its waiting budget', async () => {
		// Pending until the last poll inside the budget, then printing: the poll that sees it
		// printing again pushes the waiting time over, but the job no longer waits.
		const pendingPolls = TIMING.maxPendingMs / TIMING.pollIntervalMs;
		const { client } = connect({
			jobStates: [...Array<string>(pendingPolls).fill('pending'), 'printing', 'printing', 'finished']
		});
		const job = client.print(fakeJpeg(3000));
		await expect(after((pendingPolls + 10) * (TIMING.pollIntervalMs + 100), job)).resolves.toMatchObject({
			jobState: 'finished'
		});
	});

	it('follows a job it had stopped waiting on, sending only job_info and mixed_status', async () => {
		const states = ['pending'];
		const { printer, client } = connect({ jobStates: states });
		const stopped = await after(TIMING.jobTimeoutMs + TIMING.maxPendingMs + 5000, client.print(fakeJpeg(3000))).catch(
			(e: unknown) => e
		);
		expect(stopped).toMatchObject({ code: 'job-failed', message: expect.stringContaining('Resume') });
		const before = printer.commands.length;
		const jobId = printer.commands.filter((c) => c.method === 'job_info').at(-1)!.params as number[];

		// The person loaded paper and pressed Resume: the printer carries on.
		states.push('printing', 'finished');
		const seen: (string | null)[] = [];
		const followed = client.followJob(jobId[0], (p) => {
			if (p.phase === 'printing') seen.push(p.jobState);
		});
		await expect(after(5 * TIMING.pollIntervalMs, followed)).resolves.toMatchObject({ jobId: jobId[0], jobState: 'finished' });
		expect(seen.at(-1)).toBe('finished');
		const sinceFollow = printer.commands.slice(before).map((c) => c.method);
		expect(new Set(sinceFollow)).toEqual(new Set(['job_info', 'mixed_status']));
	});

	it('refuses to follow a job while printing, or without a job id', async () => {
		const { client } = connect({ jobStates: ['printing'] });
		const job = client.print(fakeJpeg(3000));
		job.catch(() => {});
		await vi.advanceTimersByTimeAsync(10);
		await expect(client.followJob(1)).rejects.toMatchObject({ code: 'busy' });
		await expect(client.followJob(-1 as number)).rejects.toMatchObject({ code: 'forbidden' });
	});

	it('refuses Cancel and Resume once it has seen the job end, sending nothing', async () => {
		const { printer, client } = connect({
			methods: { cancel_job: () => ['OK'], resume_printer: () => ['OK'] }
		});
		const result = await after(5 * TIMING.pollIntervalMs, client.print(fakeJpeg(3000)));
		const sent = printer.frames.length;
		await expect(client.writeSetting('cancel_job', result.jobId)).rejects.toMatchObject({ code: 'forbidden' });
		await expect(client.writeSetting('resume_printer', null)).rejects.toMatchObject({ code: 'forbidden' });
		expect(printer.frames).toHaveLength(sent);
	});

	it('still lets the person cancel a job it stopped waiting on (not ended)', async () => {
		const { printer, client } = connect({ jobStates: ['printing'], methods: { cancel_job: () => ['OK'] } });
		const error = await after(TIMING.jobTimeoutMs + 5000, client.print(fakeJpeg(3000))).catch((e: unknown) => e);
		expect(error).toMatchObject({ code: 'job-failed' });
		await after(5, client.writeSetting('cancel_job', 1));
		expect(methods(printer)).toContain('cancel_job');
	});

	it('gives up after the job timeout on a job stuck outside pending, cancelling nothing', async () => {
		const { printer, client } = connect({ jobStates: ['printing'] });
		await expect(after(TIMING.jobTimeoutMs + 5000, client.print(fakeJpeg(3000)))).rejects.toMatchObject({
			code: 'job-failed',
			message: expect.stringContaining('printing')
		});
		expect(new Set(methods(printer))).toEqual(new Set(['mixed_status', 'print_job', 'job_info']));
	});

	it('survives a job_info poll that gets no answer', async () => {
		const { printer, client } = connect({ jobStates: ['printing', 'finished'] });
		const states: (string | null)[] = [];
		const job = client.print(fakeJpeg(3000), (p) => {
			if (p.phase === 'printing') states.push(p.jobState);
		});
		job.catch(() => {});
		await vi.advanceTimersByTimeAsync(5); // data sent, first poll answered "printing"
		printer.silentMethods.add('job_info');
		await vi.advanceTimersByTimeAsync(TIMING.pollIntervalMs + TIMING.jobInfoMs); // one poll lost
		printer.silentMethods.clear();
		await after(TIMING.pollIntervalMs + 50, job);
		expect(states).toEqual(['printing', null, 'finished']);
	});

	it('fails when the printer is unplugged mid-transfer', async () => {
		const { printer, client } = connect({ replyDelayMs: 20 });
		const job = client.print(fakeJpeg(40000));
		job.catch(() => {});
		await vi.advanceTimersByTimeAsync(70);
		printer.unplug();
		await expect(job).rejects.toMatchObject({ code: 'closed' });
	});

	it('refuses a second print while one is running, and anything that is not a JPEG', async () => {
		const { printer, client } = connect({ jobStates: ['finished'] });
		const first = client.print(fakeJpeg(3000));
		await expect(client.print(fakeJpeg(3000))).rejects.toMatchObject({ code: 'busy' });
		await after(50, first);

		const before = printer.frames.length;
		await expect(client.print(new Uint8Array(3000))).rejects.toMatchObject({ code: 'bad-image' });
		expect(printer.frames).toHaveLength(before);
	});
});

describe('isEndedJobState', () => {
	it.each(['finished', 'canceled', 'cancelled', 'aborted', 'Finished'])('"%s" has ended', (state) => {
		expect(isEndedJobState(state)).toBe(true);
	});

	// "error" states stop the app's wait, but the printer may still hold the job for Resume.
	it.each(['pending', 'printing', 'downloading', 'error', 'paper_error', null, undefined])(
		'"%s" has not',
		(state) => {
			expect(isEndedJobState(state)).toBe(false);
		}
	);
});

describe('allowlist', () => {
	it('allows the four core commands with their verified parameters', () => {
		expect(() => assertAllowedCommand('get_prop', ['device_info'])).not.toThrow();
		expect(() => assertAllowedCommand('mixed_status', {})).not.toThrow();
		expect(() => assertAllowedCommand('print_job', { ...JOB, file_size: 1234 })).not.toThrow();
		expect(() => assertAllowedCommand('job_info', [1])).not.toThrow();
	});

	it('allows the read-only calls of verified registry entries', () => {
		expect(() => assertAllowedCommand('get_prop', ['big_data'])).not.toThrow();
		expect(() => assertAllowedCommand('device_status', {})).not.toThrow();
		// ...with exactly their registered parameters.
		expect(() => assertAllowedCommand('device_status', { x: 1 })).toThrowError(
			expect.objectContaining({ code: 'forbidden' })
		);
	});

	it('allows the verified actions, each with exactly its own parameters', () => {
		expect(() => assertAllowedCommand('clean', ['mint'])).not.toThrow();
		expect(() => assertAllowedCommand('clean_data', { delay_times: 20 })).not.toThrow();
		expect(() => assertAllowedCommand('cancel_job', [7])).not.toThrow();
		expect(() => assertAllowedCommand('cancel_job', [0])).not.toThrow();
		expect(() => assertAllowedCommand('resume_printer', {})).not.toThrow();
	});

	it.each<[string, unknown]>([
		['resume_printer', []],
		['resume_printer', { now: true }],
		['cancel_job', ['7']],
		['cancel_job', [7, 8]],
		['cancel_job', [-1]],
		['cancel_job', 7],
		['clean_data', { delay_times: -1 }],
		['clean_data', {}],
		['clean', ['other']],
		['clean', []],
		['confirm_job', [1]],
		['clean_eng', {}],
		['upgrade-firmware', {}],
		['ota-info', {}],
		['auto-off-interval', [10]],
		['set_prop', { off_interval: 600 }],
		['set_anything', {}],
		['get_prop', ['off_interval']],
		['get_prop', ['big_data', 'device_info']],
		['get_prop', ['printer-state']],
		['factory_reset', {}],
		['user_reset', {}],
		['miIO.reboot', {}],
		['set_mfg_mode', [1]],
		['service_mode', {}],
		['engine_init', {}],
		['reset_timing', {}],
		['log_file', {}],
		['upload_log', {}],
		['print_job', { ...JOB, job_type: 100, file_size: 1234 }],
		['get_prop', ['device_info', 'battery']],
		['get-prop', ['device_info']],
		['mixed_status', { extra: 1 }],
		['job_info', ['1']],
		['job_info', [1, 2]],
		['print_job', { ...JOB, job_type: 1, file_size: 1234 }],
		['print_job', { ...JOB, file_size: 1234, extra: true }],
		['print_job', { ...JOB }],
		['help', undefined],
		['producttest', []]
	])('refuses %s %j', (method, params) => {
		expect(() => assertAllowedCommand(method, params)).toThrowError(
			expect.objectContaining({ code: 'forbidden' })
		);
	});

	it('only ever puts allowlisted commands on the wire, even when a print fails', async () => {
		const allowed = new Set(['get_prop', 'mixed_status', 'print_job', 'job_info']);
		const printers = [
			connect({ jobStates: ['printing', 'finished'] }),
			connect({ badAck: { chunk: 0, text: 'nope' } }),
			connect({ jobStates: ['aborted'] }),
			connect({ status: { ...SAMPLE_STATUS, error: 4 } })
		];
		for (const { printer, client } of printers) {
			await after(1, client.getDeviceInfo());
			await after(TIMING.pollIntervalMs * 2, client.print(fakeJpeg(15000))).catch(() => {});
			expect(methods(printer).every((method) => allowed.has(method))).toBe(true);
			expect(printer.rawFrames).toEqual([]);
			for (const command of printer.commands) {
				if (command.method === 'print_job') {
					expect((command.params as { job_type: number }).job_type).toBe(0);
				}
				if (command.method === 'get_prop') expect(command.params).toEqual(['device_info']);
			}
		}
	});
});

describe('settings registry enforcement', () => {
	it.each([['confirm_job', 1]])('refuses to write unverified "%s" without touching the transport', async (id, value) => {
		const { printer, client } = connect();
		await expect(client.writeSetting(id, value)).rejects.toMatchObject({ code: 'unverified' });
		await vi.advanceTimersByTimeAsync(100);
		expect(printer.frames).toHaveLength(0);
	});

	it('starts a cleaning only after mixed_status says idle, then resets the reminder', async () => {
		const { printer, client } = connect({
			methods: { clean: () => ({ job_id: 22 }), clean_data: () => ['OK'] }
		});
		expect(await after(5, client.writeSetting('clean', null))).toEqual({ job_id: 22 });
		expect(printer.frames.map(ascii)).toEqual([
			'cmd json\n{"method":"mixed_status","params":{},"id":1}',
			'cmd json\n{"method":"clean","params":["mint"],"id":2}',
			// The official app's order: "set cleaning count" right after the cleaning starts.
			'cmd json\n{"method":"clean_data","params":{"delay_times":20},"id":3}'
		]);
	});

	it('keeps a started cleaning a success when the reminder reset gets no answer', async () => {
		const { printer, client } = connect({
			methods: { clean: () => ({ job_id: 22 }) },
			silentMethods: ['clean_data']
		});
		const result = client.writeSetting('clean', null);
		expect(await after(TIMING.rpcMs + 1000, result)).toEqual({ job_id: 22 });
		expect(methods(printer)).toEqual(['mixed_status', 'clean', 'clean_data']);
	});

	it('resets the cleaning reminder on its own, with the official parameters', async () => {
		const { printer, client } = connect({ methods: { clean_data: () => ['OK'] } });
		await after(5, client.writeSetting('clean_data', null));
		expect(printer.frames.map(ascii)).toEqual([
			'cmd json\n{"method":"clean_data","params":{"delay_times":20},"id":1}'
		]);
	});

	it.each([
		['cleaning', { ...SAMPLE_STATUS, category: 'processing', sub_category: 'cleaning' }],
		['in error', { ...SAMPLE_STATUS, error: -7101 }]
	])('does not start a cleaning while the printer is %s', async (_, status) => {
		const { printer, client } = connect({ status, methods: { clean: () => ({ job_id: 22 }) } });
		await expect(after(5, client.writeSetting('clean', null))).rejects.toMatchObject({
			code: 'not-ready'
		});
		expect(methods(printer)).toEqual(['mixed_status']);
	});

	it('refuses read-only and unknown settings without touching the transport', async () => {
		const { printer, client } = connect();
		await expect(client.writeSetting('fw_ver', '9.9.9')).rejects.toMatchObject({ code: 'forbidden' });
		await expect(client.writeSetting('big_data.printed', 0)).rejects.toMatchObject({
			code: 'forbidden'
		});
		// Auto power-off does not exist on the 1S: nothing to send.
		await expect(client.writeSetting('off_interval', 600)).rejects.toMatchObject({
			code: 'forbidden'
		});
		await expect(client.writeSetting('no-such-setting', 1)).rejects.toMatchObject({
			code: 'forbidden'
		});
		expect(printer.frames).toHaveLength(0);
	});

	const testRegistry = (status: SettingEntry['status'], method = 'x-test-brightness'): SettingEntry[] => [
		{
			id: 'test',
			label: 'Test setting',
			group: 'Test',
			kind: 'select',
			options: [
				{ value: 1, label: 'One' },
				{ value: 2, label: 'Two' }
			],
			write: { method, params: (value) => [value] },
			status
		}
	];

	it('sends the write of an entry only once it is marked verified', async () => {
		const answers = { methods: { 'x-test-brightness': () => ['ok'] } };

		const blocked = new FakePrinter(answers);
		const unverified = new PrinterClient(blocked, { firstId: 1, settings: testRegistry('unverified') });
		await expect(unverified.writeSetting('test', 2)).rejects.toMatchObject({ code: 'unverified' });
		expect(blocked.frames).toHaveLength(0);

		const printer = new FakePrinter(answers);
		const verified = new PrinterClient(printer, { firstId: 1, settings: testRegistry('verified') });
		expect(await after(1, verified.writeSetting('test', 2))).toEqual(['ok']);
		expect(printer.frames.map(ascii)).toEqual([
			'cmd json\n{"method":"x-test-brightness","params":[2],"id":1}'
		]);

		// A value that is not one of the options is refused before it is sent.
		await expect(verified.writeSetting('test', 3)).rejects.toMatchObject({ code: 'forbidden' });
		expect(printer.frames).toHaveLength(1);
	});

	it('sends the job controls, cancel and resume, with the official shapes', async () => {
		const printer = new FakePrinter({
			methods: { cancel_job: () => ['OK'], resume_printer: () => ['OK'] }
		});
		const client = new PrinterClient(printer, { firstId: 1, settings: SETTINGS });

		await after(5, client.writeSetting('cancel_job', 7));
		await after(5, client.writeSetting('resume_printer', null));
		// The official parameter shapes: cancel_job [jobId], resume_printer {}.
		expect(printer.frames.map(ascii)).toEqual([
			'cmd json\n{"method":"cancel_job","params":[7],"id":1}',
			'cmd json\n{"method":"resume_printer","params":{},"id":2}'
		]);
		// The transport's denylist lets these through too, so the flip really is all it takes.
		for (const frame of printer.frames) expect(() => assertSafeFrame(frame)).not.toThrow();

		// The documented-only entry is still unverified and still blocked.
		await expect(client.writeSetting('confirm_job', 7)).rejects.toMatchObject({ code: 'unverified' });
		expect(printer.frames).toHaveLength(2);
	});

	it.each([null, -1, 1.5, '7', true, 2 ** 32])(
		'refuses to cancel without a real job id (%s), before anything is sent',
		async (value) => {
			const { printer, client } = connect();
			await expect(client.writeSetting('cancel_job', value)).rejects.toMatchObject({ code: 'forbidden' });
			await vi.advanceTimersByTimeAsync(100);
			expect(printer.frames).toHaveLength(0);
		}
	);

	it.each([
		'upgrade-firmware',
		'ota-info',
		'factory_reset',
		'user_reset',
		'miIO.reboot',
		'set_mfg_mode',
		'service_mode',
		'engine_init',
		'upload_log',
		'set_calibration',
		'print_job'
	])(
		'refuses "%s" even from an entry marked verified',
		async (method) => {
			const printer = new FakePrinter();
			const client = new PrinterClient(printer, { settings: testRegistry('verified', method) });
			await expect(client.writeSetting('test', 1)).rejects.toMatchObject({ code: 'forbidden' });
			await vi.advanceTimersByTimeAsync(100);
			expect(printer.frames).toHaveLength(0);
		}
	);

	it('fills the verified rows with one request per read command', async () => {
		const { printer, client } = connect();
		expect(client.settingValues()).toEqual({});

		const values = await after(5, client.refreshSettings());
		const sent = () =>
			printer.commands.map((command) => `${command.method} ${JSON.stringify(command.params)}`);
		expect(sent()).toEqual([
			'get_prop ["device_info"]',
			'mixed_status {}',
			'device_status {}',
			'get_prop ["big_data"]'
		]);
		expect(values).toMatchObject({
			fw_ver: '2.1.2_0015',
			hw_ver: 'REVB',
			sku: 'BHR9974GL',
			mac: SAMPLE_DEVICE_INFO.mac,
			category: 'idle',
			sub_category: 'idle',
			error: 0,
			'battery-level': 67,
			clean_remain: 19,
			time_left: SAMPLE_TIME_LEFT,
			'big_data.printed': SAMPLE_BIG_DATA.printed,
			'big_data.paper_jam': SAMPLE_BIG_DATA.paper_jam,
			'big_data.decode_error': SAMPLE_BIG_DATA.decode_error
		});
		expect(Object.keys(values).filter((id) => id.startsWith('big_data.'))).toHaveLength(12);
		// Auto power-off is not on the 1S, and unverified entries are never read.
		expect(values).not.toHaveProperty('off_interval');
		expect(sent().some((command) => command.includes('off_interval'))).toBe(false);

		// Fresh answers are not asked for again.
		await after(5, client.refreshSettings({ maxAgeMs: Infinity }));
		expect(printer.commands).toHaveLength(4);

		// A later status poll updates its rows without any extra request.
		printer.status = { ...SAMPLE_STATUS, 'battery-level': 55 };
		await after(1, client.getStatus());
		expect(client.settingValues()['battery-level']).toBe(55);
		expect(printer.commands).toHaveLength(5);
	});

	it('leaves a row empty when the printer does not answer its read, and reads the rest', async () => {
		const { client } = connect({ silentMethods: ['device_status'] });
		const values = await after(TIMING.rpcMs + 50, client.refreshSettings());
		expect(values).not.toHaveProperty('time_left');
		expect(values).toMatchObject({ fw_ver: '2.1.2_0015', 'big_data.printed': SAMPLE_BIG_DATA.printed });
	});
});
