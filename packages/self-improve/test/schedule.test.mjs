import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { renderStatus, scan, stepLimits } from '../dist/strategies/code-as-skill/records.js'
import { admit, next } from '../dist/strategies/code-as-skill/scheduler.js'
import { Refused } from '../dist/common/schedule.js'
import { claimFile, configFile, continuedFile, promptFile, resultFile, sessionFile } from '../dist/common/layout.js'
import { commandLine, instruction, launchOptions } from '../dist/common/sim.js'
import { continueSession, continuedFrom, distillTurns } from '../dist/strategies/code-as-skill/distill.js'
import { usage } from '../dist/common/job.js'
import { createLibrary, publish } from '../dist/strategies/code-as-skill/library.js'

const data = await mkdtemp(path.join(tmpdir(), 'kinex-gpu-claims-'))
process.env.KINEX_DATA_DIR = data
after(() => rm(data, { recursive: true, force: true }))

async function directory(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'kinex-self-improve-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
const put = async (file, text) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, text) }

test('the step limit of a task is known from a trial the simulator ended at it', () => {
  const trial = (task, reason, steps, worldS) => ({ id: 't', phase: 'train', task, robot: 'r', library: 'L0', timeoutS: 1, status: 'done', reason, steps, ...(worldS === undefined ? {} : { worldS }) })
  const limits = stepLimits({ versions: [], distillations: [], fresh: [], trials: [
    trial('door', 'timeout', 450, 22.5), trial('door', 'success', 300, 15), trial('lid', 'stopped', 200, 10), trial('oven', 'timeout', 300), trial('oven', 'timeout', 310, 15.5)] })
  assert.deepEqual([...limits], [['door', { steps: 450, worldS: 22.5 }], ['oven', { steps: 310, worldS: 15.5 }]])
})

test('an instruction is the task description kinex-sim states, and says where it came from', () => {
  // kinex-sim describe --domain-id N --json: the task, the seed, the instruction and what else the simulator states.
  assert.deepEqual(instruction({ task: 'OpenCabinet', seed: 101, instruction: ' Open the cabinet doors. ' }, 'robocasa/open-cabinet'),
    { text: 'Open the cabinet doors.', source: 'simulator' })
  assert.deepEqual(instruction({ task: 'align_blocks', seed: 3, instruction: 'Align the blocks.', detailed_instruction: 'Put the red block left of the blue one.\nKeep both on the mat.' }, 'robodojo/align-blocks'),
    { text: 'Align the blocks.\n\nDetailed instruction:\nPut the red block left of the blue one.\nKeep both on the mat.', source: 'simulator' })
  // A simulator that states none, or a run that could not be described: the task's name, and that it is one.
  assert.deepEqual(instruction({ task: 'pick_up-the-bowl', seed: 0 }, 'libero/pick_up-the-bowl'), { text: 'pick up the bowl', source: 'task name' })
  assert.deepEqual(instruction(undefined, 'libero/pick_up-the-bowl'), { text: 'pick up the bowl', source: 'task name' })
})

test('a candidate that fails the check gets repair turns that are shown what it found', async t => {
  const root = await directory(t)
  const workspace = path.join(root, 'workspace')
  const brief = path.join(workspace, 'library/payload/brief.md')
  const distillation = { prompt: 'DISTILL', deadline: Date.now() + 60000 }
  const submit = () => publish(root, path.join(workspace, 'library'), { parent: 'L0', source: 'd001' })
  await createLibrary(root)
  const prompts = []
  // The first turn leaves a brief that is too long, the first repair still does, the second mends it.
  const turn = async (prompt, deadline) => {
    if (prompts.length) assert.ok(deadline > Date.now() + 1700 * 1000, 'a repair turn has half an hour')
    prompts.push(prompt)
    await put(brief, prompts.length < 3 ? 'x'.repeat(2001) : 'Short.\n')
    return { status: 'done' }
  }
  assert.deepEqual(await distillTurns(distillation, turn, submit), { status: 'done', repairs: 2, problems: [], version: 'L1' })
  assert.equal(prompts[0], 'DISTILL')
  assert.match(prompts[1], /^The driver found these problems[^]*\n\npayload\/brief\.md: 1 lines and 2001 characters, at most 15 lines and 2000 characters\n\nThis turn is short: it ends at 20\d\d-[^]*Do not redo the analysis\.$/)

  await t.test('two repairs are the most, and a turn that did not end is not repaired', async () => {
    const stubborn = []
    assert.deepEqual(await distillTurns({ ...distillation }, async prompt => { stubborn.push(prompt); await put(brief, 'x'.repeat(2001)); return { status: 'done' } }, submit), { status: 'done', repairs: 2, problems: ['payload/brief.md: 1 lines and 2001 characters, at most 15 lines and 2000 characters'] })
    assert.equal(stubborn.length, 3)
    assert.deepEqual(await distillTurns({ ...distillation }, async () => ({ status: 'timeout' }), () => assert.fail('published on timeout')), { status: 'timeout', repairs: 0 })
    await put(brief, 'Short.\n')
    assert.deepEqual(await distillTurns({ ...distillation }, async () => ({ status: 'done' }), submit), { status: 'done', repairs: 0, problems: [], version: 'L2' })
  })
})

