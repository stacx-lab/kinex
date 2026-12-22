import { test, after } from 'node:test'
import { useUv } from './fixtures/python.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, stat, copyFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const home = await mkdtemp(path.join(os.tmpdir(), 'kinex-python-home-'))
process.env.KINEX_CONFIG_DIR = path.join(home, 'config')
after(() => rm(home, { recursive: true, force: true }))
const { createKinexRuntime } = await import('../dist/index.js')
const { pythonRuntime } = await import('../dist/python/environment.js')
const { modelErrors } = await import('../dist/device/profile/urdf.js')
const { rosReceipt } = await import('../dist/python/ros-environment.js')
const python = execFileSync(process.env.PYTHON ?? 'python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim()

async function until(check) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (await check()) return
    await delay(10)
  }
  assert.fail('Timed out waiting for fake uv')
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'kinex-python-'))
  await useUv(path.join(directory, '.kinex'))
  const bin = path.join(directory, 'bin')
  const log = path.join(directory, 'syncs.jsonl')
  const config = path.join(directory, 'sync.json')
  const release = path.join(directory, 'release')
  await mkdir(bin)
  await writeFile(config, '{}')
  await writeFile(log, '')
  await writeFile(path.join(bin, 'uv'), `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const config = JSON.parse(fs.readFileSync(${JSON.stringify(config)}, 'utf8'));
const args = process.argv.slice(2);
if (args[0] !== 'sync' || args[1] !== '--project') process.exit(3);
const executable = path.join(args[2], '.venv/bin/python3');
fs.mkdirSync(path.dirname(executable), { recursive: true });
if (!fs.existsSync(executable)) fs.symlinkSync(${JSON.stringify(python)}, executable);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, project: args[2] }) + '\\n');
const finish = () => {
  if (config.gate && !fs.existsSync(${JSON.stringify(release)})) return setTimeout(finish, 10);
  if (config.fail) { process.stderr.write('test synchronization failed'); process.exit(2); }
};
finish();
`, { mode: 0o755 })
  const previousPath = process.env.PATH
  process.env.PATH = [bin, previousPath].filter(Boolean).join(path.delimiter)
  const runtimes = []
  const create = (options = {}) => {
    const runtime = createKinexRuntime({ directory, host: { ask: async () => {} }, ...options })
    runtimes.push(runtime)
    return runtime
  }
  const runtime = create()
  t.after(async () => {
    try { await Promise.all(runtimes.map(value => value.dispose())) }
    finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      await rm(directory, { recursive: true, force: true })
    }
  })
  const status = await runtime.python.status()
  return {
    directory, runtime, status, create,
    launch: (signal, owner = runtime) => owner.operation(() => pythonRuntime(directory, undefined, signal)),
    configure: value => writeFile(config, JSON.stringify(value)),
    release: () => writeFile(release, ''),
    calls: async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
    existing: async () => {
      await mkdir(path.dirname(status.executable), { recursive: true })
      await symlink(python, status.executable)
    },
    exec: (python = 'import sys\nfrom kinex import finish\nfinish({"python": sys.executable})\n', input = {}) => runtime.tools.call('exec', { python, ...input }, { sessionID: 'python' }),
  }
}

test('existing default Python runs repeated and concurrent exec without uv or manifest synchronization', async t => {
  const f = await fixture(t)
  await f.existing()
  // No uv can be located; the absolute Python executable must still work.
  process.env.PATH = ''
  for (let i = 0; i < 2; i++) {
    const result = await f.exec()
    assert.ok(!result.isError, result.output)
  }
  await writeFile(path.join(f.status.project, 'pyproject.toml'), 'changed; deliberately not valid TOML')
  await writeFile(path.join(f.status.project, 'uv.lock'), 'changed lockfile')
  const results = await Promise.all(Array.from({ length: 6 }, () => f.exec()))
  for (const result of results) {
    assert.ok(!result.isError, result.output)
    assert.equal(JSON.parse(result.output).result.python, f.status.executable)
  }
  assert.deepEqual(await f.calls(), [])
})

test('exec discovery is inert and default execution lazily prepares and reuses Kinex Python', async t => {
  const f = await fixture(t)
  const catalog = await f.runtime.tools.list()
  assert.ok(catalog.tools.some(tool => tool.name === 'exec'))
  assert.deepEqual(await f.calls(), [])
  await assert.rejects(stat(f.status.project), { code: 'ENOENT' })
  for (let i = 0; i < 2; i++) {
    const result = await f.runtime.tools.call('exec', { python: 'import sys; print(sys.executable)' }, { sessionID: 'python' })
    assert.ok(!result.isError, result.output)
    assert.equal(JSON.parse(result.output).output.trim(), f.status.executable)
    assert.equal((await f.calls()).length, 1)
  }
})

