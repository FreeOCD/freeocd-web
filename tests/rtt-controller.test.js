import { afterEach, describe, expect, it, vi } from 'vitest';
import { operationLock } from '../public/js/app/operation-lock.js';
import { createRttController } from '../public/js/app/rtt-controller.js';
import { StateManager } from '../public/js/core/state-manager.js';

const { init, disable, enable } = vi.hoisted(() => ({ init: vi.fn(), disable: vi.fn(), enable: vi.fn() }));

vi.mock('../public/js/core/rtt-handler.js', () => ({
    RTTHandler: class {
        init = vi.fn().mockResolvedValue(1);
        read = vi.fn().mockResolvedValue(new Uint8Array());
        getBufferInfo = vi.fn();
    }
}));

vi.mock('../public/js/core/terminal.js', () => ({
    Terminal: class {
        init = init;
        disable = disable;
        enable = enable;
        focus = vi.fn();
    }
}));

function setup(requestDevice) {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { usb: { requestDevice } });
    const processor = {
        connect: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined),
        softReset: vi.fn().mockResolvedValue(undefined),
        halt: vi.fn().mockResolvedValue(undefined),
        resume: vi.fn().mockResolvedValue(undefined),
        getState: vi.fn().mockResolvedValue(4)
    };
    vi.stubGlobal('DAPjs', { WebUSB: class {}, CortexM: class { constructor() { return processor; } } });
    const stateManager = new StateManager();
    const ctx = {
        dom: { rttScanStart: { value: '' }, rttScanRange: { value: '' }, rttPollingInterval: { value: '50' } },
        targetManager: { getUsbFilters: () => [] },
        stateManager,
        getSelectDeviceOptions: () => ({}),
        setButtonsEnabled: vi.fn(),
        updateUtilityButtons: vi.fn(),
        updateStatus: vi.fn()
    };
    const controller = createRttController(ctx);
    stateManager.setCallbacks({ onCleanup: controller.handleHealthFailure });
    controller.initTerminal();
    return { controller, ctx, processor };
}

const device = { productName: 'CMSIS-DAP mock probe' };

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

describe('RTT lifecycle', () => {
    it('does nothing when disconnected and no session owns the USB device', async () => {
        const requestDevice = vi.fn();
        const { controller } = setup(requestDevice);
        await controller.handleUsbDisconnect(device);
        await controller.disconnectRtt();
        expect(requestDevice).not.toHaveBeenCalled();
        expect(operationLock.isAnyLocked()).toBe(false);
    });

    it('opens only one chooser while connecting, then releases the lease on refusal', async () => {
        let rejectChooser;
        const requestDevice = vi.fn(() => new Promise((_, reject) => { rejectChooser = reject; }));
        const { controller, ctx } = setup(requestDevice);
        const pending = controller.connectRtt();
        expect(controller.isTransitioning()).toBe(true);
        await controller.connectRtt();
        expect(requestDevice).toHaveBeenCalledTimes(1);
        rejectChooser(new DOMException('Cancelled', 'NotFoundError'));
        await pending;
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('RTT connection failed', false, false);
        expect(ctx.setButtonsEnabled).toHaveBeenLastCalledWith(true);
        expect(operationLock.isAnyLocked()).toBe(false);
    });

    it('fully finalizes a failed health check and makes late disconnects a no-op', async () => {
        const { controller, ctx, processor } = setup(vi.fn().mockResolvedValue(device));
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        expect(ctx.stateManager.getState().isRttConnected).toBe(true);
        expect(enable).toHaveBeenCalledOnce();
        expect(ctx.setButtonsEnabled).toHaveBeenLastCalledWith(false);
        expect(operationLock.getCurrentLock()).toBe('RTT');

        processor.getState.mockRejectedValue(new Error('Probe stopped responding'));
        await vi.advanceTimersByTimeAsync(1000);
        expect(ctx.stateManager.getState()).toEqual({ isRttConnected: false, isDeviceConnected: false });
        expect(disable).toHaveBeenCalledTimes(2);
        expect(processor.disconnect).toHaveBeenCalledOnce();
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('RTT connection lost', false, false);
        expect(ctx.setButtonsEnabled).toHaveBeenLastCalledWith(true);
        expect(operationLock.isAnyLocked()).toBe(false);
        expect(controller.isTransitioning()).toBe(false);

        await controller.handleUsbDisconnect(device);
        expect(processor.disconnect).toHaveBeenCalledOnce();
    });

    it('finalizes an owned unplug during connection without publishing the pending session', async () => {
        const { controller, ctx, processor } = setup(vi.fn().mockResolvedValue(device));
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(0);
        expect(processor.softReset).toHaveBeenCalledOnce();
        await controller.handleUsbDisconnect(device);
        expect(processor.disconnect).toHaveBeenCalledOnce();
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('RTT Disconnected', false, false);
        expect(operationLock.isAnyLocked()).toBe(false);

        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        expect(processor.halt).not.toHaveBeenCalled();
        expect(enable).not.toHaveBeenCalled();
        expect(ctx.stateManager.getState().isRttConnected).toBe(false);
    });
});
