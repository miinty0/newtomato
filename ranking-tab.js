'use strict';
let fqRankingReadSet = new Set();
let fqRankingKeywords = [];
const fqRankingPendingOrigins = new Map();
let fqRankingCleanupPolicy = null;
const FQ_RANK_PAGE_SIZE = 500;
const fqRankingState = { initialized: false, worker: null, pending: new Map(), books: [], entries: [], sections: [], section: 0, next: 0, more: false, version: '', session: '', generation: 0, busy: false, loaded: false, paused: false, signatures: new Set(), title: '', fetchedAt: '' };
const FQ_RANK_ORIGIN = 'https://fanqienovel.com';
const FQ_RANK_CHANNEL = 'wd-fq-bridge-v2';
const FQ_RANK_FIRST_TIME_CHANNEL = 'wd-fq-ranking-first-time-v1';
let fqRankingCategories = { male: [], female: [] };
let fqRankingSnapshot = null;
const fqRankEl = id => document.getElementById(id);

const FQ_RANK_FIRST_TIME_KEY = 'fq_ranking_first_chapter_times_v1';
const fqRankingFirstTimeCache = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(FQ_RANK_FIRST_TIME_KEY) || '{}');
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch (_) { return {}; }
})();
const fqRankingFirstTimePending = new Set();
let fqRankingFirstTimeWorker = null;
let fqRankingFirstTimeError = '';
let fqRankingFirstTimeFailures = [];
function fqRankingValidFirstTime(time) {
  const n = Number(time);
  return Number.isFinite(n) && n > 0 ? Math.floor(n >= 1e12 ? n / 1000 : n) : null;
}
function fqRankingApplyFirstTime(book) {
  const id = String(book.book_id ?? book.bookId ?? '');
  const time = fqRankingValidFirstTime(book.first_chapter_time) || fqRankingValidFirstTime(fqRankingFirstTimeCache[id]);
  if (time) { book.first_chapter_time = time; fqRankingFirstTimeCache[id] = time; }
  return book;
}
function fqRankingPersistFirstTimes() {
  try { localStorage.setItem(FQ_RANK_FIRST_TIME_KEY, JSON.stringify(fqRankingFirstTimeCache)); }
  catch (error) { console.warn('Không lưu được cache ngày chương đầu:', error); }
}
function fqRankingFirstTimeReport() {
  return {
    loaded: fqRankingState.books.length,
    cached: Object.keys(fqRankingFirstTimeCache).length,
    withTime: fqRankingState.books.filter(book => !!fqRankingValidFirstTime(book.first_chapter_time)).length,
    pending: fqRankingFirstTimePending.size,
    running: !!fqRankingFirstTimeWorker,
    batchRunning: fqRankingBatch.running,
    bridgeConnected: !!fqRankingState.worker && !fqRankingState.worker.closed,
    lastError: fqRankingFirstTimeError,
    recentFailures: fqRankingFirstTimeFailures.slice(0, 5)
  };
}
window.fqRankingFirstTimeReport = fqRankingFirstTimeReport;
function fqRankingApplyCleanup(books) {
  if (!fqRankingCleanupPolicy) return;
  const ids = new Set();
  for (const book of books || []) {
    const id = String(book.book_id ?? book.bookId ?? '');
    if (!id || fqRankingReadSet.has(id) || automaticReadHidden.has(id)) continue;
    const first = FqRankings.updateYear(book.first_chapter_time);
    const last = FqRankings.updateYear(book.last_chapter_time);
    if ((first !== null && first <= fqRankingCleanupPolicy.firstYear) ||
        (last !== null && last <= fqRankingCleanupPolicy.lastYear) ||
        (book.abstract_verified && fqRankingKeywords.some(word => String(book.abstract ?? '').includes(word)))) ids.add(id);
  }
  if (ids.size) queueReadIds(ids);
}
function fqRankingSkipFirstTime(id) {
  return fqRankingReadSet.has(id) || automaticReadHidden.has(id) || !!fqRankingValidFirstTime(fqRankingFirstTimeCache[id]);
}
function fqQueueRankingFirstTimes(books) {
  for (const book of books || []) fqRankingApplyFirstTime(book);
  fqRankingApplyCleanup(books);
  for (const id of fqRankingFirstTimePending) if (fqRankingSkipFirstTime(id)) fqRankingFirstTimePending.delete(id);
  for (const book of books || []) {
    fqRankingApplyFirstTime(book);
    const id = String(book.book_id ?? book.bookId ?? '');
    if (/^\d{10,}$/.test(id) && !fqRankingSkipFirstTime(id) && !fqRankingValidFirstTime(book.first_chapter_time)) {
      fqRankingFirstTimePending.add(id);
    }
  }
  // Never compete with the many ranking/score API calls made by "Chạy tất cả bảng".
  // Finish collecting the unique IDs first; then hydrate them in small batches.
  if (fqRankingBatch.running || !fqRankingState.worker || fqRankingState.worker.closed) return;
  if (fqRankingFirstTimeWorker || !fqRankingFirstTimePending.size || !dualClaimOrdinary('rankings')) return;
  fqRankingFirstTimeError = '';
  fqRankingFirstTimeFailures = [];
  const failedIds = new Set();
  let consecutiveEmptyBatches = 0;
  fqRankingFirstTimeWorker = (async () => {
    console.info('[Bảng Fanqie] Bắt đầu lấy ngày chương đầu, chờ:', fqRankingFirstTimePending.size);
    while (dualOrdinaryAllowed('rankings') && fqRankingFirstTimePending.size && !fqRankingBatch.running &&
      fqRankingState.worker && !fqRankingState.worker.closed) {
      for (const id of fqRankingFirstTimePending) if (fqRankingSkipFirstTime(id)) fqRankingFirstTimePending.delete(id);
      if (!fqRankingFirstTimePending.size) break;
      const batch = new Set();
      // Show dates on the current page before processing the rest of the rankings.
      for (const card of fqRankEl('rankings-books').querySelectorAll('.book-card[data-id]')) {
        const id = card.dataset.id;
        if (fqRankingFirstTimePending.has(id)) batch.add(id);
        if (batch.size === 9) break;
      }
      for (const id of fqRankingFirstTimePending) {
        if (batch.size === 9) break;
        batch.add(id);
      }
      const ids = [...batch];
      for (const id of ids) fqRankingFirstTimePending.delete(id);
      let data;
      try {
        data = await fqRankRequest('first-chapter-times', { bookIds: ids });
        if (!Array.isArray(data?.results)) throw new Error('Bridge không trả danh sách ngày chương đầu');
      } catch (error) {
        ids.forEach(id => fqRankingFirstTimePending.add(id));
        fqRankingFirstTimeError = String(error.message || error);
        console.warn('[Bảng Fanqie] Lỗi lấy ngày chương đầu; giữ nguyên queue:', fqRankingFirstTimeError);
        break;
      }
      let changed = false;
      const success = new Set();
      const failures = [];
      for (const row of data.results) {
        const id = String(row.book_id ?? '');
        if (!ids.includes(id)) continue;
        const time = fqRankingValidFirstTime(row.first_chapter_time);
        if (time) {
          fqRankingFirstTimeCache[id] = time;
          success.add(id);
          changed = true;
        } else failures.push({ book_id: id, error: String(row.error || 'Thiếu firstPassTime') });
      }
      for (const id of ids) if (!success.has(id) && !failures.some(x => x.book_id === id))
        failures.push({ book_id: id, error: 'Bridge không trả kết quả' });
      if (failures.length) {
        for (const row of failures) failedIds.add(row.book_id);
        fqRankingFirstTimeFailures = [...failures, ...fqRankingFirstTimeFailures].slice(0, 5);
        fqRankingFirstTimeError = failures[0].error;
        console.warn('[Bảng Fanqie] Ngày chương đầu bị lỗi:', failures.slice(0, 5));
      }
      if (changed) {
        fqRankingPersistFirstTimes();
        fqRankingState.books.forEach(fqRankingApplyFirstTime);
        fqRankingState.sections.forEach(section => (section.books || []).forEach(fqRankingApplyFirstTime));
        for (const row of qualifiedScoreScans.get('rankings')?.candidates || []) fqRankingApplyFirstTime(row.book);
        renderRankings();
      }
      console.info('[Bảng Fanqie] Đã lấy', success.size, '/', ids.length, 'ngày; cache:', Object.keys(fqRankingFirstTimeCache).length);
      consecutiveEmptyBatches = success.size ? 0 : consecutiveEmptyBatches + 1;
      if (consecutiveEmptyBatches >= 3) break;
    }
  })().catch(error => {
    fqRankingFirstTimeError = String(error.message || error);
    console.error('[Bảng Fanqie] Không thể tiếp tục cập nhật ngày chương đầu:', error);
  }).finally(() => {
    for (const id of failedIds) {
      if (!fqRankingSkipFirstTime(id)) fqRankingFirstTimePending.add(id);
    }
    fqRankingFirstTimeWorker = null;
  });
}
window.fqRetryRankingFirstTimes = () => fqQueueRankingFirstTimes(fqRankingState.books);


