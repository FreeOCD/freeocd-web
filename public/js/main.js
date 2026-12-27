// FreeOCD WebDebugger - Application entry point.
//
// Wires the UI to the controllers:
// - ui/logger.js       - operation log
// - ui/step-progress.js - step preview / live progress
// - ui/settings.js     - persisted settings bindings
// - app/flash-controller.js - Flash / Recover operations
// - app/rtt-controller.js   - RTT terminal and utility operations
// - app/operation-lock.js   - single concurrency guard

import { TargetManager } from './platform/target-manager.js';
import { WebUSBTransport } from './transport/webusb-transport.js';
import { parseIntelHex } from './core/hex-parser.js';
import { StateManager } from './core/state-manager.js';
import { loadProbeFilters } from './core/probe-filters.js';
import { storage } from './core/storage.js';
import { initLogger, log } from './ui/logger.js';
import {
    initStepProgressUI,
    renderStepPreview
} from './ui/step-progress.js';
import {
    bindPersistedSettings, bindCollapsible,
    normalizeRttScanStart, normalizeRttScanRange, normalizeRttPollingInterval
} from './ui/settings.js';
import { operationLock } from './app/operation-lock.js';
import { createRttController } from './app/rtt-controller.js';
import {
    createFlashController,
    FLASH_STEPS_VERIFY,
    FLASH_STEPS_NO_VERIFY
} from './app/flash-controller.js';

// =============================================================================
// State
// =============================================================================

const targetManager = new TargetManager();
const stateManager = new StateManager();
const MAX_HEX_FILE_SIZE = 64 * 1024 * 1024;
let parsedFirmware = null;
let firmwareCompatibilityError = null;
let fileSelectionGeneration = 0;
let targetSelectionGeneration = 0;
let baseDeviceStatus = 'No device connected';
let probeFiltersAvailable = false;

// =============================================================================
// DOM References
// =============================================================================

const dom = {
    disclaimerModal: document.getElementById('disclaimerModal'),
    mainContent: document.getElementById('mainContent'),
    appHeader: document.getElementById('appHeader'),
    appTitle: document.getElementById('appTitle'),
    appFooter: document.getElementById('appFooter'),
    btnAgree: document.getElementById('btnAgree'),
    connectionMethod: document.getElementById('connectionMethod'),
    targetSelect: document.getElementById('targetSelect'),
    hexFile: document.getElementById('hexFile'),
    firmwarePicker: document.getElementById('firmwarePicker'),
    firmwareDetails: document.getElementById('firmwareDetails'),
    verifyCheckbox: document.getElementById('verifyCheckbox'),
    verifyRow: document.getElementById('verifyRow'),
    skipProbeCheckCheckbox: document.getElementById('skipProbeCheckCheckbox'),
    unknownProbeWarning: document.getElementById('unknownProbeWarning'),
    probeFiltersWarning: document.getElementById('probeFiltersWarning'),
    autoScrollCheckbox: document.getElementById('autoScrollCheckbox'),
    btnFlash: document.getElementById('btnFlash'),
    btnRecover: document.getElementById('btnRecover'),
    flasherSection: document.getElementById('flasherSection'),
    rttSection: document.getElementById('rttSection'),
    statusIndicator: document.getElementById('statusIndicator'),
    deviceStatus: document.getElementById('deviceStatus'),
    stepPreview: document.getElementById('stepPreview'),
    stepPreviewList: document.getElementById('stepPreviewList'),
    stepProgress: document.getElementById('stepProgress'),
    stepList: document.getElementById('stepList'),
    logEl: document.getElementById('log'),
    logContainer: document.querySelector('.log-container'),
    fileInfo: document.getElementById('fileInfo'),
    fileName: document.getElementById('fileName'),
    fileHash: document.getElementById('fileHash'),
    fileSize: document.getElementById('fileSize'),
    // RTT elements
    rttPanel: document.getElementById('rttPanel'),
    rttConnectBtn: document.getElementById('rttConnectBtn'),
    rttSettingsToggle: document.getElementById('rttSettingsToggle'),
    rttSettingsContent: document.getElementById('rttSettingsContent'),
    rttScanStart: document.getElementById('rttScanStart'),
    rttScanRange: document.getElementById('rttScanRange'),
    rttPollingInterval: document.getElementById('rttPollingInterval'),
    rttTerminalContainer: document.getElementById('rttTerminalContainer'),
    // Utility buttons
    btnSoftReset: document.getElementById('btnSoftReset'),
    btnHardReset: document.getElementById('btnHardReset'),
    // Advanced debug elements
    advancedDebugToggle: document.getElementById('advancedDebugToggle'),
    advancedDebugContent: document.getElementById('advancedDebugContent'),
    btnReadDeviceId: document.getElementById('btnReadDeviceId'),
    btnHalt: document.getElementById('btnHalt'),
    btnResume: document.getElementById('btnResume'),
    btnGetCoreState: document.getElementById('btnGetCoreState'),
    // Memory operations
    memReadAddress: document.getElementById('memReadAddress'),
    memReadLength: document.getElementById('memReadLength'),
    btnReadMemory: document.getElementById('btnReadMemory'),
    memWriteAddress: document.getElementById('memWriteAddress'),
    memWriteData: document.getElementById('memWriteData'),
    btnWriteMemory: document.getElementById('btnWriteMemory'),
    // SWJ control
    swjPinOutput: document.getElementById('swjPinOutput'),
    swjPinSelect: document.getElementById('swjPinSelect'),
    swjPinWait: document.getElementById('swjPinWait'),
    btnControlSwjPins: document.getElementById('btnControlSwjPins'),
    swjClock: document.getElementById('swjClock'),
    btnSetSwjClock: document.getElementById('btnSetSwjClock')
};

