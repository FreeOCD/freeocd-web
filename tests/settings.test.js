import { afterEach, expect, it, vi } from 'vitest';
import {
    bindCollapsible, bindPersistedSettings, normalizeRttPollingInterval, normalizeRttScanRange, normalizeRttScanStart
} from '../public/js/ui/settings.js';

afterEach(() => vi.unstubAllGlobals());

it.each(['', '-1', '0', 'NaN', '1.5', '999999999'])('replaces invalid RTT polling interval %j with the default', value => {
    expect(normalizeRttPollingInterval(value)).toBe('10');
});

it('preserves interval boundaries and valid scan addresses, including zero', () => {
    expect(normalizeRttPollingInterval('1')).toBe('1');
    expect(normalizeRttPollingInterval('1000')).toBe('1000');
    expect(normalizeRttScanStart('0x0')).toBe('0');
    expect(normalizeRttScanRange('0xFFFF')).toBe('ffff');
    expect(normalizeRttScanStart('-1')).toBe('20000000');
    expect(normalizeRttScanRange('100000000')).toBe('10000');
});

it('normalizes stored and changed settings before applying them', () => {
    const storage = { getItem: vi.fn().mockReturnValue('NaN'), setItem: vi.fn() };
    vi.stubGlobal('localStorage', storage);
    const element = new EventTarget();
    bindPersistedSettings([{ element, key: 'interval', kind: 'value', normalize: normalizeRttPollingInterval }]);
    expect(element.value).toBe('10');
    element.value = '1001';
    element.dispatchEvent(new Event('change'));
    expect(element.value).toBe('10');
    expect(storage.setItem).toHaveBeenCalledExactlyOnceWith('interval', '10');
});

it.each([null, 'false', 'true'])('keeps expanded state, visibility and storage in sync from %j', stored => {
    const storage = { getItem: vi.fn().mockReturnValue(stored), setItem: vi.fn() };
    vi.stubGlobal('localStorage', storage);
    const toggle = new EventTarget();
    let collapsed = true;
    toggle.classList = {
        contains: () => collapsed,
        toggle: (_name, value) => { collapsed = value; }
    };
    toggle.setAttribute = vi.fn();
    const content = { classList: { toggle: vi.fn() } };
    const startsExpanded = stored === 'false';

    bindCollapsible(toggle, content, 'panel');
    expect(content.classList.toggle).toHaveBeenLastCalledWith('collapsed', !startsExpanded);
    expect(toggle.setAttribute).toHaveBeenLastCalledWith('aria-expanded', String(startsExpanded));
    toggle.dispatchEvent(new Event('click'));
    expect(content.classList.toggle).toHaveBeenLastCalledWith('collapsed', startsExpanded);
    expect(toggle.setAttribute).toHaveBeenLastCalledWith('aria-expanded', String(!startsExpanded));
    expect(storage.setItem).toHaveBeenCalledExactlyOnceWith('panel', String(startsExpanded));
});
