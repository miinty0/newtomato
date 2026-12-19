const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/../id-score-tab.js', 'utf8');
const html = fs.readFileSync(__dirname + '/../index.html', 'utf8');
const dualQueue = html.slice(html.indexOf('let dualScoreInFlight = 0;'), html.indexOf('// ── Shared pagination'));
const ids = Array.from({length: 9}, (_, i) => '756943154772864518' + i);
const full = {score:'8.8', book_info:{book_name:'Story', author:'Author', abstract:'Description',
  serial_count: 110, creation_status:1, thumb_url:'https://example.com/cover.jpg',
  first_chapter_time: 1767225600, last_chapter_time: 1785542400,
  category_v2:[{Name:'Tag', Gender:0}]}};
const tick = () => new Promise(resolve => setImmediate(resolve));
function harness(fetcher, input = ids) {
  const elements = new Map();
  const el = id => {
    if (!elements.has(id)) elements.set(id, {value: '', disabled: false});
    return elements.get(id);
  };
  el('idscore-input').value = input.join('\n');
  const queued = [];
  const ctx = vm.createContext({ URL, console, setTimeout, clearTimeout, document:{getElementById:el},
    fetch: async () => ({ok:true,json:async()=>({firstYear:2022,lastYear:2023})}),
    ensureCleanupKeywords:async()=>{}, considerCleanupRead:()=>false, cleanupKeywordReadIds:new Set(),
    _bookRegistry:{}, fqRankingFirstTimeCache:{}, pendingRead:{idscore:new Set()},
    fmtTime:(time,fmt)=>time?fmt.format(new Date(Number(time)*1000)):'',
    queueReadIds: set=>{queued.push(...set);return {added:set.size};}, showReadQueueResult(){},
    updateReadBar(){}, escapeHTML:String, htmlJSString:JSON.stringify, authorLinkHTML:String,
    toast(message){ assert.fail(message); }, window:{fqShareApiFetchShareInfo:fetcher}
  });
  vm.runInContext(dualQueue + source, ctx);
  return {ctx, el, queued, rows:()=>vm.runInContext('fqIdScoreState.rows',ctx),
    visible:()=>Array.from(ctx.fqIdScoreSorted(), row=>row.id)};
}
test('Stop releases an unresolved request; retry covers failures and unstarted IDs without rescoring completed rows', async () => {
  const calls = [];
  let release;
  const pending = new Promise(resolve => {release=resolve;});
  const h = harness(async id => {
    calls.push(id);
    if(id===ids[0]) return full;
    if(id===ids[1]) throw Error('timeout');
    return pending;
  });
  const first = h.ctx.fqIdScoreStart();
  await tick();
  h.ctx.fqIdScoreStop();
  await first;
  assert.equal(h.el('idscore-retry').disabled,false);
  assert.equal(h.rows()[0].status,'done');
  assert.equal(h.rows()[1].status,'error');
  assert.ok(h.rows().slice(2).every(row=>row.status==='pending'));
  const retried = [];
  h.ctx.window.fqShareApiFetchShareInfo = async id=>{retried.push(id);return full;};
  const retry = h.ctx.fqIdScoreStart(true);
  await tick();
  // Old requests still count toward the shared cap; completion cannot overwrite new rows.
  release({...full,score:'1'});
  await retry;
  assert.deepEqual([...retried].sort(),ids.slice(1).sort());
  assert.ok(h.rows().every(row=>row.status==='done' && row.score===8.8));
});
test('Lấy score preserves existing visible results and only requests absent, manually hidden or submitted-read IDs',async()=>{
  const calls=[];
  const h=harness(async id=>{calls.push(id);return full;},ids.slice(0,4));
  await h.ctx.fqIdScoreStart();
  const preserved=h.rows()[0];
  h.ctx.fqIdScoreHide(ids[1]);
  h.ctx.fqIdScoreToggleRead(ids[2]);
  h.ctx.fqIdScoreSubmitRead();
  assert.deepEqual(h.queued,[ids[2]]);
  calls.length=0;
  h.el('idscore-input').value=[...ids.slice(0,5),ids[4]].join('|');
  await h.ctx.fqIdScoreStart();
  assert.deepEqual(calls.sort(),[ids[1],ids[2],ids[4]].sort());
  assert.equal(h.rows()[0],preserved);
  assert.deepEqual(h.visible().sort(),ids.slice(0,5).sort());
  calls.length=0;
  await h.ctx.fqIdScoreStart();
  assert.equal(calls.length,0);
});
test('Retry records failed and blank scores as errors and leaves them retryable', async()=>{
  const h=harness(async()=>{throw Error('offline');},ids.slice(0,2));
  await h.ctx.fqIdScoreStart();
  h.ctx.window.fqShareApiFetchShareInfo=async id=>id===ids[0]?{score:''}:full;
  await h.ctx.fqIdScoreStart(true);
  assert.equal(h.rows()[0].status,'error');
  assert.match(h.rows()[0].error,/Chưa lấy được score/);
  assert.equal(h.rows()[1].status,'done');
  assert.equal(h.el('idscore-retry').disabled,false);
});
test('Incremental start does not rerun displayed failed IDs; retry does', async()=>{
  const calls=[];
  const h=harness(async id=>{calls.push(id);if(id===ids[0])throw Error('offline');return full;},ids.slice(0,2));
  await h.ctx.fqIdScoreStart();
  calls.length=0;
  h.el('idscore-input').value=ids.slice(0,3).join('|');
  await h.ctx.fqIdScoreStart();
  assert.deepEqual(calls,[ids[2]]);
  h.ctx.window.fqShareApiFetchShareInfo=async id=>{calls.push(id);return full;};
  calls.length=0;
  await h.ctx.fqIdScoreStart(true);
  assert.deepEqual(calls,[ids[0]]);
});
