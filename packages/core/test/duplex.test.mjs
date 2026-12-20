import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { createKinexRuntime, ExecCell } from '../dist/index.js'
import { protocolDevice, protocolFramePython } from './fixtures/protocol.mjs'
import { useUv } from './fixtures/python.mjs'

async function setup(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'kinex-cell-'))
  await useUv(path.join(directory, '.kinex'))
  const runtime = createKinexRuntime({directory})
  t.after(async () => { await runtime.dispose(); await rm(directory, {recursive:true, force:true}) })
  await protocolFramePython(runtime)
  function start(python, sessionID = 's', ask = async () => {}) {
    const cell = new ExecCell()
    cell.append(python)
    const result = runtime.tools.call('exec', {python, timeout_s: 10}, {sessionID, cell, ask})
    return { cell, result }
  }
  async function run(python, sessionID) {
    const {cell, result} = start(python, sessionID)
    cell.seal()
    const reply = await result
    assert.ok(!reply.isError, reply.output)
    return JSON.parse(reply.output).result
  }
  const file = name => path.join(directory, name)
  const wait = async check => {
    for (let i=0; i<500; ++i) {
      if (await check()) return
      await delay(10)
    }
    assert.fail('expected cell progress')
  }
  return {start, run, file, wait, runtime, directory}
}

test('a camera observer without devices starts no Python and ends on disposal', async t => {
  const directory = await mkdtemp(path.join(tmpdir(),'kinex-observe-'))
  const runtime = createKinexRuntime({directory})
  t.after(async () => { await runtime.dispose(); await rm(directory,{recursive:true,force:true}) })
  const controller = new AbortController()
  const monitor = runtime.devices.observeCameras(async () => assert.fail('unexpected camera sample'),controller.signal)
  await delay(40)
  await assert.rejects(stat(path.join(directory,'.kinex','python')),{code:'ENOENT'})
  await runtime.dispose()
  await monitor
})

test('exec executes a prefix before seal and retains real Python names across cells', async t => {
  const {start, run, file, wait} = await setup(t)
  const {cell, result} = start('from pathlib import Path\nPath("started").touch()\n')
  await wait(() => stat(file('started')).catch(() => false))
  cell.append('if False:\n    raise RuntimeError()\n')
  await delay(20)
  for (const c of 'else:\n    x = (\n      4 + 2\n    )\nasync def double(n):\n    return n * 2\nvalue = await double(x)\nfinish(value)') cell.append(c)
  cell.seal()
  const reply = await result
  assert.ok(!reply.isError, reply.output)
  assert.equal(JSON.parse(reply.output).result, 12)
  assert.equal(await run('finish(await double(value))'), 24)
  assert.equal(await run('finish("value" in globals())','other'), false)
})

test('a device and its operations kept in inline names work in later calls', async t => {
  const {run, runtime, directory} = await setup(t)
  await protocolDevice(runtime, directory, 'sensor', {loaded: true})
  assert.equal(await run('sensor = device("sensor")\nread = sensor.topic("read")\nwrite = sensor.service("write")\nfinish(read.spec["endpoint"])'), '/test/read')
  // The call that made them closed its scope: they take this call's.
  assert.deepEqual(await run('from kinex.communication import scope\nfinish([sensor.topic("read").spec["endpoint"], read.scope is scope(), write.scope is scope()])'),
    ['/test/read', true, true])
})

test('freeze holds the next block even if the current operation finishes while deciding', async t => {
  const {start, run, file, wait} = await setup(t)
  const {cell, result} = start('from pathlib import Path\nif True:\n    await asyncio.sleep(.2)\n    x = 1\nPath("old").touch()\nfinish()\n')
  cell.seal()
  await wait(() => cell.block?.start === 2)
  cell.control('freeze')
  await delay(320)
  cell.control('interrupt')
  assert.equal((await result).output, 'interrupted after line 4')
  await assert.rejects(stat(file('old')), {code:'ENOENT'})
  assert.equal(await run('finish(123)'),123)
})

