import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const globals = await mkdtemp(path.join(os.tmpdir(), 'kinex-flow-home-'))
process.env.KINEX_CONFIG_DIR = path.join(globals, 'config')
after(() => rm(globals, { recursive: true, force: true }))
const { createKinexRuntime, executeRoboticsCommand } = await import('../dist/index.js')
const { flowChart, flowPage, FlowStep } = await import('../dist/lib/flow.js')
const builtin = fileURLToPath(new URL('../assets/python/kinex/lib', import.meta.url))

const TABLETOP = `"""Pick and place on a table."""
import asyncio

from kinex import device, lib, world
from kinex.lib.frames import lookup_transform
from . import grasp


async def watch(limit):
    """Stop when the wrist force exceeds a limit."""
    async for sample in device("arm").topic("wrench"):
        if abs(sample.force.z) > limit:
            raise RuntimeError("contact")


async def move(pose, duration=2.0):
    target = await lookup_transform("arm/base", "world") * pose
    await device("arm").topic("pose_target").publish({"pose": target, "duration": duration})
    await world.wait(duration)


async def pick_place(object: str, place: list, retries: int = 2) -> dict:
    """Pick an object and place it at a pose. </script>"""
    guard = asyncio.create_task(watch(30.0))
    try:
        for attempt in range(retries + 1):
            found = await lib.frames.lookup_transform("world", object)
            if found is None:
                continue
            above = [*found.translation[:2], found.translation[2] + 0.1, 1, 0, 0, 0]
            await asyncio.gather(move(above), device("gripper").topic("target").publish({"data": 1.0}))
            held = await grasp.close(found)
            if held:
                break
        else:
            raise RuntimeError(f"could not grasp {object}")
        async with asyncio.timeout(20):
            await move(place)
            await asyncio.sleep(0.5)
        state = await device("arm").topic("joint_state").next()
        return {"object": object, "joints": list(state.position)}
    finally:
        guard.cancel()
`

const GRASP = `"""Grasping."""
from kinex import device


def _width(state):
    total = 0
    for value in state.position:
        if value < 0:
            continue
        total += value
    return total


async def close(pose, force=20.0):
    """Close the gripper and report whether something is held."""
    await device("gripper").topic("target").publish({"data": 0.0, "force": force})
    for _ in range(10):
        state = await device("gripper").topic("joint_state").next(timeout_s=1)
        if _width(state) > 0.002:
            return True
    return False
`

const PATTERNS = `"""Concurrency patterns."""
import asyncio
from asyncio import gather

from kinex import device, lib, subagent, world
from kinex.lib.tasks import pick_place
from .grasp import close as grip


async def sweep(arms, mode):
    async def reach(arm):
        await device(arm).topic("pose_target").publish({})

    await gather(*(reach(arm) for arm in arms))
    tasks = [asyncio.create_task(reach(arm)) for arm in arms]
    done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    state = await asyncio.wait_for(device("arm").topic("joint_state").next(), 2)
    total = await asyncio.to_thread(score, state)
    if mode == "pick":
        await pick_place("cup", [0, 0, 0])
    elif mode == "grip":
        await grip(None)
    elif await lib.motion.ready():
        total += 1
    else:
        total = 0
    while True:
        await asyncio.sleep(0.1)
        if total:
            break
    return await lib.missing.program(total)


def score(state):
    with open("weights") as handle:
        weights = handle.read()
    return sum(state.position)


async def again(count):
    if count:
        await again(count - 1)


PROMPT = "Which pixel is the handle?"


async def judged(object, front, wrist):
    reply = await subagent("""
        Is the mug centred in both views?
        Answer yes or no.""", show={"front": front, "wrist": wrist, object: 1}, model="fake/small")
    if reply.strip() != "yes":
        return await subagent(f"Find the {object}.", show={"front": await device("front").topic("color").next()})
    return await subagent(PROMPT)


async def control(policy):
    """Operations held by name, and the world's waits."""
    arm = device("arm")
    states = arm.topic("joint_state")
    move = arm.action("move")
    detect = device("perception").service("detect")
    await states.next()
    found = await detect(image=1)
    await asyncio.gather(move(pose=found), device("gripper").action("open")(), world.wait(0.5))
    async for now in world.rate(20):
        await arm.topic("joint_target").publish(policy(states.latest))
`

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kinex-flow-'))
  const directory = path.join(root, 'project')
  const lib = path.join(directory, '.kinex/lib')
  const write = async (file, text) => {
    await mkdir(path.dirname(path.join(directory, file)), { recursive: true })
    await writeFile(path.join(directory, file), text)
  }
  await write('.kinex/lib/tasks/__init__.py', '"""Tabletop tasks."""\nfrom .tabletop import pick_place\n')
  await write('.kinex/lib/tasks/tabletop.py', TABLETOP)
  await write('.kinex/lib/tasks/grasp.py', GRASP)
  await write('.kinex/lib/tasks/patterns.py', PATTERNS)
  // A workspace module replaces the builtin of its name.
  await write('.kinex/lib/motion.py', '"""Workspace motion."""\nasync def ready():\n    return True\n')
  const runtime = createKinexRuntime({ directory })
  t.after(async () => { await runtime.dispose(); await rm(root, { recursive: true, force: true }) })
  const chart = target => runtime.operation(() => flowChart(directory, target))
  return { runtime, directory, lib, write, chart }
}

