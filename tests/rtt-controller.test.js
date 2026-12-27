import { afterEach, describe, expect, it, vi } from 'vitest';
import { operationLock } from '../public/js/app/operation-lock.js';
import { createRttController } from '../public/js/app/rtt-controller.js';
import { StateManager } from '../public/js/core/state-manager.js';
import { log } from '../public/js/ui/logger.js';

const { init, disable, enable } = vi.hoisted(() => ({ init: vi.fn(), disable: vi.fn(), enable: vi.fn() }));
const { initRtt, read, getBufferInfo, write } = vi.hoisted(() => ({
    initRtt: vi.fn().mockResolvedValue(1),
    read: vi.fn().mockResolvedValue(new Uint8Array()),
    getBufferInfo: vi.fn(),
    write: vi.fn()
}));

vi.mock('../public/js/ui/logger.js', () => ({ log: vi.fn() }));

vi.mock('../public/js/core/rtt-handler.js', () => ({
    RTTHandler: class {
        init = initRtt;
        read = read;
        getBufferInfo = getBufferInfo;
    }
}));

vi.mock('../public/js/core/terminal.js', () => ({
    Terminal: class {
        init = init;
        disable = disable;
        enable = enable;
        write = write;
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
        readBytes: vi.fn().mockResolvedValue(Uint8Array.of(1)),
        writeMem8: vi.fn(),
        getState: vi.fn().mockResolvedValue(4)
    };
    vi.stubGlobal('DAPjs', { WebUSB: class {}, CortexM: class { constructor() { return processor; } } });
    const stateManager = new StateManager();
    const ctx = {
        dom: { rttScanStart: { value: '' }, rttScanRange: { value: '' }, rttPollingInterval: { value: '50' } },
        targetManager: { getUsbFilters: () => [{ vendorId: 0x0D28 }] },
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
    it('normalizes untrusted polling values again at connect time', async () => {
        const { controller, ctx } = setup(vi.fn().mockResolvedValue(device));
        ctx.dom.rttPollingInterval.value = '-1';
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        read.mockClear();
        await vi.advanceTimersByTimeAsync(30);
        expect(read).toHaveBeenCalledTimes(3);
        await controller.disconnectRtt();
    });

    it('never dispatches invalid or overflowing memory requests', async () => {
        const { controller, ctx, processor } = setup(vi.fn().mockResolvedValue(device));
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;

        ctx.dom.memReadLength = { value: '2' };
        ctx.dom.memWriteData = { value: '01 02' };
        for (const value of ['', '20000000junk', '-1', '100000000', 'ffffffff']) {
            ctx.dom.memReadAddress = ctx.dom.memWriteAddress = { value };
            await controller.readMemory();
            await controller.writeMemory();
        }
        ctx.dom.memReadAddress.value = 'ffffffff';
        ctx.dom.memReadLength.value = '0';
        await controller.readMemory();
        ctx.dom.memWriteData.value = '';
        await controller.writeMemory();
        expect(processor.readBytes).not.toHaveBeenCalled();
        expect(processor.writeMem8).not.toHaveBeenCalled();

        ctx.dom.memReadLength.value = '1';
        ctx.dom.memWriteData.value = '01';
        await controller.readMemory();
        await controller.writeMemory();
        expect(processor.readBytes).toHaveBeenCalledExactlyOnceWith(0xFFFFFFFF, 1);
        expect(processor.writeMem8).toHaveBeenCalledExactlyOnceWith(0xFFFFFFFF, 1);
        await controller.disconnectRtt();
    });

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

    it.each([false, true])('resumes before disconnect on init failure (resume fails: %s)', async resumeFails => {
        initRtt.mockRejectedValueOnce(new Error('Invalid RTT descriptor'));
        const { controller, ctx, processor } = setup(vi.fn().mockResolvedValue(device));
        if (resumeFails) processor.resume.mockRejectedValueOnce(new Error('Probe stopped responding'));
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;

        expect(processor.halt).toHaveBeenCalledBefore(initRtt);
        expect(initRtt).toHaveBeenCalledBefore(processor.resume);
        expect(processor.resume).toHaveBeenCalledOnce();
        expect(processor.resume).toHaveBeenCalledBefore(processor.disconnect);
        expect(log).toHaveBeenCalledWith('RTT connection error: Invalid RTT descriptor', 'error');
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('RTT connection failed', false, false);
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

    it('renders bytes already read when disconnect interrupts an in-flight poll', async () => {
        const { promise, resolve } = Promise.withResolvers();
        read.mockReturnValueOnce(promise);
        const { controller } = setup(vi.fn().mockResolvedValue(device));
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        expect(read).toHaveBeenCalledExactlyOnceWith(0);

        await controller.disconnectRtt();
        expect(operationLock.isAnyLocked()).toBe(false);
        expect(write).not.toHaveBeenCalled();

        resolve(new TextEncoder().encode('last RTT bytes'));
        await promise;
        expect(write).toHaveBeenCalledExactlyOnceWith('last RTT bytes', 'output');
        expect(getBufferInfo).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1000);
        expect(read).toHaveBeenCalledTimes(1);
    });

    it('decodes UTF-8 split across polls and flushes an incomplete sequence on disconnect', async () => {
        read.mockResolvedValueOnce(Uint8Array.of(0xe2))
            .mockResolvedValueOnce(Uint8Array.of(0x82, 0xac, 0xe2));
        const { controller } = setup(vi.fn().mockResolvedValue(device));
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        expect(write).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(50);
        expect(write).toHaveBeenCalledExactlyOnceWith('€', 'output');
        await controller.disconnectRtt();
        expect(write.mock.calls).toEqual([['€', 'output'], ['�', 'output']]);
    });

    it('backs off and suppresses consecutive duplicate errors until a successful read', async () => {
        const error = new Error('temporary read failure');
        read.mockRejectedValueOnce(error).mockRejectedValueOnce(error)
            .mockResolvedValueOnce(new Uint8Array()).mockRejectedValueOnce(error);
        const { controller } = setup(vi.fn().mockResolvedValue(device));
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        const warnings = () => log.mock.calls.filter(([message]) => message.startsWith('RTT data polling error:'));
        expect(read).toHaveBeenCalledTimes(1);
        expect(warnings()).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(99);
        expect(read).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(read).toHaveBeenCalledTimes(2);
        expect(warnings()).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(199);
        expect(read).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(read).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(50);
        expect(read).toHaveBeenCalledTimes(4);
        expect(warnings()).toHaveLength(2);
        await controller.disconnectRtt();
    });

    it.each([false, true])('resumes before cancelling a halted scan (resume fails: %s)', async resumeFails => {
        const scan = Promise.withResolvers();
        const resume = Promise.withResolvers();
        initRtt.mockReturnValueOnce(scan.promise);
        const { controller, ctx, processor } = setup(vi.fn().mockResolvedValue(device));
        processor.resume.mockReturnValueOnce(resume.promise);
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        expect(initRtt).toHaveBeenCalledOnce();

        const disconnecting = controller.disconnectRtt();
        await vi.advanceTimersByTimeAsync(0);
        expect(processor.resume).toHaveBeenCalledOnce();
        expect(processor.disconnect).not.toHaveBeenCalled();
        expect(operationLock.isAnyLocked()).toBe(true);
        if (resumeFails) resume.reject(new Error('Probe stopped responding'));
        else resume.resolve();
        await disconnecting;
        expect(processor.resume).toHaveBeenCalledBefore(processor.disconnect);
        expect(processor.disconnect).toHaveBeenCalledOnce();
        expect(operationLock.isAnyLocked()).toBe(false);

        scan.resolve(1);
        await connecting;
        expect(processor.resume).toHaveBeenCalledOnce();
        expect(enable).not.toHaveBeenCalled();
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('RTT Disconnected', false, false);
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
