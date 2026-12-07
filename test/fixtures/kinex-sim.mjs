#!/usr/bin/env node
// Stands in for kinex-sim: three tasks on one robot and a task description for the
// launched episode. An episode of the first two succeeds only when the workspace has the `press`
// skill. One of sim/sort, whose instruction names its seed, is judged by what the workspace's
// program says of itself, since nothing here runs it: SOLVED makes the episode a success, every
// BUMP is a collision the simulator counts, and TIME=<n> is the world time it took.
// Two files in its state folder change that: `fail-launch` makes the next launch
// fail, once, and `limit` makes an episode that does not succeed end at the
// simulator's step limit instead of being stopped. The verdict names the launch's seed.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
const state = process.env.FAKE_KINEX_SIM_STATE
const args = process.argv.slice(2)
const value = name => args[args.indexOf(name) + 1]
const print = result => console.log(JSON.stringify(result))
const read = file => JSON.parse(readFileSync(path.join(state, file), 'utf8'))
appendFileSync(path.join(state, 'calls.log'), args.join(' ') + '\n')
if (args[0] === 'tasks') print({ tasks: 3, ids: ['sim/open-door', 'sim/press-button', 'sim/sort'], robots: { 'sim/open-door': 'sim/arm', 'sim/press-button': 'sim/arm', 'sim/sort': 'sim/arm' } })
else if (args[0] === 'launch' && existsSync(path.join(state, 'fail-launch'))) {
  rmSync(path.join(state, 'fail-launch'))
  print({ error: 'no simulator could start' })
  process.exit(1)
} else if (args[0] === 'launch') {
  let domain = 1
  while (true) {
    try { mkdirSync(path.join(state, 'reserved-' + domain)); break }
    catch (error) { if (error.code !== 'EEXIST') throw error; domain++ }
  }
  const id = 'run' + domain
  writeFileSync(path.join(state, id + '.log'), '')
  writeFileSync(path.join(state, id + '.json'), JSON.stringify({ id, task: args[1], gpu: process.env.CUDA_VISIBLE_DEVICES, egl: process.env.MUJOCO_EGL_DEVICE_ID, domain, seed: args.includes('--seed') ? Number(value('--seed')) : 0 }))
  while (existsSync(path.join(state, 'hold-launch'))) await delay(20)
  print({ id, domain_id: domain, log: path.join(state, id + '.log') })
} else if (args[0] === 'describe' && !existsSync(path.join(state, 'started' + value('--domain-id')))) {
  // An episode starts a moment after its launch is ready, and states its description only then.
  writeFileSync(path.join(state, 'started' + value('--domain-id')), '')
  print({ error: 'Run on ROS domain ' + value('--domain-id') + ' has not started its episode yet' })
  process.exit(1)
} else if (args[0] === 'describe') {
  const run = read('run' + value('--domain-id') + '.json')
  const name = run.task.split('/')[1]
  print({ task: name, seed: 0, instruction: name === 'sort' ? `Sort the parts into the tray (seed ${run.seed}).` : name.replace('-', ' the ') })
} else if (args[0] === 'setup') {
  mkdirSync(path.join(value('--directory'), '.kinex'), { recursive: true })
  writeFileSync(path.join(state, 'domain' + value('--domain-id')), value('--directory'))
  print({ task: args[1], loaded: false })
} else if (args[0] === 'stop') {
  const run = read(args[1] + '.json')
  const domain = path.join(state, 'domain' + run.domain)
  const workspace = existsSync(domain) ? readFileSync(domain, 'utf8') : undefined
  if (run.task === 'sim/sort') {
    const file = path.join(workspace ?? '', '.kinex/programs/policy.py')
    const program = workspace && existsSync(file) ? readFileSync(file, 'utf8') : ''
    const success = program.includes('SOLVED')
    const collisions = program.split('BUMP').length - 1
    writeFileSync(path.join(state, args[1] + '.result'), JSON.stringify({ task: run.task, seed: run.seed, step: 40, time_s: Number(/TIME=(\d+)/.exec(program)?.[1] ?? 30),
      reward: success ? 1 : 0, success, reason: success ? 'success' : 'stopped', collisions, collision_events: Array.from({ length: collisions }, () => ({ time_s: 1, pair: 'tool|tray' })) }))
  } else {
    const success = Boolean(workspace) && existsSync(path.join(workspace, '.kinex/skills/press/SKILL.md'))
    const reason = success ? 'success' : existsSync(path.join(state, 'limit')) ? 'timeout' : 'stopped'
    writeFileSync(path.join(state, args[1] + '.result'), JSON.stringify({ task: run.task, seed: run.seed, step: 40, time_s: 2, success, reason }))
  }
  print({ id: args[1], state: 'stopped' })
} else if (args[0] === 'judge') print({ id: args[1], state: 'judged', episodes: [read(args[1] + '.result')] })
else { print({ error: 'unsupported ' + args[0] }); process.exit(1) }
