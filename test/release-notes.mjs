#!/usr/bin/env node
// Turn the CHANGELOG section for a release into the GitHub Release body.
// The release workflow calls this with the tag, so every release page carries
// the same declaration the CHANGELOG and the package version point at.
import { writeFileSync } from 'node:fs'
import { readRelease } from './release-declaration.mjs'

let release
try {
  release = readRelease(process.argv[2])
} catch (error) {
  console.error(`release-notes: FAILED — ${error.message}`)
  process.exit(1)
}

const { version, section, entries } = release
const body = `${section}

---

安装：\`dsh plugin --profile desktop add dsh-interim-narration\`

版本与发布规则见 [VERSIONING.md](https://github.com/ws1234567891011/dsh-interim-narration/blob/v${version}/VERSIONING.md)；npm 上的同一版本：https://www.npmjs.com/package/dsh-interim-narration/v/${version}
`

writeFileSync(new URL('../release-notes.md', import.meta.url), body, 'utf8')
console.log(`release-notes: OK — v${version}, ${entries} entries, ${body.length} characters`)