// Steps without their line numbers, compact enough to compare whole charts.
const shape = steps => steps.map(step => {
  FlowStep.parse(step)
  switch (step.kind) {
    case 'io': return `${step.verb} ${step.operation}${step.dynamic ? ' (dynamic)' : ''}: ${step.text}`
    case 'call': return `call ${step.text}${step.target ? '' : ' (opaque)'}`
    case 'subagent': return `subagent ${step.instruction}${step.dynamic ? ' (dynamic)' : ''} <- ${step.shows.join(',')}`
    case 'wait': return `wait ${step.text}`
    case 'exit': return step.text || step.how
    case 'join': case 'cancel': return `${step.kind} ${step.text}`
    case 'branch': return { if: step.arms.map(arm => [arm.condition, shape(arm.body)]), else: shape(step.orelse) }
    case 'loop': return { loop: step.header, body: shape(step.body), else: shape(step.orelse) }
    case 'scope': return { scope: step.label, timeout: step.timeout, body: shape(step.body) }
    case 'try': return { try: shape(step.body), on: step.handlers.map(handler => [handler.exception, shape(handler.body)]), else: shape(step.orelse), finally: shape(step.final) }
    case 'parallel': return { parallel: step.mode, text: step.text, branches: step.branches.map(branch => [branch.each, shape(branch.body)]) }
    case 'fork': return { fork: shape(step.main), branches: step.branches.map(branch => [branch.end, shape(branch.body)]), join: step.join && `${step.join.kind} ${step.join.text}` }
    case 'spawn': return { spawn: step.text, body: shape(step.body) }
    default: throw new Error(`unknown step ${step.kind}`)
  }
})
// Every step of a block, at any depth.
const lines = steps => steps.flatMap(step => [step, ...['body', 'orelse', 'final', 'main'].flatMap(key => lines(step[key] ?? [])),
  ...[...(step.arms ?? []), ...(step.handlers ?? []), ...(step.branches ?? [])].flatMap(item => lines(item.body))])
const named = (flow, name) => Object.values(flow.functions).find(item => item.path === name)