// A run's folder as the driver creates it. A job is opened by the process that does it, here this one, so it
// counts as running until it is finished: a result, and a claim whose process is gone.
async function scheduledRun(t, config) {
  const root = await directory(t)
  const full = { selection: 'the tasks', robot: 'arm', rounds: 2, parallel: 2, trialsPerTask: 2, newTasksPerRound: 2, trainSeeds: [1, 2], testSeeds: [8, 9], trialTimeoutS: 60, distillTimeoutS: 60, command: 'kinex-sim', ...config }
  await put(configFile(root), JSON.stringify(full))
  await createLibrary(root)
  return { root, config: full }
}
const finish = async (job, result) => {
  await put(claimFile(job.directory), JSON.stringify({ pid: 2 ** 22 + 1 }))
  await put(resultFile(job.directory), JSON.stringify(result))
}
const judged = success => ({ status: 'done', success, steps: 40 })

test('concurrent runs take the least occupied eligible GPU and reuse finished or abandoned slots', async t => {
  const bin = await directory(t)
  await writeFile(path.join(bin, 'nvidia-smi'), '#!/bin/sh\nprintf "0, GPU-aaaa\\n1, GPU-bbbb\\n"\n', { mode: 0o755 })
  const command = `PATH=${bin} CUDA_VISIBLE_DEVICES=1,0 kinex-sim`
  const tasks = ['a', 'b', 'c', 'd']
  const run = await scheduledRun(t, { command, tasks, newTasksPerRound: 4, parallel: 4 })
  const other = await scheduledRun(t, { command: `PATH=${bin} CUDA_VISIBLE_DEVICES=GPU-bbbb,GPU-aaaa kinex-sim`, tasks })
  const gpu = async job => JSON.parse(await readFile(path.join(job.directory, 'input.json'))).gpu
  const [a, b] = await Promise.all([admit(run, 'a'), admit(other, 'a')])
  const first = await gpu(a)
  const second = await gpu(b)
  assert.notEqual(first.egl, second.egl)
  const onFirst = await admit(run, 'b')
  assert.equal((await gpu(onFirst)).device, '1', 'ties follow the plan')
  await put(resultFile(a.directory), JSON.stringify(judged(true)))
  await put(claimFile(b.directory), JSON.stringify({ pid: 2 ** 22 + 1 }))
  await put(claimFile(onFirst.directory), JSON.stringify({ pid: 2 ** 22 + 1 }))
  const receipt = path.join(onFirst.directory, 'simulator.json')
  await put(receipt, JSON.stringify({ pid: process.pid, id: 'stopping' }))
  assert.equal((await gpu(await admit(run, 'c'))).device, '0', 'the abandoned worker still has a simulator on GPU 1')
  await rm(receipt)
  assert.equal((await gpu(await admit(run, 'd'))).device, '1', 'cleanup released GPU 1')
})

