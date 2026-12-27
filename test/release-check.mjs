#!/usr/bin/env node
/**
 * Release declaration gate.
 *
 * Every release must be declared where people look for it: a version in
 * package.json, a non-empty section for that exact version in CHANGELOG.md,
 * and a machine-checkable host compatibility range. The release workflow runs
 * this before it publishes anything, so a tag without a declaration cannot
 * ship.
 *
 * Usage:
 *   node test/release-check.mjs            # check the current version
 *   node test/release-check.mjs v1.0.0     # also require tag == version
 */
import { readRelease } from './release-declaration.mjs'

let release
try {
  release = readRelease(process.argv[2])
} catch (error) {
  console.error(`release-check: FAILED — ${error.message}`)
  process.exit(1)
}

const { version, engines, section } = release
const declaration = section.split('\n').map(line => line.trim()).filter(Boolean)
console.log(`release-check: OK`)
console.log(`  version: ${version}`)
console.log(`  host:    dsh ${engines.dsh} · node ${engines.node ?? 'n/a'}`)
if (process.argv[2] !== undefined) console.log(`  tag:     ${process.argv[2]}`)
console.log('  declaration:')
for (const line of declaration.slice(0, 6)) console.log(`    ${line}`)
if (declaration.length > 6) console.log(`    … ${declaration.length - 6} more line(s) in CHANGELOG.md`)