test('a program charts as device operations, calls and the control flow around them, each as its source', async t => {
  const f = await fixture(t)
  const flow = await f.chart('tasks.tabletop.pick_place')
  assert.deepEqual(flow.problems, [])
  const entry = flow.functions[flow.entry]
  assert.deepEqual([entry.path, entry.name, entry.file, entry.line, entry.signature, entry.doc], ['tasks.tabletop.pick_place', 'pick_place', path.join(f.lib, 'tasks/tabletop.py'), 22,
    'async def pick_place(object: str, place: list, retries: int = 2) -> dict', 'Pick an object and place it at a pose. </script>'])
  assert.equal(entry.source.split('\n').length, entry.end - entry.line + 1)
  assert.match(entry.source, /^async def pick_place/)
  // The task started without awaiting it runs beside the try until the finally cancels it.
  assert.deepEqual(shape(entry.body), [{ fork: [
    { try: [
      { loop: 'for attempt in range(retries + 1)', body: [
        'call found = await lib.frames.lookup_transform("world", object)',
        { if: [['found is None', ['continue']]], else: [] },
        { parallel: 'all', text: 'await asyncio.gather(move(above), device("gripper").topic("target").publish({"data": 1.0}))', branches: [
          [null, ['call move(above)']], [null, ['publish gripper.target: device("gripper").topic("target").publish({"data": 1.0})']]] },
        'call held = await grasp.close(found)',
        { if: [['held', ['break']]], else: [] },
      ], else: ['raise RuntimeError(f"could not grasp {object}")'] },
      { scope: 'async with asyncio.timeout(20)', timeout: true, body: ['call await move(place)', 'wait await asyncio.sleep(0.5)'] },
      'next arm.joint_state: state = await device("arm").topic("joint_state").next()',
      'return {"object": object, "joints": list(state.position)}',
    ], on: [], else: [], finally: ['cancel guard.cancel()'] },
  ], branches: [[43, [{ spawn: 'guard = asyncio.create_task(watch(30.0))', body: ['call watch(30.0)'] }]]], join: null }])
  // Every step carries the lines it came from, inside its function.
  for (const step of lines(entry.body)) assert.ok(entry.line <= step.line && step.line <= step.end && step.end <= entry.end, JSON.stringify(step))

  // A call opens the callee's own chart, across modules and into the builtin library.
  const call = (fn, text) => lines(fn.body).find(step => step.kind === 'call' && step.text === text)
  assert.equal(flow.functions[call(entry, 'held = await grasp.close(found)').target].path, 'tasks.grasp.close')
  assert.equal(flow.functions[call(entry, 'found = await lib.frames.lookup_transform("world", object)').target].file, path.join(builtin, 'frames.py'))
  assert.deepEqual(shape(named(flow, 'tasks.tabletop.watch').body), [
    { loop: 'async for sample in device("arm").topic("wrench")', body: ['next arm.wrench: device("arm").topic("wrench")', { if: [['abs(sample.force.z) > limit', ['raise RuntimeError("contact")']]], else: [] }], else: [] },
  ])
  assert.deepEqual(shape(named(flow, 'tasks.tabletop.move').body), [
    'call target = await lookup_transform("arm/base", "world") * pose',
    'publish arm.pose_target: await device("arm").topic("pose_target").publish({"pose": target, "duration": duration})',
    'wait await world.wait(duration)',
  ])
  assert.equal(flow.functions[call(named(flow, 'tasks.tabletop.move'), 'target = await lookup_transform("arm/base", "world") * pose').target].path, 'frames.lookup_transform')
  assert.deepEqual(shape(named(flow, 'tasks.grasp.close').body), [
    'publish gripper.target: await device("gripper").topic("target").publish({"data": 0.0, "force": force})',
    { loop: 'for _ in range(10)', body: ['next gripper.joint_state: state = await device("gripper").topic("joint_state").next(timeout_s=1)', 'call _width(state)', { if: [['_width(state) > 0.002', ['return True']]], else: [] }], else: [] },
    'return False',
  ])
  // Computation draws nothing, nor does control flow that only computes.
  assert.deepEqual(shape(named(flow, 'tasks.grasp._width').body), ['return total'])
})