// =============================================================================
// UI module initialization
// =============================================================================

initLogger({
    element: dom.logEl,
    container: dom.logContainer,
    autoScroll: () => (dom.autoScrollCheckbox ? dom.autoScrollCheckbox.checked : true)
});

initStepProgressUI({
    elements: {
        stepPreview: dom.stepPreview,
        stepPreviewList: dom.stepPreviewList,
        stepProgress: dom.stepProgress,
        stepList: dom.stepList
    },
    onStepUpdate: (stepName, percent) => {
        const isConnected = dom.statusIndicator.classList.contains('status-connected');
        updateStatus(baseDeviceStatus, isConnected, true, stepName, percent);
    }
});

// =============================================================================
// File Hash Calculation
// =============================================================================

async function calculateSHA256(data) {
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

function formatFileSize(bytes) {
    if (bytes < 1024) return `${bytes} bytes`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// =============================================================================
// Status
// =============================================================================

function updateStatus(status, connected = false, busy = false, operationName = null, progress = null) {
    // Update base device status (without operation info)
    baseDeviceStatus = status;

    dom.statusIndicator.className = 'status-indicator';
    if (busy) {
        dom.statusIndicator.classList.add('status-busy');
    } else if (connected) {
        dom.statusIndicator.classList.add('status-connected');
    } else {
        dom.statusIndicator.classList.add('status-disconnected');
    }

    // Update device status with operation info if busy
    if (busy && operationName) {
        if (progress !== null) {
            dom.deviceStatus.textContent = `${status} - ${operationName}: ${Math.round(progress)}%`;
        } else {
            dom.deviceStatus.textContent = `${status} - ${operationName}`;
        }
    } else {
        dom.deviceStatus.textContent = status;
    }
    dom.deviceStatus.title = dom.deviceStatus.textContent;
}

function setButtonsEnabled(enabled) {
    const currentLock = operationLock.getCurrentLock();
    const hasTarget = targetManager.currentTarget?.id === dom.targetSelect.value;
    const hasFirmware = parsedFirmware !== null;
    const canSelect = canSelectProbe();
    const hasTargets = targetManager.targets.length > 0;
    dom.targetSelect.disabled = !hasTargets || currentLock !== null;
    dom.hexFile.disabled = !hasTargets || currentLock === 'FLASH' || currentLock === 'RECOVER';

    // Flash requires both a target and a firmware file.
    dom.btnFlash.disabled = !enabled || !canSelect || !hasTarget || !hasFirmware || !targetManager.hasCapability('flash')
        || firmwareCompatibilityError !== null || currentLock !== null;
    // Recover performs a mass erase and does not consume the firmware file, so
    // it must stay available whenever a recover-capable target is selected.
    dom.btnRecover.disabled = !enabled || !canSelect || !hasTarget || !targetManager.hasCapability('recover') || currentLock !== null;

    updateRttButton(currentLock);
}

function updateRttButton(currentLock) {
    const isConnected = stateManager.getState().isRttConnected;
    const canCancel = rttController.canCancelConnect();
    dom.rttSection.classList.toggle('hidden', !isConnected && !targetManager.hasCapability('rtt'));
    dom.rttConnectBtn.textContent = canCancel ? 'Cancel RTT Connection' : isConnected ? '⏹️ Disconnect RTT' : '▶️ Connect RTT';
    dom.rttConnectBtn.disabled = !WebUSBTransport.isSupported() || (rttController.isTransitioning() && !canCancel)
        || (!isConnected && !canCancel && (!canSelectProbe() || !targetManager.hasCapability('rtt')
            || targetManager.currentTarget?.id !== dom.targetSelect.value))
        || currentLock === 'FLASH' || currentLock === 'RECOVER';
}

function updateUtilityButtons() {
    const state = stateManager.getState();
    const connected = state.isRttConnected && rttController.hasProcessor();
    const currentLock = operationLock.getCurrentLock();

    dom.btnSoftReset.disabled = !connected || rttController.isResetting();
    dom.btnHardReset.disabled = !connected || rttController.isResetting();
    dom.btnReadDeviceId.disabled = !connected;
    dom.btnHalt.disabled = !connected;
    dom.btnResume.disabled = !connected;
    dom.btnGetCoreState.disabled = !connected;
    dom.btnReadMemory.disabled = !connected;
    dom.btnWriteMemory.disabled = !connected;
    dom.btnControlSwjPins.disabled = !connected;
    dom.btnSetSwjClock.disabled = !connected;

    updateRttButton(currentLock);
}

// =============================================================================
// Controllers
// =============================================================================

const controllerContext = {
    dom,
    targetManager,
    stateManager,
    getSelectDeviceOptions,
    getParsedFirmware: () => parsedFirmware,
    updateStatus,
    setButtonsEnabled,
    updateUtilityButtons
};

const rttController = createRttController(controllerContext);
const flashController = createFlashController(controllerContext);

// =============================================================================
// StateManager Initialization
// =============================================================================

stateManager.setCallbacks({
    onLog: (message, type) => log(message, type),
    onCleanup: rttController.handleHealthFailure
});

stateManager.on('stateChange', (_state) => {
    updateUtilityButtons();
});

// =============================================================================
// Step Preview (before execution)
// =============================================================================

// Toggle target-capability-dependent UI elements.
//
function applyCapabilityGates() {
    const hasFlash = targetManager.hasCapability('flash');
    const hasRecover = targetManager.hasCapability('recover');
    const hasVerify = targetManager.hasCapability('verify');

    dom.flasherSection.classList.toggle('hidden', !hasFlash && !hasRecover);
    dom.firmwarePicker.classList.toggle('hidden', !hasFlash);
    dom.firmwareDetails.classList.toggle('hidden', !hasFlash);
    dom.btnFlash.classList.toggle('hidden', !hasFlash);
    dom.btnRecover.classList.toggle('hidden', !hasRecover);
    dom.verifyRow.classList.toggle('hidden', !hasFlash || !hasVerify);
    updateRttButton(operationLock.getCurrentLock());
}

function updateStepPreview() {
    const hasFile = parsedFirmware !== null;
    const verify = dom.verifyCheckbox.checked && targetManager.hasCapability('verify');

    // Build preview for Flash operation
    let steps;
    if (!targetManager.hasCapability('flash')) {
        steps = ['Recover erases all firmware on the target'];
    } else if (firmwareCompatibilityError) {
        steps = [firmwareCompatibilityError];
    } else if (hasFile) {
        steps = verify ? FLASH_STEPS_VERIFY : FLASH_STEPS_NO_VERIFY;
    } else {
        steps = ['Select a firmware file to see steps'];
    }

    renderStepPreview(steps);
}

function revalidateFirmware() {
    firmwareCompatibilityError = null;
    if (!parsedFirmware || targetManager.currentTarget?.id !== dom.targetSelect.value ||
        !targetManager.hasCapability('flash')) return;

    try {
        const handler = targetManager.createHandler(log);
        handler.validateFirmware(parsedFirmware.data, parsedFirmware.startAddress);
    } catch (error) {
        firmwareCompatibilityError = `Firmware incompatible with selected target: ${error.message}`;
        log(firmwareCompatibilityError, 'error');
    }
}

// =============================================================================
// Event Handlers
// =============================================================================

function hideDisclaimer() {
    dom.disclaimerModal.classList.add('hidden');
    dom.mainContent.inert = false;
    dom.appHeader.inert = false;
    dom.appFooter.inert = false;
}

function checkDisclaimerConsent() {
    const STORAGE_KEY = 'freeocd_disclaimer_accepted';
    const CONSENT_DURATION_DAYS = 30;

    const stored = storage.get(STORAGE_KEY);
    if (stored) {
        try {
            const data = JSON.parse(stored);
            const daysSinceConsent = (Date.now() - data.timestamp) / (1000 * 60 * 60 * 24);

            if (daysSinceConsent < CONSENT_DURATION_DAYS) {
                // Valid consent within 30 days
                hideDisclaimer();
                return true;
            }
            // Consent expired, remove it
            storage.remove(STORAGE_KEY);
        } catch (error) {
            console.warn('Failed to check disclaimer consent:', error);
        }
    }

    // No valid consent, show modal
    return false;
}

function onDisclaimerAccept() {
    storage.set('freeocd_disclaimer_accepted', JSON.stringify({
        timestamp: Date.now()
    }));

    hideDisclaimer();
    dom.appTitle.focus();
}

function onDisclaimerKeyDown(event) {
    if (dom.disclaimerModal.classList.contains('hidden')) return;
    if (event.key === 'Tab') {
        event.preventDefault();
        dom.btnAgree.focus();
    } else if (event.key === 'Escape') {
        event.preventDefault();
    }
}

async function onTargetChange() {
    const generation = ++targetSelectionGeneration;
    const targetId = dom.targetSelect.value;
    const isCurrent = () => generation === targetSelectionGeneration && targetId === dom.targetSelect.value;
    targetManager.clearCurrentTarget();
    setButtonsEnabled(false);
    applyCapabilityGates();
    if (!targetId) {
        revalidateFirmware();
        renderStepPreview(['Select a target to see steps']);
        return;
    }

    try {
        const target = await targetManager.loadTarget(targetId, undefined, undefined, isCurrent);
        if (!isCurrent()) return;
        log(`Target loaded: ${target.name}`, 'info');
        // Persist the selection only after a successful load so we never stash
        // a broken ID that would silently fail to restore on next reload.
        storage.set('freeocd_last_target', targetId);
        applyCapabilityGates();
        revalidateFirmware();
        updateStepPreview();
        // Recover only needs a target, so enable buttons whenever no operation
        // is in progress; setButtonsEnabled() evaluates per-button prerequisites.
        setButtonsEnabled(true);
    } catch (error) {
        if (!isCurrent()) return;
        log(`Failed to load target: ${error.message}`, 'error');
        // Drop any stale target state so the capability gates, the platform
        // handler, and the step preview do not keep reflecting the previously
        // loaded target. Reset the <select> to the "no target" placeholder and
        // clear the persisted last-target so the failing ID is not restored on
        // next reload.
        targetManager.clearCurrentTarget();
        dom.targetSelect.value = '';
        revalidateFirmware();
        storage.remove('freeocd_last_target');
        applyCapabilityGates();
        setButtonsEnabled(false);
        renderStepPreview(['Select a target to see steps']);
    }
}

function clearFileInfo() {
    parsedFirmware = null;
    firmwareCompatibilityError = null;
    dom.fileName.textContent = '-';
    dom.fileHash.textContent = '-';
    dom.fileSize.textContent = '-';
}

function onFileChange(event) {
    const file = event.target.files[0];
    event.target.value = '';
    loadFirmwareFile(file);
}

function onFirmwareDrop(event) {
    const files = event.dataTransfer.files;
    if (!files.length) return;
    event.preventDefault();
    if (files.length > 1) {
        log('Only one .hex file is supported. The loaded firmware was left unchanged.', 'warning');
    } else if (!dom.hexFile.disabled) {
        loadFirmwareFile(files[0]);
    }
}

function loadFirmwareFile(file) {
    const generation = ++fileSelectionGeneration;
    clearFileInfo();
    updateStepPreview();
    setButtonsEnabled(true);
    if (!file) return;
    if (file.size > MAX_HEX_FILE_SIZE) {
        log(`HEX file exceeds the ${formatFileSize(MAX_HEX_FILE_SIZE)} size limit`, 'error');
        return;
    }

    const reader = new FileReader();
    reader.onload = async (e) => {
        if (generation !== fileSelectionGeneration) return;
        try {
            const firmware = parseIntelHex(e.target.result);
            const hash = await calculateSHA256(firmware.data);
            if (generation !== fileSelectionGeneration) return;

            parsedFirmware = firmware;
            log(`HEX file loaded: ${firmware.size} bytes, start: 0x${firmware.startAddress.toString(16)}`, 'success');
            dom.fileName.textContent = file.name;
            dom.fileHash.textContent = hash;
            dom.fileSize.textContent = `${formatFileSize(file.size)} (${formatFileSize(firmware.size)} actual)`;

            revalidateFirmware();
            updateStepPreview();
            setButtonsEnabled(true);
        } catch (error) {
            if (generation !== fileSelectionGeneration) return;
            log(`HEX parse error: ${error.message}`, 'error');
            clearFileInfo();
            updateStepPreview();
            setButtonsEnabled(true);
        }
    };
    reader.onerror = () => {
        if (generation !== fileSelectionGeneration) return;
        log(`Failed to read file: ${file.name}`, 'error');
        clearFileInfo();
        updateStepPreview();
        setButtonsEnabled(true);
    };
    reader.readAsText(file);
}

function updateUnknownProbeWarning() {
    if (!dom.unknownProbeWarning || !dom.skipProbeCheckCheckbox) return;
    const enabled = dom.skipProbeCheckCheckbox.checked;
    dom.unknownProbeWarning.classList.toggle('hidden', !enabled);
}

function canSelectProbe() {
    return probeFiltersAvailable || getSelectDeviceOptions().skipProbeCheck;
}

// Build the options object forwarded to `transport.selectDevice()`. Kept in
// one place so every call site (Flash / Recover / RTT) consistently honors
// the skip-probe-check checkbox.
function getSelectDeviceOptions() {
    return {
        skipProbeCheck: dom.skipProbeCheckCheckbox
            ? dom.skipProbeCheckCheckbox.checked
            : false
    };
}

// =============================================================================
// Initialization
// =============================================================================

async function init() {
    // Check if user has already accepted disclaimer
    if (!checkDisclaimerConsent()) dom.btnAgree.focus();

    // Restore + persist UI settings declaratively
    bindPersistedSettings([
        { element: dom.verifyCheckbox, key: 'freeocd_verify', kind: 'checkbox', onChange: updateStepPreview },
        { element: dom.autoScrollCheckbox, key: 'freeocd_autoscroll', kind: 'checkbox' },
        { element: dom.connectionMethod, key: 'freeocd_connection_method', kind: 'value' },
        { element: dom.rttScanStart, key: 'freeocd_rtt_scan_start', kind: 'value', normalize: normalizeRttScanStart },
        { element: dom.rttScanRange, key: 'freeocd_rtt_scan_range', kind: 'value', normalize: normalizeRttScanRange },
        { element: dom.rttPollingInterval, key: 'freeocd_rtt_polling_interval', kind: 'value', normalize: normalizeRttPollingInterval },
        { element: dom.memReadAddress, key: 'freeocd_mem_read_addr', kind: 'value' },
        { element: dom.memReadLength, key: 'freeocd_mem_read_len', kind: 'value' },
        { element: dom.memWriteAddress, key: 'freeocd_mem_write_addr', kind: 'value' },
        { element: dom.swjPinOutput, key: 'freeocd_swj_pin_out', kind: 'value' },
        { element: dom.swjPinSelect, key: 'freeocd_swj_pin_sel', kind: 'value' },
        { element: dom.swjPinWait, key: 'freeocd_swj_pin_wait', kind: 'value' },
        { element: dom.swjClock, key: 'freeocd_swj_clock', kind: 'value' }
    ]);
    dom.skipProbeCheckCheckbox.checked = false;
    dom.skipProbeCheckCheckbox.addEventListener('change', () => {
        if (probeFiltersAvailable) storage.set('freeocd_skip_available_probe_filters', dom.skipProbeCheckCheckbox.checked);
        updateUnknownProbeWarning();
        setButtonsEnabled(true);
    });
    updateUnknownProbeWarning();

    bindCollapsible(dom.rttSettingsToggle, dom.rttSettingsContent, 'freeocd_rtt_settings_collapsed');
    bindCollapsible(dom.advancedDebugToggle, dom.advancedDebugContent, 'freeocd_advanced_debug_collapsed');
    for (const toggle of [dom.rttSettingsToggle, dom.advancedDebugToggle]) {
        toggle?.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            if (!event.repeat) toggle.click();
        });
    }

    // Bind events
    dom.btnAgree.addEventListener('click', onDisclaimerAccept);
    document.addEventListener('keydown', onDisclaimerKeyDown);
    dom.targetSelect.addEventListener('change', onTargetChange);
    dom.hexFile.addEventListener('change', onFileChange);
    const fileDropArea = dom.hexFile.parentElement;
    fileDropArea.addEventListener('dragover', event => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault();
    });
    fileDropArea.addEventListener('drop', onFirmwareDrop);
    dom.btnFlash.addEventListener('click', () => {
        if (!dom.btnFlash.disabled) return flashController.runFlash();
    });
    dom.btnRecover.addEventListener('click', () => {
        if (!dom.btnRecover.disabled) return flashController.runRecover();
    });

    // Utility button events
    dom.btnSoftReset.addEventListener('click', rttController.performSoftReset);
    dom.btnHardReset.addEventListener('click', rttController.performHardReset);
    dom.btnReadDeviceId.addEventListener('click', rttController.readDeviceInfo);
    dom.btnHalt.addEventListener('click', rttController.performHalt);
    dom.btnResume.addEventListener('click', rttController.performResume);
    dom.btnGetCoreState.addEventListener('click', rttController.getCoreState);
    dom.btnReadMemory.addEventListener('click', rttController.readMemory);
    dom.btnWriteMemory.addEventListener('click', rttController.writeMemory);
    dom.btnControlSwjPins.addEventListener('click', rttController.controlSwjPins);
    dom.btnSetSwjClock.addEventListener('click', rttController.setSwjClock);

    // Prevent page navigation when device is connected or operation is in progress
    window.addEventListener('beforeunload', (e) => {
        if (stateManager.getState().isRttConnected || operationLock.isAnyLocked()) {
            e.preventDefault();
            e.returnValue = '';
            return '';
        }
    });

    window.addEventListener('pagehide', () => {
        flashController.cancelActiveOperation('Page closed');
        rttController.disconnectRtt().catch(error => log(`RTT cleanup failed: ${error.message}`, 'error'));
    });

    // React to physical USB unplug immediately instead of waiting for polling
    if (navigator.usb) {
        navigator.usb.addEventListener('disconnect', (event) => {
            rttController.handleUsbDisconnect(event.device).catch(error => log(`RTT disconnect failed: ${error.message}`, 'error'));
            flashController.handleUsbDisconnect(event.device);
        });
    }

    // RTT events
    dom.rttConnectBtn.addEventListener('click', async () => {
        try {
            if (stateManager.getState().isRttConnected || rttController.canCancelConnect()) {
                await rttController.disconnectRtt();
            } else if (!dom.rttConnectBtn.disabled) {
                await rttController.connectRtt();
            }
        } catch (error) {
            log(`RTT operation failed: ${error.message}`, 'error');
        }
    });

    // Initialize utility buttons as disabled
    updateUtilityButtons();

    // Initialize terminal (even when disconnected)
    rttController.initTerminal();

    // Check WebUSB support
    if (!WebUSBTransport.isSupported()) {
        log('WebUSB is not supported in this browser.', 'error');
        log('Please use Chrome, Edge, or another Chromium-based browser.', 'error');
        setButtonsEnabled(false);
        updateStatus('WebUSB not supported', false, false);
        return;
    }

    log('WebUSB is supported. Ready to connect.', 'success');

    await Promise.allSettled([initProbeFilters(), initTargets()]);
}