test('reading a device with a URDF never prepares Kinex Python; loading it does, and a failure is not tried again', async t => {
  const f = await fixture(t)
  await f.configure({ fail: true })
  const device = path.join(f.directory, '.kinex/devices/gripper')
  await mkdir(device, { recursive: true })
  await copyFile(new URL('../assets/builtin/device/templates/gripper/gripper.urdf', import.meta.url), path.join(device, 'gripper.urdf'))
  await writeFile(path.join(device, 'profile.yaml'), JSON.stringify({ name: 'gripper', type: 'gripper', description: '', loaded: false,
    model: { format: 'urdf', path: 'gripper.urdf', base_link: 'base_link' }, stop: '???', grip: '???', runtime: { nodes: [] },
    operations: { stop: { description: '', transport: 'service', direction: 'input', endpoint: '/stop', type: 'std_srvs/srv/Trigger' } },
    frames: { base: { parent: null, translation_m: null, rotation_xyzw: null } }, meta: { created_at: '', updated_at: '' } }))
  const read = async () => modelErrors.get((await f.runtime.devices.list())[0])
  assert.equal(await read(), 'Kinex Python is not prepared')
  assert.deepEqual(await f.calls(), [])
  await assert.rejects((await f.runtime.devices.load('gripper')).ready, /test synchronization failed/)
  const attempts = (await f.calls()).length
  assert.ok(attempts > 0)
  assert.equal(await read(), 'Kinex Python is not prepared')
  assert.equal((await f.calls()).length, attempts)
})

test('concurrent first use across runtimes waits for complete preparation, then reuses and recreates the environment', async t => {
  const f = await fixture(t)
  await f.configure({ gate: true })
  let completed = 0
  const first = f.launch().then(value => { completed++; return value })
  await until(async () => (await f.calls()).length === 1)
  assert.ok((await stat(f.status.executable)).isFile())
  const other = f.create()
  const followers = Array.from({ length: 5 }, () => f.launch(undefined, other).then(value => { completed++; return value }))
  await delay(50)
  assert.equal(completed, 0, 'an executable from an unfinished sync is not ready')
  await f.release()
  const results = await Promise.all([first, ...followers])
  assert.ok(results.every(value => value.executable === f.status.executable && value.present))
  assert.equal((await f.calls()).length, 1)
  await f.launch()
  assert.equal((await f.calls()).length, 1)
  await rm(f.status.venv, { recursive: true })
  await f.launch()
  assert.equal((await f.calls()).length, 2)
})

test('a failed bootstrap with a partial interpreter retries rather than declaring it ready', async t => {
  const f = await fixture(t)
  await f.configure({ fail: true })
  await assert.rejects(f.launch(), /test synchronization failed/)
  assert.ok((await stat(f.status.executable)).isFile())
  await f.configure({})
  await f.launch()
  await f.launch()
  assert.equal((await f.calls()).length, 2)
})

test('canceling a queued caller does not cancel preparation needed by other callers', async t => {
  const f = await fixture(t)
  await f.configure({ gate: true })
  const first = f.launch()
  await until(async () => (await f.calls()).length === 1)
  const canceled = new AbortController()
  const rejection = assert.rejects(f.launch(canceled.signal), /waiter canceled/)
  const survivor = f.launch()
  canceled.abort(new Error('waiter canceled'))
  await rejection
  await f.release()
  await Promise.all([first, survivor])
  assert.equal((await f.calls()).length, 1)
})

