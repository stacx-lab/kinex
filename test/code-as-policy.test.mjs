import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { campaignPython, campaignSandbox, campaignUv, fakeProvider, isolate } from './helpers.mjs'

const exec = promisify(execFile)
const entry = fileURLToPath(new URL('../bin/kinex.mjs', import.meta.url))
const kinexSim = fileURLToPath(new URL('./fixtures/kinex-sim.mjs', import.meta.url))
const isolation = await isolate()
after(isolation.cleanup)
// The campaign's own modules, run as Python: what the expression prints as JSON.
const python = campaignPython('code-as-policy', 'config, controller, programs, sandbox, types')
await campaignSandbox()
const uv = await campaignUv(isolation.root)

const KEPT = '.kinex/code-as-policy'
const WORKER = 'What you are making is one program'
// A program as the stand-in simulator judges it, by its marks, which also ends as a program must.
const program = marks => `"""Sorts the parts."""\n# ${marks}\nfrom kinex import finish\nfinish({"sorted": True})\n`
const said = request => JSON.stringify(request.messages)
const json = async file => JSON.parse(await readFile(file, 'utf8'))
const jobs = async folder => Promise.all((await readdir(folder)).sort().map(async id => ({ id, input: await json(path.join(folder, id, 'input.json')), result: existsSync(path.join(folder, id, 'result.json')) ? await json(path.join(folder, id, 'result.json')) : undefined })))

// The workers, scripted. Without a program, the one on seed 0 writes a fast program that bumps into the tray and the
// one on seed 1 a slower one that does not. A worker that starts from a program leaves it as it is.
function worker(request) {
  const text = said(request)
  const step = request.messages.filter(message => message.role === 'tool').length
  if (!text.includes(WORKER)) return { text: 'UNEXPECTED_SESSION' }
  const marks = text.includes('You start without a program') ? (text.includes('(seed 0)') ? 'SOLVED BUMP TIME=5' : 'SOLVED TIME=8') : undefined
  if (!marks || step) return { text: 'I am done.' }
  return { tools: [{ name: 'write', args: { path: '.kinex/programs/policy.py', content: program(marks) } }, { name: 'write', args: { path: '.kinex/lib/sorting.py', content: `"""Sorting helpers."""\n# ${marks}\n` } }] }
}

async function campaignDir(campaign) {
  const dir = await mkdtemp(path.join(isolation.root, 'campaign-'))
  const state = path.join(dir, 'sim-state')
  await mkdir(state)
  await writeFile(path.join(dir, 'campaign.json'), JSON.stringify({
    task: 'sim/sort', worker: { model: 'fake/test', timeoutS: 120 },
    sim: { command: `FAKE_KINEX_SIM_STATE=${state} ${kinexSim}`, gpus: [], rampS: 0 }, capacity: 2, ...campaign,
    policy: { cycleS: 0.2, ...campaign.policy },
  }, null, 2))
  return dir
}

