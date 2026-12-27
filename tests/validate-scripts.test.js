import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const targetPath = 'public/targets/nordic/nrf54/nrf54l15.json';
const indexPath = 'public/targets/index.json';
const filtersPath = 'public/targets/probe-filters.json';
const scripts = ['validate-json.js', 'check-static.js'];
let root;

function run(script) {
    const result = spawnSync(process.execPath, [join(root, 'scripts', script)], { cwd: root, encoding: 'utf8' });
    return [result.status, result.stderr];
}

function writeJson(path, value) {
    writeFileSync(join(root, path), JSON.stringify(value) + '\n');
}

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'freeocd-validation-'));
    for (const file of [...scripts.map(script => 'scripts/' + script), targetPath, indexPath, filtersPath]) {
        const dest = join(root, file);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(new URL('../' + file, import.meta.url), dest);
    }
    writeFileSync(join(root, 'public/index.html'), '<!doctype html>\n');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('target and static asset validation', () => {
    it('accepts the shipped definition including its zero flash base', () => {
        for (const script of scripts) expect(run(script)).toEqual([0, '']);
    });

    it.each([
        [{ ctrlAp: undefined }, 'ctrlAp.num'],
        [{ ctrlAp: { num: 256, idr: '0x32880000' } }, 'ctrlAp.num'],
        [{ ctrlAp: { num: 2, idr: '0x32880000junk' } }, 'ctrlAp.idr'],
        [{ flash: { address: '0x00000000', size: '0x0' } }, 'flash.size'],
        [{ flash: { address: '0x00000000junk', size: '0x0017D000' } }, 'flash.address'],
        [{ flash: { address: '0xffffffff', size: 2 } }, 'exceeds the 32-bit address space'],
        [{ eraseAllStatus: { ready: 0, readyToReset: 0, busy: 2, error: 3 } }, 'eraseAllStatus'],
        [{ platform: 'unknown' }, 'platform']
    ])('rejects invalid target fields %j', (patch, field) => {
        const target = JSON.parse(readFileSync(join(root, targetPath), 'utf8'));
        writeJson(targetPath, { ...target, ...patch });
        expect(run('validate-json.js')).toEqual([1, expect.stringContaining(field)]);
    });

    it.each([{}, { targets: [] }, { targets: 'nordic/nrf54/nrf54l15' }])('rejects an empty or invalid index %j', index => {
        writeJson(indexPath, index);
        expect(run('validate-json.js')).toEqual([1, expect.stringContaining('nonempty array')]);
    });

    it('rejects missing probe filters', () => {
        rmSync(join(root, filtersPath));
        expect(run('check-static.js')).toEqual([1, expect.stringContaining('missing targets/probe-filters.json')]);
    });
});
