import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isolate, workspace } from './helpers.mjs'

const isolation = await isolate()
after(isolation.cleanup)
const { paths, settings } = await import('../dist/settings.js')

test('settings are read while another process holds their lock, and written once it is released', async t => {
  const cwd = await workspace(t)
  const file = path.join(paths().agent, 'settings.json')
  await mkdir(paths().agent, { recursive: true })
  await writeFile(file, JSON.stringify({ defaultModel: 'before' }))
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `import lockfile from 'proper-lockfile'
const unlock = lockfile.lockSync(${JSON.stringify(file)}, { realpath: false })
process.stdout.write('held')
process.stdin.once('data', () => setTimeout(unlock, 60))
process.stdin.once('end', () => {})`], { cwd: import.meta.dirname, stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => holder.kill())
  await once(holder.stdout, 'data')
  const manager = settings(cwd)
  assert.deepEqual(manager.drainErrors(), [])
  assert.equal(manager.getDefaultModel(), 'before')
  holder.stdin.end('release')
  manager.setDefaultModel('after')
  await manager.flush()
  assert.deepEqual(manager.drainErrors(), [])
  assert.equal(JSON.parse(await readFile(file, 'utf8')).defaultModel, 'after')
})
