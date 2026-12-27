import { afterEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from '../public/js/core/terminal.js';

function setup(options) {
    const terminal = new Terminal(null, options);
    vi.stubGlobal('document', { createElement: () => ({}) });
    terminal.outputElement = {
        children: [],
        get textContent() { return this.children.map(node => node.textContent).join(''); },
        get firstChild() { return this.children[0]; },
        appendChild(node) { this.children.push(node); },
        removeChild(node) { this.children.splice(this.children.indexOf(node), 1); },
        replaceChildren() { this.children = []; }
    };
    return terminal;
}

afterEach(() => vi.unstubAllGlobals());

describe('terminal retention', () => {
    it('preserves split output lines and original newlines in the saved log', () => {
        const onSave = vi.fn();
        const terminal = setup({ onSave });
        expect(terminal.getText()).toBe('');
        terminal.write('hello ', 'output');
        terminal.write('world\n', 'output');
        expect(terminal.getText()).toBe('hello world\n');
        terminal.saveLog();
        expect(onSave).toHaveBeenCalledExactlyOnceWith('hello world\n');
    });

    it('drops the oldest entries when the character cap is exceeded', () => {
        const terminal = setup();
        terminal.write('a'.repeat(100000));
        terminal.write('b'.repeat(100000));
        expect(terminal.outputElement.children).toHaveLength(2);
        terminal.write('c');
        expect(terminal.outputElement.children.map(line => line.textContent)).toEqual(['b'.repeat(100000), 'c']);
    });

    it('keeps the newest text of an oversized entry', () => {
        const terminal = setup();
        terminal.write('previous');
        terminal.write('start' + 'a'.repeat(199999) + '!');
        expect(terminal.outputElement.children.map(line => line.textContent)).toEqual(['a'.repeat(199999) + '!']);
    });

    it('still enforces the node limit and resets the character count on clear', () => {
        const onClear = vi.fn();
        const terminal = setup({ maxOutputLines: 1, onClear });
        terminal.write('previous');
        terminal.write('a'.repeat(200000));
        expect(terminal.outputElement.children).toHaveLength(1);
        terminal.clear();
        expect(terminal.outputElement.children).toEqual([]);
        expect(onClear).toHaveBeenCalledOnce();
        terminal.write('new');
        expect(terminal.outputElement.firstChild.textContent).toBe('new');
    });
});
