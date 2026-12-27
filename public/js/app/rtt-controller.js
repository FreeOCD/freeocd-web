// RTT controller.
// Owns the RTT connection lifecycle (connect, poll, disconnect, cleanup), the
// terminal, and the RTT-backed utility operations (reset, halt/resume, memory
// and SWJ access).

import { RTTHandler } from '../core/rtt-handler.js';
import { Terminal } from '../core/terminal.js';
import { sleep, withTimeout } from '../core/async-utils.js';
import {
    DAP_CONNECT_TIMEOUT_MS,
    DAP_DISCONNECT_TIMEOUT_MS,
    RTT_RESET_SETTLE_MS
} from '../core/constants.js';
import { log } from '../ui/logger.js';
import { normalizeRttPollingInterval, normalizeRttScanStart, normalizeRttScanRange } from '../ui/settings.js';
import { operationLock } from './operation-lock.js';
import { ConnectionSession } from './connection-session.js';
import { formatWebUsbError } from '../transport/webusb-transport.js';

const MAX_POLL_BACKOFF_MS = 2000;
const MAX_MEMORY_ACCESS_LENGTH = 4096;
const CONNECT_STAGE_DRAIN_TIMEOUT_MS = 250;

function createDapQueue(timeoutMs, onTimeout) {
    const pending = [];
    const controller = new AbortController();
    const { signal } = controller;
    let active = null;
    let draining = null;

    function next() {
        if (active || signal.aborted || pending.length === 0) return;
        active = pending.shift();
        const { fn, resolve, reject } = active;
        const timer = setTimeout(() => {
            onTimeout(new Error(`RTT DAP operation timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        draining = Promise.resolve().then(() => {
            signal.throwIfAborted();
            return fn(signal);
        }).then(resolve, reject).finally(() => {
            clearTimeout(timer);
            active = null;
            draining = null;
            next();
        });
    }

    return {
        signal,
        runDapOp(fn, { drainResult = false } = {}) {
            return new Promise((resolve, reject) => {
                signal.throwIfAborted();
                pending.push({ fn, resolve, reject, drainResult });
                next();
            });
        },
        close() {
            controller.abort();
            for (const task of pending.splice(0)) task.reject(signal.reason);
            if (active && !active.drainResult) active.reject(signal.reason);
            return draining;
        },
        abandonActive() {
            active?.reject(signal.reason);
        }
    };
}

function parseMemoryAccess(addressText, length) {
    if (!/^(?:0x)?[0-9a-fA-F]{1,8}$/.test(addressText)) {
        throw new Error('Invalid address');
    }
    const address = parseInt(addressText, 16);
    if (!Number.isSafeInteger(length) || length < 1 || address + length > 0x100000000) {
        throw new Error('Invalid length: memory access must fit in the 32-bit address space');
    }
    return address;
}

function runConnectStage(attempt, run, timeoutMs, label) {
    const controller = new AbortController();
    const { signal } = controller;
    const stage = { controller, settled: null };
    attempt.connectStage = stage;
    let onAbort;
    const cancelled = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
    });
    const task = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return run(signal);
    }).finally(() => {
        attempt.connectStage = null;
    });
    stage.settled = task.then(() => {}, () => {});
    return withTimeout(Promise.race([task, cancelled]), timeoutMs, label)
        .catch(error => {
            controller.abort(error);
            throw error;
        })
        .finally(() => signal.removeEventListener('abort', onAbort));
}

/**
 * Create the RTT controller
 * @param {object} ctx - Dependencies injected by main.js:
 *   - dom {object} - DOM references (rtt inputs, terminal container)
 *   - targetManager {TargetManager}
 *   - stateManager {StateManager}
 *   - getSelectDeviceOptions {function} - Options for transport.selectDevice()
 *   - updateStatus {function} - Status bar updater
 *   - setButtonsEnabled {function} - Flash/Recover button gating
 *   - updateUtilityButtons {function} - Utility button gating
 * @returns {object} Controller API
 */
export function createRttController(ctx, {
    operationTimeoutMs = 5000,
    connectStageTimeoutMs = DAP_CONNECT_TIMEOUT_MS
} = {}) {
    const { dom, targetManager, stateManager } = ctx;

    let session = null;
    let connection = null;
    let rttProcessor = null;
    let rttHandler = null;
    let terminal = null;
    let rttPollingInterval;
    let rttDataAbortController = null;

    // -------------------------------------------------------------------------
    // Terminal
    // -------------------------------------------------------------------------

    function initTerminal() {
        if (terminal) return;
        terminal = new Terminal(dom.rttTerminalContainer, {
            onSend: (data) => sendToRtt(data),
            onClear: () => log('Terminal cleared', 'info'),
            onSave: (text) => saveRttLog(text)
        });
        terminal.init();
        terminal.disable(); // Disable until connected
    }

    function saveRttLog(text) {
        if (!text) {
            log('No RTT output to save', 'info');
            return;
        }
        const blob = new Blob([text], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `rtt-log-${Date.now()}.txt`;
        a.click();
        URL.revokeObjectURL(url);
        log('RTT log saved', 'success');
    }

    function warnScan(message) {
        log(message, 'warning');
    }

    async function sendToRtt(data) {
        const handler = rttHandler;
        const queue = connection?.dapQueue;
        if (!handler?.hasDownChannel() || !queue || !stateManager.getState().isRttConnected) {
            return false;
        }
        try {
            const bytes = new TextEncoder().encode(data);
            const result = await queue.runDapOp(() => handler.hasDownChannel() ? handler.write(0, bytes) : null,
                { drainResult: true });
            if (result > 0) return true;
            if (result === null || queue.signal.aborted) return false;
            if (result < 0) {
                log('RTT buffer full, data not sent', 'warning');
                return false;
            }
            return true;
        } catch (error) {
            if (!queue.signal.aborted) log(`RTT send error: ${error.message}`, 'error');
            return false;
        }
    }

    // -------------------------------------------------------------------------
    // Connection lifecycle
    // -------------------------------------------------------------------------

    async function connectRtt() {
        if (connection) return;
        const lease = operationLock.tryAcquire('RTT');
        if (!lease) {
            log(`Cannot connect RTT: ${operationLock.getCurrentLock()} operation is in progress`, 'warning');
            return;
        }

        const transportAbort = new AbortController();
        const pendingSession = new ConnectionSession(transportAbort.signal, {
            // An issued command can finish reading its reply, but no new command may start.
            beforeWrite: () => attempt.connectStage?.controller.signal.throwIfAborted()
        });
        const dapQueue = createDapQueue(operationTimeoutMs, error => {
            if (connection !== attempt || attempt.finalizing) return;
            transportAbort.abort(error);
            log(error.message, 'warning');
            finalizeRtt(attempt, 'RTT operation timed out')
                .catch(error => log(`RTT cleanup failed: ${error.message}`, 'error'));
        });
        const attempt = { lease, pendingSession, transportAbort, dapQueue, finalizing: null, resumeTarget: null, connectStage: null,
            canCancel: false, resetting: false, streamGeneration: 0 };
        connection = attempt;

        try {
            ctx.setButtonsEnabled(false);
            log('=== RTT Connection ===', 'info');
            ctx.updateStatus('Selecting device for RTT...', false, true, 'Connecting RTT');

            await pendingSession.open(targetManager.getUsbFilters(), ctx.getSelectDeviceOptions());
            if (attempt.finalizing) return;

            const deviceName = pendingSession.getDeviceName();
            log(`Device selected: ${deviceName}`, 'success');

            // Create CortexM processor for RTT
            const processor = pendingSession.track(new DAPjs.CortexM(pendingSession.getTransport()));
            try {
                await withTimeout(processor.connect(), DAP_CONNECT_TIMEOUT_MS, 'DAP connect');
            } catch (error) {
                throw formatWebUsbError(error, 'connection');
            }
            if (attempt.finalizing) return;
            log('DAP connected for RTT', 'success');

            attempt.canCancel = true;
            ctx.updateUtilityButtons();
            await runConnectStage(attempt, () => processor.softReset(), connectStageTimeoutMs, 'RTT initial soft reset');
            if (attempt.finalizing) return;
            await sleep(RTT_RESET_SETTLE_MS);
            if (attempt.finalizing) return;
            // Get RTT settings
            const scanStart = parseInt(normalizeRttScanStart(dom.rttScanStart.value), 16);
            const scanRange = Math.min(parseInt(normalizeRttScanRange(dom.rttScanRange.value), 16), 0x100000000 - scanStart);
            rttPollingInterval = Number(normalizeRttPollingInterval(dom.rttPollingInterval.value));

            log(`Scanning for RTT at 0x${scanStart.toString(16)} (range: 0x${scanRange.toString(16)})`, 'info');

            const handler = new RTTHandler(processor, {
                scanStartAddress: scanStart,
                scanRange: scanRange
            });

            const halting = withTimeout(processor.halt(), DAP_CONNECT_TIMEOUT_MS, 'RTT halt');
            let resuming;
            attempt.resumeTarget = () => resuming ??= halting.then(() =>
                withTimeout(processor.resume(), DAP_DISCONNECT_TIMEOUT_MS, 'RTT resume'));
            await halting;
            if (attempt.finalizing) return;
            const numBufs = await runConnectStage(attempt, signal => handler.init({ signal, onScanWarning: warnScan }),
                connectStageTimeoutMs, 'RTT initial scan');
            if (attempt.finalizing) return;
            if (numBufs < 0) {
                throw new Error('RTT control block not found');
            }
            log(`RTT initialized: ${numBufs} buffers found`, 'success');

            await attempt.resumeTarget();
            attempt.resumeTarget = null;
            if (attempt.finalizing) return;

            session = pendingSession;
            attempt.pendingSession = null;
            rttProcessor = processor;
            rttHandler = handler;

            stateManager.setRttComponents(rttProcessor, rttHandler, attempt.dapQueue.runDapOp);

            if (terminal) {
                terminal.enable(handler.hasDownChannel());
                if (handler.hasDownChannel()) terminal.focus();
            }

            stateManager.setRttConnected(true);
            stateManager.setDeviceConnected(true);

            ctx.updateStatus(`RTT Connected: ${deviceName}`, true, false);

            ctx.setButtonsEnabled(false);
            ctx.updateUtilityButtons();

            log('=== RTT Connected Successfully ===', 'success');

            stateManager.startPolling();
            startRttDataPolling(attempt);
        } catch (error) {
            if (!attempt.finalizing) {
                log(`RTT connection error: ${error.message}`, 'error');
                await finalizeRtt(attempt, 'RTT connection failed');
            }
        }
    }

    async function disconnectRtt() {
        if (!connection) return;
        await finalizeRtt(connection, 'RTT Disconnected');
    }

    function finalizeRtt(attempt, status) {
        if (attempt.finalizing) return attempt.finalizing;

        stopRttDataPolling();
        stateManager.stopPolling();
        const stage = attempt.connectStage;
        stage?.controller.abort();
        const draining = attempt.dapQueue.close();
        if (attempt.transportAbort.signal.aborted) attempt.dapQueue.abandonActive();
        attempt.finalizing = Promise.resolve().then(async () => {
            terminal?.disable();

            const disposingSession = session ?? attempt.pendingSession;
            session = null;
            attempt.pendingSession = null;
            rttProcessor = null;
            rttHandler = null;
            stateManager.setRttComponents(null, null);
            stateManager.setRttConnected(false);
            stateManager.setDeviceConnected(false);

            try {
                if (stage) {
                    try {
                        await withTimeout(stage.settled, CONNECT_STAGE_DRAIN_TIMEOUT_MS, 'RTT connect stage drain');
                    } catch (error) {
                        attempt.transportAbort.abort(error);
                        log(attempt.resumeTarget ? `${error.message}; target resume was skipped` : error.message, 'warning');
                    }
                }
                if (attempt.resumeTarget && !attempt.transportAbort.signal.aborted) {
                    try {
                        await attempt.resumeTarget();
                    } catch (error) {
                        log(`RTT resume during cleanup failed: ${error.message}`, 'warning');
                    }
                }
                if (draining && !attempt.transportAbort.signal.aborted) {
                    try {
                        await withTimeout(draining, DAP_DISCONNECT_TIMEOUT_MS, 'RTT operation drain');
                    } catch (error) {
                        attempt.transportAbort.abort(error);
                        attempt.dapQueue.abandonActive();
                        log(error.message, 'warning');
                    }
                }
                await disposingSession.dispose();
            } finally {
                operationLock.release('RTT', attempt.lease);
                connection = null;
                ctx.updateStatus(status, false, false);
                ctx.setButtonsEnabled(true);
                ctx.updateUtilityButtons();
            }
        });
        ctx.updateUtilityButtons();
        return attempt.finalizing;
    }

    function handleHealthFailure() {
        if (connection) return finalizeRtt(connection, 'RTT connection lost');
    }

    /**
     * Handle a physical USB disconnect event. If the unplugged device belongs
     * to the active RTT session, tear the session down immediately instead of
     * waiting for the state polling to notice.
     * @param {USBDevice} usbDevice - Device from the 'disconnect' event
     */
    async function handleUsbDisconnect(usbDevice) {
        if (!(session ?? connection?.pendingSession)?.ownsDevice(usbDevice)) {
            return;
        }
        log('USB device disconnected', 'warning');
        await finalizeRtt(connection, 'RTT Disconnected');
    }

    // -------------------------------------------------------------------------
    // Data polling
    // -------------------------------------------------------------------------

    function startRttDataPolling(attempt) {
        if (rttDataAbortController || !rttHandler?.hasUpChannel()) {
            return;
        }

        rttDataAbortController = new AbortController();

        const signal = rttDataAbortController.signal;
        const decoder = new TextDecoder('utf-8', { fatal: false });
        const handler = rttHandler;
        const generation = attempt.streamGeneration;
        const isCurrentStream = () => connection === attempt && !attempt.transportAbort.signal.aborted
            && attempt.streamGeneration === generation;
        let backoff = 0;
        let lastError = null;

        function waitForPoll(ms) {
            return new Promise(resolve => {
                const timer = setTimeout(done, ms);
                signal.addEventListener('abort', done, { once: true });

                function done() {
                    clearTimeout(timer);
                    signal.removeEventListener('abort', done);
                    resolve();
                }
            });
        }

        async function pollLoop() {
            try {
                while (!signal.aborted) {
                    try {
                        if (handler && stateManager.getState().isRttConnected) {
                            const data = await attempt.dapQueue.runDapOp(() => signal.aborted ? null : handler.read(0),
                                { drainResult: true });
                            if (data === null || !isCurrentStream()) return;
                            const text = decoder.decode(data, { stream: true });
                            if (text) terminal?.write(text, 'output');

                            if (signal.aborted) return;
                            const bufInfo = handler.getBufferInfo(0, true);
                            if (terminal && bufInfo) {
                                terminal.updateBufferInfo(bufInfo);
                            }
                            backoff = 0;
                            lastError = null;
                        }
                    } catch (error) {
                        if (signal.aborted) return;
                        if (error.message !== lastError) {
                            log(`RTT data polling error: ${error.message}`, 'warning');
                            lastError = error.message;
                        }
                        backoff = Math.min(MAX_POLL_BACKOFF_MS, 2 * (backoff || Math.max(50, rttPollingInterval)));
                    }

                    await waitForPoll(Math.max(rttPollingInterval, backoff));
                }
            } finally {
                if (isCurrentStream()) {
                    const text = decoder.decode();
                    if (text) terminal?.write(text, 'output');
                }
            }
        }

        pollLoop();
    }

    function stopRttDataPolling() {
        if (rttDataAbortController) {
            rttDataAbortController.abort();
            rttDataAbortController = null;
        }
    }

    // -------------------------------------------------------------------------
    // Utility operations (all require an active RTT connection)
    // -------------------------------------------------------------------------

    /**
     * Wrap an RTT-backed utility operation with the shared connection guard
     * and error handling
     * @param {string} name - Operation name used in error logs
     * @param {function} fn - Async function receiving the RTT processor
     * @param {function} [readInputs] - Synchronously validate and snapshot form inputs
     * @returns {function} Event-handler-compatible async function
     */
    function withRttConnection(name, fn, readInputs) {
        return async () => {
            const processor = rttProcessor;
            const queue = connection?.dapQueue;
            if (!stateManager.getState().isRttConnected || !processor || !queue) {
                log('No RTT connection', 'error');
                return;
            }
            try {
                const inputs = readInputs?.();
                if (readInputs && !inputs) return;
                await queue.runDapOp(signal => fn(processor, (...args) => {
                    if (!signal.aborted) log(...args);
                }, signal, inputs));
            } catch (error) {
                if (!queue.signal.aborted) log(`${name} failed: ${error.message}`, 'error');
            }
        };
    }

    function resetAndRescan(name, method) {
        const reset = withRttConnection(name, async (processor, log, signal) => {
            const attempt = connection;
            const handler = rttHandler;
            attempt.streamGeneration++;
            stopRttDataPolling();
            terminal?.enable(false);
            terminal?.updateBufferInfo(null);
            log(`Performing ${name.toLowerCase()}...`, 'info');
            try {
                await processor[method]();
                await sleep(RTT_RESET_SETTLE_MS);
                signal.throwIfAborted();
                if (await handler.init({ signal, onScanWarning: warnScan }) < 0) {
                    throw new Error('RTT control block not found after reset');
                }
                signal.throwIfAborted();
                terminal?.enable(handler.hasDownChannel());
                startRttDataPolling(attempt);
                log(`${name} completed; RTT reinitialized`, 'success');
            } catch (error) {
                if (!signal.aborted) {
                    log(`${name} failed: ${error.message}`, 'error');
                    finalizeRtt(attempt, 'RTT disconnected after reset failure')
                        .catch(cleanupError => log(`RTT cleanup failed: ${cleanupError.message}`, 'error'));
                }
            }
        });
        return async () => {
            const attempt = connection;
            if (!stateManager.getState().isRttConnected || !attempt || attempt.finalizing) return reset();
            if (attempt.resetting) return;
            attempt.resetting = true;
            ctx.updateUtilityButtons();
            try {
                await reset();
            } finally {
                attempt.resetting = false;
                if (connection === attempt) ctx.updateUtilityButtons();
            }
        };
    }

    const performSoftReset = resetAndRescan('Soft reset', 'softReset');
    const performHardReset = resetAndRescan('Hard reset', 'reset');

    const readDeviceInfo = withRttConnection('Read device info', async (processor, log, signal) => {
        log('Reading device information...', 'info');

        const infoTypes = [
            { name: 'Vendor ID', request: 0x01 },
            { name: 'Product ID', request: 0x02 },
            { name: 'Serial Number', request: 0x03 },
            { name: 'Firmware Version', request: 0x04 },
            { name: 'Target Device Vendor', request: 0x05 },
            { name: 'Target Device Name', request: 0x06 },
            { name: 'Capabilities', request: 0xF0 },
            { name: 'Packet Count', request: 0xFE },
            { name: 'Packet Size', request: 0xFF }
        ];

        for (const info of infoTypes) {
            signal.throwIfAborted();
            try {
                const result = await processor.dapInfo(info.request);
                log(`${info.name}: ${result}`, 'info');
            } catch (_) {
                log(`${info.name}: Not available`, 'warning');
            }
        }

        log('Device information read completed', 'success');
    });

    const performHalt = withRttConnection('Halt', async (processor, log) => {
        log('Halting CPU...', 'info');
        await processor.halt();
        log('CPU halted', 'success');
    });

    const performResume = withRttConnection('Resume', async (processor, log) => {
        log('Resuming CPU...', 'info');
        await processor.resume();
        log('CPU resumed', 'success');
    });

    const getCoreState = withRttConnection('Get core state', async (processor, log) => {
        log('Reading core state...', 'info');
        const coreState = await processor.getState();
        const stateNames = ['RESET', 'LOCKUP', 'SLEEPING', 'DEBUG', 'RUNNING'];
        log(`Core state: ${stateNames[coreState]}`, 'success');
    });

    function readMemoryInputs() {
        const lengthText = dom.memReadLength.value;
        const length = Number(lengthText);
        if (!/^\d+$/.test(lengthText) || length < 1 || length > MAX_MEMORY_ACCESS_LENGTH) {
            log('Invalid length (must be 1-4096)', 'error');
            return;
        }
        const address = parseMemoryAccess(dom.memReadAddress.value, length);
        return { address, length };
    }

    const readMemory = withRttConnection('Read memory', async (processor, log, _signal, { address, length }) => {
        log(`Reading memory at 0x${address.toString(16)} (${length} bytes)...`, 'info');
        const data = await processor.readBytes(address, length);

        for (let offset = 0; offset < data.length; offset += 16) {
            const hex = Array.from(data.subarray(offset, offset + 16), byte =>
                byte.toString(16).padStart(2, '0').toUpperCase()).join(' ');
            const lineAddress = (address + offset).toString(16).padStart(8, '0').toUpperCase();
            log(`0x${lineAddress}: ${hex}`, 'success');
        }
    }, readMemoryInputs);

    function writeMemoryInputs() {
        const dataStr = dom.memWriteData.value.trim();

        if (!dataStr) {
            log('No data specified', 'error');
            return;
        }

        // Parse hex data (space-separated)
        const tokens = dataStr.split(/\s+/);
        if (tokens.length > MAX_MEMORY_ACCESS_LENGTH) {
            log('Invalid length (must be 1-4096)', 'error');
            return;
        }
        if (tokens.some(token => !/^(?:0x)?[0-9a-f]{1,2}$/i.test(token))) {
            log('Invalid hex data', 'error');
            return;
        }
        const hexBytes = tokens.map(token => parseInt(token, 16));
        const address = parseMemoryAccess(dom.memWriteAddress.value, hexBytes.length);
        return { address, hexBytes };
    }

    const writeMemory = withRttConnection('Write memory', async (processor, report, signal, { address, hexBytes }) => {
        report(`Writing ${hexBytes.length} bytes to 0x${address.toString(16)}...`, 'info');

        let confirmed = 0;
        const reportInterrupted = () => log(
            `Memory write interrupted: ${confirmed}/${hexBytes.length} bytes confirmed written; last transfer status is uncertain.`,
            'warning'
        );
        signal.addEventListener('abort', reportInterrupted, { once: true });
        try {
            for (const byte of hexBytes) {
                signal.throwIfAborted();
                await processor.writeMem8(address + confirmed, byte);
                signal.throwIfAborted();
                confirmed++;
            }
        } catch (error) {
            if (!signal.aborted) reportInterrupted();
            throw error;
        } finally {
            signal.removeEventListener('abort', reportInterrupted);
        }

        report('Memory write completed', 'success');
    }, writeMemoryInputs);

    function readSwjPinInputs() {
        const output = dom.swjPinOutput.value;
        const select = dom.swjPinSelect.value;
        const wait = dom.swjPinWait.value;
        const hexByte = /^(?:0x)?[0-9a-f]+$/i;
        const pinOutput = parseInt(output, 16);
        const pinSelect = parseInt(select, 16);
        const pinWait = Number(wait);

        if (!hexByte.test(output) || pinOutput > 0xFF ||
            !hexByte.test(select) || pinSelect > 0xFF ||
            !/^\d+$/.test(wait) || pinWait > 3_000_000) {
            log('Invalid pin values', 'error');
            return;
        }
        return { pinOutput, pinSelect, pinWait };
    }

    const controlSwjPins = withRttConnection('Control SWJ pins', async (processor, log, _signal, { pinOutput, pinSelect, pinWait }) => {
        log(`Controlling SWJ pins (output: 0x${pinOutput.toString(16)}, select: 0x${pinSelect.toString(16)}, wait: ${pinWait}μs)...`, 'info');

        const result = await processor.swjPins(pinOutput, pinSelect, pinWait);
        log(`Pin state after control: 0x${result.toString(16)}`, 'success');
    }, readSwjPinInputs);

    function readSwjClockInput() {
        const value = dom.swjClock.value;
        const clock = Number(value);

        if (!/^\d+$/.test(value) || clock < 1 || clock > 0xFFFFFFFF) {
            log('Invalid clock frequency', 'error');
            return;
        }
        return { clock };
    }

    const setSwjClock = withRttConnection('Set SWJ clock', async (processor, log, _signal, { clock }) => {
        log(`Setting SWJ clock to ${clock} Hz...`, 'info');
        await processor.swjClock(clock);
        log('SWJ clock set completed', 'success');
    }, readSwjClockInput);

    return {
        initTerminal,
        connectRtt,
        disconnectRtt,
        handleHealthFailure,
        handleUsbDisconnect,
        isTransitioning: () => connection !== null && (!session || !!connection.finalizing),
        canCancelConnect: () => !!connection?.canCancel && !session && !connection.finalizing,
        isResetting: () => !!connection?.resetting,
        hasProcessor: () => rttProcessor !== null,
        performSoftReset,
        performHardReset,
        readDeviceInfo,
        performHalt,
        performResume,
        getCoreState,
        readMemory,
        writeMemory,
        controlSwjPins,
        setSwjClock
    };
}
