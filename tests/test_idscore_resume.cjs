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
  h.ctx.window.fqShareApiFetchShareInfo = async () => assert.fail('retry must not call Share');
  h.ctx.window.fqShareApiFetchBookPage = async id=>{retried.push(id);return full;};
  const retry = h.ctx.fqIdScoreStart(true);
  await tick();
  // Old requests still count toward the shared cap; completion cannot overwrite new rows.
  release({...full,score:'1'});
  await retry;
  assert.deepEqual([...retried].sort(),ids.slice(1).sort());
  assert.ok(h.rows().every(row=>row.status==='done' && row.score===8.8));
});
test('Lấy score keeps current table results but bypasses the shared score cache for new IDs',async()=>{
  const calls=[];
  const h=harness(async id=>{calls.push(id);return full;},ids.slice(0,4));
  await h.ctx.fqIdScoreStart();
  const preserved=h.rows()[0];
  // The other tabs may already have a 100-hour cached score for every ID.
  // New ID-tab rows must still use the direct Share result; existing visible
  // rows must retain the current session result without another request.
  h.ctx.scoreCache=new Map(ids.map(id=>[id,'7.1']));
  h.ctx.window.fqShareApiFetchShareInfo=async id=>{calls.push(id);return {...full,score:'9.1'};};
  h.ctx.fqIdScoreHide(ids[1]);
  h.ctx.fqIdScoreToggleRead(ids[2]);
  h.ctx.fqIdScoreSubmitRead();
  assert.deepEqual(h.queued,[ids[2]]);
  calls.length=0;
  h.el('idscore-input').value=[...ids.slice(0,5),ids[4]].join('|');
  await h.ctx.fqIdScoreStart();
  assert.deepEqual(calls.sort(),[ids[1],ids[2],ids[4]].sort());
  assert.equal(h.rows()[0],preserved);
  assert.equal(h.rows()[0].score,8.8);
  assert.equal(h.rows()[3].score,8.8);
  for (const index of [1,2,4]) assert.equal(h.rows()[index].score,9.1);
  assert.ok([...h.ctx.scoreCache.values()].every(score=>score==='7.1'));
  assert.deepEqual(h.visible().sort(),ids.slice(0,5).sort());
  calls.length=0;
  await h.ctx.fqIdScoreStart();
  assert.equal(calls.length,0);
});
test('Retry records failed and blank scores as errors and leaves them retryable', async()=>{
  const h=harness(async()=>{throw Error('offline');},ids.slice(0,2));
  await h.ctx.fqIdScoreStart();
  h.ctx.window.fqShareApiFetchShareInfo=async()=>assert.fail('retry must not call Share');
  h.ctx.window.fqShareApiFetchBookPage=async id=>id===ids[0]?{score:''}:full;
  await h.ctx.fqIdScoreStart(true);
  assert.equal(h.rows()[0].status,'error');
  assert.match(h.rows()[0].error,/WEB không có score/);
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
  h.ctx.window.fqShareApiFetchShareInfo=async()=>assert.fail('retry must not call Share');
  h.ctx.window.fqShareApiFetchBookPage=async id=>{calls.push(id);return full;};
  calls.length=0;
  await h.ctx.fqIdScoreStart(true);
  assert.deepEqual(calls,[ids[0]]);
});
test('initial scan starts eight Share calls; WEB can also fill eight shared slots', async () => {
  const input = Array.from({length: 24}, (_, i) => '7569431547728645' + String(i).padStart(3,'0'));
  let releaseShare, releaseWeb;
  const shareGate = new Promise(resolve => {releaseShare=resolve;});
  const webGate = new Promise(resolve => {releaseWeb=resolve;});
  let share=0, web=0, total=0, shareMax=0, webMax=0, max=0;
  const tracked = async (type, gate, response) => {
    total++;
    max=Math.max(max,total);
    if(type==='share') shareMax=Math.max(shareMax,++share);
    else webMax=Math.max(webMax,++web);
    try { await gate; return response; } finally {
      total--;
      if(type==='share') share--; else web--;
    }
  };
  const h=harness(async()=>tracked('share',shareGate,full),input);
  h.ctx.window.fqShareApiFetchBookPage=async()=>tracked('web',webGate,{
    tags:['Tag'],gender:0,first_chapter_time:1767225600,last_chapter_time:1785542400});
  const run=h.ctx.fqIdScoreStart();
  await tick();
  assert.equal(share,8);
  // Keep WEB open long enough to prove it can borrow all slots once Share ends.
  releaseShare();
  await tick();
  // Resolve individual WEB calls as a group after verifying the live global cap.
  assert.equal(max,8);
  assert.ok(web>0);
  releaseWeb();
  await run;
  assert.equal(shareMax,8);
  assert.equal(webMax,8);
  assert.equal(max,8);
  assert.ok(h.rows().every(r=>r.status==='done' && r.chapterYearsChecked));
});
test('retry WEB uses eight slots instead of serial requests',async()=>{
  const partial={...full,book_info:{...full.book_info,category_v2:[]}};
  const h=harness(async()=>partial,ids);
  h.ctx.window.fqShareApiFetchBookPage=async()=>({});
  await h.ctx.fqIdScoreStart();
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  let inFlight=0,max=0,calls=0;
  h.ctx.window.fqShareApiFetchBookPage=async()=>{
    calls++;max=Math.max(max,++inFlight);
    try{await gate;return {tags:['Tag'],gender:0};}finally{inFlight--;}
  };
  const run=h.ctx.fqIdScoreStart(true);
  await tick();
  assert.equal(inFlight,8);
  release();
  await run;
  assert.equal(max,8);
  assert.equal(calls,ids.length);
  assert.ok(h.rows().every(row=>row.categoryGender===0 && row.fullTags.includes('Tag')));
});
test('shared scheduler prioritizes scores, serves WEB, respects ordinary-tab FIFO and never exceeds eight',async()=>{
  const h=harness(async()=>full,[]);
  let active=0,max=0;
  const dispatched=[];
  const releases=[];
  const job=(label,kind)=>{
    h.ctx.dualScoreRequest(()=>new Promise(resolve=>{
      active++;max=Math.max(max,active);dispatched.push(label);
      releases.push(()=>{active--;resolve();});
    }),kind);
  };
  for(let i=0;i<8;i++)job('ordinary-init-'+i,'');
  await tick();
  job('web-1','id-web');
  job('score-1','id-score');
  job('score-2','id-score');
  job('score-3','id-score');
  job('score-4','id-score');
  job('ordinary-next','');
  job('score-after-ordinary','id-score');
  await tick();
  assert.equal(active,8);
  for(let i=0;i<7;i++){releases.shift()();await tick();}
  assert.deepEqual(dispatched.slice(8),['score-1','score-2','score-3','web-1','score-4','ordinary-next','score-after-ordinary']);
  while(releases.length){releases.shift()();await tick();}
  assert.equal(max,8);
});
test('dropdown unread mode filters fresh read.json and pending reads, preserves unread results and input', async()=>{
  const calls=[];
  const h=harness(async id=>{calls.push(id);return full;},ids.slice(0,5));
  let readLoads=0;
  h.ctx.ghRaw=async path=>{assert.equal(path,'data/read.json');readLoads++;return [ids[0],ids[1]];};
  h.ctx.automaticReadQueue=new Set([ids[2]]);
  h.ctx.automaticReadInFlight=new Set([ids[3]]);
  await h.ctx.fqIdScoreStart();
  assert.equal(readLoads,0);
  assert.deepEqual(calls,ids.slice(0,5));
  const keep=h.rows()[4];
  h.ctx.fqIdScoreHide(ids[1]);
  h.el('idscore-input').value=ids.slice(0,6).join('|');
  const input=h.el('idscore-input').value;
  calls.length=0;
  const menu={value:'unread'};
  await h.ctx.fqIdScoreChooseStart(menu);
  assert.equal(menu.value,'');
  assert.equal(readLoads,1);
  assert.deepEqual(calls,[ids[5]]);
  assert.deepEqual(h.visible(),[ids[4],ids[5]]);
  assert.equal(h.rows()[0],keep);
  assert.equal(h.el('idscore-input').value,input);
  assert.match(h.el('idscore-info').textContent,/Đã bỏ 4 ID/);
  // Switch back and previously filtered IDs are eligible again.
  calls.length=0;
  await h.ctx.fqIdScoreChooseStart({value:'all'});
  assert.equal(readLoads,1);
  assert.deepEqual(calls,ids.slice(0,4));
  assert.deepEqual(h.visible(),ids.slice(0,6));
});
test('unread-only mode with all IDs read clears results without any score or WEB request',async()=>{
  const h=harness(async()=>{assert.fail('score should not run');},ids.slice(0,2));
  h.ctx.ghRaw=async()=>ids.slice(0,2);
  h.ctx.automaticReadQueue=new Set();
  h.ctx.automaticReadInFlight=new Set();
  h.ctx.window.fqShareApiFetchBookPage=async()=>{assert.fail('WEB should not run');};
  await h.ctx.fqIdScoreStart(false,false,true);
  assert.equal(h.rows().length,0);
  assert.match(h.el('idscore-info').textContent,/Đã bỏ 2 ID/);
  assert.equal(h.el('idscore-retry').disabled,true);
});
test('unread-only mode never silently scans on missing or invalid read.json',async()=>{
  const calls=[];
  const h=harness(async id=>{calls.push(id);return full;},ids.slice(0,2));
  const errors=[];
  h.ctx.toast=(message,kind)=>errors.push([message,kind]);
  h.ctx.automaticReadQueue=new Set();
  h.ctx.automaticReadInFlight=new Set();
  await h.ctx.fqIdScoreStart();
  const old=h.rows()[0];
  calls.length=0;
  h.ctx.ghRaw=async()=>{throw Error('HTTP 403');};
  await h.ctx.fqIdScoreStart(false,false,true);
  h.ctx.ghRaw=async()=>({bad:'shape'});
  await h.ctx.fqIdScoreStart(false,false,true);
  assert.equal(errors.length,2);
  assert.ok(errors.every(([message,kind])=>kind==='err' && message.includes('read.json')));
  assert.equal(calls.length,0);
  assert.equal(h.rows()[0],old);
  assert.equal(h.el('idscore-start').disabled,false);
});
test('retry inherits unread mode and refreshes read.json before sending requests',async()=>{
  const calls=[];
  const h=harness(async id=>{calls.push(id);throw Error('offline');},ids.slice(0,3));
  let read=[];
  let loads=0;
  h.ctx.ghRaw=async()=>{loads++;return read;};
  h.ctx.automaticReadQueue=new Set();
  h.ctx.automaticReadInFlight=new Set();
  await h.ctx.fqIdScoreStart(false,false,true);
  read=[ids[1]];
  calls.length=0;
  delete h.ctx.window.fqShareApiFetchShareInfo;
  h.ctx.window.fqShareApiFetchBookPage=async id=>{calls.push(id);return full;};
  await h.ctx.fqIdScoreStart(true);
  assert.equal(loads,2);
  assert.deepEqual(calls,[ids[0],ids[2]]);
  assert.deepEqual(h.visible(),[ids[0],ids[2]]);
});
test('199 gender-only failures retry WEB directly and preserve known score', async()=>{
  const input=Array.from({length:199},(_,i)=>'7569431547728645'+String(i).padStart(3,'0'));
  const noGender={...full,book_info:{...full.book_info,category_v2:[{Name:'Tag'}]}};
  let shareCalls=0,webCalls=0;
  const h=harness(async()=>{shareCalls++;return noGender;},input);
  h.ctx.window.fqShareApiFetchBookPage=async()=>{webCalls++;return {tags:['Tag'],gender:null};};
  await h.ctx.fqIdScoreStart();
  assert.equal(h.rows().filter(row=>h.ctx.fqIdScoreNeedsRetry(row)).length,199);
  assert.ok(h.rows().every(row=>Array.from(h.ctx.fqIdScoreMissingFields(row)).join(',')==='gender'));
  shareCalls=webCalls=0;
  h.ctx.window.fqShareApiFetchShareInfo=async()=>{shareCalls++;return {...full,score:'9.9'};};
  h.ctx.window.fqShareApiFetchBookPage=async()=>{webCalls++;return {gender:0,tags:['Tag'],score:'9.9'};};
  await h.ctx.fqIdScoreStart(true);
  assert.equal(shareCalls,0);
  assert.equal(webCalls,199);
  assert.ok(h.rows().every(row=>row.categoryGender===0 && row.score===8.8));
  assert.equal(h.el('idscore-retry').disabled,true);
  assert.match(h.el('idscore-info').textContent,/WEB: 199\/199 đã thử, \+ 199 gender/);
});
test('WEB retry errors stay retryable; known scores are preserved',async()=>{
  const noGender={...full,book_info:{...full.book_info,category_v2:[{Name:'Tag'}]}};
  const h=harness(async()=>noGender,ids.slice(0,3));
  h.ctx.window.fqShareApiFetchBookPage=async()=>({tags:['Tag'],gender:null});
  await h.ctx.fqIdScoreStart();
  h.ctx.window.fqShareApiFetchShareInfo=async()=>assert.fail('retry must not call Share');
  const web=[];
  h.ctx.window.fqShareApiFetchBookPage=async id=>{
    web.push(id);
    if(id===ids[1])throw Error('HTTP 403');
    return {tags:['Tag'],gender:id===ids[0]?1:null};
  };
  await h.ctx.fqIdScoreStart(true);
  assert.deepEqual(web.sort(),ids.slice(0,3));
  assert.equal(h.rows()[0].categoryGender,1);
  assert.ok(h.rows().every(row=>row.score===8.8));
  assert.equal(h.ctx.fqIdScoreNeedsRetry(h.rows()[2]),true);
  assert.match(h.el('idscore-info').textContent,/2 thiếu thông tin/);
  assert.match(h.el('idscore-info').textContent,/WEB: 3\/3 đã thử, 1 lỗi request, \+ 1 gender/);
  assert.doesNotMatch(h.el('idscore-info').textContent,/Share API|0 N\/A/);
});

