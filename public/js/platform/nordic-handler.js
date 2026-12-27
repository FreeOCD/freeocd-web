// Nordic Semiconductor platform handler.
// Implements CTRL-AP recovery, RRAMC/NVMC flash programming, verification,
// and reset for Nordic nRF series microcontrollers.
//
// Portions of this file are derived from xiao-nrf54l15-web-flasher
// (BSD 3-Clause License, Copyright (c) 2026, Y.Yamashiro)

import { PlatformHandler } from './platform-handler.js';
import { NVMC_OFFSETS, validateFlashController } from './target-validator.mjs';
import {
    readAPReg,
    writeAPReg,
    rawDapTransferWrite,
    getProxy,
    getTransport,
    sleep,
    DAP_PORT_DEBUG,
    DAP_PORT_ACCESS,
    DAP_TRANSFER_WRITE,
    DP_REG_SELECT,
    AP_CSW,
    AP_TAR,
    AP_DRW,
    CSW_VALUE
} from '../core/dap-operations.js';

// CTRL-AP register offsets (common across Nordic nRF series)
const CTRL_AP_RESET = 0x000;
const CTRL_AP_ERASEALL = 0x004;
const CTRL_AP_ERASEALLSTATUS = 0x008;
const CTRL_AP_ERASEPROTECTSTATUS = 0x00C;
const CTRL_AP_IDR_REG = 0x0FC;

/**
 * Nordic Semiconductor platform handler
 * Implements CTRL-AP recovery, RRAMC/NVMC flash programming, verification,
 * and reset for Nordic nRF series microcontrollers
 */
export class NordicHandler extends PlatformHandler {
    /**
     * Create a new NordicHandler instance
     * @param {object} targetConfig - Target configuration from JSON
     * @param {function} logger - Logging function (message, type)
     */
    constructor(targetConfig, logger) {
        super(targetConfig, logger);
        this.ctrlApNum = targetConfig.ctrlAp.num;
        this.ctrlApIdr = parseInt(targetConfig.ctrlAp.idr, 16);
        this.eraseAllStatus = targetConfig.eraseAllStatus;
        this.flashCtrl = targetConfig.flashController;
    }

    validateFirmware(data, startAddress) {
        this._getFlashControllerType();
        const flashBase = Number(this.config.flash?.address);
        const flashSize = Number(this.config.flash?.size);
        const flashEnd = flashBase + flashSize;
        if (!Number.isSafeInteger(flashBase) || flashBase < 0 || !Number.isSafeInteger(flashSize)
            || flashSize <= 0 || flashEnd > 0x100000000) {
            throw new Error('Target has invalid flash bounds');
        }

        if (!Number.isInteger(startAddress) || startAddress % 4 !== 0) {
            throw new Error('Firmware start address must be word-aligned (4 bytes)');
        }

        const paddedLength = Math.ceil(data.length / 4) * 4;
        if (paddedLength === 0) throw new Error('Firmware contains no data');
        if (startAddress < flashBase || startAddress + paddedLength > flashEnd) {
            throw new Error(`Firmware including word padding is outside target flash (0x${flashBase.toString(16)}–0x${flashEnd.toString(16)}, end exclusive)`);
        }
    }

    // =========================================================================
    // Recover: CTRL-AP mass erase
    // =========================================================================
    /**
     * Perform CTRL-AP mass erase to recover locked device
     * @param {object} dap - DAPjs.ADI instance
     * @param {function} onProgress - Progress callback (0-100)
     * @returns {Promise<object>} The DAP instance (may be reconnected)
     * @throws {Error} If mass erase fails
     */
    async recover(dap, onProgress, { runResetPulse = run => run() } = {}) {
        this._getFlashControllerType();
        this.log('Initializing DAP connection for recovery...', 'info');

        // Attempt mass erase
        let eraseSuccess = await this._attemptEraseAll(dap, onProgress, false);

        // Fallback: reconnect and retry
        if (!eraseSuccess) {
            this.log('Mass erase failed, attempting fallback (reconnect + retry)...', 'warning');
            try {
                await dap.disconnect();
                await sleep(500);
                await dap.connect();
                this.log('Reconnected for fallback erase', 'success');
                await sleep(200);
                eraseSuccess = await this._attemptEraseAll(dap, onProgress, true);
                if (!eraseSuccess) {
                    throw new Error('Both mass erase and fallback erase failed');
                }
            } catch (fallbackError) {
                throw new Error(`Erase failed: ${fallbackError.message}`, { cause: fallbackError });
            }
        }

        onProgress(80);

        // Reset device after erase
        await sleep(10);
        this.log('Resetting device...', 'info');
        await runResetPulse(() => this._pulseReset(dap));
        await writeAPReg(dap, this.ctrlApNum, CTRL_AP_ERASEALL, 0);

        this.log('Waiting for device to stabilize...', 'info');
        await sleep(500);

        onProgress(85);

        // Reconnect and verify
        this.log('Reconnecting to verify recovery...', 'info');
        try {
            await dap.reconnect();
            this.log('Reconnected successfully', 'success');
        } catch (reconnectError) {
            this.log(`Reconnect warning: ${reconnectError.message}`, 'warning');
        }

        await sleep(200);
        onProgress(90);

        // Verify accessibility
        await this._verifyRecovery(dap);

        onProgress(100);
        this.log('Mass erase completed successfully!', 'success');

        return dap;
    }