async function initProbeFilters() {
    // Load the central CMSIS-DAP probe filter list. Probe vendor IDs are
    // orthogonal to the target MCU and are managed in
    // public/targets/probe-filters.json so that the whole targets/ tree can be
    // shared verbatim with sister projects (e.g. freeocd-vscode-extension).
    try {
        const probeFilters = await loadProbeFilters('./targets');
        targetManager.setProbeFilters(probeFilters);
        probeFiltersAvailable = true;
        dom.skipProbeCheckCheckbox.checked ||= storage.get('freeocd_skip_available_probe_filters') === 'true';
        updateUnknownProbeWarning();
        const ids = probeFilters.map(f => '0x' + f.vendorId.toString(16).toUpperCase().padStart(4, '0')).join(', ');
        log(`Probe filters loaded: ${ids}`, 'info');
        setButtonsEnabled(true);
    } catch (error) {
        dom.probeFiltersWarning.classList.remove('hidden');
        log(`Probe filters unavailable: ${error.message}`, 'error');
    }
}

async function initTargets() {
    try {
        const { targets, failedIds } = await targetManager.loadTargetIndex();
        dom.targetSelect.innerHTML = targets.length
            ? '<option value="">-- Select Target MCU --</option>'
            : '<option value="">No targets available — reload to retry</option>';
        for (const target of targets) {
            const option = document.createElement('option');
            option.value = target.id;
            option.textContent = `${target.name} — ${target.description}`;
            dom.targetSelect.appendChild(option);
        }
        setButtonsEnabled(false);
        log(`Loaded ${targets.length} target(s)`, 'info');
        if (failedIds.length > 0) {
            log(
                `Skipped ${failedIds.length} target(s) that failed to load: ${failedIds.join(', ')}. ` +
                `See browser console for details.`,
                'warning'
            );
        }

        // Restore last selected target from localStorage
        const lastTargetId = storage.get('freeocd_last_target');
        if (lastTargetId && targets.some(t => t.id === lastTargetId)) {
            dom.targetSelect.value = lastTargetId;
            await onTargetChange();
        } else {
            // No target restored, show initial message and hide
            // capability-gated UI until the user picks a target.
            applyCapabilityGates();
            renderStepPreview([targets.length ? 'Select a target to see steps' : 'No targets available']);
        }
    } catch (error) {
        log(`Failed to load targets: ${error.message}`, 'error');
        dom.targetSelect.innerHTML = '<option value="">Failed to load targets</option>';
    }
}

init().catch(error => log(`Initialization failed: ${error.message}`, 'error'));
