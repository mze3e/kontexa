// Only the test process gets this environment. Application startup is unchanged.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'kontexa-tests-'))
try {
  const files = readdirSync('test').filter(name => name.endsWith('.test.mjs')).sort()
  if (!files.length) throw new Error('No test files found')
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home,
    TZ: 'UTC', LANG: 'C.UTF-8'
  }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  const result = spawnSync(process.execPath,
    ['--test', ...process.argv.slice(2), ...files.map(name => join('test', name))],
    { stdio: 'inherit', env })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(home, { recursive: true, force: true })
}
