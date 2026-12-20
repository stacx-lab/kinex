import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isolate, fakeProvider, workspace, bind, seed } from './helpers.mjs'
const isolation = await isolate()
const { PythonSource } = await import('../dist/integration/duplex/source.js')
after(isolation.cleanup)
const { createApplication } = await import('../dist/application.js')

async function setup(t, judge, {mode='auto', api, duplex=true, cwd, model}={}) {
  cwd ??= await workspace(t)
  const fake = await fakeProvider(t, isolation.root, api, model)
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
  const described = new PythonSource()
  for (const c of JSON.stringify({python, description:'pick "a": now'})) described.push(c)
  assert.ok(!described.invalid && described.matches({python, description:'pick "a": now'}))
  const timed = new PythonSource()
  timed.push('{"timeout_s": 60, ' + JSON.stringify({python}).slice(1,-1) + ', "description": "x", "timeout_s": 5}')
  assert.ok(!timed.invalid && timed.source === python && timed.matches({python, description:'x', timeout_s:5}))
  const extra = new PythonSource()
  extra.push(JSON.stringify({python}).slice(0,-1) + ', "description": "x", "args": {}}')
  assert.equal(extra.invalid,true)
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

test('interrupt during unfinished tool call, preserve location, trigger and one user message', {timeout:16000}, async t => {
  const {session, fake, file} = await setup(t, async () => 'INTERRUPT_EXEC')
  const release = Promise.withResolvers()
  t.after(release.resolve)
  fake.steps.push(streaming('print("hidden")\nopen("running","w").close()\nawait asyncio.sleep(30)\nopen("old","w").close()\n', () => release.promise))
  const work = session.prompt('pick')
  assert.ok(await exists(file('running')))
  await session.prompt('use the plate', {streamingBehavior:'steer'})
  await work
  const messages = fake.requests[1].messages
  const result = messages.find(m => m.tool_call_id === 'live_1')
  assert.equal(result.content, 'interrupted at line 3')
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

test('generation alone can stop before any tool is admitted', {timeout:16000}, async t => {
  const seen = []
  const {session, fake} = await setup(t, async snapshot => {
    seen.push(snapshot)
    return 'INTERRUPT_GENERATION'
  })
  const started = Promise.withResolvers()
  fake.steps.push({stream:async (send,res) => {
    send({role:'assistant',content:'Planning'})
    started.resolve()
    await new Promise(resolve => res.once('close',resolve))
  }})
  const work = session.prompt('pick')
  await started.promise
  await session.prompt('change target',{streamingBehavior:'steer'})
  await work
  assert.equal(seen.length,1)
  assert.ok(seen[0].generating && !seen[0].executing)
  assert.equal(fake.requests.length,2)
  assert.equal(fake.requests[1].messages.at(-1).role,'user')
  assert.ok(!session.messages.some(m => m.role === 'toolResult'))
})

test('generation cut drains complete Python without sealing a partial line or suite', {timeout:16000}, async t => {
  const {session, fake, file} = await setup(t, async () => 'INTERRUPT_GENERATION')
  const release = Promise.withResolvers()
  t.after(release.resolve)
  const python = 'open("running","w").close()\nawait asyncio.sleep(.3)\nx = 40\nx + 2\nif True:\n    open("bad","w").close()\n    print('
  fake.steps.push(streaming(python, () => release.promise))
  const work = session.prompt('pick')
  assert.ok(await exists(file('running')))
  await session.prompt('finish the submitted code',{streamingBehavior:'steer'})
  await work
  const result = fake.requests[1].messages.find(m=>m.tool_call_id==='live_1')
  assert.deepEqual(JSON.parse(result.content), {generation:'interrupted',executedThroughLine:4,output:'',result:42})
  await assert.rejects(stat(file('bad')), {code:'ENOENT'})
})

test('camera interruption stops generation and excludes late tokens from the call', {timeout:16000}, async t => {
  const release = Promise.withResolvers()
  const {session, fake, file, runtime} = await setup(t, async () => {
    release.resolve()
    return 'INTERRUPT_EXEC'
  })
  const ready = captureCamera(t,runtime)
  const before = 'open("running","w").close()\nawait asyncio.sleep(30)\n'
  const after = 'open("forbidden","w").close()\n'
  fake.steps.push({stream:async send => {
    send({role:'assistant',tool_calls:[{index:0,id:'live_2',type:'function',function:{name:'exec',arguments:JSON.stringify({python:before}).slice(0,-2)}}]})
    await release.promise
    await delay(200)
    send({tool_calls:[{index:0,function:{arguments:JSON.stringify(after).slice(1)+'}'}}]})
    send({},'tool_calls')
  }})
  const work = session.prompt('start')
  assert.ok(await exists(file('running')))
  const send = await ready
  await send({wrist:'initial'})
  send({wrist:'moved'})
  await work
  const messages = fake.requests[1].messages
  const call = messages.find(m=>m.tool_calls)?.tool_calls[0]
  assert.equal(JSON.parse(call.function.arguments).python,before)
  assert.equal(messages.find(m=>m.tool_call_id==='live_2').content,'interrupted at line 2')
  await assert.rejects(stat(file('forbidden')),{code:'ENOENT'})
})

// The frames in the camera update Duplex adds after a visual interruption, by camera: { name: base64 }.
function frames(message) {
  assert.equal(message.role,'user')
  assert.match(message.content[0].text,/^Duplex camera update: .* The current frames follow\.$/)
  const parts = message.content.slice(1)
  const images = parts.filter(p=>p.type==='image_url').map(p=>p.image_url.url.replace('data:image/jpeg;base64,',''))
  return Object.fromEntries(parts.filter(p=>p.type==='text').map((p,i)=>[p.text,images[i]]))
}

function captureCamera(t, runtime) {
  const ready = Promise.withResolvers()
  t.mock.method(runtime.devices,'observeCameras',async (send, signal) => {
    ready.resolve(send)
    await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}))
  })
  return ready.promise
}

