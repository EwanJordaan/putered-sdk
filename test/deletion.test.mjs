import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Putered } from '../dist/client/sdk.js';

const client = fetch => new Putered({apiKey:'x'.repeat(32), fetch});
const ids = ['env_a','env_b'];

test('delete by ID retries without a GET and requires a matching acknowledgement', async () => {
  let calls = 0;
  const sdk = client(async (url,init) => {
    assert.equal(init.method,'DELETE');
    assert.equal(new URL(url).pathname,'/api/compute/v1/environments/env_a');
    return Response.json({id:++calls === 1 ? 'env_b' : 'env_a',deleted:true});
  });
  await assert.rejects(sdk.delete('env_a'),{code:'PROTOCOL_ERROR'});
  assert.deepEqual(await sdk.delete('env_a'),{id:'env_a',deleted:true});
  await assert.rejects(sdk.delete('../bad'),{code:'INVALID_INPUT'});
  assert.equal(calls,2);
});

test('one batch request preserves order and status checks never enqueue', async () => {
  const paths = [];
  const signal = new AbortController().signal;
  const sdk = client(async (url,init) => {
    paths.push(new URL(url).pathname);
    assert.equal(init.method,'POST');
    assert.equal(init.signal,signal);
    assert.deepEqual(JSON.parse(init.body),{ids});
    return Response.json(paths.length === 1 ? [{id:ids[0],status:'deleting'},{id:ids[1],status:'busy'}]
      : [{id:ids[0],status:'deleted'},{id:ids[1],status:'active'}]);
  });
  assert.deepEqual((await sdk.deleteMany(ids,{signal})).map(r=>r.status),['deleting','busy']);
  assert.equal(paths.length,1);
  assert.deepEqual((await sdk.deletionStatus(ids,{signal})).map(r=>r.status),['deleted','active']);
  assert.deepEqual(paths,['/api/compute/v1/environments/delete-many','/api/compute/v1/environments/deletion-status']);
});

test('invalid batches fail locally and incomplete or substituted results fail closed', async () => {
  let calls = 0;
  const sdk = client(async () => Response.json(++calls === 1 ? [] : ids.toReversed().map(id=>({id,status:'deleted'}))));
  for (const batch of [[],['env_a','env_a'],['../bad'],Array.from({length:51},(_,i)=>'env_'+i)])
    await assert.rejects(sdk.deleteMany(batch),{code:'INVALID_INPUT'});
  assert.equal(calls,0);
  await assert.rejects(sdk.deleteMany(ids),{code:'PROTOCOL_ERROR'});
  await assert.rejects(sdk.deletionStatus(ids),{code:'PROTOCOL_ERROR'});
});
