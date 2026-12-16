#!/usr/bin/env node
// Fails when any tracked file contains a string that must never ship (names from the private
// setup this bridge was generalized from). Patterns are base64 so this file never matches itself.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const banned = ['YXJkdWQ=', 'cm9ib2I=', 'b3BlbmNvZGU=', 'RXF1aWNvbQ==', 'QlRaTw==', 'Y3Jwa28=', 'QWJkdWxsYWg=']
  .map(value => Buffer.from(value, 'base64').toString('utf8'));
const pattern = new RegExp(banned.join('|'), 'i');
const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const hits = [];
for (const file of files) {
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => { if (pattern.test(line)) hits.push(`${file}:${index + 1}`); });
}
if (hits.length) {
  process.stderr.write(`banned strings found:\n${hits.join('\n')}\n`);
  process.exit(1);
}
process.stdout.write(`check-strings: ${files.length} tracked files clean\n`);
