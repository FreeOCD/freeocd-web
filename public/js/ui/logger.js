// Operation log UI.
// Timestamped, colour-coded log lines with auto-scroll and a bounded line
// count so long RTT sessions do not grow the DOM without limit.

import { MAX_LOG_LINES } from '../core/constants.js';

const MAX_MESSAGE_CHARS = 8192;
const MAX_TOTAL_CHARS = 200000;
let logEl = null;
let containerEl = null;
let shouldAutoScroll = () => true;
let totalChars = 0;
let pendingScroll = null;

/**
 * Initialize the logger with its DOM elements
 * @param {object} config - Logger configuration
 * @param {HTMLElement} config.element - Element that receives log lines
 * @param {HTMLElement} config.container - Scrollable container element
 * @param {function} [config.autoScroll] - Returns true when auto-scroll is enabled
 */
export function initLogger({ element, container, autoScroll }) {
    logEl = element;
    containerEl = container;
    totalChars = element?.textContent.length ?? 0;
    shouldAutoScroll = autoScroll ?? (() => true);
    pendingScroll = null;
}

function scheduleScroll() {
    if (!containerEl || !shouldAutoScroll() || pendingScroll) return;
    const scroll = () => {
        if (pendingScroll !== scroll) return;
        pendingScroll = null;
        if (totalChars && shouldAutoScroll()) containerEl.scrollTop = containerEl.scrollHeight;
    };
    pendingScroll = scroll;
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(scroll);
    else scroll();
}

/**
 * Append a timestamped message to the operation log
 * @param {string} message - Message text
 * @param {string} type - Log type: 'info', 'success', 'warning', 'error'
 */
export function log(message, type = 'info') {
    if (!logEl) return;
    const timestamp = new Date().toLocaleTimeString();
    const span = document.createElement('span');
    span.className = `log-${type}`;
    const line = `[${timestamp}] ${message}`;
    span.textContent = line.length >= MAX_MESSAGE_CHARS
        ? line.slice(0, MAX_MESSAGE_CHARS - 2) + '…\n'
        : line + '\n';
    logEl.appendChild(span);
    totalChars += span.textContent.length;

    while (logEl.children.length > MAX_LOG_LINES || totalChars > MAX_TOTAL_CHARS) {
        const oldest = logEl.firstChild;
        totalChars -= oldest.textContent.length;
        logEl.removeChild(oldest);
    }

    scheduleScroll();
}

/** Clear all log lines */
export function clearLog() {
    if (logEl) {
        logEl.replaceChildren();
        totalChars = 0;
    }
}
