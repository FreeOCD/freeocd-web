import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { log } from '../public/js/ui/logger.js';
import { publicFetch } from './helpers.js';

vi.mock('../public/js/ui/logger.js', () => ({ log: vi.fn(), initLogger: vi.fn() }));
vi.mock('../public/js/ui/step-progress.js', () => ({ initStepProgressUI: vi.fn(), renderStepPreview: vi.fn() }));

class Element extends EventTarget {
    disabled = true;
    value = '';
    files = [];
    classList = {
        add: vi.fn(),
        remove: vi.fn(),
        toggle: vi.fn(),
        contains: vi.fn(() => false)
    };
    focus() {}
    setAttribute() {}
    appendChild() {}
    querySelector() { return new Element(); }
}

async function start(fetcher = publicFetch, stored = new Map()) {
    const elements = new Map();
    const get = id => {
        if (!elements.has(id)) elements.set(id, new Element());
        return elements.get(id);
    };
    const document = Object.assign(new EventTarget(), {
        getElementById: get,
        querySelector: get,
        createElement: () => new Element()
    });
    get('hexFile').parentElement = new Element();
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('navigator', { usb: new EventTarget() });
    vi.stubGlobal('localStorage', {
        getItem: key => stored.get(key) ?? null,
        setItem: (key, value) => stored.set(key, value),
        removeItem: key => stored.delete(key)
    });
    vi.stubGlobal('fetch', vi.fn(fetcher));
    vi.stubGlobal('FileReader', class {
        readAsText(file) { this.onload({ target: { result: file.content } }); }
    });
    await import('../public/js/main.js');
    return get;
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
    vi.clearAllMocks();
    vi.restoreAllMocks();
});

