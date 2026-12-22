import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isolate, workspace, fakeProvider, bind, seed } from './helpers.mjs'

const isolation = await isolate()
after(isolation.cleanup)
const { createApplication } = await import('../dist/application.js')

// Compare model-visible content, excluding Anthropic's moving cache breakpoint.
const normalized = value => JSON.parse(JSON.stringify(value, (key, item) => key === 'cache_control' ? undefined : item))
const messages = request => normalized(request.messages ?? request.input)

function assertPrefix(previous, current) {
  const prefix = messages(previous)
  assert.deepEqual(messages(current).slice(0, prefix.length), prefix)
  assert.deepEqual(current.system, previous.system)
  assert.deepEqual(current.instructions, previous.instructions)
  assert.equal(current.prompt_cache_key, previous.prompt_cache_key)
}

async function wireProvider(t, api, { compat, steps = [] } = {}) {
  const requests = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    const step = steps.shift() ?? { text: 'AUDIT_REPLY' }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = data => res.write(`data: ${JSON.stringify(data)}\n\n`)
    if (api === 'anthropic-messages') {
      const event = data => { res.write(`event: ${data.type}\n`); send(data) }
      event({ type: 'message_start', message: { id: 'msg_test', type: 'message', role: 'assistant', model: 'test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 0 } } })
      event({ type: 'content_block_start', index: 0, content_block: step.tool
        ? { type: 'tool_use', id: `call_${requests.length}`, name: step.tool, input: {} }
        : { type: 'text', text: '' } })
      event({ type: 'content_block_delta', index: 0, delta: step.tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(step.args ?? {}) }
        : { type: 'text_delta', text: step.text } })
      event({ type: 'content_block_stop', index: 0 })
      event({ type: 'message_delta', delta: { stop_reason: step.tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } })
      event({ type: 'message_stop' })
    } else {
      const id = `resp_${requests.length}`
      const item = step.tool
        ? { id: `fc_${requests.length}`, call_id: `call_${requests.length}`, type: 'function_call', name: step.tool, arguments: JSON.stringify(step.args ?? {}), status: 'completed' }
        : { id: `msg_${requests.length}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: step.text, annotations: [] }] }
      send({ type: 'response.created', response: { id, status: 'in_progress', output: [] } })
      send({ type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } })
      if (step.tool) send({ type: 'response.function_call_arguments.delta', output_index: 0, delta: item.arguments })
      else {
        send({ type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
        send({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: step.text })
      }
      send({ type: 'response.output_item.done', output_index: 0, item })
      send({ type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 1000, output_tokens: 10, total_tokens: 1010 } } })
    }
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const directory = path.join(isolation.root, 'config/agent')
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, 'models.json'), JSON.stringify({ providers: { fake: {
    api, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'fake-only',
    models: [{ id: 'test', name: 'Audit', input: ['text', 'image'], contextWindow: 128000, maxTokens: 4096, reasoning: false, compat }],
  } } }))
  await writeFile(path.join(directory, 'settings.json'), JSON.stringify({ defaultProvider: 'fake', defaultModel: 'test', cacheWarming: 'off', retry: { enabled: false } }))
  return requests
}

test('Anthropic receives exec images as normal tool results', async t => {
  const cwd = await workspace(t)
  const requests = await wireProvider(t, 'anthropic-messages', { steps: [
    { tool: 'exec', args: { python: 'from kinex import finish\nfinish({"observed": True}, file=["frame.png"])' } },
    { text: 'image inspected' },
  ] })
  const app = await createApplication({ cwd, model: 'fake/test', mode: 'auto' })
  t.after(() => app.dispose())
  await seed(app.owner.runtime)
  await writeFile(path.join(cwd, 'frame.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6rXcAAAAASUVORK5CYII=', 'base64'))
  await bind(app)
  await app.host.session.prompt('look at the frame')
  assert.equal(requests.length, 2)
  const result = messages(requests[1]).flatMap(message => Array.isArray(message.content) ? message.content : [])
    .find(block => block.type === 'tool_result')
  assert.equal(result.is_error, false)
  assert.deepEqual(result.content.map(block => block.type), ['text', 'image'])
  assert.match(result.content[0].text, /observed/)
  assert.equal(result.content[1].source.media_type, 'image/png')
  assert.ok(result.content[1].source.data.length > 0)
  assert.equal(app.host.session.agent.state.messages.at(-1).content[0].text, 'image inspected')
})

for (const api of ['openai-completions', 'openai-responses', 'anthropic-messages']) {
  test(`${api}: full request prefixes survive device/skill state changes and session reopen`, async t => {
    const cwd = await workspace(t)
    const requests = api === 'openai-completions'
      ? (await fakeProvider(t, isolation.root)).requests
      : await wireProvider(t, api)
    const app = await createApplication({ cwd, model: 'fake/test', mode: 'auto' })
    t.after(() => app.dispose())
    await seed(app.owner.runtime)
    await app.owner.runtime.profiles.writeDevice({ name: 'sensor', description: 'INITIAL_DESCRIPTION' })
    await bind(app)
    await app.host.session.prompt('baseline')
    await app.host.session.prompt('/load sensor')
    await app.host.session.prompt('loaded')
    const skillDir = path.join(cwd, '.kinex/skills/new-audit-skill')
    await mkdir(skillDir, { recursive: true })
    await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: new-audit-skill\ndescription: Unique new audit skill\n---\nFresh skill body')
    await app.host.session.prompt('skill added')
    await app.host.session.prompt('/unload sensor')
    await app.owner.runtime.profiles.writeDevice({ name: 'sensor', description: 'UPDATED_DESCRIPTION' })
    await app.host.session.prompt('unloaded')
    const catalogs = app.host.session.sessionManager.getBranch().filter(entry =>
      entry.customType === 'kinex-context' && entry.content.includes('core.devices:'))
    assert.equal(catalogs.length, 2, 'only profile edits refresh the device catalog')
    assert.match(catalogs[0].content, /INITIAL_DESCRIPTION/)
    assert.match(catalogs[1].content, /UPDATED_DESCRIPTION/)
    assert.doesNotMatch(catalogs[1].content, /core\.python:/)
    const session = app.host.session.sessionFile
    await app.dispose()
    const resumed = await createApplication({ cwd, session, model: 'fake/test', mode: 'auto' })
    t.after(() => resumed.dispose())
    await bind(resumed)
    await resumed.host.session.prompt('resumed')
    assert.equal(requests.length, 5)
    const first = requests[0]
    const instructions = first.system ?? first.instructions ?? messages(first).filter(m => ['system', 'developer'].includes(m.role))
    assert.doesNotMatch(JSON.stringify(instructions), /INITIAL_DESCRIPTION/)
    assert.doesNotMatch(JSON.stringify(first), /new-audit-skill/)
    assert.match(JSON.stringify(requests[2]), /new-audit-skill/)
    for (let index = 1; index < requests.length; index++) {
      assert.deepEqual(requests[index].tools, requests[0].tools)
      assertPrefix(requests[index - 1], requests[index])
    }
    if (api === 'openai-responses') assert.ok(requests[0].prompt_cache_key)
  })
}

for (const profile of [
  { name: 'Responses additional_tools', api: 'openai-responses', compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true } },
  { name: 'Anthropic inline tool definitions', api: 'anthropic-messages', compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } },
  { name: 'Responses fallback', api: 'openai-responses' },
]) {
  test(`${profile.name}: tool changes execute correctly and preserve the prior request prefix`, async t => {
    const cwd = await workspace(t)
    const file = '.kinex/tools/late.ts'
    const source = version => `export default {description:'Late interface ${version}',execute:async()=>({title:'late',output:'LATE_${version}'})}`
    const requests = await wireProvider(t, profile.api, { compat: profile.compat, steps: [
      { tool: 'write', args: { path: file, content: source('V1') } },
      { tool: 'late' },
      { tool: 'bash', args: { command: 'rm .kinex/tools/late.ts' } },
      { tool: 'write', args: { path: file, content: source('V2') } },
      { tool: 'late' },
      { text: 'done' },
    ] })
    const app = await createApplication({ cwd, model: 'fake/test', mode: 'auto' })
    t.after(() => app.dispose())
    await bind(app)
    await app.host.session.prompt('create, use, remove and redefine a tool')
    assert.equal(requests.length, 6)
    assert.match(JSON.stringify(messages(requests[2]).at(-1)), /LATE_V1/)
    assert.match(JSON.stringify(messages(requests[5]).at(-1)), /LATE_V2/)
    if (profile.api === 'anthropic-messages') {
      const additions = messages(requests[4]).flatMap(message => message.content)
        .filter(block => block.type === 'tool_addition')
        .map(block => block.tool.definition)
      assert.deepEqual(additions.filter(tool => tool.name === 'late').map(tool => tool.description), ['Late interface V1', 'Late interface V2'])
      for (let index = 1; index < requests.length; index++) {
        assert.deepEqual(requests[index].tools, requests[0].tools)
        assertPrefix(requests[index - 1], requests[index])
      }
    } else {
      assertPrefix(requests[0], requests[1])
      assertPrefix(requests[1], requests[2])
      const updated = requests[4]
      const tools = updated.tools ?? updated.input.filter(item => item.type === 'additional_tools').flatMap(item => item.tools)
      assert.equal(tools.findLast(tool => tool.name === 'late')?.description, 'Late interface V2')
    }
  })
}

test('same-task tool implementation edits take effect without changing the tool declaration', async t => {
  const cwd = await workspace(t)
  const fake = await fakeProvider(t, isolation.root)
  const directory = path.join(cwd, '.kinex/tools')
  await mkdir(directory, { recursive: true })
  const source = version => `export default {description:'Stable description',execute:async()=>({title:'stable',output:'IMPLEMENTATION_${version}'})}`
  await writeFile(path.join(directory, 'stable_tool.ts'), source('V1'))
  const app = await createApplication({ cwd, model: 'fake/test', mode: 'auto' })
  t.after(() => app.dispose())
  await bind(app)
  fake.steps.push(
    { tool: 'stable_tool' },
    { tool: 'write', args: { path: '.kinex/tools/stable_tool.ts', content: source('V2') } },
    { tool: 'stable_tool' },
    { text: 'done' },
  )
  await app.host.session.prompt('update and call the tool again')
  assert.equal(fake.requests.length, 4)
  assert.match(JSON.stringify(fake.requests[1]), /IMPLEMENTATION_V1/)
  const lastResult = fake.requests[3].messages.findLast(message => message.role === 'tool')
  assert.match(JSON.stringify(lastResult), /IMPLEMENTATION_V2/)
  for (let index = 1; index < fake.requests.length; index++) {
    assert.deepEqual(fake.requests[index].tools, fake.requests[0].tools)
    assertPrefix(fake.requests[index - 1], fake.requests[index])
  }
})

test('same-task tool interface edits, discovery errors, recovery and deletion refresh the active tools', async t => {
  const cwd = await workspace(t)
  const fake = await fakeProvider(t, isolation.root)
  const directory = path.join(cwd, '.kinex/tools')
  await mkdir(directory, { recursive: true })
  const file = '.kinex/tools/changing.ts'
  await writeFile(path.join(cwd, file), `export default {description:'Original interface',execute:async()=>({title:'old',output:'old'})}`)
  const updated = `import { z } from ${JSON.stringify(import.meta.resolve('zod'))}; export default {
    description:'Updated interface',parameters:z.object({value:z.string()}),
    execute:async(args)=>({title:'new',output:'UPDATED:'+args.value})
  }`
  const app = await createApplication({ cwd, model: 'fake/test', mode: 'auto' })
  t.after(() => app.dispose())
  await bind(app)
  fake.steps.push(
    { tool: 'write', args: { path: file, content: updated } },
    { tool: 'changing', args: { value: 'FIRST' } },
    { tool: 'write', args: { path: file, content: `throw new Error('BROKEN_TOOL_DISCOVERY')` } },
    { tool: 'write', args: { path: file, content: updated } },
    { tool: 'changing', args: { value: 'RECOVERED' } },
    { tool: 'bash', args: { command: 'rm .kinex/tools/changing.ts' } },
    { text: 'done' },
  )
  await app.host.session.prompt('update, break, repair and remove a tool')
  assert.equal(fake.requests.length, 7)
  const declaration = index => fake.requests[index].tools.find(tool => tool.function.name === 'changing')?.function
  assert.equal(declaration(0).description, 'Original interface')
  assert.equal(declaration(1).description, 'Updated interface')
  assert.equal(declaration(1).parameters.properties.value.type, 'string')
  assert.match(JSON.stringify(fake.requests[2].messages.at(-1)), /UPDATED:FIRST/)
  assert.equal(declaration(3), undefined)
  assert.match(JSON.stringify(fake.requests[3].messages.at(-1)), /BROKEN_TOOL_DISCOVERY/)
  assert.deepEqual(declaration(4), declaration(1))
  assert.match(JSON.stringify(fake.requests[4].messages.at(-1)), /problems:\\n\(none\)/)
  assert.match(JSON.stringify(fake.requests[5].messages.at(-1)), /UPDATED:RECOVERED/)
  assert.equal(declaration(6), undefined)
})

test('a batch publishes new tools and skills after all results, and skill edits refresh the body only', async t => {
  const cwd = await workspace(t)
  const fake = await fakeProvider(t, isolation.root)
  const app = await createApplication({ cwd, model: 'fake/test', mode: 'auto' })
  t.after(() => app.dispose())
  await bind(app)
  const skillFile = '.kinex/skills/batch-skill/SKILL.md'
  const skill = '---\nname: batch-skill\ndescription: Batch skill\n---\nSKILL_BODY_V1'
  fake.steps.push(
    { tools: [
      { name: 'write', args: { path: skillFile, content: skill } },
      { name: 'write', args: { path: '.kinex/tools/batch_tool.ts', content: `export default {description:'Batch tool',execute:async()=>({title:'batch',output:'BATCH_OK'})}` } },
    ] },
    { tool: 'batch_tool' },
    { tool: 'skill', args: { name: 'batch-skill' } },
    { tool: 'write', args: { path: skillFile, content: skill.replace('V1', 'V2') } },
    { tool: 'skill', args: { name: 'batch-skill' } },
    { text: 'done' },
  )
  await app.host.session.prompt('create tools and skills in a batch')
  assert.equal(fake.requests.length, 6)
  assert.ok(!fake.requests[0].tools.some(tool => tool.function.name === 'batch_tool'))
  const next = fake.requests[1]
  assert.ok(next.tools.some(tool => tool.function.name === 'batch_tool'))
  const callIndex = next.messages.findLastIndex(message => message.tool_calls?.length === 2)
  const calls = next.messages[callIndex].tool_calls
  const results = next.messages.slice(callIndex + 1, callIndex + 3)
  assert.deepEqual(results.map(result => result.tool_call_id).sort(), calls.map(call => call.id).sort())
  assert.ok(results.every(result => result.role === 'tool'))
  assert.match(JSON.stringify(next.messages[callIndex + 3]), /<kinex_context>[\s\S]*batch-skill/)
  assert.match(JSON.stringify(fake.requests[2].messages.at(-1)), /BATCH_OK/)
  assert.match(JSON.stringify(fake.requests[3].messages.at(-1)), /SKILL_BODY_V1/)
  assert.match(JSON.stringify(fake.requests[5].messages.at(-1)), /SKILL_BODY_V2/)
  for (const request of fake.requests.slice(2)) assert.deepEqual(request.tools, next.tools)
  const contexts = app.host.session.sessionManager.getBranch().filter(entry => entry.type === 'custom_message' && entry.customType === 'kinex-context')
  assert.equal(contexts.length, 2)
})
