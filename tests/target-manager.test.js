import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { TargetManager } from '../public/js/platform/target-manager.js';
import { publicFetch } from './helpers.js';

const index = JSON.parse(await readFile(new URL('../public/targets/index.json', import.meta.url), 'utf8'));
const id = index.targets[0];
const definition = JSON.parse(await readFile(new URL(`../public/targets/${id}.json`, import.meta.url), 'utf8'));

beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(publicFetch));
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('TargetManager with the shipped targets', () => {
    it('loads every target listed in index.json', async () => {
        const manager = new TargetManager();
        const { targets, failedIds } = await manager.loadTargetIndex('targets');
        expect(failedIds).toEqual([]);
        expect(targets.map((t) => t.id)).toEqual(index.targets);
        for (const target of targets) {
            expect(target.platform).toBeTypeOf('string');
            expect(target.capabilities.length).toBeGreaterThan(0);
        }
    });

    it.each(index.targets)('creates a platform handler for %s from the cache', async (id) => {
        const manager = new TargetManager();
        await manager.loadTargetIndex('targets');
        const calls = fetch.mock.calls.length;
        const def = await manager.loadTarget(id, 'targets');
        expect(fetch.mock.calls.length).toBe(calls);
        expect(def.id).toBe(id);
        expect(manager.createHandler(() => {})).toBeTruthy();
        expect(manager.getCapabilities()).toEqual(def.capabilities);
        for (const capability of def.capabilities) {
            expect(manager.hasCapability(capability)).toBe(true);
        }
        expect(manager.hasCapability('no-such-capability')).toBe(false);
    });
});

describe('TargetManager error handling', () => {
    it.each(['index.json', `${index.targets[0]}.json`])('aborts a stalled body for %s', async stalledPath => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        let stalledSignal;
        fetch.mockImplementation(async (url, { signal }) => {
            if (url !== `targets/${stalledPath}`) return Response.json(index);
            stalledSignal = signal;
            return {
                ok: true,
                json: () => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
            };
        });
        const loading = new TargetManager().loadTargetIndex('targets', 25);
        const result = stalledPath === 'index.json'
            ? expect(loading).rejects.toThrow('Request timed out after 25 ms')
            : expect(loading).resolves.toEqual({ targets: [], failedIds: [index.targets[0]] });
        await vi.advanceTimersByTimeAsync(25);
        await result;
        expect(stalledSignal.aborted).toBe(true);
    });

    it('skips invalid, duplicate and missing targets', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const real = index.targets[0];
        fetch.mockImplementation(async (url) => (url === 'targets/index.json'
            ? Response.json({ targets: [real, real, '', 7, 'nordic/none/missing'] })
            : publicFetch(url)));
        const { targets, failedIds } = await new TargetManager().loadTargetIndex('targets');
        expect(targets.map((t) => t.id)).toEqual([real]);
        expect(failedIds).toEqual(['nordic/none/missing']);
    });

    it('throws when the index cannot be loaded', async () => {
        await expect(new TargetManager().loadTargetIndex('nowhere')).rejects.toThrow(/404/);
    });

    it('rejects unknown platforms and missing targets', async () => {
        const manager = new TargetManager();
        expect(() => manager.createHandler(() => {})).toThrow(/No target loaded/);
        expect(manager.getCapabilities()).toEqual(['flash']);
        fetch.mockImplementation(async () => Response.json({ ...definition, platform: 'unknown' }));
        await expect(manager.loadTarget(id)).rejects.toThrow(/platform.*supported/);
        expect(() => manager.createHandler(() => {})).toThrow(/No target loaded/);
        fetch.mockImplementation(async () => new Response('', { status: 404 }));
        await expect(manager.loadTarget('y')).rejects.toThrow(/Failed to load target y: 404/);
    });

    it.each([
        [{ capabilities: 'rtt' }, 'capabilities'],
        [{ capabilities: [] }, 'capabilities'],
        [{ flash: { address: 0, size: 2 ** 32 } }, 'flash.size'],
        [{ flashController: { type: 'unknown' } }, 'Unsupported flash controller type'],
        [{ flashController: { ...definition.flashController, base: 'garbage' } }, 'flashController.base'],
        [{ flashController: { type: 'nvmc', base: '0xFFFFFC00' } }, 'registers.config.offset'],
        [{ flashController: { ...definition.flashController, registers: {} } }, 'registers.ready.offset']
    ])('does not list, cache, or select an invalid definition (%j)', async (patch, error) => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        fetch.mockImplementation(async url => (url.endsWith('index.json') ? Response.json(index)
            : Response.json({ ...definition, ...patch })));
        const manager = new TargetManager();
        expect(await manager.loadTargetIndex()).toEqual({ targets: [], failedIds: [id] });
        await expect(manager.loadTarget(id)).rejects.toThrow(error);
        expect(manager.currentTarget).toBe(null);
        expect(fetch.mock.calls.filter(([url]) => url.endsWith(`/${id}.json`))).toHaveLength(2);
    });
});