const FQ_RANK_TITLES = { peak: 'Đỉnh cao trên web', editor: 'Đề cử nữ tần trên web', reading: 'Đang đọc trên web', new: 'Truyện mới trên web' };
const fqRankHasHan = value => /[\u3400-\u9fff]/.test(String(value || ''));
function fqRankSectionName(title, i = 0) {
  const names = { '猜你想搜': 'Gợi ý tìm kiếm', '番茄热搜榜': 'Tìm kiếm nổi bật trên Cà Chua', '巅峰榜': 'Bảng đỉnh cao', '漫画榜': 'Bảng truyện tranh', '推荐': 'Đề cử', '番茄热搜': 'Tìm kiếm nổi bật', '热搜': 'Tìm kiếm nổi bật' };
  return names[title] || (fqRankHasHan(title) ? 'Mục đề cử ' + (i + 1) : title);
}
window.addEventListener('message', event => {
  const data = event.data;
  if (event.origin !== FQ_RANK_ORIGIN || event.source !== fqRankingState.worker || ![FQ_RANK_CHANNEL, FQ_RANK_FIRST_TIME_CHANNEL].includes(data?.__wdFqBridge) || data.kind !== 'response') return;
  const request = fqRankingState.pending.get(data.id);
  if (!request || data.__wdFqBridge !== request.channel) return;
  if (data.ok) request.resolve(data.result);
  else request.reject(new Error(data.error || 'Fanqie request lỗi'));
});

function fqRankRequest(action, payload = {}, timeout = 90000, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const worker = fqRankingState.worker;
  if (!worker || worker.closed) return Promise.reject(new Error('Bấm “Kết nối tab Fanqie”, đợi tab tải xong rồi lấy danh sách.'));
  const id = 'rank-' + crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const settle = callback => value => {
      clearTimeout(timer);
      fqRankingState.pending.delete(id);
      signal?.removeEventListener('abort', abort);
      callback(value);
    };
    const succeed = settle(resolve);
    const fail = settle(reject);
    const abort = () => fail(signal.reason);
    const timer = setTimeout(() => {
      fail(new Error('Fanqie không phản hồi. Kiểm tra kết nối và đợi tab Fanqie tải xong; dữ liệu cũ được giữ lại.'));
    }, timeout);
    const channel = action === 'first-chapter-times' ? FQ_RANK_FIRST_TIME_CHANNEL : FQ_RANK_CHANNEL;
    fqRankingState.pending.set(id, { resolve: succeed, reject: fail, channel });
    signal?.addEventListener('abort', abort, { once: true });
    try {
      worker.postMessage({ __wdFqBridge: channel, kind: 'request', id, action, payload }, FQ_RANK_ORIGIN);
    } catch (error) {
      fail(error);
    }
  });
}

async function fqConnectRankings() {
  fqRankingState.worker = window.open(FQ_RANK_ORIGIN + '/search', 'fq-ranking-worker');
  if (!fqRankingState.worker) { fqRankEl('fq-ranking-info').textContent = 'Trình duyệt chặn popup; cho phép mở tab Fanqie rồi thử lại.'; return; }
  fqRankEl('fq-ranking-info').textContent = 'Đang chờ kết nối tab Fanqie…';
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const result = await fqRankRequest('ping', {}, 2500);
      if (!result.capabilities?.includes('rank-filter-meta')) throw new Error('Kết nối Fanqie chưa hỗ trợ chức năng cần thiết.');
      if (!result.capabilities?.includes('first-chapter-times')) throw new Error('Fanqie Bridge quá cũ: cập nhật bản 4.2.12 trong Tampermonkey, tải lại tab Fanqie rồi kết nối lại để hiện năm chương đầu.');
      fqQueueRankingFirstTimes(fqRankingState.books);
      fqRankEl('fq-ranking-info').textContent = 'Đã kết nối Fanqie. Bấm “Lấy danh sách mới”.';
      return;
    } catch (error) {
      if (attempt === 11 || error.message.includes('Cần cập nhật')) { fqRankEl('fq-ranking-info').textContent = error.message; return; }
    }
  }
}