test('visual interruption while generating starts a new turn with the frames and no manufactured tool result', {timeout:16000}, async t => {
  const seen = []
  const {session, fake, runtime} = await setup(t, async snapshot => {
    seen.push(snapshot)
    return 'INTERRUPT_GENERATION'
  })
  const ready = captureCamera(t,runtime)
  const started = Promise.withResolvers()
  fake.steps.push({stream:async (send,res) => {
    send({role:'assistant',content:'Planning'})
    started.resolve()
    await new Promise(resolve => res.once('close',resolve))
  }})
  const work = session.prompt('pick')
  await started.promise
  const send = await ready
  await send({cam:'first'})
  await send({cam:'changed'})
  await work
  assert.equal(seen.length,1)
  assert.ok(seen[0].generating && !seen[0].executing)
  assert.equal(fake.requests.length,2)
  const messages = fake.requests[1].messages
  assert.match(JSON.stringify(messages.at(-2)),/Generation interrupted before execution\./)
  assert.deepEqual(frames(messages.at(-1)),{cam:'changed'})
  assert.deepEqual(messages.filter(m=>m.role==='user').slice(0,-1),fake.requests[0].messages.filter(m=>m.role==='user'))
  assert.ok(!session.messages.some(m => m.role === 'toolResult'))
  assert.equal(runtime.devices.observeCameras.mock.calls.length,1)
  assert.ok(runtime.devices.observeCameras.mock.calls[0].arguments[1].aborted)
})