    // =========================================================================
    // Flash: write firmware to device
    // =========================================================================
    /**
     * Flash firmware data to the device
     * @param {object} dap - DAPjs.ADI instance
     * @param {Uint8Array} firmwareData - Binary firmware data
     * @param {number} startAddress - Flash start address
     * @param {function} onProgress - Progress callback (0-100)
     * @returns {Promise<void>}
     * @throws {Error} If flashing fails
     */
    async flash(dap, firmwareData, startAddress, onProgress) {
        this._getFlashControllerType();
        this.log(`Flashing ${firmwareData.length} bytes starting at 0x${startAddress.toString(16)}...`, 'info');

        const proxy = getProxy(dap);
        const transport = getTransport(proxy);

        if (!transport) {
            throw new Error('Could not find transport object in proxy');
        }

        // Pad to 32-bit word boundary
        const paddedSize = Math.ceil(firmwareData.length / 4) * 4;
        const paddedData = new Uint8Array(paddedSize);
        paddedData.fill(0xFF);
        paddedData.set(firmwareData);
        const words = new Uint32Array(paddedData.buffer);
        const totalWords = words.length;

        // Select MEM-AP (AP #0) bank 0
        await rawDapTransferWrite(transport, [{
            port: DAP_PORT_DEBUG,
            mode: DAP_TRANSFER_WRITE,
            register: DP_REG_SELECT,
            value: 0x00000000
        }]);

        // Write CSW for 32-bit access with auto-increment
        await rawDapTransferWrite(transport, [{
            port: DAP_PORT_ACCESS,
            mode: DAP_TRANSFER_WRITE,
            register: AP_CSW,
            value: CSW_VALUE
        }]);

        // Initialize flash controller based on type
        await this._initFlashController(dap, transport);

        // Write firmware word by word
        this.log(`Writing ${totalWords} words...`, 'info');
        let wordsWritten = 0;
        let currentTarAddress = -1;

        while (wordsWritten < totalWords) {
            const currentAddress = startAddress + (wordsWritten * 4);
            const needTarUpdate = (currentTarAddress === -1) ||
                                  ((currentAddress & 0x3FF) === 0);

            if (needTarUpdate) {
                await rawDapTransferWrite(transport, [{
                    port: DAP_PORT_ACCESS,
                    mode: DAP_TRANSFER_WRITE,
                    register: AP_TAR,
                    value: currentAddress
                }]);
                currentTarAddress = currentAddress;
            }

            await rawDapTransferWrite(transport, [{
                port: DAP_PORT_ACCESS,
                mode: DAP_TRANSFER_WRITE,
                register: AP_DRW,
                value: words[wordsWritten]
            }]);
            currentTarAddress += 4;
            wordsWritten++;

            // Progress update (throttled to every 256 words)
            if (wordsWritten % 256 === 0 || wordsWritten === totalWords) {
                const progress = (wordsWritten / totalWords) * 100;
                onProgress(progress);
                const bytesWritten = Math.min(wordsWritten * 4, firmwareData.length);
                this.log(`Flashed ${bytesWritten} / ${firmwareData.length} bytes`, 'info');
            }
        }

        // Flush the RRAMC write buffer. The nRF54L RRAM holds the most recently
        // written word(s) in a small buffer and only commits them to non-volatile
        // storage on a coherency event; a MEM-AP read of the RRAM forces that
        // commit, whereas the register writes used to program it do not. Reading
        // the final word back guarantees it is committed before the device is
        // reset (without it the last word is silently lost when verify is skipped).
        if (this.flashCtrl.type === 'rramc' && totalWords > 0) {
            const flushAddr = startAddress + (totalWords - 1) * 4;
            try {
                await dap.readMem32(flushAddr);
            } catch (flushError) {
                throw new Error(`Flash flush read-back failed at 0x${flushAddr.toString(16)}: ${flushError.message}`, { cause: flushError });
            }
        }

        this.log('Firmware write completed!', 'success');
    }

