import { protocolDevice, inputOperation } from './fixtures/protocol.mjs'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { createKinexRuntime, PermissionDeniedError, kinexPermissionAction } from '../dist/index.js'
import { coreContribution } from '../dist/integration.js'

const globals = await mkdtemp(path.join(os.tmpdir(), 'kinex-management-home-'))
process.env.KINEX_CONFIG_DIR = path.join(globals, 'config')
after(() => rm(globals, { recursive: true, force: true }))
async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'kinex-management-'))
  const runtime = createKinexRuntime({ directory, host: { ask: async () => {} } })
  t.after(async () => { await runtime.dispose(); await rm(directory, { recursive: true, force: true }) })
  return { directory, runtime, capabilities: coreContribution(runtime) }
}
async function seed(runtime) {
  await runtime.profiles.writeManifest({ identity: { id: 'test', name: 'Test', kind: 'arm' } })
  await protocolDevice(runtime, path.dirname(path.dirname((await runtime.python.status()).project)))
}
const call = { sessionID: 'core' }

async function pythonSensor(runtime, directory, { fail = false, slowRead = false } = {}) {
  await seed(runtime)
  const marker = path.join(directory, 'unloading')
  await protocolDevice(runtime, directory, 'sensor', { loaded: true, handler: `import time
from pathlib import Path
def dispatch(action, args, cancelled):
    if action == 'unload':
        Path(${JSON.stringify(marker)}).touch()
        time.sleep(.15)
        if ${fail ? 'True' : 'False'}: raise RuntimeError('failed release')
    if action in ('read', '$sample') and cancelled.wait(${slowRead ? 2 : 0}): raise InterruptedError('cancelled')
    return {'value': 1, 'ready': True}
` })
  return marker
}

async function waitFor(file) {
  for (let attempt = 0; attempt < 200; attempt++) {
    try { await stat(file); return } catch (error) { if (error.code !== 'ENOENT') throw error }
    await delay(10)
  }
  throw new Error(`timed out waiting for ${file}`)
}

test('core profile writes preserve validation and loaded intent', async t => {
  const { runtime, directory } = await fixture(t)
  await seed(runtime)
  const write = data => runtime.tools.call('profile_write', data, call)
  assert.equal((await write({ kind: 'device', data: { name: 'sensor', loaded: true } })).isError, true)
  assert.equal((await write({ kind: 'needed', data: { item: 'access:sensor' } })).isError, true)
  await assert.rejects(runtime.profiles.writeDevice({ description: '', name: 'sensor', runtime: null }), /runtime/)
  const before = await readFile(path.join(directory, '.kinex/devices/sensor/profile.yaml'), 'utf8')
  const invalid = await write({ kind: 'device', data: { name: 'sensor', needs_calibration: 'verify connection' } })
  assert.equal(invalid.isError, true)
  assert.equal(await readFile(path.join(directory, '.kinex/devices/sensor/profile.yaml'), 'utf8'), before)
  await (await runtime.devices.load('sensor')).ready
  assert.ok(!(await write({ kind: 'device', data: { name: 'sensor', description: 'Test sensor' } })).isError)
  assert.equal((await runtime.devices.list())[0].loaded, true)
  assert.equal((await write({ kind: 'device', data: { name: 'sensor', loaded: false } })).isError, true)
})

test('profiles read back as they were written, whole at any moment', async t => {
  const { runtime, directory } = await fixture(t)
  await seed(runtime)
  for (const description of ['ends in a newline\n', 'two\n\n  lines', 'tab\t"quoted" \\ # : ', 'yes', '1.0', '???', 'long '.repeat(60)]) {
    await runtime.profiles.writeDevice({ name: 'sensor', description })
    assert.equal((await runtime.devices.list())[0].description, description)
  }
  const writes = (async () => { for (let i = 0; i < 100; i++) await runtime.profiles.writeDevice({ name: 'sensor', description: `${i}` }) })()
  let done = false
  void writes.finally(() => { done = true })
  while (!done) assert.equal((await runtime.devices.list()).length, 1)
  await writes
  assert.deepEqual((await readdir(path.join(directory, '.kinex/devices/sensor'))).filter(name => name.endsWith('.tmp')), [])
})

test('profile writing respects invocation permissions, configured denial and cancellation', async t => {
  const { runtime, capabilities, directory } = await fixture(t)
  await seed(runtime)
  await assert.rejects(capabilities.tools.call('profile_write', { kind: 'device', data: { name: 'sensor' } }, {
    directory, sessionID: 'denied', abort: new AbortController().signal,
    ask: async permission => { throw new PermissionDeniedError(permission.permission) }, questions: async () => ({}),
  }), PermissionDeniedError)
  assert.equal(kinexPermissionAction('profile_write', {}), 'allow')
  assert.equal(kinexPermissionAction('profile_write', { profile_write: 'deny' }), 'deny')
  const closed = new AbortController()
  closed.abort()
  await assert.rejects(runtime.tools.call('profile_write', { kind: 'device', data: { name: 'sensor' } }, { ...call, signal: closed.signal }))
  const noHost = createKinexRuntime({ directory })
  t.after(() => noHost.dispose())
  await assert.rejects(noHost.tools.call('profile_write', { kind: 'device', data: { name: 'sensor' } }, call), PermissionDeniedError)
})