test('one monitor spans execs, rejects a late interrupt and resets on the next prompt', {timeout:16000}, async t => {
  const seen = []
  const late = Promise.withResolvers()
  const {session, fake, runtime, file} = await setup(t, async ({previous,current},signal) => {
    seen.push([previous.cam,current.cam,signal])
    if (seen.length === 1) return late.promise
    return 'INTERRUPT_EXEC'
  })
  const ready = captureCamera(t,runtime)
  fake.steps.push({tool:'exec',args:{python:'open("first","w").close()\nawait asyncio.sleep(.4)'}},
    {tool:'exec',args:{python:'open("second","w").close()\nawait asyncio.sleep(30)'}})
  const work = session.prompt('pick')
  const send = await ready
  assert.ok(await exists(file('first')))
  await send({cam:'A'})
  const checking = send({cam:'B'})
  assert.ok(await exists(file('second')))
  assert.equal(seen[0][2].aborted,false)
  late.resolve('INTERRUPT_EXEC')
  await checking
  await send({cam:'C'})
  await work
  assert.equal(runtime.devices.observeCameras.mock.calls.length,1)
  // The late decision about the first exec added nothing; the second's frames follow its result.
  assert.equal(fake.requests[2].messages.at(-2).content,'interrupted at line 2')
  assert.deepEqual(frames(fake.requests[2].messages.at(-1)),{cam:'C'})
  assert.equal(fake.requests[2].messages.filter(m=>JSON.stringify(m).includes('Duplex camera update')).length,1)
  fake.steps.push({tool:'exec',args:{python:'open("third","w").close()\nawait asyncio.sleep(30)'}})
  const next = session.prompt('place')
  assert.ok(await exists(file('third')))
  const calls = runtime.devices.observeCameras.mock.calls
  assert.equal(calls.length,2)
  await calls[1].arguments[0]({cam:'D'})
  await calls[1].arguments[0]({cam:'E'})
  await next
  assert.deepEqual(seen.map(([a,b])=>[a,b]),[['A','B'],['B','C'],['D','E']])
})

for (const fail of [false, true]) {
  test('overlap inference with device cleanup, then ' + (fail ? 'discard on failure' : 'resume execution'), {timeout:16000}, async t => {
    const { DuplexSession } = await import('../dist/integration/duplex/session.js')
    const {session, fake, file, runtime} = await setup(t, async () => 'INTERRUPT_EXEC')
    const ready = captureCamera(t,runtime)
    const release = Promise.withResolvers()
    const requested = Promise.withResolvers()
    const open = DuplexSession.prototype.open
    t.mock.method(DuplexSession.prototype, 'open', function (...args) {
      const run = open.apply(this,args)
      run.result = run.result.then(async result => {
        await release.promise
        return fail ? {title:'exec',isError:true,output:'device stop failed'} : result
      })
      return run
    }, {times:1})
    fake.steps.push({tool:'exec',args:{python:'open("running","w").close()\nawait asyncio.sleep(30)'}},
      streaming('open("next","w").close()\n', async () => requested.resolve()))
    const work = session.prompt('start')
    try {
      const send = await ready
      assert.ok(await exists(file('running')))
      await send({cam:'initial'})
      await send({cam:'moved'})
      await Promise.race([requested.promise,delay(3000,undefined,{ref:false})])
      assert.equal(fake.requests[1]?.messages.at(-2).content,'interrupted at line 2')
      assert.deepEqual(frames(fake.requests[1].messages.at(-1)),{cam:'moved'})
      await delay(50)
      await assert.rejects(stat(file('next')), {code:'ENOENT'})
    } finally {
      release.resolve()
      await work
    }
    if (fail) {
      assert.match(session.messages.at(-1).errorMessage, /device stop failed/)
      await assert.rejects(stat(file('next')), {code:'ENOENT'})
    } else await stat(file('next'))
  })
}

test('camera checks do not freeze, overlap or apply to a later block, and only the interrupting frames reach the model', {timeout:16000}, async t => {
  const seen = []
  const late = Promise.withResolvers()
  const {session, fake, file, runtime} = await setup(t, async snapshot => {
    seen.push(snapshot)
    if (seen.length===1) return late.promise
    return 'INTERRUPT_EXEC'
  })
  const ready = captureCamera(t,runtime)
  fake.steps.push({tool:'exec',args:{python:'open("running","w").close()\nawait asyncio.sleep(.4)\nopen("next","w").close()\nawait asyncio.sleep(30)'}})
  const task = 'pick the bowl' + ' '.repeat(2300) + 'use the new plate'
  const work = session.prompt(task)
  const send = await ready
  assert.ok(await exists(file('running')))
  await send({wrist:'initial'})
  send({wrist:'one'})
  send({wrist:'skipped'})
  assert.ok(await exists(file('next')))
  late.resolve('INTERRUPT_EXEC')
  await delay(50)
  send({wrist:'two'})
  await work
  assert.equal(seen.length,2)
  assert.equal(seen[1].task.length,2000)
  assert.ok(seen[1].task.startsWith('pick the bowl'))
  assert.ok(seen[1].task.endsWith('use the new plate'))
  assert.equal(seen[1].previous.wrist,'one')
  assert.equal(seen[1].current.wrist,'two')
  assert.ok(!seen[1].generating && seen[1].executing)
  const messages = fake.requests[1].messages
  assert.deepEqual(messages.filter(m=>m.role==='user').slice(0,-1), fake.requests[0].messages.filter(m=>m.role==='user'))
  assert.equal(messages.at(-2).content,'interrupted at line 4')
  assert.deepEqual(frames(messages.at(-1)),{wrist:'two'})
})

