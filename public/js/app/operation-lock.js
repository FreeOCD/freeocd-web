// Operation lock - the single concurrency guard for the application.
// Exactly one of FLASH / RECOVER / RTT may run at a time; all subsystems
// (operation runners, RTT controller, UI button gating, beforeunload) consult
// this lock rather than keeping their own flags.

export class OperationLock {
    constructor() {
        this._currentLock = null; // null, 'FLASH', 'RECOVER', 'RTT'
        this._lease = null;
    }

    /**
     * Try to acquire a lock
     * @param {string} operationType - 'FLASH', 'RECOVER', or 'RTT'
     * @returns {symbol|null} Lease if acquired
     */
    tryAcquire(operationType) {
        if (this.isAnyLocked()) return null;
        this._currentLock = operationType;
        this._lease = Symbol(operationType);
        return this._lease;
    }

    /**
     * Release the lock if held by the given operation type
     * @param {string} operationType - Operation type that acquired the lock
     * @param {symbol} lease - Lease returned when acquiring the lock
     */
    release(operationType, lease) {
        if (this._lease !== null && this._currentLock === operationType && this._lease === lease) {
            this._currentLock = null;
            this._lease = null;
        }
    }

    /**
     * Get the current lock type
     * @returns {string|null} 'FLASH', 'RECOVER', 'RTT', or null
     */
    getCurrentLock() {
        return this._currentLock;
    }

    /**
     * Check if any operation holds the lock
     * @returns {boolean}
     */
    isAnyLocked() {
        return this._currentLock !== null;
    }
}

// Shared application-wide lock instance
export const operationLock = new OperationLock();
