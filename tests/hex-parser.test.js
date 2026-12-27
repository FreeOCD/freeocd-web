import { describe, expect, it } from 'vitest';
import { parseIntelHex } from '../public/js/core/hex-parser.js';
import { hexRecord } from './helpers.js';

const EOF_RECORD = ':00000001FF';

describe('parseIntelHex', () => {
    it('parses data records into a contiguous image', () => {
        const hex = [hexRecord(0, 0x0000, [1, 2, 3, 4]), hexRecord(0, 0x0004, [5, 6]), EOF_RECORD].join('\n');
        const result = parseIntelHex(hex);
        expect(result.startAddress).toBe(0);
        expect(result.size).toBe(6);
        expect([...result.data]).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it('fills gaps with 0xFF and accepts CRLF line endings', () => {
        const hex = [hexRecord(0, 0x0010, [0xAA]), hexRecord(0, 0x0013, [0xBB]), EOF_RECORD].join('\r\n');
        const result = parseIntelHex(hex);
        expect(result.startAddress).toBe(0x10);
        expect([...result.data]).toEqual([0xAA, 0xFF, 0xFF, 0xBB]);
    });

    it('allows identical overlapping bytes and rejects conflicting bytes with their location', () => {
        const first = hexRecord(0, 0x10, [1, 0xFF]);
        const identical = [first, hexRecord(0, 0x11, [0xFF, 2]), EOF_RECORD].join('\n');
        expect([...parseIntelHex(identical).data]).toEqual([1, 0xFF, 2]);
        const conflicting = [first, hexRecord(0, 0x11, [2]), EOF_RECORD].join('\n');
        expect(() => parseIntelHex(conflicting)).toThrow('Conflicting HEX data at line 2, address 0x11');
    });

    it('applies extended linear and segment addresses', () => {
        const linear = parseIntelHex([hexRecord(4, 0, [0x00, 0x01]), hexRecord(0, 0x0100, [7]), EOF_RECORD].join('\n'));
        expect(linear.startAddress).toBe(0x00010100);
        const segment = parseIntelHex([hexRecord(2, 0, [0x10, 0x00]), hexRecord(0, 0x0002, [8]), EOF_RECORD].join('\n'));
        expect(segment.startAddress).toBe(0x00010002);
    });

    it('ignores start address records and accepts leading BOM and blank lines', () => {
        const hex = ['\uFEFF', '  ', hexRecord(5, 0, [0, 0, 0x01, 0x00]), hexRecord(0, 0, [9]), EOF_RECORD].join('\n');
        expect([...parseIntelHex(hex).data]).toEqual([9]);
    });

    it.each(['# comment', 'garbage', '\uFEFF' + EOF_RECORD])('rejects malformed non-empty lines (%j)', line => {
        expect(() => parseIntelHex([hexRecord(0, 0, [9]), line, EOF_RECORD].join('\n')))
            .toThrow('Invalid HEX record at line 2');
    });

    it('wraps Type 02 data within the segment but not Type 04 data', () => {
        const segmented = hexRecord(2, 0, [0, 1]);
        const crossing = hexRecord(0, 0xFFFF, [1, 2]);
        const result = parseIntelHex([segmented, crossing, hexRecord(0, 0, [2]), EOF_RECORD].join('\n'));
        expect(result.startAddress).toBe(0x10);
        expect(result.size).toBe(0x10000);
        expect([...result.data.slice(0, 2), result.data.at(-1)]).toEqual([2, 0xFF, 1]);
        expect(() => parseIntelHex([segmented, crossing, hexRecord(0, 0, [3]), EOF_RECORD].join('\n')))
            .toThrow('Conflicting HEX data at line 3, address 0x10');
        const linear = parseIntelHex([segmented, hexRecord(4, 0, [0, 1]), crossing, EOF_RECORD].join('\n'));
        expect(linear.startAddress).toBe(0x1FFFF);
        expect([...linear.data]).toEqual([1, 2]);
    });

    it('keeps extended linear addresses unsigned through the last 32-bit address', () => {
        const high = parseIntelHex([hexRecord(4, 0, [0x80, 0]), hexRecord(0, 1, [7]), EOF_RECORD].join('\n'));
        expect(high.startAddress).toBe(0x80000001);
        expect([...high.data]).toEqual([7]);
        const last = parseIntelHex([hexRecord(4, 0, [0xFF, 0xFF]), hexRecord(0, 0xFFFF, [9]), EOF_RECORD].join('\n'));
        expect(last.startAddress).toBe(0xFFFFFFFF);
        expect([...last.data]).toEqual([9]);
    });

    it('rejects a record that would overflow the 32-bit address range', () => {
        const hex = [hexRecord(4, 0, [0xFF, 0xFF]), hexRecord(0, 0xFFFF, [1, 2]), EOF_RECORD].join('\n');
        expect(() => parseIntelHex(hex)).toThrow(/exceeds the 32-bit address range/);
    });

    it('requires a correctly formed EOF record', () => {
        const data = hexRecord(0, 0, [1]);
        expect(() => parseIntelHex(data)).toThrow(/Missing EOF/);
        expect(() => parseIntelHex(`${data}\n${hexRecord(1, 1)}`)).toThrow(/Invalid EOF/);
    });

    it('rejects data after EOF', () => {
        expect(() => parseIntelHex(`${EOF_RECORD}\n${hexRecord(0, 0, [1])}`)).toThrow(/Data after EOF.*line 2/);
    });

    it('rejects a bad checksum with the line number', () => {
        const good = hexRecord(0, 0, [1, 2]);
        const bad = good.slice(0, -2) + '00';
        expect(() => parseIntelHex(`${EOF_RECORD}\n${bad}`)).toThrow(/Checksum error.*line 2/);
    });

    it('rejects invalid characters, short records and length mismatches', () => {
        expect(() => parseIntelHex(':0G000000')).toThrow(/Invalid hex characters/);
        expect(() => parseIntelHex(':00000001')).toThrow(/Record too short/);
        expect(() => parseIntelHex(':0400000001FB')).toThrow(/Record length mismatch/);
    });

    it('rejects malformed extended address records', () => {
        expect(() => parseIntelHex(hexRecord(4, 0, [1]))).toThrow(/extended linear address/);
        expect(() => parseIntelHex(hexRecord(2, 0, [1, 2, 3]))).toThrow(/extended segment address/);
    });

    it.each([[2, 2, 'extended segment'], [3, 4, 'start address'], [4, 2, 'extended linear'], [5, 4, 'start address']])(
        'validates the address and length of control record type %i', (type, length, message) => {
            expect(() => parseIntelHex(hexRecord(type, 1, Array(length).fill(0)))).toThrow(message);
            expect(() => parseIntelHex(hexRecord(type, 0, Array(length - 1).fill(0)))).toThrow(message);
        }
    );

    it.each([1, 2, 3, 4, 5, 7])('rejects a control or unknown record of type %i after EOF', type => {
        const length = ({ 2: 2, 3: 4, 4: 2, 5: 4 })[type] ?? 0;
        expect(() => parseIntelHex(`${EOF_RECORD}\n${hexRecord(type, 0, Array(length).fill(0))}`))
            .toThrow(/Record after EOF.*line 2/);
    });

    it('rejects files without data', () => {
        expect(() => parseIntelHex(EOF_RECORD)).toThrow(/No data found/);
        expect(() => parseIntelHex('')).toThrow(/No data found/);
    });

    it('rejects images spanning more than 32 MB', () => {
        const hex = [
            hexRecord(0, 0, [1]),
            hexRecord(4, 0, [0x02, 0x01]),
            hexRecord(0, 0, [2]),
        ].join('\n');
        expect(() => parseIntelHex(hex)).toThrow(/exceeding the 33554432-byte limit/);
    });
});
