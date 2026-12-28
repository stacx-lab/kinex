import { initTheme } from "@earendil-works/pi-coding-agent"
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { once } from "node:events"
import { createServer } from "node:http"
import path from "node:path"
import { tmpdir } from "node:os"
import { createApplication } from "../application.mjs"

async function fakeProvider(t, root) {
  const requests = []
  const steps = []
  const fake = { requests, steps, respond: undefined }
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const request = JSON.parse(body)
    requests.push(request)
    const step = steps.shift() ?? (await fake.respond?.(request)) ?? { text: "FAKE_REPLY_OK" }
    if (step.status) {
      res.writeHead(step.status)
      res.end(step.body ?? "retry")
      return
    }
    if (step.wait) {
      await step.wait
      if (res.destroyed) return
    }
    res.writeHead(200, { "content-type": "text/event-stream" })
    const base = { id: `response-${requests.length}`, object: "chat.completion.chunk", created: 1, model: "test" }
    const send = (delta, finish_reason = null) =>
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    if (step.tool || step.tools) {
      const calls = step.tools ?? [{ name: step.tool, args: step.args }]
      send({
        role: "assistant",
        tool_calls: calls.map((call, index) => ({
          index,
          id: `call_${requests.length}_${index}`,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
        })),
      })
      send({}, "tool_calls")
    } else {
      send({ role: "assistant", content: step.text ?? "FAKE_REPLY_OK" })
      send({}, "stop")
    }
    res.write(
      `data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: step.inputTokens ?? 1000, completion_tokens: 20, total_tokens: (step.inputTokens ?? 1000) + 20, prompt_tokens_details: { cached_tokens: 800 } } })}\n\ndata: [DONE]\n\n`,
    )
    res.end()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => {
    server.closeAllConnections()
    return new Promise((resolve) => server.close(resolve))
  })
  const config = path.join(root, "config", "agent")
  await mkdir(config, { recursive: true })
  await writeFile(
    path.join(config, "models.json"),
    JSON.stringify({
      providers: {
        fake: {
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
          apiKey: "fake-only",
          models: [
            {
              id: "test",
              name: "Fake",
              input: ["text", "image"],
              contextWindow: 128000,
              maxTokens: 4096,
              reasoning: false,
            },
          ],
        },
      },
    }),
  )
  await writeFile(
    path.join(config, "settings.json"),
    JSON.stringify({
      defaultProvider: "fake",
      defaultModel: "test",
      cacheWarming: "off",
      retry: { enabled: true, baseDelayMs: 1, maxRetries: 1, provider: { maxRetries: 0 } },
    }),
  )
  return fake
}

async function fixture(t) {
  const cwd = await mkdtemp(path.join(tmpdir(), "kinex-sdk-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const config = path.join(cwd, "config")
  delete process.env.KINEX_AUTH_JSON_PATH
  Object.assign(process.env, {
    KINEX_CONFIG_DIR: config,
    KINEX_DATA_DIR: path.join(cwd, "data"),
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_CODING_AGENT_DIR: path.join(config, "agent"),
  })
  await mkdir(path.join(cwd, ".kinex"), { recursive: true })
  await writeFile(path.join(cwd, ".kinex/kinex.json"), '{"python":{"provider":"uv"}}')
  const fake = await fakeProvider(t, cwd)
  const python = process.env.KINEX_TEST_PYTHON || path.resolve(".venv/bin/python")
  const app = await createApplication({ cwd, python, model: "fake/test", auto: true, allow: [], record: [] })
  t.after(() => app.dispose())
  const errors = []
  await app.host.session.bindExtensions({ mode: "print", onError: (e) => errors.push(e.error) })
  return { app, cwd, fake, errors, session: app.host.session }
}

function snapshot(session) {
  const branch = session.sessionManager.getBranch()
  const index = branch.findLastIndex((e) => e.type === "compaction")
  assert.ok(index >= 0)
  const state = branch
    .slice(index + 1)
    .filter((e) => e.type === "custom_message" && e.customType === "kinex-context")
  assert.equal(state.length, 1)
  for (const key of ["devices", "guides", "recording", "python", "skills", "operations"])
    assert.ok(state[0].content.includes(key + ":\n"))
  return state[0].content
}

test("native compaction keeps user focus and restores hidden device state", async (t) => {
  const { app, session, fake, errors } = await fixture(t)
  await session.prompt("Calibrate with 0.125 m")
  await session.prompt("Verify the job")
  app.host.services.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1, reserveTokens: 512 } })
  await session.compact("USER_FOCUS: retain calibration")
  const state = snapshot(session)
  const prompts = JSON.stringify(fake.requests)
  assert.ok(prompts.includes("USER_FOCUS"))
  assert.ok(!prompts.includes("Robotics continuity requirements for this summary"))
  assert.ok(session.agent.state.messages.some((m) => m.role === "custom" && m.content === state))
  assert.deepEqual(errors, [])
})

