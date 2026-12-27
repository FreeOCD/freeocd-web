// Connection session - owns the transport and every DAP-layer object created
// on top of it for one Flash/Recover/RTT session, so cleanup is a single
// dispose() call instead of scattered nullable globals.

import { WebUSBTransport } from '../transport/webusb-transport.js';
import { withTimeout } from '../core/async-utils.js';
import { DAP_DISCONNECT_TIMEOUT_MS } from '../core/constants.js';

const PARTIAL_USB_CLOSE_TIMEOUT_MS = 2000;
const openingDevices = new WeakSet();

async function closeUsb(closing, timeoutMs = DAP_DISCONNECT_TIMEOUT_MS) {
    try {
        await withTimeout(closing, timeoutMs, 'USB close');
    } catch (_) { /* device may already be gone */ }
}

export class ConnectionSession {
    constructor(signal, { beforeWrite } = {}) {
        this._signal = signal;
        this._beforeWrite = beforeWrite;
        this._transport = null;
        this._dapTransport = null;
        this._transportOpened = false;
        this._openFailed = false;
        this._disconnectables = [];
        this._disposePromise = null;
    }

    /**
     * Prompt for a device and open the WebUSB transport
     * @param {Array<{vendorId: number}>} usbFilters - Probe USB filters
     * @param {object} options - selectDevice options (e.g. skipProbeCheck)
     * @returns {Promise<void>}
     */
    async open(usbFilters, options) {
        const signal = this._signal;
        const assertOpenAllowed = () => {
            signal?.throwIfAborted();
            if (this._disposePromise) throw new Error('Session already disposed');
        };
        assertOpenAllowed();
        const usb = new WebUSBTransport();
        this._transport = usb;
        const transport = await usb.selectDevice(usbFilters, options);
        assertOpenAllowed();
        const device = usb.getDevice();
        const assertUsable = () => {
            signal?.throwIfAborted();
            if (this._transport !== usb) throw new Error('Session already disposed');
        };
        const session = this;
        this._dapTransport = {
            get packetSize() { return transport.packetSize; },
            async open() {
                assertOpenAllowed();
                if (openingDevices.has(device)) {
                    throw new Error('This probe is still finishing a previous connection attempt. Wait, or reconnect the probe.');
                }
                openingDevices.add(device);
                session._openFailed = false;
                let opened = false;
                let closing;
                const releaseDevice = () => openingDevices.delete(device);
                try {
                    await transport.open();
                    opened = true;
                    assertOpenAllowed();
                    session._transportOpened = true;
                } catch (error) {
                    session._openFailed = true;
                    if (device.opened ?? opened) {
                        closing = Promise.resolve().then(() => device.opened ? device.close() : transport.close());
                        await closeUsb(closing, PARTIAL_USB_CLOSE_TIMEOUT_MS);
                    }
                    throw error;
                } finally {
                    if (closing) closing.then(releaseDevice, releaseDevice);
                    else releaseDevice();
                }
            },
            async close() {
                assertUsable();
                await transport.close();
                session._transportOpened = false;
            },
            async write(data) {
                assertUsable();
                session._beforeWrite?.();
                await transport.write(data);
                assertUsable();
            },
            async read() {
                assertUsable();
                const response = await transport.read();
                assertUsable();
                return response;
            }
        };
    }

    /**
     * Get the underlying DAPjs transport object
     * @returns {object} DAPjs.WebUSB transport
     */
    getTransport() {
        return this._dapTransport;
    }

    /**
     * Get a human-readable device name
     * @returns {string}
     */
    getDeviceName() {
        return this._transport ? this._transport.getDeviceName() : 'No device';
    }

    /**
     * Check whether this session owns a given USBDevice (used to match
     * navigator.usb 'disconnect' events to the active session)
     * @param {USBDevice} usbDevice - Device from a WebUSB event
     * @returns {boolean}
     */
    ownsDevice(usbDevice) {
        return !!this._transport && this._transport.getDevice() === usbDevice;
    }

    /**
     * Register a DAP-layer object (DAPjs.ADI, DAPjs.CortexM, ...) whose
     * disconnect() must run when the session is disposed
     * @param {object} dapObject - Object with an async disconnect() method
     * @returns {object} The same object, for chaining
     */
    track(dapObject) {
        this._disconnectables.push(dapObject);
        return dapObject;
    }

    /**
     * Stop tracking a DAP object that the caller has already disconnected,
     * so dispose() does not disconnect it a second time
     * @param {object} dapObject - Object previously passed to track()
     */
    untrack(dapObject) {
        this._disconnectables = this._disconnectables.filter(o => o !== dapObject);
    }

    /**
     * Disconnect all tracked DAP objects (bounded by a timeout each) and drop
     * the transport. Safe to call multiple times; errors are swallowed because
     * dispose runs in cleanup paths where the device may already be gone.
     * @returns {Promise<void>}
     */
    dispose() {
        if (this._disposePromise) return this._disposePromise;

        const disconnectables = this._disconnectables;
        this._disconnectables = [];
        const transport = this._transport?.getTransport();
        const device = this._transport?.getDevice();
        this._dapTransport = null;
        this._disposePromise = Promise.resolve().then(async () => {
            for (const obj of disconnectables.reverse()) {
                if (this._signal?.aborted) break;
                try {
                    await withTimeout(obj.disconnect(), DAP_DISCONNECT_TIMEOUT_MS, 'DAP disconnect');
                } catch (_) { /* ignore: device may already be gone */ }
            }
            if (transport && !openingDevices.has(device) && !this._openFailed
                && (this._transportOpened || (this._signal?.aborted && device?.opened !== false))) {
                await closeUsb(Promise.resolve().then(() => transport.close()));
            }
        }).finally(() => {
            this._transport = null;
        });
        return this._disposePromise;
    }
}
