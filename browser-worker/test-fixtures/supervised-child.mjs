import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let descendant;
process.on('message', message => {
  if (message.command.action === 'start') {
    if (message.binding.login === 'cleanup-fixture') writeFileSync(join(tmpdir(), 'fixture-private-marker'), 'fixture-only');
    process.send({ id: message.id, outcome: { ok: true, value: { pid: process.pid, tempDirectory: tmpdir(), leakedSecret: Boolean(process.env.BROWSER_RPC_KEY || process.env.TOKEN_ENCRYPTION_KEY) } } });
  } else if (message.command.action === 'input') {
    process.send({ id: message.id, outcome: { ok: false, error: 'invalid_input' } });
  } else if (message.command.action === 'frame') {
    process.exit(3);
  } else if (message.command.action === 'status') {
    descendant = spawn(process.execPath, ['-e', `setTimeout(()=>require('node:fs').writeFileSync('/tmp/shturman-deadline-${message.binding.attemptId}', 'late'),2500);setInterval(()=>{},1000)`], { stdio: 'ignore' });
    // Both processes remain alive and would produce a late side effect unless killed.
    process.send({ id: message.id, progress: { descendant: descendant.pid } });
  }
});