test('WEB without a score leaves failures eligible for explicit Bridge retry',async()=>{
  const h=harness(async()=>{throw Error('offline');},ids.slice(0,2));
  await h.ctx.fqIdScoreStart();
  delete h.ctx.window.fqShareApiFetchShareInfo;
  h.ctx.window.fqShareApiFetchBookPage=async()=>({gender:0,tags:['Tag']});
  await h.ctx.fqIdScoreStart(true);
  assert.ok(h.rows().every(row=>row.status==='error' && row.score===null));
  assert.equal(h.el('idscore-bridge').disabled,false);
  h.ctx.window.fqShareApiFetchBridgeMeta=async()=>full;
  await h.ctx.fqIdScoreStart(true,true);
  assert.ok(h.rows().every(row=>row.status==='done' && row.score===8.8));
});

test('story type and status filters compose using tags only, including extra ID-score tags', () => {
  const h=harness(async()=>full,[]);
  const ctx=h.ctx;
  ctx.storyTypeFilter='all';
  ctx.statusFilter='all';
  ctx.automaticReadHidden=new Set();
  ctx.normalizedBookId=b=>String(b.book_id);
  vm.runInContext(html.slice(html.indexOf('// The story type is determined'),html.indexOf('function statusFilterLabel')),ctx);
  const books=[
    {book_id:'1',tags:['男频衍生','冒险'],status:'Ongoing'},
    {book_id:'2',tags:'动漫衍生,友情',status:'Completed'},
    {book_id:'3',tags:['都市'],book_name:'衍生',abstract:'衍生',status:'Completed'},
    {book_id:'4',tags:[],status:'Ongoing'},
    {book_id:'5',tags:[{Name:'女频衍生'}],status:'Completed'},
    {book_id:'6',status:'Completed'},
  ];
  const filtered=()=>Array.from(ctx.filterByStatus(books),b=>b.book_id);
  ctx.storyTypeFilter='derivative'; assert.deepEqual(filtered(),['1','2','5']);
  ctx.statusFilter='Completed'; assert.deepEqual(filtered(),['2','5']);
  ctx.storyTypeFilter='original'; assert.deepEqual(filtered(),['3','6']);
  ctx.statusFilter='Ongoing'; assert.deepEqual(filtered(),['4']);
  ctx.storyTypeFilter='all'; assert.deepEqual(filtered(),['1','4']);
  ctx.statusFilter='all'; ctx.automaticReadHidden.add('1'); assert.deepEqual(filtered(),['2','3','4','5','6']);
});

