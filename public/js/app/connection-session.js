// Connection session - owns the transport and every DAP-layer object created
// on top of it for one Flash/Recover/RTT session, so cleanup is a single
// dispose() call instead of scattered nullable globals.

import { WebUSBTransport } from '../transport/webusb-transport.js';
import { withTimeout } from '../core/async-utils.js';
import { DAP_DISCONNECT_TIMEOUT_MS } from '../core/constants.js';

export class ConnectionSession {
    constructor(signal) {
        this._signal = signal;
        this._transport = null;
        this._dapTransport = null;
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
        const usb = new WebUSBTransport();
        this._transport = usb;
        const transport = await usb.selectDevice(usbFilters, options);
        const signal = this._signal;
        signal?.throwIfAborted();
        this._dapTransport = signal ? {
            get packetSize() { return transport.packetSize; },
            async open() {
                signal.throwIfAborted();
                await transport.open();
                signal.throwIfAborted();
            },
            close: () => {
                signal.throwIfAborted();
                return transport.close();
            },
            async write(data) {
                signal.throwIfAborted();
                await transport.write(data);
                signal.throwIfAborted();
            },
            async read() {
                signal.throwIfAborted();
                const response = await transport.read();
                signal.throwIfAborted();
                return response;
            }
        } : transport;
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
        this._dapTransport = null;
        this._disposePromise = Promise.resolve().then(async () => {
            for (const obj of disconnectables.reverse()) {
                if (this._signal?.aborted) break;
                try {
                    await withTimeout(obj.disconnect(), DAP_DISCONNECT_TIMEOUT_MS, 'DAP disconnect');
                } catch (_) { /* ignore: device may already be gone */ }
            }
            if (this._signal?.aborted && transport) {
                try {
                    await withTimeout(transport.close(), DAP_DISCONNECT_TIMEOUT_MS, 'USB close');
                } catch (_) { /* device may already be gone */ }
            }
        }).finally(() => {
            this._transport = null;
        });
        return this._disposePromise;
    }
}
