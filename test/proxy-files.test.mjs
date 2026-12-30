import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, link, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createProxyFileHandler } from '../src/index.js';

test('proxy file snapshots are bound to one authorized run', async t => {
  const root = await mkdtemp(join(tmpdir(), 'proxy-files-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const credential = randomBytes(32).toString('hex');
  const identity = { agentId:'a', purpose:'p', principalId:'alice', runId:'run', delegationId:'d' };
  const make = files => createProxyFileHandler({credential,bindings:[{identity,workspaceRoot:root,
    maxClassification:'C1',files:files.map(path => ({path,classification:'C1'}))}]});
  await writeFile(join(root,'guide.txt'),'approved');
  await writeFile(join(root,'private.txt'),'hidden');
  await link(join(root,'private.txt'),join(root,'hard'));
  await symlink(join(root,'private.txt'),join(root,'soft'));
  for (const name of ['hard','soft','../guide.txt','private.txt']) await assert.rejects(make([name]));
  const server = createServer(await make(['guide.txt']));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  await writeFile(join(root,'guide.txt'),'changed');
  const call = async (name,args,changes={},key=credential) => {
    const response = await fetch('http://127.0.0.1:'+server.address().port+'/mcp', {
      method:'POST',headers:{authorization:'Bearer '+key},
      body:JSON.stringify({jsonrpc:'2.0',id:'1',method:'tools/call',params:{
        name,arguments:args,_meta:{kognita:{...identity,decisionId:'1',...changes}}}})
    });
    return [response.status,(await response.json()).result?.content?.[0]?.text];
  };
  const args = {path:'guide.txt'};
  assert.deepEqual(await call('file_list',{}),[200,'["guide.txt"]']);
  assert.deepEqual(await call('file_read',args),[200,'approved']);
  for (const field of Object.keys(identity)) assert.deepEqual(await call('file_read',args,{[field]:'other'}),[502,undefined]);
  for (const path of ['private.txt','../guide.txt','soft']) assert.deepEqual(await call('file_read',{path}),[502,undefined]);
  assert.deepEqual(await call('file_write',args),[403,undefined]);
  assert.deepEqual(await call('file_read',args,{},'wrong'),[403,undefined]);
});

test('files are labelled, within the binding limit, and text', async t => {
  const root = await mkdtemp(join(tmpdir(), 'proxy-labels-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const credential = randomBytes(32).toString('hex');
  const identity = { agentId:'a', purpose:'p', principalId:'alice', runId:'run', delegationId:'d' };
  const make = (files, maxClassification='C1') => createProxyFileHandler({credential,
    bindings:[{identity,workspaceRoot:root,files,maxClassification}]});
  await writeFile(join(root,'a.txt'),'public');
  await writeFile(join(root,'b.txt'),'client');
  const file = (path, classification) => ({path,classification});
  for (const [files, limit] of [
    [['a.txt']], [[{path:'a.txt'}]], [[file('a.txt','C9')]], [[file('a.txt','C2')]],
    [[file('a.txt','C3')],'C2'], [[file('a.txt','C3')],'C3'], [[file('a.txt','C0')],'C3'], [[file('a.txt','C0')],null]
  ]) await assert.rejects(make(files, limit), TypeError, JSON.stringify([files, limit]));
  for (const bytes of [[0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a], [0x41,0x00], [0xff,0xfe,0x41,0x00], [0xc3,0x28], [0x1b,0x5b]]) {
    await writeFile(join(root,'binary'),Buffer.from(bytes));
    await assert.rejects(make([file('binary','C1')]), /text file/);
  }
  const server = createServer(await make([file('a.txt','C0'),file('b.txt','C2')],'C2'));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  const label = async (name,args) => {
    const response = await fetch('http://127.0.0.1:'+server.address().port+'/mcp', {method:'POST',
      headers:{authorization:'Bearer '+credential},body:JSON.stringify({jsonrpc:'2.0',id:'1',method:'tools/call',
        params:{name,arguments:args,_meta:{kognita:{...identity,decisionId:'1'}}}})});
    return (await response.json()).result._meta.kognita.classification;
  };
  assert.equal(await label('file_read',{path:'a.txt'}),'C0');
  assert.equal(await label('file_read',{path:'b.txt'}),'C2');
  assert.equal(await label('file_list',{}),'C2');
});