test('concurrency, dynamic names and unresolved calls have their own steps', async t => {
  const f = await fixture(t)
  const flow = await f.chart('tasks.patterns.sweep')
  const entry = flow.functions[flow.entry]
  assert.deepEqual(shape(entry.body), [
    { parallel: 'all', text: 'await gather(*(reach(arm) for arm in arms))', branches: [['for arm in arms', ['call reach(arm)']]] },
    { loop: 'for arm in arms', body: [{ spawn: 'asyncio.create_task(reach(arm))', body: ['call reach(arm)'] }], else: [] },
    { parallel: 'first', text: 'done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)', branches: [['for each of tasks', []]] },
    { scope: 'asyncio.wait_for(device("arm").topic("joint_state").next(), 2)', timeout: true, body: ['next arm.joint_state: device("arm").topic("joint_state").next()'] },
    'call total = await asyncio.to_thread(score, state)',
    { if: [['mode == "pick"', ['call await pick_place("cup", [0, 0, 0])']], ['mode == "grip"', ['call await grip(None)']]], else: ['call await lib.motion.ready()'] },
    { loop: 'while True', body: ['wait await asyncio.sleep(0.1)', { if: [['total', ['break']]], else: [] }], else: [] },
    'call return await lib.missing.program(total) (opaque)',
    'return',
  ])
  const targets = Object.fromEntries(lines(entry.body).filter(step => step.kind === 'call' && step.target).map(step => [step.text, flow.functions[step.target]]))
  // Library calls are named by their library path however the code imports them: a re-export is
  // followed to its definition, an alias to its function, and a workspace module replaces the builtin.
  assert.deepEqual(shape(named(flow, 'tasks.patterns.sweep.reach').body), ['publish {arm}.pose_target (dynamic): await device(arm).topic("pose_target").publish({})'])
  assert.equal(targets['await pick_place("cup", [0, 0, 0])'].path, 'tasks.tabletop.pick_place')
  assert.equal(targets['await grip(None)'].path, 'tasks.grasp.close')
  assert.equal(targets['await lib.motion.ready()'].file, path.join(f.lib, 'motion.py'))
  assert.deepEqual(shape(targets['total = await asyncio.to_thread(score, state)'].body), ['return sum(state.position)'])

  // A subagent call is its own step: its instruction's first line and the names of what it is shown.
  assert.deepEqual(shape((await f.chart('tasks.patterns.judged')).functions[`${path.join(f.lib, 'tasks/patterns.py')}::judged`].body), [
    'subagent Is the mug centred in both views? <- front,wrist,object',
    { if: [['reply.strip() != "yes"', ['next front.color: await device("front").topic("color").next()', 'subagent f"Find the {object}." (dynamic) <- front',
      'return await subagent(f"Find the {object}.", show={"front": await device("front").topic("color").ne…']]], else: [] },
    'subagent PROMPT (dynamic) <- ',
    'return',
  ])

  // A device and its operations keep their names when a program holds them, and the world's waits are waits.
  assert.deepEqual(shape((await f.chart('tasks.patterns.control')).functions[`${path.join(f.lib, 'tasks/patterns.py')}::control`].body), [
    'next arm.joint_state: await states.next()', 'request perception.detect: found = await detect(image=1)',
    { parallel: 'all', text: 'await asyncio.gather(move(pose=found), device("gripper").action("open")(), world.wait(0.5))', branches: [
      [null, ['act arm.move: move(pose=found)']], [null, ['act gripper.open: device("gripper").action("open")()']], [null, ['wait world.wait(0.5)']]] },
    { loop: 'async for now in world.rate(20)', body: ['wait world.rate(20)', 'publish arm.joint_target: await arm.topic("joint_target").publish(policy(states.latest))'], else: [] },
  ])
  const again = await f.chart('tasks.patterns.again')
  assert.deepEqual(Object.keys(again.functions), [again.entry])
  assert.equal(again.functions[again.entry].body[0].arms[0].body[0].target, again.entry)
})

test('a file outside the library charts one of its functions and its sibling modules', async t => {
  const f = await fixture(t)
  await f.write('scripts/steps.py', 'from kinex import device\n\nasync def nudge(arm):\n    await device(arm).topic("joint_target").publish({})\n')
  await f.write('scripts/run.py', 'import steps\nfrom kinex.lib.tasks.grasp import close\n\nasync def main(arm="left"):\n    await steps.nudge(arm)\n    return await close(None)\n\ndef helper():\n    return 1\n')
  const flow = await f.chart('scripts/run.py:main')
  const entry = flow.functions[flow.entry]
  assert.equal(entry.path, 'run.py:main')
  assert.deepEqual(shape(entry.body), ['call await steps.nudge(arm)', 'call return await close(None)', 'return'])
  assert.deepEqual(Object.values(flow.functions).map(item => item.path).sort(), ['run.py:main', 'steps.py:nudge', 'tasks.grasp._width', 'tasks.grasp.close'])
  assert.deepEqual(shape(named(flow, 'steps.py:nudge').body), ['publish {arm}.joint_target (dynamic): await device(arm).topic("joint_target").publish({})'])
  assert.equal((await f.chart(`${path.join(f.directory, 'scripts/run.py')}:helper`)).functions[`${path.join(f.directory, 'scripts/run.py')}::helper`].name, 'helper')

  await assert.rejects(f.chart('scripts/run.py:absent'), /defines no function absent; it defines main, helper/)
  await assert.rejects(f.chart('tasks.tabletop'), /tasks\.tabletop is a module; chart one of its functions: watch, move, pick_place/)
  await assert.rejects(f.chart('tasks.absent.program'), /kinex\.lib has no module or function/)
  await f.write('scripts/broken.py', 'def main(:\n')
  await assert.rejects(f.chart('scripts/broken.py'), /broken\.py/)
  // A callee that does not parse is reported and left closed; the chart still draws.
  await f.write('.kinex/lib/motion.py', 'def ready(:\n')
  const partial = await f.chart('tasks.patterns.sweep')
  assert.match(partial.problems[0], /motion\.py/)
  assert.ok(partial.functions[partial.entry].body.some(step => step.kind === 'branch'))
})