test('ID score filters compose and copy only matched rows, without rescan or retry loss', async()=>{
  const calls=[];
  const h=harness(async id=>{
    calls.push(id);
    return {...full,book_info:{...full.book_info,
      creation_status:id===ids[1]?0:1,
      category_v2:[{Name:id===ids[0]?'动漫衍生':id===ids[1]?'女频衍生':'都市',Gender:0}]}};
  }, ids.slice(0,3));
  h.ctx.storyTypeFilter='all';
  h.ctx.statusFilter='all';
  vm.runInContext(html.slice(html.indexOf('// The story type is determined'),html.indexOf('function statusFilterLabel')),h.ctx);
  await h.ctx.fqIdScoreStart();
  h.ctx.storyTypeFilter='derivative'; h.ctx.statusFilter='Ongoing';
  assert.deepEqual(h.visible(),[ids[0]]);
  const copied=[]; h.ctx.navigator={clipboard:{writeText:async text=>copied.push(text)}};h.ctx.toast=()=>{};
  await h.ctx.fqIdScoreCopy(true);
  assert.deepEqual(copied,[ids[0]+'||8.8đ']);
  calls.length=0;
  await h.ctx.fqIdScoreStart(); assert.equal(calls.length,0);
  assert.equal(h.rows().length,3);
  // A filtered-out incomplete row remains retryable.
  h.rows()[2].categoryGender=null;
  h.ctx.window.fqShareApiFetchBookPage=async id=>{calls.push(id);return {gender:0,tags:['都市']};};
  h.ctx.fqIdScoreRender();
  assert.equal(h.el('idscore-retry').disabled,false);
  await h.ctx.fqIdScoreStart(true);
  assert.deepEqual(calls,[ids[2]]);
  h.ctx.storyTypeFilter='original';h.ctx.statusFilter='all';
  assert.deepEqual(h.visible(),[ids[2]]);
  h.ctx.storyTypeFilter='all'; assert.deepEqual(h.visible(),ids.slice(0,3));
});
test('ordinary tabs use both filters for score candidates and copied IDs; changing story type changes scan scope',()=>{
  const h=harness(async()=>full,[]);
  const ctx=h.ctx;
  ctx.storyTypeFilter='derivative';ctx.statusFilter='Completed';
  ctx.automaticReadHidden=new Set();ctx.normalizedBookId=b=>String(b.book_id);
  const books=[
    {book_id:'1',tags:['男频衍生'],status:'Completed',hot_rank:1,currentPos:1},
    {book_id:'2',tags:['都市'],status:'Completed',hot_rank:2,currentPos:2},
    {book_id:'3',tags:['女频衍生'],status:'Ongoing',hot_rank:3,currentPos:3},
  ];
  ctx.dailyRawBooks=books;ctx.categoryViewMode={category:'all',rankcat:'all'};
  ctx.catData={'24':{data:{books},readSet:new Set()}};
  ctx.rcData={'24':{data:{books},readSet:new Set()}};
  ctx._catSelectValue=ctx.rcSelectValue='24';
  ctx.fqRankingState={books};ctx.fqRankingReadSet=new Set();
  ctx.fqRankingBookAllowed=()=>true;ctx.fqRankingBoardKey=()=> 'board';
  ctx.unreadListBooks=b=>b;ctx.sharedScoreMinimum=()=>8;ctx.scoreListLimit=()=>null;
  ctx.scoreCache=new Map(books.map(b=>[b.book_id,'9']));ctx.isReadForList=()=>false;
  ctx.scorePassesMinimum=(score,min)=>Number(score)>=min;
  ctx.compareBooksByRank=(a,b,field)=>a[field]-b[field];
  vm.runInContext(html.slice(html.indexOf('// The story type is determined'),html.indexOf('function statusFilterLabel')),ctx);
  const rankingSource=fs.readFileSync(__dirname+'/../ranking-tab.js','utf8');
  vm.runInContext(rankingSource.slice(rankingSource.indexOf('function fqFilteredRankingBooks()'),rankingSource.indexOf('function renderRankings()')),ctx);
  vm.runInContext(html.slice(html.indexOf('function scoreCandidatesForTab('),html.indexOf('const qualifiedScoreScans =')),ctx);
  vm.runInContext(html.slice(html.indexOf('function qualifiedScanScopeKey('),html.indexOf('function renderQualifiedScorePage(')),ctx);
  for(const tab of ['daily','category','rankcat','rankings']){
    assert.deepEqual(Array.from(ctx.scoreCandidatesForTab(tab),row=>row.id),['1']);
    assert.deepEqual(Array.from(ctx.qualifiedBookIdsForTab(tab).ids),['1']);
    const before=ctx.qualifiedScanScopeKey(tab,null);
    ctx.storyTypeFilter='original';
    assert.deepEqual(Array.from(ctx.qualifiedBookIdsForTab(tab).ids),['2']);
    assert.notEqual(ctx.qualifiedScanScopeKey(tab,null),before);
    ctx.storyTypeFilter='derivative';
  }
});