test('skill overrides refresh and never create a nearer workspace', async t => {
  const { runtime, directory, capabilities } = await fixture(t)
  await seed(runtime)
  const skill = path.join(directory, '.kinex/skills/setup-device')
  await mkdir(skill, { recursive: true })
  await writeFile(path.join(skill, 'SKILL.md'), '---\nname: setup-device\ndescription: local\n---\nlocal procedure')
  assert.equal((await capabilities.skills.load('setup-device')).content, 'local procedure')
  assert.match((await runtime.tools.call('skill', { name: 'setup-device' }, call)).output, /local procedure/)
  await writeFile(path.join(skill, 'SKILL.md'), '---\nname: setup-device\ndescription: changed\n---\nupdated procedure')
  assert.equal((await capabilities.skills.load('setup-device')).content, 'updated procedure')
  await mkdir(path.join(directory, '.kinex/tools'), { recursive: true })
  await writeFile(path.join(directory, '.kinex/tools/profile_write.js'), 'export default {description:"collision", execute: async () => ({title:"bad", output:"bad"})}')
  assert.ok((await capabilities.tools.list()).problems.some(problem => problem.includes('profile_write')))
  const child = path.join(directory, 'nested')
  await mkdir(child)
  const nested = createKinexRuntime({ directory: child})
  t.after(() => nested.dispose())
  assert.equal((await nested.skills.load('setup-device')).content, 'updated procedure')
  await nested.context()
  assert.deepEqual(await readdir(child), [])
})

test('unregister confirms, finalizes capture and fences queued load until deletion', async t => {
  const { runtime, directory } = await fixture(t)
  const marker = await pythonSensor(runtime, directory)
  const command = coreContribution(runtime).commands.find(command => command.name === 'unregister')
  assert.match((await command.execute('sensor', { ...call, confirm: async () => false })).text, /Cancelled/)
  assert.equal((await runtime.devices.list()).length, 1)
  const removed = command.execute('sensor', { ...call, confirm: async () => true })
  await waitFor(marker)
  const load = assert.rejects(runtime.devices.load('sensor'), /unknown device/)
  await removed
  await load
  await assert.rejects(stat(path.join(directory, '.kinex/devices/sensor')), { code: 'ENOENT' })
  await runtime.recording.stop()
})

test('unregister removes unloaded nodes without starting an interpreter', async t => {
  const { runtime, directory } = await fixture(t)
  await seed(runtime)
  await runtime.profiles.writeDevice({name:'sensor', runtime:{interpreter:'/missing/python'}})
  await runtime.devices.unregister('sensor')
  assert.deepEqual(await runtime.devices.list(), [])
  await assert.rejects(stat(path.join(directory, '.kinex/python')), {code:'ENOENT'})
})

test('unregister succeeds after unloading owned nodes', async t => {
  const {runtime, directory} = await fixture(t)
  await pythonSensor(runtime, directory)
  await runtime.devices.unload('sensor')
  await runtime.devices.unregister('sensor')
  assert.deepEqual(await runtime.devices.list(), [])
})

test('failed deactivation keeps the registered profile and node', async t => {
  const { runtime, directory } = await fixture(t)
  await pythonSensor(runtime, directory, { fail: true })
  await assert.rejects(runtime.devices.unregister('sensor'), /unload failed/)
  assert.equal((await runtime.devices.list()).length, 1)
  await stat(path.join(directory, '.kinex/devices/sensor/handler.py'))
})


test('setup guides preserve discovery precedence and never inject usage', async t => {
  const {runtime, directory} = await fixture(t)
  const {readDeviceGuide, deviceGuideProfile} = await import('./fixtures/guide.mjs')
  const {resolveDeviceTemplate} = await import('../dist/device/templates.js')
  for (const entry of (await runtime.devices.templates()).filter(e => e.kind === 'template')) {
    const file = path.join(entry.directory,'DEVICE.md')
    const guide = await readDeviceGuide(file)
    assert.ok(guide.setup && guide.profile, entry.name)
    const value = await deviceGuideProfile(file)
    assert.equal(typeof value.description, 'string')
    await runtime.profiles.writeDevice(value)
  }
  const override = path.join(directory,'.kinex/device/templates/model')
  await mkdir(override,{recursive:true})
  await writeFile(path.join(override,'DEVICE.md'),'---\nname: model\ntype: model\n---\n## Setup\nprivate provisioning\n## Use\nNEVER_INJECT_USAGE\n')
  const child=path.join(directory,'child'); await mkdir(child)
  const nested=createKinexRuntime({directory:child});t.after(()=>nested.dispose())
  assert.equal((await nested.devices.templates()).find(e=>e.name==='model').directory,override)
  assert.equal((await nested.operation(()=>resolveDeviceTemplate(child,'fastwam','model'))).kind,'instance')
  assert.doesNotMatch(JSON.stringify(await nested.context()), /NEVER_INJECT_USAGE|private provisioning/)
  assert.deepEqual(await readdir(child),[])
  await assert.rejects(stat(path.join(directory,'.kinex/python')),{code:'ENOENT'})
})

test('register validates arguments and cancelled unregister preserves files', async t => {
  const { runtime, directory, capabilities } = await fixture(t)
  await seed(runtime)
  const register = capabilities.commands.find(command => command.name === 'register')
  const unregister = capabilities.commands.find(command => command.name === 'unregister')
  const context = { ...call, confirm: async () => true }
  await assert.rejects(register.execute('', context), /Usage/)
  for (const args of ['', 'all', 'sensor extra']) await assert.rejects(unregister.execute(args, context), /Usage/)
  assert.deepEqual(await unregister.choices(), ['sensor'])
  const controller = new AbortController()
  await assert.rejects(unregister.execute('sensor', { ...context, signal: controller.signal,
    confirm: async () => { controller.abort(); return true },
  }), /abort/i)
  await stat(path.join(directory, '.kinex/devices/sensor/profile.yaml'))
  const workflow = await register.execute('rgb $ARGUMENTS', context)
  assert.match(workflow.prompt, /rgb \$ARGUMENTS/)
  assert.match(workflow.prompt, /profile_write/)
  assert.equal((await runtime.devices.list()).length, 1)
})