async function fqLoadRankingFilters() {
  const [read, keywords, policy] = await Promise.all([
    typeof loadSharedReadList === 'function' ? loadSharedReadList() : ghRaw('data/read.json'),
    ensureCleanupKeywords(true).then(() => cleanupAbstractKeywords),
    typeof ensureSharedCleanupPolicy === 'function' ? ensureSharedCleanupPolicy(true) : ghRaw('cleanup-policy.json')
  ]);
  if (![policy?.firstYear, policy?.lastYear].every(year => Number.isInteger(year) && year >= 1900 && year <= 2100)) throw new Error('cleanup-policy.json cần có firstYear và lastYear từ 1900 đến 2100.');
  fqRankingCleanupPolicy = policy;
  if (!Array.isArray(read) || !Array.isArray(keywords) || keywords.some(word => typeof word !== 'string')) throw new Error('Dữ liệu read/từ khóa dọn dẹp không hợp lệ');
  // Preserve in-flight local read updates while refreshing the data branch.
  fqRankingReadSet = new Set([...fqRankingReadSet, ...read.map(String)]);
  fqRankingKeywords = [...new Set(keywords.map(word => word.trim()).filter(Boolean))];
}
function fqRankVisibleCount() {
  return fqRankingState.entries.length || fqFilteredRankingBooks().length;
}
function fqRankRefillCurrentPage() {
  const target = (Number(booksPage.rankings) || 1) * FQ_RANK_PAGE_SIZE;
  if (!fqRankingState.loaded || !fqRankingState.more || fqRankingState.busy || fqRankingState.paused || fqRankVisibleCount() >= target) return;
  Promise.resolve().then(() => {
    if (!fqRankingState.busy && !fqRankingState.paused && fqRankingState.more && fqRankVisibleCount() < target) fqFetchRankings(true, target);
  });
}
// Successful live fetches are tracked per repository and Vietnam calendar day.
const fqRankingProgressMemory = new Map();
function fqRankingProgressDay(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
function fqRankingProgressStorageKey() {
  const repo = typeof CFG === 'undefined' ? '' : CFG.user + '/' + CFG.repo;
  return 'fq_ranking_runs:' + repo;
}
function fqLoadRankingProgress() {
  const day = fqRankingProgressDay();
  const key = fqRankingProgressStorageKey();
  const memoryKey = key + ':' + day;
  let saved = {};
  try {
    const value = JSON.parse(localStorage.getItem(key));
    if (value?.day === day && value.runs && typeof value.runs === 'object') saved = value.runs;
  } catch (_) {}
  const runs = { ...saved, ...(fqRankingProgressMemory.get(memoryKey) || {}) };
  fqRankingProgressMemory.set(memoryKey, runs);
  return { day, runs };
}
function fqRankingScopeKey(scope) {
  return JSON.stringify([scope.type, scope.period || '', String(scope.gender ?? ''), String(scope.categoryId ?? ''), String(scope.subTab ?? '')]);
}
function fqRankingRunScope(type = fqRankEl('fq-ranking-type').value, overrides = {}) {
  const value = id => fqRankEl('fq-ranking-' + id)?.value || '';
  const gender = String(overrides.gender ?? value('gender'));
  if (type === 'app-200') {
    const selected = String(overrides.subTab ?? value('subtab'));
    const subTab = selected === 'auto' || !selected ? gender === '1' ? '5' : gender === '0' ? '4' : '1' : selected;
    return { type, period: 'special', gender: subTab === '5' ? '1' : subTab === '4' ? '0' : gender, subTab, categoryId: '0' };
  }
  if (type.startsWith('app-')) return { type, period: String((overrides.period ?? value('period')) || 'daily'), gender, categoryId: '0' };
  if (['reading', 'new'].includes(type)) return { type, period: 'web', gender, categoryId: String(overrides.categoryId ?? value('category')) };
  return { type };
}
function fqRankingScopeDone(scope, runs = fqLoadRankingProgress().runs) {
  return Boolean(runs[fqRankingScopeKey(scope)]);
}
function fqRankingStandardScope(type, period, gender) {
  if (type === 'app-200') return fqRankingRunScope(type, { gender, subTab: 'auto' });
  return { type, period, gender: String(gender), categoryId: '0' };
}
function fqRankingPeriodDone(type, period, runs = fqLoadRankingProgress().runs) {
  return ['2', '1', '0'].every(gender => fqRankingScopeDone(fqRankingStandardScope(type, period, gender), runs));
}
function fqRankingBoardDone(type, runs = fqLoadRankingProgress().runs) {
  if (type === 'app-200') return fqRankingPeriodDone(type, 'special', runs);
  if (type.startsWith('app-')) return ['daily', 'weekly', 'monthly'].every(period => fqRankingPeriodDone(type, period, runs));
  if (['reading', 'new'].includes(type)) {
    return ['0', '1'].every(gender => {
      const categories = fqRankingCategories[gender === '0' ? 'female' : 'male'] || [];
      return categories.length > 0 && categories.every(row => fqRankingScopeDone({ type, period: 'web', gender, categoryId: String(row.id) }, runs));
    });
  }
  return fqRankingScopeDone({ type }, runs);
}
function fqMarkRankingRun(scope, startedDay) {
  const progress = fqLoadRankingProgress();
  if (startedDay !== progress.day) return;
  progress.runs[fqRankingScopeKey(scope)] = new Date().toISOString();
  fqRankingProgressMemory.set(fqRankingProgressStorageKey() + ':' + progress.day, progress.runs);
  try { localStorage.setItem(fqRankingProgressStorageKey(), JSON.stringify(progress)); }
  catch (error) { console.warn('Không lưu được dấu đã chạy Bảng Fanqie:', error); }
  fqRenderRankingChecks();
}
function fqRankingCheckLabel(option, checked) {
  if (!option.dataset.baseLabel) option.dataset.baseLabel = option.textContent.replace(/^✓\s*/, '');
  option.textContent = (checked ? '✓ ' : '') + option.dataset.baseLabel;
}
function fqRenderRankingChecks() {
  const typeSelect = fqRankEl('fq-ranking-type');
  if (!typeSelect?.options) return;
  const progress = fqLoadRankingProgress();
  const type = typeSelect.value;
  const current = fqRankingRunScope(type);
  for (const option of typeSelect.options) fqRankingCheckLabel(option, fqRankingBoardDone(option.value, progress.runs));
  const genderSelect = fqRankEl('fq-ranking-gender');
  for (const option of genderSelect.options || []) {
    const supported = type.startsWith('app-') || ['reading', 'new'].includes(type) && option.value !== '2';
    const scope = type === 'app-200'
      ? fqRankingStandardScope(type, 'special', option.value)
      : fqRankingRunScope(type, { gender: option.value });
    fqRankingCheckLabel(option, supported && fqRankingScopeDone(scope, progress.runs));
    option.disabled = ['reading', 'new'].includes(type) && option.value === '2';
  }
  for (const option of fqRankEl('fq-ranking-period')?.options || []) {
    fqRankingCheckLabel(option, type.startsWith('app-') && type !== 'app-200' && fqRankingPeriodDone(type, option.value, progress.runs));
  }
  for (const option of fqRankEl('fq-ranking-subtab')?.options || []) {
    const gender = ({ '1': '2', '4': '0', '5': '1' })[option.value] ?? current.gender;
    const scope = fqRankingRunScope('app-200', { subTab: option.value, gender });
    fqRankingCheckLabel(option, type === 'app-200' && fqRankingScopeDone(scope, progress.runs));
  }
  if (['reading', 'new'].includes(type)) for (const option of fqRankEl('fq-ranking-category')?.options || []) {
    fqRankingCheckLabel(option, fqRankingScopeDone(fqRankingRunScope(type, { categoryId: option.value }), progress.runs));
  }
  const info = fqRankEl('fq-ranking-run-checks');
  if (info) {
    const total = type === 'app-200' ? 3 : type.startsWith('app-') ? 9 : null;
    let completed = 0;
    if (total) for (const period of type === 'app-200' ? ['special'] : ['daily', 'weekly', 'monthly']) {
      for (const gender of ['2', '1', '0']) if (fqRankingScopeDone(fqRankingStandardScope(type, period, gender), progress.runs)) completed++;
    }
    info.textContent = '✓ Lấy dữ liệu thành công hôm nay (' + progress.day + ')' +
      (total ? ': ' + completed + '/' + total + ' lượt' : fqRankingScopeDone(current, progress.runs) ? ' · mục đang chọn đã chạy' : ' · mục đang chọn chưa chạy') +
      '. Chọn mục hoặc xem snapshot không tính là đã chạy.';
  }
}
function fqScheduleRankingCheckDayReset() {
  if (typeof setTimeout !== 'function') return;
  const now = Date.now(), dayMs = 86400000, offset = 7 * 3600000;
  const next = (Math.floor((now + offset) / dayMs) + 1) * dayMs - offset;
  const timer = setTimeout(() => { fqRenderRankingChecks(); fqScheduleRankingCheckDayReset(); }, Math.max(1000, next - now + 100));
  timer?.unref?.();
}
window.addEventListener('focus', () => fqRenderRankingChecks());
window.addEventListener('storage', event => { if (event.key === fqRankingProgressStorageKey()) fqRenderRankingChecks(); });
fqScheduleRankingCheckDayReset();

async function initRankings() {
  if (fqRankingState.initialized) { renderRankings(); fqQueueRankingFirstTimes(fqRankingState.books); return; }
  fqRankingState.initialized = true;
  fqRankEl('fq-ranking-info').textContent = 'Đang tải snapshot bảng Fanqie…';
  try {
    const [categories, snapshot] = await Promise.all([
      ghRaw('data/ranking-categories.json'),
      ghRaw('data/ranking-snapshot.json'),
      fqLoadRankingFilters()
    ]);
    fqRankingCategories = categories; fqRankingSnapshot = snapshot;
    fqRankingChanged(true);
    if (fqRankingState.worker && !fqRankingState.worker.closed) fqQueueRankingFirstTimes(fqRankingState.books);
  } catch (error) { fqRankingState.initialized = false; fqRankEl('fq-ranking-info').textContent = error.message; }
}

function fqRankingChanged(resetCategory = false) {
  if (fqRankingBatch.running) return;
  fqRankingBatch.aggregate = false;
  fqRankingBatch.remaining = [];
  fqRankingBatch.checkpoints.clear();
  fqRankEl('fq-ranking-retry').hidden = true;
  fqRankEl('fq-ranking-batch-info').textContent = '';
  qualifiedScoreScans.delete('rankings');
  fqRankingState.generation++;
  const type = fqRankEl('fq-ranking-type').value;
  const category = fqRankEl('fq-ranking-category');
  const rows = fqRankingCategories[fqRankEl('fq-ranking-gender').value === '0' ? 'female' : 'male'];
  if (resetCategory || !category.options.length) {
    category.replaceChildren(...rows.map(row => new Option(`${row.id} – ${fqRankHasHan(CATEGORY_NAMES[row.id] || row.name) ? "Thể loại " + row.id : CATEGORY_NAMES[row.id] || row.name}`, row.id)));
  }
  const isApp = type.startsWith('app-');
  if (type === 'app-200') {
    const subtab = fqRankEl('fq-ranking-subtab');
    if (resetCategory) subtab.value = 'auto';
    else if (['1', '4', '5'].includes(subtab.value)) fqRankEl('fq-ranking-gender').value = ({ '1': '2', '4': '0', '5': '1' })[subtab.value];
  }
  const usesCategory = ['reading', 'new'].includes(type);
  category.disabled = !usesCategory;
  category.hidden = !usesCategory;
  category.style.display = usesCategory ? '' : 'none';
  category.title = 'Thể loại chỉ áp dụng cho bảng Đang đọc/Truyện mới trên website';
  fqRankEl('fq-ranking-gender').disabled = !isApp && !['reading', 'new'].includes(type);
  if (!isApp && fqRankEl('fq-ranking-gender').value === '2') fqRankEl('fq-ranking-gender').value = '1';
  fqRankEl('fq-ranking-period').style.display = isApp && type !== 'app-200' ? '' : 'none';
  fqRankEl('fq-ranking-subtab').style.display = type === 'app-200' ? '' : 'none';
  fqRankingState.books = []; fqRankingState.entries = []; fqRankingState.sections = []; fqRankingState.more = false; fqRankingState.next = 0; fqRankingState.version = ''; fqRankingState.session = ''; fqRankingState.loaded = false; fqRankingState.paused = false; fqRankingState.signatures.clear();
  fqRankEl('fq-ranking-sections').replaceChildren(); fqRankEl('fq-ranking-words').replaceChildren();
  booksPage.rankings = 1;
  if (fqRankingSnapshot?.[type]) {
    const snapshot = fqRankingSnapshot[type];
    fqRankingState.books = FqRankings.unique(snapshot.books).filter(book => !fqRankingAlreadyRead(book)).map(fqRankingApplyFirstTime);
    fqRankEl('fq-ranking-info').textContent = `${FQ_RANK_TITLES[type] || fqRankSectionName(snapshot.title)} · Snapshot ${fqRankingSnapshot.fetched_at} · ${fqRankingState.books.length} truyện. Kết nối Fanqie để làm mới.`;
  } else fqRankEl('fq-ranking-info').textContent = 'Kết nối tab Fanqie rồi bấm “Lấy danh sách mới”.';
  fqRenderRankingChecks();
  renderRankings();
}

async function fqFetchRankings(append, targetOverride) {
  if (fqRankingBatch.running || fqRankingState.busy || append && !fqRankingState.more) return;
  if (!dualClaimOrdinary('rankings', !targetOverride)) return;
  if (!append) {
    fqRankingBatch.aggregate = false; fqRankingBatch.remaining = [];
    fqRankingBatch.checkpoints.clear();
    fqRankEl('fq-ranking-batch-info').textContent = '';
    fqRankEl('fq-ranking-retry').hidden = true;
    qualifiedScoreScans.delete('rankings');
  }
  const generation = fqRankingState.generation;
  const runScope = fqRankingRunScope();
  const runDay = fqRankingProgressDay();
  const type = fqRankEl('fq-ranking-type').value;
  const beforeCount = fqRankVisibleCount();
  const target = targetOverride || (append ? (Math.floor(beforeCount / FQ_RANK_PAGE_SIZE) + 1) * FQ_RANK_PAGE_SIZE : FQ_RANK_PAGE_SIZE);
  fqRankingState.busy = true; fqRankingState.paused = false;
  fqRankEl('fq-ranking-info').textContent = 'Đang cập nhật read và từ khóa dọn dẹp…';
  let pages = 0, failure = '';
  try {
    await fqLoadRankingFilters();
    if (generation !== fqRankingState.generation) return;
    const isApp = type.startsWith('app-');
    const gender = Number(fqRankEl('fq-ranking-gender').value);
    const tab = fqRankEl('fq-ranking-subtab').value;
    const subTab = tab === 'auto' || !tab ? (gender === 1 ? 5 : gender === 0 ? 4 : 1) : Number(tab);
    let offset = append ? fqRankingState.next : 0;
    let continuation = append;
    let session = append ? fqRankingState.session : '';
    let version = append ? fqRankingState.version : '';
    const signatures = append ? fqRankingState.signatures : new Set();
    do {
      fqRankEl('fq-ranking-info').textContent = `Đang bù card sau lọc · offset ${offset} · ${fqRankVisibleCount()}/${target}`;
      const result = await fqRankRequest(isApp ? 'app-rank-list' : type === 'landing' ? 'search-landing' : 'rank-list', isApp ? {
        algoType: Number(type.slice(4)), offset, categoryId: 0,
        gender: type === 'app-200' && subTab === 5 ? 1 : type === 'app-200' && subTab === 4 ? 0 : gender,
        period: type === 'app-200' ? 'daily' : fqRankEl('fq-ranking-period').value || 'daily',
        ...(type === 'app-200' ? { subTab } : {}), sessionId: session,
        requireAbstract: fqRankingKeywords.length > 0
      } : { type, offset, categoryId: fqRankEl('fq-ranking-category').value,
        gender: fqRankEl('fq-ranking-gender').value, rankVersion: version, requireAbstract: fqRankingKeywords.length > 0 });
      if (generation !== fqRankingState.generation) return;
      pages++;
      if (type === 'landing') {
        if (!Array.isArray(result.sections) || !result.sections.length) throw new Error('Trang tìm kiếm chưa trả danh sách; giữ dữ liệu cũ.');
        fqRankingState.sections = result.sections; fqRankingState.more = false; fqRankingState.section = 0;
        fqRankEl('fq-ranking-sections').replaceChildren(...result.sections.map((section, i) => {
          const button = document.createElement('button'); button.className = 'btn btn-outline btn-sm'; button.textContent = fqRankSectionName(section.title, i);
          button.onclick = () => fqSelectRankingSection(i); return button;
        }));
        fqRankingState.loaded = true; fqSelectRankingSection(0); fqMarkRankingRun(runScope, runDay); return;
      }
      if (!Array.isArray(result.books)) throw new Error('Phản hồi thiếu danh sách; giữ dữ liệu cũ.');
      const entries = Array.isArray(result.entries) ? result.entries : [];
      const entryMode = entries.length > 0 || continuation && fqRankingState.entries.length > 0;
      const rawIncoming = entryMode ? entries : FqRankings.unique(result.books, offset);
      const signature = (entryMode ? 'entries:' : 'books:') + rawIncoming.map(row => row.id || row.book_id).join('|');
      if (rawIncoming.length && signatures.has(signature)) {
        fqRankingState.more = false; failure = 'API lặp lại trang; đã dừng tải.'; break;
      }
      signatures.add(signature);
      const incoming = entryMode ? rawIncoming : rawIncoming.filter(book => !fqRankingAlreadyRead(book)).map(fqRankingApplyFirstTime);
      const previous = continuation ? (entryMode ? fqRankingState.entries : fqRankingState.books.filter(book => !fqRankingAlreadyRead(book))) : [];
      const seen = new Set();
      const merged = [...previous, ...incoming].filter(row => { const id = row.id || row.book_id; return !seen.has(id) && seen.add(id); });
      if (entryMode) { fqRankingState.entries = merged; fqRankingState.books = []; }
      else { fqRankingState.books = merged; fqRankingState.entries = []; }
      const next = Number(result.next_offset);
      fqRankingState.more = Boolean(result.has_more) && Number.isFinite(next) && next > offset && rawIncoming.length > 0;
      fqRankingState.next = Number.isFinite(next) ? next : offset;
      fqRankingState.session = session = result.session_id || session;
      fqRankingState.version = version = result.rank_version || version;
      fqRankingState.signatures = signatures;
      fqRankingState.loaded = true;
      if (!entryMode) fqQueueRankingFirstTimes(fqRankingState.books);
      fqRankingState.title = isApp ? result.title : FQ_RANK_TITLES[type] || fqRankSectionName(result.title) || type;
      fqRankingState.fetchedAt = result.fetched_at || '';
      if (!continuation) booksPage.rankings = 1;
      renderRankings();
      offset = fqRankingState.next; continuation = true;
    } while (fqRankVisibleCount() < target && fqRankingState.more && pages < 40);
    if (pages >= 40 && fqRankingState.more && fqRankVisibleCount() < target) {
      fqRankingState.paused = true; failure = 'Đã lấy 40 trang trong lượt này; bấm tải tiếp để tiếp tục.';
    }
    if (append && !targetOverride && beforeCount >= FQ_RANK_PAGE_SIZE && fqRankVisibleCount() > beforeCount) booksPage.rankings = Math.floor(beforeCount / FQ_RANK_PAGE_SIZE) + 1;
  } catch (error) { failure = fqRankingErrorMessage(error); fqRankingState.paused = true; }
  finally {
    fqRankingState.busy = false;
    if (generation === fqRankingState.generation) {
      if (pages > 0 && !failure && !fqRankingState.paused) fqMarkRankingRun(runScope, runDay);
      renderRankings();
      const count = fqRankVisibleCount();
      const pending = fqRankingKeywords.length ? fqRankingState.books.filter(book => !book.abstract_verified && !fqRankingReadSet.has(book.book_id)).length : 0;
      fqRankEl('fq-ranking-info').textContent = `${fqRankingState.title || 'Bảng Fanqie'} · ${count} mục sau lọc · 500 card/trang${!failure && !fqRankingState.more && count < target ? ' · nguồn đã hết hoặc không hỗ trợ tải tiếp' : ''}${pending ? ' · ' + pending + ' truyện thiếu tóm tắt, chưa hiển thị' : ''}${failure ? ' · ' + failure : ''}`;
    }
  }
}

function fqSelectRankingSection(index) {
  const section = fqRankingState.sections[index];
  if (!section) return;
  fqRankingState.section = index;
  fqRankingState.entries = [];
  fqRankingState.books = FqRankings.unique(section.books || []).filter(book => !fqRankingAlreadyRead(book)).map(fqRankingApplyFirstTime);
  fqQueueRankingFirstTimes(fqRankingState.books);
  booksPage.rankings = 1;
  fqRankEl('fq-ranking-info').textContent = `${fqRankSectionName(section.title, index)} · ${fqRankingState.books.length} truyện · danh sách rút gọn từ trang tìm kiếm`;
  fqRankEl('fq-ranking-words').replaceChildren(...(section.words || []).map(word => {
    const link = document.createElement('a'); link.className = 'btn btn-outline btn-sm'; link.textContent = word.word + (word.tag ? ' · ' + word.tag : '');
    link.href = FQ_RANK_ORIGIN + '/search/' + encodeURIComponent(word.word); link.target = '_blank'; link.rel = 'noopener'; return link;
  }));
  renderRankings();
}

function fqRankingBoardKey() {
  if (fqRankingBatch.aggregate) return 'batch:' + fqRankingBatch.serial;
  const value = id => fqRankEl('fq-ranking-' + id)?.value || '';
  const type = value('type');
  if (type === 'landing') return JSON.stringify([type, fqRankingState.section]);
  if (['reading', 'new'].includes(type)) return JSON.stringify([type, value('gender'), value('category')]);
  if (type.startsWith('app-')) return JSON.stringify([type, value('gender'), type === 'app-200' ? value('subtab') : value('period')]);
  return JSON.stringify([type]);
}
function fqSetPendingReadOrigin(bookId, tab, marked) {
  if (tab !== 'rankings') return;
  const id = String(bookId);
  if (marked) fqRankingPendingOrigins.set(id, fqRankingBoardKey());
  else fqRankingPendingOrigins.delete(id);
}
function fqRankPendingReadHidden(bookId) {
  if (typeof pendingRead === 'undefined') return false;
  const id = String(bookId);
  for (const [tab, ids] of Object.entries(pendingRead)) {
    if (!ids.has(id)) continue;
    if (tab !== 'rankings' || fqRankingPendingOrigins.get(id) !== fqRankingBoardKey()) return true;
  }
  return false;
}
function fqRankingAlreadyRead(book) {
  const id = String(book.book_id ?? book.bookId ?? '');
  return typeof isReadForList === 'function' ? isReadForList(book, fqRankingReadSet) : fqRankingReadSet.has(id) || automaticReadHidden.has(id);
}
function fqRankingBookAllowed(book) {
  const id = String(book.book_id);
  return !fqRankingAlreadyRead(book) && !fqRankPendingReadHidden(id) &&
    !FqRankings.cleanupReason(book, fqRankingKeywords, fqRankingCleanupPolicy?.lastYear ?? 2024) &&
    !(fqRankingCleanupPolicy && FqRankings.updateYear(book.first_chapter_time) !== null && FqRankings.updateYear(book.first_chapter_time) <= fqRankingCleanupPolicy.firstYear) &&
    (!fqRankingKeywords.length || book.abstract_verified);
}
function fqFilteredRankingBooks() {
  return filterByStatus(fqRankingState.books.filter(fqRankingBookAllowed));
}
function renderRankings() {
  fqRenderRankingChecks();
  const root = fqRankEl('rankings-books');
  if (!root) return;
  fqRankingApplyCleanup(fqRankingState.books);
  registerBooks(fqRankingState.books);
  syncCategoryScoreControl('rankings');
  if (!fqRankingState.entries.length && renderQualifiedScorePage('rankings')) {
    fqRankEl('fq-ranking-more').style.display = fqRankingState.more ? '' : 'none';
    return;
  }
  root.dataset.qualifiedPaging = '';
  if (fqRankingState.entries.length) {
    unobserveScoresIn(root);
    const page = renderPagination('rankings', fqRankingState.entries.length);
    const esc = value => String(value || '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
    root.innerHTML = fqRankingState.entries.slice(page.start, page.end).map((entry, i) => {
      const cover = /^https:\/\//.test(entry.cover_url) ? `<img class="book-thumb" src="${esc(entry.cover_url)}" alt="" loading="lazy">` : '';
      const label = { author: 'Tác giả', video: 'Phát sóng', hotword: 'Từ khóa' }[entry.kind] || 'Nội dung';
      return `<div class="book-card">${cover}<div class="book-rank">#${page.start + i + 1} · ${label}</div><a class="book-title" href="${FQ_RANK_ORIGIN}/search/${encodeURIComponent(entry.query)}" target="_blank" rel="noopener">${esc(entry.title)}</a><div>${esc(entry.detail)}</div></div>`;
    }).join('');
    fqRankEl('fq-ranking-more').style.display = fqRankingState.more ? '' : 'none';
    fqRankEl('rankings-read-bar').style.display = 'none';
    fqRankRefillCurrentPage();
    return;
  }
  const books = fqFilteredRankingBooks();
  registerBooks(books); unobserveScoresIn(root);
  const page = renderPagination('rankings', books.length);
  const visible = books.slice(page.start, page.end);
  root.innerHTML = visible.map(book => bookCardHTML(book, 'rankings', fqRankingReadSet)).join('') || '<div class="state-box">Chưa có truyện phù hợp trong danh sách này.</div>';
  loadScoresForCards(visible, root);
  fqRankEl('fq-ranking-more').style.display = fqRankingState.more ? '' : 'none';
  updateReadBar('rankings');
  fqRankRefillCurrentPage();
}
async function fqCopyRankings() {
  if (fqRankingState.entries.length) { toast('Bảng này không có ID truyện.', 'err'); return; }
  await copyQualifiedBookIds('rankings');
}

async function fqDiagnoseRankingCategory(categoryId = 24, algoType = 135) {
  categoryId = Number(categoryId);
  algoType = Number(algoType);
  if (!Number.isInteger(categoryId) || categoryId < 1 || categoryId > 10000) throw new Error('Category ID phải từ 1 đến 10000');
  if (![135, 116].includes(algoType)) throw new Error('Lệnh này dùng cho bảng theo thể loại 135 hoặc 116');
  const gender = Number(fqRankEl('fq-ranking-gender').value);
  const period = fqRankEl('fq-ranking-period').value || 'daily';
  const results = [];
  for (const category of [0, categoryId]) {
    try {
      const result = await fqRankRequest('app-rank-probe', { algoType, categoryId: category, gender, period, offset: 0 });
      const data = result.raw?.data || {};
      const view = data.cell_view || {};
      const books = new Map();
      function walk(cell) {
        if (!cell || typeof cell !== 'object') return;
        for (const book of cell.book_data || []) {
          const id = String(book.book_id ?? book.bookId ?? '');
          if (id && !books.has(id)) books.set(id, { id, category: book.category ?? book.category_id ?? null });
        }
        for (const child of cell.cell_data || []) walk(child);
      }
      walk(view);
      const hints = [];
      function scan(value, path = 'data', depth = 0) {
        if (!value || typeof value !== 'object' || depth > 5 || hints.length >= 50) return;
        for (const [key, child] of Object.entries(value)) {
          if (key === 'book_data') continue;
          if (/category|genre|rank_sub|filter|tab/i.test(key) && child != null && ['string', 'number', 'boolean'].includes(typeof child)) {
            hints.push({ path: path + '.' + key, value: String(child).slice(0, 200) });
          }
          if (child && typeof child === 'object') scan(child, path + '.' + key, depth + 1);
          if (hints.length >= 50) break;
        }
      }
      scan(data);
      const params = Object.fromEntries(['algo_type', 'category_id', 'rank_sub_info_id', 'rank_sub_info_type', 'genre_type', 'list_type', 'gender_list_type']
        .map(key => [key, result.params?.[key] ?? null]));
      results.push({
        requestedCategory: category, ok: result.ok, error: result.error || null, params,
        returnedAlgo: view.algo ?? null, firstPageBookCount: books.size,
        firstBooks: [...books.values()].slice(0, 15), nextOffset: data.next_offset ?? null,
        hasMore: data.has_more ?? null, viewKeys: Object.keys(view),
        cells: (result.cells || []).slice(0, 30).map(cell => ({ path: cell.path, title: cell.title, books: cell.books, keys: cell.keys })),
        metadataHints: hints,
      });
    } catch (error) { results.push({ requestedCategory: category, ok: false, error: error.message }); }
  }
  const ids = result => (result.firstBooks || []).map(book => book.id);
  const first = ids(results[0]), second = ids(results[1]);
  const report = {
    algoType, gender, period, comparison: {
      sameFirstPageIds: first.length > 0 && first.length === second.length && first.every((id, i) => id === second[i]),
      overlappingSampleIds: first.filter(id => second.includes(id)).length,
    }, results,
  };
  window.fqLastCategoryDiagnostic = report;
  console.log('FQ_CATEGORY_DIAGNOSTIC\n' + JSON.stringify(report, null, 2));
  return report;
}
window.fqDiagnoseRankingCategory = fqDiagnoseRankingCategory;


function fqRankingErrorMessage(error) {
  const message = String(error?.message || error || 'Lỗi tải');
  if (/chưa trả truyện|thiếu danh sách/.test(message)) return 'Chưa có dữ liệu';
  if (/trang tiếp theo|next_offset|phân trang/i.test(message)) return 'Lỗi phân trang';
  if (/lặp lại trang/.test(message)) return 'Trang bị lặp';
  if (/bảng khác/.test(message)) return 'Sai bảng';
  if (/không phản hồi|timeout/i.test(message)) return 'Fanqie không phản hồi';
  return message.replace(/;.*$/, '').slice(0, 80);
}
function fqRankingFailureSummary(failures) {
  if (!failures.length) return '';
  const counts = new Map();
  for (const row of failures) counts.set(row.reason, (counts.get(row.reason) || 0) + 1);
  const groups = [...counts].sort((a, b) => b[1] - a[1]);
  return ' · ' + groups.slice(0, 3).map(([reason, count]) => count + ' ' + reason.toLowerCase()).join(' · ') +
    (groups.length > 3 ? ' · lỗi khác' : '');
}

// Batch results stay separate from the selector values: switching a selector
// returns to its individual board; score/status/read redraws preserve the union.
// These APP boards have been observed to return next_offset: 0 while still accepting offsets.
const FQ_RANK_ZERO_OFFSET_BOARDS = new Set(['app-146', 'app-135', 'app-201', 'app-116']);
const FQ_RANK_APP_PAGE_STEP = 12; // Match the page size requested by Fanqie Bridge.
const FQ_RANK_MAX_ESTIMATED_PAGES = 8;
const fqRankingBatch = {
  running: false, controller: null, aggregate: false, serial: 0,
  remaining: [], checkpoints: new Map(), total: 0, completed: 0
};
function fqRankingBatchScopes(mode) {
  if (mode === 'retry') return fqRankingBatch.remaining.filter(scope => scope.type !== 'app-205');
  if (mode === 'scope') return [fqRankingRunScope()];
  const types = mode === 'all' ? [...fqRankEl('fq-ranking-type').options].map(option => option.value) : [fqRankEl('fq-ranking-type').value];
  const scopes = types.filter(type => type !== 'app-205').flatMap(type => {
    if (type === 'app-200') return ['2', '0', '1'].map(gender => fqRankingStandardScope(type, 'special', gender));
    if (type.startsWith('app-')) return ['daily', 'weekly', 'monthly'].flatMap(period =>
      ['2', '0', '1'].map(gender => fqRankingStandardScope(type, period, gender)));
    if (['reading', 'new'].includes(type)) return ['0', '1'].flatMap(gender =>
      (fqRankingCategories[gender === '0' ? 'female' : 'male'] || []).map(row => ({ type, period: 'web', gender, categoryId: String(row.id) })));
    return [{ type }];
  });
  if (mode !== 'all') return scopes;
  // Stable grouping: all female boards, then shared boards, then male boards.
  const group = scope => scope.type === 'editor' || scope.gender === '0' ? 0 : scope.gender === '1' ? 2 : 1;
  return [0, 1, 2].flatMap(priority => scopes.filter(scope => group(scope) === priority));
}
function fqRankingBatchLabel(scope) {
  const option = [...fqRankEl('fq-ranking-type').options].find(row => row.value === scope.type);
  return [option?.dataset.baseLabel || option?.textContent || scope.type,
    ({ daily: 'ngày', weekly: 'tuần', monthly: 'tháng' })[scope.period],
    ({ '2': 'Toàn bộ', '1': 'Nam tần', '0': 'Nữ tần' })[scope.gender],
    scope.categoryId && scope.categoryId !== '0' ? 'thể loại ' + scope.categoryId : ''].filter(Boolean).join(' · ');
}
function fqRankingBatchControls(running) {
  document.querySelectorAll('#tab-rankings .filter-bar select, #tab-rankings .filter-bar button:not([data-fq-copy]), [data-fq-bulk]').forEach(el => {
    if (running) { el.dataset.fqWasDisabled = el.disabled ? '1' : '0'; el.disabled = true; }
    else { el.disabled = el.dataset.fqWasDisabled === '1'; delete el.dataset.fqWasDisabled; }
  });
  fqRankEl('fq-ranking-stop').hidden = !running;
  fqRankEl('fq-ranking-retry').hidden = running || !fqRankingBatch.remaining.length;
}
function fqStopRankingBatch() {
  if (!fqRankingBatch.controller) return;
  fqRankEl('fq-ranking-batch-info').textContent = 'Đang dừng lấy bảng để chuyển sang lấy năm chương đầu…';
  fqRankingBatch.controller.abort();
}
async function fqRunRankingBatch(mode) {
  if (fqRankingBatch.running || fqRankingState.busy) return;
  if (!dualClaimOrdinary('rankings', true)) return;
  if (!fqRankingState.initialized) { await initRankings(); if (!fqRankingState.initialized) return; }
  if (!fqRankingState.worker || fqRankingState.worker.closed) {
    toast('Kết nối tab Fanqie trước khi chạy hàng loạt.', 'err'); return;
  }
  const scopes = fqRankingBatchScopes(mode);
  if (!scopes.length) { toast('Không có mục để chạy.', 'err'); return; }
  fqRankingBatch.running = true;
  fqRankingBatch.controller = new AbortController();
  const { signal } = fqRankingBatch.controller;
  const stopped = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  fqRankingBatch.aggregate = true;
  fqRankingBatch.remaining = [];
  fqRankingState.generation++;
  fqRankingState.busy = true;
  fqRankingState.more = false;
  const union = new Map();
  if (mode === 'retry') {
    for (const book of fqRankingState.books) if (!fqRankingAlreadyRead(book)) union.set(String(book.book_id), book);
  } else {
    fqRankingBatch.serial++;
    fqRankingBatch.total = scopes.length;
    fqRankingBatch.completed = 0;
    fqRankingBatch.checkpoints.clear();
    fqRankingState.books = [];
    fqRankingState.entries = [];
    fqRankingState.sections = [];
    fqRankEl('fq-ranking-sections').replaceChildren();
    fqRankEl('fq-ranking-words').replaceChildren();
    qualifiedScoreScans.delete('rankings');
    fqRankEl('rankings-books').dataset.qualifiedPaging = '';
    booksPage.rankings = 1;
    unobserveScoresIn(fqRankEl('rankings-books'));
    fqRankEl('rankings-books').innerHTML = '<div class="state-box">Đang gom truyện từ các bảng…</div>';
    clearPagination('rankings');
    fqRankEl('fq-ranking-more').style.display = 'none';
  }
  fqRankingBatchControls(true);
  const runDay = fqRankingProgressDay();
  const failures = [];
  let index = 0, connectionPaused = false;
  const pruneReadUnion = () => {
    for (const [id, book] of union) if (fqRankingAlreadyRead(book)) union.delete(id);
  };
  const addBooks = async raw => {
    pruneReadUnion();
    for (const book of FqRankings.unique(raw || []).filter(book => !fqRankingAlreadyRead(book)).map(fqRankingApplyFirstTime)) {
      const previous = union.get(book.book_id);
      // Do not discard a verified abstract when another ranking lacks it.
      union.set(book.book_id, previous?.abstract_verified && !book.abstract_verified ? previous : book);
    }
    fqRankingState.books = [...union.values()];
    fqQueueRankingFirstTimes(fqRankingState.books);
    renderRankings();
    // Score and draw each received page before requesting the next source page.
    // Keep the page visible and reuse the same scan as the union grows.
    await Promise.race([qualifiedScoreScans.get('rankings')?.scanPromise, stopped]);
    pruneReadUnion();
    fqRankingState.books = [...union.values()];
  };
  try {
    await Promise.race([fqLoadRankingFilters(), stopped]);
    for (; index < scopes.length && !signal.aborted; index++) {
      const scope = scopes[index];
      const scopeKey = fqRankingScopeKey(scope);
      const checkpoint = fqRankingBatch.checkpoints.get(scopeKey);
      let { offset, session, version, signatures, seenItems, estimatedOffset } = checkpoint || {
        offset: 0, session: '', version: '', signatures: new Set(),
        seenItems: FQ_RANK_ZERO_OFFSET_BOARDS.has(scope.type) ? new Set() : null,
        estimatedOffset: false
      };
      let scopeComplete = false, estimatedPages = 0;
      try {
        do {
          fqRankEl('fq-ranking-batch-info').textContent = `${mode === 'retry' ? 'Đang chạy tiếp' : 'Đang chạy'} ${index + 1}/${scopes.length} · ${fqRankingBatchLabel(scope)} · offset ${offset} · ${union.size} ID chưa Read duy nhất`;
          const isApp = scope.type.startsWith('app-');
          const result = await fqRankRequest(isApp ? 'app-rank-list' : scope.type === 'landing' ? 'search-landing' : 'rank-list', isApp ? {
            algoType: Number(scope.type.slice(4)), offset, categoryId: 0, gender: Number(scope.gender),
            period: scope.type === 'app-200' ? 'daily' : scope.period,
            ...(scope.type === 'app-200' ? { subTab: Number(scope.subTab) } : {}),
            sessionId: session, requireAbstract: fqRankingKeywords.length > 0
          } : { type: scope.type, offset, categoryId: scope.categoryId || '0', gender: scope.gender || '1', rankVersion: version, requireAbstract: fqRankingKeywords.length > 0 }, undefined, signal);
          if (scope.type === 'landing') {
            if (!Array.isArray(result.sections) || !result.sections.length) throw new Error('Trang tìm kiếm thiếu danh sách');
            for (const section of result.sections) await addBooks(section.books);
            scopeComplete = true;
            break;
          }
          if (!Array.isArray(result.books)) throw new Error('Phản hồi thiếu danh sách');
          const entries = Array.isArray(result.entries) ? result.entries : [];
          const bookIds = result.books.map(book => book.book_id ?? book.bookId);
          const entryIds = entries.map(row => row.id || row.query || row.title);
          const signature = JSON.stringify([bookIds.map(String), entryIds]);
          const next = Number(result.next_offset);
          const nextSession = result.session_id || session;
          const estimateNext = Boolean(seenItems && result.has_more && next === 0 && nextSession);
          const itemKeys = seenItems ? [
            ...bookIds.filter(Boolean).map(id => 'book:' + id),
            ...entryIds.filter(Boolean).map(id => 'entry:' + id)
          ] : [];
          if (result.has_more && (estimatedOffset || estimateNext) && !itemKeys.some(key => !seenItems.has(key))) {
            throw new Error('Phân trang: Fanqie vẫn báo còn trang nhưng offset ' + offset + ' không trả mục mới; đã giữ kết quả tìm được');
          }
          if ((result.books.length || entries.length) && signatures.has(signature)) throw new Error('API lặp lại trang; chưa lấy hết mục này');
          await addBooks(result.books);
          if (!result.has_more) {
            scopeComplete = true;
            break;
          }
          if ((!estimateNext && (!Number.isFinite(next) || next <= offset)) || (!result.books.length && !entries.length)) {
            throw new Error('API báo còn dữ liệu nhưng không trả trang tiếp theo hợp lệ');
          }
          signatures.add(signature);
          if (seenItems) for (const key of itemKeys) seenItems.add(key);
          if (estimatedOffset) estimatedPages++;
          offset = estimateNext ? offset + FQ_RANK_APP_PAGE_STEP : next;
          estimatedOffset = estimateNext;
          session = nextSession;
          version = result.rank_version || version;
          fqRankingBatch.checkpoints.set(scopeKey, { offset, session, version, signatures, seenItems, estimatedOffset });
          if (estimateNext && estimatedPages >= FQ_RANK_MAX_ESTIMATED_PAGES) {
            throw new Error('Phân trang: đã đạt giới hạn lượt thử offset; có thể chạy tiếp từ offset ' + offset);
          }
        } while (!signal.aborted);
        if (!scopeComplete) break;
        fqMarkRankingRun(scope, runDay);
        fqRankingBatch.completed++;
        fqRankingBatch.checkpoints.delete(scopeKey);
      } catch (error) {
        if (signal.aborted && error === signal.reason) break;
        const reason = fqRankingErrorMessage(error);
        failures.push({ scope: { ...scope }, offset, error: error.message, reason });
        if (!fqRankingState.worker || fqRankingState.worker.closed || reason === 'Fanqie không phản hồi') {
          connectionPaused = true;
          break;
        }
        fqRankingBatch.remaining.push(scope);
      }
    }
  } catch (error) { failures.push({ error: error.message, reason: fqRankingErrorMessage(error) }); }
  finally {
    // Resume the interrupted scope and untouched scopes before retrying earlier errors.
    fqRankingBatch.remaining = [...scopes.slice(index), ...fqRankingBatch.remaining];
    fqRankingBatch.running = false;
    fqRankingBatch.controller = null;
    fqRankingState.busy = false;
    fqRankingState.loaded = true;
    fqRankingState.paused = true;
    fqRankingBatchControls(false);
    pruneReadUnion();
    fqRankingState.books = [...union.values()];
    const status = connectionPaused ? 'Đã tạm dừng do mất phản hồi' : signal.aborted ? 'Đã dừng lấy bảng' : 'Kết thúc lượt chạy';
    fqRankEl('fq-ranking-batch-info').textContent = `${status} · thành công ${fqRankingBatch.completed}/${fqRankingBatch.total} mục · ${union.size} ID chưa Read duy nhất · ${fqRankingBatch.remaining.length} mục lỗi/chưa xong` + fqRankingFailureSummary(failures) +
      (connectionPaused ? ' · Khi kết nối ổn định, bấm “Thử lại mục lỗi / chưa xong” để chạy tiếp.' : '');
    window.fqRankingBatchErrors = failures;
    if (failures.length) console.warn('Bảng Fanqie — chi tiết lỗi:', failures);
    try {
      renderRankings();
    } finally {
      fqQueueRankingFirstTimes(fqRankingState.books);
    }
  }
}


