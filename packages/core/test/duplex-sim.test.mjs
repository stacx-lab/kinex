import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createKinexRuntime, ExecCell } from '../dist/index.js'

// Use only with a dedicated Kinex-Sim LIBERO workspace and its own running graph.
const directory = process.env.KINEX_DUPLEX_LIBERO
test('LIBERO: interrupt after a gripper command, before the old target, then explicitly observe', {skip:!directory,timeout:90000}, async t => {
  const runtime = createKinexRuntime({directory})
  t.after(() => runtime.dispose())
  assert.ok((await runtime.python.status()).present)
  for (const name of ['world','gripper','camera_agentview','camera_wrist']) await (await runtime.devices.load(name)).ready
  const exec = (python, cell) => runtime.tools.call('exec',{python,timeout_s:25},{sessionID:'libero',cell,ask:async()=>{}})
  const cell = new ExecCell()
  const python = `grip = device("gripper")
async def close_grip():
    await grip.topic("target").publish({"data":0.})
    await world.wait(1.5)
await close_grip()
await world.wait(5)
await grip.topic("target").publish({"data":.04})
await world.wait(1.5)
`
  cell.append(python)
  const cameras = new Set()
  let samples = 0
  const stop = new AbortController()
  const monitor = runtime.devices.observeCameras(async frames => {
    samples++
    for (const [name, data] of Object.entries(frames)) {
      if (Buffer.from(data,'base64').readUInt16BE(0) === 0xffd8) cameras.add(name)
    }
    if (cell.block?.start === 6 && samples >= 3 && cameras.size >= 2) cell.control('interrupt')
  },stop.signal)
  cell.seal()
  assert.equal((await exec(python,cell)).output,'interrupted at line 6')
  stop.abort()
  await monitor
  assert.deepEqual([...cameras].sort(),['camera_agentview.image','camera_wrist.image'])
  // An ordinary call can read session names and return fresh feedback without a wrapper.
  const result = await exec(`assert callable(close_grip)
await world.wait(.3)
state = await device("gripper").topic("joint_state").next()
float(state.position[0])`)
  assert.ok(!result.isError,result.output)
  const position = JSON.parse(result.output).result
  t.diagnostic('Measured grip position in metres: '+position)
  assert.ok(position < .01)
  const moved = await exec(`await device("gripper").topic("target").publish({"data":.02})
await world.wait(1.5)
state = await device("gripper").topic("joint_state").next()
float(state.position[0])`)
  assert.ok(!moved.isError,moved.output)
  const measured = JSON.parse(moved.output).result
  t.diagnostic('Measured redirected position in metres: '+measured)
  assert.ok(Math.abs(measured - .02) < .009)
})