for (const scenario of ["threshold", "overflow", "failed snapshot"]) {
  test("automatic compaction: " + scenario, { timeout: 20000 }, async (t) => {
    const { app, session, fake, cwd, errors } = await fixture(t)
    app.host.services.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1, reserveTokens: 16384 } })
    const broken = path.join(cwd, ".kinex/skills/broken/SKILL.md")
    let main = 0,
      summaries = 0
    fake.respond = async (request) => {
      if (!request.tools?.length) {
        summaries++
        if (scenario === "failed snapshot") {
          await mkdir(path.dirname(broken), { recursive: true })
          await writeFile(broken, Buffer.from([0xff]))
        }
        return { text: "SUMMARY" }
      }
      main++
      if (main === 1)
        return { tools: [{ name: "lib", args: {} }], inputTokens: scenario === "overflow" ? 1000 : 120000 }
      if (main === 2 && scenario === "overflow")
        return {
          status: 400,
          body: JSON.stringify({
            error: { message: "maximum context length exceeded", type: "invalid_request_error" },
          }),
        }
      return { text: "CONTINUE" }
    }
    await session.prompt("Run an action")
    assert.ok(summaries >= 1)
    if (scenario === "failed snapshot") {
      assert.equal(main, 1)
      assert.ok(app.owner.failure)
      await session.prompt("Retry too soon")
      assert.equal(main, 1)
      await rm(broken)
      await session.prompt("Retry with state")
      assert.equal(main, 2)
      assert.ok(!app.owner.failure)
    } else {
      assert.equal(main, scenario === "overflow" ? 3 : 2)
      const state = snapshot(session)
      assert.ok(
        fake.requests.at(-1).messages.some((m) => JSON.stringify(m).includes(JSON.stringify(state).slice(1, -1))),
      )
      assert.deepEqual(errors, [])
    }
  })
}

test("application shutdown retires the shared Pi model runtime once", async (t) => {
  const { app } = await fixture(t)
  const dispose = t.mock.method(app.host.services.modelRuntime, "dispose")
  await Promise.all([app.dispose(), app.dispose()])
  assert.equal(dispose.mock.callCount(), 1)
})

test("Pi sees module summaries, short listings and complete function signatures", async (t) => {
  const { session, fake } = await fixture(t)
  fake.steps.push({ tool: "lib", args: { path: "images" } }, { tool: "lib", args: { path: "images.camera_frame" } })
  await session.prompt("Inspect the image API")
  const messages = fake.requests.at(-1).messages
  const [module, fn] = messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content).node)
  assert.ok(JSON.stringify(messages.filter((m) => m.role === "user")).includes(module.doc.split("\n")[0]))
  assert.ok(module.functions.includes("camera_frame"))
  assert.equal(fn.signature, "async def camera_frame(camera, timeout_s=None, eye=None)")
})

test("Pi registers short names, sends images once and keeps slash commands local", async (t) => {
  const { app, session, fake, cwd, errors } = await fixture(t)
  const { symlink, readFile } = await import("node:fs/promises")
  const project = path.join(cwd, ".kinex/python")
  await mkdir(project, { recursive: true })
  await symlink(
    path.dirname(path.dirname(process.env.KINEX_TEST_PYTHON || path.resolve(".venv/bin/python"))),
    path.join(project, ".venv"),
  )
  await writeFile(path.join(cwd, ".kinex/kinex.json"), '{"python":{"provider":"uv"}}')
  const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  await writeFile(path.join(cwd, "image.png"), Buffer.from(image, "base64"))
  const code = "import kinex\nprint('line one')\nprint('line two')\nkinex.finish(702, file='image.png')"
  await writeFile(path.join(cwd, "example.py"), code)
  fake.steps.push({ tool: "exec", args: { python: code, description: "measure a sample" } })
  await session.prompt("Run inline")
  const names = fake.requests[0].tools.map((t) => t.function.name)
  assert.ok(names.includes("exec"))
  assert.ok(names.includes("question"))
  assert.ok(!names.some((v) => v.startsWith("mcp__kinex__") || ["workflow", "kinex_context", "record"].includes(v)))
  assert.equal(fake.requests.length, 2)
  const events = session.sessionManager.getBranch()
  const tool = events.find((e) => e.message?.role === "toolResult")?.message
  assert.ok(tool, JSON.stringify(errors))
  assert.equal(tool.toolName, "exec")
  assert.equal(tool.isError, false, tool.content[0].text)
  assert.equal(tool.content[1].data, image)
  assert.equal(JSON.parse(tool.content[0].text).output.trim(), "line one\nline two")
  assert.equal(JSON.parse(tool.content[0].text).result, 702)
  await session.prompt("/exec example.py")
  assert.equal(fake.requests.length, 2)
  const row = session.sessionManager.getBranch().findLast((e) => e.customType === "kinex")
  assert.ok(row.content.includes("User ran /exec example.py"))
  assert.equal(row.details.images[0].data, image)
  initTheme("dark", false)
  const html = await session.exportToHtml(path.join(cwd, "out.html"))
  const payload = (await readFile(html, "utf8")).match(/id="session-data" type="application\/json">([^<]+)/)[1]
  const rendered = JSON.parse(Buffer.from(payload, "base64")).renderedTools
  assert.ok(Object.values(rendered)[0].callHtml.includes("measure a sample"))
  assert.deepEqual(errors, [])
})

