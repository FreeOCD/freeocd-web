import { afterEach, expect, it, vi } from 'vitest';
import { formatWebUsbError, WebUSBTransport } from '../public/js/transport/webusb-transport.js';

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

it.each([
    ['NotFoundError', 'Please select a CMSIS-DAP device', 'Reconnect the probe'],
    ['SecurityError', 'Check browser and operating system USB permissions', 'Check browser and operating system USB permissions'],
    ['NetworkError', 'Close other tools using the probe', 'Close other tools using the probe'],
    ['InvalidStateError', 'The probe is not ready', 'The probe is not ready']
])('gives actionable context for %s at selection and connection', async (name, selectionHint, connectionHint) => {
    const cause = new DOMException('Original detail', name);
    vi.stubGlobal('navigator', { usb: { requestDevice: vi.fn().mockRejectedValue(cause) } });
    await expect(new WebUSBTransport().selectDevice([{ vendorId: 1 }])).rejects.toMatchObject({
        message: expect.stringContaining(selectionHint), cause
    });
    const opening = formatWebUsbError(cause, 'connection');
    expect(opening.message).toContain(connectionHint);
    expect(opening.message).toContain(`DAP connection, ${name}: Original detail`);
    expect(opening.cause).toBe(cause);
});

it('leaves unrelated errors unchanged', () => {
    const error = new Error('DAP connect timed out');
    expect(formatWebUsbError(error, 'connection')).toBe(error);
});
