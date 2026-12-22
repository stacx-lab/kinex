import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { campaignPython, campaignSandbox, campaignUv, fakeProvider, isolate } from './helpers.mjs'

const exec = promisify(execFile)
const entry = fileURLToPath(new URL('../bin/kinex.mjs', import.meta.url))
const kinexSim = fileURLToPath(new URL('./fixtures/kinex-sim.mjs', import.meta.url))
const isolation = await isolate()
after(isolation.cleanup)
process.env.PI_SUBAGENTS_TEMP_ROOT = path.join(isolation.root, 'subagents')
// The campaign's own modules, run as Python: what the expression prints as JSON.
const python = campaignPython('code-as-skill', 'config, controller, sandbox')
await campaignSandbox()
await campaignUv(isolation.root)

const KEPT = '.kinex/code-as-skill'
const SKILL = '---\nname: press\ndescription: How to press and open things\n---\nPush until it clicks.\n'
const PLAYBOOK = '---\nname: playbook\ndescription: Read before acting\n---\nUse press. Only the simulator ends an episode.\n'
const PRINCIPAL = 'You turn the records of earlier trials'
const WORKER = 'Work only in this directory'
const text = content => typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join('')
const call = (name, args) => ({ tool: name, args })

const HELPER = 'Read the records of'

// What a principal does in the fake: each turn is a list of steps, chosen by the turn's last user message. With helpers,
// its first turn starts them as pi-subagents recommends and ends; their results start the turn that writes the library.
function principal(request, { badFirst, next, press = 'library/payload/skills/press/SKILL.md', helpers }) {
  const messages = request.messages
  const lastUser = messages.findLastIndex(message => message.role === 'user')
  const step = messages.slice(lastUser).filter(message => message.role === 'tool').length
  const repair = text(messages[lastUser]?.content).includes('did not pass')
  if (helpers && !repair && !messages.some(message => text(message.content).includes('subagent-notify'))) {
    const tasks = helpers.map(task => ({ agent: 'delegate', label: `Read ${task}`, task: `${HELPER} ${task} and write notes/${task.split('/').pop()}.md.` }))
    return [call('subagent', { workflow: 'parallel', args: { tasks } }), { text: 'Helpers started.' }][Math.min(step, 1)]
  }
  const steps = repair ? [call('write', { path: 'library/payload/skills/press/SKILL.md', content: SKILL }), { text: 'Fixed.' }] : [
    call('write', { path: 'library/payload/skills/playbook/SKILL.md', content: PLAYBOOK }),
    call('write', { path: press, content: badFirst ? '---\nname: press\n---\nPush.\n' : SKILL }),
    call('write', { path: 'library/memory/schedule.json', content: JSON.stringify({ next, hold: [] }) }),
    call('write', { path: 'library/memory/rows/p0001.jsonl', content: '{"task": "sim/press-button", "success": false}\n' }),
    call('bash', { command: 'reference/check' }),
    { text: 'The library is ready.' },
  ]
  return steps[Math.min(step, steps.length - 1)]
}

// What a helper does in the fake: writes the notes its task names, then ends.
function helper(request) {
  const notes = text(request.messages.find(message => message.role === 'user').content).match(/notes\/\S+\.md/)[0]
  return request.messages.at(-1).role === 'tool' ? { text: 'Noted.' } : call('write', { path: notes, content: `Findings for ${notes}\n` })
}

async function campaignDir(t, campaign) {
  const dir = await mkdtemp(path.join(isolation.root, 'campaign-'))
  const state = path.join(dir, 'sim-state')
  await mkdir(state)
  await writeFile(path.join(dir, 'campaign.json'), JSON.stringify({
    worker: { model: 'fake/test', timeoutS: 120 }, principal: { model: 'fake/test', hours: 0.05, helpers: 2 },
    sim: { command: `FAKE_KINEX_SIM_STATE=${state} ${kinexSim}`, gpus: [], rampS: 0 }, capacity: 2, ...campaign,
    // Backtests are the default; the tests of the rest of the loop turn them off, and the backtest test on.
    policy: { cycleS: 0.2, backtest: false, ...campaign.policy },
  }, null, 2))
  return dir
}