    // =========================================================================
    // Verify: read back and compare
    // =========================================================================
    /**
     * Verify written firmware against original data
     * @param {object} dap - DAPjs.ADI instance
     * @param {Uint8Array} firmwareData - Expected firmware data
     * @param {number} startAddress - Flash start address
     * @param {function} onProgress - Progress callback (0-100)
     * @returns {Promise<{success: boolean, mismatches: number}>}
     */
    async verify(dap, firmwareData, startAddress, onProgress) {
        this.log('Verifying firmware (reading back entire image)...', 'info');

        const verifySize = firmwareData.length;
        const verifyWords = Math.ceil(verifySize / 4);
        let mismatchCount = 0;

        for (let wordIdx = 0; wordIdx < verifyWords; wordIdx++) {
            const addr = startAddress + (wordIdx * 4);
            const actualWord = await dap.readMem32(addr);

            for (let byteOffset = 0; byteOffset < 4; byteOffset++) {
                const byteIdx = (wordIdx * 4) + byteOffset;
                if (byteIdx >= verifySize) break;

                const actualByte = (actualWord >> (8 * byteOffset)) & 0xFF;
                const expectedByte = firmwareData[byteIdx];

                if (actualByte !== expectedByte) {
                    mismatchCount++;
                    if (mismatchCount <= 5) {
                        this.log(
                            `Verify mismatch at 0x${(startAddress + byteIdx).toString(16)}: ` +
                            `expected 0x${expectedByte.toString(16).padStart(2, '0')}, ` +
                            `got 0x${actualByte.toString(16).padStart(2, '0')}`,
                            'warning'
                        );
                    }
                }
            }

            const progress = ((wordIdx + 1) / verifyWords) * 100;
            if (wordIdx % 256 === 0 || wordIdx === verifyWords - 1) {
                onProgress(progress);
            }

            if (wordIdx % 1024 === 0 && wordIdx > 0) {
                const bytesVerified = Math.min((wordIdx + 1) * 4, verifySize);
                this.log(`Verified ${bytesVerified} / ${verifySize} bytes`, 'info');
            }

            // Yield to UI every 256 words
            if (wordIdx % 256 === 0) {
                await new Promise(r => setTimeout(r, 0));
            }
        }

        if (mismatchCount > 0) {
            this.log(`Verification failed: ${mismatchCount} byte mismatches in ${verifySize} bytes`, 'error');
            return { success: false, mismatches: mismatchCount };
        }

        this.log(`Verification passed: all ${verifySize} bytes match`, 'success');
        return { success: true, mismatches: 0 };
    }

    // =========================================================================
    // Reset via CTRL-AP
    // =========================================================================
    /**
     * Reset the target device via CTRL-AP
     * @param {object} dap - DAPjs.ADI instance
     * @returns {Promise<void>}
     */
    async reset(dap, { signal, runResetPulse = run => run() } = {}) {
        this.log('Resetting device via CTRL-AP...', 'info');
        try {
            await runResetPulse(() => this._pulseReset(dap));
            await sleep(100);
            this.log('Device reset completed', 'success');
        } catch (error) {
            signal?.throwIfAborted();
            this.log(`CTRL-AP reset error: ${error.message}`, 'warning');
            this.log('Attempting fallback reset via DAP_RESET_TARGET...', 'info');
            try {
                await dap.reset();
                this.log('Fallback reset succeeded', 'success');
            } catch (fallbackError) {
                throw new Error(`Fallback reset also failed: ${fallbackError.message}`, { cause: fallbackError });
            }
        }
    }

    async _pulseReset(dap) {
        try {
            await writeAPReg(dap, this.ctrlApNum, CTRL_AP_RESET, 2);
            await sleep(10);
        } finally {
            await writeAPReg(dap, this.ctrlApNum, CTRL_AP_RESET, 0);
        }
    }

