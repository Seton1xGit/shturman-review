import assert from 'node:assert/strict';
import { mkdtemp,rm,readdir,readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { chromium } from 'playwright';
import { openBrowserMcp } from './mcp-channel.mjs';

for(const mode of ['full','none'])test(`actual MCP navigation with ${mode} automatic page output`,async()=>{
 const browser=await chromium.launch({headless:true,chromiumSandbox:true}),context=await browser.newContext();
 const page=await context.newPage(),directory=await mkdtemp(join(tmpdir(),'shturman-mcp-human-'));let channel;
 try {
  await context.route('https://fixture.test/**',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Navigation fixture</title><h1>NativeHeadingMarker</h1><input aria-label="Phone">'}));
  channel=await openBrowserMcp(context,{outputDir:directory,allowedOrigins:['https://fixture.test'],snapshotMode:mode});
  const result=await channel.call('browser_navigate',{url:'https://fixture.test/'});
  assert.notEqual(result.isError,true);assert.equal(await page.locator('h1').textContent(),'NativeHeadingMarker');
  const text=result.content.filter(part=>part.type==='text').map(part=>part.text).join('\n');
  const snapshots=(await readdir(directory)).filter(name=>name.endsWith('.yml'));
  if(mode==='full') {
    assert.ok(text.includes('### Snapshot'));assert.equal(snapshots.length,1);
    assert.ok((await readFile(join(directory,snapshots[0]),'utf8')).includes('NativeHeadingMarker'));
  } else {
    assert.ok(!text.includes('### Snapshot'));assert.equal(snapshots.length,0);
  }
 }finally{await channel?.close();await browser.close();await rm(directory,{recursive:true,force:true});}
});
