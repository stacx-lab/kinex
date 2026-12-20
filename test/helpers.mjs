import { protocolDevice, protocolFramePython } from '../packages/core/test/fixtures/protocol.mjs'
import { useUv } from '../packages/core/test/fixtures/python.mjs'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

export async function isolate() {
  const root = await mkdtemp(path.join(tmpdir(), 'kinex-sdk-'))
  process.env.KINEX_CONFIG_DIR = path.join(root, 'config')
  await useUv(process.env.KINEX_CONFIG_DIR)
  process.env.KINEX_DATA_DIR = path.join(root, 'data')
  process.env.PI_CODING_AGENT_DIR = path.join(root, 'config', 'agent')
  process.env.PI_SKIP_VERSION_CHECK = '1'
  for (const name of Object.keys(process.env)) if (name.endsWith('API_KEY') || name.endsWith('API_TOKEN')) delete process.env[name]
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) }
}

export async function fakeProvider(t, root, api = 'openai-completions', model = {}) {
  const requests = []
  const steps = []
  const fake = { requests, steps, respond: undefined }
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const request = JSON.parse(body)
    requests.push(request)
    const step = steps.shift() ?? await fake.respond?.(request) ?? { text: 'FAKE_REPLY_OK' }
    if (step.status) { res.writeHead(step.status); res.end(step.body ?? 'retry'); return }
    if (step.wait) { await step.wait; if (res.destroyed) return }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const base = { id: `response-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'test' }
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    if (step.stream) {
      await step.stream(send, res)
      if (res.destroyed || res.writableEnded) return
    } else if (step.tool || step.tools) {
      const calls = step.tools ?? [{ name: step.tool, args: step.args }]
      send({ role: 'assistant', tool_calls: calls.map((call, index) => ({ index, id: `call_${requests.length}_${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } })) })
      send({}, 'tool_calls')
    } else { send({ role: 'assistant', content: step.text ?? 'FAKE_REPLY_OK' }); send({}, 'stop') }
    res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: step.inputTokens ?? 1000, completion_tokens: 20, total_tokens: (step.inputTokens ?? 1000) + 20, prompt_tokens_details: { cached_tokens: 800 } } })}\n\ndata: [DONE]\n\n`)
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const config = path.join(root, 'config', 'agent')
  await mkdir(config, { recursive: true })
  await writeFile(path.join(config, 'models.json'), JSON.stringify({ providers: { fake: {
    api, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'fake-only',
    models: [{ id: 'test', name: 'Fake', input: ['text', 'image'], contextWindow: 128000, maxTokens: 4096, reasoning: false, ...model }],
  } } }))
  await writeFile(path.join(config, 'settings.json'), JSON.stringify({ defaultProvider: 'fake', defaultModel: 'test', cacheWarming: 'off', retry: { enabled: true, baseDelayMs: 1, maxRetries: 1, provider: { maxRetries: 0 } } }))
  return fake
}

export async function workspace(t) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'kinex-workspace-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  return cwd
}

export async function bind(app, uiContext) {
  await app.host.session.bindExtensions({ mode: uiContext ? 'interactive' : 'print', uiContext, onError: error => { throw new Error(error.error) } })
}

export async function seed(core, name = 'sensor', { preparePython = true } = {}) {
  if (preparePython) await protocolFramePython(core)
  await core.profiles.writeManifest({ identity: { id: 'test', name: 'Test', kind: 'arm' } })
  await protocolDevice(core, path.dirname(path.dirname((await core.python.status()).project)), name)
}

// A campaign mode's own modules (src/<mode> with src/campaign), run as Python: what the expression prints as JSON.
export function campaignPython(mode, modules) {
  const folders = [`../src/${mode}`, '../src/campaign'].map(folder => fileURLToPath(new URL(folder, import.meta.url)))
  return async expression => JSON.parse((await promisify(execFile)('python3', ['-c', `import json, ${modules}\nprint(json.dumps(${expression}))`],
    { env: { ...process.env, PYTHONPATH: folders.join(path.delimiter) } })).stdout)
}

// A campaign's children run only in a sandbox. Where neither bubblewrap nor Docker can start one here, they run under a
// stand-in bubblewrap that does not isolate them.
export async function campaignSandbox() {
  const sandboxed = await campaignPython('code-as-skill', 'sandbox')('sandbox.sandbox_of(None)').then(() => true, () => false)
  if (!sandboxed) process.env.PATH = [fileURLToPath(new URL('./fixtures/sandbox', import.meta.url)), process.env.PATH].join(path.delimiter)
}

// A job has Kinex build the Python its children share, with uv here. This stand-in uv, as core's tests use, builds an
// environment that is the host's python3 and needs no network; the builds it was asked for are what `syncs` reads.
export async function campaignUv(root) {
  const [bin, log] = [path.join(root, 'uv-bin'), path.join(root, 'uv-syncs.log')]
  const real = (await promisify(execFile)('python3', ['-c', 'import sys; print(sys.executable)'])).stdout.trim()
  await mkdir(bin, { recursive: true })
  await writeFile(log, '')
  await writeFile(path.join(bin, 'uv'), `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const args = process.argv.slice(2)
if (args[0] !== 'sync' || args[1] !== '--project') process.exit(3)
const executable = path.join(args[2], '.venv/bin/python3')
fs.mkdirSync(path.dirname(executable), { recursive: true })
if (!fs.existsSync(executable)) fs.symlinkSync(${JSON.stringify(real)}, executable)
fs.appendFileSync(${JSON.stringify(log)}, fs.realpathSync(args[2]) + '\\n')
`, { mode: 0o755 })
  process.env.PATH = [bin, process.env.PATH].join(path.delimiter)
  return { syncs: async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean) }
}
