import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFlashController } from '../public/js/app/flash-controller.js';
import { operationLock } from '../public/js/app/operation-lock.js';
import { NordicHandler } from '../public/js/platform/nordic-handler.js';
import { log } from '../public/js/ui/logger.js';
import { updateStepProgress } from '../public/js/ui/step-progress.js';
import { sleep } from '../public/js/core/async-utils.js';
import { DAP_DISCONNECT_TIMEOUT_MS, DAP_RECONNECT_DELAY_MS } from '../public/js/core/constants.js';

vi.mock('../public/js/ui/logger.js', () => ({ log: vi.fn(), clearLog: vi.fn() }));
vi.mock('../public/js/ui/step-progress.js', () => ({
    initStepProgress: vi.fn(),
    activateStep: vi.fn(),
    updateStepProgress: vi.fn(),
    completeStep: vi.fn(),
    failStep: vi.fn(),
    resetStepProgress: vi.fn(),
    scheduleStepReset: vi.fn(),
    cancelScheduledStepReset: vi.fn(),
    isStepProgressVisible: vi.fn().mockReturnValue(false)
}));

const target = JSON.parse(readFileSync(new URL('../public/targets/nordic/nrf54/nrf54l15.json', import.meta.url), 'utf8'));

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('Flash preflight', () => {
    it('stays in the connecting phase when the probe fails to open', async () => {
        const handler = { validateFirmware: vi.fn(), recover: vi.fn() };
        const started = Promise.withResolvers();
        const opening = Promise.withResolvers();
        const adi = { connect: vi.fn(() => { started.resolve(); return opening.promise; }), disconnect: vi.fn() };
        vi.stubGlobal('navigator', { usb: {
            requestDevice: vi.fn().mockResolvedValue({ productName: 'CMSIS-DAP Test' })
        } });
        vi.stubGlobal('DAPjs', { WebUSB: class {}, ADI: class { constructor() { return adi; } } });
        const ctx = {
            dom: { verifyCheckbox: { checked: false } },
            targetManager: { createHandler: () => handler, getUsbFilters: () => [{ vendorId: 1 }], hasCapability: () => true },
            stateManager: {
                stopPolling: vi.fn(), setRttConnected: vi.fn(), setDeviceConnected: vi.fn(), setRttComponents: vi.fn()
            },
            getSelectDeviceOptions: () => ({}),
            getParsedFirmware: () => ({ startAddress: 0, size: 4, data: new Uint8Array(4) }),
            setButtonsEnabled: vi.fn(),
            updateStatus: vi.fn()
        };
        const running = createFlashController(ctx).runFlash();
        await started.promise;
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('Selected: CMSIS-DAP Test', false, true, 'Connecting');
        opening.reject(new DOMException('Probe busy', 'NetworkError'));
        await running;
        expect(log).toHaveBeenCalledWith(expect.stringContaining('Close other tools using the probe'), 'error');
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('Operation failed', false, false);
        expect(ctx.updateStatus.mock.calls.some(args => args.includes('Mass Erasing'))).toBe(false);
        expect(handler.recover).not.toHaveBeenCalled();
    });

    it.each([
        [0x0017D000, 1, 'outside target flash'],
        [0x0017CFFC, 5, 'including word padding'],
        [1, 4, 'word-aligned'],
        [0, 0, 'no data']
    ])('rejects start %i and length %i before the USB chooser or mass erase', async (startAddress, size, message) => {
        const handler = new NordicHandler(target, vi.fn());
        const recover = vi.spyOn(handler, 'recover');
        const ctx = {
            dom: { verifyCheckbox: { checked: false } },
            targetManager: {
                createHandler: () => handler,
                getUsbFilters: vi.fn(),
                hasCapability: () => true
            },
            stateManager: {
                stopPolling: vi.fn(), setRttConnected: vi.fn(), setDeviceConnected: vi.fn(), setRttComponents: vi.fn()
            },
            getParsedFirmware: () => ({ startAddress, size, data: new Uint8Array(size) }),
            setButtonsEnabled: vi.fn(),
            updateStatus: vi.fn()
        };

        await createFlashController(ctx).runFlash();

        expect(log).toHaveBeenCalledWith(expect.stringContaining(message), 'error');
        expect(ctx.targetManager.getUsbFilters).not.toHaveBeenCalled();
        expect(recover).not.toHaveBeenCalled();
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('Operation failed', false, false);
        expect(ctx.setButtonsEnabled).toHaveBeenLastCalledWith(true);
        expect(operationLock.isAnyLocked()).toBe(false);
    });

    it('accepts a final partial word whose padding ends at the flash boundary', () => {
        const handler = new NordicHandler(target, vi.fn());
        expect(() => handler.validateFirmware(new Uint8Array(1), 0x0017CFFC)).not.toThrow();
    });

    it('rejects padding that crosses a declared flash boundary even when the data fits', () => {
        const handler = new NordicHandler({ ...target, flash: { address: 0, size: 7 } }, vi.fn());
        expect(() => handler.validateFirmware(new Uint8Array(3), 4)).toThrow(/outside target flash/);
    });
});