test('hard interruption is location only and does not flush incomplete tails or stdout', async t => {
  const {start, run, wait} = await setup(t)
  const {cell, result} = start('x = 17\nprint("do not expose this")\nawait asyncio.sleep(30)\nx = 9')
  await wait(() => cell.block?.start === 3)
  cell.control('interrupt')
  const prefix = cell.source
  cell.append('99\n')
  assert.equal(cell.source, prefix)
  const reply = await result
  assert.equal(reply.output, 'interrupted at line 3')
  assert.ok(!reply.attachments && !reply.isError)
  assert.equal(await run('finish(x)'), 17)
})

test('a loop is one uninstrumented block that still stops at its running line', async t => {
  const {start, wait} = await setup(t)
  const {cell, result} = start('n = 0\nfor i in range(10**9):\n    n += 1\n    await asyncio.sleep(0)\n')
  const blocks = []
  let block
  Object.defineProperty(cell, 'block', {get: () => block, set: value => { block = value; blocks.push(value) }})
  cell.seal()
  await wait(() => cell.block?.start === 2)
  await delay(100)
  cell.control('interrupt')
  assert.equal((await result).output, 'interrupted at line 4')
  assert.deepEqual(blocks, [{start:1, end:1}, {start:2, end:4}])
})

test('a function the block calls reports the call, and kept functions trace back to their own source', async t => {
  const {start, run, wait} = await setup(t)
  assert.equal(await run('\n\nasync def nap():\n    await asyncio.sleep(30)\ndef boom():\n    raise ValueError("boom")\nfinish(1)'), 1)
  const {cell, result} = start('x = 1\nawait nap()\n')
  cell.seal()
  await wait(() => cell.block?.start === 2)
  await delay(50)
  cell.control('interrupt')
  assert.equal((await result).output, 'interrupted at line 2')
  const broken = start('x = 2\nboom()\n')
  broken.cell.seal()
  const error = JSON.parse((await broken.result).output).error
  assert.match(error, /File "<exec>", line 2, in <module>\n\s+boom\(\)/)
  assert.match(error, /File "<exec \d+>", line 6, in boom\n\s+raise ValueError\("boom"\)/)
})

test('permission denial, interrupted before dispatch, exceptions and explicit finish', async t => {
  const {start, run, file} = await setup(t)
  const denied = start('open("bad", "w")\n', 's', async () => { throw Error('denied') })
  assert.equal((await denied.result).isError, true)
  const early = start('open("bad", "w")\n')
  early.cell.control('interrupt')
  assert.equal((await early.result).output, 'interrupted before execution')
  const broken = start('x = 42\nif broken\n')
  broken.cell.seal()
  assert.match((await broken.result).output,/SyntaxError/)
  assert.equal(await run('finish(x)\nopen("bad", "w")\n'),42)
  await assert.rejects(readFile(file('bad')), {code:'ENOENT'})
})

test('multiline cancellation runs finally and leaves no pending tasks', async t => {
  const {start, run, file, wait} = await setup(t)
  const {cell, result} = start(`from pathlib import Path
async def later():
    await asyncio.sleep(.5)
    Path("late").touch()
task = asyncio.create_task(later())
try:
    for i in range(2):
        await asyncio.sleep(
            30
        )
finally:
    Path("cleanup").touch()`)
  cell.seal()
  await wait(() => cell.block?.start === 6)
  await delay(50)
  cell.control('interrupt')
  assert.equal((await result).output,'interrupted at lines 8-10')
  await stat(file('cleanup'))
  assert.equal(await run('finish(task.cancelled())'), true)
})

test('a noncooperative program loses its runtime and cannot leave stale names', {timeout:15000}, async t => {
  const {start, run, wait} = await setup(t)
  const {cell, result} = start('import time\nstale = 1\ntime.sleep(30)\n')
  await wait(() => cell.block?.start === 3)
  cell.control('interrupt')
  assert.equal((await result).output, 'interrupted')
  assert.equal(await run('finish("stale" in globals())'), false)
})

test('character deltas cross the runtime boundary only at line endings or seal', () => {
  const cell = new ExecCell()
  const frames = []
  cell.append('x = ')
  cell.connect((command,text) => frames.push([command,text]))
  for (const c of '1\ny = 2\nx + y') cell.append(c)
  assert.deepEqual(frames, [['append','x = 1\n'],['append','y = 2\n']])
  cell.seal()
  assert.deepEqual(frames.at(-1), ['seal','x + y'])
})
