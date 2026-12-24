import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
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
const python = campaignPython('code-as-release', 'config, r2si, release, pathlib')
await campaignSandbox()
await campaignUv(isolation.root)

const KEPT = '.kinex/code-as-release'
const TASKS = ['sim/open-door', 'sim/press-button']
const REFLECTION = 'You are the outer agent'
const json = async file => JSON.parse(await readFile(file, 'utf8'))
const lines = async file => (await readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
const said = request => JSON.stringify(request.messages)
const jobs = async folder => Promise.all((await readdir(folder)).sort().map(async id => ({ id, input: await json(path.join(folder, id, 'input.json')), result: await json(path.join(folder, id, 'result.json')) })))
const write = (...files) => ({ tools: files.map(([file, content]) => ({ name: 'write', args: { path: file, content } })) })
const skill = (name, text) => `---\nname: ${name}\ndescription: ${text}\n---\n${text}\n`

async function campaignDir(campaign = {}) {
  const dir = await mkdtemp(path.join(isolation.root, 'campaign-'))
  const state = path.join(dir, 'sim-state')
  await mkdir(state)
  await writeFile(path.join(dir, 'campaign.json'), JSON.stringify({
    tasks: TASKS, worker: { model: 'fake/test', timeoutS: 120 }, capacity: 6,
    sim: { command: `FAKE_KINEX_SIM_STATE=${state} ${kinexSim}`, gpus: [], rampS: 0 }, ...campaign, policy: { cycleS: 0.2, ...campaign.policy },
  }, null, 2))
  return dir
}

const kinex = (dir, ...args) => exec(process.execPath, [entry, 'code-as-release', ...args], { cwd: dir })
async function driver(dir) {
  const child = spawn(process.execPath, [entry, 'code-as-release', 'run', 'campaign.json'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const [code] = await once(child, 'exit')
  return { code, output }
}

test('campaign.json takes R2SI\'s defaults, keeps held-out seeds apart, and puts every task in one group', async () => {
  const minimal = "'tasks': ['a/b', 'a/c'], 'worker': {'model': 'm'}"
  assert.deepEqual(await python(`(lambda c: [c.group, c.episodes.collection, c.episodes.validation, c.reflection.episodes, c.policy.rounds, c.policy.actionRatio])(config.parse({${minimal}}))`),
    [{ 'a/b': 'all', 'a/c': 'all' }, [0], [1, 2, 3], 12, 2, 1.15])
  await assert.rejects(python(`config.parse({${minimal}, 'episodes': {'validation': [0, 1, 2]}})`), /a\/b is collected and validated on the same seed/)
  await assert.rejects(python(`config.parse({${minimal}, 'episodes': {'validation': [1, 1, 2]}})`), /a\/b needs at least 3 seeds/)
  await assert.rejects(python(`config.parse({${minimal}, 'groups': {'x': ['a/b']}})`), /every task must be in exactly one group/)
})

test('R2SI\'s rules: no group may lose score or success or take 15% more actions, and no text is addressed to a task', async () => {
  const rows = (...found) => `{${found.map(([group, success, score, actions], at) => `('${group}', ${at}): {'success': ${success ? 'True' : 'False'}, 'score': ${score}, 'actions': ${actions}}`).join(', ')}}`
  const passes = (before, after) => python(`r2si.compare(${rows(...before)}, ${rows(...after)}, lambda case: case[0])['regressions']`)
  const base = [['a', true, 100, 100], ['a', false, 40, 100], ['b', false, 10, 100]]
  assert.deepEqual(await passes(base, base), [])
  assert.deepEqual(await passes(base, [['a', true, 100, 114], ['a', true, 100, 114], ['b', false, 10, 114]]), [])
  // A gain in one group does not make up for a loss in another.
  assert.deepEqual(await passes(base, [['a', true, 100, 100], ['a', true, 100, 100], ['b', false, 9, 100]]), ['b'])
  assert.deepEqual(await passes(base, [['a', true, 100, 130], ['a', false, 40, 130], ['b', false, 10, 100]]), ['a'])
  await assert.rejects(python(`r2si.compare(${rows(base[0])}, ${rows(...base)}, lambda case: case[0])`), /exact same held-out cases/)
  assert.deepEqual(await python("[bool(r2si.text_problem(text, release.names_of(['sim/open-door']))) for text in ('Pull the door open.', 'For Open_Door, pull.', 'Only for the task at hand.', 'If the task is long, hurry.')]"), [false, true, true, true])
})

test('a campaign collects, reflects, validates both releases on the same scenes, and activates what does no worse', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  let reflections = 0
  fake.respond = request => {
    const text = said(request), step = request.messages.filter(message => message.role === 'tool').length
    if (!text.includes(REFLECTION)) return { text: 'I am done.' }
    if (!step) reflections++
    const proposal = id => ['proposal.json', JSON.stringify({ hypothesis: `Round ${reflections}.`, evidence_episode_ids: [id], expected_behavior: ['Presses.'], risks: [] })]
    // An episode of the stand-in simulator succeeds when the workspace has the press skill. The first reflection first names a
    // task and cites nothing it read, then mends both; the second takes the skill away.
    if (reflections === 1 && !text.includes('cannot be validated yet')) {
      return step ? { text: 'Done.' } : write(['library/skills/press/SKILL.md', skill('press', 'Press as in open-door.')], ['library/memory/look.md', 'Look before you move.\n'], ['library/lib/pressing.py', '"""Pressing."""\n'], proposal('t9999'))
    }
    if (reflections === 1) return step >= 4 && !text.includes('Press until it clicks') ? write(['library/skills/press/SKILL.md', skill('press', 'Press until it clicks.')], proposal('t0001')) : { text: 'Fixed.' }
    return step ? { text: 'Done.' } : { tools: [{ name: 'bash', args: { command: 'rm -r library/skills/press' } }, ...write(proposal('t0001')).tools] }
  }
  const dir = await campaignDir({ groups: { doors: [TASKS[0]], buttons: [TASKS[1]] }, episodes: { collection: [0, 9] }, reflection: { episodes: 3 } })
  const { code, output } = await driver(dir)
  assert.equal(code, 0, output)
  assert.match(output, /rounds done: 1 of 2 candidates activated; R1 is active/)
  const kept = path.join(dir, KEPT)
  const [trials, reflected, { rounds }] = [await jobs(path.join(kept, 'trials')), await jobs(path.join(kept, 'reflections')), await json(path.join(kept, 'state.json'))]
  const of = (round, purpose, release) => trials.filter(({ input }) => input.round === round && input.purpose === purpose && input.release === release)

  await t.test('a round collects each task once, then runs both releases on every held-out seed', () => {
    assert.equal(trials.length, 2 * (2 + 2 * 2 * 3))
    assert.deepEqual([1, 2].map(round => of(round, 'collection', round === 1 ? 'R0' : 'R1').map(({ input }) => [input.task, input.seed])), [TASKS.map(task => [task, 0]), TASKS.map(task => [task, 9])])
    const cases = found => found.map(({ input }) => `${input.task}/${input.seed}`).sort()
    const expected = TASKS.flatMap(task => [1, 2, 3].map(seed => `${task}/${seed}`)).sort()
    for (const [round, release] of [[1, 'R0'], [1, 'R1'], [2, 'R1'], [2, 'R2']]) assert.deepEqual(cases(of(round, 'validation', release)), expected)
  })

  await t.test('a candidate that helps is activated, one that loses a group is not', () => {
    assert.deepEqual(rounds.map(round => [round.base, round.candidate, round.outcome]), [['R0', 'R1', 'activated'], ['R1', 'R2', 'rejected']])
    assert.deepEqual(rounds[0].report.groups.doors, { n: 3, baseline: { score: 0, success: 0, actions: 40 }, candidate: { score: 100, success: 1, actions: 40 }, passed: true })
    assert.deepEqual(rounds[1].report.regressions, ['buttons', 'doors'])
  })

  await t.test('a reflection reads the newest collected episodes and nothing held out; what the gate refuses it mends', async () => {
    assert.deepEqual(reflected.map(({ input, result }) => [input.base, input.trials.length, result.outcome, result.release]), [['R0', 2, 'proposed', 'R1'], ['R1', 3, 'proposed', 'R2']])
    const collected = new Set(trials.filter(({ input }) => input.purpose === 'collection').map(({ id }) => id))
    assert.ok(reflected.every(({ input }) => input.trials.every(id => collected.has(id))))
    assert.ok(fake.requests.some(request => /library\/skills\/press\/SKILL\.md: Learning artifacts must describe geometry/.test(said(request)) && /evidence_episode_ids must cite/.test(said(request))))
    const workspace = path.join(kept, 'reflections', reflected[1].id, 'workspace')
    assert.deepEqual((await lines(path.join(workspace, 'episodes/INDEX.jsonl'))).map(({ id }) => id), reflected[1].input.trials)
    const previous = await lines(path.join(workspace, 'previous.jsonl'))
    assert.deepEqual(previous, [{ round: 1, status: 'activated', proposal: { hypothesis: 'Round 1.', evidence_episode_ids: ['t0001'], expected_behavior: ['Presses.'], risks: [] } }])
  })

  await t.test('an episode is prompted as an evaluation, with the memory rules, and gets the skills and code', async () => {
    const episode = async (round, release) => path.join(kept, 'trials', of(round, 'validation', release)[0].id, 'e1')
    const [plain, given] = [await episode(1, 'R0'), await episode(1, 'R1')]
    assert.ok(!(await readFile(path.join(plain, 'prompt.md'), 'utf8')).includes('Shared Memory'))
    const prompt = await readFile(path.join(given, 'prompt.md'), 'utf8')
    assert.ok(prompt.includes('Reading cameras or device feedback costs zero simulation steps') && prompt.endsWith('\n\n# Shared Memory\n\nlook.md\nLook before you move.'))
    assert.ok(existsSync(path.join(given, 'workspace/.kinex/lib/pressing.py')) && !existsSync(path.join(given, 'workspace/.kinex/memory')))
  })

  await t.test('status shows the comparison; a release installs; running again continues', async () => {
    const { stdout } = await kinex(dir, 'status')
    assert.match(stdout, /R1 is active, after 2\/2 rounds and 28 episodes/)
    assert.match(stdout, /held-out successes: R0 0\/6, R1 6\/6/)
    assert.match(stdout, /doors \(3 cases\): success 100% to 0%.*: worse/)
    assert.match((await kinex(dir, 'install', 'R1')).stdout, /# Shared Memory\n\nlook\.md\nLook before you move\./)
    assert.ok(existsSync(path.join(dir, '.kinex/skills/press/SKILL.md')))
    await assert.rejects(kinex(dir, 'install', 'R9'), /No release R9; this workspace has R0, R1, R2/)
    assert.match((await driver(dir)).output, /rounds done: 1 of 2 candidates activated/)
  })
})
