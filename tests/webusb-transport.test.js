import { afterEach, expect, it, vi } from 'vitest';
import { WebUSBTransport } from '../public/js/transport/webusb-transport.js';

afterEach(() => {
    vi.unstubAllGlobals();
});

it('rejects device selection with a clear error when WebUSB is unavailable', async () => {
    vi.stubGlobal('navigator', {});
    expect(WebUSBTransport.isSupported()).toBe(false);
    await expect(new WebUSBTransport().selectDevice([])).rejects.toThrow('WebUSB is not supported in this browser.');
});
