import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isolate, fakeProvider, workspace, bind, seed } from './helpers.mjs'
const isolation = await isolate()
const { PythonSource } = await import('../dist/integration/duplex/source.js')
after(isolation.cleanup)
const { createApplication } = await import('../dist/application.js')

async function setup(t, judge, {mode='auto', api, duplex=true, cwd}={}) {
  cwd ??= await workspace(t)
  const fake = await fakeProvider(t, isolation.root, api)
  const app = await createApplication({ cwd, model:'fake/test', mode, duplex, judge })
  t.after(() => app.dispose())
  await seed(app.owner.runtime)
  await bind(app)
  return {runtime:app.owner.runtime, session:app.host.session, fake, file:name => path.join(cwd,name)}
}

function streaming(python, wait) {
  return {stream:async send => {
    const args = JSON.stringify({python})
    const prefix = args.slice(0,-2)
    send({role:'assistant',tool_calls:[{index:0,id:'live_1',type:'function',function:{name:'exec',arguments:prefix}}]})
    await wait()
    send({tool_calls:[{index:0,function:{arguments:'"}'}}]})
    send({}, 'tool_calls')
  }}
}
async function exists(name) {
  for(let i=0; i<250; i++) {
    if (await stat(name).catch(()=>false)) return true
    await delay(15)
  }
  return false
}

test('only stable decoded characters are emitted across JSON fragments', () => {
  const python = 'await f("a\\b", "苹果🍎")\n'
  const decoder = new PythonSource()
  for (const c of JSON.stringify({python}).replace('苹','\\u82f9')) {
    decoder.push(c)
    assert.ok(python.startsWith(decoder.source))
  }
  assert.ok(decoder.matches({python}))
  assert.ok(!decoder.matches({python:python+'1'}))
  decoder.push(', "file":"script.py"}')
  assert.equal(decoder.invalid,true)
})

test('Pi starts Python before closing the tool JSON and joins exactly once', {timeout:16000}, async t => {
  const {session, fake, file} = await setup(t)
  let early = false
  fake.steps.push(streaming('with open("log","a") as f:\n    f.write("1")\nx = 41\nfinish(x)\n', async () => {
    early = await exists(file('log'))
  }), {tool:'exec', args:{python:'finish(x+1)'}})
  await session.prompt('count')
  assert.equal(early,true)
  assert.equal(await readFile(file('log'),'utf8'),'1')
  assert.equal(fake.requests.length,3)
  assert.match(JSON.stringify(fake.requests[2].messages.at(-1)), /42/)
})

test('interrupt during unfinished tool call, preserve only location and one user message', {timeout:16000}, async t => {
  const {session, fake, file} = await setup(t, async () => 'FINISH_CURRENT')
  const release = Promise.withResolvers()
  t.after(release.resolve)
  fake.steps.push(streaming('print("hidden")\nopen("running","w").close()\nawait asyncio.sleep(.4)\nopen("old","w").close()\n', () => release.promise))
  const work = session.prompt('pick')
  assert.ok(await exists(file('running')))
  await session.prompt('use the plate', {streamingBehavior:'steer'})
  await work
  const messages = fake.requests[1].messages
  const result = messages.find(m => m.tool_call_id === 'live_1')
  assert.equal(result.content, 'interrupted after line 3')
  assert.equal(messages.filter(m => m.role === 'user' && m.content[0]?.text === 'use the plate').length, 1)
  assert.equal(messages.at(-1).role,'user')
  await assert.rejects(stat(file('old')), {code:'ENOENT'})
})

test('explicit stop during the tool pauses without invoking the judge', {timeout:16000}, async t => {
  let decisions = 0
  const {session, fake, file} = await setup(t, async () => { decisions++; return 'CONTINUE' })
  fake.steps.push({tool:'exec', args:{python:'open("live","w").close()\nawait asyncio.sleep(30)'}})
  const work = session.prompt('start')
  assert.ok(await exists(file('live')))
  await session.prompt('停！', {streamingBehavior:'steer'})
  await work
  assert.equal(decisions,0)
  assert.equal(fake.requests.length,1)
  assert.equal(session.messages.find(m => m.role === 'toolResult').content[0].text,'interrupted at line 2')
})

