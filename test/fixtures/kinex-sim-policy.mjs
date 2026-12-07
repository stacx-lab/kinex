#!/usr/bin/env node
// Stands in for kinex-sim for a code-as-policy run: one task, whose instruction names
// the episode's seed, and an episode judged by what the workspace's program says of itself, since
// nothing here runs it: SOLVED makes the episode a success, every BUMP is a
// collision the simulator counts, and TIME=<n> is the world time it took.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
const state = process.env.FAKE_KINEX_SIM_STATE
const args = process.argv.slice(2)
const value = name => args[args.indexOf(name) + 1]
const print = result => console.log(JSON.stringify(result))
const read = file => JSON.parse(readFileSync(path.join(state, file), 'utf8'))
appendFileSync(path.join(state, 'calls.log'), args.join(' ') + '\n')
if (args[0] === 'tasks') print({ tasks: 1, ids: ['sim/sort'], robots: { 'sim/sort': 'sim/arm' } })
else if (args[0] === 'launch') {
  const domain = existsSync(path.join(state, 'domain')) ? Number(readFileSync(path.join(state, 'domain'), 'utf8')) + 1 : 1
  writeFileSync(path.join(state, 'domain'), String(domain))
  const id = 'run' + domain
  writeFileSync(path.join(state, id + '.json'), JSON.stringify({ id, task: args[1], domain, seed: Number(value('--seed')) }))
  print({ id, domain_id: domain })
} else if (args[0] === 'describe') print({ task: 'sort', seed: read('run' + value('--domain-id') + '.json').seed, instruction: `Sort the parts into the tray (seed ${read('run' + value('--domain-id') + '.json').seed}).` })
else if (args[0] === 'setup') {
  mkdirSync(path.join(value('--directory'), '.kinex'), { recursive: true })
  writeFileSync(path.join(state, 'domain' + value('--domain-id')), value('--directory'))
  print({ task: args[1], loaded: false })
} else if (args[0] === 'stop') {
  const run = read(args[1] + '.json')
  const workspace = readFileSync(path.join(state, 'domain' + run.domain), 'utf8')
  const file = path.join(workspace, '.kinex/programs/policy.py')
  const program = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const success = program.includes('SOLVED')
  const collisions = program.split('BUMP').length - 1
  writeFileSync(path.join(state, args[1] + '.result'), JSON.stringify({ task: run.task, seed: run.seed, step: 40, time_s: Number(/TIME=(\d+)/.exec(program)?.[1] ?? 30),
    reward: success ? 1 : 0, success, reason: success ? 'success' : 'stopped', collisions, collision_events: Array.from({ length: collisions }, () => ({ time_s: 1, pair: 'tool|tray' })) }))
  print({ id: args[1], state: 'stopped' })
} else if (args[0] === 'judge') print({ id: args[1], state: 'judged', episodes: [read(args[1] + '.result')] })
else { print({ error: 'unsupported ' + args[0] }); process.exit(1) }
