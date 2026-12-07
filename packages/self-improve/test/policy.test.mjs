import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { claimFile, configFile, resultFile } from '../dist/common/layout.js'
import { Refused } from '../dist/common/schedule.js'
import { verdict } from '../dist/common/sim.js'
import { createCandidate, identity, install, payloadDir } from '../dist/strategies/code-as-policy/candidates.js'
import { best, compare, passed, renderStatus, scan, score, unjudged } from '../dist/strategies/code-as-policy/records.js'
import { admit, next, parseRequest, practiceSeed, requestWord } from '../dist/strategies/code-as-policy/scheduler.js'

async function directory(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'kinex-self-improve-policy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
const put = async (file, text) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, text) }
const PROGRAM = '"""Does the task."""\nimport asyncio\n'

test('an episode record is a verdict, and what else the simulator recorded is its measures', () => {
  assert.deepEqual(verdict({ task: 't', seed: 3, step: 40, time_s: 2.5, reward: 0.5, success: false, first_success_step: null, done: true, early_stop: true, reason: 'timeout',
    placed: 0.5, collisions: 2, collision_pairs: { 'tool|bin': 2 } }),
  { success: false, steps: 40, worldS: 2.5, reason: 'timeout', seed: 3, reward: 0.5, measures: { placed: 0.5, collisions: 2, collision_pairs: { 'tool|bin': 2 } } })
  // A simulator that records nothing of its own leaves no measures.
  assert.deepEqual(verdict({ seed: 0, step: 1, time_s: 0.02, success: true, reason: 'success' }), { success: true, steps: 1, worldS: 0.02, reason: 'success', seed: 0 })
})

test('programs are ranked by passes, then successes, reward, fewer collisions and less world time of the successes', () => {
  const view = (candidate, seed, outcome) => ({ id: `e-${candidate}-${seed}`, candidate, seed, timeoutS: 1, status: 'done', ...outcome })
  const clean = (worldS, more = {}) => ({ success: true, worldS, reward: 1, measures: { collisions: 0 }, ...more })
  const status = { candidates: [], practices: [], evaluations: [
    view('fast', 0, { success: true, worldS: 5, reward: 1, measures: { collisions: 1 } }), view('fast', 1, clean(5)),
    view('slow', 0, clean(9)), view('slow', 1, clean(11)),
    view('half', 0, clean(4)), view('half', 1, { success: false, worldS: 30, reward: 0.5, reason: 'timeout' }),
    // An episode that did not run says nothing; a later judged one of the same seed replaces an earlier one.
    view('retried', 0, { status: 'error', error: 'no simulator' }), view('retried', 0, clean(8)), view('retried', 1, clean(20)), view('retried', 1, clean(8)),
    // A held-out episode is not one of the seeds a candidate is chosen by.
    { ...view('slow', 5, clean(1)), holdout: true },
  ] }
  const of = candidate => score(status, candidate, [0, 1])
  assert.deepEqual(of('fast'), { candidate: 'fast', judged: 2, seeds: 2, passes: 1, successes: 2, reward: 1, collisions: 1, worldS: 5 })
  assert.deepEqual(of('half'), { candidate: 'half', judged: 2, seeds: 2, passes: 1, successes: 1, reward: 0.75, collisions: 0, worldS: 4 })
  assert.deepEqual(of('retried'), { candidate: 'retried', judged: 2, seeds: 2, passes: 2, successes: 2, reward: 1, collisions: 0, worldS: 8 })
  assert.deepEqual(score(status, 'slow', [5], true).worldS, 1)
  const ranked = ['half', 'fast', 'slow', 'retried'].map(of).sort(compare).map(found => found.candidate)
  // A program that touches nothing ranks before a faster one that does; among those, the faster.
  assert.deepEqual(ranked, ['retried', 'slow', 'fast', 'half'])
  assert.ok(passed(clean(1)) && !passed({ success: true, measures: { collisions: 1 } }) && !passed({ success: false }))
  // A simulator that counts no collisions leaves success to decide.
  assert.ok(passed({ success: true }))
})