const kinex = (dir, ...args) => exec(process.execPath, [entry, 'code-as-policy', ...args], { cwd: dir })
async function driver(dir) {
  const child = spawn(process.execPath, [entry, 'code-as-policy', 'run', 'campaign.json'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const [code] = await once(child, 'exit')
  return { code, output }
}

test('campaign.json takes its defaults, keeps a seed out of the held-out ones, and refuses what it does not know', async () => {
  const minimal = "'task': 'a/b', 'worker': {'model': 'm'}"
  assert.deepEqual(await python(`(lambda c: [c.tasks, c.episodes.seeds, c.episodes.holdout, c.policy.rounds, c.policy.workers, c.worker.timeoutS, c.program.timeoutS, c.sim.command])(config.parse({${minimal}}))`),
    [['a/b'], [0, 1, 2], [], 2, 2, 3600, 1800, 'kinex-sim'])
  assert.deepEqual(await python(`(lambda c: [c.episodes.seeds, c.episodes.holdout])(config.parse({${minimal}, 'episodes': {'seeds': [0, 1, 1], 'holdout': [5, 1]}}))`), [[0, 1], [5]])
  await assert.rejects(python(`config.parse({${minimal}, 'tasks': ['a/b']})`), /tasks: unknown field/)
  await assert.rejects(python(`config.parse({'worker': {'model': 'm'}})`), /task: required/)
  await assert.rejects(python(`config.parse({${minimal}, 'episodes': {'seeds': []}, 'policy': {'rounds': 0}})`), /episodes\.seeds: must be a non-empty list of non-negative integers\npolicy\.rounds: must be a positive integer/)
  // A round's workers practise on the campaign's seeds in turn.
  assert.deepEqual(await python('[controller.practice_seed([0, 1, 2], round, worker) for round in (1, 2) for worker in (1, 2)]'), [0, 1, 1, 2])
})


test('a child sees the shared Python with the interpreter it links to, wherever that is installed', async () => {
  // A program is run by Kinex's Python, which a child reads and cannot build: a uv environment links into an installation.
  const dir = await mkdtemp(path.join(isolation.root, 'python-'))
  const [installed, shared] = [path.join(dir, 'installed'), path.join(dir, 'shared')]
  await mkdir(path.join(installed, 'bin'), { recursive: true })
  await mkdir(path.join(shared, '.venv/bin'), { recursive: true })
  await writeFile(path.join(installed, 'bin/python3.12'), '')
  await symlink(path.join(installed, 'bin/python3.12'), path.join(shared, '.venv/bin/python3'))
  const readonly = argv => argv.flatMap((word, at) => word === '--ro-bind' ? [argv[at + 1]] : [])
  const seen = readonly(await python(`sandbox.sandboxed('bwrap', ['true'], '/', [], ${JSON.stringify(shared)})`))
  assert.ok(seen.includes(shared) && seen.includes(installed), seen.join(' '))
  assert.ok(!readonly(await python(`sandbox.sandboxed('bwrap', ['true'], '/', [], ${JSON.stringify(installed)})`)).includes(dir))
})

test('workers finishing together each publish their own complete version', async () => {
  const folder = await mkdtemp(path.join(isolation.root, 'programs-'))
  const code = `
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from store import publish
ready = Barrier(4, timeout=10)
def worker(i):
    def fill(staging):
        (staging / 'worker').write_text(str(i))
        ready.wait()
    return publish(${JSON.stringify(folder)}, 'P', fill, {'origin': i})
with ThreadPoolExecutor(4) as pool:
    assert sorted(pool.map(worker, range(4))) == ['P0', 'P1', 'P2', 'P3']
`
  await exec('python3', ['-c', code], { cwd: fileURLToPath(new URL('../src/campaign', import.meta.url)) })
  for (const version of await readdir(folder)) {
    const file = name => path.join(folder, version, name)
    const manifest = await json(file('manifest.json'))
    assert.equal(manifest.version, version)
    assert.equal(await readFile(file('worker'), 'utf8'), String(manifest.origin))
  }
})

test('programs are ranked by passes, then successes, reward, fewer collisions and less world time, each seed by its latest judged episode', async () => {
  const job = (id, name, seed, episode, more = '') => `types.SimpleNamespace(id='${id}', input={'program': '${name}', 'seed': ${seed}${more}}, result={'scored': ${episode ? 'True' : 'False'}, 'episodes': [${episode ?? ''}]})`
  const done = (worldS, collisions = 0, success = true) => `{'success': ${success ? 'True' : 'False'}, 'worldS': ${worldS}, 'reward': ${success ? 1 : 0.5}, 'measures': {'collisions': ${collisions}}}`
  const evaluations = `[${[
    // P1 is fast and bumps once; P2 is slower and clean; P3 is clean on one seed and fails the other; P4's episode did not run.
    job('e1', 'P1', 0, done(5, 1)), job('e2', 'P1', 1, done(5)), job('e3', 'P2', 0, done(8)), job('e4', 'P2', 1, done(9)),
    job('e5', 'P3', 0, done(3)), job('e6', 'P3', 1, done(4, 0, false)), job('e7', 'P4', 0, undefined),
    // A later judged episode of the same program and seed replaces the earlier one; a held-out one is counted apart.
    job('e8', 'P1', 1, done(7)), job('e9', 'P2', 5, done(20, 2), ", 'holdout': True"),
  ].join(', ')}]`
  const score = (name, expression = `'${name}'`) => `programs.score(${evaluations}, ${expression}, [0, 1])`
  assert.deepEqual(await python(`sorted(['P1', 'P2', 'P3', 'P4'], key=lambda name: programs.rank(${score(undefined, 'name')}))`), ['P2', 'P1', 'P3', 'P4'])
  assert.deepEqual(await python(score('P1')), { program: 'P1', judged: 2, seeds: 2, passes: 1, successes: 2, reward: 1, collisions: 1, worldS: 6 })
  assert.equal(await python(`programs.score_text(${score('P3')})`), '1/2 passed, 1 succeeded, 0 collisions, 3.0 s mean world time of the successes')
  assert.equal(await python(`programs.score_text(programs.score(${evaluations}, 'P2', [5], True))`), '0/1 passed, 1 succeeded, 2 collisions, 20.0 s mean world time of the successes')
  assert.equal(await python(`programs.score_text(${score('P4')})`), '0/2 passed, 0 succeeded, 0 collisions, - mean world time of the successes (0 of 2 seeds judged)')
})

test('a campaign runs as a command: rounds of trials, every program run by itself on every seed, the best on the held-out seeds', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  fake.respond = worker
  const dir = await campaignDir({ episodes: { seeds: [0, 1], holdout: [5, 1] }, policy: { rounds: 2, workers: 2 } })
  // The workspace has notes and no program: P0 is what it keeps, and cannot be run.
  await mkdir(path.join(dir, '.kinex/memos'), { recursive: true })
  await writeFile(path.join(dir, '.kinex/memos/task.md'), 'The tray is on the left.\n')
  const { code, output } = await driver(dir)
  assert.equal(code, 0, output)
  const kept = path.join(dir, KEPT)
  assert.deepEqual((await readdir(path.join(kept, 'programs'))).filter(name => !name.startsWith('.')).sort(), ['P0', 'P1', 'P2'])
  assert.deepEqual((await json(path.join(kept, 'programs/P0/manifest.json'))).problems, ['no program: a campaign\'s is .kinex/programs/policy.py'])
  assert.equal(await readFile(path.join(kept, 'programs/P0/payload/memos/task.md'), 'utf8'), 'The tray is on the left.\n')
  // The two workers of a round practise at once, so which of them made P1 is whichever finished first.
  const marksOf = async name => /# (.*)/.exec(await readFile(path.join(kept, 'programs', name, 'payload/programs/policy.py'), 'utf8'))[1]
  const byMarks = Object.fromEntries(await Promise.all(['P1', 'P2'].map(async name => [await marksOf(name), name])))
  const [bumping, clean] = [byMarks['SOLVED BUMP TIME=5'], byMarks['SOLVED TIME=8']]
  assert.ok(bumping && clean)
  // The program that touched nothing is the best, though the one that bumps is faster.
  assert.ok(output.includes(`rounds done: the best program is ${clean} (2/2 passed, 2 succeeded, 0 collisions, 8.0 s mean world time of the successes; held-out seeds: 1/1 passed, 1 succeeded, 0 collisions, 8.0 s mean world time of the successes); 3 programs after 9 episodes`), output)
  assert.deepEqual((await json(path.join(kept, 'state.json'))).rounds, [{ round: 1, base: 'P0', seeds: [0, 1] }, { round: 2, base: clean, seeds: [1, 0] }])
  assert.match(output, /round 1 opened from P0: 2 workers on seeds 0, 1\n/)
  // Only workers ever asked the model: the loop is code, and a program is run with none.
  assert.ok(fake.requests.length && fake.requests.every(request => said(request).includes(WORKER)))

  const trials = await jobs(path.join(kept, 'trials'))
  await t.test('a worker is given the task and the program it starts from; what it leaves is the next version', async () => {
    assert.deepEqual(trials.map(trial => [trial.input.round, trial.input.worker, trial.input.base, trial.input.seed]), [[1, 1, 'P0', 0], [1, 2, 'P0', 1], [2, 1, clean, 1], [2, 2, clean, 0]])
    assert.deepEqual(trials.map(trial => [trial.result.scored, trial.result.program]), [[true, bumping], [true, clean], [true, undefined], [true, undefined]])
    const first = await readFile(path.join(kept, 'trials', trials[0].id, 'e1/prompt.md'), 'utf8')
    assert.match(first, /^Sort the parts into the tray \(seed 0\)\.\n\nWork only in this directory/)
    assert.match(first, /\n\nYou start without a program: write `\.kinex\/programs\/policy\.py`\.\n\nSaved resources: /)
    assert.match(first, /It then has 1800 seconds of wall time/)
    assert.equal(await readFile(path.join(kept, 'trials', trials[0].id, 'e1/workspace/.kinex/memos/task.md'), 'utf8'), 'The tray is on the left.\n')
    const manifest = await json(path.join(kept, 'programs', clean, 'manifest.json'))
    assert.deepEqual([manifest.version, manifest.origin, manifest.parent, manifest.round, manifest.problems], [clean, trials[1].id, 'P0', 1, undefined])
    assert.match(await readFile(path.join(kept, 'programs', bumping, 'payload/lib/sorting.py'), 'utf8'), /SOLVED BUMP TIME=5/)
    // A worker of the second round starts from the best program, and is told how it did when it was run by itself.
    const second = await readFile(path.join(kept, 'trials', trials[2].id, 'e1/prompt.md'), 'utf8')
    assert.ok(second.includes(`You start from the best program so far, ${clean}: \`.kinex/programs/policy.py\` and what it uses are in place. Run by itself it did this: 2/2 passed, 2 succeeded, 0 collisions, 8.0 s mean world time of the successes.`))
    const note = await readFile(path.join(kept, 'trials', trials[2].id, 'e1/workspace/.kinex/memos/evaluations.md'), 'utf8')
    assert.match(note, new RegExp(`^# How this program did \\(${clean}\\)\\n`))
    assert.match(note, /- seed 0: success, 0 collisions, 8\.0 s of world time\n- seed 1: success/)
    assert.ok(existsSync(path.join(kept, 'trials', trials[2].id, 'e1/summary.md')))
  })

  await t.test('every program that can be run is run by itself on every seed, with no model, and the best on the held-out seed', async () => {
    const evaluations = await jobs(path.join(kept, 'evaluations'))
    assert.deepEqual(evaluations.map(job => `${job.input.program}/${job.input.seed}${job.input.holdout ? '/held-out' : ''}`).sort(), [`${bumping}/0`, `${bumping}/1`, `${clean}/0`, `${clean}/1`, `${clean}/5/held-out`].sort())
    const bumped = evaluations.find(job => job.input.program === bumping).result
    assert.deepEqual([bumped.scored, bumped.success, bumped.episodes[0].worldS, bumped.episodes[0].reward, bumped.episodes[0].measures.collisions], [true, true, 5, 1, 1])
    for (const job of evaluations) {
      assert.equal(await readFile(path.join(kept, 'evaluations', job.id, 'e1/prompt.md'), 'utf8'), '/exec --timeout 1800 .kinex/programs/policy.py')
      // The program ran in the sandbox and returned its result; nothing else was said in its session.
      assert.match(await readFile(path.join(kept, 'evaluations', job.id, 'e1/output.log'), 'utf8'), /"sorted": true/)
      assert.equal(job.result.usage.cost, 0)
    }
    // Kinex's Python is the campaign's, shared and read-only to a child: the first job had it built, once.
    assert.deepEqual((await uv.syncs()).filter(project => project.startsWith(realpathSync(dir))), [path.join(realpathSync(kept), 'python')])
    // The held-out seed was run last: it chose nothing.
    assert.equal(evaluations.at(-1).input.holdout, true)
    const launches = (await readFile(path.join(dir, 'sim-state/calls.log'), 'utf8')).split('\n').filter(line => line.startsWith('launch '))
    assert.equal(launches.length, 4 + 5)
    assert.ok(launches.every(line => /^launch sim\/sort --execution-mode stepped --early-stop --detach --seed \d --json$/.test(line)))
  })

  await t.test('status ranks the programs; a program is installed by its name, P<n>', async () => {
    const before = fake.requests.length
    const { stdout } = await kinex(dir, 'status')
    assert.ok(stdout.includes(`Best program: ${clean} (2/2 passed, 2 succeeded, 0 collisions, 8.0 s mean world time of the successes); cost $`), stdout)
    const ranked = stdout.split('\n').filter(line => /^ {2}P\d/.test(line)).map(line => line.trim().slice(0, 2))
    assert.deepEqual(ranked, [clean, bumping, 'P0'])
    assert.ok(stdout.includes(`  ${clean} (from P0 by ${trials[1].id}): 2/2 passed, 2 succeeded, 0 collisions, 8.0 s mean world time of the successes; held-out seeds: 1/1 passed`), stdout)
    assert.match(stdout, /P0 \(what the workspace had\): not run: no program/)
    assert.match(stdout, new RegExp(`${trials[2].id}, round 2 worker 1 from ${clean} on seed 1: left the program as it was`))
    // A program installs into the workspace's .kinex, from any folder of the workspace.
    const installed = (await kinex(path.join(dir, 'sim-state'), 'install', bumping)).stdout
    assert.match(installed, new RegExp(`Installed ${bumping} into .*\\.kinex: programs/policy\\.py and 2 more files\\. Run it with /exec \\.kinex/programs/policy\\.py\\.`))
    assert.match(await readFile(path.join(dir, '.kinex/programs/policy.py'), 'utf8'), /SOLVED BUMP TIME=5/)
    assert.match(await readFile(path.join(dir, '.kinex/lib/sorting.py'), 'utf8'), /SOLVED BUMP TIME=5/)
    await assert.rejects(kinex(dir, 'install', 'P0'), /P0 has no program to install: no program/)
    await assert.rejects(kinex(dir, 'install', 'P9'), /No program P9; this workspace has P0, P1, P2/)
    await assert.rejects(kinex(dir, 'install'), /Usage: kinex code-as-policy run/)
    assert.equal(fake.requests.length, before)
  })

  await t.test('running it again continues the campaign, here one that has ended', async () => {
    const again = await driver(dir)
    assert.equal(again.code, 0, again.output)
    assert.ok(again.output.includes(`rounds done: the best program is ${clean} `), again.output)
    assert.equal((await readdir(path.join(kept, 'trials'))).length, 4)
  })
})

test('a campaign whose task kinex-sim does not have is refused before anything starts', async () => {
  const dir = await campaignDir({ task: 'sim/fly' })
  const { code, output } = await driver(dir)
  assert.equal(code, 1)
  assert.match(output, /kinex-sim has no task sim\/fly/)
  assert.ok(!existsSync(path.join(dir, KEPT, 'programs')))
})
