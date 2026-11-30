import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isolate, sandboxOrStandIn, workspace } from './helpers.mjs'

const isolation = await isolate()
after(isolation.cleanup)
// A stand-in for kinex-sim. These tests start no worker, but a plan names the sandbox its sub-agents would run in.
const kinexSim = fileURLToPath(new URL('./fixtures/kinex-sim.mjs', import.meta.url))
process.env.FAKE_KINEX_SIM_STATE = isolation.root
await sandboxOrStandIn()
const { createKinexRuntime, PermissionDeniedError } = await import('@kinex/core')
const { selfImproveContribution } = await import('@kinex/self-improve')
const { checked } = await import('@kinex/self-improve/common/plan')
const { current } = await import('@kinex/self-improve/common/schedule')

const catalog = [{ id: 'sim/open-door', robot: 'sim/arm' }, { id: 'sim/press-button', robot: 'sim/arm' }, { id: 'lab/stack', robot: 'lab/hand' }]
const command = { sessionID: 'session', confirm: async () => false }

test('a run\'s tasks are ids of the catalog, all on one robot', () => {
  assert.deepEqual(checked(['sim/press-button', 'sim/open-door', 'sim/open-door'], catalog), ['sim/press-button', 'sim/open-door'])
  assert.throws(() => checked(['sim/open-door', 'sim/missing'], catalog), /Unknown tasks: sim\/missing/)
  assert.throws(() => checked(['sim/open-door', 'lab/stack'], catalog), /different robots \(sim\/arm, lab\/hand\)/)
  assert.throws(() => checked([], catalog), /at least one task/)
})

test('a session has the tools only while it plans or schedules a run, and a run exists once the user approved its plan', async t => {
  const directory = await workspace(t)
  const runtime = createKinexRuntime({ directory })
  t.after(() => runtime.dispose())
  const session = selfImproveContribution(runtime)
  const names = async () => (await session.tools.list()).tools.map(tool => tool.name)
  assert.deepEqual(await names(), [])
  assert.throws(() => session.tools.call('skill_plan', {}, command), /unknown self-improve tool/)
  // Each strategy is a command of its own; code-as-policy is a skeleton so far.
  assert.deepEqual(session.commands.map(command => command.name), ['code-as-skill', 'code-as-policy'])
  const [improve, policy] = session.commands
  await assert.rejects(policy.execute('the press task over ten layouts', command), /\/code-as-policy is not implemented yet/)
  assert.equal(current(), undefined, 'a strategy that cannot plan schedules nothing')
  await assert.rejects(improve.execute('', command), /Usage: \/code-as-skill/)
  assert.ok((await improve.choices()).includes('start --plan'))
  assert.ok((await improve.choices()).includes('continue'))
  await assert.rejects(improve.execute('start --plan', command), /Usage: \/code-as-skill start --plan <file>/)
  await assert.rejects(improve.execute('continue --plan plan.json', command), /Usage: \/code-as-skill continue/)
  await assert.rejects(improve.execute('stop now', command), /Usage: \/code-as-skill/)
  assert.deepEqual(await improve.execute('stop', command), { kind: 'output', text: 'No code-as-skill run is scheduled in this Kinex.' })

  // The command hands the request to the session, which plans it with the user.
  const planning = await improve.execute('the sim tasks, two rounds', command)
  assert.equal(planning.kind, 'workflow')
  // Only a plan written for this request is handed to the driver.
  assert.match(planning.prompt, /Ask the user for every missing choice/)
  assert.match(planning.prompt, /which GPU.*inherit the launch environment/)
  assert.match(planning.prompt, /which kinex-sim --config.*simulator default/)
  assert.match(planning.prompt, /Ask for whichever is missing.*wait for the answer/)
  assert.deepEqual(await names(), [])
  const plan = { tasks: ['sim/open-door'], trainSeeds: [1], testSeeds: [2], parallel: 1, trialsPerWave: 1,
    rounds: 1, tasksPerRound: 1, distillerSessions: 'continue', command: kinexSim }
  const file = 'plan.json'
  await writeFile(path.join(directory, file), JSON.stringify(plan))
  assert.equal(planning.afterWrite.file, path.join(directory, file))
  await assert.rejects(planning.afterWrite.run({ signal: new AbortController().signal, progress() {},
    approve: async text => { assert.match(text, /plan.json/); throw new PermissionDeniedError('unattended') } }), PermissionDeniedError)
  assert.equal(current(), undefined)
  const another = await improve.execute('another plan', command)
  assert.notEqual(another.afterWrite.file, planning.afterWrite.file)
  await improve.execute('stop', command)
})

test('an installed brief is a context section of each session, never an instruction', async t => {
  const directory = await workspace(t)
  const runtime = createKinexRuntime({ directory })
  t.after(() => runtime.dispose())
  const file = path.join(directory, '.kinex/self-improve/code-as-skill/brief.md')
  const session = selfImproveContribution(runtime)
  assert.deepEqual(await session.context(), { instructions: '', sections: {} })
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, 'Load the press skill first.\n')
  assert.deepEqual(await session.context(), { instructions: '', sections: { brief: 'Load the press skill first.' } })
  // A session that was given a brief is told when it is gone; one that never was hears nothing.
  await rm(file)
  assert.deepEqual(await session.context(), { instructions: '', sections: { brief: '' } })
  assert.deepEqual(await selfImproveContribution(runtime).context(), { instructions: '', sections: {} })
})

test('loading self-improve registers no process listener', async () => {
  const entry = fileURLToPath(import.meta.resolve('@kinex/self-improve'))
  const script = `const before = process.listenerCount('exit'); await import(${JSON.stringify(entry)}); console.log(process.listenerCount('exit') - before)`
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script])
  assert.equal(stdout.trim(), '0')
})