test('a local monitor freezes execution and its event never becomes a user message', {timeout:16000}, async t => {
  const events = []
  const {session, fake, file} = await setup(t, async snapshot => {
    events.push(snapshot.event)
    await delay(80)
    return events.length === 1 ? 'CONTINUE' : 'INTERRUPT'
  })
  fake.steps.push({tool:'exec', args:{python:`await kinex.notify_change("ok")
print("private")
await kinex.notify_change("object moved")
open("old", "w").close()`}})
  await session.prompt('start')
  assert.deepEqual(events.map(e=>e.text),['ok','object moved'])
  const messages = fake.requests[1].messages
  assert.deepEqual(messages.filter(m=>m.role==='user'),fake.requests[0].messages.filter(m=>m.role==='user'))
  assert.equal(messages.at(-1).content,'interrupted after line 3')
  await assert.rejects(stat(file('old')), {code:'ENOENT'})
})

test('a superseded continue cannot release the old action', {timeout:16000}, async t => {
  const first = Promise.withResolvers()
  const late = Promise.withResolvers()
  const {session, fake, file} = await setup(t, async snapshot => {
    if (snapshot.event.text === 'first') {
      first.resolve()
      return late.promise
    }
    late.resolve('CONTINUE')
    await delay(60)
    return 'INTERRUPT'
  })
  fake.steps.push({tool:'exec', args:{python:'await kinex.notify_change("first")\nopen("old", "w").close()'}})
  const work = session.prompt('pick')
  await first.promise
  await session.prompt('second',{streamingBehavior:'steer'})
  await work
  assert.equal(fake.requests[1].messages.at(-1).role,'user')
  await assert.rejects(stat(file('old')), {code:'ENOENT'})
})

test('approval-required streams cannot dispatch unreviewed code', {timeout:16000}, async t => {
  const {session, fake, file} = await setup(t, undefined, {mode:'ask'})
  fake.steps.push(streaming('open("denied", "w").close()\n', () => delay(100)))
  await session.prompt('try')
  await assert.rejects(stat(file('denied')), {code:'ENOENT'})
})

test('changed streamed arguments fail without replaying any prefix', {timeout:16000}, async t => {
  const {session, fake, file} = await setup(t)
  const python = 'open("log", "a").write("1")\n'
  fake.steps.push({stream:async send => {
    send({role:'assistant',tool_calls:[{index:0,id:'live_2',type:'function',function:{name:'exec',arguments:JSON.stringify({python}).slice(0,-2)}}]})
    await exists(file('log'))
    send({tool_calls:[{index:0,function:{arguments:'", "args": {"override":true}}'}}]})
    send({},'tool_calls')
  }})
  await session.prompt('count')
  assert.equal(await readFile(file('log'),'utf8'),'1')
  assert.match(fake.requests[1].messages.at(-1).content, /Invalid streamed arguments/)
})

test('Luna sends one bounded choice with the supplied image and rejects low confidence', async t => {
  const { luna } = await import('../dist/integration/duplex/decision.js')
  const key = process.env.OPENAI_API_KEY
  t.after(() => { if (key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = key })
  process.env.OPENAI_API_KEY = 'fake'
  let confidence = .95
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'https://api.openai.com/v1/decisions')
    const body = JSON.parse(opts.body)
    assert.equal(body.model,'gpt-6-luna')
    assert.equal(body.questions.length,1)
    assert.equal(body.input[0].content[1].image_url,'data:image/png;base64,ZmFrZQ==')
    return Response.json({answers:[{name:'execution',type:'choice',choice:'FINISH_CURRENT',confidence}]})
  })
  const snapshot = {task:'pick',source:'await grip()',line:1,event:{type:'environment',text:'moved',image:{mimeType:'image/png',data:'ZmFrZQ=='}}}
  assert.equal(await luna(snapshot,AbortSignal.timeout(500)), 'FINISH_CURRENT')
  confidence = .5
  assert.equal(await luna(snapshot,AbortSignal.timeout(500)), 'INTERRUPT')
})

