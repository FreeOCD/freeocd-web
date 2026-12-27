// Flash / Recover controller.
// Both operations share the same orchestration (lock, connect,
// mass erase, reset, cleanup); runOperation() implements it once and the
// flash-specific middle steps are injected as a callback.

import { sleep, withTimeout } from '../core/async-utils.js';
import { DAP_CONNECT_TIMEOUT_MS, DAP_DISCONNECT_TIMEOUT_MS, DAP_RECONNECT_DELAY_MS } from '../core/constants.js';
import { log, clearLog } from '../ui/logger.js';
import {
    initStepProgress,
    activateStep,
    updateStepProgress,
    completeStep,
    failStep,
    resetStepProgress,
    scheduleStepReset,
    cancelScheduledStepReset,
    isStepProgressVisible
} from '../ui/step-progress.js';
import { operationLock } from './operation-lock.js';
import { ConnectionSession } from './connection-session.js';
import { formatWebUsbError } from '../transport/webusb-transport.js';

// Step definitions for each operation mode
export const FLASH_STEPS_VERIFY = ['🔌 Connect', '🗑️ Mass Erase', '📤 Flash', '✅ Verify', '🔄 Reset'];
export const FLASH_STEPS_NO_VERIFY = ['🔌 Connect', '🗑️ Mass Erase', '📤 Flash', '🔄 Reset'];
const RECOVER_STEPS = ['🔌 Connect', '🗑️ Mass Erase', '🔄 Reset'];

/**
 * Create the flash/recover controller
 * @param {object} ctx - Dependencies injected by main.js:
 *   - dom {object} - DOM references (verifyCheckbox)
 *   - targetManager {TargetManager}
 *   - stateManager {StateManager}
 *   - getSelectDeviceOptions {function}
 *   - getParsedFirmware {function}
 *   - updateStatus {function}
 *   - setButtonsEnabled {function}
 * @returns {object} Flash/Recover controller
 */
