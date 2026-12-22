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
const { flowChart } = await import('../dist/lib/flow.js')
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

const kinds = steps => steps.map(step => step.kind)
// Every step of a block, at any depth.
const allSteps = steps => steps.flatMap(step => [step, ...['body', 'orelse', 'final', 'main'].flatMap(key => allSteps(step[key] ?? [])),
  ...[...(step.arms ?? []), ...(step.handlers ?? []), ...(step.branches ?? [])].flatMap(item => allSteps(item.body))])
const named = (flow, name) => Object.values(flow.functions).find(item => item.path === name)

test('a program charts as device operations, calls and the control flow around them, each as its source', async t => {
  const f = await fixture(t)
  const flow = await f.chart('tasks.tabletop.pick_place')
  assert.deepEqual(flow.problems, [])
  const entry = flow.functions[flow.entry]
  assert.equal(entry.path, 'tasks.tabletop.pick_place')
  assert.equal(entry.file, path.join(f.lib, 'tasks/tabletop.py'))
  assert.equal(entry.source.split('\n').length, entry.end - entry.line + 1)
  assert.ok(entry.source.startsWith(entry.signature + ':'))
  for (const step of allSteps(entry.body)) assert.ok(entry.line <= step.line && step.line <= step.end && step.end <= entry.end, JSON.stringify(step))

  // The guard runs alongside the try until the finally cancels it.
  const [fork] = entry.body
  const [guard] = fork.branches
  const [attempt] = fork.main
  assert.equal(guard.body[0].kind, 'spawn')
  assert.equal(attempt.final[0].kind, 'cancel')
  assert.equal(guard.end, attempt.final[0].line)
  assert.deepEqual(kinds(attempt.body), ['loop', 'scope', 'io', 'exit'])
  const [retry, timeout, state] = attempt.body
  const [lookup, missing, gather, close, held] = retry.body
  assert.equal(missing.arms[0].body[0].how, 'continue')
  assert.equal(held.arms[0].body[0].how, 'break')
  assert.equal(retry.orelse[0].how, 'raise')
  assert.equal(gather.mode, 'all')
  assert.equal(gather.branches[1].body[0].operation, 'gripper.target')
  assert.equal(timeout.timeout, true)
  assert.deepEqual(kinds(timeout.body), ['call', 'wait'])
  assert.equal(state.operation, 'arm.joint_state')

  assert.equal(flow.functions[lookup.target].file, path.join(builtin, 'frames.py'))
  assert.equal(flow.functions[close.target].path, 'tasks.grasp.close')
  const move = flow.functions[gather.branches[0].body[0].target]
  assert.equal(flow.functions[move.body[0].target].path, 'frames.lookup_transform')
  const [watch] = named(flow, 'tasks.tabletop.watch').body
  assert.equal(watch.body[0].operation, 'arm.wrench')
  // Control flow that only computes does not add steps.
  assert.deepEqual(kinds(named(flow, 'tasks.grasp._width').body), ['exit'])
})

