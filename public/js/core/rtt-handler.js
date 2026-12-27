// RTT (Real-Time Transfer) Handler
// Based on SEGGER RTT protocol implementation
//
// Portions of this file are derived from dapjs/examples/rtt/rtt.js
// (MIT License, Copyright (C) 2021 Ciro Cattuto)

const MAX_BUFFER_SIZE = 1024 * 1024;
const MAX_READ_CHUNK = 65536;

/**
 * RTT (Real-Time Transfer) Handler
 * Implements SEGGER RTT protocol for bidirectional communication
 */
export class RTTHandler {
    /**
     * Create a new RTTHandler instance
     * @param {object} processor - DAPjs processor instance (e.g., CortexM)
     * @param {object} options - Configuration options
     * @param {number} options.scanStartAddress - Start address for RTT control block scan
     * @param {number} options.scanRange - Memory range to scan for RTT control block
     * @param {number} options.scanBlockSize - Block size for memory reads
     * @param {number} options.scanStride - Stride between scan windows
     */
    constructor(processor, options = {}) {
        this.processor = processor;
        this.scanStartAddress = options.scanStartAddress ?? 0x20000000;
        this.scanRange = options.scanRange ?? 0x10000; // 64KB
        this.scanBlockSize = options.scanBlockSize || 0x1000; // 4KB
        this.scanStride = options.scanStride || 0x0800; // 2KB
        this.rttSignature = "53454747455220525454"; // "SEGGER RTT"
        this.maxBuffers = 16; // Sanity limit for control block buffer counts

        this.numBufUp = 0;
        this.numBufDown = 0;
        this.bufUp = {};
        this.bufDown = {};
        this.rttCtrlAddr = null;
        this.isInitialized = false;
    }

    /**
     * Initialize RTT by locating the control block in memory
     * @param {object} [options]
     * @param {AbortSignal} [options.signal]
     * @param {function(string): void} [options.onScanWarning]
     * @returns {Promise<number>} Number of buffers found, or -1 if not found
     */
    async init({ signal, onScanWarning } = {}) {
        signal?.throwIfAborted();
        this.rttCtrlAddr = null;
        this.numBufUp = 0;
        this.numBufDown = 0;
        this.bufUp = {};
        this.bufDown = {};
        this.isInitialized = false;
        console.log("Locating RTT control block...");

        const scanEnd = Math.min(this.scanStartAddress + this.scanRange, 0x100000000);
        let successfulReads = 0;
        let failedReads = 0;
        let firstReadError;
        for (let offset = 0; this.scanStartAddress + offset < scanEnd; offset += this.scanStride) {
            signal?.throwIfAborted();
            const windowStart = this.scanStartAddress + offset;
            const leadingBytes = windowStart % 4;
            const readStart = windowStart - leadingBytes;
            const windowEnd = Math.min(readStart + this.scanBlockSize, scanEnd);
            const wordCount = Math.ceil((windowEnd - readStart) / 4);
            console.log(`Scanning at 0x${windowStart.toString(16)}`);
            let words;
            try {
                words = await this.processor.readBlock(readStart, wordCount);
            } catch (error) {
                signal?.throwIfAborted();
                failedReads++;
                firstReadError ??= error;
                continue;
            }
            signal?.throwIfAborted();
            successfulReads++;
            try {
                const bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
                const data = bytes.subarray(leadingBytes, windowEnd - readStart);
                const hex = this.toHexString(data);
                for (let match = hex.indexOf(this.rttSignature); match !== -1;
                    match = hex.indexOf(this.rttSignature, match + 1)) {
                    if (match % 2 !== 0) continue;
                    const address = windowStart + match / 2;
                    try {
                        const candidate = await this.parseControlBlock(data.subarray(match / 2), address, signal);
                        signal?.throwIfAborted();
                        if (!candidate) continue;
                        const { numBufUp, numBufDown, bufUp, bufDown, activeBuffers } = candidate;
                        Object.assign(this, { rttCtrlAddr: address, numBufUp, numBufDown, bufUp, bufDown, isInitialized: true });
                        console.log(`Found at 0x${address.toString(16)}: ${numBufUp} up buffers, ${numBufDown} down buffers`);
                        return activeBuffers;
                    } catch (error) {
                        signal?.throwIfAborted();
                        console.warn(`Ignoring RTT candidate at 0x${address.toString(16)}:`, error.message);
                    }
                }
            } catch (error) {
                signal?.throwIfAborted();
                console.warn(`Scan error at offset 0x${offset.toString(16)}:`, error.message);
            }
        }

        if (failedReads > 0) {
            const details = firstReadError?.message ? ` First error: ${firstReadError.message}` : '';
            if (successfulReads === 0) {
                throw new Error(`RTT scan memory read failed for all ${failedReads} windows. Check the probe connection and target lock state.${details}`,
                    { cause: firstReadError });
            }
            onScanWarning?.(`RTT scan could not read ${failedReads} of ${successfulReads + failedReads} windows.${details}`);
        }
        console.log("RTT control block not found.");
        return -1;
    }

