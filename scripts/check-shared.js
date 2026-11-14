'use strict';

// Every package ships its own copy of sender.js (batching, retries, the queue). They must be identical:
// change it in one package, then copy it to the others.
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', 'packages');
const copies = fs
  .readdirSync(root)
  .map((dir) => path.join(root, dir, 'sender.js'))
  .filter((file) => fs.existsSync(file));
const first = fs.readFileSync(copies[0], 'utf8');
const different = copies.filter((file) => fs.readFileSync(file, 'utf8') !== first);
if (different.length) {
  console.error(`sender.js differs from ${path.relative(root, copies[0])} in: ${different.map((f) => path.relative(root, f)).join(', ')}`);
  process.exit(1);
}
console.log(`sender.js identical in ${copies.length} packages`);
