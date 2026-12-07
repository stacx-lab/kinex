import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolate, fakeProvider, sandboxOrStandIn, workspace } from './helpers.mjs'

const exec = promisify(execFile)
const entry = fileURLToPath(new URL('../bin/kinex.mjs', import.meta.url))
const isolation = await isolate()
after(isolation.cleanup)
// Workers and the children that run programs are in a sandbox: a real one where one can run here, else the stand-in.
await sandboxOrStandIn()

// A stand-in for kinex-sim: one task, and an episode judged by what the workspace's program says of itself.
const kinexSim = fileURLToPath(new URL('./fixtures/kinex-sim-policy.mjs', import.meta.url))
const said = request => JSON.stringify(request.messages)
const WORKING = 'What you are making is one program'
const program = marks => `"""Sorts the parts."""\n# ${marks}\n`

// The workers, scripted. Without a program, the one on seed 0 writes a fast program that bumps into the tray and
// the one on seed 1 a slower one that does not.
function worker(request) {
  const text = said(request)
  const step = request.messages.filter(message => message.role === 'tool').length
  if (!text.includes(WORKING)) return { text: 'UNEXPECTED_SESSION' }
  const marks = text.includes('You start without a program') ? (text.includes('(seed 0)') ? 'SOLVED BUMP TIME=5' : 'SOLVED TIME=8') : undefined
  if (!marks || step) return { text: 'I am done.' }
  return { tools: [{ name: 'write', args: { path: '.kinex/programs/policy.py', content: program(marks) } }, { name: 'write', args: { path: '.kinex/lib/sorting.py', content: `"""Sorting helpers."""\n# ${marks}\n` } }] }
}