    // =========================================================================
    // Internal: attempt ERASEALL
    // =========================================================================
    async _attemptEraseAll(dap, onProgress, isRetry) {
        const prefix = isRetry ? '[Retry] ' : '';
        const timeout = 300;

        const idr = await readAPReg(dap, this.ctrlApNum, CTRL_AP_IDR_REG);
        if (!Number.isInteger(idr)) {
            throw new Error('Could not read CTRL-AP IDR; mass erase aborted');
        }
        if (idr !== this.ctrlApIdr) {
            throw new Error(`Unexpected CTRL-AP IDR 0x${idr.toString(16)} (expected 0x${this.ctrlApIdr.toString(16)}); mass erase aborted`);
        }
        this.log(`CTRL-AP IDR: 0x${idr.toString(16).toUpperCase()}`, 'info');

        this.log(`${prefix}Resetting ERASEALL task...`, 'info');
        await writeAPReg(dap, this.ctrlApNum, CTRL_AP_ERASEALL, 0);
        await sleep(10);

        this.log(`${prefix}Triggering mass erase (ERASEALL)...`, 'info');
        await writeAPReg(dap, this.ctrlApNum, CTRL_AP_ERASEALL, 1);

        // Wait for BUSY state
        this.log(`${prefix}Waiting for erase to start...`, 'info');
        let status;

        for (let i = 0; i < timeout; i++) {
            status = await readAPReg(dap, this.ctrlApNum, CTRL_AP_ERASEALLSTATUS);

            if (status === undefined) {
                await sleep(100);
                onProgress((i / timeout) * 30);
                continue;
            }

            if (status === this.eraseAllStatus.busy) {
                this.log(`${prefix}Erase in progress (BUSY)...`, 'info');
                break;
            }
            if (status === this.eraseAllStatus.error) {
                this.log(`${prefix}Erase failed with ERROR status`, 'error');
                return false;
            }
            if (status === this.eraseAllStatus.readyToReset) {
                this.log(`${prefix}Device already erased (READYTORESET)`, 'success');
                return true;
            }

            await sleep(100);
            onProgress((i / timeout) * 30);
        }

        if (status === undefined || (status !== this.eraseAllStatus.busy && status !== this.eraseAllStatus.readyToReset)) {
            this.log(`${prefix}Timeout waiting for erase to start`, 'error');
            return false;
        }

        // Wait for READYTORESET
        if (status === this.eraseAllStatus.busy) {
            this.log(`${prefix}Waiting for erase to complete...`, 'info');

            for (let i = 0; i < timeout; i++) {
                status = await readAPReg(dap, this.ctrlApNum, CTRL_AP_ERASEALLSTATUS);

                if (status === undefined) {
                    await sleep(100);
                    onProgress(30 + (i / timeout) * 50);
                    continue;
                }

                if (status === this.eraseAllStatus.readyToReset) {
                    this.log(`${prefix}Erase completed successfully (READYTORESET)`, 'success');
                    return true;
                }
                if (status === this.eraseAllStatus.error) {
                    this.log(`${prefix}Erase failed with ERROR status`, 'error');
                    return false;
                }

                await sleep(100);
                onProgress(30 + (i / timeout) * 50);
            }

            this.log(`${prefix}Timeout waiting for erase to complete`, 'error');
            return false;
        }

        return true;
    }

    // =========================================================================
    // Internal: verify recovery
    // =========================================================================
    async _verifyRecovery(dap) {
        this.log('Verifying device accessibility...', 'info');
        if (await this._readRecoveryStatus(dap) !== 1) {
            this.log('Could not confirm device is unlocked; retrying...', 'warning');
            try {
                await sleep(500);
                await dap.reconnect();
                await sleep(200);
            } catch (error) {
                throw new Error(`Recovery verification reconnect failed: ${error.message}`, { cause: error });
            }
            const status = await this._readRecoveryStatus(dap);
            if (status !== 1) {
                throw new Error(status === 0
                    ? 'Device still appears locked after retry'
                    : 'Could not verify device is unlocked after retry');
            }
        }
        this.log('Device is unlocked', 'success');
    }

    async _readRecoveryStatus(dap) {
        try {
            const idr = await readAPReg(dap, this.ctrlApNum, CTRL_AP_IDR_REG);
            if (idr !== this.ctrlApIdr) return undefined;
            const status = await readAPReg(dap, this.ctrlApNum, CTRL_AP_ERASEPROTECTSTATUS);
            this.log(`ERASEPROTECTSTATUS: ${status}`, 'info');
            return status;
        } catch (error) {
            this.log(`Recovery verification read failed: ${error.message}`, 'warning');
            return undefined;
        }
    }