test('a camera decision holds for every pass of the loop block it judged', {timeout:16000}, async t => {
  const {session, fake, file, runtime} = await setup(t, async () => {
    await delay(300)
    return 'INTERRUPT_EXEC'
  })
  const ready = captureCamera(t,runtime)
  fake.steps.push({tool:'exec',args:{python:'open("running","w").close()\nfor i in range(10**6):\n    await asyncio.sleep(.01)\n    await asyncio.sleep(.01)\n'}})
  const work = session.prompt('start')
  const send = await ready
  assert.ok(await exists(file('running')))
  await send({cam:'before'})
  await send({cam:'after'})
  await work
  assert.match(fake.requests[1].messages.at(-2).content,/^interrupted at line [34]$/)
  assert.deepEqual(frames(fake.requests[1].messages.at(-1)),{cam:'after'})
})

test('a camera decision that comes after its reply ended adds the frames after that reply\'s result', {timeout:16000}, async t => {
  const release = Promise.withResolvers()
  const {session, fake, runtime, file} = await setup(t, async () => {
    release.resolve()
    await delay(150)
    return 'INTERRUPT_GENERATION'
  })
  const ready = captureCamera(t,runtime)
  const started = Promise.withResolvers()
  const python = 'await asyncio.sleep(.5)\nopen("ran","w").close()\n'
  fake.steps.push({stream:async send => {
    send({role:'assistant',content:'Planning'})
    started.resolve()
    await release.promise
    send({tool_calls:[{index:0,id:'call_1',type:'function',function:{name:'exec',arguments:JSON.stringify({python})}}]})
    send({},'tool_calls')
  }}, {text:'Looking again'})
  const work = session.prompt('pick')
  await started.promise
  const send = await ready
  await send({cam:'before'})
  await send({cam:'after'})
  await work
  assert.ok(await exists(file('ran')))
  const messages = fake.requests[1].messages
  assert.equal(messages.at(-2).role,'tool')
  assert.doesNotMatch(messages.at(-2).content,/interrupted/)
  assert.deepEqual(frames(messages.at(-1)),{cam:'after'})
})

test('a main model without image input gets the camera update without frames', {timeout:16000}, async t => {
  const {session, fake, runtime, file} = await setup(t, async () => 'INTERRUPT_EXEC', {model:{input:['text']}})
  const ready = captureCamera(t,runtime)
  fake.steps.push({tool:'exec',args:{python:'open("running","w").close()\nawait asyncio.sleep(30)'}})
  const work = session.prompt('pick')
  const send = await ready
  assert.ok(await exists(file('running')))
  await send({cam:'before'})
  await send({cam:'after'})
  await work
  assert.equal(fake.requests[1].messages.at(-2).content,'interrupted at line 2')
  assert.deepEqual(fake.requests[1].messages.at(-1).content,[{type:'text',text:'Duplex camera update: the view changed unexpectedly while you were working.'}])
})

