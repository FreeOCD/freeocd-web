import { describe, expect, it, vi } from 'vitest';
import { ConnectionSession } from '../public/js/app/connection-session.js';

describe('connection session disposal', () => {
    it('shares the in-flight promise and disconnects each tracked object once', async () => {
        const { promise, resolve } = Promise.withResolvers();
        const session = new ConnectionSession();
        const first = session.track({ disconnect: vi.fn().mockResolvedValue(undefined) });
        const last = session.track({ disconnect: vi.fn().mockReturnValue(promise) });
        const disposal = session.dispose();

        await Promise.resolve();
        expect(last.disconnect).toHaveBeenCalledOnce();
        expect(first.disconnect).not.toHaveBeenCalled();
        expect(session.dispose()).toBe(disposal);

        resolve();
        await disposal;
        await session.dispose();
        expect(last.disconnect).toHaveBeenCalledOnce();
        expect(first.disconnect).toHaveBeenCalledOnce();
    });

    it('continues disposal if a device is already gone', async () => {
        const session = new ConnectionSession();
        const first = session.track({ disconnect: vi.fn() });
        session.track({ disconnect: vi.fn().mockRejectedValue(new Error('Device gone')) });
        await expect(session.dispose()).resolves.toBeUndefined();
        expect(first.disconnect).toHaveBeenCalledOnce();
    });
});
