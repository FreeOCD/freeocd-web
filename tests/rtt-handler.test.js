import { describe, expect, it, vi } from 'vitest';
import { RTTHandler } from '../public/js/core/rtt-handler.js';

const CONTROL = 0x20000000;
const BUFFER = 0x20010000;

function setup({ up = [], down = [] } = {}) {
    const block = new ArrayBuffer(256);
    new Uint8Array(block).set(new TextEncoder().encode('SEGGER RTT'));
    const view = new DataView(block);
    view.setUint32(16, up.length, true);
    view.setUint32(20, down.length, true);
    [...up, ...down].forEach(({ address = BUFFER, size = 8, wr = 0, rd = 0 }, index) => {
        const offset = 24 + index * 24;
        view.setUint32(offset + 4, address, true);
        view.setUint32(offset + 8, size, true);
        view.setUint32(offset + 12, wr, true);
        view.setUint32(offset + 16, rd, true);
    });
    const processor = {
        readBlock: vi.fn().mockResolvedValue(new Uint32Array(block)),
        readMem32: vi.fn(async address => view.getUint32(address - CONTROL, true)),
        writeMem32: vi.fn(async (address, value) => view.setUint32(address - CONTROL, value, true)),
        readBytes: vi.fn(async (_, length) => new Uint8Array(length)),
        writeMem8: vi.fn()
    };
    return { handler: new RTTHandler(processor, { scanBlockSize: block.byteLength }), processor, block };
}

describe('RTT buffer descriptors', () => {
    it('reports an all-window memory read failure with the original cause', async () => {
        const failure = new Error('DAP transfer failed');
        const readBlock = vi.fn().mockRejectedValue(failure);
        const warn = vi.fn();
        const handler = new RTTHandler({ readBlock }, { scanRange: 0x1000 });
        await expect(handler.init({ onScanWarning: warn })).rejects.toMatchObject({
            message: expect.stringContaining('RTT scan memory read failed for all 2 windows'),
            cause: failure
        });
        expect(readBlock).toHaveBeenCalledTimes(2);
        expect(warn).not.toHaveBeenCalled();
        expect(handler.isInitialized).toBe(false);
    });

    it.each([0, 1])('summarizes incomplete scans only when a read failed (%i)', async failedReads => {
        const readBlock = vi.fn().mockResolvedValue(new Uint32Array(1024));
        if (failedReads) readBlock.mockRejectedValueOnce(new Error('DAP transfer failed'));
        const warn = vi.fn();
        const handler = new RTTHandler({ readBlock }, { scanRange: 0x1000 });
        await expect(handler.init({ onScanWarning: warn })).resolves.toBe(-1);
        expect(readBlock).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenCalledTimes(failedReads);
        if (failedReads) expect(warn).toHaveBeenCalledWith('RTT scan could not read 1 of 2 windows. First error: DAP transfer failed');
    });

    it('still finds a valid block after an unreadable window', async () => {
        const { handler, processor } = setup({ up: [{}] });
        processor.readBlock.mockRejectedValueOnce(new Error('DAP transfer failed'));
        const warn = vi.fn();
        await expect(handler.init({ onScanWarning: warn })).resolves.toBe(1);
        expect(warn).not.toHaveBeenCalled();
    });

    it.each([['up', 4, BUFFER + 0x100], ['up', 8, 0], ['down', 4, BUFFER + 0x100], ['down', 8, 0]])(
        'rejects stale %s ring access when descriptor field %i changes',
        async (direction, field, value) => {
            const { handler, processor, block } = setup({ [direction]: [{ wr: 4 }] });
            await handler.init();
            const view = new DataView(block);
            view.setUint32(24 + field, value, true);
            const operate = () => direction === 'up' ? handler.read() : handler.write(0, Uint8Array.of(42));
            await expect(operate()).rejects.toThrow(/descriptor changed/);
            expect(processor.readBytes).not.toHaveBeenCalled();
            expect(processor.writeMem8).not.toHaveBeenCalled();
            expect(processor.writeMem32).not.toHaveBeenCalled();
        }
    );

    it.each([0x1000, 0x2000])('bounds scan windows and candidate reads at 32-bit addresses (range %i)', async scanRange => {
        const readBlock = vi.fn(async (start, count) => {
            const words = new Uint32Array(count);
            const bytes = new Uint8Array(words.buffer);
            bytes.set(new TextEncoder().encode('SEGGER RTT'), 0xfffffff4 - start);
            return words;
        });
        const handler = new RTTHandler({ readBlock }, { scanStartAddress: 0xfffff000, scanRange });
        await expect(handler.init()).resolves.toBe(-1);
        expect(readBlock.mock.calls).toEqual([[0xfffff000, 1024], [0xfffff800, 512]]);
    });

    it.each([
        { size: 0 },
        { size: 1024 * 1024 + 1 },
        { address: 0xfffffff9, size: 8 }
    ])('rejects malformed descriptors: %j', async descriptor => {
        const { handler, processor } = setup({ up: [{}], down: [descriptor] });
        handler.scanRange = handler.scanStride;
        await expect(handler.init()).resolves.toBe(-1);
        expect(handler.getBufferInfo()).toBeNull();
        expect(processor.readBytes).not.toHaveBeenCalled();
    });

    it('skips unused slots and allows a buffer ending at the address-space boundary', async () => {
        const { handler } = setup({ up: [{ address: 0xfffffff8, size: 8 }], down: [{ address: 0, size: 0 }] });
        await expect(handler.init()).resolves.toBe(1);
        expect(handler.getBufferInfo()).toMatchObject({ pBuffer: 0xfffffff8, SizeOfBuffer: 8 });
        expect(handler.getBufferInfo(0, false)).toBeNull();
    });

    it('does not initialize without active buffers', async () => {
        const { handler } = setup({ up: [{ address: 0, size: 0 }] });
        await expect(handler.init()).resolves.toBe(-1);
    });

    it.each([64, 256])('continues after bad counts and descriptors to a valid candidate at offset %i', async offset => {
        const { processor, block } = setup({ up: [{}] });
        const ram = new ArrayBuffer(512);
        const bytes = new Uint8Array(ram);
        const signature = new TextEncoder().encode('SEGGER RTT');
        bytes.set(signature, 0);
        new DataView(ram).setUint32(16, 99, true);
        bytes.set(signature, 24);
        new DataView(ram).setUint32(40, 1, true);
        new DataView(ram).setUint32(52, BUFFER, true);
        bytes.set(new Uint8Array(block, 0, 48), offset);
        processor.readBlock.mockImplementation(async (address, count) => new Uint32Array(ram, address - CONTROL, count));
        const handler = new RTTHandler(processor, { scanBlockSize: 256, scanStride: 256, scanRange: 512 });
        await expect(handler.init()).resolves.toBe(1);
        expect(handler.rttCtrlAddr).toBe(CONTROL + offset);
        expect(handler.getBufferInfo()).toMatchObject({ pBuffer: BUFFER, SizeOfBuffer: 8 });
    });

    it('reads the rest of a candidate whose header begins near a window boundary', async () => {
        const { processor, block } = setup({ up: [{}] });
        const ram = new ArrayBuffer(96);
        new Uint8Array(ram).set(new Uint8Array(block, 0, 48), 20);
        processor.readBlock.mockImplementation(async (address, count) => new Uint32Array(ram, address - CONTROL, count));
        const handler = new RTTHandler(processor, { scanBlockSize: 32, scanRange: 32 });
        await expect(handler.init()).resolves.toBe(1);
        expect(handler.rttCtrlAddr).toBe(CONTROL + 20);
    });

    it.each([[30, 1], [29, -1]])('only scans the requested tail when the range is %i bytes', async (scanRange, result) => {
        const { processor, block } = setup({ up: [{}] });
        const ram = new ArrayBuffer(80);
        new Uint8Array(ram).set(new Uint8Array(block, 0, 48), 20);
        processor.readBlock.mockImplementation(async (address, count) => new Uint32Array(ram, address - CONTROL, count));
        const handler = new RTTHandler(processor, { scanRange });
        await expect(handler.init()).resolves.toBe(result);
        expect(processor.readBlock).toHaveBeenNthCalledWith(1, CONTROL, 8);
        expect(handler.rttCtrlAddr).toBe(result === 1 ? CONTROL + 20 : null);
    });
});

