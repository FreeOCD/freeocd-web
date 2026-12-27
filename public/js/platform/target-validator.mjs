const KNOWN_CAPABILITIES = new Set(["flash", "verify", "recover", "rtt"]);
const KNOWN_PLATFORMS = new Set(["nordic"]);
const REQUIRED_STRING_FIELDS = ["id", "name", "platform", "description"];
const ADDRESS_SPACE_SIZE = 0x100000000;

function uint32(value) {
  if (typeof value === "string" && /^0x[0-9a-f]{1,8}$/i.test(value)) {
    value = Number(value);
  }
  return Number.isInteger(value) && value >= 0 && value < ADDRESS_SPACE_SIZE
    ? value
    : undefined;
}

export const NVMC_OFFSETS = Object.freeze({ config: 0x504, ready: 0x400 });

function hexUint32(value) {
  return typeof value === "string" ? uint32(value) : undefined;
}

export function validateFlashController(controller) {
  const type = controller?.type;
  if (type !== "rramc" && type !== "nvmc") {
    return [`Unsupported flash controller type: ${JSON.stringify(type ?? "(missing)")}`];
  }

  const errors = [];
  const base = hexUint32(controller.base);
  if (base === undefined || base % 4 !== 0) {
    errors.push("`flashController.base` must be a word-aligned unsigned 32-bit hex address");
  }

  const checkRegister = (name, offset) => {
    if (offset === undefined || offset % 4 !== 0 || base + offset + 4 > ADDRESS_SPACE_SIZE) {
      errors.push(`\`flashController.registers.${name}.offset\` must form a word-aligned unsigned 32-bit address with the base`);
    }
  };
  if (type === "nvmc") {
    for (const [name, offset] of Object.entries(NVMC_OFFSETS)) checkRegister(name, offset);
  } else {
    const { config, ready, readyNext } = controller.registers ?? {};
    checkRegister("config", hexUint32(config?.offset));
    checkRegister("ready", hexUint32(ready?.offset));
    if (readyNext !== undefined) checkRegister("readyNext", hexUint32(readyNext?.offset));
    const enableValue = hexUint32(config?.enableValue);
    if (enableValue === undefined || (enableValue & 1) === 0) {
      errors.push("`flashController.registers.config.enableValue` must be an unsigned 32-bit hex value with WEN set");
    }
  }
  return errors;
}

export function validateTargetDef(def, expectedId) {
  if (!def || typeof def !== "object" || Array.isArray(def)) {
    return ["target definition must be an object"];
  }
  const errors = [];

  for (const field of REQUIRED_STRING_FIELDS) {
    if (typeof def[field] !== "string" || def[field].trim().length === 0) {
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
    errors.push(...validateFlashController(def.flashController));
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
          .map((c) => JSON.stringify(c))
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