const driver = (dir, ...args) => {
  const child = spawn(process.execPath, [entry, 'code-as-skill', 'run', 'campaign.json', ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  return { child, exited: once(child, 'exit').then(([code]) => ({ code, output })) }
}
const json = async file => JSON.parse(await readFile(file, 'utf8'))
const jobs = async folder => Promise.all((await readdir(folder)).sort().map(async id => ({ id, input: await json(path.join(folder, id, 'input.json')), result: existsSync(path.join(folder, id, 'result.json')) ? await json(path.join(folder, id, 'result.json')) : undefined })))

const minimal = "'tasks': ['a/b'], 'worker': {'model': 'm'}, 'principal': {'model': 'm'}"
test('campaign.json takes H13 defaults and refuses what it does not know', async () => {
  assert.deepEqual(await python(`(lambda c: [c.episodes.perTrial, c.episodes.seeds, c.policy.maxAttempts, c.principal.hours, c.sim.command, c.policy.backtest])(config.parse({${minimal}}))`),
    [3, [0], 1, 2.5, 'kinex-sim', true])
  await assert.rejects(python(`config.parse({${minimal}, 'rounds': 3})`), /rounds: unknown field/)
  await assert.rejects(python(`config.parse({${minimal}, 'evaluation': {'tasks': ['a/b']}})`), /evaluation: unknown field/)
  await assert.rejects(python(`config.parse({'tasks': [], 'worker': {'model': 'm'}, 'principal': {'model': 'm'}})`), /tasks: must be a non-empty list/)
  await assert.rejects(python(`config.parse({${minimal}, 'episodes': {'perTrial': 0}, 'policy': {'deadline': 'soon'}})`), /episodes\.perTrial: must be a positive integer\npolicy\.deadline/)
})

test('async scheduling is opt-in, validates trial counts and permits zero extra tasks', async () => {
  const policy = value => `config.parse({${minimal}, 'policy': ${value}}).policy.asynchronous`
  assert.equal(await python(policy('{}')), null)
  assert.deepEqual(await python(`vars(${policy("{'asynchronous': {}}")})`), { first: 10, then: 20, warmup: 10 })
  assert.deepEqual(await python(`vars(${policy("{'asynchronous': {'first': 20, 'warmup': 0}}")})`), { first: 20, then: 20, warmup: 0 })
  await assert.rejects(python(policy("{'asynchronous': True}")), /policy\.asynchronous: must be an object/)
  await assert.rejects(python(policy("{'asynchronous': {'then': 0}}")), /policy\.asynchronous\.then: must be a positive integer/)
  await assert.rejects(python(policy("{'asynchronous': {'warmup': -1}}")), /policy\.asynchronous\.warmup/)
})

test('async controller cycles across publications, restarts, retries and the version cap', async () => {
  await exec('python3', [fileURLToPath(new URL('./fixtures/skill_schedule.py', import.meta.url))])
})

test('a task takes its seeds in order, each trial from where its earlier trials stopped, cyclically', async () => {
  const campaign = `config.parse({${minimal}, 'episodes': {'perTrial': 3, 'seeds': [5, 6]}})`
  assert.deepEqual(await python(`[controller.seeds_for(${campaign}, 'a/b'), controller.seeds_for(${campaign}, 'a/b', 1)]`),
    [[5, 6, 5], [6, 5, 6]])
  const own = `config.parse({${minimal}, 'episodes': {'perTrial': 2, 'seeds': {'a/b': [7, 8, 9]}}})`
  assert.deepEqual(await python(`controller.seeds_for(${own}, 'a/b', 2)`), [9, 7])
  await assert.rejects(python(`config.parse({${minimal}, 'episodes': {'seeds': {'c/d': [1]}}})`), /episodes\.seeds: no seeds for a\/b/)
})

test('a task is a name with the kinex-sim task it launches and the library part it shares', async () => {
  const shared = "'sim': 'sim/press-button', 'part': 'sim/press-button'"
  const parsed = `config.parse({'tasks': [{'name': 'press-a', ${shared}}, {'name': 'press-b', ${shared}}, 'sim/open-door'], 'worker': {'model': 'm'}, 'principal': {'model': 'm'},
    'episodes': {'perTrial': 2, 'seeds': {'press-a': [1, 3], 'press-b': [2, 4], 'sim/open-door': [7]}}})`
  assert.deepEqual(await python(`(lambda c: [c.tasks, {name: [t.sim, t.part] for name, t in c.definitions.items()}, controller.seeds_for(c, 'press-b', 1)])(${parsed})`),
    [['press-a', 'press-b', 'sim/open-door'], { 'press-a': ['sim/press-button', 'sim/press-button'], 'press-b': ['sim/press-button', 'sim/press-button'], 'sim/open-door': ['sim/open-door', 'sim/open-door'] }, [4, 2]])
  await assert.rejects(python(`config.parse({'tasks': [{'name': 'x', 'sim': 'a/b'}, 'x'], 'worker': {'model': 'm'}, 'principal': {'model': 'm'}})`), /tasks: task names must be unique/)
  await assert.rejects(python(`config.parse({'tasks': [{'name': 'x', 'seeds': [1]}], 'worker': {'model': 'm'}, 'principal': {'model': 'm'}})`), /tasks: must be/)
  // Trials install their task's part; the gate takes the parts the campaign's tasks name and keeps the schedule to task names.
  const library = await mkdtemp(path.join(isolation.root, 'library-'))
  const put = async (file, content) => { await mkdir(path.dirname(path.join(library, file)), { recursive: true }); await writeFile(path.join(library, file), content) }
  const skill = name => `---\nname: ${name}\ndescription: ${name}\n---\n${name}\n`
  await put('payload/skills/playbook/SKILL.md', skill('playbook'))
  await put('payload/tasks/sim/press-button/skills/press-button/SKILL.md', skill('press-button'))
  const workspace = await mkdtemp(path.join(isolation.root, 'workspace-'))
  assert.deepEqual(await python(`__import__('library').install(${JSON.stringify(library)}, ${JSON.stringify(workspace)}, ${parsed}.definitions['press-b'].part)`), ['playbook', 'press-button'])
  const file = path.join(library, 'tasks.json')
  await writeFile(file, JSON.stringify([{ name: 'press-a', sim: 'sim/press-button', part: 'sim/press-button' }, { name: 'press-b', sim: 'sim/press-button', part: 'sim/press-button' }]))
  const check = () => exec(process.execPath, [entry, 'code-as-skill', 'check', library, '--tasks', file]).then(({ stdout }) => stdout, error => error.stdout)
  assert.equal(await check(), 'No problems: the library may ship.\n')
  await put('payload/tasks/press-a/skills/x/SKILL.md', skill('x'))
  await put('memory/schedule.json', JSON.stringify({ next: ['press-b'], hold: ['sim/press-button'] }))
  const problems = await check()
  assert.match(problems, /payload\/tasks\/press-a: press-a is not a task part of this campaign/)
  assert.match(problems, /memory\/schedule\.json: sim\/press-button is not a task of this campaign/)
  assert.doesNotMatch(problems, /schedule\.json: press-b/)
})

test('the gate refuses what would not load or would cost every trial, and passes a sound library', async t => {
  const library = await mkdtemp(path.join(isolation.root, 'library-'))
  const put = async (file, content) => { await mkdir(path.dirname(path.join(library, file)), { recursive: true }); await writeFile(path.join(library, file), content) }
  const skill = (name, text) => `---\nname: ${name}\ndescription: ${name}\n---\n${text}\n`
  await put('payload/skills/playbook/SKILL.md', skill('playbook', 'Use kinex.lib.grip.close before lifting.'))
  await put('payload/skills/press/SKILL.md', SKILL)
  await put('payload/lib/grip.py', '"""Grips."""\ndef close(name):\n    return name\n')
  await put('payload/tasks/sim/press-button/skills/press-button/SKILL.md', skill('press-button', 'Step 1: press.'))
  // A task's own skill replaces the global one of the same name for that task's workers.
  await put('payload/tasks/sim/press-button/skills/press/SKILL.md', SKILL)
  await put('memory/rows/p0001.jsonl', '{"ok": true}\n')
  const tasks = path.join(library, 'tasks.json')
  await writeFile(tasks, JSON.stringify(['sim/press-button']))
  const check = () => exec(process.execPath, [entry, 'code-as-skill', 'check', library, '--tasks', tasks]).then(({ stdout }) => stdout, error => error.stdout)
  assert.equal(await check(), 'No problems: the library may ship.\n')
  await put('payload/skills/playbook/SKILL.md', skill('playbook', 'Use kinex.lib.grip.open.'))
  // Only skills/ and lib/ ship: an evaluation installs nothing else.
  await put('payload/brief.md', 'x\n')
  await put('payload/programs/run.py', 'x = 1\n')
  await put('payload/tasks/sim/press-button/brief.md', 'x\n')
  await put('payload/tasks/sim/unknown/skills/unknown/SKILL.md', skill('unknown', 'x'))
  await put('payload/lib/images.py', 'def f(:\n')
  await put('payload/skills/nameless/SKILL.md', '---\ndescription: no name\n---\n')
  await put('payload/skills/folder/SKILL.md', skill('other', 'x'))
  await put('memory/rows/p0002.jsonl', '[1]\n')
  await put('memory/schedule.json', '{"next": ["sim/unknown"]}')
  const problems = await check()
  for (const expected of [/payload\/brief\.md: only skills\/ and lib\/ ship/, /payload\/programs: only skills\/ and lib\/ ship/, /payload\/tasks\/sim\/press-button\/brief\.md: only skills\/ and lib\/ ship/,
    /sim\/unknown is not a task part of this campaign/, /images\.py: replaces the builtin/, /images\.py: does not compile/, /folder\/SKILL\.md: its name must be its folder's, folder/,
    /nameless\/SKILL\.md: frontmatter needs name and description/, /names grip\.open, which payload\/lib\/grip\.py does not define/, /p0002\.jsonl:1: not a JSON object/, /memory\/schedule\.json: sim\/unknown is not a task of this campaign/])
    assert.match(problems, expected)
  await rm(path.join(library, 'payload/skills/playbook'), { recursive: true })
  assert.match(await check(), /payload\/skills\/playbook\/SKILL\.md: missing; every worker reads it before acting/)
})

test('a job costs what its sessions and its helpers\' record, as Pi\'s /session counts it', async () => {
  const dir = await mkdtemp(path.join(isolation.root, 'job-'))
  const put = async (file, entries) => { await mkdir(path.dirname(path.join(dir, file)), { recursive: true }); await writeFile(path.join(dir, file), entries.map(entry => typeof entry === 'string' ? entry : JSON.stringify(entry)).join('\n')) }
  const spent = (input, output, cacheRead, cacheWrite, cost) => ({ input, output, cacheRead, cacheWrite, cost: { total: cost } })
  const reply = usage => ({ type: 'message', message: { role: 'assistant', usage } })
  // Replies, tool results, model calls beside the conversation and compactions; a line half-written at a deadline is skipped.
  await put('record/session.jsonl', [{ type: 'message', message: { role: 'user', content: 'go' } }, reply(spent(10, 2, 100, 5, 0.5)),
    { type: 'message', message: { role: 'toolResult', usage: spent(1, 0, 0, 0, 0.25) } }, { type: 'usage', kind: 'subagent', usage: spent(3, 4, 0, 0, 0.125) },
    { type: 'compaction', usage: spent(50, 5, 0, 0, 0.0625) }, '{"type": "message"'])
  await put('record/session/run/run-0/session.jsonl', [reply(spent(7, 1, 0, 0, 0.5))])
  await put('workspace/session.jsonl', [reply(spent(1000, 0, 0, 0, 9))])
  assert.deepEqual(await python(`__import__('jobs').usage(${JSON.stringify(dir)})`), { input: 71, output: 12, cacheRead: 100, cacheWrite: 5, cost: 1.4375 })
})

test('a principal\'s pi-subagents reads the configuration its campaign wrote, bound read-only over the user\'s', async () => {
  // After the agent folder it lies in, at a mount point the host user made.
  const own = await mkdtemp(path.join(isolation.root, 'subagent-'))
  const target = path.join(process.env.KINEX_CONFIG_DIR, 'agent/extensions/subagent')
  const argv = kind => python(`sandbox.sandboxed('${kind}', ['true'], '/', [], None, subagents=${JSON.stringify(own)})`)
  const bwrap = await argv('bwrap')
  const at = bwrap.findIndex((word, index) => word === '--ro-bind' && bwrap[index + 1] === own && bwrap[index + 2] === target)
  assert.ok(at > bwrap.indexOf(path.dirname(path.dirname(target))) && existsSync(target), bwrap.join(' '))
  assert.ok((await argv('docker')).includes(`type=bind,source=${own},target=${target},readonly`))
  assert.ok(!(await python(`sandbox.sandboxed('bwrap', ['true'], '/', [], None)`)).includes(target))
})

test('a campaign runs as a command: trials, a principal, the next version, until every task is solved; the driver can be stopped and continued', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  const firstWorker = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(release.resolve)
  let workers = 0
  fake.respond = request => {
    const said = JSON.stringify(request.messages)
    if (said.includes(PRINCIPAL)) return principal(request, { next: [], helpers: ['sim/open-door', 'sim/press-button'] })
    if (said.includes(HELPER)) return helper(request)
    if (said.includes(WORKER)) {
      if (++workers === 1) { firstWorker.resolve(); return { wait: release.promise, text: 'Done.\n\n## For the library\n- observed: the button needs a press' } }
      return { text: 'Done.\n\n## For the library\n- observed: the door opens with a press' }
    }
    return { text: 'UNEXPECTED_SESSION' }
  }
  const dir = await campaignDir(t, { tasks: ['sim/open-door', 'sim/press-button'], episodes: { perTrial: 2, seeds: [3, 4] } })
  // The driver is stopped while the first worker runs: its trial goes on without it.
  const first = driver(dir)
  await Promise.race([firstWorker.promise, first.exited.then(({ output }) => { throw new Error(`the driver ended before a worker started:\n${output}`) })])
  first.child.kill('SIGTERM')
  const stopped = await first.exited
  assert.equal(stopped.code, 0, stopped.output)
  assert.match(stopped.output, /driver stopped; its jobs go on/)
  const running = (await jobs(path.join(dir, KEPT, 'trials'))).filter(job => !job.result)
  assert.ok(running.length >= 1)
  // Run again: it adopts the trials still running and goes on to the end.
  const second = driver(dir)
  release.resolve()
  const { code, output } = await second.exited
  assert.equal(code, 0, output)
  assert.match(output, /every task solved: 2\/2 tasks after 6 episodes, 1 distilled versions/)

  assert.deepEqual((await readdir(path.join(dir, KEPT, 'libraries'))).filter(name => !name.startsWith('.')), ['V0', 'V1'])
  assert.equal(await readFile(path.join(dir, KEPT, 'libraries/V1/payload/skills/press/SKILL.md'), 'utf8'), SKILL)
  assert.equal((await json(path.join(dir, KEPT, 'libraries/V1/manifest.json'))).origin, 'p0001')
  const trials = await jobs(path.join(dir, KEPT, 'trials'))
  const v0 = trials.filter(trial => trial.input.label === 'V0')
  const v1 = trials.filter(trial => trial.input.label === 'V1')
  assert.deepEqual(v0.map(trial => [trial.result.scored, trial.result.success, trial.result.episodes.length]), [[true, false, 2], [true, false, 2]])
  assert.deepEqual(v0.map(trial => trial.input.seeds), [[3, 4], [3, 4]])
  assert.deepEqual(v1.map(trial => [trial.result.success, trial.result.episodes.length, trial.input.attempt]).sort(), [[true, 1, 2], [true, 1, 2]])
  // The second episode of a trial was told the first did not succeed, and kept what the first left.
  const prompt2 = await readFile(path.join(dir, KEPT, 'trials', v0[0].id, 'e2/prompt.md'), 'utf8')
  assert.match(prompt2, /Episode 1 of this trial did not succeed/)
  assert.match(prompt2, /episode 2 of at most 2/)
  assert.match(await readFile(path.join(dir, KEPT, 'trials', v0[0].id, 'record/memo.md'), 'utf8'), /## For the library/)
  assert.ok(existsSync(path.join(dir, KEPT, 'trials', v0[0].id, 'e1/history.md')))
  // The principal's workspace: the corpus, the reference with its gate, and pi-subagents loaded there alone.
  const workspace = path.join(dir, KEPT, 'principals/p0001/workspace')
  const index = (await readFile(path.join(workspace, 'runs/INDEX.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(index.map(line => [line.version, line.success, line.episodes.length, line.new]), [['V0', false, 2, true], ['V0', false, 2, true]])
  assert.match(await readFile(path.join(workspace, 'runs/TASKS.md'), 'utf8'), /## sim\/press-button \[UNSOLVED\]\ngoal: press the button/)
  assert.ok(existsSync(path.join(workspace, 'runs', v0[0].id, 'e1/summary.md')))
  assert.ok(!existsSync(path.join(workspace, 'runs', v0[0].id, 'e1/workspace')))
  assert.match((await json(path.join(workspace, '.kinex/agent/settings.json'))).packages[0], /node_modules\/pi-subagents$/)
  assert.ok(existsSync(path.join(workspace, 'reference/check')))
  const result = await json(path.join(dir, KEPT, 'principals/p0001/result.json'))
  assert.equal(result.version, 'V1')
  // The principal ran the gate itself, as a command in its sandbox.
  const record = path.join(dir, KEPT, 'principals/p0001/record')
  const session = await readFile(path.join(record, 'session.jsonl'), 'utf8')
  assert.match(session, /No problems: the library may ship/)
  // Its helpers ran as pi-subagents recommends: started together, with no wait, they wrote their notes and their results
  // came back to it, the headless session waiting for them; their sessions lie beside its own and their cost counts in its.
  assert.deepEqual(await json(path.join(dir, KEPT, 'principals/p0001/subagent/config.json')), { disabledFeatures: ['session-sharing', 'external-machines'], globalConcurrencyLimit: 2 })
  assert.deepEqual(await Promise.all(['open-door', 'press-button'].map(name => readFile(path.join(workspace, `notes/${name}.md`), 'utf8'))),
    ['Findings for notes/open-door.md\n', 'Findings for notes/press-button.md\n'])
  assert.match(session, /subagent-notify/)
  const helpers = (await readdir(record, { recursive: true })).filter(file => file.endsWith(`${path.sep}session.jsonl`))
  assert.equal(helpers.length, 2, helpers.join(' '))
  const asked = fake.requests.filter(request => [PRINCIPAL, HELPER].some(marker => JSON.stringify(request.messages).includes(marker)))
  assert.ok(asked.some(request => !JSON.stringify(request.messages).includes(PRINCIPAL)))
  assert.equal(result.usage.output, 20 * asked.length)
  // Only workers, the principal and its helpers ever asked the model: the loop is code.
  assert.ok(fake.requests.every(request => [WORKER, PRINCIPAL, HELPER].some(marker => JSON.stringify(request.messages).includes(marker))))
  const { stdout } = await exec(process.execPath, [entry, 'code-as-skill', 'status'], { cwd: dir })
  assert.match(stdout, /Solved 2\/2 tasks after 6 episodes/)
  assert.match(stdout, /p0001 from V0: published V1/)
  const curve = (await readFile(path.join(dir, KEPT, 'curve.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual([curve.at(-1).episodes, curve.at(-1).solved], [6, 2])
  // A version's workers are told to read its playbook before acting, and to save no programs.
  const shipped = []
  for (const id of await readdir(path.join(dir, KEPT, 'trials'))) {
    if (JSON.parse(await readFile(path.join(dir, KEPT, 'trials', id, 'input.json'), 'utf8')).label === 'V1') shipped.push(id)
  }
  const prompt = await readFile(path.join(dir, KEPT, 'trials', shipped[0], 'e1/prompt.md'), 'utf8')
  assert.match(prompt, /Before you act, read the skill `playbook`\./)
  assert.match(prompt, /Do not save programs in `\.kinex\/programs\/`/)
  // A version installs into the workspace's .kinex as a trial ships it, from any folder of the workspace.
  assert.match((await exec(process.execPath, [entry, 'code-as-skill', 'install', 'V1'], { cwd: path.join(dir, 'sim-state') })).stdout, /Installed V1 into /)
  assert.equal(await readFile(path.join(dir, '.kinex/skills/press/SKILL.md'), 'utf8'), SKILL)
  await assert.rejects(exec(process.execPath, [entry, 'code-as-skill', 'install', 'V9'], { cwd: dir }), /No library V9; this workspace has V0, V1/)
  await assert.rejects(exec(process.execPath, [entry, 'code-as-skill', 'install', 'V1', '--task', 'sim/press-button'], { cwd: dir }), /V1 has no part for sim\/press-button/)
})

test('a campaign starts from another campaign\'s library, and every principal reads the campaign\'s notice', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  fake.respond = request => {
    const said = JSON.stringify(request.messages)
    if (said.includes(PRINCIPAL)) return principal(request, { next: [] })
    if (said.includes(WORKER)) return { text: 'Done.\n\n## For the library\n- observed: the button needs a press' }
    return { text: 'UNEXPECTED_SESSION' }
  }
  // Another campaign's V3: a playbook, no press skill, and memory rows of its own p0003.
  const base = await mkdtemp(path.join(isolation.root, 'base-'))
  const put = async (file, content) => { await mkdir(path.dirname(path.join(base, file)), { recursive: true }); await writeFile(path.join(base, file), content) }
  await put('V3/manifest.json', JSON.stringify({ version: 'V3', origin: 'p0003', createdAt: '2026-01-01T00:00:00Z' }))
  await put('V3/payload/skills/playbook/SKILL.md', PLAYBOOK)
  await put('V3/memory/rows/p0003.jsonl', '{"from": "the other campaign"}\n')
  const dir = await campaignDir(t, {
    tasks: ['sim/press-button'], library: path.join(base, 'V3'), episodes: { perTrial: 1, seeds: [3, 4] },
    principal: { model: 'fake/test', hours: 0.05, helpers: 2, notice: 'This campaign starts from another one\'s V3.' },
  })
  const { code, output } = await driver(dir).exited
  assert.equal(code, 0, output)
  assert.match(output, /every task solved: 1\/1 tasks after 2 episodes, 1 distilled versions/)
  // V3 lacked the skill and failed; V4, numbered on from it, had it.
  assert.deepEqual((await readdir(path.join(dir, KEPT, 'libraries'))).filter(name => !name.startsWith('.')), ['V3', 'V4'])
  const trials = await jobs(path.join(dir, KEPT, 'trials'))
  assert.deepEqual(trials.map(trial => [trial.input.label, trial.input.seeds, trial.result.success]), [['V3', [3], false], ['V4', [4], true]])
  // The principal read the campaign's notice, kept the inherited rows, and named its own apart.
  const workspace = path.join(dir, KEPT, 'principals/p0001/workspace')
  assert.match(await readFile(path.join(workspace, 'NOTICE.md'), 'utf8'), /This campaign starts from another one's V3\./)
  assert.equal(await readFile(path.join(dir, KEPT, 'libraries/V4/memory/rows/p0003.jsonl'), 'utf8'), '{"from": "the other campaign"}\n')
  assert.ok(fake.requests.some(request => JSON.stringify(request.messages).includes('This session is p0001-V3')))
})

test('a backtest passes a solved task only when the next version solves it with its global payload alone; a failed one reopens it', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  fake.respond = request => {
    const said = JSON.stringify(request.messages)
    // p0001 and p0002 keep the press skill in the task's own part; p0003 makes it global.
    if (said.includes(PRINCIPAL)) return principal(request, { next: [], press: said.includes('This session is p0003') ? undefined : 'library/payload/tasks/sim/press-button/skills/press/SKILL.md' })
    if (said.includes(WORKER)) return { text: 'Done.' }
    return { text: 'UNEXPECTED_SESSION' }
  }
  const dir = await campaignDir(t, { tasks: ['sim/press-button'], episodes: { perTrial: 1, seeds: [3, 4, 5, 6, 7] }, policy: { backtest: true } })
  const { code, output } = await driver(dir).exited
  assert.equal(code, 0, output)
  assert.match(output, /every task passed its backtest: 1\/1 tasks after 5 episodes, 3 distilled versions/)
  // V1 solved it with its task part; V2's backtest, with the global payload alone, failed and reopened it at once; V2 solved it
  // again; V3, with the skill made global, passed. Each trial took the task's next starting state.
  const trials = await jobs(path.join(dir, KEPT, 'trials'))
  assert.deepEqual(trials.map(trial => [trial.input.label, trial.input.seeds, trial.result.success]),
    [['V0', [3], false], ['V1', [4], true], ['back-V2', [5], false], ['V2', [6], true], ['back-V3', [7], true]])
  const failed = trials[2].id
  // Its worker was told what an evaluation episode tells it: the goal, then kinex-eval task06's RoboDojo guidance, no skill named.
  const told = await readFile(path.join(dir, KEPT, 'trials', failed, 'e1/prompt.md'), 'utf8')
  assert.match(told, /^press the button[\s\S]*\n\nThe stepped simulation advances only while you await a device goal/)
  assert.doesNotMatch(told, /playbook|Before you act|For the library/)
  assert.ok(!existsSync(path.join(dir, KEPT, 'trials', failed, 'e1/workspace/.kinex/skills/press')))
  // The principal after the failed backtest read it, with the rule, and the task as solved again with its backtest due.
  const workspace = path.join(dir, KEPT, 'principals/p0003/workspace')
  assert.ok((await json(path.join(dir, KEPT, 'principals/p0003/input.json'))).trials.includes(failed))
  const tasks = await readFile(path.join(workspace, 'runs/TASKS.md'), 'utf8')
  assert.match(tasks, /# Tasks: 0\/1 passed their backtest/)
  assert.match(tasks, /## sim\/press-button \[solved, backtest due\]/)
  assert.match(tasks, new RegExp(`- back-V2: 0/1 ${failed}\\[failure\\]`))
  assert.match(await readFile(path.join(workspace, 'runs/PROTOCOL.md'), 'utf8'), /passes once its backtest succeeded/)
  assert.ok(fake.requests.some(request => JSON.stringify(request.messages).includes('Backtests. A task counts only once it passes its backtest')))
  const { stdout } = await exec(process.execPath, [entry, 'code-as-skill', 'status'], { cwd: dir })
  assert.match(stdout, /Passed the backtest: 1\/1 tasks after 5 episodes/)
  assert.match(stdout, /back-V2: 0\/1 successes/)
})

test('batches open in order, and a library the gate refuses is repaired in the same conversation', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  fake.respond = request => {
    const said = JSON.stringify(request.messages)
    if (said.includes(PRINCIPAL)) return principal(request, { badFirst: true, next: ['sim/press-button'] })
    if (said.includes(WORKER)) return { text: 'Done.' }
    return { text: 'UNEXPECTED_SESSION' }
  }
  const dir = await campaignDir(t, { tasks: ['sim/open-door', 'sim/press-button'], episodes: { perTrial: 1 }, policy: { batches: [1] } })
  const { code, output } = await driver(dir).exited
  assert.equal(code, 0, output)
  assert.match(output, /batch 1 opened with V0: sim\/open-door\n/)
  assert.match(output, /batch 2 opened with V1: sim\/press-button\n/)
  assert.match(output, /every task solved: 2\/2 tasks/)
  assert.equal((await json(path.join(dir, KEPT, 'principals/p0001/result.json'))).version, 'V1')
  assert.match(await readFile(path.join(dir, KEPT, 'principals/p0001/record/session.jsonl'), 'utf8'), /did not pass/)
})

test('a warm-up trial runs during distillation and waits for its own failure to be incorporated', { timeout: 180000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  // P1 waits for the warm-up worker. That worker finishes only after P2 takes its snapshot.
  const warm = Promise.withResolvers()
  const second = Promise.withResolvers()
  t.after(() => { warm.resolve(); second.resolve() })
  fake.respond = request => {
    const said = JSON.stringify(request.messages)
    if (said.includes(PRINCIPAL)) {
      if (said.includes('This session is p0002')) second.resolve()
      return { wait: warm.promise, ...principal(request, { next: [] }) }
    }
    if (said.includes('press the button')) {
      warm.resolve()
      return { wait: second.promise, text: 'Done.' }
    }
    return { text: 'Done.' }
  }
  const dir = await campaignDir(t, {
    tasks: ['sim/open-door', 'sim/press-button'], episodes: { perTrial: 1 },
    policy: { batches: [1], asynchronous: { first: 1, then: 1, warmup: 1 } },
  })
  const { code, output } = await driver(dir).exited
  assert.equal(code, 0, output)
  assert.match(output, /every task solved: 2\/2 tasks after 4 episodes/)
  const trials = await jobs(path.join(dir, KEPT, 'trials'))
  assert.deepEqual(trials.map(job => [job.input.task, job.input.label, job.result.success]), [
    ['sim/open-door', 'V0', false], ['sim/press-button', 'V0', false],
    ['sim/open-door', 'V1', true], ['sim/press-button', 'V3', true],
  ])
  const principals = await jobs(path.join(dir, KEPT, 'principals'))
  assert.deepEqual(principals.map(job => job.input.fresh), [['t0001'], ['t0003'], ['t0002']])
  assert.deepEqual(principals[1].input.running, { 'sim/press-button': 'V0' })
  const runs = id => path.join(dir, KEPT, 'principals', id, 'workspace/runs')
  assert.match(await readFile(path.join(runs('p0001'), 'TASKS.md'), 'utf8'), /Not yet opened/)
  assert.match(await readFile(path.join(runs('p0002'), 'TASKS.md'), 'utf8'), /A trial with V0 was running/)
  const index = (await readFile(path.join(runs('p0003'), 'INDEX.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(index.map(row => [row.version, row.new]), [['V0', false], ['V0', true], ['V1', false]])
})

test('async backtesting reopens practice and waits for the new success to be incorporated', { timeout: 180000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  fake.respond = request => {
    const said = JSON.stringify(request.messages)
    if (!said.includes(PRINCIPAL)) return { text: 'Done.' }
    // First teach the task, then make its skill global in the session that sees the failed backtest.
    const local = /This session is p000[12]-/.test(said)
    return principal(request, { next: [], press: local ? 'library/payload/tasks/sim/press-button/skills/press/SKILL.md' : undefined })
  }
  const dir = await campaignDir(t, {
    tasks: ['sim/press-button'], episodes: { perTrial: 1, seeds: [1, 2, 3, 4, 5] },
    policy: { backtest: true, asynchronous: { then: 1 } },
  })
  const { code, output } = await driver(dir).exited
  assert.equal(code, 0, output)
  assert.match(output, /every task passed its backtest: 1\/1 tasks after 5 episodes, 4 distilled versions/)
  const trials = await jobs(path.join(dir, KEPT, 'trials'))
  assert.deepEqual(trials.map(job => [job.input.label, job.input.seeds, job.result.success]), [
    ['V0', [1], false], ['V1', [2], true], ['back-V2', [3], false], ['V2', [4], true], ['back-V4', [5], true],
  ])
  const principals = await jobs(path.join(dir, KEPT, 'principals'))
  assert.deepEqual(principals[2].input.running, { 'sim/press-button': 'V2' })
  assert.deepEqual(principals[3].input.fresh, ['t0004'])
})

test('stop --jobs stops the driver and its trials: a stopped trial leaves no result, its simulator is stopped, and running again retries it at once', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  const working = Promise.withResolvers()
  const never = Promise.withResolvers()
  t.after(never.resolve)
  let stopped = false
  fake.respond = request => {
    if (!JSON.stringify(request.messages).includes(WORKER)) return { text: 'UNEXPECTED_SESSION' }
    if (stopped) return { text: 'Done.' }
    working.resolve()
    return { wait: never.promise, text: 'Done.' }
  }
  const dir = await campaignDir(t, { tasks: ['sim/press-button'], episodes: { perTrial: 1 }, policy: { maxEpisodes: 1 } })
  const running = driver(dir)
  await Promise.race([working.promise, running.exited.then(({ output }) => { throw new Error(`no worker started:\n${output}`) })])
  const { stdout } = await exec(process.execPath, [entry, 'code-as-skill', 'stop', '--jobs'], { cwd: dir })
  assert.match(stdout, /Stopped the driver \d+\. Stopped t0001\./)
  await running.exited
  const trial = path.join(dir, KEPT, 'trials/t0001')
  for (let i = 0; i < 100 && existsSync(path.join(trial, 'simulator.json')); i++) await new Promise(resolve => setTimeout(resolve, 100))
  assert.ok(!existsSync(path.join(trial, 'result.json')))
  assert.ok(!existsSync(path.join(trial, 'simulator.json')))
  assert.match(await readFile(path.join(dir, 'sim-state/calls.log'), 'utf8'), /^stop run1 /m)
  // A stop is not a failure of the task: the next run tries it again at once, without waiting or using a retry.
  stopped = true
  const again = await driver(dir).exited
  assert.equal(again.code, 0, again.output)
  assert.match(again.output, /t0002: sim\/press-button with V0, attempt 1/)
  assert.match(again.output, /episode budget reached: 0\/1 tasks after 1 episodes/)
})

test('an episode whose model calls fail is not judged: the trial is retried after a delay, not counted as the task failing', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  let failures = 0
  fake.respond = request => {
    if (!JSON.stringify(request.messages).includes(WORKER)) return { text: 'UNEXPECTED_SESSION' }
    // The first worker's model calls are rate limited, Pi's own retry included.
    return failures++ < 2 ? { status: 429, body: 'rate limited' } : { text: 'Done.' }
  }
  const dir = await campaignDir(t, { tasks: ['sim/press-button'], episodes: { perTrial: 1 }, policy: { maxEpisodes: 1, cycleS: 1 } })
  const { code, output } = await driver(dir).exited
  assert.equal(code, 0, output)
  const [first, second] = await jobs(path.join(dir, KEPT, 'trials'))
  assert.deepEqual([first.result.scored, second.result.scored], [false, true])
  assert.match(first.result.episodes[0].error, /^the model call failed: /)
  // It was tried again a minute after, and the campaign ended on the one episode that counts.
  const { startedAt } = await json(path.join(dir, KEPT, 'trials', second.id, 'claim.json'))
  assert.ok(Date.parse(startedAt) - Date.parse(first.result.endedAt) >= 60_000)
  assert.match(output, /episode budget reached: 0\/1 tasks after 1 episodes/)
})
