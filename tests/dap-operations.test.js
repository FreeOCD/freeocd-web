import { describe, expect, it, vi } from 'vitest';
import { rawDapTransferWrite } from '../public/js/core/dap-operations.js';

const write = { port: 0, mode: 0, register: 8, value: 0 };

function transportFor(...responses) {
    const read = vi.fn();
    for (const response of responses) read.mockResolvedValueOnce(new DataView(Uint8Array.from(response).buffer));
    return { read, write: vi.fn() };
}

describe('raw DAP write responses', () => {
    it('retries WAIT without completed transfers', async () => {
        const transport = transportFor([5, 0, 2], [5, 1, 1]);
        await expect(rawDapTransferWrite(transport, [write])).resolves.toBe(true);
        expect(transport.write).toHaveBeenCalledTimes(2);
    });

    it('stops after the WAIT retry limit', async () => {
        const transport = transportFor(...Array.from({ length: 4 }, () => [5, 0, 2]));
        await expect(rawDapTransferWrite(transport, [write])).rejects.toThrow('WAIT');
        expect(transport.write).toHaveBeenCalledTimes(4);
    });

    it.each([
        [[5, 1, 0x09], 'error flags'],
        [[5, 0, 0x04], 'FAULT'],
        [[5, 1, 0x02], 'WAIT after 1 completed transfers'],
        [[5, 0, 0x01], 'count mismatch'],
        [[5, 1], 'too short'],
        [[], 'too short']
    ])('rejects %j without retrying', async (response, error) => {
        const transport = transportFor(response);
        await expect(rawDapTransferWrite(transport, [write, write])).rejects.toThrow(error);
        expect(transport.write).toHaveBeenCalledTimes(1);
    });
});