test('GPU discovery, inherited masks and explicit device pins reach the admitted trial', async t => {
  const bin = await directory(t)
  await writeFile(path.join(bin, 'nvidia-smi'), '#!/bin/sh\nprintf "2, GPU-aaaa\\n4, GPU-bbbb\\n"\n', { mode: 0o755 })
  const inherited = process.env.CUDA_VISIBLE_DEVICES
  const renderer = process.env.MUJOCO_EGL_DEVICE_ID
  t.after(() => {
    if (inherited === undefined) delete process.env.CUDA_VISIBLE_DEVICES
    else process.env.CUDA_VISIBLE_DEVICES = inherited
    if (renderer === undefined) delete process.env.MUJOCO_EGL_DEVICE_ID
    else process.env.MUJOCO_EGL_DEVICE_ID = renderer
  })
  delete process.env.CUDA_VISIBLE_DEVICES
  delete process.env.MUJOCO_EGL_DEVICE_ID
  const gpu = async (settings = '') => {
    const run = await scheduledRun(t, { tasks: ['a'], command: `PATH=${bin} ${settings} kinex-sim` })
    const job = await admit(run, 'a')
    return JSON.parse(await readFile(path.join(job.directory, 'input.json'))).gpu
  }
  assert.deepEqual(await gpu(), { device: '2', egl: '2' })
  assert.deepEqual(await gpu(), { device: '4', egl: '4' })
  process.env.CUDA_VISIBLE_DEVICES = 'GPU-bbbb'
  assert.deepEqual(await gpu(), { device: 'GPU-bbbb', egl: '4' })
  assert.deepEqual(await gpu('CUDA_VISIBLE_DEVICES=2,4 MUJOCO_EGL_DEVICE_ID=4'), { device: '4', egl: '4' })
  assert.equal(await gpu('CUDA_VISIBLE_DEVICES='), undefined)
})

test('a plan says how kinex-sim is run: the command with its environment, and launch options that leave the method alone', () => {
  assert.deepEqual(commandLine('kinex-sim'), { file: 'kinex-sim', first: [], env: {} })
  assert.deepEqual(commandLine('CUDA_VISIBLE_DEVICES=1 MUJOCO_GL=egl uv run --project /sim kinex-sim'),
    { file: 'uv', first: ['run', '--project', '/sim', 'kinex-sim'], env: { CUDA_VISIBLE_DEVICES: '1', MUJOCO_GL: 'egl' } })
  assert.deepEqual(launchOptions(['--split', 'target', '--record=/tmp/videos']), ['--split', 'target', '--record=/tmp/videos'])
  assert.deepEqual(launchOptions(), [])
  for (const fixed of ['--execution-mode', '--early-stop', '--detach', '--domain-id', '--seed', '--json'])
    assert.throws(() => launchOptions(['--split', 'target', fixed]), new RegExp(`^Error: ${fixed} is not a launch option of a plan`))
  assert.throws(() => launchOptions(['--execution-mode=realtime']), /--execution-mode is not a launch option of a plan/)
})

test('a distiller continues the conversation of the latest distillation whose session ended normally, unless the run starts each anew', async t => {
  const run = await scheduledRun(t, { tasks: ['a'] })
  const distillation = async (id, status, session) => {
    const directory = path.join(run.root, 'distillations', id)
    await put(path.join(directory, 'input.json'), JSON.stringify({ base: 'L0', trials: [], fresh: [], timeoutS: 60 }))
    if (status) await put(resultFile(directory), JSON.stringify({ status }))
    if (session !== undefined) await put(sessionFile(path.join(directory, 'record')), session)
    return { id, ...(status ? { status } : {}), base: 'L0', trials: [], fresh: [], timeoutS: 60 }
  }
  const header = '{"type":"session","version":3,"id":"s1","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/elsewhere"}\n'
  assert.equal(await continuedFrom(run, []), undefined, 'the first distiller starts anew')
  const done = await distillation('d001', 'done', header)
  const failed = await distillation('d002', 'timeout', header)
  const running = await distillation('d003', undefined, header)
  assert.equal(await continuedFrom(run, [done, failed, running]), 'd001', 'one that timed out or is running is passed over')
  const empty = await distillation('d004', 'done', '')
  assert.equal(await continuedFrom(run, [done, empty]), undefined, 'one that left no session gives none to continue')
  assert.equal(await continuedFrom({ ...run, config: { ...run.config, distillerSessions: 'fresh' } }, [done]), undefined)
})