test('ID-score pagination is synchronized at top and footer; footer navigates to start of table', () => {
  const h=harness(async()=>full,[]);
  const rows=Array.from({length:405},(_,i)=>({
    id:'7569431547728645'+String(i).padStart(3,'0'),order:i,status:'done',score:8.8,display:'8.8',
    book:full.book_info,categoryGender:0,fullTags:['Tag'],firstChapterYear:'2026',lastChapterYear:'2026'
  }));
  h.rows().push(...rows);
  let scrolls=0;
  h.el('idscore-pages').scrollIntoView=()=>scrolls++;
  h.ctx.fqIdScoreRender();
  assert.match(h.el('idscore-pages').innerHTML,/Trang 1\/3/);
  assert.match(h.el('idscore-pages-bottom').innerHTML,/Trang 1\/3/);
  assert.match(h.el('idscore-results').innerHTML,new RegExp(rows[0].id));
  assert.doesNotMatch(h.el('idscore-results').innerHTML,new RegExp(rows[200].id));
  h.ctx.fqIdScoreSetPage(2,true);
  assert.equal(scrolls,1);
  assert.match(h.el('idscore-pages').innerHTML,/Trang 2\/3/);
  assert.match(h.el('idscore-pages-bottom').innerHTML,/Trang 2\/3/);
  assert.match(h.el('idscore-results').innerHTML,new RegExp(rows[200].id));
  assert.doesNotMatch(h.el('idscore-results').innerHTML,new RegExp(rows[0].id));
  h.ctx.fqIdScoreSetPage(3);
  assert.match(h.el('idscore-pages-bottom').innerHTML,/Trang 3\/3/);
  assert.match(h.el('idscore-results').innerHTML,new RegExp(rows[404].id));
});

