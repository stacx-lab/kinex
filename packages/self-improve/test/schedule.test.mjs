import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { settled, stepLimits } from '../dist/strategies/code-as-skill/records.js'
import { admit, describe, next, stop, trialSeed, waveTasks } from '../dist/strategies/code-as-skill/scheduler.js'
import { Refused } from '../dist/common/schedule.js'
import { claimFile, configFile, continuedFile, promptFile, resultFile, sessionFile } from '../dist/common/layout.js'
import { commandLine, instruction, launchOptions } from '../dist/common/sim.js'
import { continueSession, continuedFrom, distillTurns, scheduled } from '../dist/strategies/code-as-skill/distill.js'
import { usage } from '../dist/common/job.js'
import { createLibrary, publish } from '../dist/strategies/code-as-skill/library.js'

async function directory(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'kinex-self-improve-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
const put = async (file, text) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, text) }

test('a wave runs the open tasks still unsolved and opens the next batch, the distiller\'s order first', () => {
  const tasks = ['a', 'b', 'c', 'd', 'e', 'f']
  const hashed = [...tasks].sort((x, y) => createHash('sha1').update(x).digest('hex').localeCompare(createHash('sha1').update(y).digest('hex')))
  // Without batches every task opens at once, in a fixed order that is not the alphabet's.
  assert.deepEqual(waveTasks(tasks, new Set(), new Set()), hashed)
  assert.notDeepEqual(hashed, tasks)
  // The first batch, then the unsolved of it with the second, then everything left.
  const first = waveTasks(tasks, new Set(), new Set(), [2, 3])
  assert.deepEqual(first, hashed.slice(0, 2))
  const second = waveTasks(tasks, new Set(first), new Set([first[0]]), [2, 3])
  assert.deepEqual(second, [...tasks.filter(task => task === first[1]), ...hashed.slice(2, 5)])
  const opened = new Set([...first, ...second])
  assert.deepEqual(waveTasks(tasks, opened, new Set(first), [2, 3]), [...tasks.filter(task => opened.has(task) && !first.includes(task)), hashed[5]])
  // The distiller's order comes before the fixed one; what it names that is open or unknown is passed over.
  const rest = hashed.slice(2)
  assert.deepEqual(waveTasks(tasks, new Set(first), new Set(first), [2, 2], [rest[3], first[0], 'unknown', rest[1]]), [rest[3], rest[1]])
  // A batch larger than what is left opens what is left.
  assert.deepEqual(waveTasks(tasks, new Set(tasks.slice(0, 5)), new Set(tasks.slice(0, 5)), [5, 20]), ['f'])
})

test('a distillation whose turn did not end normally is tried again twice, then the run goes on', () => {
  const ids = views => settled(views).map(view => view.id)
  const view = (id, status, version) => ({ id, status, ...(version ? { version } : {}), base: 'L0', trials: [], fresh: [], timeoutS: 1 })
  assert.deepEqual(ids([view('d001', 'done', 'L1'), view('d002')]), ['d001'], 'one without a result has settled nothing')
  assert.deepEqual(ids([view('d001', 'done')]), ['d001'], 'a library that could not be repaired is a round: the version before stays')
  assert.deepEqual(ids([view('d001', 'timeout')]), [])
  assert.deepEqual(ids([view('d001', 'timeout'), view('d002', 'error')]), [])
  assert.deepEqual(ids([view('d001', 'timeout'), view('d002', 'error'), view('d003', 'timeout')]), ['d003'], 'the third failure in a row settles it')
  assert.deepEqual(ids([view('d001', 'timeout'), view('d002', 'done', 'L1'), view('d003', 'error')]), ['d002'], 'a turn that ended starts the count again')
})