test('a continued session starts with the earlier conversation, moved to its own folder, and counts only what it used itself', async t => {
  const root = await directory(t)
  const earlier = path.join(root, 'distillations/d001/record')
  const message = tokens => JSON.stringify({ type: 'message', message: { role: 'assistant', content: 'x', usage: { input: tokens, output: 1, cost: { total: tokens / 1000 } } } })
  await put(sessionFile(earlier), ['{"type":"session","version":3,"id":"s1","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/gone/d001/workspace"}', message(100), message(200), ''].join('\n'))
  const job = { id: 'd002', directory: path.join(root, 'distillations/d002'), workspace: path.join(root, 'distillations/d002/workspace'), record: path.join(root, 'distillations/d002/record') }
  await mkdir(job.record, { recursive: true })
  await continueSession(root, 'd001', job, 'A new distillation begins')
  const lines = (await readFile(sessionFile(job.record), 'utf8')).trim().split('\n')
  assert.deepEqual(JSON.parse(lines[0]), { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: job.workspace })
  assert.deepEqual(lines.slice(1), [message(100), message(200)])
  assert.deepEqual(JSON.parse(await readFile(continuedFile(job.record), 'utf8')), { from: 'd001', lines: 3 })
  assert.equal(await readFile(promptFile(job.record), 'utf8'), 'A new distillation begins')
  // What the copied lines used was the earlier distillation's.
  assert.equal((await usage(job.record)).input, 0)
  await writeFile(sessionFile(job.record), lines.join('\n') + '\n' + message(50) + '\n')
  assert.deepEqual([(await usage(job.record)).input, (await usage(earlier)).input], [50, 300])
  await assert.rejects(continueSession(root, 'd003', job, ''), { code: 'ENOENT' })
  await put(sessionFile(path.join(root, 'distillations/d004/record')), message(1) + '\n')
  await assert.rejects(continueSession(root, 'd004', job, ''), /The session of d004 does not start with a session header/)
})

test('a trial of a row starts with what the one before it kept beyond its library, over the library it installed', async t => {
  const { continueRow } = await import('../dist/strategies/code-as-skill/trial.js')
  const { keep } = await import('../dist/strategies/code-as-skill/learned.js')
  const root = await directory(t)
  await createLibrary(root)
  const candidate = path.join(root, 'candidate')
  await put(path.join(candidate, 'payload/brief.md'), 'Short.\n')
  await put(path.join(candidate, 'payload/lib/arm.py'), '"""Arm helpers."""\ndef reach(): ...\n')
  await publish(root, candidate, { parent: 'L0', source: 'd001' })
  const { install } = await import('../dist/strategies/code-as-skill/library.js')
  const before = path.join(root, 'trials/t001')
  await put(path.join(before, 'input.json'), JSON.stringify({ wave: 1, task: 'sim/a', robot: 'arm', library: 'L1', timeoutS: 60 }))
  await install(path.join(root, 'libraries/L1'), path.join(before, 'workspace'))
  await put(path.join(before, 'workspace/.kinex/lib/arm.py'), '"""Arm helpers."""\ndef reach(): return 2\n')
  await put(path.join(before, 'workspace/.kinex/memos/table.md'), '# The table\n')
  await put(path.join(before, 'workspace/.kinex/devices/arm/profile.yaml'), 'not kept')
  // Its record was never written: what it kept is read from its workspace now.
  const next = path.join(root, 'trials/t002/workspace')
  await install(path.join(root, 'libraries/L1'), next)
  await continueRow(root, 't001', next)
  assert.equal(await readFile(path.join(next, '.kinex/lib/arm.py'), 'utf8'), '"""Arm helpers."""\ndef reach(): return 2\n')
  assert.equal(await readFile(path.join(next, '.kinex/memos/table.md'), 'utf8'), '# The table\n')
  await assert.rejects(readFile(path.join(next, '.kinex/devices/arm/profile.yaml')), { code: 'ENOENT' })
  // A trial that kept nothing beyond the library leaves the next one the library alone.
  const plain = path.join(root, 'trials/t003')
  await put(path.join(plain, 'input.json'), JSON.stringify({ wave: 1, task: 'sim/a', robot: 'arm', library: 'L1', timeoutS: 60 }))
  await install(path.join(root, 'libraries/L1'), path.join(plain, 'workspace'))
  await mkdir(path.join(plain, 'record'), { recursive: true })
  await keep(path.join(plain, 'workspace'), path.join(root, 'libraries/L1'), path.join(plain, 'record'))
  const last = path.join(root, 'trials/t004/workspace')
  await install(path.join(root, 'libraries/L1'), last)
  await continueRow(root, 't003', last)
  assert.equal(await readFile(path.join(last, '.kinex/lib/arm.py'), 'utf8'), '"""Arm helpers."""\ndef reach(): ...\n')
  await assert.rejects(continueRow(root, 't009', last), /No trial t009 to continue/)
})


