import { describe, expect, it } from 'vitest';
import { OperationLock } from '../public/js/app/operation-lock.js';

describe('OperationLock', () => {
    it('allows exactly one operation type at a time', () => {
        const lock = new OperationLock();
        expect(lock.isAnyLocked()).toBe(false);
        expect(typeof lock.tryAcquire('FLASH')).toBe('symbol');
        expect(lock.tryAcquire('RTT')).toBeNull();
        expect(lock.getCurrentLock()).toBe('FLASH');
    });

    it('rejects concurrent acquisition of the same operation type', () => {
        const lock = new OperationLock();
        expect(lock.tryAcquire('RTT')).toBeTruthy();
        expect(lock.tryAcquire('RTT')).toBeNull();
    });

    it('only releases when called by the holder', () => {
        const lock = new OperationLock();
        const lease = lock.tryAcquire('RECOVER');
        lock.release('FLASH', lease);
        lock.release('RECOVER');
        lock.release('RECOVER', Symbol('RECOVER'));
        expect(lock.getCurrentLock()).toBe('RECOVER');
        lock.release('RECOVER', lease);
        expect(lock.getCurrentLock()).toBeNull();
        expect(lock.tryAcquire('FLASH')).toBeTruthy();
    });

    it('does not let a stale lease release a newer operation of the same type', () => {
        const lock = new OperationLock();
        const oldLease = lock.tryAcquire('RTT');
        lock.release('RTT', oldLease);
        const newLease = lock.tryAcquire('RTT');
        expect(newLease).not.toBe(oldLease);
        lock.release('RTT', oldLease);
        expect(lock.getCurrentLock()).toBe('RTT');
        lock.release('RTT', newLease);
        expect(lock.isAnyLocked()).toBe(false);
    });
});