test('tag, result and inclusive score ranges compose, reset pagination, and do not alter scan scope', async () => {
  const h=harness(async()=>full,[]);
  const row=(i,score,tags,extra={})=>({
    id:ids[i],order:i,status:'done',score,display:String(score),book:{...full.book_info,tags:'备用'},
    categoryGender:0,fullTags:tags,firstChapterYear:'2026',lastChapterYear:'2026',...extra
  });
  h.rows().push(
    row(0,9,['快穿','系统']),row(1,8,['快穿'],{categoryGender:null}),
    row(2,7.9,['快穿']),row(3,9.1,['快穿']),row(4,8.7,['都市']),
    row(5,null,['快穿'],{status:'error',error:'HTTP 403'}),
    row(6,null,['快穿'],{scoreUnavailableBoth:true}),
    row(7,null,[],{status:'pending'}),
    row(8,0,[{Name:'零分'}])
  );
  h.ctx.fqIdScoreRender();
  assert.match(h.el('idscore-tag-options').innerHTML,/快穿/);
  assert.match(h.el('idscore-tag-options').innerHTML,/零分/);
  h.el('idscore-filter-tag').value='快';
  h.el('idscore-filter-min').value='8';
  h.el('idscore-filter-max').value='9';
  h.ctx.fqIdScoreFilterChange();
  assert.deepEqual(h.visible(),[ids[0],ids[1]]);
  h.el('idscore-filter-result').value='gender';
  h.ctx.fqIdScoreFilterChange();
  assert.deepEqual(h.visible(),[ids[1]]);
  assert.equal(h.rows().length,9);
  assert.equal(h.el('idscore-retry').disabled,false);
  const copied=[];
  h.ctx.navigator={clipboard:{writeText:async value=>copied.push(value)}};
  h.ctx.toast=()=>{};
  await h.ctx.fqIdScoreCopy(true);
  assert.deepEqual(copied,[ids[1]+'||8đ']);
  h.el('idscore-filter-result').value='score-error';
  h.el('idscore-filter-min').value='';
  h.el('idscore-filter-max').value='';
  h.ctx.fqIdScoreFilterChange();
  assert.deepEqual(h.visible(),[ids[5]]);
  h.el('idscore-filter-result').value='na';
  h.ctx.fqIdScoreFilterChange();
  assert.deepEqual(h.visible(),[ids[6]]);
  h.ctx.fqIdScoreResetFilters();
  assert.equal(h.visible().length,9);
  h.el('idscore-filter-max').value='0';
  h.ctx.fqIdScoreFilterChange();
  assert.deepEqual(h.visible(),[ids[8]]);
  h.el('idscore-filter-min').value='1';
  h.ctx.fqIdScoreFilterChange();
  assert.deepEqual(h.visible(),[]);
  assert.match(h.el('idscore-range-error').textContent,/tối thiểu/);
  assert.match(h.el('idscore-results').innerHTML,/Không có truyện/);
  h.ctx.fqIdScoreResetFilters();
  assert.equal(h.visible().length,9);
  assert.equal(h.el('idscore-range-error').textContent,'');
});