test('a stop reaches an independent device host while the program is blocked', {timeout:16000}, async t => {
  const {runtime, session, fake, file} = await setup(t)
  await (await runtime.devices.load('sensor')).ready
  fake.steps.push({tool:'exec',args:{python:'import time\nopen("busy","w").close()\ntime.sleep(30)'}})
  const work = session.prompt('start')
  assert.ok(await exists(file('busy')))
  const start = performance.now()
  await session.prompt('立即停下', {streamingBehavior:'steer'})
  const events = file('.kinex/devices/sensor/events.jsonl')
  let sent = false
  while (performance.now()-start < 900) {
    if (/"action":\s*"stop"/.test(await readFile(events,'utf8'))) { sent = true; break }
    await delay(10)
  }
  const elapsed = performance.now()-start
  await work
  t.diagnostic('First observed stop request at the test device after '+Math.round(elapsed)+' ms')
  if (!sent) t.diagnostic(JSON.stringify({events:(await readFile(events,"utf8")).trim().split("\n").map(e=>JSON.parse(e).action),reply:session.messages.find(m=>m.role==="toolResult")?.content}))
  assert.ok(sent)
  assert.equal(fake.requests.length,1)
  assert.equal(session.messages.find(m => m.role === 'toolResult').content[0].text, 'interrupted')
})

test('existing asyncio.run scripts keep their own event loop', {timeout:16000}, async t => {
  const {session, fake} = await setup(t)
  fake.steps.push(streaming('import asyncio\nfrom kinex import finish\nasync def main():\n    finish("legacy")\nasyncio.run(main())\n', () => delay(50)))
  await session.prompt('legacy test')
  assert.match(fake.requests[1].messages.at(-1).content, /"result": "legacy"/)
})

test('Responses API preserves the interrupted call ID and the received prefix', {timeout:16000}, async t => {
  const {session, fake, file} = await setup(t,async () => 'INTERRUPT',{api:'openai-responses'})
  const python = 'open("running","w").close()\nawait asyncio.sleep(30)\n'
  const reply = (res, data) => res.write('data: '+JSON.stringify(data)+'\n\n')
  fake.steps.push({stream:async (_,res) => {
    reply(res,{type:'response.created',response:{id:'resp_1',status:'in_progress',output:[]}})
    reply(res,{type:'response.output_item.added',output_index:0,item:{
      id:'fc_1',call_id:'call_1',type:'function_call',name:'exec',arguments:'',status:'in_progress'}})
    reply(res,{type:'response.function_call_arguments.delta',output_index:0,delta:JSON.stringify({python}).slice(0,-2)})
    await new Promise(resolve => res.once('close',resolve))
  }},{stream:async (_,res) => {
    reply(res,{type:'response.created',response:{id:'resp_2',status:'in_progress',output:[]}})
    reply(res,{type:'response.completed',response:{id:'resp_2',status:'completed',output:[],
      usage:{input_tokens:100,output_tokens:0,total_tokens:100}}})
    res.end()
  }})
  const work = session.prompt('go')
  assert.ok(await exists(file('running')))
  await session.prompt('change target',{streamingBehavior:'steer'})
  await work
  const input = fake.requests[1].input
  const call = input.find(item=>item.type==='function_call')
  assert.equal(call.call_id,'call_1')
  assert.equal(JSON.parse(call.arguments).python,python)
  const result = input.find(item=>item.type==='function_call_output')
  assert.equal(result.call_id,call.call_id)
  assert.equal(result.output,'interrupted at line 2')
})