describe('Application startup and firmware selection', () => {
    it('populates targets while a probe filter fetch is pending and preserves the opt-in guard after timeout', async () => {
        vi.useFakeTimers();
        let probeSignal;
        const stored = new Map([['freeocd_skip_probe_check', 'true']]);
        const get = await start((url, { signal }) => {
            if (!url.endsWith('/probe-filters.json')) return publicFetch(url);
            probeSignal = signal;
            return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
        }, stored);
        await vi.waitFor(() => expect(get('targetSelect').disabled).toBe(false));
        expect(probeSignal.aborted).toBe(false);
        get('targetSelect').value = 'nordic/nrf54/nrf54l15';
        get('targetSelect').dispatchEvent(new Event('change'));
        await vi.advanceTimersByTimeAsync(0);
        expect(get('rttConnectBtn').disabled).toBe(true);
        expect(get('btnRecover').disabled).toBe(true);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(probeSignal.aborted).toBe(true);
        expect(get('probeFiltersWarning').classList.remove).toHaveBeenCalledWith('hidden');
        expect(get('rttConnectBtn').disabled).toBe(true);

        get('skipProbeCheckCheckbox').checked = true;
        get('skipProbeCheckCheckbox').dispatchEvent(new Event('change'));
        expect(get('rttConnectBtn').disabled).toBe(false);
        expect(get('btnRecover').disabled).toBe(false);
        expect(stored.has('freeocd_skip_available_probe_filters')).toBe(false);
        vi.resetModules();
        const reloaded = await start(publicFetch, stored);
        await vi.waitFor(() => expect(reloaded('rttConnectBtn').disabled).toBe(false));
        expect(reloaded('skipProbeCheckCheckbox').checked).toBe(false);
        reloaded('skipProbeCheckCheckbox').checked = true;
        reloaded('skipProbeCheckCheckbox').dispatchEvent(new Event('change'));
        expect(stored.get('freeocd_skip_available_probe_filters')).toBe('true');
    });

    it.each([
        [['recover'], [false, true, false]],
        [['rtt'], [false, false, true]],
        [['flash'], [true, false, false]],
        [['flash', 'recover', 'verify', 'rtt'], [true, true, true]]
    ])('renders controls for %j', async (capabilities, [flash, recover, rtt]) => {
        const id = 'nordic/nrf54/nrf54l15';
        const get = await start(async url => {
            const response = await publicFetch(url);
            if (!url.endsWith(`/${id}.json`)) return response;
            return Response.json({ ...await response.json(), capabilities });
        });
        await vi.waitFor(() => expect(get('targetSelect').disabled).toBe(false));
        get('targetSelect').value = id;
        get('targetSelect').dispatchEvent(new Event('change'));
        await vi.waitFor(() => {
            expect(get('flasherSection').classList.toggle).toHaveBeenLastCalledWith('hidden', !flash && !recover);
            expect(get('btnFlash').classList.toggle).toHaveBeenLastCalledWith('hidden', !flash);
            expect(get('btnRecover').classList.toggle).toHaveBeenLastCalledWith('hidden', !recover);
            expect(get('rttSection').classList.toggle).toHaveBeenLastCalledWith('hidden', !rtt);
            expect(get('btnRecover').disabled).toBe(!recover);
        });
    });

    it('marks status and log with separate announcement behavior and honors reduced motion', () => {
        const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
        expect(html).toContain('id="deviceStatus" role="status" aria-live="polite"');
        expect(html).toContain('id="log" role="log" aria-live="off"');
        expect(html.indexOf('id="skipProbeCheckRow"')).toBeLessThan(html.indexOf('id="flasherSection"'));
        expect(html.indexOf('id="unknownProbeWarning"')).toBeLessThan(html.indexOf('id="flasherSection"'));
        const css = readFileSync(new URL('../public/css/style.css', import.meta.url), 'utf8');
        expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*animation: none[^}]*transition: none/);
    });

    it('exposes the page landmarks after disclaimer consent', async () => {
        const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
        expect(html).toMatch(/<header id="appHeader" inert>/);
        expect(html).toMatch(/<main class="main-content" id="mainContent" inert>/);
        expect(html).toMatch(/<footer id="appFooter" inert>/);
        const get = await start();
        const focus = vi.spyOn(get('appTitle'), 'focus');
        get('btnAgree').dispatchEvent(new Event('click'));
        for (const id of ['appHeader', 'mainContent', 'appFooter']) expect(get(id).inert).toBe(false);
        expect(focus).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(get('targetSelect').disabled).toBe(false));
    });

    it.each(['resolves', 'rejects'])('keeps a newer selection when the older request %s late', async outcome => {
        const a = 'nordic/mock/a';
        const b = 'nordic/mock/b';
        const base = JSON.parse(readFileSync(new URL('../public/targets/nordic/nrf54/nrf54l15.json', import.meta.url), 'utf8'));
        const targetA = { ...base, id: a, name: 'A', capabilities: ['recover'] };
        const targetB = { ...base, id: b, name: 'B', capabilities: ['rtt'] };
        const held = Promise.withResolvers();
        let secondRequest = false;
        const stored = new Map();
        const { TargetManager } = await import('../public/js/platform/target-manager.js');
        const load = TargetManager.prototype.loadTarget;
        const selection = vi.spyOn(TargetManager.prototype, 'loadTarget').mockImplementation(function (...args) {
            this._targetDefCache.delete(args[0]);
            return load.apply(this, args);
        });
        const get = await start(async url => {
            if (url.endsWith('/index.json')) return Response.json({ targets: [a, b] });
            if (url.endsWith('/a.json')) return secondRequest ? held.promise : Response.json(targetA);
            if (url.endsWith('/b.json')) return Response.json(targetB);
            return publicFetch(url);
        }, stored);
        await vi.waitFor(() => expect(get('targetSelect').disabled).toBe(false));
        const select = id => {
            get('targetSelect').value = id;
            get('targetSelect').dispatchEvent(new Event('change'));
        };
        secondRequest = true;
        select(a);
        expect(get('rttConnectBtn').disabled).toBe(true);
        select(b);
        await vi.waitFor(() => expect(stored.get('freeocd_last_target')).toBe(b));
        const requestA = selection.mock.results[0].value;
        if (outcome === 'rejects') {
            held.resolve(new Response('', { status: 404 }));
            await expect(requestA).rejects.toThrow(/404/);
        } else {
            held.resolve(Response.json(targetA));
            await expect(requestA).resolves.toEqual(targetA);
        }
        expect(selection.mock.contexts[0].currentTarget).toEqual(targetB);
        expect(get('targetSelect').value).toBe(b);
        expect(stored.get('freeocd_last_target')).toBe(b);
        expect(get('btnRecover').disabled).toBe(true);
        expect(get('rttConnectBtn').disabled).toBe(false);
        expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/Target loaded: A|Failed to load target:/), expect.anything());
    });

    it('does not open a chooser for a target with a malformed flash controller', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const id = 'nordic/nrf54/nrf54l15';
        const get = await start(async url => {
            const response = await publicFetch(url);
            if (!url.endsWith(`/${id}.json`)) return response;
            const def = await response.json();
            return Response.json({ ...def, flashController: { ...def.flashController, base: 'garbage' } });
        });
        await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('Skipped 1 target'), 'warning'));
        navigator.usb.requestDevice = vi.fn();
        get('targetSelect').value = id;
        get('targetSelect').dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('flashController.base'), 'error'));
        for (const id of ['btnFlash', 'btnRecover', 'rttConnectBtn']) {
            expect(get(id).disabled).toBe(true);
            get(id).dispatchEvent(new Event('click'));
        }
        expect(navigator.usb.requestDevice).not.toHaveBeenCalled();
    });

    it('loads a single dropped HEX, but leaves it unchanged for empty or multiple-file drops', async () => {
        const get = await start();
        await vi.waitFor(() => expect(get('hexFile').disabled).toBe(false));
        const drop = files => {
            const event = new Event('drop', { cancelable: true });
            event.dataTransfer = { files };
            get('hexFile').parentElement.dispatchEvent(event);
            return event.defaultPrevented;
        };
        const valid = { name: 'first.hex', size: 28, content: ':0100000001FE\n:00000001FF' };
        expect(drop([valid])).toBe(true);
        await vi.waitFor(() => expect(get('fileName').textContent).toBe('first.hex'));
        const hash = get('fileHash').textContent;
        expect(drop([])).toBe(false);
        expect(drop([valid, { ...valid, name: 'second.hex' }])).toBe(true);
        expect(log).toHaveBeenCalledWith(expect.stringContaining('firmware was left unchanged'), 'warning');
        expect(get('fileName').textContent).toBe('first.hex');
        expect(get('fileHash').textContent).toBe(hash);
    });
});
