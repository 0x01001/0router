#!/usr/bin/env node
// Prepare an installed 9router launcher package.json for `npm install`:
// cli/package.json carries local-only specs (e.g. "9router-app": "file:..")
// that would resolve against the global npm dir, so drop them, plus
// devDependencies. Prints the dropped names (comma-separated) to stdout.
"use strict";
const fs = require("fs");

const pkgPath = process.argv[2];
if (!pkgPath) {
  console.error("usage: prepare-launcher-package.cjs <package.json>");
  process.exit(2);
}

const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const dropped = [];
for (const key of ["dependencies", "optionalDependencies"]) {
  for (const [name, spec] of Object.entries(pkg[key] || {})) {
    if (/^(file|link|workspace|portal):/.test(String(spec))) {
      delete pkg[key][name];
      dropped.push(name);
    }
  }
}
delete pkg.devDependencies;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
if (dropped.length) process.stdout.write(dropped.join(", ") + "\n");
