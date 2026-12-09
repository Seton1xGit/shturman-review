import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { compatibleNoVncSource } from './prepare-novnc.mjs';
const entry=createRequire(import.meta.url).resolve('@novnc/novnc');
test('verified release is prepared idempotently without rewriting the keyboard',async()=>{
 const source=await readFile(entry,'utf8'),patched=compatibleNoVncSource(source);
 assert.equal(compatibleNoVncSource(patched),patched);
 assert.ok(patched.includes('RFB.messages.clientCutText(this._sock, data)'));
 assert.ok(!patched.includes('encs.push(encodings.pseudoEncodingExtendedClipboard)'));
});
test('unexpected changes in the dependency fail the build',async()=>{const source=await readFile(entry,'utf8');assert.throws(()=>compatibleNoVncSource(source+'\n// unverified modification'));});
