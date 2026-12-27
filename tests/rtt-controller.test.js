import { afterEach, describe, expect, it, vi } from 'vitest';
import { operationLock } from '../public/js/app/operation-lock.js';
import { createRttController } from '../public/js/app/rtt-controller.js';
import { StateManager } from '../public/js/core/state-manager.js';
import { DAP_DISCONNECT_TIMEOUT_MS, RTT_RESET_SETTLE_MS } from '../public/js/core/constants.js';
import { log } from '../public/js/ui/logger.js';

const { init, disable, enable } = vi.hoisted(() => ({ init: vi.fn(), disable: vi.fn(), enable: vi.fn() }));
const { hasUpChannel, hasDownChannel } = vi.hoisted(() => ({
    hasUpChannel: vi.fn(() => true),
    hasDownChannel: vi.fn(() => true)
}));
const { terminalOptions, send } = vi.hoisted(() => ({ terminalOptions: vi.fn(), send: vi.fn() }));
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
        write = send;
        getBufferInfo = getBufferInfo;
        hasUpChannel = hasUpChannel;
        hasDownChannel = hasDownChannel;
    }
}));

vi.mock('../public/js/core/terminal.js', () => ({
    Terminal: class {
        constructor(_element, options) { terminalOptions(options); }
        init = init;
        disable = disable;
        enable = enable;
        write = write;
        focus = vi.fn();
        updateBufferInfo = vi.fn();
    }
}));

function setup(requestDevice, options) {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { usb: { requestDevice } });
    const processor = {
        connect: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined),
        softReset: vi.fn().mockResolvedValue(undefined),
        halt: vi.fn().mockResolvedValue(undefined),
        resume: vi.fn().mockResolvedValue(undefined),
        readBytes: vi.fn().mockResolvedValue(Uint8Array.of(1)),
        reset: vi.fn(),
        writeMem8: vi.fn(),
        getState: vi.fn().mockResolvedValue(4)
    };
    const close = vi.fn();
    vi.stubGlobal('DAPjs', { WebUSB: class { close = close; }, CortexM: class { constructor() { return processor; } } });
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
    const controller = createRttController(ctx, options);
    stateManager.setCallbacks({ onCleanup: controller.handleHealthFailure });
    controller.initTerminal();
    return { controller, ctx, processor, close };
}

const device = { productName: 'CMSIS-DAP mock probe' };

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

