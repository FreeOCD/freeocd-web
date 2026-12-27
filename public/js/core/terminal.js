// Simple Terminal UI for RTT
// Provides a basic terminal interface without external dependencies

/**
 * Simple Terminal UI for RTT communication
 * Provides input/output interface without external dependencies
 */
const MAX_TOTAL_CHARS = 200000;
const AUTO_SCROLL_THRESHOLD = 32;

export class Terminal {
    /**
     * Create a new Terminal instance
     * @param {HTMLElement} containerElement - Container element for the terminal
     * @param {object} options - Configuration options
     * @param {function} options.onSend - Callback when data is sent (data: string)
     * @param {function} options.onClear - Callback when terminal is cleared
     * @param {function} options.onSave - Callback when log is saved (text: string)
     * @param {number} options.maxOutputLines - Maximum number of output lines to keep
     */
    constructor(containerElement, options = {}) {
        this.container = containerElement;
        this.onSend = options.onSend || (() => {});
        this.onClear = options.onClear || (() => {});
        this.onSave = options.onSave || (() => {});
        this.output = [];
        this.framePending = false;
        this.sending = false;
        this.maxOutputLines = options.maxOutputLines || 1000;
        this.totalChars = 0;
    }

    /**
     * Initialize the terminal UI
     * Creates input, output, and toolbar elements
     */
    init() {
        this.container.innerHTML = `
            <div class="terminal-toolbar">
                <div class="terminal-input-line">
                    <span class="terminal-prompt">&gt;</span>
                    <input type="text" class="terminal-input" id="terminalInput" autocomplete="off" spellcheck="false" />
                </div>
                <button class="btn-terminal-clear" id="terminalClear">Clear</button>
                <button class="btn-terminal-save" id="terminalSave">Save Log</button>
                <span class="terminal-buffer-info" id="terminalBufferInfo"></span>
            </div>
            <div class="terminal-output" id="terminalOutput"></div>
        `;

        this.outputElement = this.container.querySelector('#terminalOutput');
        this.inputElement = this.container.querySelector('#terminalInput');
        this.clearButton = this.container.querySelector('#terminalClear');
        this.saveButton = this.container.querySelector('#terminalSave');
        this.bufferInfoElement = this.container.querySelector('#terminalBufferInfo');

        // Bind events
        this.inputElement.addEventListener('keydown', (e) => this.handleKeyDown(e));
        this.clearButton.addEventListener('click', () => this.clear());
        this.saveButton.addEventListener('click', () => this.saveLog());

        // Focus input on click
        this.container.addEventListener('click', () => {
            this.inputElement.focus();
        });
    }

    async handleKeyDown(e) {
        if (e.key !== 'Enter' || this.sending || this.inputElement.disabled) return;
        const line = this.inputElement.value;
        if (!line) return;

        this.sending = true;
        try {
            if (await this.onSend(line + '\n') === false) return;
            this.write(`> ${line}\n`, 'input');
            if (this.inputElement.value === line) this.inputElement.value = '';
        } catch {
            // Keep the input available for retry.
        } finally {
            this.sending = false;
        }
    }

    write(data, type = 'output') {
        const text = data.slice(-MAX_TOTAL_CHARS);
        this.output.push({ text, type, rendered: false });
        this.totalChars += text.length;

        while (this.output.length > this.maxOutputLines || this.totalChars > MAX_TOTAL_CHARS) {
            this.totalChars -= this.output.shift().text.length;
        }

        if (this.framePending) return;
        if (typeof requestAnimationFrame === 'function') {
            this.framePending = true;
            requestAnimationFrame(() => {
                this.framePending = false;
                this.flushOutput();
            });
        } else {
            this.flushOutput();
        }
    }

    flushOutput() {
        const output = this.outputElement;
        const follow = output.scrollHeight - output.scrollTop - output.clientHeight <= AUTO_SCROLL_THRESHOLD;
        const lines = [];
        let renderedCount = 0;
        for (const entry of this.output) {
            if (entry.rendered) {
                renderedCount++;
                continue;
            }
            const line = document.createElement('span');
            line.className = `terminal-line terminal-${entry.type}`;
            line.textContent = entry.text;
            lines.push(line);
            entry.rendered = true;
        }
        while (output.children.length > renderedCount) {
            output.removeChild(output.firstChild);
        }
        output.append(...lines);
        if (follow) output.scrollTop = output.scrollHeight;
    }

    clear() {
        this.output = [];
        this.outputElement.replaceChildren();
        this.totalChars = 0;
        this.onClear();
    }

    getText() {
        return this.output.map(entry => entry.text).join('');
    }

    saveLog() {
        this.onSave(this.getText());
    }

    updateBufferInfo(info) {
        if (info) {
            const usedPercent = ((info.used / info.SizeOfBuffer) * 100).toFixed(1);
            this.bufferInfoElement.textContent = `Buffer: ${info.used}/${info.SizeOfBuffer} (${usedPercent}%)`;
        } else {
            this.bufferInfoElement.textContent = '';
        }
    }

    focus() {
        this.inputElement.focus();
    }

    enable(canSend = true) {
        this.inputElement.disabled = !canSend;
        this.clearButton.disabled = false;
        this.saveButton.disabled = false;
    }

    disable() {
        this.inputElement.disabled = true;
        this.clearButton.disabled = true;
        this.saveButton.disabled = true;
    }
}