test('the step limit of a task is known from a trial the simulator ended at it', () => {
  const trial = (task, reason, steps, worldS) => ({ id: 't', task, robot: 'r', library: 'L0', timeoutS: 1, status: 'done', reason, steps, ...(worldS === undefined ? {} : { worldS }) })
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
  const distillation = { job: { id: 'd001', directory: root, workspace, record: path.join(root, 'record') }, input: {}, prompt: 'DISTILL', deadline: Date.now() + 60000 }
  const prompts = []
  // The first turn leaves a brief that is too long, the first repair still does, the second mends it.
  const turn = async prompt => { prompts.push(prompt); await put(brief, prompts.length < 3 ? 'x'.repeat(2001) : 'Short.\n'); return { status: 'done' } }
  assert.deepEqual(await distillTurns(distillation, turn), { status: 'done', repairs: 2 })
  assert.equal(prompts[0], 'DISTILL')
  assert.match(prompts[1], /^The library you left did not pass skill_check[^]*\n\npayload\/brief\.md: 1 lines and 2001 characters, at most 15 lines and 2000 characters\n\nThis turn is short: it ends at 20\d\d-[^]*Do not redo the analysis\.$/)
  assert.ok(distillation.deadline > Date.now() + 1700 * 1000, 'a repair turn has half an hour')

  await t.test('two repairs are the most, and a turn that did not end is not repaired', async () => {
    const stubborn = []
    assert.deepEqual(await distillTurns({ ...distillation }, async prompt => { stubborn.push(prompt); await put(brief, 'x'.repeat(2001)); return { status: 'done' } }), { status: 'done', repairs: 2 })
    assert.equal(stubborn.length, 3)
    assert.deepEqual(await distillTurns({ ...distillation }, async () => ({ status: 'timeout' })), { status: 'timeout', repairs: 0 })
    await put(brief, 'Short.\n')
    assert.deepEqual(await distillTurns({ ...distillation }, async () => ({ status: 'done' })), { status: 'done', repairs: 0 })
  })
})

test('the order of new tasks is read from the distillation that made the newest version', async t => {
  const root = await directory(t)
  await createLibrary(root)
  assert.deepEqual(await scheduled(root), [], 'the empty library came from no distillation')
  const candidate = path.join(root, 'candidate')
  await put(path.join(candidate, 'payload/brief.md'), 'Short.\n')
  await publish(root, candidate, { parent: 'L0', source: 'd001' })
  assert.deepEqual(await scheduled(root), [], 'no file orders nothing')
  const file = path.join(root, 'distillations/d001/workspace/schedule.json')
  await put(file, JSON.stringify({ next: ['sim/b', 7, 'sim/a'], why: 'b adds one capability' }))
  assert.deepEqual(await scheduled(root), ['sim/b', 'sim/a'])
  for (const text of ['[]', 'not json', '{"next": "sim/a"}']) {
    await put(file, text)
    assert.deepEqual(await scheduled(root), [])
  }
})

// A run's folder as skill_plan leaves it. A job is opened by the process that does it, here this one, so it
// counts as running until it is finished: a result, and a claim whose process is gone.
async function scheduledRun(t, config) {
  const root = await directory(t)
  const full = { selection: 'the tasks', robot: 'arm', rounds: 2, parallel: 2, trialTimeoutS: 60, distillTimeoutS: 60, command: 'kinex-sim', ...config }
  await put(configFile(root), JSON.stringify(full))
  await createLibrary(root)
  return { root, config: full }
}
const finish = async (job, result) => {
  await put(claimFile(job.directory), JSON.stringify({ pid: 2 ** 22 + 1 }))
  await put(resultFile(job.directory), JSON.stringify(result))
}
const judged = success => ({ status: 'done', success, steps: 40 })

