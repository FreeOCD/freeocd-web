import { afterEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from '../public/js/core/terminal.js';

function setup(options) {
    const terminal = new Terminal(null, options);
    vi.stubGlobal('document', { createElement: () => ({}) });
    terminal.outputElement = {
        children: [],
        scrollTop: 0,
        clientHeight: 100,
        get scrollHeight() { return Math.max(100, this.children.length * 100); },
        get textContent() { return this.children.map(node => node.textContent).join(''); },
        get firstChild() { return this.children[0]; },
        appendChild(node) { this.children.push(node); },
        append(...nodes) { nodes.forEach(node => this.appendChild(node)); },
        removeChild(node) { this.children.splice(this.children.indexOf(node), 1); },
        replaceChildren() { this.children = []; }
    };
    return terminal;
}

afterEach(() => vi.unstubAllGlobals());

describe('terminal retention', () => {
    it('follows new output near the bottom but does not jump while reading older output', () => {
        const terminal = setup({ maxOutputLines: 3 });
        const output = terminal.outputElement;
        terminal.write('first');
        terminal.write('second');
        output.scrollTop = 0;
        terminal.write('third');
        expect(output.scrollTop).toBe(0);
        output.scrollTop = 168;
        terminal.write('fourth');
        expect(output.scrollTop).toBe(output.scrollHeight);
        expect(output.textContent).toBe('secondthirdfourth');
    });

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

    it('retains ordered pending text and renders just the retained entries on the frame', () => {
        const frames = [];
        vi.stubGlobal('requestAnimationFrame', callback => frames.push(callback));
        const terminal = setup({ maxOutputLines: 2 });
        terminal.write('old');
        terminal.write('a'.repeat(200000));
        terminal.write('hello ');
        terminal.write('world\n');
        expect(terminal.outputElement.children).toHaveLength(0);
        expect(terminal.getText()).toBe('hello world\n');
        expect(terminal.totalChars).toBe(12);
        expect(frames).toHaveLength(1);
        frames.shift()();
        expect(terminal.outputElement.children).toHaveLength(2);
        expect(terminal.outputElement.textContent).toBe('hello world\n');
        terminal.write('next');
        frames.shift()();
        expect(terminal.outputElement.textContent).toBe('world\nnext');
        terminal.write('queued');
        terminal.clear();
        frames.shift()();
        expect(terminal.outputElement.children).toHaveLength(0);
        expect(terminal.getText()).toBe('');
    });

    it.each([false, new Error('RTT write failed')])('does not clear or echo unsuccessful sends (%s)', async result => {
        const onSend = vi.fn(async () => {
            if (result instanceof Error) throw result;
            return result;
        }).mockResolvedValueOnce(true);
        const terminal = setup({ onSend });
        terminal.inputElement = { value: '' };
        await terminal.handleKeyDown({ key: 'Enter' });
        expect(onSend).not.toHaveBeenCalled();
        terminal.inputElement.value = 'first';
        await terminal.handleKeyDown({ key: 'Enter' });
        expect(terminal.inputElement.value).toBe('');
        expect(terminal.getText()).toBe('> first\n');
        terminal.inputElement.value = 'retry me';
        await terminal.handleKeyDown({ key: 'Enter' });
        expect(onSend).toHaveBeenLastCalledWith('retry me\n');
        expect(terminal.inputElement.value).toBe('retry me');
        expect(terminal.getText()).toBe('> first\n');
    });
});
