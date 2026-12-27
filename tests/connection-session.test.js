import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionSession } from '../public/js/app/connection-session.js';

const device = { productName: 'CMSIS-DAP mock' };
const filters = [{ vendorId: 1 }];

function stubTransport(transport, requestDevice = vi.fn().mockResolvedValue(device)) {
    vi.stubGlobal('navigator', { usb: { requestDevice } });
    vi.stubGlobal('DAPjs', { WebUSB: class { constructor() { return transport; } } });
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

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
    it.each(['open', 'selectConfiguration', 'claimInterface'])('preserves a %s failure and closes only a partially opened device', async step => {
        const failure = new DOMException(`${step} failed`, 'NetworkError');
        const probe = {
            productName: device.productName, opened: false,
            close: vi.fn(() => { probe.opened = false; })
        };
        const wire = {
            open: vi.fn(async () => {
                if (step !== 'open') probe.opened = true;
                throw failure;
            }),
            close: vi.fn()
        };
        stubTransport(wire, vi.fn().mockResolvedValue(probe));
        const controller = new AbortController();
        const session = new ConnectionSession(controller.signal);
        await session.open(filters);
        await expect(session.getTransport().open()).rejects.toBe(failure);
        controller.abort();
        await session.dispose();
        expect(probe.close).toHaveBeenCalledTimes(step === 'open' ? 0 : 1);
        expect(wire.close).not.toHaveBeenCalled();
        expect(probe.opened).toBe(false);
    });

    it('bounds a pending close, preserves the open failure and blocks reuse of the probe until close settles', async () => {
        vi.useFakeTimers();
        const closing = Promise.withResolvers();
        const failure = new Error('Claim failed');
        const probe = { productName: device.productName, opened: true, close: vi.fn(() => closing.promise) };
        const wire = { open: vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined), close: vi.fn() };
        stubTransport(wire, vi.fn().mockResolvedValue(probe));
        const first = new ConnectionSession();
        await first.open(filters);
        const opening = first.getTransport().open();
        const result = expect(opening).rejects.toBe(failure);
        await vi.advanceTimersByTimeAsync(2000);
        await result;
        await first.dispose();

        const next = new ConnectionSession();
        await next.open(filters);
        await expect(next.getTransport().open()).rejects.toThrow('still finishing a previous connection attempt');
        expect(wire.open).toHaveBeenCalledOnce();
        closing.reject(new Error('Device gone'));
        await vi.advanceTimersByTimeAsync(0);
        await next.getTransport().open();
        expect(probe.close).toHaveBeenCalledOnce();
        await next.dispose();
        expect(wire.close).toHaveBeenCalledOnce();
    });

    it('closes a partially opened probe once when its claim rejects after disposal', async () => {
        const claim = Promise.withResolvers();
        const failure = new Error('Claim failed');
        const probe = {
            productName: device.productName, opened: true,
            close: vi.fn(() => { probe.opened = false; })
        };
        const wire = { open: vi.fn(() => claim.promise), close: vi.fn() };
        stubTransport(wire, vi.fn().mockResolvedValue(probe));
        const controller = new AbortController();
        const session = new ConnectionSession(controller.signal);
        await session.open(filters);
        const opening = session.getTransport().open();
        controller.abort();
        await session.dispose();
        expect(probe.close).not.toHaveBeenCalled();
        claim.reject(failure);
        await expect(opening).rejects.toBe(failure);
        expect(probe.close).toHaveBeenCalledOnce();
        expect(wire.close).not.toHaveBeenCalled();
        expect(probe.opened).toBe(false);
    });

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
