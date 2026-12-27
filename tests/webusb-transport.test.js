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

it('opens an unfiltered chooser only when explicitly allowed', async () => {
    const requestDevice = vi.fn().mockRejectedValue(new DOMException('Cancelled', 'NotFoundError'));
    vi.stubGlobal('navigator', { usb: { requestDevice } });
    const transport = new WebUSBTransport();
    await expect(transport.selectDevice([])).rejects.toThrow('Probe filters unavailable');
    expect(requestDevice).not.toHaveBeenCalled();
    await expect(transport.selectDevice([], { skipProbeCheck: true })).rejects.toThrow('No device selected');
    expect(requestDevice).toHaveBeenCalledExactlyOnceWith({ filters: [] });
});
