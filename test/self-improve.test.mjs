import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolate, fakeProvider, sandboxOrStandIn, workspace } from './helpers.mjs'

const exec = promisify(execFile)
const entry = fileURLToPath(new URL('../bin/kinex.mjs', import.meta.url))
const isolation = await isolate()
after(isolation.cleanup)
// Background sub-agents keep their run folders in a place of their own.
process.env.PI_SUBAGENTS_TEMP_ROOT = path.join(isolation.root, 'subagents')
// Workers and distillers run in a sandbox: a real one where one can run here, else the stand-in.
await sandboxOrStandIn()
// A run belongs to the workspace it was planned in.
const runsOf = cwd => path.join(cwd, '.kinex/self-improve/code-as-skill/runs')

// A stand-in for kinex-sim: two tasks on one robot, and an episode that succeeds once the workspace has the `press` skill.
const kinexSim = fileURLToPath(new URL('./fixtures/kinex-sim.mjs', import.meta.url))

const SKILL = '---\nname: press\ndescription: How to press and open things\n---\nPush until it clicks.\n'
const call = (name, args = {}) => ({ tool: name, args })
const said = request => JSON.stringify(request.messages)
test('/code-as-skill start schedules a run by code from a plan file the user wrote, with no model in the loop but its children', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  const firstWorker = Promise.withResolvers()
  const releaseWorkers = Promise.withResolvers()
  t.after(releaseWorkers.resolve)
  const DISTILL = 'You turn the records of earlier trials'
  const state = path.join(isolation.root, 'kinex-sim-drive')
  await mkdir(state)
  fake.respond = request => {
    const text = said(request)
    const step = request.messages.filter(message => message.role === 'tool').length
    if (text.includes(DISTILL)) return [
      call('write', { path: 'library/payload/skills/press/SKILL.md', content: SKILL }),
      call('skill_check'),
      call('skill_publish'),
      { text: 'The library is ready.' },
    ][Math.min(step, 3)]
    if (text.includes('Work only in this directory')) {
      firstWorker.resolve()
      return { wait: releaseWorkers.promise, text: 'I am done.' }
    }
    return { text: 'UNEXPECTED_SESSION' }
  }
  const { FAKE_KINEX_SIM_STATE: _state, MUJOCO_EGL_DEVICE_ID: _egl, ...env } = process.env
  const invoke = (cwd, ...args) => {
    const pending = exec(process.execPath, [entry, 'run', '--auto', ...args], { cwd, env, timeout: 280000 })
    pending.child.stdin.end()
    return pending
  }
  const cwd = await workspace(t)
  const plan = { tasks: ['sim/press-button', 'sim/open-door'], rounds: 2, parallel: 2, newTasksPerRound: [2, 0], trialsPerTask: 1, trainSeeds: [3], testSeeds: [7, 9], distillerSessions: "fresh", command: `CUDA_VISIBLE_DEVICES=1,0 FAKE_KINEX_SIM_STATE=${state} ${kinexSim}`, distillTimeoutS: 600 }
  await writeFile(path.join(cwd, 'plan.json'), JSON.stringify(plan))
  const drive = invoke(cwd, '/code-as-skill start --plan plan.json')
  await Promise.race([firstWorker.promise, drive.then(() => { throw new Error('No worker started') })])
  drive.child.kill('SIGTERM')
  await assert.rejects(drive)
  const resumed = invoke(cwd, '/code-as-skill continue')
  releaseWorkers.resolve()
  const { stdout } = await resumed
  assert.match(stdout, /every task passed backtesting/)
  assert.match(stdout, /Backtests passed: 2\/2 tasks/)
  // Nobody scheduled it but code: the model was asked only by the workers and the distiller.
  assert.ok(fake.requests.length && fake.requests.every(request => said(request).includes('Work only in this directory') || said(request).includes(DISTILL)))
  const runs = runsOf(cwd)
  const root = path.join(runs, (await readdir(runs)).filter(entry => !entry.startsWith('.')).at(-1))
  const json = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'))
  const config = await json('config.json')
  assert.deepEqual([config.selection, config.trainSeeds, config.distillTimeoutS, config.trialTimeoutS], [path.join(cwd, 'plan.json'), [3], 600, 3600])
  assert.deepEqual(Object.keys(await json('scheduler.json')), ['entry', 'flags'])
  const trials = (await readdir(path.join(root, 'trials'))).sort()
  assert.equal(trials.length, 8)
  const workers = new Set()
  for (const id of trials) {
    const record = path.join(root, 'trials', id, 'record')
    const output = await readFile(path.join(record, 'output.log'), 'utf8')
    const match = /^Pi worker ([0-9a-f-]+) \(timeoutMs=(\d+)\)$/m.exec(output)
    assert.ok(match, output)
    assert.ok(Number(match[2]) > 30 * 60_000 && Number(match[2]) <= config.trialTimeoutS * 1000)
    workers.add(match[1])
    assert.match(output, /I am done\./)
    assert.match(await readFile(path.join(record, 'session.jsonl'), 'utf8'), /User ran \/load all/)
  }
  assert.equal(workers.size, trials.length)
  assert.equal(fake.requests.filter(request => said(request).includes('Work only in this directory') && !said(request).includes(DISTILL)).length, trials.length)
  const inputs = await Promise.all(trials.map(id => json(`trials/${id}/input.json`)))
  const launches = (await readdir(state)).filter(file => /^run\d+\.json$/.test(file))
  assert.equal(launches.length, inputs.length)
  for (const file of launches) {
    const { domain, task, seed, gpu, egl } = JSON.parse(await readFile(path.join(state, file)))
    const workspace = await readFile(path.join(state, 'domain' + domain), 'utf8')
    const input = await json(`trials/${path.basename(path.dirname(workspace))}/input.json`)
    assert.deepEqual([task, seed, gpu, egl], [input.task, input.seed, input.gpu.device, input.gpu.egl])
  }
  assert.deepEqual(inputs.slice(0, 2).map(t => t.gpu.device).sort(), ['0', '1'])
  assert.deepEqual(inputs.filter(t => t.phase === 'test').map(t => t.seed).sort(), [7, 7, 9, 9])
  assert.ok(inputs.filter(t => t.phase === 'test').every(t => !t.follows && t.library === 'L2'))
  assert.deepEqual((await json('distillations/d001/record/result.json')).version, 'L1')
  // Each job's process printed its one line of how it ended.
  const log = await readFile(path.join(root, 'drive.log'), 'utf8')
  for (const id of [...trials, 'd001']) assert.match(log, new RegExp(`^${id}, `, 'm'))
  assert.equal((await json('distillations/d002/record/result.json')).version, 'L2')

  await t.test('continue with a run name returns its saved result', async () => {
    assert.match((await invoke(cwd, `/code-as-skill continue ${path.basename(root)}`)).stdout, /every task passed backtesting/)
    assert.deepEqual((await readdir(path.join(root, 'trials'))).sort(), trials)
  })

  await t.test('a plan file is checked as a plan is', async () => {
    await writeFile(path.join(cwd, 'bad.json'), JSON.stringify({ ...plan, launch: ['--seed', '9'] }))
    const fixed = await invoke(cwd, '/code-as-skill start --plan bad.json').catch(error => error)
    assert.match(`${fixed.stdout}${fixed.stderr}`, /--seed is not a launch option of a plan/)
    await writeFile(path.join(cwd, 'unknown.json'), JSON.stringify({ ...plan, tasks: ['sim/fly'] }))
    const unknown = await invoke(cwd, '/code-as-skill start --plan unknown.json').catch(error => error)
    assert.match(`${unknown.stdout}${unknown.stderr}`, /sim\/fly/)
    await writeFile(path.join(cwd, 'overlap.json'), JSON.stringify({ ...plan, trainSeeds: [7] }))
    const overlap = await invoke(cwd, '/code-as-skill start --plan overlap.json').catch(error => error)
    assert.match(`${overlap.stdout}${overlap.stderr}`, /Training and test seeds must be disjoint/)
    assert.equal((await readdir(runs)).filter(entry => !entry.startsWith('.')).length, 1, 'nothing was made')
  })
})

