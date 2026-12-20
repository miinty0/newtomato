const test = require('node:test');
const assert = require('node:assert/strict');
const { FqPersistentScoreCache, FQ_SCORE_CACHE_TTL_MS } = require('../score-cache.js');

const ids = ['7674536774797904958','7569431547728645182','7676513996333124632'];
// Minimal asynchronous IndexedDB double: fresh instances share the same rows,
// matching a reload or another browser tab on the same origin.
function fakeIndexedDB(initial = []) {
  const rows = new Map(initial.map(record => [record.id, {...record}]));
  let created = initial.length > 0;
  const db = {
    objectStoreNames: {contains: name => created && name === 'scores'},
    createObjectStore(name, options) {
      assert.equal(name,'scores'); assert.equal(options.keyPath,'id'); created=true;
    },
    close(){},
    transaction(name,mode) {
      assert.equal(name,'scores'); assert.equal(mode,'readwrite');
      const tx={};
      let pending=0;
      const complete=()=>setImmediate(()=>{if(!pending)tx.oncomplete?.();});
      const task=fn=>{pending++;queueMicrotask(()=>{fn();pending--;if(!pending)complete();});};
      const store={
        get(id){
          const req={};
          task(()=>{req.result=rows.get(id);req.onsuccess?.();});
          return req;
        },
        put(record){rows.set(record.id,{...record});},
        getAll(){
          const req={};
          task(()=>{req.result=[...rows.values()];req.onsuccess?.();});
          return req;
        },
        delete(id){rows.delete(id);}

      };
      tx.objectStore=()=>store;
      return tx;
    }
  };
  return {
    rows,
    open(name,version){
      assert.equal(name,'newtomato-score-cache');assert.equal(version,1);
      const req={};
      queueMicrotask(()=>{
        req.result=db;
        if(!created)req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    }
  };
}
function cache(db,now,extra={}) {
  return new FqPersistentScoreCache({indexedDB:db,now,channelFactory:null,onError:e=>assert.fail(e),...extra});
}
test('existing console records hydrate; expiry is exactly 100h and expired rows are removed',async()=>{
  let now=FQ_SCORE_CACHE_TTL_MS+100000;
  const db=fakeIndexedDB([
    {id:ids[0],score:'9.3',fetchedAt:now-FQ_SCORE_CACHE_TTL_MS+1},
    {id:ids[1],score:'8.8',fetchedAt:now-FQ_SCORE_CACHE_TTL_MS},
    {id:ids[2],score:'N/A',fetchedAt:now-5}
  ]);
  const c=cache(db,()=>now);
  await c.ready;
  assert.equal(c.get(ids[0]),'9.3');
  assert.equal(c.has(ids[1]),false);
  assert.equal(c.has(ids[2]),false);
  assert.equal(db.rows.size,1);
  now++;
  assert.equal(c.has(ids[0]),false);
  assert.equal(c.get(ids[0]),undefined);
});
test('numeric scores persist and reload without refreshing timestamps on cache hits; N/A stays in memory',async()=>{
  let now=100000;
  const db=fakeIndexedDB(), c=cache(db,()=>now);
  await c.ready;
  c.set(ids[0],'9.3');
  c.set(ids[1],'0.0');
  c.set(ids[2],'N/A');
  await c.flush();
  assert.equal(c.get(ids[2]),'N/A');
  assert.equal(db.rows.size,2);
  const originalTime=db.rows.get(ids[0]).fetchedAt;
  now+=3600000;
  const reopened=cache(db,()=>now);
  await reopened.ready;
  assert.equal(reopened.get(ids[0]),'9.3');
  assert.equal(reopened.get(ids[1]),'0.0');
  assert.equal(reopened.has(ids[2]),false);
  assert.equal(db.rows.get(ids[0]).fetchedAt,originalTime);
});
test('another open tab receives newly persisted scores without additional API or rewriting timestamps',async()=>{
  let now=100000;
  const db=fakeIndexedDB();
  const channels=[];
  const channelFactory=()=>{
    const channel={postMessage(record){for(const other of channels)if(other!==channel)other.onmessage?.({data:record});}};
    channels.push(channel);return channel;
  };
  const seen=[];
  const a=cache(db,()=>now,{channelFactory}), b=cache(db,()=>now,{channelFactory,onExternalScore:(...args)=>seen.push(args)});
  await Promise.all([a.ready,b.ready]);
  a.set(ids[0],'8.8');await a.flush();
  assert.equal(b.get(ids[0]),'8.8');
  assert.deepEqual(seen,[[ids[0],'8.8']]);
  now++;
  b.set(ids[0],'9.1');await b.flush();
  assert.equal(a.get(ids[0]),'9.1');
  assert.equal(db.rows.get(ids[0]).fetchedAt,now);
});
test('unavailable IndexedDB falls back to usable session memory',async()=>{
  const errors=[];
  const c=cache({open(){throw Error('blocked');}},()=>1000,{onError:e=>errors.push(e.message)});
  await c.ready;
  c.set(ids[0],'8.8');await c.flush();
  assert.equal(c.get(ids[0]),'8.8');
  assert.deepEqual(errors,['blocked']);
});