describe('Post-connect operation watchdog', () => {
    it.each(['erase', 'erase polling', 'write', 'verify', 'progressing write'])('handles %s according to inactivity', async phase => {
        vi.useFakeTimers();
        const erasing = phase === 'erase' || phase === 'erase polling';
        const held = Promise.withResolvers();
        const closing = Promise.withResolvers();
        const wire = { open: vi.fn(), close: vi.fn(() => closing.promise), write: vi.fn() };
        class ADI {
            constructor(transport) { this.transport = transport; }
            connect() { return this.transport.open(); }
            disconnect() {}
        }
        vi.stubGlobal('navigator', { usb: { requestDevice: vi.fn().mockResolvedValue({ productName: 'CMSIS-DAP Test' }) } });
        vi.stubGlobal('DAPjs', { WebUSB: function () { return wire; }, ADI });
        const wait = vi.fn(async (dap, progress) => {
            if (phase === 'erase polling') {
                for (let percent = 1; percent <= 7; percent++) {
                    await sleep(100);
                    progress(percent);
                }
            }
            await held.promise;
            await dap.transport.write('late');
        });
        const handler = {
            validateFirmware: vi.fn(),
            recover: erasing ? wait : vi.fn(dap => dap),
            createFreshDap: async transport => new ADI(transport),
            flash: phase === 'write' ? wait : vi.fn(async (_dap, _data, _addr, progress) => {
                if (phase !== 'progressing write') return;
                for (const percent of [25, 50, 75, 100]) {
                    await sleep(250);
                    progress(percent);
                }
            }),
            verify: phase === 'progressing write' ? vi.fn(() => ({ success: true })) : wait,
            reset: vi.fn()
        };
        const ctx = {
            dom: { verifyCheckbox: { checked: true } },
            targetManager: { createHandler: () => handler, getUsbFilters: () => [{ vendorId: 1 }], hasCapability: () => true },
            stateManager: {
                stopPolling: vi.fn(), setRttConnected: vi.fn(), setDeviceConnected: vi.fn(), setRttComponents: vi.fn()
            },
            getSelectDeviceOptions: () => ({}),
            getParsedFirmware: () => ({ startAddress: 0, size: 4, data: new Uint8Array(4) }),
            setButtonsEnabled: vi.fn(),
            updateStatus: vi.fn()
        };
        log.mockClear();
        const inactivityTimeoutMs = 750;
        const controller = createFlashController(ctx, { inactivityTimeoutMs });
        const running = erasing ? controller.runRecover() : controller.runFlash();
        if (phase === 'progressing write') {
            closing.resolve();
            await vi.advanceTimersByTimeAsync(2 * DAP_RECONNECT_DELAY_MS + 1000);
            await running;
            expect(handler.verify).toHaveBeenCalledOnce();
            expect(handler.reset).toHaveBeenCalledOnce();
            expect(ctx.updateStatus).toHaveBeenLastCalledWith('Operation completed (disconnected)', false, false);
            expect(operationLock.isAnyLocked()).toBe(false);
            return;
        }

        await vi.advanceTimersByTimeAsync(inactivityTimeoutMs +
            (phase === 'verify' ? 2 * DAP_RECONNECT_DELAY_MS : 0));
        expect(ctx.updateStatus).toHaveBeenCalledWith('Connected: CMSIS-DAP Test', true, true, 'Mass Erasing');
        if (phase === 'erase polling') expect(updateStepProgress).toHaveBeenLastCalledWith(1, 7, undefined);
        expect(wait).toHaveBeenCalledOnce();
        expect(wire.close).toHaveBeenCalledOnce();
        expect(operationLock.isAnyLocked()).toBe(true);
        expect(ctx.setButtonsEnabled).toHaveBeenLastCalledWith(false);
        expect(log).toHaveBeenCalledWith(expect.stringContaining('timed out'), 'error');
        expect(log.mock.calls.some(([message]) => message.includes('state may be indeterminate'))).toBe(phase !== 'verify');

        closing.resolve();
        await running;
        expect(operationLock.isAnyLocked()).toBe(false);
        expect(ctx.setButtonsEnabled).toHaveBeenLastCalledWith(true);
        held.resolve();
        await expect(wait.mock.results[0].value).rejects.toThrow('timed out');
        expect(wire.write).not.toHaveBeenCalled();
        expect(handler.reset).not.toHaveBeenCalled();
    });
});

