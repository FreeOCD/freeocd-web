import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const targetPath = 'public/targets/nordic/nrf54/nrf54l15.json';
const indexPath = 'public/targets/index.json';
const filtersPath = 'public/targets/probe-filters.json';
const validatorPath = 'public/js/platform/target-validator.mjs';
const archiveScript = '.github/scripts/verify_release_archive.sh';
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
    for (const file of [...scripts.map(script => 'scripts/' + script), targetPath, indexPath, filtersPath, validatorPath, archiveScript]) {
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
        [{ flash: { address: 0, size: 2 ** 32 } }, 'flash.size'],
        [{ capabilities: 'flash' }, 'capabilities'],
        [{ flashController: { type: 'unknown' } }, 'Unsupported flash controller type'],
        [{ flashController: { type: 'nvmc', base: 'garbage' } }, 'flashController.base'],
        [{ flashController: { type: 'nvmc', base: '0xFFFFFC00' } }, 'registers.config.offset'],
        [{ flashController: { type: 'rramc', base: '0x5004B000', registers: { config: { offset: '0x500', enableValue: '0x100' }, ready: { offset: 'bad' } } } },
            'registers.config.enableValue'],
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

describe('release archive validation', () => {
    it.each([
        [null, null],
        ['css/style.css', 'Missing release file: css/style.css'],
        ['js/platform/target-validator.mjs', 'missing js/platform/target-validator.mjs'],
        [targetPath.replace('public/', ''), 'missing targets/nordic/nrf54/nrf54l15.json']
    ])('checks required assets and transitive dependencies (omitted: %s)', (omitted, error) => {
        const fixture = {
            'index.html': '<link href="css/style.css"><script type="module" src="js/main.js"></script>',
            'favicon.svg': '', 'css/style.css': '', 'lib/dap.umd.js': '', 'lib/dapjs-LICENSE.txt': '',
            'js/main.js': "import './platform/target-validator.mjs';",
            ...Object.fromEntries([targetPath, indexPath, filtersPath, validatorPath].map(file =>
                [file.replace('public/', ''), readFileSync(join(root, file), 'utf8')]))
        };
        if (omitted) delete fixture[omitted];
        const archive = join(root, 'site.zip');
        const zip = spawnSync('python3', ['-c', 'import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1], "w") as z:\n for p,s in json.load(sys.stdin).items(): z.writestr(p,s)', archive],
            { input: JSON.stringify(fixture), encoding: 'utf8' });
        expect(zip.status, zip.stderr).toBe(0);
        const result = spawnSync('bash', [join(root, archiveScript), archive], { cwd: root, encoding: 'utf8' });
        expect(result.status, result.stderr).toBe(error ? 1 : 0);
        if (error) expect(result.stderr).toContain(error);
        else expect(result.stdout).toContain('Release archive contents verified');
    });
});