    async parseControlBlock(data, address, signal) {
        const readCandidate = async (length) => {
            const leadingBytes = address % 4;
            const readStart = address - leadingBytes;
            const wordCount = Math.ceil((leadingBytes + length) / 4);
            if (readStart + wordCount * 4 > 0x100000000) return null;
            signal?.throwIfAborted();
            const words = await this.processor.readBlock(readStart, wordCount);
            signal?.throwIfAborted();
            return new DataView(words.buffer, words.byteOffset + leadingBytes, words.byteLength - leadingBytes);
        };
        let dv = data.byteLength < 24
            ? await readCandidate(24)
            : new DataView(data.buffer, data.byteOffset, data.byteLength);
        if (!dv) return null;
        const numBufUp = dv.getUint32(16, true);
        const numBufDown = dv.getUint32(20, true);
        if (numBufUp > this.maxBuffers || numBufDown > this.maxBuffers) return null;

        const descriptorsEnd = 24 + (numBufUp + numBufDown) * 24;
        if (descriptorsEnd > dv.byteLength) dv = await readCandidate(descriptorsEnd);
        if (!dv) return null;

        const bufUp = {};
        const bufDown = {};
        let activeBuffers = 0;
        for (let index = 0; index < numBufUp + numBufDown; index++) {
            const isUp = index < numBufUp;
            const bufIndex = isUp ? index : index - numBufUp;
            const bufOffset = 24 + index * 24;
            const buffers = isUp ? bufUp : bufDown;
            const pBuffer = dv.getUint32(bufOffset + 4, true);
            const SizeOfBuffer = dv.getUint32(bufOffset + 8, true);

            // SEGGER leaves unused channel slots zeroed.
            if (!pBuffer && !SizeOfBuffer) continue;
            if (!pBuffer || !SizeOfBuffer || SizeOfBuffer > MAX_BUFFER_SIZE || pBuffer + SizeOfBuffer > 0x100000000) {
                throw new Error(`RTT ${isUp ? 'up' : 'down'} buffer ${bufIndex} has invalid address or size`);
            }

            buffers[bufIndex] = {
                bufAddr: address + bufOffset,
                pBuffer,
                SizeOfBuffer,
                WrOff: dv.getUint32(bufOffset + 12, true),
                RdOff: dv.getUint32(bufOffset + 16, true),
                Flags: dv.getUint32(bufOffset + 20, true)
            };
            activeBuffers++;
        }

        return activeBuffers ? { numBufUp, numBufDown, bufUp, bufDown, activeBuffers } : null;
    }

    toHexString(byteArray) {
        return Array.from(byteArray, function(byte) {
            return ('0' + (byte & 0xFF).toString(16)).slice(-2);
        }).join('');
    }

    hasUpChannel(bufId = 0) {
        return this.isInitialized && !!this.bufUp[bufId];
    }

    hasDownChannel(bufId = 0) {
        return this.isInitialized && !!this.bufDown[bufId];
    }

    async revalidateDescriptor(buf, label) {
        const pBuffer = await this.processor.readMem32(buf.bufAddr + 4);
        const size = await this.processor.readMem32(buf.bufAddr + 8);
        if (pBuffer !== buf.pBuffer || size !== buf.SizeOfBuffer) {
            throw new Error(`RTT ${label} descriptor changed; reconnect RTT to rescan`);
        }
    }

