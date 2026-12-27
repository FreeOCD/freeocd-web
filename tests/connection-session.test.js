import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionSession } from '../public/js/app/connection-session.js';

const device = { productName: 'CMSIS-DAP mock' };
const filters = [{ vendorId: 1 }];

function stubTransport(transport, requestDevice = vi.fn().mockResolvedValue(device)) {
    vi.stubGlobal('navigator', { usb: { requestDevice } });
    vi.stubGlobal('DAPjs', { WebUSB: class { constructor() { return transport; } } });
}

afterEach(() => vi.unstubAllGlobals());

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

describe('connection session open', () => {
    it.each(['aborted', 'disposed'])('closes a USB claim completed after the session was %s', async cancellation => {
        const claim = Promise.withResolvers();
        const wire = { open: vi.fn(() => claim.promise), close: vi.fn().mockRejectedValue(new Error('Device gone')) };
        stubTransport(wire);
        const controller = new AbortController();
        const session = new ConnectionSession(cancellation === 'aborted' ? controller.signal : undefined);
        await session.open(filters);

        const opening = session.getTransport().open();
        expect(wire.open).toHaveBeenCalledOnce();
        if (cancellation === 'aborted') controller.abort(new Error('USB device disconnected'));
        await session.dispose();
        expect(wire.close).not.toHaveBeenCalled();

        claim.resolve();
        await expect(opening).rejects.toThrow(cancellation === 'aborted' ? 'USB device disconnected' : 'Session already disposed');
        expect(wire.close).toHaveBeenCalledOnce();
        expect(session.getTransport()).toBeNull();
    });

    it('closes an opened probe when DAP disconnect has not taken ownership yet', async () => {
        const wire = { open: vi.fn(), close: vi.fn() };
        stubTransport(wire);
        const session = new ConnectionSession();
        await session.open(filters);
        const transport = session.getTransport();
        await transport.open();
        const dap = session.track({ disconnect: vi.fn() });
        await session.dispose();
        expect(dap.disconnect).toHaveBeenCalledBefore(wire.close);
        expect(wire.close).toHaveBeenCalledOnce();
        await expect(transport.read()).rejects.toThrow('Session already disposed');
    });

    it('does not recreate a session after a late chooser result', async () => {
        const chooser = Promise.withResolvers();
        const wire = { open: vi.fn(), close: vi.fn() };
        stubTransport(wire, () => chooser.promise);
        const session = new ConnectionSession();
        const selecting = session.open(filters);
        await session.dispose();
        chooser.resolve(device);
        await expect(selecting).rejects.toThrow('Session already disposed');
        expect(session.getTransport()).toBeNull();
        expect(wire.open).not.toHaveBeenCalled();
        expect(wire.close).not.toHaveBeenCalled();
    });
});
