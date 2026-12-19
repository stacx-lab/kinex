from pathlib import Path
import time,json,math,os
import mujoco
from libero_adapter.backend import LiberoSim
from kinex_sim_runtime.devices import Actuator, Goals
out=Path(os.environ['TRIAL_DIR'])
params=json.loads((out/'scenario.json').read_text())
f=(out/'physics.jsonl').open('w',buffering=1)
def record(event,**data):
    print(json.dumps(dict(event=event,wall_ms=time.time_ns()/1e6,**data),separators=(',',':')),file=f)
record('hook')
stop=Actuator.stop
async def logstop(self,req,res):
    record('stop_request',device=self.spec.name)
    r=await stop(self,req,res)
    record('stop_response',device=self.spec.name,success=r.success)
    return r
Actuator.stop=logstop
accept=Goals.accept
async def logaccept(self,request):
    fields=json.loads(request.request)
    device,name=self.operation.split('/')
    record('command',device=device,action=name,command=fields)
    return await accept(self,request)
Goals.accept=logaccept
execute=Goals.execute
async def logexecute(self,handle):
    result=await execute(self,handle)
    device,name=self.operation.split('/')
    record('action_result',device=device,action=name,success=result.success,response=result.response,message=result.message)
    return result
Goals.execute=logexecute
step=LiberoSim.step
def advance(self,action,poses=None):
    step(self,action,poses)
    j=self.data.joint('akita_black_bowl_1_joint0')
    xyz=self.data.site('gripper0_grip_site').xpos.tolist()
    finger=self.state()[0][-1]
    if self.steps==1:
        self._test_origin=xyz
        self._test_prior=xyz
        self._test_motion=None
        self._test_shift=False
    speed=math.dist(xyz,self._test_prior)/.05
    self._test_prior=xyz
    if self._test_motion is None and speed>.005 and math.dist(self._test_origin,xyz)>.004:
        self._test_motion=self.steps
        record('motion',sim=self.time_s,tcp=xyz,speed=speed)
    if self._test_motion and not self._test_shift and self.steps-self._test_motion>=params['delay']*20 and speed>.006 and 'arm/move' in self.executor.active and (params['xy'] or params.get('steer')):
        self._test_shift=True
        record('trigger',sim=self.time_s,tcp=xyz,speed=speed)
    if self._test_shift is True and params['xy']:
        self._test_shift='done'
        before=j.qpos[:3].copy().tolist()
        j.qpos[:2]=params['xy']
        j.qvel[:]=0
        mujoco.mj_forward(self.model,self.data)
        record('moved',sim=self.time_s,before=before,after=j.qpos[:3].tolist(),tcp=xyz,speed=speed)
    record('state',sim=round(self.time_s,4),tcp=xyz,pose=self.tip_pose('arm').tolist(),speed=speed,
           arm=self.state()[0][:7].tolist(),finger=finger,bowl=j.qpos[:3].tolist() if j is not None else None,success=self.success)
LiberoSim.step=advance

# Test-local episode horizon for realtime LIBERO. Includes the whole simulator run.
init = LiberoSim.__init__
def bounded_init(self, *args, **kwargs):
    kwargs['max_steps'] = round(params['simSeconds']/LiberoSim.period)
    init(self, *args, **kwargs)
    record('horizon',steps=self.max_steps,period=self.period)
LiberoSim.__init__ = bounded_init
