import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { NordicHandler } from '../public/js/platform/nordic-handler.js';
import { rawDapTransferWrite, writeAPReg } from '../public/js/core/dap-operations.js';

vi.mock('../public/js/core/dap-operations.js', async (importOriginal) => ({
    ...await importOriginal(),
    rawDapTransferWrite: vi.fn().mockResolvedValue(true),
    writeAPReg: vi.fn()
}));

const target = JSON.parse(readFileSync(new URL('../public/targets/nordic/nrf54/nrf54l15.json', import.meta.url), 'utf8'));

afterEach(() => {
    vi.clearAllMocks();
});

describe('Nordic required steps', () => {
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