describe('Nordic CTRL-AP reset pulse cleanup', () => {
    it.each([
        ['watchdog during recovery reset', false, false],
        ['cancellation during final reset', true, false],
        ['unresponsive reset release', true, true]
    ])('keeps reset release ahead of USB close: %s', async (_label, finalReset, hungRelease) => {
        vi.useFakeTimers();
        log.mockClear();
        const release = Promise.withResolvers();
        const events = [];
        const wire = {
            open: vi.fn(),
            close: vi.fn(() => events.push('close')),
            write: vi.fn(async value => {
                events.push(value === 2 ? 'assert' : 'release');
                if (value === 0) await release.promise;
            })
        };
        class ADI {
            constructor(transport) {
                this.transport = transport;
                this.proxy = { transfer: async ([{ port, register, value }]) => {
                    if (port && register === 0 && value !== undefined) {
                        await transport.write(value);
                    }
                } };
            }
            connect() { return this.transport.open(); }
            disconnect() { return this.transport.close(); }
            reset = vi.fn();
        }
        vi.stubGlobal('navigator', { usb: { requestDevice: vi.fn().mockResolvedValue({ productName: 'CMSIS-DAP Test' }) } });
        vi.stubGlobal('DAPjs', { WebUSB: function () { return wire; }, ADI });
        const handler = new NordicHandler(target, log);
        vi.spyOn(handler, '_attemptEraseAll').mockResolvedValue(true);
        if (finalReset) vi.spyOn(handler, 'recover').mockImplementation(async dap => dap);
        const ctx = {
            targetManager: { createHandler: () => handler, getUsbFilters: () => [{ vendorId: 1 }] },
            stateManager: {
                stopPolling: vi.fn(), setRttConnected: vi.fn(), setDeviceConnected: vi.fn(), setRttComponents: vi.fn()
            },
            getSelectDeviceOptions: () => ({}),
            setButtonsEnabled: vi.fn(),
            updateStatus: vi.fn()
        };
        const controller = createFlashController(ctx, { inactivityTimeoutMs: 25 });
        const running = controller.runRecover();
        if (finalReset) {
            await vi.advanceTimersByTimeAsync(0);
            expect(events).toEqual(['assert']);
            controller.cancelActiveOperation('Cancelled');
            await vi.advanceTimersByTimeAsync(10);
        } else {
            await vi.advanceTimersByTimeAsync(25);
        }
        expect(events).toEqual(['assert', 'release']);
        expect(operationLock.isAnyLocked()).toBe(true);
        expect(ctx.setButtonsEnabled).toHaveBeenLastCalledWith(false);
        if (hungRelease) {
            await vi.advanceTimersByTimeAsync(DAP_DISCONNECT_TIMEOUT_MS);
            expect(log).toHaveBeenCalledWith(expect.stringContaining('Could not confirm target reset release'), 'warning');
        } else {
            release.resolve();
        }
        await running;
        expect(events).toEqual(['assert', 'release', 'close']);
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('Operation failed', false, false);
        expect(ctx.setButtonsEnabled).toHaveBeenLastCalledWith(true);
        expect(operationLock.isAnyLocked()).toBe(false);
        release.resolve();
    });
});