export function createFlashController(ctx, { inactivityTimeoutMs = 30_000 } = {}) {
    const { targetManager, stateManager } = ctx;
    let activeOperation;

    function handleUsbDisconnect(usbDevice) {
        if (activeOperation?.session.ownsDevice(usbDevice)) {
            cancelActiveOperation('USB device disconnected');
        }
    }

    function cancelActiveOperation(reason) {
        activeOperation?.controller.abort(new Error(reason));
    }

    /**
     * Shared runner for Flash and Recover.
     *
     * Sequence: acquire lock -> connect -> mass erase ->
     * [middle steps] -> reset -> disconnect -> cleanup.
     * @param {object} config - Operation configuration
     * @param {string} config.type - 'FLASH' or 'RECOVER' (lock type)
     * @param {string} config.title - Log banner title
     * @param {Array<string>} config.steps - Step names for the progress UI
     * @param {object} [config.firmware] - Parsed firmware to validate before connecting
     * @param {function} [config.middle] - Optional async callback executed
     *   between mass erase and reset. Receives ({ handler, dap, session,
     *   stepper, untilDisconnected }) and must return the DAP instance to use for the remaining
     *   steps (it may create a fresh one).
     */
    async function runOperation({ type, title, steps, firmware, middle }) {
        const lease = operationLock.tryAcquire(type);
        if (!lease) {
            log(`Cannot start ${title}: ${operationLock.getCurrentLock()} operation is in progress`, 'warning');
            return;
        }

        // If step progress is already visible, clear it immediately
        if (isStepProgressVisible()) {
            log('Clearing previous operation progress...', 'info');
            cancelScheduledStepReset();
            resetStepProgress();
        }

        // Stop StateManager polling during the operation
        stateManager.stopPolling();

        clearLog();
        ctx.setButtonsEnabled(false);

        initStepProgress(steps);

        const controller = new AbortController();
        const { signal } = controller;
        const transportAbort = new AbortController();
        const session = new ConnectionSession(transportAbort.signal);
        let resetPulse = null;
        signal.addEventListener('abort', () => {
            if (!resetPulse) transportAbort.abort(signal.reason);
        }, { once: true });
        const resetOptions = {
            signal,
            async runResetPulse(run) {
                signal.throwIfAborted();
                resetPulse = Promise.resolve().then(() => {
                    signal.throwIfAborted();
                    return run();
                });
                try {
                    await resetPulse;
                } finally {
                    resetPulse = null;
                    if (signal.aborted) transportAbort.abort(signal.reason);
                }
                signal.throwIfAborted();
            }
        };
        activeOperation = { controller, session };
        const untilDisconnected = async (run) => {
            signal.throwIfAborted();
            let onAbort;
            const disconnected = new Promise((_, reject) => {
                onAbort = () => reject(signal.reason);
                signal.addEventListener('abort', onAbort, { once: true });
            });
            try {
                const result = await Promise.race([disconnected, Promise.resolve().then(() => {
                    signal.throwIfAborted();
                    return run();
                })]);
                signal.throwIfAborted();
                return result;
            } finally {
                signal.removeEventListener('abort', onAbort);
            }
        };
        let dap;
        let stepIdx = 0;
        let operationTimer;
        let watchdogEnabled = false;
        let previousProgress = 0;
        let modifyingFirmware = false;

        function refreshWatchdog() {
            if (!watchdogEnabled || signal.aborted) return;
            clearTimeout(operationTimer);
            operationTimer = setTimeout(() => {
                controller.abort(new Error(`${title} timed out after ${inactivityTimeoutMs} ms without progress`));
                if (modifyingFirmware) {
                    log('Device state may be indeterminate after a timeout during erase or write. Run Flash or Recover again.', 'warning');
                }
            }, inactivityTimeoutMs);
        }

        const reportProgress = (p, text) => {
            if (!signal.aborted) updateStepProgress(stepIdx, p, text);
        };
        // Small helper so step bookkeeping cannot drift between operations
        const stepper = {
            begin() {
                previousProgress = 0;
                refreshWatchdog();
                activateStep(stepIdx);
            },
            done() { completeStep(stepIdx); stepIdx++; },
            progress(p, text) {
                if (signal.aborted) return;
                if (p > previousProgress) refreshWatchdog();
                previousProgress = p;
                reportProgress(p, text);
            }
        };

        try {
            // Step: Connect
            stepper.begin();
            log(`=== ${title} Operation ===`, 'info');

            const handler = targetManager.createHandler((...args) => {
                if (!signal.aborted) log(...args);
            });
            if (firmware) {
                handler.validateFirmware(firmware.data, firmware.startAddress);
            }

            ctx.updateStatus('Selecting device...', false, true, 'Connecting');
            await untilDisconnected(() => session.open(targetManager.getUsbFilters(), ctx.getSelectDeviceOptions()));

            const deviceName = session.getDeviceName();
            log(`Device selected: ${deviceName}`, 'success');
            ctx.updateStatus(`Selected: ${deviceName}`, false, true, 'Connecting');

            dap = session.track(new DAPjs.ADI(session.getTransport()));
            try {
                await untilDisconnected(() => withTimeout(dap.connect(), DAP_CONNECT_TIMEOUT_MS, 'DAP connect'));
            } catch (error) {
                throw formatWebUsbError(error, 'connection');
            }
            log('DAP connected', 'success');
            stepper.done();

            watchdogEnabled = true;

            // Step: Mass Erase
            stepper.begin();
            modifyingFirmware = true;
            ctx.updateStatus(`Connected: ${deviceName}`, true, true, 'Mass Erasing');
            dap = await untilDisconnected(() => handler.recover(dap, reportProgress, resetOptions));
            modifyingFirmware = false;
            stepper.done();

            // Middle steps (Flash / Verify)
            if (middle) {
                dap = await middle({ handler, dap, session, stepper, untilDisconnected,
                    setModifyingFirmware: value => { modifyingFirmware = value; } });
            }

            // Step: Reset
            stepper.begin();
            await untilDisconnected(() => handler.reset(dap, resetOptions));
            stepper.done();
            clearTimeout(operationTimer);

            log('Disconnecting...', 'info');
            await session.dispose();
            signal.throwIfAborted();
            ctx.updateStatus('Operation completed (disconnected)', false, false);
            log(`=== ${title} Completed Successfully ===`, 'success');

        } catch (error) {
            log(`Error: ${error.message}`, 'error');
            failStep(stepIdx);
            ctx.updateStatus('Operation failed', false, false);
        } finally {
            clearTimeout(operationTimer);
            if (signal.aborted && resetPulse) {
                try {
                    await withTimeout(resetPulse, DAP_DISCONNECT_TIMEOUT_MS, 'CTRL-AP reset release');
                } catch (error) {
                    log(`Could not confirm target reset release before closing USB: ${error.message}`, 'warning');
                }
                transportAbort.abort(signal.reason);
            }
            await session.dispose();

            activeOperation = null;
            operationLock.release(type, lease);
            ctx.setButtonsEnabled(true);

            // Ensure StateManager is properly cleaned up
            stateManager.setRttConnected(false);
            stateManager.setDeviceConnected(false);
            stateManager.setRttComponents(null, null);
            stateManager.stopPolling();

            scheduleStepReset();
        }
    }

    async function runFlash() {
        const parsedFirmware = ctx.getParsedFirmware();
        if (!parsedFirmware) {
            log('Please select a firmware file first', 'warning');
            return;
        }

        const verify = ctx.dom.verifyCheckbox.checked && targetManager.hasCapability('verify');
        const steps = verify ? [...FLASH_STEPS_VERIFY] : [...FLASH_STEPS_NO_VERIFY];

        await runOperation({
            type: 'FLASH',
            title: 'Flash',
            steps,
            firmware: parsedFirmware,
            middle: async ({ handler, dap, session, stepper, untilDisconnected, setModifyingFirmware }) => {
                log(`Firmware: ${parsedFirmware.size} bytes at 0x${parsedFirmware.startAddress.toString(16)}`, 'info');

                // Step: Flash
                stepper.begin();
                log('Creating fresh DAP connection for flashing...', 'info');
                const transport = session.getTransport();
                await untilDisconnected(() => dap.disconnect());
                session.untrack(dap);
                await untilDisconnected(() => sleep(DAP_RECONNECT_DELAY_MS));
                const flashDap = session.track(await untilDisconnected(() => handler.createFreshDap(transport)));
                await untilDisconnected(() => sleep(DAP_RECONNECT_DELAY_MS));

                setModifyingFirmware(true);
                await untilDisconnected(() => handler.flash(flashDap, parsedFirmware.data, parsedFirmware.startAddress,
                    (p) => stepper.progress(p, `Flashing: ${Math.round(p)}%`)));
                setModifyingFirmware(false);
                stepper.done();

                // Step: Verify (optional)
                if (verify) {
                    stepper.begin();
                    const result = await untilDisconnected(() => handler.verify(flashDap, parsedFirmware.data, parsedFirmware.startAddress,
                        (p) => stepper.progress(p, `Verifying: ${Math.round(p)}%`)));
                    if (!result.success) {
                        throw new Error(`Verification failed: ${result.mismatches} mismatches`);
                    }
                    stepper.done();
                }

                return flashDap;
            }
        });
    }

    async function runRecover() {
        await runOperation({
            type: 'RECOVER',
            title: 'Recover',
            steps: [...RECOVER_STEPS]
        });
    }

    return { runFlash, runRecover, handleUsbDisconnect, cancelActiveOperation };
}
