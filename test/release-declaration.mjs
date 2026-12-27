// Both CLI commands consume this exact section. Never choose a release by
// prefix: a later 1.4.10 or 1.4.1-rc.1 may precede 1.4.1 in the changelog.
import { readFileSync } from 'node:fs'

function declaration(changelog, version) {
  const lines = changelog.split(/\r?\n/u)
  const heading = `## ${version}`
  let start = -1, end = lines.length, entries = 0, fence = ''
  const prose = []
  for (const [index, line] of lines.entries()) {
    // Keep fenced examples in the output, but never treat their contents as
    // headings, entry bullets or evidence of a non-empty declaration.
    if (fence) {
      const marker = line.trimEnd().replace(/^ {0,3}/u, '')
      if (marker.startsWith(fence) && [...marker].every(c => c === fence[0])) fence = ''
      continue
    }
    const opening = /^ {0,3}(`{3,}|~{3,})/u.exec(line)
    if (opening) {
      fence = opening[1]
      continue
    }
    if (/^ {0,3}#{1,2}(?:[ \t]|$)/u.test(line)) {
      if (start !== -1 && end === lines.length) end = index
      if (line.trim() === heading) {
        if (start !== -1) throw new Error(`CHANGELOG.md has duplicate "${heading}" sections`)
        start = index + 1
      }
      continue
    }
    if (start === -1 || index >= end || !line.trim()) continue
    prose.push(line.trim())
    if (/^ {0,3}[-*][ \t]+\S/u.test(line)) entries++
  }
  if (start === -1) throw new Error(`CHANGELOG.md has no "${heading}" section`)
  if (fence && end === lines.length) throw new Error(`unclosed code fence in "${heading}"`)
  if (!entries) throw new Error(`the "${heading}" section has no bullet points`)
  if (prose.join(' ').length < 40) throw new Error(`the "${heading}" section is too short to count as a declaration`)
  return { section: lines.slice(start, end).join('\n').trim(), entries }
}

export function readRelease(rawTag) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const { version } = pkg
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/u.test(version)) {
    throw new Error('package.json must declare a valid release version')
  }
  if (rawTag !== undefined && rawTag.trim().replace(/^refs\/tags\//u, '').replace(/^v/u, '') !== version) {
    throw new Error(`tag "${rawTag}" does not match package.json version ${version}`)
  }
  if (typeof pkg.engines?.dsh !== 'string' || !pkg.engines.dsh.trim()) {
    throw new Error('package.json is missing engines.dsh (the host compatibility declaration)')
  }
  if (pkg.dsh?.engines?.dsh !== pkg.engines.dsh) throw new Error('Legacy dsh.engines.dsh must match engines.dsh')
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
  return { version, engines: pkg.engines, ...declaration(changelog, version) }
}
