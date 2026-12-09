"""Run the actual React/noVNC UI on a disposable offline Linux desktop."""
import json,secrets,subprocess,time
from pathlib import Path
root=Path(__file__).resolve().parents[2]
name='shturman-react-proof-'+secrets.token_hex(4);net=name+'-net';client=name+'-client'
out=root/'work'/name;out.mkdir(parents=True)
def run(args):return subprocess.check_output(args,stderr=subprocess.STDOUT).decode().strip()
run(['docker','network','create','--internal','--label','io.shturman.test-run='+name,net])
identity=None;result={'passed':False}
options=['--label','io.shturman.test-run='+name,'--init','--read-only','--tmpfs','/tmp:rw,size=192m','--memory','512m','--memory-swap','512m','--pids-limit','256','--shm-size','128m','--cap-drop','ALL','--security-opt','no-new-privileges','--security-opt','seccomp='+str(root/'browser-worker/seccomp_profile.json')]
try:
 identity=run(['docker','run','-d','--name',name,*options,'--network',net,'--add-host','desktop:127.0.0.1','shturman-desktop-react-test:0.1.0'])
 for _ in range(60):
  if 'managed_native_desktop_ready' in run(['docker','logs',identity]):break
  time.sleep(.5)
 else:raise RuntimeError('Desktop fixture did not start')
 with (out/'client.log').open('wb') as log:
  p=subprocess.run(['docker','run','--name',client,*options,'--network','container:'+identity,'--mount','type=bind,source='+str(out)+',target=/outputs','shturman-desktop-react-test:0.1.0','node','react-client.mjs'],stdout=log,stderr=subprocess.STDOUT,timeout=100)
 assert p.returncode==0,'See '+str(out/'client.log')
 result['passed']=True
finally:
 if identity:
  run(['docker','stop',identity]);state=json.loads(run(['docker','inspect',identity]))[0]
  result.update({'stopped':not state['State']['Running'],'exitCode':state['State']['ExitCode'],'oom':state['State']['OOMKilled']})
  assert not state['State']['Running'] and state['State']['ExitCode']==0 and not state['State']['OOMKilled']
 for container in [client,identity]:
  if not container:continue
  p=subprocess.run(['docker','inspect',container],capture_output=True)
  if not p.returncode:
   state=json.loads(p.stdout)[0];assert state['Config']['Labels']['io.shturman.test-run']==name and not state['State']['Running'];run(['docker','rm',container])
 network=json.loads(run(['docker','network','inspect',net]))[0]
 assert network['Labels']['io.shturman.test-run']==name and not network['Containers'];run(['docker','network','rm',net])
 (out/'cleanup.json').write_text(json.dumps(result));print(json.dumps({'result':result,'outputs':str(out)}))