describe('RTT lifecycle', () => {
    it('reports an actionable probe connection error', async () => {
        const { controller, ctx, processor } = setup(vi.fn().mockResolvedValue(device));
        processor.connect.mockRejectedValueOnce(new DOMException('Probe busy', 'InvalidStateError'));
        await controller.connectRtt();
        expect(log).toHaveBeenCalledWith(expect.stringContaining('The probe is not ready'), 'error');
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('RTT connection failed', false, false);
        expect(processor.softReset).not.toHaveBeenCalled();
    });

    it.each([0, 1, 2])('reports the result of an initial RTT scan with %i read failures', async failedReads => {
        const { RTTHandler } = await vi.importActual('../public/js/core/rtt-handler.js');
        const { controller, ctx, processor } = setup(vi.fn().mockResolvedValue(device));
        processor.readBlock = vi.fn().mockResolvedValue(new Uint32Array(1024));
        for (let i = 0; i < failedReads; i++) processor.readBlock.mockRejectedValueOnce(new Error('DAP read rejected'));
        initRtt.mockImplementationOnce(options => new RTTHandler(processor, { scanRange: 0x1000 }).init(options));
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(RTT_RESET_SETTLE_MS);
        await connecting;
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('RTT connection failed', false, false);
        expect(processor.resume).toHaveBeenCalledOnce();
        expect(log).toHaveBeenCalledWith(expect.stringContaining(failedReads === 2
            ? 'RTT scan memory read failed for all 2 windows'
            : 'RTT control block not found'), 'error');
        if (failedReads === 1) {
            expect(log).toHaveBeenCalledWith('RTT scan could not read 1 of 2 windows. First error: DAP read rejected', 'warning');
        } else {
            expect(log).not.toHaveBeenCalledWith(expect.stringContaining('RTT scan could not read'), 'warning');
        }
    });

    it.each(['reset', 'scan'])('times out the initial %s, cleans up, and ignores its result after reconnect', async stage => {
        const pending = Promise.withResolvers();
        const { controller, ctx, processor, close } = setup(vi.fn().mockResolvedValue(device), { connectStageTimeoutMs: 25 });
        globalThis.DAPjs.WebUSB = class { open() {} close = close; };
        globalThis.DAPjs.CortexM = class {
            constructor(transport) {
                processor.connect.mockImplementation(() => transport.open());
                return processor;
            }
        };
        if (stage === 'reset') processor.softReset.mockReturnValueOnce(pending.promise);
        else initRtt.mockReturnValueOnce(pending.promise);

        const first = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(stage === 'scan' ? RTT_RESET_SETTLE_MS : 0);
        expect(controller.canCancelConnect()).toBe(true);
        await vi.advanceTimersByTimeAsync(25);
        if (stage === 'scan') expect(initRtt.mock.calls[0][0].signal.aborted).toBe(true);
        expect(close).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(250);
        await first;
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('RTT connection failed', false, false);
        expect(log).toHaveBeenCalledWith(expect.stringContaining('timed out after 25 ms'), 'error');
        expect(close).toHaveBeenCalledOnce();
        expect(operationLock.isAnyLocked()).toBe(false);
        if (stage === 'scan') {
            expect(processor.resume).not.toHaveBeenCalled();
            expect(log).toHaveBeenCalledWith(expect.stringContaining('target resume was skipped'), 'warning');
        } else {
            expect(processor.halt).not.toHaveBeenCalled();
            expect(processor.resume).not.toHaveBeenCalled();
        }

        const second = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(RTT_RESET_SETTLE_MS);
        await second;
        pending.resolve(1);
        await vi.advanceTimersByTimeAsync(0);
        expect(ctx.stateManager.getState().isRttConnected).toBe(true);
        expect(enable).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
        await controller.disconnectRtt();
    });

    it.each(['scan cancellation', 'scan timeout', 'reset timeout'])(
        'drains issued traffic without starting another wire command on %s',
        async scenario => {
            const { RTTHandler } = await vi.importActual('../public/js/core/rtt-handler.js');
            const { controller, processor, close } = setup(vi.fn().mockResolvedValue(device), { connectStageTimeoutMs: 25 });
            const reply = Promise.withResolvers();
            const wireWrite = vi.fn().mockResolvedValue(undefined);
            const wireRead = vi.fn(() => reply.promise);
            globalThis.DAPjs.WebUSB = class { open() {} close = close; write = wireWrite; read = wireRead; };
            let transport;
            globalThis.DAPjs.CortexM = class {
                constructor(dapTransport) {
                    transport = dapTransport;
                    processor.connect.mockImplementation(() => transport.open());
                    return processor;
                }
            };
            const scan = scenario.startsWith('scan');
            const multiCommand = async () => {
                await transport.write('first');
                await transport.read();
                await transport.write('second');
                return new Uint32Array(1024);
            };
            if (scan) {
                processor.readBlock = vi.fn(multiCommand);
                initRtt.mockImplementationOnce(options => new RTTHandler(processor).init(options));
            } else {
                processor.softReset.mockImplementationOnce(multiCommand);
            }
            processor.resume.mockImplementationOnce(() => transport.write('resume'));

            const connecting = controller.connectRtt();
            await vi.advanceTimersByTimeAsync(scan ? RTT_RESET_SETTLE_MS : 0);
            expect(wireRead).toHaveBeenCalledOnce();
            const disconnecting = scenario === 'scan cancellation' ? controller.disconnectRtt() : connecting;
            await vi.advanceTimersByTimeAsync(scenario.endsWith('timeout') ? 25 : 0);
            expect(wireWrite.mock.calls).toEqual([['first']]);
            expect(processor.resume).not.toHaveBeenCalled();
            expect(close).not.toHaveBeenCalled();
            if (scan) expect(initRtt.mock.lastCall[0].signal.aborted).toBe(true);

            reply.resolve(new DataView(new ArrayBuffer(0)));
            await disconnecting;
            await connecting;
            expect(wireWrite.mock.calls).toEqual(scan ? [['first'], ['resume']] : [['first']]);
            if (scan) {
                expect(processor.readBlock).toHaveBeenCalledOnce();
                expect(processor.resume).toHaveBeenCalledOnce();
                expect(processor.resume).toHaveBeenCalledBefore(close);
            }
            expect(close).toHaveBeenCalledOnce();
        }
    );

    it('times out a hung poll, drops queued work, and ignores its late result after reconnect', async () => {
        const { controller, ctx, processor, close } = setup(vi.fn().mockResolvedValue(device), { operationTimeoutMs: 25 });
        const pending = Promise.withResolvers();
        const closing = Promise.withResolvers();
        close.mockReturnValueOnce(closing.promise);
        read.mockReturnValueOnce(pending.promise);
        let connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        const reset = controller.performHardReset();
        await vi.advanceTimersByTimeAsync(25);
        await reset;
        expect(close).toHaveBeenCalledOnce();
        expect(processor.disconnect).not.toHaveBeenCalled();
        expect(processor.reset).not.toHaveBeenCalled();
        expect(operationLock.getCurrentLock()).toBe('RTT');
        closing.resolve();
        await controller.disconnectRtt();
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('RTT operation timed out', false, false);
        expect(operationLock.isAnyLocked()).toBe(false);

        connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        pending.resolve(new TextEncoder().encode('stale'));
        await vi.advanceTimersByTimeAsync(0);
        expect(write).not.toHaveBeenCalled();
        expect(ctx.stateManager.getState().isRttConnected).toBe(true);
        await controller.disconnectRtt();
    });

    it.each([[true, false], [false, true]])('uses only available channels (up=%s down=%s)', async (up, down) => {
        const { controller, processor } = setup(vi.fn().mockResolvedValue(device));
        hasUpChannel.mockReturnValue(up);
        hasDownChannel.mockReturnValue(down);
        send.mockResolvedValueOnce(2);
        try {
            const connecting = controller.connectRtt();
            await vi.advanceTimersByTimeAsync(1100);
            await connecting;
            expect(enable).toHaveBeenLastCalledWith(down);
            expect(read.mock.calls.length > 0).toBe(up);
            expect(processor.getState).toHaveBeenCalled();
            await expect(terminalOptions.mock.lastCall[0].onSend('x\n')).resolves.toBe(down);
            expect(send.mock.calls.length > 0).toBe(down);
            if (!down) send.mockReset();
        } finally {
            await controller.disconnectRtt();
            hasUpChannel.mockReturnValue(true);
            hasDownChannel.mockReturnValue(true);
        }
    });

    it.each(['performSoftReset', 'performHardReset'])('gives firmware 1000 ms after %s before rescanning', async method => {
        const { controller } = setup(vi.fn().mockResolvedValue(device));
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        const resetStarted = Date.now();
        initRtt.mockImplementationOnce(async () => {
            if (Date.now() - resetStarted < 750) return -1;
            hasDownChannel.mockReturnValue(false);
            return 1;
        });
        try {
            const resetting = controller[method]();
            await vi.advanceTimersByTimeAsync(0);
            const reads = read.mock.calls.length;
            await vi.advanceTimersByTimeAsync(999);
            expect(read).toHaveBeenCalledTimes(reads);
            expect(initRtt).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(1);
            await resetting;
            expect(initRtt).toHaveBeenCalledTimes(2);
            expect(read.mock.calls.length).toBeGreaterThan(reads);
            expect(enable).toHaveBeenLastCalledWith(false);
        } finally {
            await controller.disconnectRtt();
            hasDownChannel.mockReturnValue(true);
        }
    });

    it('disconnects instead of using old buffers when reset cannot rediscover RTT', async () => {
        const { controller, ctx } = setup(vi.fn().mockResolvedValue(device));
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        initRtt.mockResolvedValueOnce(-1);
        const resetting = controller.performHardReset();
        await vi.advanceTimersByTimeAsync(RTT_RESET_SETTLE_MS);
        await resetting;
        await controller.disconnectRtt();
        expect(ctx.updateStatus).toHaveBeenLastCalledWith('RTT disconnected after reset failure', false, false);
    });

    it('serializes health, poll, memory access, resets, and terminal sends', async () => {
        const { controller, ctx, processor } = setup(vi.fn().mockResolvedValue(device));
        ctx.dom.memReadLength = { value: '4' };
        ctx.dom.memReadAddress = { value: '20000000' };
        const health = Promise.withResolvers();
        let active = 0;
        let maxActive = 0;
        const order = [];
        const track = (name, result) => async () => {
            order.push(name);
            maxActive = Math.max(maxActive, ++active);
            try { return await result; }
            finally { active--; }
        };
        processor.getState.mockImplementationOnce(track('health', health.promise));
        read.mockImplementationOnce(track('poll', Uint8Array.of(65)));
        processor.readBytes.mockImplementationOnce(track('memory', Uint8Array.of(1)));
        send.mockImplementationOnce(track('send', 2));
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        processor.softReset.mockImplementationOnce(track('soft reset'));
        processor.reset.mockImplementationOnce(track('hard reset'));
        const ops = [
            controller.readMemory(),
            controller.performSoftReset(),
            controller.performHardReset(),
            terminalOptions.mock.lastCall[0].onSend('x\n')
        ];
        expect(order).toEqual(['health']);
        expect(controller.isResetting()).toBe(true);
        health.resolve(4);
        await vi.advanceTimersByTimeAsync(2 * RTT_RESET_SETTLE_MS);
        await Promise.all(ops);
        expect(order).toEqual(['health', 'poll', 'memory', 'soft reset', 'send']);
        expect(controller.isResetting()).toBe(false);
        const hardReset = controller.performHardReset();
        await vi.advanceTimersByTimeAsync(RTT_RESET_SETTLE_MS);
        await hardReset;
        expect(order).toEqual(['health', 'poll', 'memory', 'soft reset', 'send', 'hard reset']);
        expect(maxActive).toBe(1);
        await controller.disconnectRtt();
    });

    it('skips an empty download but saves a nonempty RTT log', () => {
        setup(vi.fn());
        const anchor = { click: vi.fn() };
        vi.stubGlobal('document', { createElement: vi.fn().mockReturnValue(anchor) });
        vi.stubGlobal('URL', { createObjectURL: vi.fn().mockReturnValue('blob:log'), revokeObjectURL: vi.fn() });
        const { onSave } = terminalOptions.mock.lastCall[0];
        onSave('');
        expect(anchor.click).not.toHaveBeenCalled();
        expect(URL.createObjectURL).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith('No RTT output to save', 'info');
        onSave('RTT output');
        expect(anchor.click).toHaveBeenCalledOnce();
        expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:log');
    });

    it.each([[2, true], [0, false], [-1, false]])('returns the in-flight send result %i on disconnect', async (written, succeeded) => {
        const { controller } = setup(vi.fn().mockResolvedValue(device));
        const delivery = Promise.withResolvers();
        send.mockReturnValueOnce(delivery.promise);
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        const sending = terminalOptions.mock.lastCall[0].onSend('x\n');
        await vi.advanceTimersByTimeAsync(0);
        expect(send).toHaveBeenCalledExactlyOnceWith(0, Uint8Array.of(120, 10));
        const disconnecting = controller.disconnectRtt();
        delivery.resolve(written);
        await expect(sending).resolves.toBe(succeeded);
        await disconnecting;
    });

    it('only waits for an in-flight send until the disconnect drain deadline', async () => {
        const { controller } = setup(vi.fn().mockResolvedValue(device));
        send.mockReturnValueOnce(new Promise(() => {}));
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        const sending = terminalOptions.mock.lastCall[0].onSend('x\n');
        await vi.advanceTimersByTimeAsync(0);
        expect(send).toHaveBeenCalledOnce();
        const disconnecting = controller.disconnectRtt();
        await vi.advanceTimersByTimeAsync(DAP_DISCONNECT_TIMEOUT_MS);
        await expect(sending).resolves.toBe(false);
        await disconnecting;
    });

    it('cancels queued work and discards an old poll result after reconnect', async () => {
        const { controller, processor } = setup(vi.fn().mockResolvedValue(device));
        const stalled = Promise.withResolvers();
        read.mockReturnValueOnce(stalled.promise);
        let connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        const command = controller.performHardReset();
        const disconnecting = controller.disconnectRtt();
        await command;
        expect(processor.reset).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(DAP_DISCONNECT_TIMEOUT_MS);
        await disconnecting;
        expect(processor.disconnect).not.toHaveBeenCalled();

        connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        stalled.resolve(new TextEncoder().encode('old session'));
        await vi.advanceTimersByTimeAsync(0);
        expect(write).not.toHaveBeenCalled();
        await controller.disconnectRtt();
    });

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

    it('captures and validates debug inputs before queued DAP operations start', async () => {
        const { controller, ctx: { dom }, processor } = setup(vi.fn().mockResolvedValue(device));
        const blockedPoll = Promise.withResolvers();
        read.mockReturnValueOnce(blockedPoll.promise);
        processor.swjPins = vi.fn().mockResolvedValue(0);
        processor.swjClock = vi.fn();
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(1000);
        await connecting;
        const values = {
            memReadAddress: '20000000', memReadLength: '2',
            memWriteAddress: '20000004', memWriteData: 'ab cd',
            swjPinOutput: 'a', swjPinSelect: 'b', swjPinWait: '20', swjClock: '1000000'
        };
        for (const [key, value] of Object.entries(values)) dom[key] = { value };
        const ops = [
            controller.readMemory(), controller.writeMemory(),
            controller.controlSwjPins(), controller.setSwjClock()
        ];
        for (const key of Object.keys(values)) dom[key].value = '';
        await Promise.all([
            controller.readMemory(), controller.writeMemory(),
            controller.controlSwjPins(), controller.setSwjClock()
        ]);
        expect(log).toHaveBeenCalledWith('Invalid length (must be 1-4096)', 'error');
        expect(log).toHaveBeenCalledWith('No data specified', 'error');
        expect(log).toHaveBeenCalledWith('Invalid pin values', 'error');
        expect(log).toHaveBeenCalledWith('Invalid clock frequency', 'error');
        for (const [key, value] of Object.entries(values)) dom[key].value = value;
        dom.memReadAddress.value = '20000008';
        dom.memWriteData.value = 'ff';
        dom.swjClock.value = '2000000';

        blockedPoll.resolve(new Uint8Array());
        await Promise.all(ops);
        expect(processor.readBytes).toHaveBeenCalledExactlyOnceWith(0x20000000, 2);
        expect(processor.writeMem8.mock.calls).toEqual([[0x20000004, 0xab], [0x20000005, 0xcd]]);
        expect(processor.swjPins).toHaveBeenCalledExactlyOnceWith(0xa, 0xb, 20);
        expect(processor.swjClock).toHaveBeenCalledExactlyOnceWith(1000000);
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

    it('accepts only complete in-range SWJ values', async () => {
        const { controller, ctx: { dom }, processor } = setup(vi.fn().mockResolvedValue(device));
        processor.swjPins = vi.fn().mockResolvedValue(0);
        processor.swjClock = vi.fn();
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(RTT_RESET_SETTLE_MS);
        await connecting;
        Object.assign(dom, { swjPinOutput: { value: '0xFF' }, swjPinSelect: { value: '0' },
            swjPinWait: { value: '0' }, swjClock: { value: '1' } });
        for (const field of ['swjPinOutput', 'swjPinSelect', 'swjPinWait']) {
            const original = dom[field].value;
            for (const value of ['', ' ', '-1', '100junk', '1e6', field === 'swjPinWait' ? '3000001' : '100']) {
                dom[field].value = value;
                await controller.controlSwjPins();
            }
            dom[field].value = original;
        }
        for (const value of ['', ' ', '-1', '1e6', '100junk', '4294967296', '0']) {
            dom.swjClock.value = value;
            await controller.setSwjClock();
        }
        expect(processor.swjPins).not.toHaveBeenCalled();
        expect(processor.swjClock).not.toHaveBeenCalled();
        await controller.controlSwjPins();
        dom.swjPinWait.value = '3000000';
        await controller.controlSwjPins();
        expect(processor.swjPins.mock.calls).toEqual([[255, 0, 0], [255, 0, 3000000]]);
        dom.swjClock.value = '1';
        await controller.setSwjClock();
        dom.swjClock.value = '4294967295';
        await controller.setSwjClock();
        expect(processor.swjClock.mock.calls).toEqual([[1], [4294967295]]);
        await controller.disconnectRtt();
    });

    it('outputs all 4096 memory read bytes in address-prefixed rows', async () => {
        const { controller, ctx: { dom }, processor } = setup(vi.fn().mockResolvedValue(device));
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(RTT_RESET_SETTLE_MS);
        await connecting;
        dom.memReadLength = { value: '4096' };
        dom.memReadAddress = { value: 'FFFFF000' };
        processor.readBytes.mockResolvedValue(Uint8Array.from({ length: 4096 }, (_, i) => i));
        await controller.readMemory();
        const rows = log.mock.calls.map(([message]) => message).filter(message => /^0x/.test(message));
        expect(rows).toHaveLength(256);
        expect(rows[0]).toBe('0xFFFFF000: 00 01 02 03 04 05 06 07 08 09 0A 0B 0C 0D 0E 0F');
        expect(rows.at(-1)).toBe('0xFFFFFFF0: F0 F1 F2 F3 F4 F5 F6 F7 F8 F9 FA FB FC FD FE FF');
        await controller.disconnectRtt();
    });

    it.each(['error', 'timeout'])('bounds writes and reports a partial write on %s', async mode => {
        const { controller, ctx: { dom }, processor } = setup(vi.fn().mockResolvedValue(device), { operationTimeoutMs: 25 });
        const connecting = controller.connectRtt();
        await vi.advanceTimersByTimeAsync(RTT_RESET_SETTLE_MS);
        await connecting;
        dom.memWriteAddress = { value: '20000000' };
        dom.memWriteData = { value: 'AB '.repeat(4097) };
        await controller.writeMemory();
        expect(processor.writeMem8).not.toHaveBeenCalled();
        dom.memWriteData.value = 'AB '.repeat(4096);
        const pending = Promise.withResolvers();
        processor.writeMem8.mockResolvedValueOnce();
        if (mode === 'error') processor.writeMem8.mockRejectedValueOnce(new Error('Transfer failed'));
        else processor.writeMem8.mockReturnValueOnce(pending.promise);
        const writing = controller.writeMemory();
        await vi.advanceTimersByTimeAsync(25);
        await writing;
        await controller.disconnectRtt();
        pending.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(processor.writeMem8.mock.calls).toEqual([[0x20000000, 0xAB], [0x20000001, 0xAB]]);
        const warnings = log.mock.calls.filter(([message]) => message.startsWith('Memory write interrupted:'));
        expect(warnings).toEqual([['Memory write interrupted: 1/4096 bytes confirmed written; last transfer status is uncertain.', 'warning']]);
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

        const disconnecting = controller.disconnectRtt();
        expect(write).not.toHaveBeenCalled();

        resolve(new TextEncoder().encode('last RTT bytes'));
        await disconnecting;
        expect(operationLock.isAnyLocked()).toBe(false);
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
        expect(processor.resume).not.toHaveBeenCalled();
        expect(initRtt.mock.lastCall[0].signal.aborted).toBe(true);
        scan.resolve(1);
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
