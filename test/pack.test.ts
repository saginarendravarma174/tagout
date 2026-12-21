import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// What `npm publish` would upload. The package must hold the built program,
// the README, the licence and package.json, and nothing else: no source notes,
// no tests, no scripts, and never a wallet file.
//
// It needs the built files, so it runs with `pnpm test:build` (which sets
// TAGOUT_CLI) and is skipped by `pnpm test`.

const ROOT = join(import.meta.dirname, '..')
const built = Boolean(process.env.TAGOUT_CLI)

function packedFiles(): string[] {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  const [report] = JSON.parse(out) as [{ files: { path: string }[] }]
  return report.files.map((f) => f.path).sort()
}

describe.skipIf(!built)('the npm package', () => {
  it('holds only the built program, the README, the licence and package.json', () => {
    const sources = readdirSync(join(ROOT, 'src')).filter((f) => f.endsWith('.ts'))
    const expected = [
      'LICENSE',
      'README.md',
      'package.json',
      ...sources.flatMap((f) => [`dist/${f.replace(/\.ts$/, '.js')}`, `dist/${f.replace(/\.ts$/, '.d.ts')}`]),
    ].sort()
    expect(packedFiles()).toEqual(expected)
  })

  it('can be published, and names the repository it is built from', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    expect(pkg.private).toBeUndefined()
    // npm checks this address against the repository that publishes.
    expect(pkg.repository.url).toBe('git+https://github.com/saginarendravarma174/tagout.git')
    expect(pkg.bin.tagout).toBe('dist/cli.js')
    // Exact versions: a new release of a dependency reaches users only
    // through a new release of this package.
    for (const [name, version] of Object.entries(pkg.dependencies)) {
      expect(version, name).toMatch(/^\d+\.\d+\.\d+$/)
    }
  })

  it('starts the command with Node', () => {
    expect(readFileSync(join(ROOT, 'dist', 'cli.js'), 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true)
  })
})