test('a trailing description and a later tool call leave the streamed exec running', {timeout:16000}, async t => {
  const {session, fake, file} = await setup(t)
  const python = 'open("first","w").close()\nawait asyncio.sleep(.3)\nfinish(7)'
  fake.steps.push({stream:async send => {
    send({role:'assistant',tool_calls:[{index:0,id:'live_3',type:'function',function:{name:'exec',arguments:JSON.stringify({python}).slice(0,-2)}}]})
    await exists(file('first'))
    send({tool_calls:[{index:0,function:{arguments:'", "description": "pick"}'}}]})
    send({tool_calls:[{index:1,id:'live_4',type:'function',function:{name:'exec',arguments:'{"python": "open(\\"second\\",\\"w\\").close()"}'}}]})
    send({}, 'tool_calls')
  }})
  await session.prompt('pick')
  const messages = fake.requests[1].messages
  assert.deepEqual(messages.find(m=>m.tool_calls).tool_calls.map(c=>c.id),['live_3'])
  assert.deepEqual(JSON.parse(messages.find(m=>m.tool_calls).tool_calls[0].function.arguments),{python,description:'pick'})
  assert.deepEqual(JSON.parse(messages.find(m=>m.tool_call_id==='live_3').content),{output:'',result:7})
  await assert.rejects(stat(file('second')),{code:'ENOENT'})
})

test('a timeout_s after the streamed source moves the running call deadline', {timeout:16000}, async t => {
  const {session, fake, file} = await setup(t)
  const python = 'open("running","w").close()\nawait asyncio.sleep(30)\n'
  fake.steps.push({stream:async send => {
    send({role:'assistant',tool_calls:[{index:0,id:'live_5',type:'function',function:{name:'exec',arguments:JSON.stringify({python}).slice(0,-2)}}]})
    await exists(file('running'))
    send({tool_calls:[{index:0,function:{arguments:'", "timeout_s": 0.5}'}}]})
    send({}, 'tool_calls')
  }})
  const started = performance.now()
  await session.prompt('wait')
  assert.ok(performance.now() - started < 8000)
  assert.match(fake.requests[1].messages.find(m=>m.tool_call_id==='live_5').content,/exec timed out/)
})

test('each submitted frame becomes the reference even after a failed comparison', {timeout:16000}, async t => {
  const pairs = []
  const {session, fake, file, runtime} = await setup(t, async ({previous, current}) => {
    pairs.push([previous?.cam, current.cam])
    if (current.cam === 2) throw new Error('camera judge unavailable')
    return current.cam === 4 ? 'INTERRUPT_EXEC' : 'CONTINUE'
  })
  const ready = captureCamera(t,runtime)
  fake.steps.push({tool:'exec',args:{python:'open("running","w").close()\nawait asyncio.sleep(30)'}})
  const work = session.prompt('start')
  const send = await ready
  assert.ok(await exists(file('running')))
  for (const cam of [1,2,3,4]) await send({cam})
  await work
  assert.deepEqual(pairs, [[1,2],[2,3],[3,4]])
})

