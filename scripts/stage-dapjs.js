const fs = require("node:fs");
const path = require("node:path");

const vendor = path.join(__dirname, "..", "vendor", "dapjs");
const output = path.join(__dirname, "..", "public", "lib");

fs.mkdirSync(output, { recursive: true });
fs.copyFileSync(path.join(vendor, "dist", "dap.umd.js"), path.join(output, "dap.umd.js"));
fs.copyFileSync(path.join(vendor, "LICENSE"), path.join(output, "dapjs-LICENSE.txt"));
