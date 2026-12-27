import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { NordicHandler } from '../public/js/platform/nordic-handler.js';
import { rawDapTransferWrite, readAPReg, writeAPReg } from '../public/js/core/dap-operations.js';

vi.mock('../public/js/core/dap-operations.js', async (importOriginal) => ({
    ...await importOriginal(),
    rawDapTransferWrite: vi.fn().mockResolvedValue(true),
    readAPReg: vi.fn(),
    writeAPReg: vi.fn()
}));

const target = JSON.parse(readFileSync(new URL('../public/targets/nordic/nrf54/nrf54l15.json', import.meta.url), 'utf8'));

afterEach(() => {
    vi.clearAllMocks();
});

describe('Nordic required steps', () => {
    it('rejects a malformed controller address before erase or DAP writes', async () => {
        const flashController = { ...target.flashController, base: '0x5004B000junk' };
        const handler = new NordicHandler({ ...target, flashController }, vi.fn());
        expect(() => handler.validateFirmware(Uint8Array.of(1), 0)).toThrow('flashController.base');
        await expect(handler.recover({}, vi.fn())).rejects.toThrow('flashController.base');
        await expect(handler.flash({}, Uint8Array.of(1), 0, vi.fn())).rejects.toThrow('flashController.base');
        expect(readAPReg).not.toHaveBeenCalled();
        expect(writeAPReg).not.toHaveBeenCalled();
        expect(rawDapTransferWrite).not.toHaveBeenCalled();
    });

    it.each([undefined, { type: 'unknown' }])('rejects an unsupported flash controller before erase or programming (%j)', async flashController => {
        const handler = new NordicHandler({ ...target, flashController }, vi.fn());
        expect(() => handler.validateFirmware(Uint8Array.of(1), 0)).toThrow('Unsupported flash controller type');
        await expect(handler.recover({}, vi.fn())).rejects.toThrow('Unsupported flash controller type');
        await expect(handler.flash({}, Uint8Array.of(1), 0, vi.fn())).rejects.toThrow('Unsupported flash controller type');
        expect(readAPReg).not.toHaveBeenCalled();
        expect(writeAPReg).not.toHaveBeenCalled();
        expect(rawDapTransferWrite).not.toHaveBeenCalled();
    });

    it.each([
        [0, 1, false, 'NVMC not ready after timeout'],
        [1, 1, true, 'Transfer response FAULT'],
        [1, 2, false, 'NVMC CONFIG did not confirm WEN'],
        [1, 1, false, null]
    ])('programs through NVMC only after successful CONFIG, READY, and WEN (%i, %i, %s)', async (ready, config, fault, error) => {
        vi.useFakeTimers();
        try {
            const base = 0x4001e000;
            const configAddress = base + 0x504;
            const handler = new NordicHandler({ ...target, flashController: { type: 'nvmc', base: '0x4001e000' } }, vi.fn());
            const transport = { read: vi.fn(), write: vi.fn() };
            const readMem32 = vi.fn(async (address) => address === configAddress ? config : ready);
            const dap = { proxy: { transferBlock: vi.fn(), transport }, readMem32 };
            if (fault) {
                for (let i = 0; i < 3; i++) rawDapTransferWrite.mockResolvedValueOnce(true);
                rawDapTransferWrite.mockRejectedValueOnce(new Error(error));
            }
            const programming = handler.flash(dap, Uint8Array.of(1), 0, vi.fn());
            const check = error ? expect(programming).rejects.toThrow(error) : expect(programming).resolves.toBeUndefined();
            await vi.runAllTimersAsync();
            await check;

            const operations = rawDapTransferWrite.mock.calls.flatMap(([, writes]) => writes);
            const addressWrites = operations.filter(op => op.port === 1 && op.register === 4);
            expect(addressWrites.map(op => op.value)).toEqual(error ? [configAddress] : [configAddress, 0]);
            expect(operations.filter(op => op.port === 1 && op.register === 12).map(op => op.value))
                .toEqual(error ? [1] : [1, 0xffffff01]);
            if (!fault && ready) expect(readMem32).toHaveBeenLastCalledWith(configAddress);
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([undefined, 1])('does not write ERASEALL when the CTRL-AP IDR is %s', async (idr) => {
        readAPReg.mockResolvedValueOnce(idr);
        await expect(new NordicHandler(target, vi.fn()).recover({}, vi.fn())).rejects.toThrow('mass erase aborted');
        expect(writeAPReg).not.toHaveBeenCalled();
    });

    it.each([0, undefined, 1])('requires confirmed unlock after recovery (retry status: %s)', async (status) => {
        vi.useFakeTimers();
        try {
            readAPReg.mockImplementation(async (_dap, _ap, register) => {
                if (register === 0xFC) return Number(target.ctrlAp.idr);
                if (register === 0x008) return target.eraseAllStatus.readyToReset;
                return status;
            });
            const dap = { reconnect: vi.fn() };
            const log = vi.fn();
            const result = new NordicHandler(target, log).recover(dap, vi.fn());
            const checked = status === 1
                ? expect(result).resolves.toBe(dap)
                : expect(result).rejects.toThrow(/still appears locked|Could not verify/);
            await vi.runAllTimersAsync();
            await checked;
            expect(dap.reconnect).toHaveBeenCalledTimes(status === 1 ? 1 : 2);
        } finally {
            vi.useRealTimers();
        }
    });

    it.each(['WEN bit not set', 'not ready after timeout', 'register read failed'])('stops before a firmware transfer on RRAMC failure: %s', async (message) => {
        vi.useFakeTimers();
        try {
            const transport = { read: vi.fn(), write: vi.fn() };
            const base = Number(target.flashController.base);
            const readMem32 = vi.fn(async (address) => {
                if (message === 'register read failed') throw new Error(message);
                if (address === base + Number(target.flashController.registers.config.offset)) {
                    return message === 'WEN bit not set' ? 0 : 1;
                }
                return 0;
            });
            const dap = { proxy: { transferBlock: vi.fn(), transport }, readMem32 };
            const log = vi.fn();
            const checked = expect(new NordicHandler(target, log).flash(dap, Uint8Array.of(1), 0, vi.fn()))
                .rejects.toThrow(message);
            await vi.runAllTimersAsync();
            await checked;
            expect(rawDapTransferWrite.mock.calls.flatMap(([, operations]) => operations))
                .not.toContainEqual(expect.objectContaining({ register: 4, value: 0 }));
            expect(log).not.toHaveBeenCalledWith('Writing 1 words...', 'info');
        } finally {
            vi.useRealTimers();
        }
    });

    it('accepts a successful fallback reset', async () => {
        writeAPReg.mockRejectedValueOnce(new Error('CTRL-AP unavailable'));
        const dap = { reset: vi.fn().mockResolvedValue(undefined) };
        await expect(new NordicHandler(target, vi.fn()).reset(dap)).resolves.toBeUndefined();
        expect(dap.reset).toHaveBeenCalledOnce();
    });

    it('rejects if both reset attempts fail', async () => {
        writeAPReg.mockRejectedValueOnce(new Error('CTRL-AP unavailable'));
        const dap = { reset: vi.fn().mockRejectedValue(new Error('Probe lost')) };
        await expect(new NordicHandler(target, vi.fn()).reset(dap)).rejects.toThrow('Fallback reset also failed: Probe lost');
        expect(dap.reset).toHaveBeenCalledOnce();
    });

    it.each([true, false])('requires a successful RRAM write-buffer flush (read-back success: %s)', async (success) => {
        const log = vi.fn();
        const handler = new NordicHandler(target, log);
        vi.spyOn(handler, '_initFlashController').mockResolvedValue(undefined);
        const transport = { read: vi.fn(), write: vi.fn() };
        const readMem32 = success
            ? vi.fn().mockResolvedValue(0x12345678)
            : vi.fn().mockRejectedValue(new Error('Read failed'));
        const dap = { proxy: { transferBlock: vi.fn(), transport }, readMem32 };
        const operation = handler.flash(dap, new Uint8Array(5), 0x10, vi.fn());

        if (success) {
            await expect(operation).resolves.toBeUndefined();
            expect(log).toHaveBeenCalledWith('Firmware write completed!', 'success');
        } else {
            await expect(operation).rejects.toThrow('Flash flush read-back failed at 0x14: Read failed');
            expect(log).not.toHaveBeenCalledWith('Firmware write completed!', 'success');
        }
        expect(rawDapTransferWrite).toHaveBeenCalled();
        expect(readMem32).toHaveBeenCalledExactlyOnceWith(0x14);
    });
});
