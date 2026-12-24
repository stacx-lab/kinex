import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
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
const python = campaignPython('code-as-notebook', 'amp, config, debrief, notebook')
await campaignSandbox()
await campaignUv(isolation.root)

const KEPT = '.kinex/code-as-notebook'
const EXPECTED = { orders: [['e', 'a', 'd', 'c', 'b', 'f'], ['e', 'a', 'd', 'b', 'f', 'c']], sha: '832005afa07614ee59b2ffafcd87995305219da1b5e1f9c67d743aff5c9975f3', size: 141 }
const TASKS = ['sim/open-door', 'sim/press-button']
const DEBRIEF = 'This is a debrief, outside any episode'
const POINTER = 'Your workspace for this task is ./workspace'
const json = async file => JSON.parse(await readFile(file, 'utf8'))
const text = message => typeof message.content === 'string' ? message.content : (message.content ?? []).map(block => block.text ?? '').join('\n')
const said = messages => messages.map(text).join('\n')
const jobs = async folder => Promise.all((await readdir(folder)).sort().map(async id => ({ id, input: await json(path.join(folder, id, 'input.json')), result: existsSync(path.join(folder, id, 'result.json')) ? await json(path.join(folder, id, 'result.json')) : undefined })))
const write = (file, content) => ({ tools: [{ name: 'write', args: { path: file, content } }] })

// A request's last prompt, which Kinex's own context messages may follow, and how many tools have answered since.
function asked(request) {
  const at = request.messages.findLastIndex(message => message.role === 'user' && /Reading cameras|This is a debrief|was not saved/.test(text(message)))
  return { prompt: at < 0 ? '' : text(request.messages[at]), step: request.messages.slice(at + 1).filter(message => message.role === 'tool').length }
}

async function campaignDir(campaign = {}) {
  const dir = await mkdtemp(path.join(isolation.root, 'campaign-'))
  const state = path.join(dir, 'sim-state')
  await mkdir(state)
  await writeFile(path.join(dir, 'campaign.json'), JSON.stringify({
    tasks: TASKS, sim: { command: `FAKE_KINEX_SIM_STATE=${state} ${kinexSim}`, gpus: [], rampS: 0 }, ...campaign,
    worker: { model: 'fake/test', timeoutS: 120, ...campaign.worker }, policy: { cycleS: 0.2, ...campaign.policy },
  }, null, 2))
  return dir
}