test('a stop before the first tool call aborts generation without a synthetic exec', {timeout:16000}, async t => {
  const {session, fake} = await setup(t)
  const started = Promise.withResolvers()
  fake.steps.push({stream:async (send,res) => {
    send({role:'assistant',content:'Planning'})
    started.resolve()
    await new Promise(resolve => res.once('close',resolve))
  }})
  const work = session.prompt('start')
  await started.promise
  await session.prompt('stop now', {streamingBehavior:'steer'})
  await work
  assert.equal(fake.requests.length, 1)
  assert.ok(!session.messages.some(m => m.role === 'toolResult'))
})

test('stop failures are surfaced instead of reporting an ordinary interruption', {timeout:16000}, async t => {
  const {runtime, session, fake, file} = await setup(t)
  const {protocolDevice} = await import('../packages/core/test/fixtures/protocol.mjs')
  await protocolDevice(runtime,file('.'),'stuck',{loaded:true,handler:`def dispatch(action, args, cancelled):
    if action == "stop":
        raise RuntimeError("refused stop")
    return {"ready": True}`})
  fake.steps.push({tool:'exec',args:{python:'open("busy","w").close()\nawait asyncio.sleep(30)'}})
  const work = session.prompt('start')
  assert.ok(await exists(file('busy')))
  await session.prompt('停下', {streamingBehavior:'steer'})
  await work
  const result = session.messages.find(m => m.role === 'toolResult')
  assert.match(result.content[0].text, /STOP FAILED.*refused stop/)
  assert.equal(fake.requests.length,1)
})

test('Duplex starts exec early and adds only one system prompt paragraph', {timeout:30000}, async t => {
  const scripts = [
    'values = []\nawait asyncio.sleep(0)\nvalues.append(41)\nopen("started","w").close()\nvalues.pop() + 1\n# trailing comment\n',
    'await asyncio.sleep(0, result=[len(values), lib is kinex.lib, device is kinex.device, world is kinex.world])',
    'print("done")\n123\nx = 4',
    'finish(x)\nraise RuntimeError("unreachable")',
  ]
  const cwd = await workspace(t)
  const requests = []
  for (const duplex of [false,true]) {
    const {session, fake, file} = await setup(t,undefined,{duplex,cwd})
    let early = false
    fake.steps.push(streaming(scripts[0], async () => {
      if (duplex) early = await exists(file('started'))
      else {
        await delay(250)
        early = !!await stat(file('started')).catch(()=>false)
      }
    }), ...scripts.slice(1).map(python=>({tool:'exec',args:{python}})))
    await session.prompt('inspect')
    assert.equal(early,duplex)
    await unlink(file('started'))
    requests.push(fake.requests.map(({messages,tools})=>({messages,tools})))
    const results = session.messages.filter(m=>m.role==='toolResult').map(m=>JSON.parse(m.content[0].text))
    assert.deepEqual(results,[
      {output:'',result:42},
      {output:'',result:[0,true,true,true]},
      {output:'done\n',result:null},
      {output:'',result:4},
    ])
  }
  const description = requests[0][0].tools.find(t=>t.function.name==='exec').function.description
  assert.match(description, /top-level await/)
  assert.doesNotMatch(description, /notify_change|Duplex/)
  const guidance = (await readFile(new URL('../src/integration/duplex/instructions.txt', import.meta.url), 'utf8')).trim()
  assert.match(guidance, /Duplex is enabled.*stream.*interrupted/)
  assert.doesNotMatch(guidance, /notify_change|fast (loop|judge)|\n/i)
  for (const {messages} of requests[1]) {
    const system = messages.find(m=>m.role==='system')
    assert.ok(system.content.includes(guidance))
    system.content = system.content.replace('\n\n' + guidance, '')
  }
  assert.deepEqual(requests[1], requests[0])
})