test('the first round after the unlock list includes all remaining and unfinished tasks', async t => {
  const run = await scheduledRun(t, { tasks: ['a', 'b', 'c', 'd', 'e'], parallel: 4, rounds: 5, newTasksPerRound: [0, 1, 0, 2], trialsPerTask: 1 })
  for (const [wave, tasks] of [[2, ['a']], [4, ['b', 'c']], [5, ['b', 'c', 'd', 'e']]]) {
    const step = await next(run)
    assert.deepEqual(step.inputs.map(input => [input.wave, input.task]), tasks.map(task => [wave, task]))
    const first = await admit(run, tasks[0])
    const status = renderStatus(run.root, run.config, await scan(run.root), () => true)
    assert.match(status, wave === 5 ? /d: untried/ : /d: unopened/)
    if (wave === 4) assert.match(status, /c: untried/)
    await finish(first, judged(wave === 2))
    for (const task of tasks.slice(1)) await finish(await admit(run, task), judged(false))
    const distill = await admit(run)
    await finish(distill, { status: 'done', version: 'L1' })
    if (wave === 2) {
      for (const seed of run.config.testSeeds) await finish(await admit(run, 'a'), judged(true))
    }
  }
  assert.deepEqual(await next(run), { kind: 'end', reason: 'maximum rounds completed' })
})

test('a final zero delays unlocking until the next round within the round limit', async t => {
  const config = { tasks: ['a', 'b'], newTasksPerRound: [0] }
  const capped = await scheduledRun(t, { ...config, rounds: 1 })
  assert.deepEqual(await next(capped), { kind: 'end', reason: 'maximum rounds completed' })
  const run = await scheduledRun(t, { ...config, rounds: 2 })
  assert.deepEqual((await next(run)).inputs.map(t => [t.wave, t.task]), [[2, 'a'], [2, 'b']])
})

test('each round publishes before testing, and only a full set of passing test seeds retires a task', async t => {
  const run = await scheduledRun(t, { tasks: ['a', 'b', 'c'] })
  const trial = async (task, success, expected) => {
    const job = await admit(run, task)
    const input = JSON.parse(await readFile(path.join(job.directory, 'input.json')))
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(input[key], value, key)
    await finish(job, judged(success))
    return job
  }
  const a = await admit(run, 'a')
  await assert.rejects(admit(run, 'a'), Refused)
  await trial('b', true, { seed: 1, phase: 'train' })
  assert.deepEqual(await next(run), { kind: 'wait' })
  await finish(a, judged(false))
  await trial('a', true, { seed: 2, follows: a.id })
  const distill = await admit(run)
  assert.deepEqual(await next(run), { kind: 'wait' })
  await publish(run.root, path.join(run.root, 'libraries/L0'), { parent: 'L0', source: distill.id })
  await finish(distill, { status: 'done', version: 'L1' })
  for (const seed of [8, 9]) {
    for (const task of ['a', 'b']) await trial(task, task === 'a' || seed === 8, { seed, phase: 'test', library: 'L1', follows: undefined })
  }
  assert.deepEqual((await next(run)).inputs.map(t => t.task), ['b', 'c'])
  await trial('b', true, { seed: 2, phase: 'train', wave: 2 })
  await trial('c', true, { seed: 1, phase: 'train', wave: 2 })
  const last = await admit(run)
  const evidence = JSON.parse(await readFile(path.join(last.directory, 'input.json')))
  assert.equal(evidence.trials.length, 5, 'only practice enters distillation')
  await publish(run.root, path.join(run.root, 'libraries/L1'), { parent: 'L1', source: last.id })
  await finish(last, { status: 'done', version: 'L2' })
  for (const task of ['b', 'c']) for (const seed of [8, 9]) await trial(task, true, { seed, library: 'L2' })
  assert.deepEqual(await next(run), { kind: 'end', reason: 'every task passed backtesting' })
})
