import { describe, expect, it } from 'vitest';
import { describeErrorCode, errorCodeOf, lookupErrorCode } from './error-codes';

describe('printer error codes', () => {
	it.each([
		[-5001, 'Unsupported method'],
		[-5002, 'Bad parameters'],
		[-5003, 'Length overflow'],
		[-5004, 'Out of memory'],
		[-6001, 'Attribute unsupported'],
		[-6002, 'System error'],
		[-6003, 'Image decode error'],
		[-7001, 'Cover open'],
		[-7002, 'Print head overheating'],
		[-7101, 'Out of paper'],
		[-7102, 'Paper mismatch'],
		[-7103, 'Paper load problem'],
		[-7104, 'Paper jam'],
		[-7105, 'Paper length error'],
		[-7106, 'Paper eject error'],
		[-7107, 'Paper error'],
		[-7108, 'No paper tray'],
		[-7109, 'No Smart Sheet'],
		[-7110, 'Paper removed'],
		[-7111, 'Paper removed'],
		[-7112, 'Paper removed'],
		[-7114, 'Paper removed'],
		[-7301, 'Hardware error'],
		[-7302, 'Broken print head dots'],
		[-7308, 'Printer overheated'],
		[-7309, 'Printer too cold'],
		[-7310, 'Battery critical'],
		[-7311, 'Battery off'],
		[-8001, 'No such job'],
		[-8002, 'Print queue full'],
		[-8003, 'Print queue empty'],
		[-8004, 'Over the size limit'],
		[-8005, 'Transfer error'],
		[-8006, 'Battery too low'],
		[-8108, 'Overheated'],
		[-8109, 'Too cold'],
		[-8201, "Printer can't parse messages"]
	])('knows %i', (code, title) => {
		expect(lookupErrorCode(code)?.title).toBe(title);
		expect(describeErrorCode(code)).toContain(`${title} (${code})`);
	});

	it('explains -8201 as the Bluetooth-only parse problem, most likely a wrong address', () => {
		expect(describeErrorCode(-8201)).toMatch(/Bluetooth.*check the Bluetooth address/);
	});

	it('does not invent a meaning for -7113', () => {
		expect(lookupErrorCode(-7113)).toBeNull();
	});

	it('adds advice where there is something to do, and always keeps the raw code', () => {
		expect(describeErrorCode(-7101)).toBe('Out of paper (-7101). Load paper.');
		expect(describeErrorCode(-8002)).toBe('Print queue full (-8002)');
		expect(describeErrorCode(7101)).toBe('Out of paper (7101). Load paper.');
	});

	it('falls back to the raw code for anything unknown', () => {
		expect(lookupErrorCode(0)).toBeNull();
		expect(lookupErrorCode(12)).toBeNull();
		expect(lookupErrorCode('x')).toBeNull();
		expect(describeErrorCode(12)).toBe('error 12');
	});

	it('finds the code in either shape of a JSON error', () => {
		expect(errorCodeOf(-5001)).toBe(-5001);
		expect(errorCodeOf({ code: -8201, message: 'json parse error' })).toBe(-8201);
		expect(errorCodeOf({ message: 'nope' })).toBeNull();
		expect(errorCodeOf('nope')).toBeNull();
	});
});
