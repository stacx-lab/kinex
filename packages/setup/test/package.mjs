import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const exec = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))

export async function checkSetupPackage(relocated, installed, env, setup) {
  assert.ok(!setup.files.some(file => file.path.includes('assets/builtin/device/') || file.path.includes('/setup-device/')))
  assert.ok(setup.files.some(file => file.path === 'assets/builtin/skill/calibrate-camera-intrinsics/SKILL.md'))
  assert.ok(setup.files.some(file => file.path === 'assets/builtin/skill/verify-base-motion/procedure.json'))
  assert.ok(setup.files.some(file => file.path === 'assets/lib/calibration/base.py'))
  assert.ok(!setup.files.some(file => file.path.includes('assets/python/kinex/') || file.path.endsWith('.pyc')))
  assert.ok(setup.files.some(file => file.path === 'assets/builtin/skill/calibrate-tcp-offset/SKILL.md'))
  await writeFile(path.join(relocated, 'consumer.mts'), `
import { createKinexRuntime } from '@kinex/core'
import { composeContributions, coreContribution } from '@kinex/core/integration'
import { createKinexSetup, setupContribution, setupLibRoots, setupSkillRoots, setupToolNames } from '@kinex/setup'
const runtime = createKinexRuntime({ directory: process.cwd(), builtinSkillRoots: setupSkillRoots, builtinLibRoots: setupLibRoots, reservedToolNames: setupToolNames })
const setup = createKinexSetup(runtime)
const capabilities = composeContributions([coreContribution(runtime), setupContribution(setup)])
await capabilities.tools.list()
await setup.plan.inspect()
await runtime.dispose()
`)
  await exec(process.execPath, [path.join(root, '../../node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--module', 'NodeNext', '--target', 'ES2023', '--lib', 'ES2024', '--types', 'node', 'consumer.mts'], { cwd: relocated, env })
  await exec(process.execPath, ['--input-type=module', '--eval', `
import {protocolDevice} from ${JSON.stringify(new URL('../../core/test/fixtures/protocol.mjs',import.meta.url).href)}
import assert from 'node:assert/strict'
import { copyFile, stat, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { createKinexRuntime } from '@kinex/core'
import { Assets as CoreAssets } from '@kinex/core/installation/assets'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { deviceGuideProfile } from ${JSON.stringify(new URL('../../core/test/fixtures/guide.mjs',import.meta.url).href)}
import { createKinexSetup, setupLibRoots, setupSkillRoots } from '@kinex/setup'
const runtime = createKinexRuntime({directory: process.cwd(), builtinSkillRoots: setupSkillRoots, builtinLibRoots: setupLibRoots, host: {ask: async () => {}}})
const setup = createKinexSetup(runtime)
try {
  assert.ok((await runtime.skills.load('setup-device')).info.directory.includes('node_modules'))
  await assert.rejects(stat('.kinex'), {code:'ENOENT'})
  const write = async data => {
    const result = await runtime.tools.call('profile_write', data, {sessionID:'configure'})
    assert.ok(!result.isError, result.output)
  }
  await write({kind:'robot', data:{identity:{id:'clock',name:'Clock',kind:'arm'}}})
  const template = (await runtime.devices.templates()).find(template => template.name === 'world')
  const profile = await deviceGuideProfile(path.join(template.directory, 'DEVICE.md'))
  await write({kind:'device',data:profile})
  await protocolDevice(runtime, process.cwd(), 'sensor')
  assert.equal((await setup.plan.inspect()).taskSatisfied, null)
  assert.ok(await runtime.skills.load('calibrate-tcp-offset'))
  const lib = JSON.parse((await runtime.tools.call('lib', {path:'calibration'}, {sessionID:'lib'})).output)
  assert.ok(lib.node.file.includes('node_modules') && lib.node.modules.some(module => module.name === 'camera'))
} finally {await runtime.dispose()}
`], { cwd: relocated, env })
  await rm(path.join(installed, 'node_modules/@kinex/setup'), { recursive: true })
  await exec(process.execPath, ['--input-type=module', '--eval', `
import assert from 'node:assert/strict'
import { writeFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { createKinexRuntime } from '@kinex/core'
import { urdfTree } from '@kinex/core/device/device-model'
import { protocolFramePython } from ${JSON.stringify(new URL('../../core/test/fixtures/protocol.mjs',import.meta.url).href)}
import { useUv } from ${JSON.stringify(new URL('../../core/test/fixtures/python.mjs',import.meta.url).href)}
await assert.rejects(import('@kinex/setup'), {code:'ERR_MODULE_NOT_FOUND'})
await useUv(process.env.KINEX_CONFIG_DIR)
const runtime = createKinexRuntime({directory: process.cwd(), host:{ask: async () => {}}})
try {
  const tools = (await runtime.tools.list()).tools.map(tool => tool.name)
  for (const name of ['profile_write','device','device_stop','exec','lib']) assert.ok(tools.includes(name), name)
  assert.ok(!tools.includes('devices'))
  assert.ok(!tools.includes('setup_plan'))
  assert.ok(!JSON.parse((await runtime.tools.call('lib', {}, {sessionID:'lib'})).output).node.modules.some(module => module.name === 'calibration'))
  assert.ok(await runtime.skills.load('setup-device'))
  assert.ok(!(await runtime.skills.list()).some(skill => skill.name === 'calibrate-tcp-offset'))
  assert.ok((await runtime.devices.templates()).some(template => template.name === 'fastwam'))
  await assert.rejects(stat('.kinex/python'), {code:'ENOENT'})
  // The world template's clock needs a frame host; the fake one answers without ROS.
  await protocolFramePython(runtime)
  await (await runtime.devices.load('sensor')).ready
  assert.equal((await runtime.devices.dispatch('sensor','read')).data.value,1)
  const snap = await runtime.recording.snap({sessionID:'operate',devices:['sensor']})
  assert.ok(snap.readings.sensor)
  await runtime.recording.stop()
  await runtime.devices.unload('sensor')
  // Model resolution belongs to core and runs in Kinex Python.
  const urdf = path.resolve('arm.urdf')
  await writeFile(urdf, '<robot name="arm"><link name="base"/><link name="tip"/><joint name="j" type="revolute"><parent link="base"/><child link="tip"/><axis xyz="0 0 1"/><limit lower="-1" upper="1" effort="10" velocity="1"/></joint></robot>')
  const model = await runtime.operation(() => urdfTree(process.cwd(), urdf, 'base'))
  assert.equal(model.joints[0].name, 'j')
} finally {await runtime.dispose()}
`], { cwd: relocated, env })
  assert.ok(await readFile(path.join(relocated, '.kinex/devices/world/profile.yaml'), 'utf8'))
}