test('the next step is read from the run\'s folder and a job is opened when its sub-agent asks: a wave some trials at a time, then its distillation, then the next wave', async t => {
  const run = await scheduledRun(t, { tasks: ['a', 'b', 'c'] })
  const first = await next(run)
  // Tasks open in a fixed order that is not the alphabet's.
  const [x, y, z] = first.tasks
  assert.deepEqual([first.kind, first.wave, first.library, [x, y, z].sort(), first.running], ['trials', 1, 'L0', ['a', 'b', 'c'], []])
  assert.deepEqual(await next(run), first, 'asking opens nothing')
  // The wave starts as one call, which the session makes: its tasks, the library their workers get, and how many run at a time.
  assert.ok((await describe(run, first)).startsWith(`Wave 1: 3 tasks to try, 2 at a time, each a trial in a background sub-agent. Start them with this call, unless you did a moment ago:
subagent({ workflow: ${JSON.stringify(path.join(run.root, 'wave.js'))}, args: { run: ${JSON.stringify(run.root)}, library: "L0", tasks: ${JSON.stringify(first.tasks)} }, globalConcurrencyLimit: 2, async: true })
library is the version the workers are given: L0 is the newest. Nothing else in the call is yours to change.`))

  // Each trial asks to be admitted. As many run as the plan allows, whatever was started: a third waits for one to end.
  const one = await admit(run, { task: x })
  const two = await admit(run, { task: y })
  assert.deepEqual([one.id, two.id], ['t001', 't002'])
  await assert.rejects(admit(run, { task: z }, AbortSignal.timeout(100)), { name: 'TimeoutError' })
  // What the scheduler does not have to do is refused: a task that is being tried, one of no wave, a version that does not exist, a distillation before its wave is done.
  await assert.rejects(admit(run, { task: x }), { message: `${x} is not to be tried now: wave 1 has ${z} to try` })
  await assert.rejects(admit(run, { task: 'other' }), Refused)
  await assert.rejects(admit(run, { task: z, library: 'L7' }), /No library version L7; the run has L0/)
  await assert.rejects(admit(run, 'distill'), /No distillation is to be started: wave 1 has/)
  await finish(two, judged(false))
  const three = await admit(run, { task: z })
  assert.equal(three.id, 't003')
  assert.deepEqual(await next(run), { kind: 'wait', running: ['t001', 't003'] })
  assert.match(await describe(run, await next(run)), /^Nothing to start: t001, t003 are still running\./)
  await finish(one, judged(true))
  await finish(three, judged(false))

  // The wave is distilled before another opens, and no trial is admitted meanwhile.
  assert.deepEqual(await next(run), { kind: 'distill' })
  assert.match(await describe(run, { kind: 'distill' }), new RegExp(`\nsubagent\\(\\{ agent: "code-as-skill-distill", task: "run=${run.root}" \\}\\)\n`))
  await assert.rejects(admit(run, { task: y }), /is not to be tried now: the wave is to be distilled/)
  const distill = await admit(run, 'distill')
  assert.equal(distill.id, 'd001')
  assert.deepEqual(await next(run), { kind: 'wait', running: ['d001'] })
  await assert.rejects(admit(run, 'distill'), /No distillation is to be started: d001 is still running/)
  // A distillation whose session did not end normally settled nothing: the same trials are distilled again.
  await finish(distill, { status: 'timeout' })
  const retried = await admit(run, 'distill')
  assert.equal(retried.id, 'd002')
  await finish(retried, { status: 'done', version: 'L1' })
  await publish(run.root, path.join(run.root, 'libraries/L0'), { parent: 'L0', source: 'd002' })

  // The next wave gives every task still unsolved a trial with the newest version, unless the session gives another.
  const second = await next(run)
  assert.deepEqual([second.wave, second.library, [...second.tasks].sort()], [2, 'L1', [y, z].sort()])
  assert.match(await describe(run, second), /library is the version the workers are given: L1 is the newest, and it may be another of L0, L1\./)
  const jobs = [await admit(run, { task: y, library: 'L0' }), await admit(run, { task: z })]
  const inputs = await Promise.all(jobs.map(async job => JSON.parse(await readFile(path.join(job.directory, 'input.json'), 'utf8'))))
  assert.deepEqual(inputs.map(input => [input.wave, input.task, input.library]), [[2, y, 'L0'], [2, z, 'L1']])
  for (const job of jobs) await finish(job, judged(true))
  const end = await next(run)
  assert.deepEqual(end, { kind: 'end', reason: 'every task is solved' })
  assert.match(await describe(run, end), /has ended: every task is solved\.\n\nRun: [^]*Tasks: 3\/3 solved[^]*\/code-as-skill install <version>/)
})

test('a trial that did not run is tried again twice, and a wave none of whose trials ran ends the run', async t => {
  const run = await scheduledRun(t, { tasks: ['a'], parallel: 1 })
  for (const id of ['t001', 't002', 't003']) {
    assert.deepEqual((await next(run)).tasks, ['a'])
    const job = await admit(run, { task: 'a' })
    assert.equal(job.id, id)
    // An error is a result, and a process that ended without one abandoned its trial: neither says anything of the task.
    if (id === 't002') await put(claimFile(job.directory), JSON.stringify({ pid: 2 ** 22 + 1 }))
    else await finish(job, { status: 'error', error: 'kinex-sim launch: no simulator could start' })
  }
  const end = await next(run)
  assert.deepEqual([end.kind, end.failed], ['end', true])
  assert.match(end.reason, /^no trial of the wave ran: t001 \(a\): kinex-sim launch: no simulator could start; t003 \(a\)/)
  assert.match(await describe(run, end), /stopped on an error: no trial of the wave ran[^]*\/code-as-skill resume continues it\./)
  await assert.rejects(admit(run, { task: 'a' }), /a is not to be tried now: the run has ended: no trial of the wave ran/)
})

