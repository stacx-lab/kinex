import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { glob, mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { isolate, fakeProvider, sandboxOrStandIn, workspace } from './helpers.mjs'

const exec = promisify(execFile)
const isolation = await isolate()
after(isolation.cleanup)
const entry = fileURLToPath(new URL('../bin/kinex.mjs', import.meta.url))
const pty = fileURLToPath(new URL('./fixtures/tui_pty.py', import.meta.url))
const kinexSim = fileURLToPath(new URL('./fixtures/kinex-sim.mjs', import.meta.url))
process.env.PI_SUBAGENTS_TEMP_ROOT = path.join(isolation.root, 'subagents')
await sandboxOrStandIn()

const said = request => JSON.stringify(request.messages)
// What the session was last given, past the context updates Kinex adds when the workspace changes, as approving a plan makes its Kinex folder.
const latest = request => request.messages.findLast(message => !JSON.stringify(message.content ?? '').includes('<kinex_context>'))
const last = request => { const message = latest(request); return typeof message.content === 'string' ? message.content : JSON.stringify(message.content) }
async function terminal(t, name, mode, keys, timeout) {
  const state = path.join(isolation.root, name)
  await mkdir(state)
  const cwd = await workspace(t)
  const { stdout, stderr } = await exec('python3', [pty, process.execPath, entry, ...mode, '--model', 'fake/test', 'TUI smoke'], {
    cwd, timeout: (timeout + 10) * 1000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, TERM: 'xterm-256color', FAKE_KINEX_SIM_STATE: state,
      TUI_TEST_TIMEOUT: String(timeout), TUI_TEST_TRIGGER: 'KINEX_TUI_READY', TUI_TEST_KEYS: JSON.stringify(keys) },
  })
  assert.doesNotMatch(stdout + stderr, /TypeError|ReferenceError|Extension error|MODULE_NOT_FOUND|stale after session replacement/)
  // The terminal wraps long lines, so what it showed is compared with its whitespace collapsed.
  return { text: stripTerminalSequences(stdout).replaceAll(/\s+/g, ' '), state, cwd }
}

function session(request) {
  if (last(request).includes('hello again')) return { text: 'HOME_AGAIN_OK' }
  assert.ok(!request.tools.some(tool => tool.function.name === 'skill_plan'))
  if (said(request).includes('The user asks for a code-as-skill run')) {
    if (request.messages.some(m => m.tool_calls?.some(c => c.function.name === 'write'))) return { text: 'Plan ready.' }
    return { tool: 'write', args: { path: 'plan.json', content: JSON.stringify({ tasks: ['sim/press-button', 'sim/open-door'], command: kinexSim,
      trainSeeds: [1], testSeeds: [2], parallel: 1, trialsPerTask: 1, rounds: 2, newTasksPerRound: 1, helpers: 1, distillerSessions: 'continue' }) } }
  }
  return { text: 'KINEX_TUI_READY' }
}

test('the terminal shows native Pi background agents for practice, helpers and backtesting with distillation in the main session', { timeout: 200000 }, async t => {
  const fake = await fakeProvider(t, isolation.root)
  const config = path.join(process.env.PI_CODING_AGENT_DIR, 'extensions/subagent')
  await mkdir(config, { recursive: true })
  await writeFile(path.join(config, 'config.json'), JSON.stringify({ control: { needsAttentionAfterMs: 2500 } }))
  fake.respond = request => {
    const text = said(request)
    const step = request.messages.filter(message => message.role === 'tool').length
    const skill = '---\nname: press\ndescription: Press a button\n---\nPress the button.\n'
    if (text.includes('Work only in this directory')) return step ? { wait: delay(6500), text: 'Pressed.' } : { tool: 'write', args: { path: '.kinex/skills/press/SKILL.md', content: skill } }
    if (text.includes('inspect the button records') && !text.includes('You turn')) return { wait: delay(4000), text: 'Helper inspected the button.' }
    if (text.includes('You turn the records of earlier trials')) {
      const from = request.messages.findLastIndex(m => m.role === 'user' && JSON.stringify(m.content).includes('You turn the records of earlier trials'))
      const calls = request.messages.slice(from).flatMap(m => m.tool_calls ?? []).length
      if (text.includes('This session (d001)')) return { text: 'STOP_DISTILLATION_HERE' }
      if (calls === 6 && !text.includes('publish the candidate now')) return { text: 'AWAITING_PUBLICATION' }
      return [{ tool: 'subagent', args: { agent: 'delegate', task: 'inspect the button records' } },
        { tool: 'subagent', args: { agent: 'delegate', task: 'extra helper' } }, { tool: 'skill_publish', args: {} }, { tool: 'bg_wait', args: {} },
        { tool: 'write', args: { path: 'library/payload/skills/press/SKILL.md', content: skill } },
        { tool: 'skill_check', args: {} }, { tool: 'skill_publish', args: {} }][calls] ?? { text: 'DISTILLER_SPOKE' }
    }
    return session(request)
  }
  // Started in ask mode. Keys wait for single words: a phrase may be broken across two lines of the terminal.
  const { text } = await terminal(t, 'kinex-sim-tui', [], [
    [0.2, '/code-as-skill the press task\r'], ['Allow once', '\r'], ['Approve', '\r'], ['STOP_DISTILLATION_HERE', '/code-as-skill stop\r'], ['Resume with', '/code-as-skill continue\r'], ['AWAITING_PUBLICATION', 'publish the candidate now\r'], ['every task passed backtesting', 'hello again\r'], ['HOME_AGAIN_OK', '/quit\r'],
  ], 170)
  assert.match(text, /Approve and switch Kinex to auto mode\?/)
  assert.match(text, /plan.json in/)
  assert.match(text, /Async agents/)
  assert.match(text, /needs attention/i)
  const runs = path.join(process.env.PI_SUBAGENTS_TEMP_ROOT, 'async-subagent-runs')
  const logs = []
  for await (const file of glob('*/external-0.stdout.log', { cwd: runs })) logs.push(await readFile(path.join(runs, file), 'utf8'))
  assert.ok(logs.some(log => log.includes('Session recorded a new tool result')))
  const roles = ['kinex-worker-', 'kinex-helper-', 'kinex-backtest-'].map(role => text.indexOf(role))
  assert.ok(roles[0] >= 0 && roles[0] < roles[1] && roles[1] < roles[2])
  assert.doesNotMatch(text, /kinex-distiller-/)
  assert.match(text, /Helpers are still running/)
  assert.match(text, /devices · auto/)
  assert.match(text, /All 1 helper slots are occupied/)
  const home = fake.requests.at(-1)
  assert.ok(!home.tools.some(t => ['skill_check', 'skill_publish', 'subagent', 'bg_wait'].includes(t.function.name)))
  assert.ok(!said(home).includes('You turn the records of earlier trials'))
  const rounds = fake.requests.filter(r => last(r).includes('You turn the records of earlier trials'))
  assert.equal(rounds.length, 3)
  assert.ok(!said(rounds[0]).includes('The user asks for a code-as-skill run'))
  assert.ok(!said(rounds[1]).includes('STOP_DISTILLATION_HERE'))
  assert.ok(said(rounds[2]).includes('AWAITING_PUBLICATION'))
  const helpers = fake.requests.filter(r => said(r).includes('You are a distillation helper.'))
  assert.equal(helpers.length, 2)
  for (const helper of helpers) assert.deepEqual(helper.tools.map(t => t.function.name).sort(), ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write'])
})
