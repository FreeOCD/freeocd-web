// Declarative persistence for UI settings.
// Binds form controls and collapsible panels to localStorage keys so
// restore/save logic is a table, not twenty copies of the same listener.

import { storage } from '../core/storage.js';

function normalizeScanHex(value, fallback) {
    return /^(?:0x)?[0-9a-f]{1,8}$/i.test(value) ? parseInt(value, 16).toString(16) : fallback;
}

export const normalizeRttScanStart = (value) => normalizeScanHex(value, '20000000');
export const normalizeRttScanRange = (value) => normalizeScanHex(value, '10000');

export function normalizeRttPollingInterval(value) {
    const interval = Number(value);
    return Number.isInteger(interval) && interval >= 1 && interval <= 1000 ? String(interval) : '10';
}

/**
 * Bind form controls to localStorage keys.
 *
 * Each binding restores the stored value on call and saves on 'change'.
 * @param {Array<object>} bindings - Binding descriptors:
 *   - element {HTMLElement} - Input/select element
 *   - key {string} - localStorage key
 *   - kind {'checkbox'|'value'} - Which property to persist
 *   - onChange {function} [optional] - Extra handler run after saving
 *   - normalize {function} [optional] - Normalize a value before applying or saving it
 *   - restoreOnly {boolean} [optional] - Restore without attaching a listener
 */
export function bindPersistedSettings(bindings) {
    for (const { element, key, kind, onChange, restoreOnly, normalize } of bindings) {
        if (!element) continue;

        const stored = storage.get(key);
        if (stored !== null) {
            if (kind === 'checkbox') {
                element.checked = stored === 'true';
            } else {
                element.value = normalize ? normalize(stored) : stored;
            }
        }

        if (restoreOnly) continue;

        element.addEventListener('change', () => {
            if (normalize) element.value = normalize(element.value);
            storage.set(key, kind === 'checkbox' ? element.checked : element.value);
            if (onChange) onChange();
        });
    }
}

/**
 * Bind a collapsible panel (toggle header + content) to a localStorage key.
 * The collapsed state is restored on call and persisted on toggle.
 * @param {HTMLElement} toggleEl - Header element carrying the 'collapsed' class
 * @param {HTMLElement} contentEl - Content element carrying the 'collapsed' class
 * @param {string} key - localStorage key
 */
export function bindCollapsible(toggleEl, contentEl, key) {
    if (!toggleEl || !contentEl) return;

    function setCollapsed(collapsed) {
        toggleEl.classList.toggle('collapsed', collapsed);
        contentEl.classList.toggle('collapsed', collapsed);
        toggleEl.setAttribute('aria-expanded', String(!collapsed));
    }

    setCollapsed(storage.get(key) !== 'false');

    toggleEl.addEventListener('click', () => {
        const collapsed = !toggleEl.classList.contains('collapsed');
        setCollapsed(collapsed);
        storage.set(key, collapsed);
    });
}
