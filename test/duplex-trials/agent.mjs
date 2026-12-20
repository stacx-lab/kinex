// One trial (run.sh starts it): a Pi session in TRIAL_DIR/workspace that logs every model, cell, block, control and
// fast-loop decision to TRIAL_DIR/events.jsonl. API keys never reach the log.
import {createApplication} from '../../dist/application.js'
import {DuplexSession} from '../../dist/integration/duplex/session.js'
import {ResponsesSocket} from '../../dist/integration/duplex/socket.js'
import {ExecCell} from '@kinex/core'
import fs from 'node:fs'

const secrets=Object.entries(process.env).filter(([k,v])=>/_API_KEY$/.test(k)&&v).map(([,v])=>v)
const scrub=s=>secrets.reduce((t,k)=>t.replaceAll(k,'[redacted]'),s).replace(/sk-[A-Za-z0-9_-]{14,}/g,'[redacted]')
const out=process.env.TRIAL_DIR
const env=JSON.parse(fs.readFileSync(out+'/scenario.json'))
const now=()=>performance.timeOrigin+performance.now()
const log=(type,fields={})=>fs.appendFileSync(out+'/events.jsonl',scrub(JSON.stringify({type,wall_ms:now(),...fields}))+'\n')

// Duplex internals: cells, blocks, controls and fast-loop decisions. Inert when Duplex is off.
let seq=0,frameNumber=0,active
const ctl=ExecCell.prototype.control
ExecCell.prototype.control=function(command){log('control',{n:this._n,command,block:this.block});return ctl.call(this,command)}
const conn=ExecCell.prototype.connect
ExecCell.prototype.connect=function(send){
  const n=this._n=++seq
  let block=this.block
  Object.defineProperty(this,'block',{configurable:true,get:()=>block,set:v=>{block=v;if(v)log('block',{n,start:v.start,end:v.end})}})
  log('cell',{n})
  return conn.call(this,send)
}
const decide=DuplexSession.prototype.decide
DuplexSession.prototype.decide=async function(user,...rest){
  const run=this.current,cell=run?.cell,block=cell?.block,t=now()
  const a={n:cell?._n,frame:frameNumber,block:block&&[block.start,block.end],executing:!!run&&!run.done,generating:!!this.generation,user}
  active=a
  await decide.call(this,user,...rest)
  const interrupted=!!cell?.interrupted
  const outcome=a.id===undefined?'skipped':run&&run!==this.current?'finished':run?.done&&!interrupted?'finished':
    user===undefined&&cell&&block!==cell.block&&!interrupted?'stale':interrupted?'interrupt_exec':a.choice??'none'
  log('decision',{...a,elapsed:now()-t,outcome})
}
// Steering: what goes over the Responses WebSocket, without deltas or image data.
const sent=ResponsesSocket.prototype.send
ResponsesSocket.prototype.send=function(event){
  const input=event.input
  if(event.type==='response.steer')log('ws_steer',{response:event.previous_response_id,text:input[0].content[0].text,images:input[0].content.filter(c=>c.type==='input_image').length})
  if(event.type==='response.create')log('ws_create',{previous:event.previous_response_id,items:Array.isArray(input)?input.length:0,
    tail:(Array.isArray(input)?input.slice(-3):[]).map(i=>[i.role??i.type,(typeof i.content==='string'?i.content:i.content?.find?.(c=>c.type==='input_text')?.text??'').slice(0,50)])})
  return sent.call(this,event)
}
const received=ResponsesSocket.prototype.receive
ResponsesSocket.prototype.receive=function(event){
  const k=event.type
  if(k==='response.created'||k.startsWith('response.steer')||k==='response.completed'||k==='response.incomplete'||k==='response.failed'||k==='error')
    log('ws_event',{event:k,response:event.response?.id,previous:event.response?.previous_response_id,reason:event.response?.incomplete_details?.reason,steer:event.steer?.id,error:event.error??event.message})
  return received.call(this,event)
}
const reset=ResponsesSocket.prototype.reset
ResponsesSocket.prototype.reset=function(){log('ws_reset',{from:new Error().stack.split('\n').slice(2,4).map(l=>l.trim().replace(/^at /,'').replace(/\(.*\//,'('))});return reset.call(this)}
const originalFetch=globalThis.fetch
let judgeID=0
globalThis.fetch=async (url,opts)=>{
  if(url!=='https://api.openai.com/v1/decisions')return originalFetch(url,opts)
  const id=++judgeID,t=now(),a=active??{}
  a.id=id
  const body=JSON.parse(opts.body)
  log('judge_start',{id,frame:frameNumber,user:a.user,executing:a.executing,generating:a.generating,block:a.block,
    state:body.input[0].content[0].text,questions:body.questions.map(q=>({name:q.name,choices:q.choices?.map(c=>c.value)}))})
  try{
    const r=await originalFetch(url,opts)
    const read=r.json.bind(r)
    r.json=async()=>{
      const data=await read()
      const answers=data?.answers??[]
      const byName=Object.fromEntries(answers.map(x=>[x.name,x]))
      a.choice=byName.interruption?.choice??(byName.change?.probability>=.75?byName.effect?.choice:'no_change')
      log('judge_reply',{id,ms:now()-t,status:r.status,answers})
      return data
    }
    return r
  }catch(e){log('judge_cancel',{id,ms:now()-t,error:String(e).slice(0,120)});throw e}
}

const task=fs.readFileSync(out+'/task.txt','utf8')
delete process.env.TRIAL_DIR
log('start',{model:env.model,task,duplex:env.duplex,steering:!!env.steering,thinking:env.thinking})
const app=await createApplication({cwd:fs.realpathSync(out+'/workspace'),mode:'auto',model:env.model,
  thinkingLevel:env.thinking,duplex:env.duplex,duplexSteer:!!env.steering,report:text=>log('report',{text})})
const s=app.host.session
const observe=app.owner.runtime.devices.observeCameras
app.owner.runtime.devices.observeCameras=(send,signal)=>{
  log('watch')
  signal.addEventListener('abort',()=>log('watch_end'))
  return observe(async frames=>{
    frameNumber++
    // Keep every 4th frame pair on disk for the report; the judge sees all.
    if(frameNumber%4===0)for(const [key,value] of Object.entries(frames))fs.writeFileSync(out+'/frames/'+frameNumber+'-'+key+'.jpg',Buffer.from(value,'base64'))
    log('frame',{i:frameNumber,keys:Object.keys(frames)})
    await send(frames)
  },signal)
}
const dispatch=s.agent.streamFunction
s.agent.streamFunction=function(...args){
  log('main_request',{model:args[0].id,reasoning:args[2]?.reasoning})
  return dispatch.apply(this,args)
}

// A user correction once the simulator reports the trigger (same physical moment in both conditions).
if(env.steer){
  const timer=setInterval(()=>{
    const physics=fs.existsSync(out+'/physics.jsonl')?fs.readFileSync(out+'/physics.jsonl','utf8'):''
    if(!physics.includes('"event":"trigger"'))return
    clearInterval(timer)
    log('steer',{text:env.steer})
    s.prompt(env.steer,{streamingBehavior:'steer'}).catch(e=>log('steer_error',{error:String(e)}))
  },50)
}

let turns=0,first=0
const deadline=setTimeout(()=>{log('deadline');void s.abort()},env.limit*1000)
const unsub=s.subscribe(e=>{
  if(e.type==='message_start'&&e.message.role==='assistant')log('generation',{turn:++turns})
  if(e.type==='message_update'){
    const k=e.assistantMessageEvent?.type
    if(k==='toolcall_delta')log('delta',{turn:turns,delta:e.assistantMessageEvent.delta})
    if(first!==turns&&['text_delta','toolcall_delta','thinking_delta'].includes(k)){first=turns;log('first_delta',{turn:turns,kind:k})}
    if(k==='thinking_start'||k==='thinking_end'||k==='toolcall_start'||k==='text_start')log(k,{turn:turns})
  }
  if(e.type==='message_end'){
    const m=e.message
    if(m.role==='assistant')log('assistant',{turn:turns,reason:m.stopReason,error:m.errorMessage,
      thinking:m.content.filter(c=>c.type==='thinking').map(c=>c.thinking).join('').slice(0,4000),
      content:m.content.filter(c=>['text','toolCall'].includes(c.type)).map(c=>c.type==='text'?c.text:{id:c.id,name:c.name,args:c.arguments}),usage:m.usage})
    if(m.role==='toolResult')log('result',{id:m.toolCallId,name:m.toolName,error:m.isError,content:m.content.filter(c=>c.type==='text').map(c=>c.text).join(''),images:m.content.filter(c=>c.type==='image').length})
    if(m.role==='user')log('user_message',{text:typeof m.content==='string'?m.content:m.content.map(c=>c.text??'').join(' '),images:typeof m.content==='string'?0:m.content.filter(c=>c.type==='image').length})
  }
  if(e.type==='tool_execution_start')log('tool',{id:e.toolCallId,name:e.toolName,args:e.args})
  if(e.type==='tool_execution_end')log('tool_end',{id:e.toolCallId,name:e.toolName,error:e.isError})
  if(e.type==='turn_end'&&turns>=env.turnLimit){log('turn_limit');void s.abort()}
})
try{
  await s.bindExtensions({mode:'print',onError:e=>log('extension_error',{error:e.error})})
  await Promise.all((await app.owner.runtime.devices.warmLoaded()).map(a=>a.ready))
  log('ready',{model:s.model?.id,inputs:s.model?.input,thinking:s.thinkingLevel})
  await s.prompt(task)
  log('end',{turns})
}catch(e){log('agent_error',{error:String(e)})}
finally{clearTimeout(deadline);unsub();await app.dispose()}