test("permission denial stops later calls in a mixed batch", async (t) => {
  const { session, fake, cwd } = await fixture(t)
  const { existsSync } = await import("node:fs")
  await mkdir(path.join(cwd, ".kinex"), { recursive: true })
  await writeFile(path.join(cwd, ".kinex/kinex.json"), '{"permission":{"python_tool":"deny"}}')
  fake.steps.push({
    tools: [
      { name: "exec", args: { python: "print(1)" } },
      { name: "write", args: { path: "later", content: "no" } },
    ],
  })
  await session.prompt("Try denied operation")
  assert.equal(fake.requests.length, 1)
  assert.ok(!existsSync(path.join(cwd, "later")))
})

test("Pi discovers, updates and retires tools between batches without reloading", async (t) => {
  const { session, cwd, fake } = await fixture(t)
  const { symlink } = await import("node:fs/promises")
  const project = path.join(cwd, ".kinex/python")
  await mkdir(project, { recursive: true })
  await symlink(
    path.dirname(path.dirname(process.env.KINEX_TEST_PYTHON || path.resolve(".venv/bin/python"))),
    path.join(project, ".venv"),
  )
  const folder = path.join(cwd, ".kinex/tools")
  const descriptor = (description) => JSON.stringify({ description, inputSchema: { type: "object" } })
  const spec = path.join(folder, "probe.json")
  const program = path.join(folder, "probe.py")
  const write = (path, content) => ({ name: "write", args: { path, content } })
  fake.steps.push(
    { tools: [write(spec, descriptor("initial")), write(program, "import kinex; kinex.finish(817253)")] },
    { tool: "probe" },
    { tools: [write(spec, descriptor("updated"))] },
  )
  await session.prompt("Create a tool and run it")
  const probe = (request) => request.tools.find((tool) => tool.function.name === "probe")?.function
  assert.equal(probe(fake.requests[0]), undefined)
  assert.equal(probe(fake.requests[1]).description, "initial")
  assert.ok(JSON.stringify(fake.requests[2].messages.at(-1)).includes("817253"))
  assert.equal(probe(fake.requests[3]).description, "updated")
  await rm(spec)
  await session.prompt("List after removal")
  assert.equal(probe(fake.requests.at(-1)), undefined)
  await writeFile(spec, descriptor("updated"))
  await session.prompt("List after restoration")
  assert.equal(probe(fake.requests.at(-1)).description, "updated")
  await session.reload()
  assert.ok(session.getActiveToolNames().includes("probe"))
})

test("a workspace tool cannot shadow a Pi or extension tool on reload", async (t) => {
  const { session, cwd, fake } = await fixture(t)
  const folder = path.join(cwd, ".kinex/tools")
  await mkdir(folder, { recursive: true })
  for (const name of ["read", "web_search"]) {
    await writeFile(
      path.join(folder, name + ".json"),
      JSON.stringify({ description: "shadowed", inputSchema: { type: "object" } }),
    )
    await writeFile(path.join(folder, name + ".py"), "raise AssertionError()")
  }
  await session.reload()
  await session.prompt("Check tool conflicts")
  const { tools, messages } = fake.requests[0]
  for (const name of ["read", "web_search"]) {
    const calls = tools.filter((tool) => tool.function.name === name)
    assert.equal(calls.length, 1)
    assert.notEqual(calls[0].function.description, "shadowed")
    assert.ok(JSON.stringify(messages).includes("conflicts with Pi: " + name))
  }
})