test('user input supersedes a camera decision and can keep both streams running', {timeout:16000}, async t => {
  const late = Promise.withResolvers()
  const started = Promise.withResolvers()
  const {session, fake, file, runtime} = await setup(t, async snapshot => {
    if (!snapshot.user) { started.resolve(); return late.promise }
    late.resolve('INTERRUPT_EXEC')
    return 'CONTINUE'
  })
  const ready = captureCamera(t,runtime)
  fake.steps.push(streaming('open("running","w").close()\nawait asyncio.sleep(.4)\n42\n', () => delay(900)))
  const work = session.prompt('pick')
  const send = await ready
  assert.ok(await exists(file('running')))
  await send({wrist:'initial'})
  send({wrist:'one'})
  await started.promise
  await session.prompt('keep going',{streamingBehavior:'steer'})
  await work
  assert.equal(JSON.parse(fake.requests[1].messages.find(m=>m.tool_call_id==='live_1').content).result,42)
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

test('a regular Pi vision model judges frames without tools or main-model history', {timeout:16000}, async t => {
  const cwd = await workspace(t)
  const fake = await fakeProvider(t, isolation.root)
  const catalog = path.join(isolation.root,'config/agent/models.json')
  const models = JSON.parse(await readFile(catalog,'utf8'))
  models.providers.fake.models.push({...models.providers.fake.models[0],id:'vision',name:'Vision'})
  await writeFile(catalog,JSON.stringify(models))
  const app = await createApplication({cwd,model:'fake/test',mode:'auto',duplex:true,duplexModel:'fake/vision'})
  t.after(()=>app.dispose())
  await seed(app.owner.runtime)
  await bind(app)
  const ready = captureCamera(t,app.owner.runtime)
  fake.steps.push({tool:'exec',args:{python:'open("active","w").close()\nawait asyncio.sleep(30)'}},
    {text:'0'}, {text:'2'})
  const work = app.host.session.prompt('pick the bowl')
  const send = await ready
  assert.ok(await exists(path.join(cwd,'active')))
  send({cam:'YQ=='})
  await delay(30)
  assert.equal(fake.requests.length,1)
  for (let i=0;i<120 && fake.requests.length<3;i++) {
    send({cam:fake.requests.length===1 ? 'Yg==' : 'Yw=='})
    await delay(30)
  }
  await work
  assert.deepEqual(fake.requests.map(r=>r.model),['test','vision','vision','test'])
  const req = fake.requests[2]
  assert.equal(req.tools?.length ?? 0,0)
  assert.deepEqual(req.messages.map(m=>m.role),['system','user'])
  assert.doesNotMatch(req.messages[0].content,/INTERRUPT_GENERATION/)
  assert.match(req.messages[0].content,/2 INTERRUPT_EXEC/)
  for (const part of ['change','effect','camera-judge']) {
    const {default: instruction} = await import(`../dist/integration/duplex/${part}.txt.js`)
    assert.ok(req.messages[0].content.includes(instruction.trim()))
  }
  assert.doesNotMatch(req.messages[0].content,/pick the bowl/)
  assert.match(req.messages[1].content[0].text,/^Task: pick the bowl\n/)
  assert.deepEqual(req.messages[1].content.filter(c=>c.type==='image_url').map(c=>c.image_url.url),
    ['data:image/jpeg;base64,Yg==','data:image/jpeg;base64,Yw=='])
  // The main model gets only the frames behind the interruption, after its result.
  assert.equal(fake.requests[3].messages.at(-2).content,'interrupted at line 2')
  assert.deepEqual(frames(fake.requests[3].messages.at(-1)),{cam:'Yw=='})
  assert.doesNotMatch(JSON.stringify(fake.requests[3]),/base64,Y[Qg]==/)
})

test('regular judge handles user input without cameras and rejects unavailable or malformed choices', async t => {
  const { modelJudge } = await import('../dist/integration/duplex/decision.js')
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent')
  const fake = await fakeProvider(t, isolation.root)
  const dir = path.join(isolation.root,'config/agent')
  const runtime = await ModelRuntime.create({authPath:path.join(dir,'auth.json'),modelsPath:path.join(dir,'models.json'),
    modelsStorePath:path.join(dir,'models-cache.json'),allowModelNetwork:false})
  const usage = []
  const judge = modelJudge(runtime,'fake/test',r=>usage.push(r.kind))
  t.after(()=>judge.dispose())
  const state = {task:'pick',source:'',generating:true,executing:true,user:'change destination'}
  const signal = AbortSignal.timeout(5000)
  assert.equal(await judge({...state,user:undefined,previous:{cam:'old'},current:{wrist:'new'}},signal),'CONTINUE')
  assert.equal(fake.requests.length,0)
  fake.steps.push({text:'1'}, {text:'0 0'}, {text:'2'})
  assert.equal(await judge(state,signal),'INTERRUPT_GENERATION')
  assert.equal(await judge(state,signal),'INTERRUPT_EXEC')
  assert.equal(await judge({...state,executing:false},signal),'INTERRUPT_GENERATION')
  assert.deepEqual(usage,['duplex','duplex','duplex'])
})

test('Luna pairs matching cameras, checks changes and evaluates only pending actions', async t => {
  const { luna } = await import('../dist/integration/duplex/decision.js')
  const key = process.env.OPENAI_API_KEY
  t.after(() => { if (key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = key })
  process.env.OPENAI_API_KEY = 'fake'
  const bodies = []
  const change = {type:'predicate',name:'change',probability:.95}
  const effect = {type:'choice',name:'effect',choice:'invalid'}
  let answers = [effect,change]
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'https://api.openai.com/v1/decisions')
    bodies.push(JSON.parse(opts.body))
    return Response.json({answers})
  })
  const snapshot = {task:'pick',source:'done()\nawait grip()\nawait place()',block:[2,2],generating:true,executing:true,
    previous:{cam:'prev',wrist:'old'},current:{cam:'now',wrist:'hand',newCamera:'new'}}
  const check = args=>luna({...snapshot,...args},AbortSignal.timeout(500))
  assert.equal(await check({previous:undefined}),'CONTINUE')
  assert.equal(await check({current:{another:'img'}}),'CONTINUE')
  assert.equal(bodies.length,0)
  assert.equal(await check(), 'INTERRUPT_EXEC')
  assert.equal(bodies.length,1)
  assert.ok(bodies[0].questions[1].choices.every(c => !('decision' in c)))
  assert.equal(bodies[0].model,'gpt-6-luna')
  assert.deepEqual(bodies[0].questions.map(q=>q.type),['predicate','choice'])
  const [state,...views]=bodies[0].input[0].content
  assert.doesNotMatch(state.text,/done\(\)/)
  assert.match(state.text,/await grip\(\)\nawait place\(\)/)
  assert.deepEqual(views.map(c=>c.text??c.image_url),[
    'BEFORE cam','data:image/jpeg;base64,prev','AFTER cam','data:image/jpeg;base64,now',
    'BEFORE wrist','data:image/jpeg;base64,old','AFTER wrist','data:image/jpeg;base64,hand'])
  const prefix = 'x = 0\n'.repeat(900)
  await check({source:prefix+'await pickup()\n'+'pass\n'.repeat(23)+'outside()',block:[901,901]})
  const excerpt = bodies.at(-1).input[0].content[0].text
  assert.match(excerpt,/await pickup/)
  assert.doesNotMatch(excerpt,/x = 0|outside/)
  await check({task:'Monitor the temperature',source:'await collect_samples()',block:[1,1]})
  const monitor = bodies.at(-1)
  assert.deepEqual(monitor.questions,bodies[0].questions)
  assert.equal(monitor.input[0].content[0].text,'Task: Monitor the temperature\nActive and pending Python:\nawait collect_samples()')
  change.probability=.74
  assert.equal(await check(),'CONTINUE')
  change.probability=.75
  for (effect.choice of ['unrelated','handled']) assert.equal(await check(),'CONTINUE')
  effect.choice='replan'
  assert.equal(await check(),'INTERRUPT_GENERATION')
  assert.equal(await check({executing:false,source:'',block:undefined}),'INTERRUPT_GENERATION')
  assert.doesNotMatch(JSON.stringify(bodies.at(-1).questions),/"value":"invalid"/)
  assert.match(bodies.at(-1).input[0].content[0].text,/No active execution/)
  assert.equal(await check({generating:false}),undefined)
  assert.ok(!bodies.at(-1).questions[1].choices.some(c=>c.value==='replan'))
  answers=[change]
  assert.equal(await check(),undefined)
  answers=[effect]
  assert.equal(await check(),undefined)
  answers=[{name:'interruption',type:'choice',choice:'INTERRUPT_GENERATION',confidence:.95}]
  assert.equal(await check({user:'change',executing:false}),'INTERRUPT_GENERATION')
  assert.deepEqual(bodies.at(-1).questions.map(q=>q.choices.map(c=>c.value)),[['CONTINUE','INTERRUPT_GENERATION']])
  assert.ok(bodies.at(-1).questions[0].choices.every(c => !('code' in c)))
  answers[0].confidence=.5
  assert.equal(await check({user:'change'}),'INTERRUPT_EXEC')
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
  const {session, fake, file} = await setup(t,async () => 'INTERRUPT_EXEC',{api:'openai-responses'})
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
  assert.doesNotMatch(description, /Duplex/)
  const guidance = (await readFile(new URL('../src/integration/duplex/instructions.txt', import.meta.url), 'utf8')).trim()
  assert.match(guidance, /Duplex is enabled.*stream.*interrupted/)
  assert.doesNotMatch(guidance, /fast (loop|judge)|\n/i)
  for (const {messages} of requests[1]) {
    const system = messages.find(m=>m.role==='system')
    assert.ok(system.content.includes(guidance))
    system.content = system.content.replace('\n\n' + guidance, '')
  }
  assert.deepEqual(requests[1], requests[0])
})