    /**
     * Read data from an up-buffer (target to host)
     * @param {number} bufId - Buffer ID (default: 0)
     * @returns {Promise<Uint8Array>} Data read from the buffer
     * @throws {Error} If RTT not initialized or buffer not found
     */
    async read(bufId = 0) {
        if (!this.isInitialized) {
            throw new Error('RTT not initialized');
        }

        const buf = this.bufUp[bufId];
        if (!buf) {
            throw new Error(`Up buffer ${bufId} not found`);
        }

        await this.revalidateDescriptor(buf, `up buffer ${bufId}`);
        buf.RdOff = await this.processor.readMem32(buf.bufAddr + 16);
        buf.WrOff = await this.processor.readMem32(buf.bufAddr + 12);

        // Offsets are indices into the circular buffer; out-of-range values
        // indicate a corrupt control block and would produce bogus reads.
        if (buf.WrOff >= buf.SizeOfBuffer || buf.RdOff >= buf.SizeOfBuffer) {
            throw new Error(`RTT up buffer ${bufId} has corrupt offsets (WrOff=${buf.WrOff}, RdOff=${buf.RdOff}, size=${buf.SizeOfBuffer})`);
        }

        const used = (buf.WrOff - buf.RdOff + buf.SizeOfBuffer) % buf.SizeOfBuffer;
        const length = Math.min(used, MAX_READ_CHUNK);
        if (!length) return new Uint8Array(0);

        const tailLength = Math.min(length, buf.SizeOfBuffer - buf.RdOff);
        const tail = await this.processor.readBytes(buf.pBuffer + buf.RdOff, tailLength);
        let data = tail;
        if (tailLength < length) {
            const head = await this.processor.readBytes(buf.pBuffer, length - tailLength);
            data = new Uint8Array(length);
            data.set(tail);
            data.set(head, tailLength);
        }

        const nextOffset = (buf.RdOff + length) % buf.SizeOfBuffer;
        await this.processor.writeMem32(buf.bufAddr + 16, nextOffset);
        buf.RdOff = nextOffset;
        return data;
    }

    /**
     * Write data to a down-buffer (host to target)
     * @param {number} bufId - Buffer ID (default: 0)
     * @param {Uint8Array} data - Data to write
     * @returns {Promise<number>} Number of bytes written, or -1 if buffer full
     * @throws {Error} If RTT not initialized or buffer not found
     */
    async write(bufId = 0, data) {
        if (!this.isInitialized) {
            throw new Error('RTT not initialized');
        }

        const buf = this.bufDown[bufId];
        if (!buf) {
            throw new Error(`Down buffer ${bufId} not found`);
        }

        await this.revalidateDescriptor(buf, `down buffer ${bufId}`);
        buf.RdOff = await this.processor.readMem32(buf.bufAddr + 16);
        buf.WrOff = await this.processor.readMem32(buf.bufAddr + 12);

        if (buf.WrOff >= buf.SizeOfBuffer || buf.RdOff >= buf.SizeOfBuffer) {
            throw new Error(`RTT down buffer ${bufId} has corrupt offsets (WrOff=${buf.WrOff}, RdOff=${buf.RdOff}, size=${buf.SizeOfBuffer})`);
        }

        let num_avail;
        if (buf.WrOff >= buf.RdOff) {
            num_avail = Math.max(0, buf.SizeOfBuffer - buf.WrOff + buf.RdOff - 1);
        } else {
            num_avail = buf.RdOff - buf.WrOff - 1;
        }

        if (num_avail < data.length) {
            return -1; // Buffer full
        }

        for (let i = 0; i < data.length; i++) {
            await this.processor.writeMem8(buf.pBuffer + buf.WrOff, data[i]);
            if (++buf.WrOff === buf.SizeOfBuffer) {
                buf.WrOff = 0;
            }
        }
        await this.processor.writeMem32(buf.bufAddr + 12, buf.WrOff);

        return data.length;
    }

    /**
     * Get buffer information
     * @param {number} bufId - Buffer ID (default: 0)
     * @param {boolean} isUp - True for up-buffer, false for down-buffer (default: true)
     * @returns {object|null} Buffer info object or null if not available
     */
    getBufferInfo(bufId = 0, isUp = true) {
        if (!this.isInitialized) {
            return null;
        }

        const buf = isUp ? this.bufUp[bufId] : this.bufDown[bufId];
        if (!buf) {
            return null;
        }

        return {
            pBuffer: buf.pBuffer,
            SizeOfBuffer: buf.SizeOfBuffer,
            WrOff: buf.WrOff,
            RdOff: buf.RdOff,
            Flags: buf.Flags,
            used: buf.WrOff >= buf.RdOff ? (buf.WrOff - buf.RdOff) : (buf.SizeOfBuffer - buf.RdOff + buf.WrOff)
        };
    }
}