// A run's folder as policy_plan makes it. A job is opened by the process that does it, here this one, so it
// counts as running until it is finished: a result, and a claim whose process is gone.
async function scheduledRun(t, config, programs = {}) {
  const root = await directory(t)
  const full = { selection: 'the task', task: 'sim/sort', robot: 'arm', seeds: [0, 1], rounds: 2, workers: 2, parallel: 2, practiceTimeoutS: 60, evaluateTimeoutS: 60, command: 'kinex-sim', ...config }
  await put(configFile(root), JSON.stringify(full))
  const workspace = path.join(root, '.source')
  for (const [file, text] of Object.entries(programs)) await put(path.join(workspace, file), text)
  await createCandidate(root, workspace, {})
  return { root, config: full }
}
const finish = async (job, result) => {
  await put(claimFile(job.directory), JSON.stringify({ pid: 2 ** 22 + 1 }))
  await put(resultFile(job.directory), JSON.stringify(result))
}
const judgedAs = (success, worldS, collisions = 0) => ({ status: 'done', success, worldS, reward: success ? 1 : 0, measures: { collisions } })
// What a practice leaves: a candidate of the worker's files, named in its result.
async function practised(run, job, text, round) {
  const workspace = path.join(job.workspace, '.kinex')
  if (text) await put(path.join(workspace, 'programs/policy.py'), text)
  const made = text ? await createCandidate(run.root, workspace, { parent: 'C0', practice: job.id, round }) : undefined
  await finish(job, { ...judgedAs(false, 3), ...(made ? { candidate: made.candidate } : {}) })
  return made?.candidate
}

test('a candidate is what a workspace keeps of a program, and one without a program that compiles is not run', async t => {
  const root = await directory(t)
  const kinex = path.join(root, 'workspace/.kinex')
  const empty = await createCandidate(root, kinex, {})
  assert.deepEqual([empty.candidate, empty.problems], ['C0', ['no program: a candidate\'s is .kinex/programs/policy.py']])
  await put(path.join(kinex, 'programs/policy.py'), PROGRAM)
  await put(path.join(kinex, 'lib/grasp.py'), '"""Grasps."""\n')
  await put(path.join(kinex, 'lib/__pycache__/grasp.pyc'), 'cache')
  await put(path.join(kinex, 'memos/notes.md'), 'The bin is deep.\n')
  await put(path.join(kinex, 'memos/evaluations.md'), 'How the base did.\n')
  await put(path.join(kinex, 'devices/arm/profile.yaml'), 'name: arm\n')
  const made = await createCandidate(root, kinex, { parent: 'C0', practice: 'p001', round: 1 })
  assert.deepEqual([made.candidate, made.parent, made.problems], ['C1', 'C0', undefined])
  const payload = payloadDir(path.join(root, 'candidates/C1'))
  assert.equal(await readFile(path.join(payload, 'memos/notes.md'), 'utf8'), 'The bin is deep.\n')
  for (const left of ['lib/__pycache__/grasp.pyc', 'memos/evaluations.md', 'devices/arm/profile.yaml']) await assert.rejects(readFile(path.join(payload, left)), { code: 'ENOENT' }, left)
  // Notes do not make a program another program; code does.
  assert.equal(await identity(payload), await identity(kinex))
  await put(path.join(kinex, 'memos/notes.md'), 'The bin is shallow.\n')
  assert.equal(await identity(payload), await identity(kinex))
  await put(path.join(kinex, 'lib/grasp.py'), '"""Grasps harder."""\n')
  assert.notEqual(await identity(payload), await identity(kinex))
  await put(path.join(kinex, 'programs/policy.py'), 'def broken(:\n')
  assert.match((await createCandidate(root, kinex, {})).problems[0], /^does not compile: programs\/policy\.py: line 1: /)
  // Installing replaces what a workspace has by the same name.
  const target = path.join(root, 'target')
  await put(path.join(target, '.kinex/programs/policy.py'), 'old\n')
  await install(path.join(root, 'candidates/C1'), target)
  assert.equal(await readFile(path.join(target, '.kinex/programs/policy.py'), 'utf8'), PROGRAM)
})

