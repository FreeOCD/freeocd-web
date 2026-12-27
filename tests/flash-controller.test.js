import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createFlashController } from '../public/js/app/flash-controller.js';
import { operationLock } from '../public/js/app/operation-lock.js';
import { NordicHandler } from '../public/js/platform/nordic-handler.js';
import { log } from '../public/js/ui/logger.js';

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

describe('Flash preflight', () => {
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