test('/code-as-policy drive improves a program by code from a plan file, runs every program on every seed and the best on held-out seeds', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  fake.respond = worker
  const state = path.join(isolation.root, 'kinex-sim-policy')
  await mkdir(state)
  const { FAKE_KINEX_SIM_STATE: _state, ...env } = process.env
  const invoke = (cwd, ...args) => {
    const pending = exec(process.execPath, [entry, 'run', '--auto', ...args], { cwd, env, timeout: 280000 })
    pending.child.stdin.end()
    return pending
  }
  const cwd = await workspace(t)
  // A held-out seed that is also one of the plan's seeds is not held out.
  const plan = { task: 'sim/sort', seeds: [0, 1], holdout: [5, 1], rounds: 1, workers: 2, parallel: 2, command: `FAKE_KINEX_SIM_STATE=${state} ${kinexSim}` }
  await writeFile(path.join(cwd, 'policy.json'), JSON.stringify(plan))
  const { stdout } = await invoke(cwd, '/code-as-policy drive --plan policy.json')
  assert.match(stdout, /The code-as-policy run has ended: its rounds are done; its best program is C\d\./)
  // Nobody scheduled it but code: the model was asked only by the workers.
  assert.ok(fake.requests.length && fake.requests.every(request => said(request).includes(WORKING)))

  const runs = path.join(cwd, '.kinex/self-improve/code-as-policy/runs')
  const root = path.join(runs, (await readdir(runs)).filter(entry => !entry.startsWith('.')).at(-1))
  const json = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'))
  const config = await json('config.json')
  assert.deepEqual([config.selection, config.seeds, config.holdout, config.evaluateTimeoutS], [path.join(cwd, 'policy.json'), [0, 1], [5], 1800])
  assert.deepEqual((await readdir(path.join(root, 'candidates'))).sort(), ['C0', 'C1', 'C2'])
  // The two workers practise at once, so which of them made C1 is whichever finished first.
  const marksOf = async candidate => /# (.*)/.exec(await readFile(path.join(root, 'candidates', candidate, 'payload/programs/policy.py'), 'utf8'))[1]
  const byMarks = Object.fromEntries(await Promise.all(['C1', 'C2'].map(async candidate => [await marksOf(candidate), candidate])))
  const [bumping, clean] = [byMarks['SOLVED BUMP TIME=5'], byMarks['SOLVED TIME=8']]
  assert.ok(bumping && clean)
  // The program that touched nothing is the best, though the one that bumps is faster.
  assert.ok(stdout.includes(`its best program is ${clean}.`))
  assert.deepEqual((await json('candidates/C0/manifest.json')).problems, ['no program: a candidate\'s is .kinex/programs/policy.py'])
  assert.deepEqual(await json('rounds/r001.json'), { round: 1, base: 'C0', slots: [{ slot: 1, seed: 0 }, { slot: 2, seed: 1 }] })

  await t.test('a worker is given the task and the program it starts from; what it leaves is a candidate', async () => {
    const practices = await Promise.all((await readdir(path.join(root, 'practices'))).sort().map(async id => ({ id, ...await json(`practices/${id}/input.json`), ...await json(`practices/${id}/record/result.json`) })))
    // Each asked to be admitted on its own, so their ids are in whichever order they asked.
    practices.sort((a, b) => a.slot - b.slot)
    assert.deepEqual(practices.map(practice => [practice.slot, practice.seed, practice.base]), [[1, 0, 'C0'], [2, 1, 'C0']])
    const prompt = await readFile(path.join(root, 'practices', practices[0].id, 'record/prompt.md'), 'utf8')
    assert.match(prompt, /^Sort the parts into the tray \(seed 0\)\.\n\nWork only in this directory/)
    assert.match(prompt, /\n\nYou start without a program: write `\.kinex\/programs\/policy\.py`\.\n\nSaved resources: /)
    assert.match(await readFile(path.join(root, 'candidates', bumping, 'payload/lib/sorting.py'), 'utf8'), /SOLVED BUMP TIME=5/)
    assert.equal((await json(`candidates/${clean}/manifest.json`)).practice, practices.find(practice => practice.seed === 1).id)
  })

  await t.test('every program is run by itself on every seed, with no model, and the best on the held-out seeds', async () => {
    const evaluations = await Promise.all((await readdir(path.join(root, 'evaluations'))).sort().map(async id => ({ id, ...await json(`evaluations/${id}/input.json`), ...await json(`evaluations/${id}/record/result.json`) })))
    assert.deepEqual(evaluations.map(view => `${view.candidate}/${view.seed}${view.holdout ? '/held-out' : ''}`).sort(), [`${bumping}/0`, `${bumping}/1`, `${clean}/0`, `${clean}/1`, `${clean}/5/held-out`].sort())
    const bumped = evaluations.find(view => view.candidate === bumping)
    assert.deepEqual([bumped.success, bumped.worldS, bumped.reward, bumped.measures.collisions], [true, 5, 1, 1])
    for (const view of evaluations) assert.equal(await readFile(path.join(root, 'evaluations', view.id, 'record/prompt.md'), 'utf8'), '/exec --timeout 1800 .kinex/programs/policy.py')
    const launches = (await readFile(path.join(state, 'calls.log'), 'utf8')).split('\n').filter(line => line.startsWith('launch '))
    assert.equal(launches.length, 2 + 5)
    assert.ok(launches.every(line => /^launch sim\/sort --execution-mode stepped --early-stop --detach --seed \d --json$/.test(line)))
    // Each job's process printed its one line of how it ended.
    const log = await readFile(path.join(root, 'drive.log'), 'utf8')
    for (const id of ['p001', 'p002', ...evaluations.map(view => view.id)]) assert.match(log, new RegExp(`^${id}, `, 'm'))
  })

  await t.test('drive again continues the newest run, here one that has ended; status and install need no model', async () => {
    const before = fake.requests.length
    assert.ok((await invoke(cwd, '/code-as-policy drive')).stdout.includes(`its best program is ${clean}.`))
    const status = (await invoke(cwd, '/code-as-policy status')).stdout
    assert.ok(status.includes(`Best program: ${clean} (2/2 passed, 2 succeeded, 0 collisions, 8.0 s mean world time of the successes)`))
    assert.match(status, new RegExp(`- ${clean} \\(from C0 by p00\\d\\): 2/2 passed[^\\n]*; held-out seeds: 1/1 passed`))
    const target = await workspace(t)
    assert.match((await invoke(target, `/code-as-policy install ${root}`)).stdout, new RegExp(`Installed ${clean} of .*: \\.kinex/programs/policy\\.py and 1 more file`))
    assert.match(await readFile(path.join(target, '.kinex/programs/policy.py'), 'utf8'), /SOLVED TIME=8/)
    assert.equal(fake.requests.length, before)
  })

  await t.test('a plan file is checked as a plan is', async () => {
    await writeFile(path.join(cwd, 'bad.json'), JSON.stringify({ ...plan, launch: ['--seed', '9'] }))
    const fixed = await invoke(cwd, '/code-as-policy drive --plan bad.json').catch(error => error)
    assert.match(`${fixed.stdout}${fixed.stderr}`, /--seed is not a launch option of a plan/)
    await writeFile(path.join(cwd, 'unknown.json'), JSON.stringify({ ...plan, task: 'sim/fly' }))
    const unknown = await invoke(cwd, '/code-as-policy drive --plan unknown.json').catch(error => error)
    assert.match(`${unknown.stdout}${unknown.stderr}`, /Unknown tasks: sim\/fly/)
    assert.equal((await readdir(runs)).filter(entry => !entry.startsWith('.')).length, 1, 'nothing was made')
  })
})