test('a job is named to its process by its worker\'s slot, or as the program and the seed it runs', () => {
  assert.deepEqual([requestWord({ slot: 2 }), requestWord({ candidate: 'C3', seed: 10 })], ['2', 'C3@10'])
  assert.deepEqual([parseRequest('2'), parseRequest('C3@10')], [{ slot: 2 }, { candidate: 'C3', seed: 10 }])
  for (const word of [undefined, '', '0', 'C3', '@1', 'x@1', 'C3@-1']) assert.equal(parseRequest(word), undefined, String(word))
})

test('a round is its practices, then every new program on every seed; the next round starts from the best, and the best ends on the held-out seeds', async t => {
  const run = await scheduledRun(t, { holdout: [7] })
  // The workspace had no program: nothing is run before the first workers start, each on a seed of its own.
  const first = await next(run)
  assert.deepEqual(first, { kind: 'practice', round: 1, base: 'C0', slots: [{ slot: 1, seed: 0 }, { slot: 2, seed: 1 }], running: [] })
  assert.deepEqual(await next(run), first, 'asking opens nothing')

  // Each worker asks to be admitted; a slot is started once, and no program is run meanwhile.
  await assert.rejects(admit(run, { slot: 3 }), error => error instanceof Refused && /Worker 3 is not to be started now/.test(error.message))
  const one = await admit(run, { slot: 1 })
  assert.deepEqual(JSON.parse(await readFile(path.join(one.directory, 'input.json'), 'utf8')), { round: 1, slot: 1, base: 'C0', seed: 0, timeoutS: 60 })
  await assert.rejects(admit(run, { slot: 1 }), /Worker 1 is not to be started now/)
  await assert.rejects(admit(run, { candidate: 'C0', seed: 0 }), /C0 is not to be run on seed 0 now/)
  const two = await admit(run, { slot: 2 })
  assert.deepEqual(await next(run), { kind: 'wait', running: ['p001', 'p002'] })

  // A practice that did not run is started again; what the workers leave are candidates.
  await finish(one, { status: 'error', error: 'no simulator could start' })
  assert.deepEqual(await next(run), { kind: 'practice', round: 1, base: 'C0', slots: [{ slot: 1, seed: 0 }], running: ['p002'] })
  const again = await admit(run, { slot: 1 })
  const bumping = await practised(run, again, PROGRAM + '# bumps\n', 1)
  const clean = await practised(run, two, PROGRAM + '# clean\n', 1)
  assert.deepEqual([bumping, clean], ['C1', 'C2'])

  // Then every new program on every seed, no more at a time than the plan allows.
  assert.deepEqual(await next(run), { kind: 'evaluate', holdout: false, running: [], pairs: [{ candidate: 'C1', seed: 0 }, { candidate: 'C1', seed: 1 }] })
  await assert.rejects(admit(run, { slot: 1 }), /Worker 1 is not to be started now/)
  const evaluations = [await admit(run, { candidate: 'C1', seed: 0 }), await admit(run, { candidate: 'C1', seed: 1 })]
  await assert.rejects(admit(run, { candidate: 'C2', seed: 0 }), /2 jobs are running, as many as the plan allows/)
  assert.deepEqual(await next(run), { kind: 'wait', running: ['e001', 'e002'] })
  await finish(evaluations[0], judgedAs(true, 5, 1))
  assert.deepEqual(await next(run), { kind: 'evaluate', holdout: false, running: ['e002'], pairs: [{ candidate: 'C2', seed: 0 }] })
  evaluations.push(await admit(run, { candidate: 'C2', seed: 0 }))
  await finish(evaluations[1], judgedAs(true, 5))
  evaluations.push(await admit(run, { candidate: 'C2', seed: 1 }))
  await finish(evaluations[2], judgedAs(true, 9))
  await finish(evaluations[3], judgedAs(true, 11))
  const inputs = await Promise.all(evaluations.map(async job => JSON.parse(await readFile(path.join(job.directory, 'input.json'), 'utf8'))))
  assert.deepEqual(inputs.map(input => `${input.candidate}/${input.seed}`), ['C1/0', 'C1/1', 'C2/0', 'C2/1'])

  // The next round starts from the program that touched nothing, on the seeds in turn; one that leaves the program as it was makes none.
  assert.equal(best(await scan(run.root), run.config).candidate, 'C2')
  assert.deepEqual(await next(run), { kind: 'practice', round: 2, base: 'C2', slots: [{ slot: 1, seed: 1 }, { slot: 2, seed: 0 }], running: [] })
  const faster = await admit(run, { slot: 1 })
  assert.equal(JSON.parse(await readFile(path.join(faster.directory, 'input.json'), 'utf8')).base, 'C2')
  assert.equal(await practised(run, faster, PROGRAM + '# clean and fast\n', 2), 'C3')
  assert.equal(await practised(run, await admit(run, { slot: 2 }), undefined, 2), undefined)
  assert.deepEqual((await next(run)).pairs, [{ candidate: 'C3', seed: 0 }, { candidate: 'C3', seed: 1 }])
  await finish(await admit(run, { candidate: 'C3', seed: 0 }), judgedAs(true, 6))
  // An evaluation that did not run is tried again, up to twice; then the run goes on without it.
  for (const _ of [1, 2, 3]) await finish(await admit(run, { candidate: 'C3', seed: 1 }), { status: 'error', error: 'no simulator could start' })
  assert.deepEqual(unjudged(await scan(run.root), ['C3'], [0, 1], false, new Set()), [])

  // The rounds are done: the best program is run on the held-out seed, and the run ends.
  assert.deepEqual(await next(run), { kind: 'evaluate', holdout: true, running: [], pairs: [{ candidate: 'C2', seed: 7 }] })
  const last = await admit(run, { candidate: 'C2', seed: 7 })
  assert.deepEqual(JSON.parse(await readFile(path.join(last.directory, 'input.json'), 'utf8')), { candidate: 'C2', seed: 7, holdout: true, timeoutS: 60 })
  await finish(last, judgedAs(true, 12))
  assert.deepEqual(await next(run), { kind: 'end', reason: 'its rounds are done; its best program is C2' })
  assert.match(renderStatus(run.root, await scan(run.root), run.config, () => false), /^Run: [^\n]*\nTask: sim\/sort, seeds 0, 1, held-out seeds 7\nBest program: C2 /)
  await assert.rejects(admit(run, { candidate: 'C2', seed: 7 }), /C2 is not to be run on seed 7 now/)
})