test('new filters do not restrict retry or cause a new scan of existing rows', async()=>{
  const calls=[];
  const h=harness(async id=>{calls.push(id);return full;},ids.slice(0,2));
  await h.ctx.fqIdScoreStart();
  h.rows()[1].categoryGender=null;
  h.el('idscore-filter-tag').value='no match';
  h.ctx.fqIdScoreFilterChange();
  assert.deepEqual(h.visible(),[]);
  calls.length=0;
  await h.ctx.fqIdScoreStart();
  assert.equal(calls.length,0);
  h.ctx.window.fqShareApiFetchBookPage=async id=>{calls.push(id);return {gender:0,tags:['Tag']};};
  await h.ctx.fqIdScoreStart(true);
  assert.deepEqual(calls,[ids[1]]);
  h.ctx.fqIdScoreResetFilters();
  assert.equal(h.visible().length,2);
});

test('WEB retry recovers chapter years and displays them even for a hidden book without metadata', async()=>{
  const h=harness(async()=>({score:'N/A',book_info:{}}),ids.slice(0,1));
  h.ctx.window.fqShareApiFetchBookPage=async()=>({first_chapter_time:1780162915,last_chapter_time:null});
  await h.ctx.fqIdScoreStart();
  assert.match(h.el('idscore-results').innerHTML,/Y-Y: chưa lấy đủ/);
  h.rows()[0].scoreUnavailableBoth=true;
  h.ctx.fqIdScoreRender();
  assert.equal(h.el('idscore-retry').disabled,false);
  let webCalls=0;
  h.ctx.window.fqShareApiFetchShareInfo=async()=>assert.fail('retry must not call Share API');
  h.ctx.window.fqShareApiFetchBookPage=async()=>{webCalls++;return {first_chapter_time:1780162915,last_chapter_time:1796195041};};
  await h.ctx.fqIdScoreStart(true);
  assert.equal(webCalls,1);
  assert.match(h.el('idscore-results').innerHTML,/class="book-time notranslate">2026-2026</);
  assert.doesNotMatch(h.el('idscore-results').innerHTML,/Y-Y: chưa lấy đủ/);
  assert.equal(h.rows()[0].score,null);
  assert.equal(h.el('idscore-retry').disabled,true);
});

