#!/usr/bin/env node

// Validates all JSON files under public/targets/.
//
// Every file is checked for:
//   - valid JSON syntax
//   - no UTF-8 BOM
//   - trailing newline
//
// Target MCU definition files (public/targets/<platform>/<family>/<mcu>.json)
// are additionally checked for schema conformance — see validateTargetDef()
// below. The top-level index.json and probe-filters.json are recognized by
// name and exempted from the target schema check.

const fs = require("fs");
const path = require("path");

const KNOWN_CAPABILITIES = new Set(["flash", "verify", "recover", "rtt"]);
const KNOWN_PLATFORMS = new Set(["nordic"]);
const REQUIRED_STRING_FIELDS = ["id", "name", "platform", "description"];
const ADDRESS_SPACE_SIZE = 0x100000000;

function findJsonFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findJsonFiles(fullPath));
    } else if (entry.name.endsWith(".json")) {
      results.push(fullPath);
    }
  }
  return results;
}

// A target MCU JSON lives at public/targets/<platform>/<family>/<mcu>.json —
// i.e. three path segments below public/targets/. Top-level files such as
// index.json and probe-filters.json are not target definitions.
function isTargetDef(file, targetDir) {
  const rel = path.relative(targetDir, file);
  const parts = rel.split(path.sep);
  return parts.length === 3 && parts.every((p) => p.length > 0);
}

function uint32(value) {
  if (typeof value === "string" && /^0x[0-9a-f]{1,8}$/i.test(value)) {
    value = Number(value);
  }
  return Number.isInteger(value) && value >= 0 && value < ADDRESS_SPACE_SIZE
    ? value
    : undefined;
}

function validateTargetIndex(index) {
  if (!Array.isArray(index?.targets) || index.targets.length === 0) {
    return ["`targets` must be a nonempty array"];
  }
  if (index.targets.some((id) => typeof id !== "string" || !/^[\w-]+\/[\w-]+\/[\w-]+$/.test(id))) {
    return ["`targets` entries must use platform/family/mcu IDs"];
  }
  if (new Set(index.targets).size !== index.targets.length) {
    return ["`targets` entries must be unique"];
  }
  return [];
}

