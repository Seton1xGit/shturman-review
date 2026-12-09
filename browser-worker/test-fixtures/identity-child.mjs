let count = 0;
process.on('message', message => {
  ++count;
  const valid = message.command.action === 'activate' && message.command.flowId === '10000000-0000-4000-8000-000000000001';
  const value = message.command.action === 'activate' ? { state: valid ? 'connected' : 'pending', identityVerified: valid }
    : { state: 'pending', pid: process.pid, count };
  process.send({ id: message.id, outcome: { ok: true, value } });
});