test('the planner writes the file consumed by the driver', { timeout: 90000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  const cwd = await workspace(t)
  const state = path.join(isolation.root, 'planned-run')
  await mkdir(state)
  const plan = { tasks: ['sim/open-door'], trainSeeds: [1], testSeeds: [8, 9], parallel: 1,
    trialsPerTask: 1, newTasksPerRound: 1, rounds: 1, distillerSessions: 'continue', command: kinexSim }
  fake.respond = request => {
    const text = said(request)
    if (text.includes('Work only in this directory')) return { text: 'Practice finished.' }
    if (text.includes('You turn the records of earlier trials')) {
      if (text.includes('(d001)')) return request.messages.some(m => m.tool_calls?.length) ? { text: 'The check passed.' } : call('skill_check')
      return call('skill_publish')
    }
    if (request.messages.some(m => m.tool_calls?.some(c => c.function.name === 'write'))) return { text: 'Plan ready.' }
    return call('write', { path: 'plan.json', content: JSON.stringify(plan) })
  }
  const pending = exec(process.execPath, [entry, 'run', '--auto', '/code-as-skill practise opening the door'], {
    cwd, env: { ...process.env, FAKE_KINEX_SIM_STATE: state }, timeout: 80000 })
  pending.child.stdin.end()
  assert.match((await pending).stdout, /maximum rounds completed/)
  assert.deepEqual(JSON.parse(await readFile(path.join(cwd, 'plan.json'))), plan)
  const [id] = await readdir(runsOf(cwd))
  const config = JSON.parse(await readFile(path.join(runsOf(cwd), id, 'config.json')))
  assert.deepEqual([config.selection, config.testSeeds], [path.join(cwd, 'plan.json'), [8, 9]])
  const first = JSON.parse(await readFile(path.join(runsOf(cwd), id, 'distillations/d001/record/result.json')))
  assert.match(first.error, /without skill_publish/)
  assert.equal(first.version, undefined)
})