    // =========================================================================
    // Internal: initialize flash controller (RRAMC or NVMC)
    // =========================================================================
    _getFlashControllerType() {
        const errors = validateFlashController(this.flashCtrl);
        if (errors.length) throw new Error(errors.join('; '));
        return this.flashCtrl.type;
    }

    async _initFlashController(dap, transport) {
        const type = this._getFlashControllerType();
        const base = Number(this.flashCtrl.base);

        if (type === 'rramc') {
            await this._initRRAMC(dap, transport, base);
        } else {
            await this._initNVMC(dap, transport, base);
        }
    }

    async _initRRAMC(dap, transport, base) {
        const configOffset = Number(this.flashCtrl.registers.config.offset);
        const configValue = Number(this.flashCtrl.registers.config.enableValue);
        const readyOffset = Number(this.flashCtrl.registers.ready.offset);
        const configAddr = base + configOffset;
        const readyAddr = base + readyOffset;

        this.log('Configuring RRAMC for flash programming...', 'info');

        try {
            const currentConfig = await dap.readMem32(configAddr);
            this.log(`Current RRAMC CONFIG: 0x${currentConfig.toString(16)}`, 'info');

            await rawDapTransferWrite(transport, [{
                port: DAP_PORT_ACCESS,
                mode: DAP_TRANSFER_WRITE,
                register: AP_TAR,
                value: configAddr
            }]);
            await rawDapTransferWrite(transport, [{
                port: DAP_PORT_ACCESS,
                mode: DAP_TRANSFER_WRITE,
                register: AP_DRW,
                value: configValue
            }]);

            const newConfig = await dap.readMem32(configAddr);
            this.log(`New RRAMC CONFIG: 0x${newConfig.toString(16)}`, 'info');

            if ((newConfig & 0x1) !== 1) {
                throw new Error('RRAMC WEN bit not set');
            } else {
                this.log('RRAMC write mode enabled', 'success');
            }

            // Wait for RRAMC ready
            let ready = await dap.readMem32(readyAddr);
            let retries = 0;
            while ((ready & 0x1) === 0 && retries < 100) {
                await sleep(10);
                ready = await dap.readMem32(readyAddr);
                retries++;
            }

            if ((ready & 0x1) === 0) {
                throw new Error('RRAMC not ready after timeout');
            } else {
                this.log('RRAMC is ready for programming', 'success');
            }
        } catch (error) {
            throw new Error(`RRAMC configuration error: ${error.message}`, { cause: error });
        }
    }

    async _initNVMC(dap, transport, base) {
        // NVMC initialization for nRF52 series
        // CONFIG register at offset 0x504: 1 = Write Enable, 2 = Erase Enable
        const NVMC_CONFIG = base + NVMC_OFFSETS.config;
        const NVMC_READY = base + NVMC_OFFSETS.ready;
        const NVMC_CONFIG_WEN = 1;

        this.log('Configuring NVMC for flash programming...', 'info');

        try {
            await rawDapTransferWrite(transport, [{
                port: DAP_PORT_ACCESS,
                mode: DAP_TRANSFER_WRITE,
                register: AP_TAR,
                value: NVMC_CONFIG
            }]);
            await rawDapTransferWrite(transport, [{
                port: DAP_PORT_ACCESS,
                mode: DAP_TRANSFER_WRITE,
                register: AP_DRW,
                value: NVMC_CONFIG_WEN
            }]);

            // Wait for NVMC ready
            let ready = await dap.readMem32(NVMC_READY);
            let retries = 0;
            while ((ready & 0x1) === 0 && retries < 100) {
                await sleep(10);
                ready = await dap.readMem32(NVMC_READY);
                retries++;
            }

            if ((ready & 0x1) === 0) {
                throw new Error('NVMC not ready after timeout');
            }
            const config = await dap.readMem32(NVMC_CONFIG);
            if ((config & 0x3) !== NVMC_CONFIG_WEN) {
                throw new Error('NVMC CONFIG did not confirm WEN (write enable)');
            }
            this.log('NVMC write mode enabled', 'success');
        } catch (error) {
            throw new Error(`NVMC configuration error: ${error.message}`, { cause: error });
        }
    }
}