test('a program the workspace already had is run before the first workers start, and a round none of whose practices ran ends the run', async t => {
  const run = await scheduledRun(t, { seeds: [4], rounds: 1, workers: 1 }, { 'programs/policy.py': PROGRAM, 'lib/grasp.py': '"""Grasps."""\n' })
  assert.deepEqual(await next(run), { kind: 'evaluate', holdout: false, running: [], pairs: [{ candidate: 'C0', seed: 4 }] })
  await finish(await admit(run, { candidate: 'C0', seed: 4 }), judgedAs(false, 30))
  assert.deepEqual(await next(run), { kind: 'practice', round: 1, base: 'C0', slots: [{ slot: 1, seed: 4 }], running: [] })
  for (const _ of [1, 2, 3]) await finish(await admit(run, { slot: 1 }), { status: 'error', error: 'worker exited 1 before the simulation advanced' })
  const end = await next(run)
  assert.deepEqual([end.kind, end.failed], ['end', true])
  assert.match(end.reason, /^no practice of round 1 ran: p001: worker exited 1 before the simulation advanced; p002: /)
  assert.equal(practiceSeed([4, 5, 6], 2, 3), 4)
})

test('a stopped run starts nothing until it is driven again', async t => {
  const run = await scheduledRun(t, {})
  await put(path.join(run.root, 'stopped.json'), 'true')
  assert.deepEqual(await next(run), { kind: 'end', reason: 'the run was stopped' })
  await assert.rejects(admit(run, { slot: 1 }), /Worker 1 is not to be started now/)
})
