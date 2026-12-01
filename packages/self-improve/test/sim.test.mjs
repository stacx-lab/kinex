import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { openSim, recoverSimulators, verdict } from '../dist/common/sim.js'

test('a verdict is the simulator\'s, and an episode its own error ended says what the error was', () => {
  assert.deepEqual(verdict({ task: 'stack_bowls', seed: 3, step: 40, time_s: 1.6, success: true, reason: 'success' }),
    { success: true, steps: 40, worldS: 1.6, reason: 'success', seed: 3 })
  assert.deepEqual(verdict({ seed: 0, step: 12, time_s: 0.5, success: false, reason: 'failure', cause: 'a block fell off the table' }),
    { success: false, steps: 12, worldS: 0.5, reason: 'failure', cause: 'a block fell off the table', seed: 0 })
  // kinex-sim judge names the error of an episode that ended in one; its first line is the cause.
  const error = "WorkerError: native FileNotFoundError: [Errno 2] No such file or directory: 'ffmpeg'\nTraceback (most recent call last):\n  File ..."
  assert.deepEqual(verdict({ seed: 1, step: 166, time_s: 6.6, success: false, reason: 'error', error }),
    { success: false, steps: 166, worldS: 6.6, reason: 'error', cause: "WorkerError: native FileNotFoundError: [Errno 2] No such file or directory: 'ffmpeg'", seed: 1 })
  assert.equal(verdict({ success: false, reason: 'error' }).cause, undefined, 'an error without words leaves none')
})

const cli = fileURLToPath(new URL('../../../test/fixtures/kinex-sim.mjs', import.meta.url))

async function episode(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'kinex-trial-stop-'))
  const directory = path.join(root, 'trials', 't001')
  const workspace = path.join(directory, 'workspace')
  await mkdir(workspace, { recursive: true })
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, workspace, receipt: path.join(directory, 'simulator.json'), command: `FAKE_KINEX_SIM_STATE=${root} ${cli}` }
}

test('a finished trial stops its simulator and reads the verdict', { timeout: 10000 }, async t => {
  const { workspace, receipt, command } = await episode(t)
  const sim = await openSim(command, { task: 'sim/open-door', seed: 101 }, workspace, new AbortController().signal)
  await sim.stop()
  assert.equal(existsSync(receipt), false)
  assert.equal((await sim.judge()).seed, 101)
})

for (const phase of ['during launch', 'after setup']) test(`a killed trial process group releases its own simulator ${phase}`, async t => {
  const { root, workspace, receipt, command } = await episode(t)
  const hold = path.join(root, 'hold-launch')
  const ready = path.join(root, 'ready')
  if (phase === 'during launch') await writeFile(hold, '')
  const program = `
    import { openSim } from ${JSON.stringify(new URL('../dist/common/sim.js', import.meta.url).href)}
    import { writeFile } from 'node:fs/promises'
    const [command, workspace, ready] = process.argv.slice(1)
    await openSim(command, { task: 'sim/open-door' }, workspace, new AbortController().signal)
    await writeFile(ready, '')
  `
  const trial = spawn(process.execPath, ['--input-type=module', '-e', program, command, workspace, ready], { detached: true, stdio: 'inherit' })
  const exited = once(trial, 'exit')
  const until = async predicate => {
    const signal = AbortSignal.timeout(15000)
    while (!predicate()) await delay(20, undefined, { signal })
  }
  try {
    await until(() => existsSync(phase === 'during launch' ? path.join(root, 'run1.json') : ready))
    process.kill(-trial.pid, 'SIGKILL')
    assert.equal((await exited)[1], 'SIGKILL')
    await rm(hold, { force: true })
    await until(() => existsSync(path.join(root, 'run1.result')) && !existsSync(receipt))
    assert.deepEqual((await readFile(path.join(root, 'calls.log'), 'utf8')).split('\n').filter(line => line.startsWith('stop ')), ['stop run1 --json'])
  } finally {
    if (trial.exitCode === null && trial.signalCode === null) trial.kill('SIGKILL')
    await rm(hold, { force: true })
  }
})

test('a failed stop keeps the simulator ID so a later recovery can retry it', async t => {
  const { root, receipt, command } = await episode(t)
  const trials = path.join(root, 'trials')
  await writeFile(receipt, JSON.stringify({ pid: 2 ** 22 + 1, id: 'run7' }))
  await assert.rejects(recoverSimulators(trials, command), /kinex-sim stop/)
  assert.ok(existsSync(receipt))
  await writeFile(path.join(root, 'run7.json'), JSON.stringify({ domain: 7 }))
  await recoverSimulators(trials, command)
  assert.ok(existsSync(path.join(root, 'run7.result')))
  assert.equal(existsSync(receipt), false)
})
