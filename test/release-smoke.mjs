// Exercise both release commands, not a separate approximation of either one.
// Only write synthetic changelogs and output in this invocation's own directory.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const temp = mkdtempSync(join(tmpdir(), 'narration-release-'))
const version = '1.4.1'
const engines = { dsh: '^0.3.0' }
const pkg = { version, engines, dsh: { engines } }
const change = 'Keep tool progress centered. Existing settings work without migration.'
const exact = `## ${version}\n\n- ${change}`
const neighbour = '## 1.4.10\n\n- This belongs to a later patch and must never enter the selected release.'
let cases = 0

function check(label, changelog, expected, tag = `v${version}`, manifest = pkg) {
  const dir = join(temp, String(++cases))
  mkdirSync(dir)
  mkdirSync(join(dir, 'test'))
  for (const script of ['release-check.mjs', 'release-notes.mjs', 'release-declaration.mjs']) {
    copyFileSync(new URL(script, import.meta.url), join(dir, 'test', script))
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'CHANGELOG.md'), changelog)
  const output = join(dir, 'release-notes.md')
  for (const command of ['release-check', 'release-notes']) {
    const args = tag === null ? [] : [tag]
    const result = spawnSync(process.execPath, [`test/${command}.mjs`, ...args], {
      cwd: dir, encoding: 'utf8', timeout: 10000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, expected === null ? 1 : 0, `${label}: ${command} ${result.stderr}`)
    if (expected === null) assert.match(result.stderr, new RegExp(`^${command}: FAILED`), label)
  }
  if (expected === null) return assert.equal(existsSync(output), false, label)
  const body = readFileSync(output, 'utf8')
  assert.equal(body.split('\n\n---\n')[0], expected, label)
  assert.ok(body.includes(`/v/${manifest.version}`), label)
  assert.ok(body.includes(`/blob/v${manifest.version}/VERSIONING.md`), label)
}

try {
  check('adjacent patch', `${neighbour}\n\n${exact}`, `- ${change}`)
  check('prerelease prefix', `${exact.replace(version, `${version}-rc.1`).replace(change, 'not stable')}\n${exact}`, `- ${change}`)
  check('exact prerelease ref', `## ${version}-rc.1\n- ${change}\n${exact}`, `- ${change}`, `refs/tags/v${version}-rc.1`, { ...pkg, version: `${version}-rc.1` })
  check('no tag argument', exact, `- ${change}`, null)
  check('bare version', exact, `- ${change}`, version)
  check('asterisk and CRLF', `## ${version}\r\n\r\n* ${change}\r\n\r\n${neighbour}`, `* ${change}`)
  check('inline mention', `See \`## ${version}\` below.\n${exact}`, `- ${change}`)
  const example = `~~~md\n## ${version}\n- sample\n~~~`
  check('examples and subheadings', `${exact}\n\n### Example\n${example}\n  ${neighbour}`, `- ${change}\n\n### Example\n${example}`)
  check('fenced heading alone', example, null)
  check('fenced bullet alone', `## ${version}\n\n\`\`\`md\n- ${change}\n\`\`\``, null)
  check('unclosed example', `${exact}\n\`\`\`md\n${neighbour}`, null)
  check('duplicate declaration', `${exact}\n\n${exact}`, null)
  check('prefix only', neighbour, null)
  check('empty section', `## ${version}\n\n${neighbour}`, null)
  check('inline hyphen is not a bullet', `## ${version}\n\nText - ${change}`, null)
  check('too short', `## ${version}\n- tiny`, null)
  check('mismatched tag', exact, null, 'v1.4.10')
  check('empty version tag', exact, null, 'v')
  check('missing version', '## undefined\n- ' + change, null, null, { ...pkg, version: undefined })
  check('missing host declaration', exact, null, `v${version}`, { version })
  check('inconsistent host declarations', exact, null, `v${version}`, { ...pkg, engines: { dsh: '^0.2.0' } })
  console.log(`release smoke: ${cases} paired CLI cases passed`)
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
}
