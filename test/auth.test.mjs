import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdtemp, mkdir, readFile, writeFile, readlink, realpath, rm, stat, symlink } from 'node:fs/promises'
import path from 'node:path'
import { lock } from 'proper-lockfile'
import { prepareAuthPath } from '../dist/auth.js'

async function storage(t) {
  const root = await mkdtemp('/tmp/kinex-auth-')
  t.after(() => rm(root, { recursive: true, force: true }))
  const agent = path.join(root, 'config', 'agent')
  const state = path.join(root, 'data', 'agent')
  await mkdir(agent, { recursive: true })
  await mkdir(state, { recursive: true })
  return { agent, state, auth: path.join(agent, 'auth.json'), target: path.join(state, 'auth.json') }
}

test('credential bridge handles concurrent startup, empty SDK files and shared directories', async t => {
  const { agent, state, auth, target } = await storage(t)
  await writeFile(auth, '{}')
  await Promise.all(Array.from({ length: 4 }, () => prepareAuthPath(agent, state)))
  assert.equal(path.resolve(agent, await readlink(auth)), target)
  // A dangling link allows the SDK to create the original data file on login.
  await writeFile(auth, '{"test":"credential"}')
  assert.equal(await readFile(target, 'utf8'), '{"test":"credential"}')
  assert.equal(await prepareAuthPath(agent, state), auth)
  assert.equal(await prepareAuthPath(state, state), target)
  const release = await lock(auth, { realpath: false })
  try { assert.equal(await prepareAuthPath(agent, state), auth) }
  finally { await release() }
})

test('credential bridge preserves conflicting files and links', async t => {
  const { agent, state, auth, target } = await storage(t)
  await writeFile(target, '{"data":"untouched"}')
  const conflict = '{"other":"credential"}'
  await writeFile(auth, conflict)
  await assert.rejects(prepareAuthPath(agent, state), { name: 'AuthPathConflict' })
  assert.equal(await readFile(auth, 'utf8'), conflict)
  await writeFile(auth, 'invalid-json-secret')
  await assert.rejects(prepareAuthPath(agent, state), error => {
    assert.equal(error.name, 'AuthPathConflict')
    assert.ok(!error.message.includes('invalid-json-secret'))
    return true
  })
  await rm(auth)
  await symlink('elsewhere.json', auth)
  await assert.rejects(prepareAuthPath(agent, state), { name: 'AuthPathConflict' })
  assert.equal(await readlink(auth), 'elsewhere.json')
  assert.equal(await readFile(target, 'utf8'), '{"data":"untouched"}')
})

test('campaign help leaves the original credentials in place', async t => {
  const { agent, state, target } = await storage(t)
  await writeFile(target, '{}')
  const env = { ...process.env, KINEX_CONFIG_DIR: path.dirname(agent), KINEX_DATA_DIR: path.dirname(state) }
  const cli = fileURLToPath(new URL('../bin/kinex.mjs', import.meta.url))
  execFileSync(process.execPath, [cli, 'code-as-skill', 'run', '--help'], { env })
  await assert.rejects(readlink(target), { code: 'EINVAL' })
})

test('a surviving auth link works after the data directory or credentials are cleared', async t => {
  const { agent, state, target } = await storage(t)
  await prepareAuthPath(agent, state)
  await rm(state, { recursive: true })
  await writeFile(await prepareAuthPath(agent, state), '{}')
  await prepareAuthPath(agent, state, true)
  await rm(path.join(state, 'credentials'), { recursive: true })
  await prepareAuthPath(agent, state, true)
  assert.equal(await readFile(target, 'utf8'), '{}')
})

test('campaigns keep the original credentials and share their refresh lock with regular sessions', async t => {
  const { agent, state, auth, target } = await storage(t)
  await writeFile(target, '{"token":"original"}', { mode: 0o600 })
  const before = await stat(target)
  await Promise.all([prepareAuthPath(agent, state, true), prepareAuthPath(agent, state, true)])
  const file = path.join(state, 'credentials/auth.json')
  assert.equal(await realpath(auth), await realpath(file))
  assert.equal((await stat(file)).ino, before.ino)
  const release = await lock(auth)
  try { await assert.rejects(lock(target), { code: 'ELOCKED' }) }
  finally { await release() }
  await writeFile(file, '{"token":"updated"}')
  assert.equal(await readFile(await prepareAuthPath(agent, state), 'utf8'), '{"token":"updated"}')
})

test('a campaign never overwrites a conflicting credential file', async t => {
  const { agent, state, target } = await storage(t)
  const saved = path.join(state, 'credentials/auth.json')
  await mkdir(path.dirname(saved))
  await writeFile(saved, 'other')
  await writeFile(target, 'original')
  await assert.rejects(prepareAuthPath(agent, state, true), { name: 'AuthPathConflict' })
  assert.equal(await readFile(saved, 'utf8'), 'other')
  assert.equal(await readFile(target, 'utf8'), 'original')
})