describe('USB disconnect during an operation', () => {
    it.each(['runFlash', 'runRecover'])('cancels %s before its pending transfer settles', async operation => {
        const device = { productName: 'CMSIS-DAP Test' };
        const usb = { requestDevice: vi.fn().mockResolvedValue(device) };
        const pending = Promise.withResolvers();
        const started = Promise.withResolvers();
        const wire = {
            open: vi.fn(),
            close: vi.fn(),
            write: vi.fn(),
            read: vi.fn(() => { started.resolve(); return pending.promise; })
        };
        class ADI {
            constructor(transport) { this.transport = transport; }
            connect() { return this.transport.open(); }
            disconnect() { return this.transport.close(); }
        }
        const phase = vi.fn(async (dap, ...args) => {
            const progress = operation === 'runRecover' ? args[0] : args.at(-1);
            await dap.transport.write('in flight');
            await dap.transport.read();
            progress(100);
            await dap.transport.write('must not be sent');
            return dap;
        });
        vi.stubGlobal('navigator', { usb });
        vi.stubGlobal('DAPjs', { WebUSB: function () { return wire; }, ADI });
        const handler = {
            validateFirmware: vi.fn(),
            recover: operation === 'runRecover' ? phase : vi.fn(dap => dap),
            createFreshDap: async transport => new ADI(transport),
            flash: operation === 'runFlash' ? phase : vi.fn(),
            reset: vi.fn()
        };
        const ctx = {
            dom: { verifyCheckbox: { checked: false } },
            targetManager: { createHandler: () => handler, getUsbFilters: () => [{ vendorId: 1 }] },
            stateManager: {
                stopPolling: vi.fn(), setRttConnected: vi.fn(), setDeviceConnected: vi.fn(), setRttComponents: vi.fn()
            },
            getSelectDeviceOptions: () => ({}),
            getParsedFirmware: () => ({ startAddress: 0, size: 4, data: new Uint8Array(4) }),
            setButtonsEnabled: vi.fn(),
            updateStatus: vi.fn()
        };
        const controller = createFlashController(ctx);
        const running = controller[operation]();
        await started.promise;
        controller.handleUsbDisconnect({});
        expect(operationLock.isAnyLocked()).toBe(true);
        const closes = wire.close.mock.calls.length;
        controller.handleUsbDisconnect(device);
        controller.handleUsbDisconnect(device);
        await running;
        expect(operationLock.isAnyLocked()).toBe(false);
        expect(ctx.setButtonsEnabled).toHaveBeenLastCalledWith(true);
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('Operation failed', false, false);
        expect(wire.close).toHaveBeenCalledTimes(closes + 1);

        pending.resolve(new DataView(new ArrayBuffer(3)));
        await expect(phase.mock.results[0].value).rejects.toThrow('USB device disconnected');
        expect(wire.write).toHaveBeenCalledExactlyOnceWith('in flight');
        expect(handler.reset).not.toHaveBeenCalled();
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('Operation failed', false, false);
    });
});
