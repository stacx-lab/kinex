import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolate, fakeProvider, workspace } from './helpers.mjs'

const isolation = await isolate()
after(isolation.cleanup)
// Core reads KINEX_CONFIG_DIR when it is imported.
const { doctor } = await import('../dist/doctor.js')
const { createKinexRuntime } = await import('@kinex/core')
const { coreContribution } = await import('@kinex/core/integration')
const { rosReceipt } = await import('@kinex/core/python/ros-environment')
// Stand-ins for uv and pixi: `uv sync --check` exits with FAKE_UV_EXIT.
const bin = path.join(isolation.root, 'bin')
await mkdir(bin)
for (const tool of ['uv', 'pixi']) await writeFile(path.join(bin, tool), '#!/bin/sh\nexit ${FAKE_UV_EXIT:-0}\n', { mode: 0o755 })
process.env.PATH = [bin, process.env.PATH].join(path.delimiter)

const byName = checks => Object.fromEntries(checks.map(check => [check.name, check]))

test('doctor tries the sandbox, falls back to Docker and reports startup failures', async t => {
  for (const tool of ['kinex-sim', 'bwrap', 'docker']) {
    const file = path.join(bin, tool)
    await writeFile(file, '#!/bin/sh\necho "permission denied" >&2\nexit 1\n', { mode: 0o755 })
    t.after(() => rm(file))
  }
  const cwd = await workspace(t)
  const failed = byName(await doctor(cwd)).sandbox
  assert.equal(failed.status, 'warn')
  assert.match(failed.detail, /bwrap: permission denied; docker: permission denied/)
  await writeFile(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n')
  assert.deepEqual(byName(await doctor(cwd)).sandbox, { name: 'sandbox', status: 'ok', detail: 'docker' })
  assert.deepEqual(await readdir(cwd), [])
})

async function kinexWorkspace(t, python, venv) {
  const cwd = await workspace(t)
  await mkdir(path.join(cwd, '.kinex'), { recursive: true })
  await writeFile(path.join(cwd, '.kinex', 'kinex.json'), JSON.stringify({ python }))
  if (venv) {
    const executable = path.join(cwd, '.kinex', 'python', venv, 'bin', 'python3')
    await mkdir(path.dirname(executable), { recursive: true })
    await writeFile(executable, '')
  }
  return cwd
}

test('an empty workspace has no .kinex and no Python yet, and nothing is created', async t => {
  const cwd = await workspace(t)
  const checks = byName(await doctor(cwd))
  assert.equal(checks.kinex.status, 'ok')
  assert.match(checks.workspace.detail, /no \.kinex in/)
  assert.equal(checks.workspace.status, 'warn')
  assert.match(checks.python.detail, /^uv, .*: not built$/)
  assert.deepEqual([checks.devices.status, checks.devices.detail], ['ok', 'none registered'])
  assert.deepEqual(await readdir(cwd), [])
})

test('discovery from a subdirectory skips model parsing even with Python installed', async t => {
  const cwd = await kinexWorkspace(t, { provider: 'uv' })
  const nested = path.join(cwd, 'src')
  const root = path.join(cwd, '.kinex')
  const arm = path.join(root, 'devices/arm')
  const python = path.join(root, 'python/.venv/bin/python3')
  await mkdir(path.dirname(python), { recursive: true })
  await writeFile(python, `#!/bin/sh\necho "$@" >> "${cwd}/called"\nexit 1\n`, { mode: 0o755 })
  await mkdir(nested)
  await mkdir(arm, { recursive: true })
  await writeFile(path.join(arm, 'profile.yaml'), JSON.stringify({
    name: 'arm', type: 'joint', description: 'Test joint', loaded: false,
    meta: { created_at: 'today', updated_at: 'today' },
    frames: { base: { parent: null, translation_m: null, rotation_xyzw: null } },
    model: { format: 'urdf', path: 'arm.urdf', base_link: 'base', tip_links: [] },
  }))
  await writeFile(path.join(arm, 'arm.urdf'), '<robot name="arm"><link name="base"/></robot>')
  assert.equal(byName(await doctor(nested)).devices.detail, 'arm (joint)')
  const runtime = createKinexRuntime({ directory: nested })
  t.after(() => runtime.dispose())
  assert.match((await runtime.context()).devices, /arm: Test joint/)
  assert.deepEqual((await runtime.devices.operations()).map(d => d.name), ['arm'])
  const { commands } = coreContribution(runtime)
  assert.deepEqual(await commands.find(c => c.name === 'load').choices(), ['arm', 'all'])
  assert.equal((await commands.find(c => c.name === 'devices').execute('', {})).text, 'arm: joint, unloaded')
  assert.deepEqual(await runtime.devices.warmLoaded(), [])
  assert.deepEqual((await readdir(cwd)).sort(), ['.kinex', 'src'])
  assert.deepEqual(await readdir(nested), [])
})

test('a uv workspace is ready, out of sync, or missing uv', async t => {
  await fakeProvider(t, isolation.root)
  const cwd = await kinexWorkspace(t, { provider: 'uv' }, '.venv')
  const checks = byName(await doctor(cwd))
  assert.equal(checks.workspace.detail, `${path.join(cwd, '.kinex')}; config ${path.join(process.env.KINEX_CONFIG_DIR, 'kinex.json')}, ${path.join(cwd, '.kinex', 'kinex.json')}`)
  assert.deepEqual([checks.python.status, checks.python.detail], ['ok', `uv, ${path.join(cwd, '.kinex', 'python')}: ready`])
  assert.deepEqual([checks.model.status, checks.model.detail], ['ok', 'fake/test'])
  assert.deepEqual([checks.subagent.status, checks.subagent.detail], ['ok', "the session's model"])
  const nested = path.join(cwd, 'src')
  await mkdir(nested)
  assert.match(byName(await doctor(nested)).workspace.detail, /, found above .*src; config /)
  process.env.FAKE_UV_EXIT = '1'
  t.after(() => { delete process.env.FAKE_UV_EXIT })
  assert.deepEqual(byName(await doctor(cwd)).python, { name: 'python', status: 'warn',
    detail: `uv, ${path.join(cwd, '.kinex', 'python')}: out of sync with its dependencies`, fix: `Run uv sync --project ${path.join(cwd, '.kinex', 'python')}.` })
  const PATH = process.env.PATH
  process.env.PATH = path.join(isolation.root, 'nothing')
  t.after(() => { process.env.PATH = PATH })
  const missing = byName(await doctor(cwd)).python
  assert.deepEqual([missing.status, missing.fix], ['fail', 'Install uv (https://docs.astral.sh/uv/).'])
})

test('a ROS workspace says why its Python will rebuild, and when the shell sources another distro', async t => {
  const cwd = await kinexWorkspace(t, { provider: 'ros-jazzy' }, '.pixi/envs/default')
  const receipt = path.join(cwd, '.kinex', 'python', 'ros-ready.json')
  const python = async () => byName(await doctor(cwd))
  assert.match((await python()).python.detail, /: its last build did not finish$/)
  await writeFile(receipt, JSON.stringify({ distro: 'humble' }))
  assert.match((await python()).python.detail, /: built for ROS humble$/)
  await writeFile(receipt, await rosReceipt('jazzy', []))
  const ready = await python()
  assert.deepEqual([ready.python.status, ready.python.detail], ['ok', `ros-jazzy, ${path.join(cwd, '.kinex', 'python')}: ready, custom_interfaces current`])
  assert.equal(ready.ros, undefined)
  process.env.ROS_DISTRO = 'humble'
  t.after(() => { delete process.env.ROS_DISTRO })
  assert.equal((await python()).ros.fix, 'If your robot or simulator runs humble, set {"python": {"provider": "ros-humble"}} in .kinex/kinex.json.')
})

test('kinex doctor fails on a broken profile and an unknown subagent model, and prints JSON', async t => {
  const cwd = await kinexWorkspace(t, { provider: 'uv' })
  await mkdir(path.join(cwd, '.kinex', 'devices', 'arm'), { recursive: true })
  await writeFile(path.join(cwd, '.kinex', 'devices', 'arm', 'profile.yaml'), 'type: nonsense\n')
  await writeFile(path.join(process.env.KINEX_CONFIG_DIR, 'subagent.json'), JSON.stringify({ model: 'nowhere/model' }))
  t.after(() => writeFile(path.join(process.env.KINEX_CONFIG_DIR, 'subagent.json'), '{}'))
  const entry = fileURLToPath(new URL('../bin/kinex.mjs', import.meta.url))
  const failed = await promisify(execFile)(process.execPath, [entry, 'doctor', '--json'], { cwd, env: process.env }).then(() => assert.fail('doctor passed'), error => error)
  assert.equal(failed.code, 1)
  const checks = byName(JSON.parse(failed.stdout))
  assert.equal(checks.devices.status, 'fail')
  assert.match(checks.devices.detail, /^arm: invalid profile/)
  assert.deepEqual([checks.subagent.status, checks.subagent.detail], ['fail', 'nowhere/model is not a known model'])
})
