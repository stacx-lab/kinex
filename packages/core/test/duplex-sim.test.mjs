import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createKinexRuntime, ExecCell } from '../dist/index.js'

// Use only with a dedicated Kinex-Sim LIBERO workspace and its own running graph.
const directory = process.env.KINEX_DUPLEX_LIBERO
test('LIBERO: interrupt after a gripper command, before the old target, then explicitly observe', {skip:!directory,timeout:90000}, async t => {
  const runtime = createKinexRuntime({directory})
  t.after(() => runtime.dispose())
  assert.ok((await runtime.python.status()).present)
  for (const name of ['world','gripper']) await (await runtime.devices.load(name)).ready
  const start = python => {
    const cell = new ExecCell('libero')
    cell.append(python)
    const work = runtime.tools.call('exec',{python, timeout_s:25},{sessionID:'libero',cell,ask:async()=>{}})
    return {cell,work}
  }
  const {cell,work} = start(`grip = device("gripper")
async def close_grip():
    await grip.topic("target").publish({"data":0.})
    await kinex.notify_change("target changed")
    await world.wait(1.5)
await close_grip()
await grip.topic("target").publish({"data":.04})
await world.wait(1.5)
`)
  cell.onChange = () => {
    cell.control('freeze')
    cell.control('finish')
  }
  assert.equal((await work).output,'interrupted after line 6')
  const next = start(`await world.wait(.3)
state = await device("gripper").topic("joint_state").next()
finish(float(state.position[0]))`)
  next.cell.seal()
  const result = await next.work
  assert.ok(!result.isError,result.output)
  const position = JSON.parse(result.output).result
  t.diagnostic('Measured grip position in metres: '+position)
  assert.ok(position < .01)
  const redirect = start(`await device("gripper").topic("target").publish({"data":.02})
await world.wait(1.5)
state = await device("gripper").topic("joint_state").next()
finish(float(state.position[0]))`)
  redirect.cell.seal()
  const moved = await redirect.work
  assert.ok(!moved.isError,moved.output)
  const measured = JSON.parse(moved.output).result
  t.diagnostic('Measured redirected position in metres: '+measured)
  assert.ok(Math.abs(measured - .02) < .009)
})
