import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearLog, initLogger, log } from '../public/js/ui/logger.js';

let element;

beforeEach(() => {
    const children = [];
    element = {
        children,
        get firstChild() { return children[0]; },
        get textContent() { return children.map(child => child.textContent).join(''); },
        appendChild: child => children.push(child),
        removeChild: child => children.splice(children.indexOf(child), 1),
        replaceChildren: () => { children.length = 0; }
    };
    vi.stubGlobal('document', { createElement: () => ({}) });
    initLogger({ element });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('Operation log limits', () => {
    it('truncates a million-character message to a single bounded entry', () => {
        log('x'.repeat(1_000_000), 'error');
        expect(element.children[0]).toMatchObject({ className: 'log-error' });
        expect(element.textContent).toHaveLength(8192);
        expect(element.textContent).toMatch(/…\n$/);
    });

    it('removes oldest entries by character count and resets the count on clear', () => {
        for (let i = 0; i < 25; i++) log(`entry ${i} ${'x'.repeat(8192)}`);
        expect(element.textContent).toHaveLength(24 * 8192);
        expect(element.firstChild.textContent).toContain('entry 1 ');
        expect(element.textContent).toContain('entry 24 ');
        clearLog();
        expect(element.textContent).toBe('');
        for (let i = 0; i < 2; i++) log('x'.repeat(8192));
        expect(element.textContent).toHaveLength(2 * 8192);
    });

    it('still limits the number of short entries', () => {
        for (let i = 0; i < 2001; i++) log(`entry ${i}`);
        expect(element.children).toHaveLength(2000);
        expect(element.firstChild.textContent).toContain('entry 1\n');
    });

    it('coalesces 10,000 autoscroll updates into one layout read and keeps the retention caps', () => {
        const frames = [];
        vi.stubGlobal('requestAnimationFrame', fn => frames.push(fn));
        const height = vi.fn(() => 300);
        const container = { get scrollHeight() { return height(); }, scrollTop: 0 };
        let enabled = true;
        initLogger({ element, container, autoScroll: () => enabled });
        for (let i = 0; i < 10_000; i++) log(`entry ${i} ${'x'.repeat(128)}`);
        expect(element.children.length).toBeLessThanOrEqual(2000);
        expect(element.textContent.length).toBeLessThanOrEqual(200000);
        expect(element.textContent).toContain('entry 9999');
        expect(frames).toHaveLength(1);
        expect(height).not.toHaveBeenCalled();
        frames.shift()();
        expect(height).toHaveBeenCalledOnce();
        expect(container.scrollTop).toBe(300);
        log('pending');
        enabled = false;
        frames.shift()();
        expect(height).toHaveBeenCalledOnce();
    });

    it('scrolls synchronously without animation frames and does not scroll an emptied log', () => {
        const container = { scrollHeight: 175, scrollTop: 0 };
        vi.stubGlobal('requestAnimationFrame', undefined);
        initLogger({ element, container });
        log('entry');
        expect(container.scrollTop).toBe(175);
        const frames = [];
        vi.stubGlobal('requestAnimationFrame', fn => frames.push(fn));
        log('pending');
        clearLog();
        container.scrollHeight = 0;
        frames.shift()();
        expect(container.scrollTop).toBe(175);
    });
});