test('concurrency, dynamic names and unresolved calls have their own steps', async t => {
  const f = await fixture(t)
  const flow = await f.chart('tasks.patterns.sweep')
  const entry = flow.functions[flow.entry]
  const [gather, tasks, wait, timeout, thread, choice, loop, opaque] = entry.body
  assert.equal(gather.mode, 'all')
  assert.equal(gather.branches[0].each, 'for arm in arms')
  assert.equal(tasks.body[0].kind, 'spawn')
  assert.equal(wait.mode, 'first')
  assert.equal(timeout.timeout, true)
  assert.equal(timeout.body[0].operation, 'arm.joint_state')
  assert.deepEqual(kinds(loop.body), ['wait', 'branch'])
  assert.equal(opaque.target, null)
  assert.match(opaque.text, /lib\.missing\.program/)
  const [reach] = named(flow, 'tasks.patterns.sweep.reach').body
  assert.equal(reach.operation, '{arm}.pose_target')
  assert.equal(reach.dynamic, true)

  // Resolve a re-export, an alias, a workspace override and a threaded call.
  assert.deepEqual(choice.arms.map(arm => flow.functions[arm.body[0].target].path), ['tasks.tabletop.pick_place', 'tasks.grasp.close'])
  assert.equal(flow.functions[choice.orelse[0].target].file, path.join(f.lib, 'motion.py'))
  assert.equal(flow.functions[thread.target].name, 'score')

  const judged = await f.chart('tasks.patterns.judged')
  const agents = allSteps(judged.functions[judged.entry].body).filter(step => step.kind === 'subagent')
  assert.equal(agents[0].instruction, 'Is the mug centred in both views?')
  assert.deepEqual(agents.map(step => [step.dynamic, step.shows]), [
    [false, ['front', 'wrist', 'object']], [true, ['front']], [true, []],
  ])

  const control = await f.chart('tasks.patterns.control')
  const steps = allSteps(control.functions[control.entry].body)
  assert.deepEqual(steps.filter(step => step.kind === 'io').map(step => [step.verb, step.operation]), [
    ['next', 'arm.joint_state'], ['request', 'perception.detect'], ['act', 'arm.move'],
    ['act', 'gripper.open'], ['publish', 'arm.joint_target'],
  ])
  assert.deepEqual(steps.filter(step => step.kind === 'wait').map(step => step.text), ['world.wait(0.5)', 'world.rate(20)'])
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
  const [sibling, library] = entry.body
  assert.equal(flow.functions[sibling.target].path, 'steps.py:nudge')
  assert.equal(flow.functions[library.target].path, 'tasks.grasp.close')
  assert.equal(flow.functions[sibling.target].body[0].operation, '{arm}.joint_target')
  const helper = await f.chart(path.join(f.directory, 'scripts/run.py:helper'))
  assert.equal(helper.functions[helper.entry].name, 'helper')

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
  assert.equal(entry.path, 'look.py')
  assert.equal(entry.doc, 'Look at the arm and report its joints.')
  assert.deepEqual(kinds(entry.body), ['call'])
  const main = flow.functions[entry.body[0].target]
  assert.equal(main.path, 'look.py:main')
  assert.deepEqual(kinds(main.body), ['io', 'branch', 'call', 'exit'])
  assert.equal(main.body[1].arms[0].body[0].how, 'finish')
  assert.equal(main.body.at(-1).how, 'finish')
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
  assert.deepEqual(kinds(main.body), ['parallel', 'fork', 'fork', 'join', 'fork'])
  const [sides, home, lift, done, rest] = main.body
  for (const [index, side] of ['left', 'right'].entries()) {
    const [call] = sides.branches[index].body
    assert.ok(main.source.split('\n')[call.line - main.line].includes(side + ' = side('))
    const actions = flow.functions[call.target].body.filter(step => step.kind === 'io')
    assert.deepEqual(actions.map(step => step.operation), [side + '_arm.move', side + '_gripper.grasp', side + '_arm.move'])
  }
  assert.deepEqual(home.branches.map(branch => branch.body[0].operation), ['left_arm.move', 'left_gripper.release'])
  assert.equal(home.join.kind, 'join')
  assert.deepEqual(kinds(lift.main[0].body), ['wait', 'io', 'branch'])
  assert.equal(lift.join.kind, 'cancel')
  assert.equal(done.handle, 'lift')
  assert.equal(rest.branches[0].end, 'open')
  assert.deepEqual(kinds(rest.main), ['wait', 'exit'])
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
  const flow = JSON.parse(/const FLOW = (.*)<\/script>/.exec(page)[1])
  assert.equal(flow.functions[flow.entry].path, 'tasks.tabletop.pick_place')
  assert.match(flow.functions[flow.entry].doc, /<\/script>/)

  const chosen = path.join(f.directory, 'charts/close.html')
  const custom = await executeRoboticsCommand(f.runtime, 'visualize', 'tasks.grasp.close charts/close.html', context)
  assert.ok(custom.text.endsWith(`(2 functions): ${chosen}`))
  assert.match(await readFile(chosen, 'utf8'), /tasks\.grasp\._width/)
  await f.write('.kinex/programs/stop.py', 'from kinex import finish\nfinish()\n')
  const program = await executeRoboticsCommand(f.runtime, 'visualize', '.kinex/programs/stop.py', context)
  assert.ok(program.text.endsWith(`Flow chart of stop.py (1 function): ${path.join(f.directory, '.kinex/flow/stop.py.html')}`))
  for (const usage of ['', 'a b c']) await assert.rejects(executeRoboticsCommand(f.runtime, 'visualize', usage, context), /Usage: \/visualize/)
})