test('a planner asking for missing information leaves an existing plan alone', { timeout: 30000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  fake.respond = () => ({ text: 'Which seeds should I use?' })
  const cwd = await workspace(t)
  await writeFile(path.join(cwd, 'plan.json'), '{}')
  const pending = exec(process.execPath, [entry, 'run', '--auto', '/code-as-skill practice a task'], { cwd, env: process.env })
  pending.child.stdin.end()
  assert.match((await pending).stdout, /Which seeds/)
  assert.equal(await readFile(path.join(cwd, 'plan.json'), 'utf8'), '{}')
  await assert.rejects(readdir(runsOf(cwd)), { code: 'ENOENT' })
})

test('a drive stops at SIGTERM or an interrupt, starting nothing more, and its jobs go on', { timeout: 120000 }, async t => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    // A run whose one trial is running in a process of its own: the drive waits for it.
    const cwd = await workspace(t)
    const root = path.join(runsOf(cwd), '20260101-000000')
    const put = async (file, value) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), JSON.stringify(value)) }
    await put('config.json', { selection: 'x', tasks: ['sim/a'], testSeeds: [99], trainSeeds: [1], tasksPerRound: 1, trialsPerWave: 1, robot: 'arm', rounds: 1, parallel: 1, trialTimeoutS: 60, distillTimeoutS: 60, command: 'kinex-sim' })
    await put('libraries/L0/manifest.json', { version: 'L0' })
    await mkdir(path.join(root, 'libraries/L0/payload'), { recursive: true })
    await put('waves/w001.json', { wave: 1, library: 'L0', tasks: ['sim/a'] })
    const job = spawn('sleep', ['60'])
    t.after(() => job.kill())
    await put('trials/t001/input.json', { wave: 1, phase: 'train', task: 'sim/a', robot: 'arm', library: 'L0', timeoutS: 60 })
    await put('trials/t001/claim.json', { pid: job.pid })
    const drive = spawn(process.execPath, [entry, 'run', '--auto', '/code-as-skill continue'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let said = ''
    for (const stream of [drive.stdout, drive.stderr]) stream.on('data', chunk => { said += chunk })
    // The drive has started once it has written which Kinex schedules the run.
    while (!(await readFile(path.join(root, 'scheduler.json'), 'utf8').then(() => true, () => false))) await new Promise(resolve => setTimeout(resolve, 200))
    drive.kill(signal)
    const [code] = await once(drive, 'exit')
    assert.notEqual(code, 0, `${signal}: ${said}`)
    assert.equal(job.exitCode, null, 'its job is still running')
    assert.deepEqual(await readdir(path.join(root, 'trials')), ['t001'], 'and nothing more was started')
  }
})

test('an ordinary session has the command and none of the tools', { timeout: 60000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  const pending = exec(process.execPath, [entry, 'run', 'hello'], { cwd: await workspace(t), env: process.env, timeout: 30000 })
  pending.child.stdin.end()
  await pending
  assert.deepEqual(fake.requests[0].tools.map(tool => tool.function.name).filter(name => name.startsWith('skill_')), [])
})

for (const ending of ['stop', 'timeout']) test(`trial ${ending} closes its live Pi worker request`, { timeout: 45000 }, async t => {
  const { kinex } = await import('@kinex/self-improve/common/kinex')
  const { runSession } = await import('@kinex/self-improve/common/session')
  const { sandboxOf } = await import('@kinex/self-improve/common/sandbox')
  const { WORKER } = await import('@kinex/self-improve/strategies/code-as-skill/roles')
  const previous = kinex.entry
  kinex.entry = entry
  t.after(() => { kinex.entry = previous })
  const cwd = await workspace(t)
  const record = path.join(isolation.root, ending + '-worker')
  const fake = await fakeProvider(t, isolation.root)
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const closed = Promise.withResolvers()
  fake.respond = (_request, response) => {
    response.once('close', closed.resolve)
    started.resolve()
    return { wait: release.promise }
  }
  const controller = new AbortController()
  try {
    const trial = runSession(WORKER, cwd, record, 'Wait for the next step.', Date.now() + (ending === 'stop' ? 30000 : 15000),
      { sandbox: await sandboxOf(), signal: controller.signal })
    await Promise.race([started.promise, trial.then(() => { throw new Error('Trial ended before reaching the model') })])
    if (ending === 'stop') controller.abort()
    assert.equal((await trial).status, ending === 'stop' ? 'error' : 'timeout')
    await closed.promise
    assert.equal(fake.requests.length, 1)
  } finally {
    controller.abort()
    release.resolve()
  }
})
