import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, readlink, writeFile } from 'node:fs/promises'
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
const last = request => { const message = request.messages.at(-1); return typeof message.content === 'string' ? message.content : JSON.stringify(message.content) }
// The tools a request offers: those it lists, and those a model that takes tools mid-conversation was given since.
const offered = request => [...request.tools ?? [], ...request.messages.flatMap(message => message.tools ?? [])].map(tool => tool.function.name)
const offers = (request, name) => offered(request).includes(name)
const improving = request => offered(request).filter(name => name.startsWith('skill_')).sort()
const called = (request, name) => request.messages.some(message => message.tool_calls?.some(made => made.function.name === name))
const PLANNING = 'The user asks for a code-as-skill run'
const RESUMED = 'is scheduled in this Kinex again'

// The session that schedules a run, scripted: it plans, has the plan approved, and from then on
// does what skill_next says, starting the sub-agents it names and asking again when one has ended.
// How kinex-sim is run is the plan's: the session names the command in it.
function scheduler({ command = kinexSim, ...plan }) {
  return request => {
    const text = last(request)
    const has = name => offers(request, name)
    if (request.messages.at(-1).role !== 'tool') {
      if (text.includes('pi_subagents_notice')) return has('skill_next') ? call('skill_next') : { text: 'RUN_OVER' }
      return has('skill_plan') ? call('skill_plan', { ...plan, command }) : has('skill_next') ? call('skill_next') : { text: 'NO_TOOLS' }
    }
    // The calls skill_next gives are made as they are written: a wave's workflow, or the distillation.
    const waves = [...text.matchAll(/subagent\(\{ workflow: ("[^"]+"), args: \{ run: ("[^"]+"), library: ("[^"]+"), tasks: (\[[^\]]*\])(?:, most: (\d+))? \}, globalConcurrencyLimit: (\d+)(?:, maxSubagentSpawnsPerRun: (\d+))?, async: true \}\)/g)]
      .map(([, workflow, run, library, tasks, most, limit, spawns]) => ({ workflow: JSON.parse(workflow), args: { run: JSON.parse(run), library: JSON.parse(library), tasks: JSON.parse(tasks), ...(most ? { most: Number(most) } : {}) },
        globalConcurrencyLimit: Number(limit), ...(spawns ? { maxSubagentSpawnsPerRun: Number(spawns) } : {}), async: true }))
    const starts = [...waves, ...[...text.matchAll(/subagent\(\{ agent: "([^"]+)", task: "([^"]+)" \}\)/g)].map(([, agent, task]) => ({ agent, task }))]
    if (starts.length) return has('subagent') ? { tools: starts.map(args => ({ name: 'subagent', args })) } : { text: 'NO_SUBAGENT_TOOL' }
    if (/has ended|stopped on an error/.test(text)) return { text: 'RUN_OVER' }
    if (/Not started: /.test(text)) return call('skill_next')
    return { text: 'WAITING' }
  }
}

// One scripted model serves every session: the scheduling session and the
// children. A session is recognised by its prompt and its place in the script by
// the tool results it has received so far.
function script(request) {
  const text = said(request)
  const step = request.messages.filter(message => message.role === 'tool').length
  if (text.includes('You turn the records of earlier trials')) return [
    call('write', { path: 'library/payload/skills/press/SKILL.md', content: SKILL }),
    call('write', { path: 'library/payload/brief.md', content: 'BRIEF_MARKER load the press skill first.\n' }),
    // Its sub-agents start together, as its frame says: a workflow written in the reply that starts it.
    { ...call('subagent', { workflow: true, globalConcurrencyLimit: 10, async: true }), text: 'I read the records in parallel.\n\n```js workflow\nreturn runs.all([{ key: "door", agent: "delegate", task: "HELPER_PROMPT read records/ and write notes/door.md" }, { key: "button", agent: "delegate", task: "HELPER_PROMPT read records/ and write notes/button.md" }])\n```' },
    call('bg_wait'),
    call('skill_check'),
    { text: 'The library is ready.' },
  ][Math.min(step, 5)]
  if (text.includes('HELPER_PROMPT')) return { text: 'notes written' }
  if (text.includes('Work only in this directory')) return [
    call('write', { path: '.kinex/lib/press.py', content: '# Presses a button.\ndef press(): ...\n' }),
    { text: 'I am done.\n\n## For the library\n- observed: the button clicks' },
  ][Math.min(step, 1)]
  if (text.includes(PLANNING) || text.includes(RESUMED)) return scheduler({ tasks: ['sim/press-button', 'sim/open-door'], rounds: 2 })(request)
  return { text: 'UNEXPECTED_SESSION' }
}

test('/code-as-skill plans the run, runs its trials and distillation as background sub-agents and reruns with the library', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  fake.respond = script
  // A model that can be given a tool mid-conversation, as the current ones can: pi-subagents
  // then offers only its loader, and a session enables the subagent tool before it starts one.
  const models = path.join(isolation.root, 'config/agent/models.json')
  const catalog = JSON.parse(await readFile(models, 'utf8'))
  catalog.providers.fake.models[0].compat = { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true }
  await writeFile(models, JSON.stringify(catalog))
  const state = path.join(isolation.root, 'kinex-sim')
  await mkdir(state)
  const env = { ...process.env, FAKE_KINEX_SIM_STATE: state }
  const invoke = (cwd, ...args) => {
    const pending = exec(process.execPath, [entry, 'run', '--auto', ...args], { cwd, env, timeout: 280000 })
    pending.child.stdin.end()
    return pending
  }
  const cwd = await workspace(t)
  const scheduled = await invoke(cwd, '/code-as-skill the sim tasks, two rounds')
  assert.match(scheduled.stdout, /RUN_OVER/)
  const scheduling = fake.requests.filter(request => said(request).includes(PLANNING))
  const told = said(scheduling.at(-1))
  assert.match(told, /has ended: every task is solved\.\\n\\nRun: /)
  assert.match(told, /Tasks: 2\/2 solved/)

  const runs = runsOf(cwd)
  const [name] = (await readdir(runs)).filter(entry => !entry.startsWith('.'))
  const root = path.join(runs, name)
  const json = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'))
  const config = await json('config.json')
  assert.deepEqual({ ...config, libRoots: config.libRoots.map(root => path.basename(path.dirname(path.dirname(root)))) }, { selection: 'the sim tasks, two rounds', tasks: ['sim/open-door', 'sim/press-button'],
    robot: 'sim/arm', rounds: 2, parallel: 1, libRoots: ['setup'], helpers: 10, trialTimeoutS: 3600, distillTimeoutS: 7200, startGapS: 10, command: kinexSim })
  assert.deepEqual(await json('waves/w001.json'), { wave: 1, library: 'L0', tasks: ['sim/open-door', 'sim/press-button'] })
  // Beside the workspace's runs is the Python its trials share; both stay out of version control, and the run keeps which Kinex schedules it.
  assert.equal(await readFile(path.join(cwd, '.kinex/self-improve/.gitignore'), 'utf8'), '*/runs/\npython/\n')
  for (const trial of ['t001', 't003']) assert.equal(await readlink(path.join(root, 'trials', trial, 'workspace/.kinex/python')), path.join(cwd, '.kinex/self-improve/python'))
  assert.deepEqual(Object.keys(await json('scheduler.json')), ['entry', 'flags'])

  await t.test('the plan is approved before anything exists, and each step names the sub-agents to start', async () => {
    const messages = scheduling.at(-1).messages
    const results = messages.filter(message => message.role === 'tool').map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content))
    assert.ok(results[0].includes(`is scheduled.\n\nWave 1: 2 tasks to try, 1 at a time, each a trial in a background sub-agent. Start them with this call, unless you did a moment ago:\nsubagent({ workflow: ${JSON.stringify(path.join(root, 'wave.js'))}, args: { run: ${JSON.stringify(root)}, library: "L0", tasks: ["sim/open-door","sim/press-button"] }, globalConcurrencyLimit: 1, async: true })\nlibrary is the version the workers are given: L0 is the newest. Nothing else in the call is yours to change.`))
    // What a sub-agent leaves is told to the session that started it: the verdict, and where the record is.
    assert.match(told, new RegExp(`pi_subagents_notice[^]*t001, sim/open-door, L0, failure, stopped, 40 steps[^]*Its record: ${path.join(root, 'trials/t001/record')} \\(summary\\.md first\\)`))
    assert.ok(told.includes(`The wave is done. Start its distillation now, as a background sub-agent, unless you did a moment ago:\\nsubagent({ agent: \\"code-as-skill-distill\\", task: \\"run=${root}\\" })`))
    assert.match(told, /d001, base L0, 2 trials \(2 new\), published L1/)
    // The next wave's call gives the new version, and says that another may be given.
    assert.ok(told.includes(`library: \\"L1\\", tasks: [\\"sim/open-door\\",\\"sim/press-button\\"] }, globalConcurrencyLimit: 1, async: true })\\nlibrary is the version the workers are given: L1 is the newest, and it may be another of L0, L1.`))
  })

  await t.test('a trial is one judged episode with its own record', async () => {
    assert.deepEqual(await json('trials/t001/input.json'), { wave: 1, task: 'sim/open-door', robot: 'sim/arm', library: 'L0', timeoutS: 3600 })
    const result = await json('trials/t001/record/result.json')
    assert.deepEqual({ status: result.status, success: result.success, steps: result.steps, instruction: result.instruction },
      { status: 'done', success: false, steps: 40, instruction: 'open the door' })
    assert.ok(result.usage.input > 0)
    const prompt = await readFile(path.join(root, 'trials/t001/record/prompt.md'), 'utf8')
    assert.match(prompt, /^open the door\n\nWork only in this directory/)
    assert.match(prompt, /\n\nThe simulation is stepped: [^\n]*The simulator ends the episode as soon as its check finds the task done[^\n]*the check has not passed, whatever the cameras show\. It may also end the episode at a step limit of its own[^\n]*nothing can be done after\.\n\nSaved resources/)
    assert.equal(result.instructionSource, 'simulator')
    assert.match(prompt, /\n\nSaved resources: maintain reusable functions in `\.kinex\/lib\/` modules[^\n]*`from kinex\.lib\.grasp import \.\.\.`, not `import grasp`[^\n]*`\.kinex\/programs\/`/)
    assert.match(await readFile(path.join(root, 'trials/t001/record/session.jsonl'), 'utf8'), /For the library/)
    assert.match(await readFile(path.join(root, 'trials/t001/record/output.log'), 'utf8'), /I am done/)
    assert.match(await readFile(path.join(root, 'trials/t001/record/summary.md'), 'utf8'), /^# t001 — sim\/open-door\n\nVerdict: failure, stopped, 40 steps\. Cost: 1 tool calls, /)
    assert.match(await readFile(path.join(root, 'trials/t001/record/learned.md'), 'utf8'), /- \.kinex\/lib\/press\.py: new \(not in the library\), 37 B — learned\/\.kinex\/lib\/press\.py\n  begins: Presses a button\./)
    const calls = (await readFile(path.join(state, 'calls.log'), 'utf8')).split('\n')
    assert.ok(calls.includes('launch sim/open-door --execution-mode stepped --early-stop --detach --json'))
    assert.ok(calls.includes(`setup sim/open-door --directory ${path.join(root, 'trials/t001/workspace')} --domain-id 1 --json`))
    // The worker's instruction is the launched episode's task description.
    assert.ok(calls.includes('describe --domain-id 1 --json'))
    assert.ok(calls.indexOf('stop run1 --json') < calls.indexOf('judge run1 --json'))
  })

  await t.test('a distillation is a session of its own in its own folder, and publishes the checked candidate', async () => {
    assert.deepEqual(await json('distillations/d001/input.json'), { base: 'L0', trials: ['t001', 't002'], fresh: ['t001', 't002'], timeoutS: 7200 })
    const workspaceDirectory = path.join(root, 'distillations/d001/workspace')
    const index = (await readFile(path.join(workspaceDirectory, 'records/INDEX.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(index.map(row => [row.trial, row.task, row.library, row.success, row.new]),
      [['t001', 'sim/open-door', 'L0', false, true], ['t002', 'sim/press-button', 'L0', false, true]])
    assert.match(await readFile(path.join(workspaceDirectory, 'records/TASKS.md'), 'utf8'), /## sim\/open-door \[UNSOLVED\]\ngoal: open the door/)
    assert.match(await readFile(path.join(workspaceDirectory, 'records/PROTOCOL.md'), 'utf8'), /one episode of one task/)
    assert.match(await readFile(path.join(workspaceDirectory, 'records/PROTOCOL.md'), 'utf8'), /told to keep reusable functions in `\.kinex\/lib\/` \(imported as `kinex\.lib\.<module>`\)/)
    assert.match(await readFile(path.join(workspaceDirectory, 'records/t001/history.md'), 'utf8'), /## assistant\n\nI am done/)
    assert.deepEqual((await readdir(path.join(workspaceDirectory, 'records/t001'))).sort(), ['history.json', 'history.md', 'learned', 'learned.md', 'output.log', 'prompt.md', 'result.json', 'summary.md'])
    assert.match(await readFile(path.join(workspaceDirectory, 'records/t001/learned/.kinex/lib/press.py'), 'utf8'), /def press/)
    assert.match(await readFile(path.join(workspaceDirectory, 'reference/INDEX.md'), 'utf8'), /from kinex\.lib\.grasp import pick/)
    assert.match(await readFile(path.join(workspaceDirectory, 'reference/python-kinex/lib/__init__.py'), 'utf8'), /KINEX_LIB/)
    const prompt = await readFile(path.join(root, 'distillations/d001/record/prompt.md'), 'utf8')
    assert.doesNotMatch(prompt, /\[\[/)
    assert.match(prompt, /- sim\/open-door: open the door\n- sim\/press-button: press the button/)
    assert.doesNotMatch(prompt, /schedule\.json/, 'with every task open there is nothing to order')
    // The distiller wrote with paths relative to its folder, and its transcript is the distillation's record.
    const transcript = await readFile(path.join(root, 'distillations/d001/record/session.jsonl'), 'utf8')
    assert.match(transcript, /You turn the records of earlier trials/)
    assert.match(transcript, /The library is ready/)
    const distiller = fake.requests.filter(request => JSON.stringify(request.messages).includes('You turn the records of earlier trials'))
    assert.ok(distiller.every(request => !said(request).includes(PLANNING)), 'it starts from an empty conversation')
    assert.match(prompt, /- Start sub-agents with the subagent tool: agent `delegate`[^\n]*`workflow: true`, `globalConcurrencyLimit: 10` and `async: true`, so that at most 10 run at a time\.[^\n]*bg_wait returns when they have ended\./)
    // Its sub-agents are its own: a session of pi-subagents that works in its folder and is told nothing else.
    const helper = fake.requests.find(request => said(request).includes('HELPER_PROMPT') && !said(request).includes('You turn the records'))
    assert.ok(helper, 'the sub-agent ran')
    assert.match(said(distiller.at(-1)), /notes written/, 'and what it said came back')
    assert.match(await readFile(path.join(root, 'distillations/d001/record/output.log'), 'utf8'), /The library is ready/)
    const result = await json('distillations/d001/record/result.json')
    assert.deepEqual({ status: result.status, version: result.version, problems: result.problems }, { status: 'done', version: 'L1', problems: [] })
    const manifest = await json('libraries/L1/manifest.json')
    assert.deepEqual({ version: manifest.version, parent: manifest.parent, source: manifest.source }, { version: 'L1', parent: 'L0', source: 'd001' })
    assert.equal(await readFile(path.join(root, 'libraries/L1/payload/skills/press/SKILL.md'), 'utf8'), SKILL)
  })

  await t.test('the next wave ships the new version, brief included', async () => {
    assert.equal((await json('trials/t003/input.json')).library, 'L1')
    assert.equal((await json('trials/t003/record/result.json')).success, true)
    assert.equal((await json('trials/t004/record/result.json')).success, true)
    const worker = fake.requests.filter(request => JSON.stringify(request.messages).includes('Work only in this directory'))
    assert.equal(worker.length, 8, 'each worker writes one file, then reports')
    assert.deepEqual(worker.map(request => JSON.stringify(request.messages).includes('BRIEF_MARKER')), [false, false, false, false, true, true, true, true])
    const system = request => JSON.stringify(request.messages.filter(message => message.role === 'system' || message.role === 'developer'))
    assert.ok(worker.every(request => !system(request).includes('BRIEF_MARKER')), 'the brief stays out of the stable prompt')
    assert.ok(worker.every(request => !improving(request).length))
  })

  await t.test('each session sees only the tools of its role', async () => {
    const names = marker => improving(fake.requests.find(request => JSON.stringify(request.messages).includes(marker)))
    assert.deepEqual(names(PLANNING), ['skill_plan'])
    assert.deepEqual(scheduling.at(-1).tools.map(tool => tool.function.name).filter(tool => tool.startsWith('skill_')), [], 'when the run has ended the session has none')
    assert.deepEqual(names('You turn the records of earlier trials'), ['skill_check'])
    const helper = fake.requests.find(request => said(request).includes('HELPER_PROMPT') && !said(request).includes('You turn the records'))
    assert.deepEqual(improving(helper), [], 'a sub-agent has none')
    // A worker does its task itself.
    const worker = fake.requests.find(request => said(request).includes('Work only in this directory'))
    assert.deepEqual(improving(worker), [])
    // pi-subagents is closed until the plan is approved: the session that plans has nothing of it, the one
    // that schedules has the subagent tool without asking for it, a worker never has it, and a distiller,
    // which starts sub-agents of its own, has it from the start. The model here can be given a tool
    // mid-conversation, where pi-subagents would offer only its loader: Kinex never registers that.
    const delegating = request => offered(request).filter(name => name === 'subagent' || name === 'subagents_enable').sort()
    assert.deepEqual(delegating(scheduling[0]), [])
    assert.deepEqual(delegating(scheduling.at(-1)), ['subagent'])
    assert.deepEqual(delegating(fake.requests.findLast(request => said(request).includes('Work only in this directory'))), [])
    assert.deepEqual(delegating(fake.requests.find(request => said(request).includes('You turn the records of earlier trials'))), ['subagent'])
    assert.ok(fake.requests.every(request => !called(request, 'subagents_enable')))
  })

  await t.test('status and install need no model', async () => {
    const before = fake.requests.length
    const status = (await invoke(cwd, '/code-as-skill status')).stdout
    assert.match(status, /Tasks: 2\/2 solved/)
    assert.match(status, /- sim\/open-door \[solved\] L0 0\/1, L1 1\/1/)
    assert.match(status, /- d001, base L0, 2 trials \(2 new\), published L1/)
    assert.match(status, /Finished trials not yet distilled: t003, t004/)
    const target = await workspace(t)
    // A version the run never published is refused, not installed as an empty library.
    // The run is the other workspace's: it is named by its folder.
    await assert.rejects(invoke(target, '/code-as-skill install L99'), /No code-as-skill run in this workspace yet/)
    await assert.rejects(invoke(target, `/code-as-skill install L99 ${root}`), /No library version L99 in .*; versions: L0, L1/)
    await assert.rejects(readFile(path.join(target, '.kinex/self-improve/code-as-skill/brief.md')), { code: 'ENOENT' })
    assert.match((await invoke(target, `/code-as-skill install L1 ${root}`)).stdout, /Installed L1 .*skills press; tools none/)
    assert.equal(await readFile(path.join(target, '.kinex/skills/press/SKILL.md'), 'utf8'), SKILL)
    assert.match(await readFile(path.join(target, '.kinex/self-improve/code-as-skill/brief.md'), 'utf8'), /BRIEF_MARKER/)
    await assert.rejects(invoke(target, `/code-as-skill install L1 ${root}`), /Already present/)
    assert.equal(fake.requests.length, before)
  })
})

test('tasks open in batches in the distiller\'s order, a trial that did not run is started again, and a library that fails the check is repaired', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  const tasks = ['sim/open-door', 'sim/press-button']
  // The order tasks open in is fixed by a hash of their ids.
  const [first, second] = [...tasks].sort((a, b) => createHash('sha1').update(a).digest('hex').localeCompare(createHash('sha1').update(b).digest('hex')))
  fake.respond = request => {
    const text = JSON.stringify(request.messages)
    const step = request.messages.filter(message => message.role === 'tool').length
    // The repair turn continues the distiller's session: four tool results are already behind it.
    if (text.includes('did not pass skill_check')) return [
      call('write', { path: 'library/payload/brief.md', content: 'BRIEF_MARKER load the press skill first.\n' }),
      call('bash', { command: 'rm library/payload/lib/calibration.py' }),
      call('skill_check'),
      { text: 'Repaired.' },
    ][step - 4]
    if (text.includes('You turn the records of earlier trials')) return [
      call('write', { path: 'library/payload/skills/press/SKILL.md', content: SKILL }),
      call('write', { path: 'library/payload/brief.md', content: 'x'.repeat(2001) }),
      // Setup's calibration library is a kinex.lib module of this Kinex, which a library must not replace.
      call('write', { path: 'library/payload/lib/calibration.py', content: '"""Shadows the calibration library."""\n' }),
      call('write', { path: 'schedule.json', content: JSON.stringify({ next: [second] }) }),
      { text: 'The library is ready.' },
    ][step]
    if (text.includes('Work only in this directory')) return { text: 'I am done.' }
    // How kinex-sim is run comes from the plan: its command with the environment it needs, more launch options and a seed.
    if (text.includes(PLANNING)) return scheduler({ tasks, rounds: 2, batches: [1], command: `FAKE_KINEX_SIM_STATE=${state} ${kinexSim}`, launch: ['--split', 'target', '--config', 'kitchen', '--record', '{record}/video'], seed: 7 })(request)
    return { text: 'UNEXPECTED_SESSION' }
  }
  const state = path.join(isolation.root, 'kinex-sim-batches')
  await mkdir(state)
  await writeFile(path.join(state, 'fail-launch'), '')
  await writeFile(path.join(state, 'limit'), '')
  // Nothing of kinex-sim is in this Kinex's environment.
  const { FAKE_KINEX_SIM_STATE: _state, ...env } = process.env
  const invoke = (cwd, ...args) => {
    const pending = exec(process.execPath, [entry, 'run', '--auto', ...args], { cwd, env, timeout: 280000 })
    pending.child.stdin.end()
    return pending
  }
  const cwd = await workspace(t)
  assert.match((await invoke(cwd, '/code-as-skill every sim task, two rounds, the first batch of one')).stdout, /RUN_OVER/)
  const stdout = (await invoke(cwd, '/code-as-skill status')).stdout
  assert.match(stdout, /Tasks: 2\/2 solved/)
  const runs = runsOf(cwd)
  const root = path.join(runs, (await readdir(runs)).filter(entry => !entry.startsWith('.')).at(-1))
  const json = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'))
  const read = file => readFile(path.join(root, file), 'utf8')
  const config = await json('config.json')
  assert.deepEqual([config.batches, config.command, config.launch, config.seed], [[1], `FAKE_KINEX_SIM_STATE=${state} ${kinexSim}`, ['--split', 'target', '--config', 'kitchen', '--record', '{record}/video'], 7])
  // Every trial is launched as the method says and as the plan added, and its workspace is set up for the same seed and configuration.
  const made = (await readFile(path.join(state, 'calls.log'), 'utf8')).split('\n')
  // What trials must not share is given each trial's own record folder.
  for (const id of ['t001', 't002']) assert.ok(made.includes(`launch ${first} --execution-mode stepped --early-stop --detach --seed 7 --split target --config kitchen --record ${path.join(root, 'trials', id, 'record/video')} --json`))
  assert.ok(made.some(line => line.startsWith(`setup ${first} --seed 7 --config kitchen --directory ${path.join(root, 'trials/t002/workspace')} --domain-id `)))
  assert.deepEqual([await json('waves/w001.json'), await json('waves/w002.json')], [{ wave: 1, library: 'L0', tasks: [first] }, { wave: 2, library: 'L1', tasks: [first, second] }])

  await t.test('the first wave opens one task, and its trial that did not run is started again', async () => {
    assert.deepEqual([await json('trials/t001/input.json'), await json('trials/t002/input.json')].map(input => input.task), [first, first])
    assert.deepEqual({ status: (await json('trials/t001/record/result.json')).status, error: (await json('trials/t001/record/result.json')).error },
      { status: 'error', error: 'kinex-sim launch: no simulator could start' })
    const ran = await json('trials/t002/record/result.json')
    assert.deepEqual({ status: ran.status, success: ran.success, reason: ran.reason, steps: ran.steps, worldS: ran.worldS }, { status: 'done', success: false, reason: 'timeout', steps: 40, worldS: 2 })
    assert.match(stdout, new RegExp(`- t001, ${first}, L0, error, [^\\n]*kinex-sim launch: no simulator could start\\n- t002, ${first}, L0, failure, timeout, 40 steps`))
  })

  await t.test('the distiller is asked to order the tasks not opened yet, and its failing library is repaired in the same session', async () => {
    const prompt = await read('distillations/d001/record/prompt.md')
    assert.match(prompt, new RegExp(`- ${second}: \\(not opened yet\\)`))
    assert.match(prompt, /\n\nOrder of new tasks: write schedule\.json at this folder's root as \{"next": \[task ids\]\}[^\n]*\n\nRules: evidence only from the trials/)
    assert.match(await read('distillations/d001/workspace/records/TASKS.md'), new RegExp(`2 tasks: 0 solved, 2 unsolved[^]*## ${second} \\[UNSOLVED\\]\\ngoal: \\(not run yet\\)\\nnot opened yet\\n`))
    assert.match(await read('distillations/d001/workspace/records/PROTOCOL.md'), /- Tasks open in batches of 1, then the rest, one batch a wave/)
    const result = await json('distillations/d001/record/result.json')
    assert.deepEqual({ status: result.status, version: result.version, problems: result.problems, repairs: result.repairs }, { status: 'done', version: 'L1', problems: [], repairs: 1 })
    const transcript = await read('distillations/d001/record/session.jsonl')
    assert.match(transcript, /did not pass skill_check[^]*payload\/lib\/calibration\.py: replaces the builtin kinex\.lib module[^]*payload\/brief\.md: 1 lines and 2001 characters/)
    assert.match(transcript, /The library is ready[^]*Repaired\./, 'one session, the repair after the distillation')
    assert.match(await read('libraries/L1/payload/brief.md'), /BRIEF_MARKER/)
    assert.match(stdout, /- d001, base L0, 2 trials \(2 new\), published L1 after 1 repair turn/)
  })

  await t.test('the next wave retries the open task and opens the next, each told what is known of its limit', async () => {
    const inputs = [await json('trials/t003/input.json'), await json('trials/t004/input.json')]
    assert.deepEqual(inputs.map(input => [input.wave, input.task, input.library, input.limit]), [[2, first, 'L1', { steps: 40, worldS: 2 }], [2, second, 'L1', undefined]])
    assert.match(await read('trials/t003/record/prompt.md'), /nothing can be done after\. An earlier trial of this task was ended at that limit after 40 steps \(2\.0 s of world time\)\.\n\nSaved resources/)
    assert.match(await read('trials/t004/record/prompt.md'), /nothing can be done after\.\n\nSaved resources/)
    assert.deepEqual([(await json('trials/t003/record/result.json')).success, (await json('trials/t004/record/result.json')).success], [true, true])
  })
})

test('trials take the plan\'s seeds in turn, in rows that carry what a trial kept, the distiller is not told the seeds, and a later distiller continues the earlier one\'s conversation', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  const tasks = ['sim/open-door', 'sim/press-button']
  const DISTILL = 'You turn the records of earlier trials'
  const CONTINUED = 'A new distillation begins in this conversation'
  const state = path.join(isolation.root, 'kinex-sim-seeds')
  await mkdir(state)
  fake.respond = request => {
    const text = said(request)
    if (text.includes(DISTILL)) {
      // A distiller's steps count from the prompt it was given last: a continued conversation holds the earlier distillation's too.
      const given = request.messages.findLastIndex(message => message.role === 'user' && JSON.stringify(message.content).includes(DISTILL))
      const step = request.messages.slice(given + 1).filter(message => message.role === 'tool').length
      return [
        // No press skill: the tasks stay unsolved, so both rounds run.
        call('write', { path: 'library/payload/brief.md', content: 'BRIEF_MARKER measure before you move.\n' }),
        { ...call('subagent', { workflow: true, globalConcurrencyLimit: 10, async: true }), text: '```js workflow\nreturn runs.all([{ key: "door", agent: "delegate", task: "HELPER_PROMPT read records/ and write notes/door.md" }])\n```' },
        call('bg_wait'),
        call('skill_check'),
        { text: 'The library is ready.' },
      ][Math.min(step, 4)]
    }
    if (text.includes('HELPER_PROMPT')) return { text: 'notes written' }
    if (text.includes('Work only in this directory')) return [
      call('write', { path: '.kinex/memos/notes.md', content: 'MEMO_MARKER the blocks slide\n' }),
      { text: 'I am done.' },
    ][Math.min(request.messages.filter(message => message.role === 'tool').length, 1)]
    if (text.includes(PLANNING)) return scheduler({ tasks, rounds: 2, seeds: [11, 12, 13, 14], trialsPerWave: 2, command: `FAKE_KINEX_SIM_STATE=${state} ${kinexSim}` })(request)
    return { text: 'UNEXPECTED_SESSION' }
  }
  const { FAKE_KINEX_SIM_STATE: _state, ...env } = process.env
  const invoke = (cwd, ...args) => {
    const pending = exec(process.execPath, [entry, 'run', '--auto', ...args], { cwd, env, timeout: 280000 })
    pending.child.stdin.end()
    return pending
  }
  const cwd = await workspace(t)
  assert.match((await invoke(cwd, '/code-as-skill the sim tasks, two rounds of two trials in a row, seeds 11 to 14')).stdout, /RUN_OVER/)
  const runs = runsOf(cwd)
  const root = path.join(runs, (await readdir(runs)).filter(entry => !entry.startsWith('.')).at(-1))
  const json = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'))
  const read = file => readFile(path.join(root, file), 'utf8')
  assert.deepEqual([(await json('config.json')).seeds, (await json('config.json')).trialsPerWave], [[11, 12, 13, 14], 2])
  const inputs = await Promise.all((await readdir(path.join(root, 'trials'))).sort().map(async id => ({ id, ...await json(`trials/${id}/input.json`) })))
  assert.equal(inputs.length, 8, 'two waves of two trials in a row for each of two tasks')

  await t.test('a task\'s trials take the next seed each, and only the run keeps which', async () => {
    for (const task of tasks) assert.deepEqual(inputs.filter(input => input.task === task).map(input => input.seed), [11, 12, 13, 14])
    const launches = (await readFile(path.join(state, 'calls.log'), 'utf8')).split('\n').filter(line => line.startsWith('launch '))
    assert.deepEqual(launches.map(line => line.match(/--seed (\d+)/)?.[1]).sort(), ['11', '11', '12', '12', '13', '13', '14', '14'])
    for (const input of inputs) assert.equal((await json(`trials/${input.id}/record/result.json`)).seed, input.seed)
    for (const [distillation, trial] of [['d001', inputs[0].id], ['d002', inputs.at(-1).id]])
      assert.equal('seed' in await json(`distillations/${distillation}/workspace/records/${trial}/result.json`), false)
    assert.match(await read('distillations/d001/workspace/records/PROTOCOL.md'), /The trials of a task do not all start from the same state/)
    const prompt = await read('distillations/d001/record/prompt.md')
    assert.match(prompt, /\n\nStarting states\. The trials of a task start from different states of it[^]*held in at least two trials\.\n\nInputs: /)
    assert.doesNotMatch(prompt, /\[\[|\bseeds?\b/)
  })

  await t.test('the second trial of a row continues the first: it starts with what that one kept, and is told so', async () => {
    const seconds = inputs.filter(input => input.follows)
    assert.equal(seconds.length, 4)
    for (const second of seconds) {
      const first = inputs.find(input => input.id === second.follows)
      assert.deepEqual([first.task, first.wave, first.follows, second.row], [second.task, second.wave, undefined, 2])
      assert.match(await read(`trials/${second.id}/record/prompt.md`), /\n\nThis is trial 2 in a row of this task, and the trial before it did not succeed\. What that trial kept beyond the library in `\.kinex\/`/)
      assert.equal(await read(`trials/${second.id}/workspace/.kinex/memos/notes.md`), 'MEMO_MARKER the blocks slide\n')
    }
    assert.doesNotMatch(await read(`trials/${inputs[0].id}/record/prompt.md`), /in a row/)
    assert.match(await read('distillations/d001/workspace/records/PROTOCOL.md'), /\n- A wave gives a task still unsolved up to 2 trials in a row, one after another until one succeeds\./)
    const index = (await read('distillations/d001/workspace/records/INDEX.jsonl')).trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(index.map(row => [row.trial, row.wave, row.follows]), inputs.slice(0, 4).map(input => [input.id, 1, input.follows]))
  })

  await t.test('a distiller\'s sub-agents are pi-subagents\' delegate alone', async () => {
    assert.deepEqual(await json('distillations/d001/workspace/.pi/settings.json'), { subagents: { disableBuiltins: true, agentOverrides: { delegate: { disabled: false } } } })
    const helpers = fake.requests.filter(request => said(request).includes('HELPER_PROMPT') && !said(request).includes(DISTILL))
    assert.ok(helpers.length >= 2, 'a delegate ran in each distillation')
  })

  await t.test('the second distiller continues the first one\'s conversation in its own folder, and counts only its own use', async () => {
    assert.equal((await json('distillations/d001/input.json')).continues, undefined)
    assert.equal((await json('distillations/d002/input.json')).continues, 'd001')
    const earlier = (await read('distillations/d001/record/session.jsonl')).trim().split('\n')
    const lines = (await read('distillations/d002/record/session.jsonl')).trim().split('\n')
    assert.deepEqual(await json('distillations/d002/record/continued.json'), { from: 'd001', lines: earlier.length })
    assert.equal(JSON.parse(lines[0]).cwd, path.join(root, 'distillations/d002/workspace'))
    assert.equal(JSON.parse(lines[0]).id, JSON.parse(earlier[0]).id)
    assert.deepEqual(lines.slice(1, earlier.length), earlier.slice(1))
    assert.ok(lines.length > earlier.length)
    assert.match(await read('distillations/d002/record/prompt.md'), new RegExp(`^${CONTINUED}[^\\n]*\\n\\n${DISTILL}`))
    // The model is given the earlier distillation's turns, then the new prompt.
    const continued = fake.requests.filter(request => said(request).includes(CONTINUED))
    assert.ok(continued.length)
    assert.ok(continued.every(request => said(request).split(DISTILL).length > 2 && said(request).includes('The library is ready.')))
    // Its use: its own lines of the conversation, and the sessions of the sub-agents it started.
    const input = entries => entries.map(line => JSON.parse(line)).reduce((sum, entry) => sum + (entry.message?.usage?.input ?? 0), 0)
    const record = path.join(root, 'distillations/d002/record')
    const children = (await readdir(record, { recursive: true })).filter(file => path.basename(file) === 'session.jsonl' && file !== 'session.jsonl')
    assert.ok(children.length, 'its sub-agent left a session')
    const theirs = (await Promise.all(children.map(async file => input((await readFile(path.join(record, file), 'utf8')).trim().split('\n'))))).reduce((a, b) => a + b, 0)
    const used = (await json('distillations/d002/record/result.json')).usage
    assert.ok(input(lines.slice(earlier.length)) > 0)
    assert.equal(used.input, input(lines.slice(earlier.length)) + theirs)
    assert.equal((await json('distillations/d002/record/result.json')).version, 'L2')
    assert.match((await invoke(cwd, '/code-as-skill status')).stdout, /- d002, base L1, continuing d001, 8 trials \(4 new\), published L2/)
  })
})

test('a run outlives the Kinex that scheduled it, /code-as-skill stop ends its jobs, and resume continues from what is on disk', { timeout: 300000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  const working = Promise.withResolvers()
  let hold = true
  fake.respond = request => {
    const text = said(request)
    const step = request.messages.filter(message => message.role === 'tool').length
    if (text.includes('Work only in this directory')) {
      if (hold) { working.resolve(); return { wait: new Promise(() => {}) } }
      return { text: 'I could not press it.' }
    }
    if (text.includes('You turn the records of earlier trials')) return [call('skill_check'), { text: 'Nothing to add.' }][Math.min(step, 1)]
    if (text.includes(PLANNING) || text.includes(RESUMED)) return scheduler({ tasks: ['sim/press-button'] })(request)
    return { text: 'UNEXPECTED_SESSION' }
  }
  const state = path.join(isolation.root, 'kinex-sim-quit')
  await mkdir(state)
  const env = { ...process.env, FAKE_KINEX_SIM_STATE: state }
  const cwd = await workspace(t)
  const invoke = (...args) => {
    const pending = exec(process.execPath, [entry, 'run', '--auto', ...args], { cwd, env, timeout: 200000 })
    pending.child.stdin.end()
    return pending
  }
  const kinex = spawn(process.execPath, [entry, 'run', '--auto', '/code-as-skill the press task'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  await working.promise
  const runs = runsOf(cwd)
  const name = (await readdir(runs)).filter(entry => !entry.startsWith('.')).at(-1)
  const { pid: trial } = JSON.parse(await readFile(path.join(runs, name, 'trials/t001/claim.json'), 'utf8'))
  const worker = (await exec('pgrep', ['-f', path.join(runs, name, 'trials/t001/record/session.jsonl')])).stdout.trim().split('\n').map(Number)
  const alive = pids => pids.some(pid => { try { process.kill(pid, 0); return true } catch { return false } })
  // The trial is a background sub-agent: it goes on when the Kinex that started it is gone. A headless
  // Kinex that is interrupted waits for its sub-agents, so this one is killed.
  kinex.kill('SIGKILL')
  await once(kinex, 'exit')
  assert.ok(alive([trial]) && alive(worker), 'the trial goes on')
  assert.match((await invoke('/code-as-skill status')).stdout, /- t001, sim\/press-button, L0, running/)

  const before = fake.requests.length
  assert.match((await invoke('/code-as-skill stop')).stdout, new RegExp(`^Stopped the code-as-skill run ${path.join(runs, name)}: t001 ended and count as abandoned\\. /code-as-skill resume continues it`))
  const calls = async () => (await readFile(path.join(state, 'calls.log'), 'utf8')).split('\n')
  const stopped = async () => (await calls()).some(line => line.startsWith('stop run1'))
  for (let attempt = 0; attempt < 150 && (!(await stopped()) || alive([trial, ...worker])); attempt++) await new Promise(resolve => setTimeout(resolve, 100))
  assert.ok(await stopped(), 'the simulator the trial opened is stopped')
  assert.equal(alive([trial, ...worker]), false, 'the trial and its worker ended')
  await assert.rejects(readFile(path.join(runs, name, 'trials/t001/record/result.json')), { code: 'ENOENT' })
  assert.match((await invoke('/code-as-skill status')).stdout, /- t001, sim\/press-button, L0, abandoned/)
  assert.equal(fake.requests.length, before, 'status and stop need no model')

  hold = false
  assert.match((await invoke('/code-as-skill resume')).stdout, /RUN_OVER/)
  const status = (await invoke('/code-as-skill status')).stdout
  assert.match(status, /t001, sim\/press-button, L0, abandoned/)
  assert.match(status, /t002, sim\/press-button, L0, failure/)
  assert.match(status, /d001, base L0, 1 trials \(1 new\), published L1/)
  const resumed = fake.requests.slice(before).filter(request => said(request).includes(RESUMED))
  assert.ok(resumed.length && resumed.every(request => !said(request).includes(PLANNING)), 'the run was not planned again')
  assert.match(said(resumed.at(-1)), /has ended: its rounds are done/)
  // The abandoned trial's task was started again in the same wave.
  assert.equal(JSON.parse(await readFile(path.join(runs, name, 'trials/t002/input.json'), 'utf8')).wave, 1)
})

test('without a user, a run starts only in a session that already works without approvals', { timeout: 120000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  fake.respond = scheduler({ tasks: ['sim/press-button'] })
  const state = path.join(isolation.root, 'kinex-sim-ask')
  await mkdir(state)
  const cwd = await workspace(t)
  const runs = runsOf(cwd)
  const before = (await readdir(runs).catch(() => [])).length
  // Headless in ask mode there is nobody to approve the plan, so the run is not made.
  const refused = exec(process.execPath, [entry, 'run', '/code-as-skill the press task'], { cwd, env: { ...process.env, FAKE_KINEX_SIM_STATE: state }, timeout: 60000 })
  refused.child.stdin.end()
  await refused.catch(() => {})
  assert.ok(fake.requests.some(request => request.tools.some(tool => tool.function.name === 'skill_plan')), 'the session planned')
  assert.equal((await readdir(runs).catch(() => [])).length, before, 'and no run was made')
  assert.ok(!(await readFile(path.join(state, 'calls.log'), 'utf8')).includes('launch'), 'nor a simulator launched')
})

test('an ordinary session has the command and none of the tools', { timeout: 60000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  const pending = exec(process.execPath, [entry, 'run', 'hello'], { cwd: await workspace(t), env: process.env, timeout: 30000 })
  pending.child.stdin.end()
  await pending
  assert.deepEqual(fake.requests[0].tools.map(tool => tool.function.name).filter(name => name.startsWith('skill_')), [])
})