test('canceling the preparing caller stops its process and lets another runtime retry', async t => {
  const f = await fixture(t)
  await f.configure({ gate: true })
  const canceled = new AbortController()
  const rejection = assert.rejects(f.launch(canceled.signal), /owner canceled/)
  await until(async () => (await f.calls()).length === 1)
  const [{ pid }] = await f.calls()
  const survivor = f.launch(undefined, f.create())
  await f.configure({})
  canceled.abort(new Error('owner canceled'))
  await rejection
  await survivor
  assert.equal((await f.calls()).length, 2)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('explicit preparation synchronizes existing environments and execution waits for it', async t => {
  const f = await fixture(t)
  await f.existing()
  await f.configure({ gate: true })
  const explicit = f.runtime.python.prepare()
  await until(async () => (await f.calls()).length === 1)
  let finished = false
  const execution = f.launch().then(() => { finished = true })
  await delay(50)
  assert.equal(finished, false)
  await f.release()
  await Promise.all([explicit, execution])
  await f.runtime.python.prepare()
  await f.launch()
  assert.equal((await f.calls()).length, 2)
})

test('missing imports report the interpreter without synchronization or replay', async t => {
  const f = await fixture(t)
  await f.existing()
  const result = await f.exec('from pathlib import Path\nwith Path("attempts").open("a") as f: f.write("attempt\\n")\nimport kinex_dependency_that_does_not_exist\n')
  assert.equal(result.isError, true)
  assert.match(result.output, /kinex_dependency_that_does_not_exist/)
  assert.ok(result.output.includes(f.status.executable))
  assert.equal(await readFile(path.join(f.directory, 'attempts'), 'utf8'), 'attempt\n')
  assert.deepEqual(await f.calls(), [])
})

test('exec interpreter overrides are rejected without preparing another environment', async t => {
  const f = await fixture(t)
  const result = await f.exec(undefined, { interpreter: python })
  assert.equal(result.isError, true)
  assert.match(result.output, /interpreter/)
  await assert.rejects(stat(f.status.project), { code: 'ENOENT' })
  assert.deepEqual(await f.calls(), [])
})

test('ROS environment selection is inert, workspace-configured and independent of devices', async t => {
  const f = await fixture(t)
  const before = {...process.env}
  await writeFile(path.join(f.directory, '.kinex/kinex.json'), '{}')
  assert.equal((await f.runtime.python.status()).provider,'ros-jazzy')
  await writeFile(path.join(f.directory, '.kinex/kinex.json'), JSON.stringify({python:{provider:'ros-jazzy',interfaces:['../interfaces']}}))
  const status = await f.runtime.python.status()
  assert.equal(status.provider,'ros-jazzy')
  assert.equal(status.present,false)
  assert.equal(status.executable,path.join(f.directory,'.kinex/python/.pixi/envs/default/bin/python3'))
  assert.deepEqual(status.interfaces,[path.join(f.directory,'interfaces')])
  await f.runtime.tools.list()
  await f.runtime.context()
  await assert.rejects(stat(status.project),{code:'ENOENT'})
  assert.deepEqual({...process.env},before)
  // A host override follows the same precedence as other core settings.
  const override = f.create({settings:{python:{provider:'uv',interfaces:[]}}})
  assert.equal((await override.python.status()).provider,'uv')
})

test('prepared ROS exec sources its own overlays and ignores ambient Python import paths', async t => {
  const f = await fixture(t)
  await mkdir(path.join(f.directory,'.kinex'),{recursive:true})
  await writeFile(path.join(f.directory,'.kinex/kinex.json'),JSON.stringify({python:{provider:'ros-jazzy'}}))
  const status=await f.runtime.python.status()
  await mkdir(path.dirname(status.executable),{recursive:true})
  await symlink(python,status.executable)
  for(const [index,overlay] of status.overlays.entries()) {
    await mkdir(path.dirname(overlay),{recursive:true})
    await writeFile(overlay,`export KINEX_TEST_OVERLAY_${index}=own\n`)
  }
  await writeFile(path.join(status.project,'ros-ready.json'),await rosReceipt('jazzy',[]))
  const previous=process.env.PYTHONPATH
  process.env.PYTHONPATH='/must/not/inherit/simulator'
  t.after(()=>{if(previous===undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH=previous})
  const result=await f.runtime.tools.call('exec',{python:`import os, sys
from kinex import finish
assert '/must/not/inherit/simulator' not in sys.path
assert os.environ['KINEX_TEST_OVERLAY_0'] == os.environ['KINEX_TEST_OVERLAY_1'] == 'own'
finish({'python':sys.executable})`},{sessionID:'ros-python'})
  assert.ok(!result.isError,result.output)
  assert.equal(JSON.parse(result.output).result.python,status.executable)
  assert.deepEqual(await f.calls(),[])
})

test('changed ROS interface sources require preparation again', async t => {
  const f = await fixture(t)
  const interfaces = path.join(f.directory, 'interfaces/demo_interfaces')
  await mkdir(path.join(interfaces, 'srv'), {recursive:true})
  await writeFile(path.join(interfaces, 'srv/Echo.srv'), 'string text\n---\nstring text\n')
  await mkdir(path.join(f.directory, '.kinex'), {recursive:true})
  await writeFile(path.join(f.directory, '.kinex/kinex.json'), JSON.stringify({python:{provider:'ros-jazzy',interfaces:['../interfaces']}}))
  const status = await f.runtime.python.status()
  await mkdir(path.dirname(status.executable), {recursive:true})
  await symlink(python, status.executable)
  await writeFile(path.join(status.project, 'ros-ready.json'), await rosReceipt('jazzy', status.interfaces))
  assert.equal((await f.runtime.python.status()).present, true)
  await writeFile(path.join(interfaces, 'srv/Echo.srv'), 'string text\n---\nstring echoed\n')
  assert.equal((await f.runtime.python.status()).present, false)
  await writeFile(path.join(status.project, 'ros-ready.json'), await rosReceipt('jazzy', status.interfaces))
  await mkdir(path.join(interfaces, 'build/demo'), {recursive:true})
  await writeFile(path.join(interfaces, 'build/demo/Stale.srv'), '---\n')
  assert.equal((await f.runtime.python.status()).present, true)
  // Another ROS distribution needs its own preparation.
  await writeFile(path.join(f.directory, '.kinex/kinex.json'), JSON.stringify({python:{provider:'ros-humble',interfaces:['../interfaces']}}))
  assert.equal((await f.runtime.python.status()).present, false)
})