// Returns an array of human-readable error strings; empty array = pass.
function validateTargetDef(def, file, targetDir) {
  if (!def || typeof def !== "object" || Array.isArray(def)) {
    return ["target definition must be an object"];
  }
  const errors = [];

  for (const field of REQUIRED_STRING_FIELDS) {
    if (typeof def[field] !== "string" || def[field].length === 0) {
      errors.push(`missing or non-string required field \`${field}\``);
    }
  }

  if (!KNOWN_PLATFORMS.has(def.platform)) {
    errors.push("`platform` must identify a supported platform");
  }

  const flashAddress = uint32(def.flash?.address);
  const flashSize = uint32(def.flash?.size);
  if (flashAddress === undefined) errors.push("`flash.address` must be an unsigned 32-bit address");
  if (!flashSize) errors.push("`flash.size` must be a positive unsigned 32-bit size");
  if (flashAddress + flashSize > ADDRESS_SPACE_SIZE) errors.push("flash range exceeds the 32-bit address space");

  if (def.platform === "nordic") {
    const ctrlApNum = def.ctrlAp?.num;
    if (!Number.isInteger(ctrlApNum) || ctrlApNum < 0 || ctrlApNum > 255) {
      errors.push("`ctrlAp.num` must be an integer from 0 to 255");
    }
    if (typeof def.ctrlAp?.idr !== "string" || !uint32(def.ctrlAp.idr)) {
      errors.push("`ctrlAp.idr` must be a nonzero unsigned 32-bit hex string");
    }
    const eraseStates = ["ready", "readyToReset", "busy", "error"].map(state => def.eraseAllStatus?.[state]);
    if (eraseStates.some(state => !Number.isInteger(state) || state < 0 || state > 0xffffffff)
      || new Set(eraseStates).size !== eraseStates.length) {
      errors.push("`eraseAllStatus` must define four distinct unsigned 32-bit status codes");
    }
  }

  // `id` must match the file path (e.g. "nordic/nrf54/nrf54l15").
  const expectedId = path
    .relative(targetDir, file)
    .replace(/\.json$/i, "")
    .split(path.sep)
    .join("/");
  if (typeof def.id === "string" && def.id !== expectedId) {
    errors.push(
      `\`id\` "${def.id}" does not match the file path — expected "${expectedId}"`
    );
  }

  if (!Array.isArray(def.capabilities)) {
    errors.push(
      "missing `capabilities` array — every target must declare which UI " +
        "features (flash/verify/recover/rtt) it supports"
    );
  } else {
    if (def.capabilities.length === 0) {
      errors.push("`capabilities` is empty — declare at least one capability");
    }
    const unknown = def.capabilities.filter((c) => !KNOWN_CAPABILITIES.has(c));
    if (unknown.length > 0) {
      errors.push(
        `\`capabilities\` contains unknown value(s): ${unknown
          .map((c) => `"${c}"`)
          .join(", ")}. Known values: ${[...KNOWN_CAPABILITIES]
          .map((c) => `"${c}"`)
          .join(", ")}`
      );
    }
    const duplicates = def.capabilities.filter(
      (c, i) => def.capabilities.indexOf(c) !== i
    );
    if (duplicates.length > 0) {
      errors.push(
        `\`capabilities\` contains duplicate value(s): ${[
          ...new Set(duplicates),
        ]
          .map((c) => `"${c}"`)
          .join(", ")}`
      );
    }
  }

  // Probe USB filters are now managed centrally in
  // public/targets/probe-filters.json; target JSONs must not carry their own.
  if (Object.prototype.hasOwnProperty.call(def, "usbFilters")) {
    errors.push(
      "`usbFilters` is no longer allowed in target definitions — add the " +
        "vendor ID to public/targets/probe-filters.json instead (see " +
        "CONTRIBUTING.md \u201cAdding a New CMSIS-DAP Probe Vendor ID\u201d)"
    );
  }

  return errors;
}

const publicDir = path.join(__dirname, "..", "public");
const targetDir = path.join(publicDir, "targets");

// probe-filters.json now lives under public/targets/, so the recursive
// findJsonFiles() walk below already picks it up.
const files = findJsonFiles(targetDir);
const indexFile = path.join(targetDir, "index.json");
let hasError = !files.includes(indexFile);
if (hasError) console.error(`✗ ${path.relative(process.cwd(), indexFile)}: missing target index`);

for (const file of files) {
  const rel = path.relative(process.cwd(), file);
  let content;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch (err) {
    console.error(`\u2717 ${rel}: ${err.message}`);
    hasError = true;
    continue;
  }

  // Check for UTF-8 BOM
  if (content.charCodeAt(0) === 0xfeff) {
    console.error(`\u2717 ${rel}: contains BOM`);
    hasError = true;
    continue;
  }

  // Check the file ends with a newline
  if (!content.endsWith("\n")) {
    console.error(`\u2717 ${rel}: missing trailing newline`);
    hasError = true;
    continue;
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    console.error(`\u2717 ${rel}: ${err.message}`);
    hasError = true;
    continue;
  }

  const errors = file === indexFile ? validateTargetIndex(parsed)
    : isTargetDef(file, targetDir) ? validateTargetDef(parsed, file, targetDir) : [];
  if (errors.length > 0) {
    console.error(`\u2717 ${rel}:`);
    for (const e of errors) {
      console.error(`    - ${e}`);
    }
    hasError = true;
    continue;
  }

  console.log(`\u2713 ${rel}`);
}

if (hasError) {
  process.exit(1);
}

console.log(`\nValidated ${files.length} JSON file(s)`);