test('complete result can be filtered by each gender without including incomplete rows', async()=>{
  const h=harness(async()=>full,ids.slice(0,4));
  await h.ctx.fqIdScoreStart();
  h.rows()[0].categoryGender=0;
  h.rows()[1].categoryGender=1;
  h.rows()[2].categoryGender=2;
  h.rows()[3].categoryGender=0;
  h.rows()[3].coverFailed=true;
  for (const [mode,expected] of [['complete',[ids[0],ids[1],ids[2]]],['complete-0',[ids[0]]],['complete-1',[ids[1]]],['complete-2',[ids[2]]]]) {
    h.el('idscore-filter-result').value=mode;
    h.ctx.fqIdScoreFilterChange();
    assert.deepEqual(h.visible(),expected);
  }
});

test('Vietnamese tag labels use catalog IDs for Share and WEB tags, preserve raw tags and support both search languages',async()=>{
  const h=harness(async id=>({...full,book_info:{...full.book_info,category_v2:id===ids[0]?
    [{Name:'快穿',ObjectId:24,Gender:0},{Name:'系统',ObjectId:19,Gender:0}]:
    [{Name:'未翻译',ObjectId:99999,Gender:1}]}}),ids.slice(0,3));
  h.ctx.CATEGORY_NAMES={24:'Mau xuyên',19:'Hệ thống',1015:'Nữ tần diễn sinh'};
  h.ctx.window.fqShareApiFetchBookPage=async id=>id===ids[1]?
    {tags:['女频衍生'],tag_categories:[{Name:'女频衍生',ObjectId:1015}],gender:1}:
    id===ids[2]?{tags:['系统'],gender:1}:{};
  await h.ctx.fqIdScoreStart();
  const html=h.el('idscore-results').innerHTML;
  assert.match(html,/Mau xuyên,Hệ thống/);
  assert.match(html,/Nữ tần diễn sinh/);
  assert.match(html,/未翻译/);
  assert.match(h.el('idscore-tag-options').innerHTML,/Hệ thống/);
  assert.match(h.el('idscore-tag-options').innerHTML,/Mau xuyên/);
  assert.doesNotMatch(h.el('idscore-tag-options').innerHTML,/快穿|系统|女频衍生/);
  assert.ok(h.rows()[0].fullTags.includes('快穿'));
  assert.ok(h.rows()[1].fullTags.includes('女频衍生'));
  for(const [query,expected] of [['mau xuyen',[ids[0]]],['快穿',[ids[0]]],['he thong',[ids[0],ids[2]]],['系统',[ids[0],ids[2]]],['Nữ tần diễn sinh',[ids[1]]]]) {
    h.el('idscore-filter-tag').value=query;
    h.ctx.fqIdScoreFilterChange();
    assert.deepEqual(h.visible(),expected);
  }
});