const kinex = (dir, ...args) => exec(process.execPath, [entry, 'code-as-notebook', ...args], { cwd: dir })
async function driver(dir) {
  const child = spawn(process.execPath, [entry, 'code-as-notebook', 'run', 'campaign.json'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const [code] = await once(child, 'exit')
  return { code, output }
}

test('campaign.json takes AMP\'s study as its defaults and refuses what it does not know', async () => {
  const minimal = "'tasks': ['a/b-c', 'a/d-e'], 'worker': {'model': 'm'}"
  assert.deepEqual(await python(`(lambda c: [c.tasks, c.episodes.seeds, c.debrief.timeoutS, c.policy.epochs, c.policy.roundSize, c.policy.maxBytes])(config.parse({${minimal}}))`),
    [['a/b-c', 'a/d-e'], [0], 3600, 1, 1, 120000])
  await assert.rejects(python(`config.parse({${minimal}, 'principal': {'model': 'm'}})`), /principal: unknown field/)
  await assert.rejects(python(`config.parse({${minimal}, 'episodes': {'seeds': {'a/b-c': [1]}}})`), /episodes\.seeds: no seeds for a\/d-e/)
  await assert.rejects(python("config.parse({'tasks': ['a/b', 'a/b'], 'worker': {'model': 'm'}})"), /a task is listed twice/)
})

test('AMP\'s rules give what AMP\'s own code gives: the order of a pass, a notebook\'s address and size', async () => {
  // The expected values were made by apple-aiml-research/ml-amp at d887c5f (continual.epoch_order, workspace.sha_of and .size).
  const files = "{'NOTES.md': b'# Notes\\n', 'grid.npy': b'\\x93NUMPY\\xff'}"
  assert.deepEqual(await python("[amp.epoch_order(['a', 'b', 'c', 'd', 'e', 'f'], 20261027, epoch) for epoch in (0, 1)]"), EXPECTED.orders)
  assert.deepEqual(await python(`[amp.sha_of(${files}), amp.size(${files})]`), [EXPECTED.sha, EXPECTED.size])
})

test('the gate refuses a link, a notebook that is too large and one that names a task', async () => {
  const folder = await mkdtemp(path.join(isolation.root, 'notebook-'))
  const gate = most => python(`notebook.gate(${JSON.stringify(folder)}, notebook.names_of(['sim/open-door', 'sim/sort']), ${most})[1]`)
  await mkdir(path.join(folder, '__pycache__'))
  await writeFile(path.join(folder, '__pycache__/open-door.pyc'), 'open-door')
  await writeFile(path.join(folder, 'NOTES.md'), 'Open the door by its handle, then sort what is inside.\n')
  assert.deepEqual(await gate(120000), [])
  assert.match((await gate(100))[0], /bytes as an episode carries it, over 100: make it smaller/)
  await writeFile(path.join(folder, 'OpenDoor.md'), 'See open_door and sim/sort.\n')
  assert.deepEqual(await gate(120000), ['OpenDoor.md: task name OpenDoor, open_door, sim/sort'])
  await symlink('/etc/hostname', path.join(folder, 'host'))
  assert.match((await gate(120000))[0], /host is not a regular file/)
})

test('a campaign learns its tasks one after another, each from the notebook the last debrief left', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  const debriefs = []
  let places = 0
  fake.respond = request => {
    const { prompt, step } = asked(request)
    if (prompt.includes('was not saved')) return step ? { text: 'I took the name out.' } : write('workspace/NOTES.md', '# Doors\nPull, do not push.\n')
    if (prompt.includes(DEBRIEF)) {
      if (!step) debriefs.push(request.messages)
      const place = debriefs.length
      // The first debrief names a task and saves code where episodes do not find it; the second adds code; the rest change nothing.
      if (place === 1 && step < 2) return step ? write('.kinex/lib/doors.py', '"""Doors."""\n') : write('workspace/NOTES.md', '# open-door\nPull, do not push.\n')
      if (place === 2 && !step) return write('workspace/helpers.py', 'LIFT = 0.1\n')
      return { text: `Debrief ${place} done.` }
    }
    // An episode of the stand-in simulator succeeds when the workspace has the press skill; only the second place's makes it.
    if (!step) places++
    return places === 2 && !step ? write('.kinex/skills/press/SKILL.md', '---\nname: press\ndescription: Press.\n---\nPress.\n') : { text: `Episode ${places} done.` }
  }
  const dir = await campaignDir({ episodes: { seeds: { 'sim/open-door': [3, 4], 'sim/press-button': [5] } }, debrief: { embodiment: 'Every task has the same arm.' }, policy: { epochs: 2 } })
  const { code, output } = await driver(dir)
  assert.equal(code, 0, output)
  assert.match(output, /every task learned: 4 episodes, 1 successes; the notebook is N2/)
  const kept = path.join(dir, KEPT)
  const trials = await jobs(path.join(kept, 'trials'))
  const after = await jobs(path.join(kept, 'debriefs'))
  const { orders, rounds } = await json(path.join(kept, 'state.json'))

  await t.test('each pass takes every task once, in its own order, on that pass\'s seed', () => {
    assert.deepEqual(orders.map(order => [...order].sort()), [TASKS, TASKS])
    assert.deepEqual(trials.map(trial => trial.input.task), orders.flat())
    assert.deepEqual(trials.map(trial => trial.input.seed), orders.flatMap((order, epoch) => order.map(task => task === 'sim/press-button' ? 5 : 3 + epoch)))
    assert.deepEqual(rounds.map(round => [round.epoch, round.places, round.base]), [[1, [1], 'N0'], [1, [2], 'N1'], [2, [3], 'N2'], [2, [4], 'N2']])
    assert.deepEqual(trials.map(trial => [trial.input.base, trial.result.success]), [['N0', false], ['N1', true], ['N2', false], ['N2', false]])
  })

  await t.test('an episode is prompted as an evaluation, and pointed to the notebook once there is one', async () => {
    const prompts = await Promise.all(trials.map(trial => readFile(path.join(kept, 'trials', trial.id, 'e1/prompt.md'), 'utf8')))
    assert.deepEqual(prompts.map(prompt => prompt.includes(POINTER)), [false, true, true, true])
    for (const prompt of prompts) assert.ok(prompt.includes('Reading cameras or device feedback costs zero simulation steps') && !/For the library|playbook/.test(prompt))
    assert.ok(!existsSync(path.join(kept, 'trials', trials[0].id, 'e1/workspace/workspace')))
    assert.equal(await readFile(path.join(kept, 'trials', trials[2].id, 'e1/workspace/workspace/helpers.py'), 'utf8'), 'LIFT = 0.1\n')
    // What a debrief saves as Kinex content stays where it was made.
    assert.ok(!existsSync(path.join(kept, 'trials', trials[1].id, 'e1/workspace/.kinex/lib/doors.py')))
  })

  await t.test('a debrief goes on in its episode\'s conversation, with the official result and every episode so far', async () => {
    assert.deepEqual(after.map(debrief => [debrief.input.trial, debrief.input.base, debrief.result.outcome, debrief.result.notebook]),
      [[trials[0].id, 'N0', 'changed', 'N1'], [trials[1].id, 'N1', 'changed', 'N2'], [trials[2].id, 'N2', 'unchanged', undefined], [trials[3].id, 'N2', 'unchanged', undefined]])
    const [first, second] = debriefs
    assert.ok(said(first).includes('Episode 1 done.') && said(second).includes('Episode 2 done.') && !said(second).includes('Episode 1 done.'))
    const message = await readFile(path.join(kept, 'debriefs', after[0].id, 'record/prompt.md'), 'utf8')
    assert.match(message, /^Official benchmark result of this episode: FAILED: task not completed \(40 steps used\)\n.*: 1 agent turns \(model calls\), 40 simulator steps, \$0\.00 model cost/)
    assert.match(message, /started from an empty notebook\..*\(empty\)/)
    assert.match(message, /About 120 KB fits/)
    assert.match(message, /\n\nEvery task has the same arm\.\n\n/)
    const next = await readFile(path.join(kept, 'debriefs', after[1].id, 'record/prompt.md'), 'utf8')
    assert.match(next, /SUCCESS \(40 steps\)/)
    assert.match(next, /started from notebook version N1\..*\(version N1\)/)
    assert.match(next, /This episode is history\/e002\//)
    assert.ok(![message, next].some(prompt => /\$\{|open-door|press-button/.test(prompt)))
  })

  await t.test('a notebook that names a task is refused with the reason, and saved once it does not', async () => {
    assert.ok(fake.requests.some(request => said(request.messages).includes('NOTES.md: task name open-door')))
    assert.equal(await readFile(path.join(kept, 'notebooks/N1/payload/NOTES.md'), 'utf8'), '# Doors\nPull, do not push.\n')
    const manifest = await json(path.join(kept, 'notebooks/N2/manifest.json'))
    assert.deepEqual([manifest.version, manifest.parent, manifest.place, manifest.origin], ['N2', 'N1', 2, after[1].id])
    assert.deepEqual((await readdir(path.join(kept, 'notebooks/N2/payload'))).sort(), ['NOTES.md', 'helpers.py'])
  })

  await t.test('an episode\'s record is left as it was, and its cost is counted once', async () => {
    const entries = async (folder, ...parts) => (await readFile(path.join(kept, folder, ...parts, 'session.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const [episode, own] = [await entries('trials', trials[1].id, 'e1'), await entries('debriefs', after[1].id, 'record')]
    assert.ok(!JSON.stringify(episode).includes(DEBRIEF) && JSON.stringify(own).includes(DEBRIEF))
    const ids = new Set(episode.map(entry => entry.id))
    assert.ok(own.length && own.every(entry => !ids.has(entry.id)))
    assert.equal(after[1].result.summary, 'Debrief 2 done.')
    assert.ok(!existsSync(path.join(kept, 'debriefs', after[1].id, 'workspace/history')))
  })

  await t.test('status lists every place; a version installs as an episode finds it', async () => {
    const { stdout } = await kinex(dir, 'status')
    assert.match(stdout, /4\/4 places practised, 1 successes; the notebook is N2/)
    assert.match(stdout, new RegExp(`  2\\. ${orders[0][1]} on seed \\d with N1 \\(${trials[1].id}\\): success; debrief: published N2`))
    const installed = (await kinex(dir, 'install', 'N2')).stdout
    assert.ok(installed.includes(POINTER))
    assert.equal(await readFile(path.join(dir, 'workspace/helpers.py'), 'utf8'), 'LIFT = 0.1\n')
    await assert.rejects(kinex(dir, 'install', 'N1'), /exists already/)
    await assert.rejects(kinex(dir, 'install', 'N9'), /No notebook N9; this workspace has N0, N1, N2/)
  })

  await t.test('running it again continues the campaign; its tasks stay the ones it started with', async () => {
    const again = await driver(dir)
    assert.match(again.output, /every task learned: 4 episodes/)
    const campaign = await json(path.join(dir, 'campaign.json'))
    await writeFile(path.join(dir, 'campaign.json'), JSON.stringify({ ...campaign, tasks: ['sim/open-door'], episodes: {} }))
    const other = await driver(dir)
    assert.equal(other.code, 1)
    assert.match(other.output, /tasks cannot change once it has started/)
  })
})

test('an episode cut off in the middle of a call is debriefed all the same', { timeout: 120000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  fake.respond = request => asked(request).prompt.includes(DEBRIEF) ? { text: 'It ran out of time.' } : { tools: [{ name: 'bash', args: { command: 'sleep 60' } }] }
  const dir = await campaignDir({ tasks: ['sim/open-door'], worker: { timeoutS: 12 } })
  const { code, output } = await driver(dir)
  assert.equal(code, 0, output)
  const [debrief] = await jobs(path.join(dir, KEPT, 'debriefs'))
  assert.deepEqual([debrief.result.outcome, debrief.result.finished, debrief.result.summary], ['unchanged', true, 'It ran out of time.'], output)
  assert.match(await readFile(path.join(dir, KEPT, 'debriefs', debrief.id, 'record/prompt.md'), 'utf8'), /FAILED: wall time ran out/)
})

test('a round of several places practises them from one notebook and debriefs them in turn; what fails is retried, then left', async () => {
  const folder = await mkdtemp(path.join(isolation.root, 'loop-'))
  // The controller over scripted jobs: every job is judged as it starts, the second place's debrief always fails, and
  // retries wait for nothing.
  const { stdout } = await exec('python3', ['-c', `
import json
from pathlib import Path
import config, controller, driver, jobs, mode, notebook
driver.RETRY_S = 0
campaign = config.parse({'tasks': ['s/a-a', 's/b-b', 's/c-c'], 'worker': {'model': 'm'}, 'capacity': 3, 'sim': {'rampS': 0}, 'policy': {'roundSize': 2}})
layout = jobs.campaign_layout(${JSON.stringify(folder)}, mode.FOLDERS, mode.JOBS)
mode.begin(campaign, layout, None)
started, log = [], []
def start(layout, folder, prefix, input):
    dir = jobs.reserve(folder, prefix)
    jobs.write_json(dir / 'input.json', input)
    jobs.write_json(dir / 'claim.json', {'pid': 0, 'startedAt': jobs.now()})
    started.append([input['kind'], input['place'], input['base']])
    result = {'scored': True, 'success': False, 'episodes': [{}]}
    if input['kind'] == 'debrief':
        result = {'error': 'no reply'} if input['place'] == 2 else {'outcome': 'changed', 'finished': True, 'notebook': notebook.publish(layout.notebooks, None, {'place': input['place']})}
    jobs.write_json(dir / 'result.json', {**result, 'endedAt': jobs.now()})
    return dir
controller.start_job = driver.start_job = start
loop = controller.Controller(campaign, layout, None, [], 'bwrap', log.append, set())
ended = None
for _ in range(40):
    ended = ended or loop.cycle()[0]
print(json.dumps([started, loop.state['skipped'], ended]))
`], { env: { ...process.env, PYTHONPATH: ['code-as-notebook', 'campaign'].map(name => fileURLToPath(new URL(`../src/${name}`, import.meta.url))).join(path.delimiter) } })
  const [started, skipped, ended] = JSON.parse(stdout)
  assert.deepEqual(started, [['trial', 1, 'N0'], ['trial', 2, 'N0'], ['debrief', 1, 'N0'], ['debrief', 2, 'N1'], ['debrief', 2, 'N1'], ['debrief', 2, 'N1'], ['trial', 3, 'N1'], ['debrief', 3, 'N1']])
  assert.deepEqual(skipped, [2])
  assert.match(ended, /every task learned: 3 episodes/)
})