test('a program file charts its top-level statements, opens main and ends at finish', async t => {
  const f = await fixture(t)
  await f.write('.kinex/programs/look.py', `"""Look at the arm and report its joints."""
import asyncio
from kinex import args, device, finish, lib

LIMIT = 3


async def main():
    state = await device("arm").topic("joint_state").next()
    if not state.position:
        finish({"seen": False})
    image, _ = await lib.images.camera_frame(args()["camera"])
    finish({"positions": state.position}, file=[image])


asyncio.run(main())
`)
  const flow = await f.chart('.kinex/programs/look.py')
  assert.deepEqual(flow.problems, [])
  const entry = flow.functions[flow.entry]
  assert.deepEqual([entry.path, entry.name, entry.line, entry.end, entry.signature, entry.doc], ['look.py', 'look.py', 1, 16, '', 'Look at the arm and report its joints.'])
  assert.deepEqual(shape(entry.body), ['call asyncio.run(main())'])
  const main = flow.functions[entry.body.at(-1).target]
  assert.equal(main.path, 'look.py:main')
  assert.deepEqual(shape(main.body), [
    'next arm.joint_state: state = await device("arm").topic("joint_state").next()',
    { if: [['not state.position', ['finish({"seen": False})']]], else: [] },
    'call image, _ = await lib.images.camera_frame(args()["camera"])',
    'finish({"positions": state.position}, file=[image])',
  ])
  // One of the file's functions is still charted by name.
  assert.equal((await f.chart('.kinex/programs/look.py:main')).entry, main.id)
})

