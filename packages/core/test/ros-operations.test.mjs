import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, rm, access, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createKinexRuntime } from "../dist/index.js"
import { Operation, RosRuntime } from "../dist/device/profile/operations.js"
import { Device } from "../dist/device/profile/schema.js"
import { ProfileStore } from "../dist/device/profile/store.js"
import { rosCatalog } from "../dist/device/ros.js"
import { protocolDevice } from "./fixtures/protocol.mjs"

const output = {
  description: "Arbitrary scalar stream", transport: "topic", direction: "output",
  endpoint: "/example/value", type: "std_msgs/msg/Float64",
}

test("ROS operation declarations validate protocol direction, types and bounded queues", () => {
  assert.equal(Operation.parse(output).qos.depth, 1)
  assert.throws(() => Operation.parse({ ...output, type: "std_srvs/srv/Trigger" }))
  assert.throws(() => Operation.parse({ ...output, qos: { depth: 0 } }))
  assert.throws(() => Operation.parse({ ...output, upstream: "/implementation/detail" }))
  assert.throws(() => RosRuntime.parse({ interpreter: "/python", publish_frames: false }))
  assert.throws(() => Operation.parse({ ...output, transport: "service", type: "std_srvs/srv/Trigger" }))
  assert.ok(Operation.parse({ ...output, transport: "service", direction: "input", type: "std_srvs/srv/Trigger" }))
  const action = { ...output, transport: "action", direction: "input", type: "control_msgs/action/FollowJointTrajectory" }
  assert.ok(Operation.parse(action))
  assert.throws(() => Operation.parse({ ...action, direction: "output" }), /actions are device inputs/)
  assert.throws(() => Operation.parse({ ...action, type: "std_srvs/srv/Trigger" }), /require an action type/)
})

test("stops are Trigger services, and world waits require one", () => {
  const service = (type, endpoint) => ({ description: "", transport: "service", direction: "input", endpoint, type })
  const world = { name: "world", type: "world", description: "", meta: { created_at: "", updated_at: "" }, runtime: { nodes: [] },
    operations: { wait: service("custom_interfaces/srv/Wait", "/wait") }, frames: { base: { parent: null, translation_m: null, rotation_xyzw: null } } }
  assert.throws(() => Device.parse(world), /require a stop service/)
  assert.ok(Device.parse({ ...world, operations: { ...world.operations, stop: service("std_srvs/srv/Trigger", "/stop") } }))
  assert.throws(() => Device.parse({ ...world, operations: { ...world.operations, stop: service("std_srvs/srv/Empty", "/stop") } }), /std_srvs\/srv\/Trigger/)
})

test("operation discovery is inert and loaded runtime edits require unload", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "kinex-ros-profile-"))
  const runtime = createKinexRuntime({ directory })
  t.after(async () => { await runtime.dispose(); await rm(directory, { recursive: true, force: true }) })
  await runtime.profiles.writeManifest({ identity: { id: "test", name: "test", kind: "other" } })
  await runtime.profiles.writeDevice({ description: '',
    name: "service",
    type: "other",
    loaded: true,
    runtime: { interpreter: "/explicit/python" },
    operations: { output },
    frames: { base: {parent: null, translation_m: null, rotation_xyzw: null} } })
  const catalog = await runtime.devices.operations()
  assert.equal(catalog[0].operations.output.type, "std_msgs/msg/Float64")
  await assert.rejects(access(path.join(directory, ".kinex/python")))
  await assert.rejects(runtime.profiles.writeDevice({ description: '',
    name: "service", runtime: { interpreter: "/changed/python" },
  }), /unload/)
  await runtime.profiles.writeDevice({ name: "service", description: "Unchanged runtime", runtime: { interpreter: "/explicit/python" } })
  await assert.rejects(runtime.profiles.writeDevice({ description: '',
    name: "service",
    type: "world",
    loaded: true,
    runtime: { interpreter: "/explicit/python" },
    operations: { output },
    frames: { base: {parent: null, translation_m: null, rotation_xyzw: null} } }), /unload/)
  await assert.rejects(runtime.profiles.writeDevice({ description: '',
    name: "bad",
    type: "other",
    loaded: false,
    runtime: { interpreter: "/python" },
    operations: { load: { ...output, transport: "service", direction: "input", type: "std_srvs/srv/Trigger" } },
    frames: { base: {parent: null, translation_m: null, rotation_xyzw: null} } }), /reserved host/)
})

test("the ROS catalog checks the ready hosts and all clocks against current profiles", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "kinex-catalog-"))
  const runtime = createKinexRuntime({ directory })
  t.after(async () => { await runtime.dispose(); await rm(directory, { recursive: true, force: true }) })
  const catalog = () => runtime.operation(() => rosCatalog(directory))
  const world = name => runtime.profiles.writeDevice({ name, type: "world", description: "", loaded: false,
    frames: { base: { parent: null, translation_m: null, rotation_xyzw: null } } })
  await protocolDevice(runtime, directory, "arm.left", { loaded: true })
  await world("sim")
  const workspace = t.mock.method(ProfileStore, "workspaceDir")
  const first = await catalog()
  assert.ok(workspace.mock.callCount() <= 2, "at most one enumeration and one ready host lookup")
  workspace.mock.restore()
  assert.equal(first.clock.endpoint, "/clock")
  assert.deepEqual(Object.keys(first.catalog).sort(), ["arm.left.read", "arm.left.stop", "arm.left.write"])
  await runtime.profiles.writeDevice({ name: "arm.left", description: "changed" })
  assert.deepEqual((await catalog()).catalog, {})
  await runtime.profiles.writeDevice({ name: "arm.left", description: "" })
  await protocolDevice(runtime, directory, "remote")
  await runtime.profiles.writeDevice({ name: "remote", runtime: { domain_id: 2 } })
  await (await runtime.devices.load("remote")).ready
  await assert.rejects(catalog(), /shared ROS domain/)
  await runtime.devices.unload("arm.left")
  const remote = await catalog()
  assert.equal(remote.domain_id, 2)
  assert.equal(remote.clock, undefined)
  await runtime.devices.unload("remote")
  await world("another")
  await assert.rejects(catalog(), /one world is required/)
})

test("corrupt profiles fail loudly and are never overwritten", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "kinex-ros-corrupt-"))
  const runtime = createKinexRuntime({ directory })
  t.after(async () => { await runtime.dispose(); await rm(directory, { recursive: true, force: true }) })
  const file = path.join(directory, ".kinex/devices/broken/profile.yaml")
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, "name: [broken\n")
  await assert.rejects(runtime.devices.list(), /ProfileFileError|profile\.yaml/)
  await assert.rejects(runtime.devices.operations(), /ProfileFileError|profile\.yaml/)
  await assert.rejects(runtime.profiles.writeDevice({ name: "broken", description: "" }), /profile\.yaml/)
  assert.equal(await readFile(file, "utf8"), "name: [broken\n")
})
