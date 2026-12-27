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

const { validateTargetDef } = require("../public/js/platform/target-validator.mjs");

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
    : isTargetDef(file, targetDir) ? validateTargetDef(parsed, path.relative(targetDir, file)
      .replace(/\.json$/i, "").split(path.sep).join("/")) : [];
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