test('a run ends when its rounds are done, and stopping tells the processes of its jobs', async t => {
  const run = await scheduledRun(t, { tasks: ['a'], rounds: 1, parallel: 1 })
  await finish(await admit(run, { task: 'a' }), judged(false))
  await finish(await admit(run, 'distill'), { status: 'done', problems: ['payload/brief.md: too long'] })
  assert.deepEqual(await next(run), { kind: 'end', reason: 'its rounds are done' }, 'a library that could not be published is still a round')
  // Only a job whose process is alive is stopped; here none is.
  assert.deepEqual(await stop(run.root), [])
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

test('the plan the user approves is in sections, with the command that runs kinex-sim named once', async () => {
  const { planText } = await import('../dist/strategies/code-as-skill/tools.js')
  const plan = { tasks: ['sim/open-door', 'sim/press-button'], robot: 'sim/arm', rounds: 2, parallel: 1, batches: [1], command: 'kinex-sim', trialTimeoutS: 60, distillTimeoutS: 120 }
  const text = planText(plan, 'Docker')
  assert.match(text, /^code-as-skill plan: 2 tasks on robot sim\/arm\n  sim\/open-door\n  sim\/press-button\n\n2 rounds, 1 trial at a time\n/)
  assert.match(text, /\n  Tasks open in batches of 1, then the rest, one batch a wave\.\n\nkinex-sim, below, is the one on PATH\n\n/)
  assert.match(text, /\nA distillation: one sub-agent in a folder of its own, for at most 120 s\n/)
  assert.match(text, /each in a Docker sandbox that shows it only its own folder\.$/)
  const command = 'CUDA_VISIBLE_DEVICES=4 /sim/kinex-sim'
  const named = planText({ ...plan, command }, 'Docker')
  assert.equal(named.split(command).length, 2, 'the command is written out once')
  assert.match(named, /\n\nkinex-sim, below, is run as\n  CUDA_VISIBLE_DEVICES=4 \/sim\/kinex-sim\n\n/)
})

test('with seeds, the trials of a task take them in turn, and a trial that did not run leaves its seed to the next', () => {
  const trial = (task, status) => ({ id: 't', task, robot: 'r', library: 'L0', timeoutS: 1, ...(status ? { status } : {}) })
  const seeds = { seeds: [11, 12, 13] }
  assert.equal(trialSeed(seeds, [], 'a'), 11)
  assert.equal(trialSeed(seeds, [trial('a', 'done'), trial('b', 'done')], 'a'), 12, 'another task\'s trials do not count')
  assert.equal(trialSeed(seeds, [trial('a', 'done'), trial('a', 'error'), trial('a')], 'a'), 12, 'one that failed to run or was abandoned took no seed')
  assert.equal(trialSeed(seeds, [trial('a', 'done'), trial('a', 'timeout'), trial('a', 'done')], 'a'), 11, 'after the last they start over')
  // Without seeds every trial takes the plan's one seed, or none.
  assert.equal(trialSeed({ seed: 7 }, [trial('a', 'done')], 'a'), 7)
  assert.equal(trialSeed({}, [trial('a', 'done')], 'a'), undefined)
})

test('a trial is admitted with its seed: the same again for a trial that did not run, the next in the next wave', async t => {
  const run = await scheduledRun(t, { tasks: ['a'], parallel: 1, seeds: [5, 6] })
  const seedOf = async job => JSON.parse(await readFile(path.join(job.directory, 'input.json'), 'utf8')).seed
  const first = await admit(run, { task: 'a' })
  assert.equal(await seedOf(first), 5)
  await finish(first, { status: 'error', error: 'kinex-sim launch: no simulator could start' })
  const again = await admit(run, { task: 'a' })
  assert.equal(await seedOf(again), 5)
  await finish(again, judged(false))
  await finish(await admit(run, 'distill'), { status: 'done', version: 'L1' })
  await publish(run.root, path.join(run.root, 'libraries/L0'), { parent: 'L0', source: 'd001' })
  assert.equal(await seedOf(await admit(run, { task: 'a' })), 6)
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

test('the plan says which seeds the trials take and whether distillers continue one conversation', async () => {
  const { planText } = await import('../dist/strategies/code-as-skill/tools.js')
  const plan = { tasks: ['sim/open-door'], robot: 'sim/arm', rounds: 2, parallel: 1, command: 'kinex-sim', trialTimeoutS: 60, distillTimeoutS: 120 }
  const seeded = planText({ ...plan, seeds: [3, 4, 5] }, 'Docker')
  assert.match(seeded, /\n  start  kinex-sim launch <task> --execution-mode stepped --early-stop --detach --seed <seed>\n/)
  assert.match(seeded, /\n  seeds  3, 4, 5: a task's trials take them in turn, one a trial; the distiller is not told them\n/)
  assert.match(seeded, /for at most 120 s\n  It continues the conversation of the distillation before it\.\n/)
  assert.match(planText({ ...plan, seed: 7, distillerSessions: 'fresh' }, 'Docker'), /--detach --seed 7\n[^]*for at most 120 s\n  Each starts a new conversation and knows earlier ones from the library's memory\.\n/)
  assert.doesNotMatch(planText(plan, 'Docker'), /seeds|--seed/)
})

test('with trials in a row, a task that failed is tried again in its wave, after the trial before it, until one succeeds or the row is full', async t => {
  const run = await scheduledRun(t, { tasks: ['a', 'b'], parallel: 2, rounds: 1, trialsPerWave: 3, seeds: [1, 2, 3, 4] })
  const inputOf = async job => JSON.parse(await readFile(path.join(job.directory, 'input.json'), 'utf8'))
  const first = await next(run)
  const [x, y] = first.tasks
  // The wave's workflow asks for each task's next trial itself, so its call says how many asks a task may take and the budget for all.
  assert.match(await describe(run, first), /^Wave 1: 2 tasks to try, 2 at a time, each task up to 3 trials in a row, each trial in a background sub-agent\.[^]*, most: 6 \}, globalConcurrencyLimit: 2, maxSubagentSpawnsPerRun: 12, async: true \}\)/)
  const one = await admit(run, { task: x })
  const two = await admit(run, { task: y })
  await assert.rejects(admit(run, { task: x }), new RegExp(`${x} is not to be tried now`), 'not while its trial runs')
  await finish(one, judged(false))
  // The next of x's row starts while y's first still runs, and continues the one before it.
  assert.deepEqual((await next(run)).tasks, [x])
  const again = await admit(run, { task: x })
  assert.deepEqual(await inputOf(again), { wave: 1, task: x, robot: 'arm', library: 'L0', seed: 2, follows: one.id, row: 2, timeoutS: 60 })
  await finish(two, judged(true))
  // One that did not run is started again in its place, continuing the same trial; it took no seed.
  await finish(again, { status: 'error', error: 'kinex-sim launch: no simulator could start' })
  const rerun = await admit(run, { task: x })
  assert.deepEqual([(await inputOf(rerun)).follows, (await inputOf(rerun)).row, (await inputOf(rerun)).seed], [one.id, 2, 2])
  await finish(rerun, judged(false))
  const third = await admit(run, { task: x })
  assert.deepEqual([(await inputOf(third)).follows, (await inputOf(third)).row, (await inputOf(third)).seed], [rerun.id, 3, 3])
  await finish(third, judged(false))
  // Three ran: the row is full, and the wave is distilled; y succeeded first and got no second.
  assert.deepEqual(await next(run), { kind: 'distill' })
  assert.match(await describe(run, { kind: 'end', reason: 'x' }), new RegExp(`- ${third.id}, ${x}, L0, after ${rerun.id}, failure`))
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

test('the plan says how many trials in a row a task gets in a wave', async () => {
  const { planText } = await import('../dist/strategies/code-as-skill/tools.js')
  const plan = { tasks: ['sim/open-door'], robot: 'sim/arm', rounds: 2, parallel: 1, command: 'kinex-sim', trialTimeoutS: 60, distillTimeoutS: 120 }
  assert.match(planText({ ...plan, trialsPerWave: 3 }, 'Docker'), /\n  A round is a wave of trials, up to 3 in a row for each task still unsolved, then one distillation\.\n  Each trial of a row after the first starts with what the one before it kept\.\n/)
  assert.match(planText(plan, 'Docker'), /\n  A round is a wave of trials, one for each task still unsolved, then one distillation\.\n/)
})