test('goals and coroutines run beside the program until a statement awaits them', async t => {
  const f = await fixture(t)
  await f.write('.kinex/programs/pick.py', `import asyncio
from kinex import args, device, finish, world


async def side(arm, gripper, above, lifted):
    await arm.action("move")(pose=above)
    await gripper.action("grasp")()
    return await arm.action("move")(pose=lifted)


async def main():
    left = side(device("left_arm"), device("left_gripper"), *args()["left"])
    right = side(device("right_arm"), device("right_gripper"), *args()["right"])
    results = await asyncio.gather(left, right)
    arm, gripper = device("left_arm"), device("left_gripper")
    home = arm.action("move")(pose=args()["home"])
    release = gripper.action("release")()
    await asyncio.gather(home, release)
    lift = arm.action("move")(pose=args()["lift"])
    async for now in world.rate(10):
        if (await arm.topic("joint_state").next()).position[2] > 0.5:
            break
    await lift.cancel()
    done = await lift
    device("right_arm").action("move")(pose=args()["rest"])
    await world.wait(1)
    finish({"results": results, "done": done})


asyncio.run(main())
`)
  const flow = await f.chart('.kinex/programs/pick.py')
  const main = named(flow, 'pick.py:main')
  // A bound coroutine is drawn once, as the statement that bound it, where it is gathered. Goals sent
  // without awaiting them run in their own columns; the statement that awaits or cancels them joins.
  assert.deepEqual(shape(main.body), [
    { parallel: 'all', text: 'results = await asyncio.gather(left, right)', branches: [
      [null, ['call left = side(device("left_arm"), device("left_gripper"), *args()["left"])']],
      [null, ['call right = side(device("right_arm"), device("right_gripper"), *args()["right"])']]] },
    { fork: [], branches: [
      ['join', ['act left_arm.move: home = arm.action("move")(pose=args()["home"])']],
      ['join', ['act left_gripper.release: release = gripper.action("release")()']]], join: 'join await asyncio.gather(home, release)' },
    { fork: [{ loop: 'async for now in world.rate(10)', body: ['wait world.rate(10)', 'next left_arm.joint_state: await arm.topic("joint_state").next()',
      { if: [['(await arm.topic("joint_state").next()).position[2] > 0.5', ['break']]], else: [] }], else: [] }],
    branches: [['join', ['act left_arm.move: lift = arm.action("move")(pose=args()["lift"])']]], join: 'cancel await lift.cancel()' },
    'join done = await lift',
    { fork: ['wait await world.wait(1)', 'finish({"results": results, "done": done})'],
      branches: [['open', ['act right_arm.move: device("right_arm").action("move")(pose=args()["rest"])']]], join: null },
  ])
  // Each call charts side with the devices it passes, and its lines are the binding's.
  const [left, right] = main.body[0].branches.map(branch => branch.body[0])
  assert.deepEqual([left.line, right.line], [12, 13])
  assert.deepEqual([flow.functions[left.target].bound, flow.functions[right.target].bound], ['arm=left_arm, gripper=left_gripper', 'arm=right_arm, gripper=right_gripper'])
  assert.deepEqual(shape(flow.functions[right.target].body), [
    'act right_arm.move: await arm.action("move")(pose=above)',
    'act right_gripper.grasp: await gripper.action("grasp")()',
    'act right_arm.move: return await arm.action("move")(pose=lifted)',
    'return',
  ])
  assert.deepEqual(lines(flow.functions[left.target].body).filter(step => step.kind === 'io').map(step => step.device), ['left_arm', 'left_gripper', 'left_arm'])
})

test('/visualize writes a self-contained page that carries the chart', async t => {
  const f = await fixture(t)
  const context = { sessionID: 'user', confirm: async () => true }
  const written = await executeRoboticsCommand(f.runtime, 'visualize', 'tasks.tabletop.pick_place', context)
  const file = path.join(f.directory, '.kinex/flow/tasks.tabletop.pick_place.html')
  assert.match(written.text, /^Flow chart of tasks\.tabletop\.pick_place \(\d+ functions\): /)
  assert.ok(written.text.endsWith(file))
  const page = await readFile(file, 'utf8')
  // The page needs nothing else, and no program text can end its script.
  assert.ok(!/<script[^>]*\ssrc=|<link\s|@import|https?:\/\//.test(page))
  assert.equal(page.match(/<\/script>/g).length, 2)
  const flow = await f.chart('tasks.tabletop.pick_place')
  assert.deepEqual(JSON.parse(/const FLOW = (.*)<\/script>/.exec(page)[1]), flow)
  assert.equal(await flowPage(flow), page)

  const chosen = path.join(f.directory, 'charts/close.html')
  const named = await executeRoboticsCommand(f.runtime, 'visualize', 'tasks.grasp.close charts/close.html', context)
  assert.ok(named.text.endsWith(`(2 functions): ${chosen}`))
  assert.match(await readFile(chosen, 'utf8'), /tasks\.grasp\._width/)
  await f.write('.kinex/programs/stop.py', 'from kinex import finish\nfinish()\n')
  const program = await executeRoboticsCommand(f.runtime, 'visualize', '.kinex/programs/stop.py', context)
  assert.ok(program.text.endsWith(`Flow chart of stop.py (1 function): ${path.join(f.directory, '.kinex/flow/stop.py.html')}`))
  for (const usage of ['', 'a b c']) await assert.rejects(executeRoboticsCommand(f.runtime, 'visualize', usage, context), /Usage: \/visualize/)

  // The viewer draws every kind of step the schema defines.
  const kinds = FlowStep.options.map(option => option.shape.kind.value)
  assert.equal(kinds.length, 14)
  const drawn = /const DRAW = \{([\s\S]*?)\n\}/.exec(page)[1]
  for (const kind of kinds) assert.match(drawn, new RegExp(`\\n  ${kind}[:,]`), kind)
})
