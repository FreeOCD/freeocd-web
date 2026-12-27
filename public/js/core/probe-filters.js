// Probe filter loader: loads known CMSIS-DAP probe vendor IDs from
// `probe-filters.json` and returns filter objects usable by
// `navigator.usb.requestDevice({filters})`.
//
// In freeocd-web, the canonical location is `public/targets/probe-filters.json`
// so that the entire `public/targets/` tree (target MCU JSONs + probe filter
// list) can be shared verbatim with sister projects such as
// `freeocd-vscode-extension` (`resources/probe-filters.json`). Target JSONs
// must not carry their own `usbFilters` field; probes are orthogonal to the
// target MCU.

import { withFetchTimeout } from './async-utils.js';

/**
 * Load the central CMSIS-DAP probe filter list.
 *
 * The JSON's `vendorIds` array may contain either of the following forms per
 * entry:
 *   - a bare hex string (legacy form): `"0x03EB"`
 *   - an object with a `vid` hex string and an optional `$comment` describing
 *     the vendor/products: `{ "vid": "0x03EB", "$comment": "Vendor — Product A / Product B" }`
 *
 * @param {string} basePath - Base path under which `probe-filters.json` lives.
 *                            Defaults to `'./targets'` which matches the
 *                            canonical location in freeocd-web; pass a
 *                            different value if embedding this loader in a
 *                            project that stores the file elsewhere.
 * @param {number} [timeoutMs] - Deadline for the request and response body
 * @returns {Promise<Array<{vendorId: number}>>} Non-empty list of filter objects.
 * @throws {Error} If the list cannot be loaded or has no valid vendor IDs.
 */
export async function loadProbeFilters(basePath = './targets', timeoutMs) {
    const url = `${basePath}/probe-filters.json`;
    const data = await withFetchTimeout(async signal => {
        let response;
        try {
            response = await fetch(url, { signal });
        } catch (err) {
            throw new Error(`Could not fetch probe filters from ${url}`, { cause: err });
        }
        if (!response.ok) {
            throw new Error(`Probe filters returned HTTP ${response.status} (${url})`);
        }
        try {
            return await response.json();
        } catch (err) {
            throw new Error('Probe filters are not valid JSON', { cause: err });
        }
    }, timeoutMs);

    const vendorIds = data && data.vendorIds;
    if (!Array.isArray(vendorIds)) {
        throw new Error('Probe filters are missing a vendorIds array');
    }

    const filters = [];
    for (const raw of vendorIds) {
        // Each entry may be a bare hex string (legacy form) or an object with
        // a `vid` hex string plus optional `$comment` describing the vendor.
        const vidStr =
            typeof raw === 'string'
                ? raw
                : raw && typeof raw === 'object'
                    ? raw.vid
                    : null;
        if (typeof vidStr !== 'string') {
            console.warn(
                `Skipping invalid vendor entry in probe-filters.json: ${JSON.stringify(raw)}`
            );
            continue;
        }
        const vid = parseInt(vidStr, 16);
        if (!/^(?:0x)?[0-9a-f]{1,4}$/i.test(vidStr) || vid === 0) {
            console.warn(`Skipping invalid vendor ID in probe-filters.json: ${vidStr}`);
            continue;
        }
        filters.push({ vendorId: vid });
    }

    if (filters.length === 0) {
        throw new Error('Probe filters contain no valid vendor IDs');
    }
    return filters;
}