describe('RTT down ring', () => {
    it.each([
        { wr: 0, rd: 0, free: 7, offset: 7 },
        { wr: 4, rd: 2, free: 5, offset: 1 },
        { wr: 7, rd: 0, free: 0, offset: 7 },
        { wr: 2, rd: 3, free: 0, offset: 2 },
        { wr: 2, rd: 6, free: 3, offset: 5 }
    ])('reserves the sentinel with write/read offsets $wr/$rd', async ({ wr, rd, free, offset }) => {
        const { handler, processor } = setup({ down: [{ wr, rd }] });
        await handler.init();
        await expect(handler.write(0, new Uint8Array(free + 1))).resolves.toBe(-1);
        expect(processor.writeMem8).not.toHaveBeenCalled();
        expect(processor.writeMem32).not.toHaveBeenCalled();

        if (free) {
            await expect(handler.write(0, new Uint8Array(free))).resolves.toBe(free);
            expect(processor.writeMem8.mock.calls.map(([address]) => address))
                .toEqual(Array.from({ length: free }, (_, i) => BUFFER + (wr + i) % 8));
            expect(processor.writeMem32).toHaveBeenCalledExactlyOnceWith(CONTROL + 24 + 12, offset);
            await expect(handler.write(0, Uint8Array.of(1))).resolves.toBe(-1);
        }
    });
});

describe('RTT up ring', () => {
    it.each([
        { wr: 200000, rd: 100, reads: [[BUFFER + 100, 65536]], offset: 65636 },
        { wr: 100000, rd: 199901, reads: [[BUFFER + 199901, 100], [BUFFER, 65436]], offset: 65436 }
    ])('caps the chunk and advances only by the bytes read ($wr/$rd)', async ({ wr, rd, reads, offset }) => {
        const { handler, processor } = setup({ up: [{ size: 200001, wr, rd }] });
        await handler.init();
        const data = await handler.read();
        expect(data).toHaveLength(65536);
        expect(processor.readBytes.mock.calls).toEqual(reads);
        expect(processor.writeMem32).toHaveBeenCalledExactlyOnceWith(CONTROL + 24 + 16, offset);
    });

    it('leaves an empty ring untouched', async () => {
        const { handler, processor } = setup({ up: [{}] });
        await handler.init();
        await expect(handler.read()).resolves.toHaveLength(0);
        expect(processor.readBytes).not.toHaveBeenCalled();
        expect(processor.writeMem32).not.toHaveBeenCalled();
    });
});
