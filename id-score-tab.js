'use strict';

const FQ_ID_SCORE_WORKERS = 8;
const fqIdScoreYearFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric' });
const fqIdScoreYear = time => fmtTime(time, fqIdScoreYearFormat);
const fqIdScoreState = { rows: [], running: false, stopped: false, page: 1, timer: null, note: '', phase: '', yearsRunning: false, cleanupPolicy: null, stopSignal: null, unreadOnly: false, retryStats: null, filters: { tag: '', result: 'all', min: '', max: '' }, tagIds: new Map() };
const fqIdScoreEl = id => document.getElementById('idscore-' + id);

function fqIdScoreParse(text) {
  const matches = String(text).match(/\d+/g) || [];
  const valid = matches.filter(id => /^\d{15,22}$/.test(id));
  const ids = [...new Set(valid)]; // Keep IDs as strings: they exceed JS safe integers.
  return { ids, duplicates: valid.length - ids.length };
}

// Do not fall back to a stale read list in unread-only mode.
async function fqIdScoreLoadReadIds() {
  try {
    const list = await ghRaw('data/read.json');
    if (!Array.isArray(list) || list.some(id =>
      (typeof id !== 'string' && !Number.isSafeInteger(id)) || !/^\d{15,22}$/.test(String(id)))) {
      throw new Error('Danh sách ID không hợp lệ.');
    }
    return new Set([...list.map(String), ...automaticReadQueue, ...automaticReadInFlight]);
  } catch (error) {
    throw new Error('Không tải được read.json: ' + error.message + '. Chưa bắt đầu quét.');
  }
}

function fqIdScoreChooseStart(select) {
  const mode = select.value;
  select.value = '';
  if (mode === 'all' || mode === 'unread') return fqIdScoreStart(false, false, mode === 'unread');
}

async function fqIdScoreLoadCleanupPolicy() {
  const response = await fetch('./cleanup-policy.json', { cache: 'no-store' });
  if (!response.ok) throw new Error('cleanup-policy.json HTTP ' + response.status);
  const policy = await response.json();
  if (![policy?.firstYear, policy?.lastYear].every(year => Number.isInteger(year) && year >= 1900 && year <= 2100)) {
    throw new Error('cleanup-policy.json cần có firstYear và lastYear từ 1900 đến 2100.');
  }
  return policy;
}

function fqIdScoreCleanupHidden(row) {
  if (row.cleanupByYear || row.cleanupByAgeScore || cleanupKeywordReadIds.has(row.id)) return true;
  if (row.status === 'done' && !fqIdScoreMetadataMissing(row) && row.firstChapterTime != null && typeof qualifiesForAutomaticRead === 'function' && qualifiesForAutomaticRead(row.firstChapterTime, row.score)) {
    row.cleanupByAgeScore = true;
    queueReadIds(new Set([row.id]));
    return true;
  }
  if (considerCleanupRead(row.book, row.id) || considerCleanupRead({ abstract: row.shareInfo?.sub_text }, row.id)) return true;
  // Use dates from this run. Cached last-update dates may predate a new chapter.
  const policy = fqIdScoreState.cleanupPolicy;
  if (row.chapterYearsLoading || !policy) return false;
  const { firstChapterYear, lastChapterYear } = row;
  const oldFirst = firstChapterYear && Number(firstChapterYear) <= policy.firstYear;
  const oldLast = lastChapterYear && Number(lastChapterYear) <= policy.lastYear;
  if (!oldFirst && !oldLast) return false;
  row.cleanupByYear = true;
  queueReadIds(new Set([row.id]));
  return true;
}

function fqIdScoreTags(row) {
  const tags = [];
  for (const source of [row.fullTags, row.book?.tags]) {
    const values = Array.isArray(source) ? source : String(source ?? '').split(/[,，]/);
    for (const value of values) {
      const tag = String(typeof value === 'object' ? value?.Name ?? value?.name ?? '' : value ?? '').trim();
      if (tag) tags.push(tag);
    }
  }
  return [...new Set(tags)];
}

// The index already loads categories_1-2000.json into CATEGORY_NAMES.
function fqIdScoreRememberCategories(row, categories) {
  try {
    if (typeof categories === 'string') categories = JSON.parse(categories);
  } catch (_) { return; }
  if (!Array.isArray(categories)) return;
  for (const category of categories) {
    const name = String(category?.Name ?? category?.name ?? '').trim();
    const id = Number(category?.ObjectId ?? category?.object_id ?? category?.id ?? category?.Id);
    if (!name || !Number.isSafeInteger(id) || id <= 0) continue;
    if (!row.tagIds) row.tagIds = new Map();
    row.tagIds.set(name, id);
    fqIdScoreState.tagIds.set(name, id);
  }
}

function fqIdScoreLearnRowTags(row) {
  const categories = row.book?.category_v2 ?? row.book?.categoryV2;
  if (row.tagCategorySource !== categories) {
    row.tagCategorySource = categories;
    fqIdScoreRememberCategories(row, categories);
  }
  if (row.tagBookSource !== row.book?.tags) {
    row.tagBookSource = row.book?.tags;
    fqIdScoreRememberCategories(row, row.book?.tags);
  }
  if (row.tagFullSource !== row.fullTags) {
    row.tagFullSource = row.fullTags;
    fqIdScoreRememberCategories(row, row.fullTags);
  }
}

function fqIdScoreTranslatedTag(row, tag) {
  const id = row.tagIds?.get(tag) ?? fqIdScoreState.tagIds.get(tag);
  const translated = typeof CATEGORY_NAMES !== 'undefined' && id ? CATEGORY_NAMES[id] : '';
  return String(translated || tag);
}

function fqIdScoreNormalizeTag(value) {
  return String(value ?? '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');
}

function fqIdScoreRange() {
  const { min, max } = fqIdScoreState.filters;
  const low = min === '' ? null : Number(min);
  const high = max === '' ? null : Number(max);
  const invalid = [low, high].some(value => value !== null && (!Number.isFinite(value) || value < 0 || value > 10)) ||
    (low !== null && high !== null && low > high);
  return { low, high, invalid };
}

function fqIdScoreMatchesResult(row, result) {
  if (result === 'all') return true;
  if (result === 'retry') return fqIdScoreNeedsRetry(row);
  if (result === 'score-error') return row.status === 'error';
  if (result === 'na') return row.status === 'done' && row.score == null;
  if (result === 'pending') return ['pending', 'loading', 'deferred'].includes(row.status);
  const missing = row.status === 'done' ? fqIdScoreMissingFields(row) : [];
  if (result === 'errors') return row.status === 'error' || missing.length > 0;
  if (result === 'metadata') return missing.length > 0;
  if (result === 'complete' || /^complete-[012]$/.test(result)) {
    const complete = row.status === 'done' && row.score != null && !missing.length;
    return complete && (result === 'complete' || row.categoryGender === Number(result.slice(-1)));
  }
  return missing.includes(result);
}

function fqIdScoreMatchesFilters(row) {
  const book = row.book || {};
  if (typeof bookMatchesStoryType === 'function' && !bookMatchesStoryType(book, row.fullTags)) return false;
  if (typeof statusFilter !== 'undefined' && statusFilter !== 'all' && statusFilter !== 'Hidden') {
    const creation = String(book.creation_status ?? '');
    const status = creation === '0' ? 'Completed' : creation === '1' ? 'Ongoing' : book.status;
    if (status !== statusFilter) return false;
  }
  const { tag, result } = fqIdScoreState.filters;
  if (tag) {
    const query = fqIdScoreNormalizeTag(tag);
    if (!fqIdScoreTags(row).some(value =>
      fqIdScoreNormalizeTag(value).includes(query) || fqIdScoreNormalizeTag(fqIdScoreTranslatedTag(row, value)).includes(query))) return false;
  }
  if (!fqIdScoreMatchesResult(row, result)) return false;
  const { low, high, invalid } = fqIdScoreRange();
  if (invalid) return false;
  if (low !== null || high !== null) {
    if (row.status !== 'done' || !Number.isFinite(row.score)) return false;
    if (low !== null && row.score < low || high !== null && row.score > high) return false;
  }
  return true;
}

function fqIdScoreFilterChange() {
  const state = fqIdScoreState;
  state.filters = {
    tag: (fqIdScoreEl('filter-tag')?.value || '').trim(),
    result: fqIdScoreEl('filter-result')?.value || 'all',
    min: fqIdScoreEl('filter-min')?.value ?? '',
    max: fqIdScoreEl('filter-max')?.value ?? ''
  };
  state.page = 1;
  fqIdScoreRender();
}

function fqIdScoreResetFilters() {
  for (const [id, value] of [['filter-tag', ''], ['filter-result', 'all'], ['filter-min', ''], ['filter-max', '']]) {
    const el = fqIdScoreEl(id);
    if (el) el.value = value;
  }
  fqIdScoreFilterChange();
}

function fqIdScoreRenderTagOptions(rows) {
  const list = fqIdScoreEl('tag-options');
  if (!list) return;
  const tags = [...new Set(rows.flatMap(row => fqIdScoreTags(row).map(tag => fqIdScoreTranslatedTag(row, tag))))].sort((a, b) => a.localeCompare(b, 'vi'));
  const html = tags.map(tag => `<option value="${escapeHTML(tag)}"></option>`).join('');
  if (list.innerHTML !== html) list.innerHTML = html;
}

function fqIdScoreSorted(applyFilters = true) {
  const group = row => row.status === 'done' ? (row.score === null ? 1 : 0) : row.status === 'error' ? 2 : 3;
  const readCount = row => {
    const raw = row.book?.read_count;
    if (raw == null || String(raw).trim() === '') return -1;
    const count = Number(raw);
    return Number.isFinite(count) && count >= 0 ? count : -1;
  };
  return fqIdScoreState.rows.filter(row => !row.manuallyHidden && !fqIdScoreCleanupHidden(row) && (!applyFilters || fqIdScoreMatchesFilters(row))).sort((a, b) =>
    group(a) - group(b) || (group(a) === 0 ? (b.score - a.score || readCount(b) - readCount(a)) : 0) || a.order - b.order);
}

function fqIdScoreCoverUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    const cover = url.pathname.match(/(?:^|\/)novel-pic\/([^/~]+)/);
    return cover ? 'https://p6-novel.byteimg.com/thumb/novel-pic/' + cover[1] : url.href;
  } catch (_) { return ''; }
}

function fqIdScoreChapterYears(row) {
  const knownBook = _bookRegistry[row.id];
  const lastYear = row.lastChapterYear || fqIdScoreYear(knownBook?.last_chapter_time);
  const firstYear = row.firstChapterYear || fqIdScoreYear(knownBook?.first_chapter_time) ||
    fqIdScoreYear(fqRankingFirstTimeCache[row.id]);
  return [lastYear, firstYear];
}

function fqIdScoreMetadataMissing(row) {
  return row.status === 'done' && !Object.keys(row.book || {}).length;
}

function fqIdScoreMissingFields(row) {
  const b = row.book || {};
  const present = v => v != null && String(v).trim() !== '';
  return [
    ![0, 1, 2].includes(row.categoryGender) && 'gender',
    !(Array.isArray(row.fullTags) && row.fullTags.length) && 'full tag',
    (!fqIdScoreCoverUrl(b.thumb_url) || row.coverFailed) && 'ảnh bìa',
    fqIdScoreChapterYears(row).some(y => !y) && 'Y-Y',
    !present(b.abstract || row.shareInfo?.sub_text) && 'abstract',
    !present(b.book_name || b.book_short_name || row.shareInfo?.text) && 'tên truyện',
    !present(b.author) && 'tác giả',
    !present(b.serial_count) && 'số chương',
    !present(b.creation_status) && 'trạng thái'
  ].filter(Boolean);
}

// A stopped run must release its UI/workers even if a Share/WEB call is
// still pending. The shared queue keeps counting actual in-flight calls.
const fqIdScoreStoppedRequest = new Error('Đã dừng trước khi hoàn tất yêu cầu.');
function fqIdScoreResetStop() {
  const state = fqIdScoreState;
  state.stopped = false;
  const signal = { cancelled: false };
  signal.promise = new Promise(resolve => { signal.resolve = resolve; });
  state.stopSignal = signal;
}
function fqIdScoreRequest(work, kind = 'id-score') {
  const signal = fqIdScoreState.stopSignal;
  const request = dualScoreRequest(() => {
    if (signal?.cancelled) throw fqIdScoreStoppedRequest;
    return work();
  }, kind);
  return signal ? Promise.race([
    request,
    signal.promise.then(() => { throw fqIdScoreStoppedRequest; })
  ]) : request;
}

function fqIdScoreNeedsRetry(row) {
  if (row.status === 'done' && row.score === null && row.scoreUnavailableBoth) return fqIdScoreNeedsYears(row);
  return row.status !== 'done' || row.score == null || fqIdScoreMissingFields(row).length > 0;
}

function fqIdScoreCoverFailed(img) {
  const row = fqIdScoreState.rows.find(r => r.id === img.dataset.id);
  const wasVisible = row && fqIdScoreMatchesFilters(row);
  if (row) row.coverFailed = true;
  if (row && wasVisible !== fqIdScoreMatchesFilters(row)) fqIdScoreScheduleRender();
  img.style.display = 'none';
  img.nextElementSibling.hidden = false;
  if (!fqIdScoreState.running && row && fqIdScoreNeedsRetry(row)) {
    fqIdScoreEl('retry').disabled = false;
    if (fqIdScoreEl('bridge')) fqIdScoreEl('bridge').disabled = false;
  }
}

function fqIdScoreCoverLoaded(img) {
  const row = fqIdScoreState.rows.find(r => r.id === img.dataset.id);
  if (row && row.coverFailed) {
    const wasVisible = fqIdScoreMatchesFilters(row);
    row.coverFailed = false;
    if (wasVisible !== fqIdScoreMatchesFilters(row)) fqIdScoreScheduleRender();
    fqIdScoreEl('retry').disabled = fqIdScoreState.running || !fqIdScoreSorted(false).some(fqIdScoreNeedsRetry);
    if (fqIdScoreEl('bridge')) fqIdScoreEl('bridge').disabled = fqIdScoreEl('retry').disabled;
  }
}

function fqIdScoreMergeMeta(row, response) {
  const book = response?.book_info || response?.data?.book_info;
  if (book && typeof book === 'object' && !Array.isArray(book)) {
    row.book = { ...row.book, ...Object.fromEntries(Object.entries(book).filter(([k, v]) =>
      v != null && String(v).trim() !== '' && (k !== 'thumb_url' || fqIdScoreCoverUrl(v)))) };
    if (fqIdScoreCoverUrl(book.thumb_url)) row.coverFailed = false;
  }
  // Share API may itself contain category metadata.
  try {
    const categories = typeof book?.category_v2 === 'string' ? JSON.parse(book.category_v2) : book?.category_v2;
    if (Array.isArray(categories) && categories.length) {
      fqIdScoreRememberCategories(row, categories);
      const tags = categories.map(c => typeof c?.Name === 'string' ? c.Name.trim() : '').filter(Boolean);
      if (tags.length) row.fullTags = [...new Set([...(row.fullTags || []), ...tags])];
      const counts = [0, 0, 0];
      for (const c of categories) if ([0, 1, 2, '0', '1', '2'].includes(c?.Gender)) counts[Number(c.Gender)]++;
      const gender = counts[0] || counts[1] ? (counts[0] > counts[1] ? 0 : 1) : counts[2] === categories.length ? 2 : null;
      if ([0, 1, 2].includes(gender)) row.categoryGender = gender;
    }
  } catch (_) {}
  fqIdScoreRememberCategories(row, response?.tag_categories);
  const share = response?.share_info || response?.data;
  if (share && typeof share === 'object') row.shareInfo = { ...row.shareInfo, ...Object.fromEntries(Object.entries(share).filter(([, v]) => v != null && String(v).trim() !== '')) };
  const first = Number(book?.first_chapter_time || response?.first_chapter_time);
  if (!row.fanqieFirstYear && Number.isFinite(first) && first > 0) row.firstChapterTime = first >= 1e12 ? Math.floor(first / 1000) : first;
  row.firstChapterYear = row.fanqieFirstYear || fqIdScoreYear(book?.first_chapter_time) || fqIdScoreYear(response?.first_chapter_time) || row.firstChapterYear;
  row.lastChapterYear = row.fanqieLastYear || fqIdScoreYear(book?.last_chapter_time) || fqIdScoreYear(response?.last_chapter_time) ||
    fqIdScoreYear(book?.last_chapter_first_pass_time) || fqIdScoreYear(book?.last_chapter_update_time) || fqIdScoreYear(book?.last_publish_time) || row.lastChapterYear;
}

async function fqIdScoreRetryMissing(useBridge = false) {
  const state = fqIdScoreState;
  const rows = fqIdScoreSorted(false).filter(fqIdScoreNeedsRetry);
  if (!rows.length) return fqIdScoreRender();
  const bridge = window.fqShareApiFetchBridgeMeta;
  if (useBridge ? typeof bridge !== 'function' :
    typeof window.fqShareApiFetchBookPage !== 'function' && typeof window.fqShareApiFetchChapterTimes !== 'function') {
    toast('Cập nhật Fanqie Share API Score Bridge rồi tải lại trang.', 'err');
    return;
  }
  state.running = true;
  fqIdScoreResetStop();
  state.phase = useBridge ? 'bridge' : 'web';
  const stats = state.retryStats = {
    [useBridge ? 'bridge' : 'web']: { done: 0, errors: 0, genderFixed: 0, genderMissing: 0, total: rows.length }
  };
  fqIdScoreRender();
  try {
    if (!useBridge) {
      // Manual retry starts directly at WEB, regardless of previous Share results.
      await fqIdScoreLoadYears(new Map(), rows, stats.web, true);
      return;
    }
    // The APP relay is explicitly requested and remains serial.
    for (const row of rows) {
      if (state.stopped) break;
      if (row.manuallyHidden || fqIdScoreCleanupHidden(row)) continue;
      const lackedGender = ![0, 1, 2].includes(row.categoryGender);
      try {
        const response = await fqIdScoreRequest(() => bridge(row.id, { knownScore: row.score }), '');
        fqIdScoreMergeMeta(row, response);
        if ([0, 1, 2].includes(response?.gender)) row.categoryGender = response.gender;
        if (Array.isArray(response?.tags) && response.tags.length) row.fullTags = [...new Set([...(row.fullTags || []), ...response.tags])];
        const value = String(response && typeof response === 'object' ? response.score ?? '' : response ?? '').trim();
        if (!fqIdScoreApplyRetryScore(row, value) && row.score == null) {
          row.scoreUnavailableBoth = row.shareScoreNA === true && /^N\/?A$/i.test(value);
          row.status = row.scoreUnavailableBoth ? 'done' : 'error';
          row.display = row.scoreUnavailableBoth ? 'N/A' : row.display;
          row.error = row.scoreUnavailableBoth ? '' : 'Bridge không có score.';
        }
        stats.bridge.done++;
        if (lackedGender) {
          if ([0, 1, 2].includes(row.categoryGender)) stats.bridge.genderFixed++;
          else stats.bridge.genderMissing++;
        }
      } catch (error) {
        if (error !== fqIdScoreStoppedRequest) {
          stats.bridge.done++;
          stats.bridge.errors++;
          if (row.score == null) { row.status = 'error'; row.error = String(error?.message || error); }
          console.warn('[Score theo ID] Bridge', row.id, error);
        }
      }
      fqIdScoreScheduleRender();
    }
  } finally {
    state.running = false;
    state.yearsRunning = false;
    state.phase = '';
    clearTimeout(state.timer);
    state.timer = null;
    fqIdScoreRender();
  }
}

// Never overwrite a known score during a metadata retry.
function fqIdScoreApplyRetryScore(row, raw) {
  if (row.score != null && Number.isFinite(row.score)) return true;
  const value = String(raw ?? '').trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) || Number(value) > 10) return false;
  row.score = Number(value);
  row.display = value;
  row.status = 'done';
  row.error = '';
  row.scoreUnavailableBoth = false;
  return true;
}

function fqIdScoreNeedsYears(row) {
  return (row.status === 'done' || row.status === 'error') && fqIdScoreChapterYears(row).some(year => !year);
}

async function fqIdScoreLoadYears(scoreReady = new Map(), candidates = fqIdScoreSorted(false), stats = null, forceWeb = false) {
  const state = fqIdScoreState;
  const fetchPage = window.fqShareApiFetchBookPage;
  const fetchDetails = fetchPage || window.fqShareApiFetchChapterTimes;
  if (typeof fetchDetails !== 'function') return;
  const needsPage = row => forceWeb || !row.chapterYearsChecked || fqIdScoreMissingFields(row).some(f => ['gender', 'full tag', 'Y-Y'].includes(f));
  const rows = candidates.filter(needsPage);
  if (!rows.length) return;

  state.yearsRunning = true;
  fqIdScoreScheduleRender();
  let next = 0;
  const worker = async () => {
    while (!state.stopped && next < rows.length) {
      const row = rows[next++];
      await scoreReady.get(row.id)?.promise;
      if (state.stopped || row.manuallyHidden || fqIdScoreCleanupHidden(row) || !needsPage(row)) continue;
      row.chapterYearsLoading = true;
      const lackedGender = ![0, 1, 2].includes(row.categoryGender);
      try {
        const details = await fqIdScoreRequest(() => fetchDetails(row.id), 'id-web');
        if (forceWeb) {
          fqIdScoreMergeMeta(row, details);
          if (!fqIdScoreApplyRetryScore(row, details?.score) && row.status !== 'done') {
            row.status = 'error';
            row.error = 'WEB không có score; thử qua Bridge.';
          }
        }
        fqIdScoreRememberCategories(row, details?.tag_categories);
        if (Array.isArray(details?.tags) && details.tags.length) row.fullTags = [...new Set([...(row.fullTags || []), ...details.tags])];
        if ([0, 1, 2].includes(details?.gender)) row.categoryGender = details.gender;
        row.fanqieLastYear = fqIdScoreYear(details?.last_chapter_time) || row.fanqieLastYear;
        row.fanqieFirstYear = fqIdScoreYear(details?.first_chapter_time) || row.fanqieFirstYear;
        if (row.fanqieFirstYear && Number(details?.first_chapter_time) > 0) {
          const time = Number(details.first_chapter_time);
          row.firstChapterTime = time >= 1e12 ? Math.floor(time / 1000) : time;
        }
        row.lastChapterYear = row.fanqieLastYear || row.lastChapterYear;
        row.firstChapterYear = row.fanqieFirstYear || row.firstChapterYear;
        if (stats) {
          stats.done++;
          if (lackedGender) {
            if ([0, 1, 2].includes(row.categoryGender)) stats.genderFixed++;
            else stats.genderMissing++;
          }
        }
      } catch (error) {
        if (error !== fqIdScoreStoppedRequest) {
          if (stats) { stats.done++; stats.errors++; }
          if (forceWeb && row.score == null && row.status !== 'done') {
            row.status = 'error';
            row.error = String(error?.message || error);
          }
          console.warn('[Score theo ID] Lỗi tải trang truyện Fanqie', row.id, error);
        }
      }
      if (!state.stopped) row.chapterYearsChecked = true;
      row.chapterYearsLoading = false;
      fqIdScoreCleanupHidden(row);
      fqIdScoreScheduleRender();
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(FQ_ID_SCORE_WORKERS, rows.length) }, worker));
  } finally {
    state.yearsRunning = false;
    fqIdScoreScheduleRender();
  }
}

function fqIdScoreBookHTML(row) {

  const book = row.book || {};
  const cover = fqIdScoreCoverUrl(book.thumb_url);
  const fieldText = value => value && typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value ?? '');
  const title = book.book_name || book.book_short_name || row.shareInfo?.text || row.id;
  const abstract = book.abstract || row.shareInfo?.sub_text || '';
  const [lastYear, firstYear] = fqIdScoreChapterYears(row);
  const years = row.chapterYearsChecked && fqIdScoreNeedsYears(row)
    ? 'Y-Y: chưa lấy đủ'
    : [lastYear, firstYear].filter(Boolean).join('-');
  fqIdScoreLearnRowTags(row);
  const tags = fqIdScoreTags(row).map(tag => {
    const label = fqIdScoreTranslatedTag(row, tag);
    return typeof cleanupTagLabel === 'function' && cleanupTagLabel(tag) !== tag ? 'Read? ' + label : label;
  }).join(',');
  if (fqIdScoreMetadataMissing(row)) return `<a href="https://fanqienovel.com/page/${row.id}" target="_blank" rel="noopener noreferrer">${escapeHTML(row.id)}</a><p style="color:var(--muted);font-size:12px">Chưa có thông tin truyện.</p>${tags ? `<div style="font-size:12px;color:var(--muted)">Tag: ${escapeHTML(tags)}</div>` : ''}${years ? `<div class="book-time notranslate">${years}</div>` : ''}`;
  const chapters = Number(book.serial_count) > 1000 ? '+1k' : book.serial_count;
  const status = String(book.creation_status) === '0' ? 'Hoàn thành' : String(book.creation_status) === '1' ? 'Còn tiếp' : book.creation_status;
  const stats = [
    book.author ? authorLinkHTML(book.author) : '',
    chapters != null && chapters !== '' ? `${escapeHTML(fieldText(chapters))} chương` : '',
    escapeHTML(fieldText(status)),
    row.categoryGender === 0 ? 'Nữ tần' : row.categoryGender === 1 ? 'Nam tần' : row.categoryGender === 2 ? 'gender=2' : (row.chapterYearsChecked || (!window.fqShareApiFetchBookPage && (row.status === 'done' || row.status === 'error'))) ? 'gender=lỗi' : '',
  ].filter(Boolean).join(' · ');

  return `<div style="display:flex;gap:14px;align-items:flex-start">
    <div style="width:76px;flex-shrink:0">${cover ? `<img src="${escapeHTML(cover)}" alt="Bìa ${escapeHTML(title)}" loading="lazy" referrerpolicy="no-referrer" style="display:block;width:76px;height:108px;object-fit:cover;border-radius:6px;background:var(--tag-bg)" data-id="${escapeHTML(row.id)}" onload="fqIdScoreCoverLoaded(this)" onerror="fqIdScoreCoverFailed(this)"><span hidden>Không tải được bìa</span>` : '<span style="font-size:12px;color:var(--muted)">Chưa có bìa</span>'}</div>
    <div style="flex:1;min-width:0">
      <a href="https://fanqienovel.com/page/${row.id}" target="_blank" rel="noopener noreferrer" style="font-weight:600;font-size:16px">${escapeHTML(title)}</a>
      <div style="font:11px monospace;color:var(--muted);margin:3px 0 8px">${row.id}</div>
      ${stats ? `<div style="font-size:12px;color:var(--muted)">${stats}</div>` : ''}
      ${tags ? `<div style="font-size:12px;color:var(--muted);overflow-wrap:anywhere">Tag: ${escapeHTML(tags)}</div>` : ''}
      ${years ? `<div class="book-time notranslate">${years}</div>` : ''}
      ${abstract ? `<p style="white-space:pre-wrap;overflow-wrap:anywhere;margin:10px 0">${escapeHTML(abstract)}</p>` : ''}
    </div>
  </div>`;
}

function fqIdScoreRender() {
  const state = fqIdScoreState;
  const allRows = fqIdScoreSorted(false);
  for (const row of allRows) fqIdScoreLearnRowTags(row);
  const sorted = allRows.filter(fqIdScoreMatchesFilters);
  fqIdScoreRenderTagOptions(allRows);
  const invalidRange = fqIdScoreRange().invalid;
  const rangeError = fqIdScoreEl('range-error');
  if (rangeError) rangeError.textContent = invalidRange ? 'Score từ 0–10; điểm tối thiểu không được lớn hơn tối đa.' : '';
  const done = allRows.filter(row => row.status === 'done').length;
  const errors = allRows.filter(row => row.status === 'error').length;
  const pending = allRows.filter(row => row.status === 'pending' || row.status === 'loading' || row.status === 'deferred').length;
  const numeric = allRows.filter(row => row.status === 'done' && row.score !== null).length;
  const retryCount = allRows.filter(fqIdScoreNeedsRetry).length;
  const metadataRetry = allRows.filter(row => row.status === 'done' && row.score != null && fqIdScoreNeedsRetry(row)).length;
  const scoreRetry = retryCount - metadataRetry;
  const retryProgress = state.retryStats ? Object.entries(state.retryStats)
    .map(([name, source]) => [`${name === 'web' ? 'WEB' : 'Bridge'}: ${source.done}/${source.total} đã thử`, source.errors ? `${source.errors} lỗi request` : '', source.genderFixed ? `+ ${source.genderFixed} gender` : ''].filter(Boolean).join(', '))
    .join(' · ') : '';
  const progress = state.phase === 'preparing' ? 'Chuẩn bị' : state.phase === 'bridge' ? 'Bridge' :
    state.phase === 'web' ? 'Thử lại WEB' : state.phase === 'initial' ?
      (state.yearsRunning ? 'Share API + WEB' : 'Share API') : state.yearsRunning ? 'WEB' : 'Đang xử lý';
  const statusText = state.running ? (state.stopped ? 'Đang dừng…' : progress) : state.stopped ? 'Đã dừng' : 'Sẵn sàng';
  const summary = [
    statusText,
    allRows.length ? `${done + errors}/${allRows.length} đã quét` : '',
    numeric ? `${numeric} có điểm` : '',
    done - numeric ? `${done - numeric} N/A` : '',
    errors ? `${errors} lỗi` : '',
    pending ? `${pending} chưa quét` : '',
    sorted.length !== allRows.length ? `Hiện ${sorted.length}/${allRows.length}` : '',
    !state.running && scoreRetry ? `${scoreRetry} cần thử lại điểm` : '',
    !state.running && metadataRetry ? `${metadataRetry} thiếu thông tin` : '',
    retryProgress,
    state.note,
    state.rows.length && !state.cleanupPolicy ? 'Chưa tải cấu hình cleanup' : '',
    allRows.length && !state.running && !window.fqShareApiFetchBookPage && !window.fqShareApiFetchChapterTimes ? 'Chưa có công cụ WEB' : '',
  ];
  fqIdScoreEl('info').textContent = summary.filter(Boolean).join(' · ');
  fqIdScoreEl('start').disabled = state.running;
  fqIdScoreEl('input').disabled = state.running;
  fqIdScoreEl('clear').disabled = state.running;
  fqIdScoreEl('stop').disabled = !state.running || state.stopped;
  fqIdScoreEl('retry').disabled = state.running || !retryCount;
  if (fqIdScoreEl('bridge')) fqIdScoreEl('bridge').disabled = state.running || !retryCount;
  const copyable = sorted.some(row => row.status === 'done' || row.status === 'error');
  fqIdScoreEl('copy').disabled = !copyable;
  fqIdScoreEl('copy-table').disabled = !copyable;
  const pages = Math.max(1, Math.ceil(sorted.length / 200));
  state.page = Math.min(pages, Math.max(1, state.page));
  const start = (state.page - 1) * 200;
  for (const position of ['pages', 'pages-bottom']) {
    const el = fqIdScoreEl(position);
    if (el) el.innerHTML = fqIdScorePaginationHTML(sorted.length, state.page, pages, position === 'pages-bottom');
  }
  fqIdScoreEl('results').innerHTML = sorted.slice(start, start + 200).map((row, index) => {
    const status = row.status === 'done' ? (row.score === null ? (row.scoreUnavailableBoth ? 'Chưa có điểm (đã thử hai nguồn)' : 'Chưa có điểm – cần thử lại') : fqIdScoreMissingFields(row).length ? 'Thiếu: ' + fqIdScoreMissingFields(row).join(', ') : 'Xong') : row.status === 'error' ? row.error : row.status === 'loading' ? 'Đang lấy…' : row.status === 'deferred' ? 'Chờ Bridge' : 'Chờ';
    return `<tr style="vertical-align:top;border-bottom:1px solid var(--border)"><td style="padding:12px 8px">${start + index + 1}<button type="button" class="btn btn-outline btn-sm" style="display:block;margin-top:8px" onclick="fqIdScoreHide(${htmlJSString(row.id)})" title="Ẩn truyện và bỏ qua khi copy ID">Ẩn</button><button type="button" class="btn-read${pendingRead.idscore.has(row.id) ? ' marked' : ''}" style="display:block;margin-top:8px" onclick="fqIdScoreToggleRead(${htmlJSString(row.id)})" title="Đánh dấu đã đọc">${pendingRead.idscore.has(row.id) ? '✓' : '+'}</button></td><td style="padding:12px 8px;min-width:300px;max-width:750px">${fqIdScoreBookHTML(row)}</td><td style="padding:12px 8px;font-weight:700;white-space:nowrap">${row.status === 'done' ? (row.score === null ? 'N/A' : escapeHTML(row.display)) : '—'}</td><td style="padding:12px 8px;font-size:12px">${escapeHTML(status)}</td></tr>`;
  }).join('') || (allRows.length ? '<tr><td colspan="4" style="text-align:center;padding:24px;color:var(--muted)">Không có truyện phù hợp bộ lọc.</td></tr>' : '');
}

function fqIdScoreScheduleRender() {
  if (fqIdScoreState.timer !== null) return;
  fqIdScoreState.timer = setTimeout(() => {
    fqIdScoreState.timer = null;
    fqIdScoreRender();
  }, 150);
}

function fqIdScoreToggleRead(id) {
  id = String(id);
  const selected = pendingRead.idscore;
  if (selected.has(id)) selected.delete(id);
  else selected.add(id);
  updateReadBar('idscore');
  fqIdScoreRender();
}

function fqIdScoreSubmitRead() {
  const ids = new Set(pendingRead.idscore);
  if (!ids.size) return;
  for (const row of fqIdScoreState.rows) {
    if (ids.has(row.id)) row.manuallyHidden = true;
  }
  showReadQueueResult(queueReadIds(ids));
  fqIdScoreRender();
}

function fqIdScoreHide(id) {
  const row = fqIdScoreState.rows.find(row => row.id === String(id));
  if (!row) return;
  row.manuallyHidden = true;
  fqIdScoreRender();
}

function fqIdScorePaginationHTML(total, current, pages, footer) {
  if (!total) return '';
  const button = (page, label, title, disabled = false, active = false) =>
    `<button type="button" class="pagination-btn${active ? ' active' : ''}" onclick="fqIdScoreSetPage(${page}, ${footer})" title="${title}" ${disabled ? 'disabled' : ''}${active ? ' aria-current="page"' : ''}>${label}</button>`;
  const wanted = [...new Set([1, pages, current - 1, current, current + 1])].filter(n => n >= 1 && n <= pages).sort((a,b) => a-b);
  let buttons = '', previous = 0;
  for (const page of wanted) {
    if (previous && page - previous > 1) buttons += '<span class="pagination-ellipsis">…</span>';
    buttons += button(page, page, 'Trang ' + page, page === current, page === current);
    previous = page;
  }
  return `<span class="pagination-info">Trang ${current}/${pages} · ${total} ID</span>` +
    button(1, '«', 'Trang đầu', current === 1) + button(current - 1, '‹', 'Trang trước', current === 1) +
    buttons + button(current + 1, '›', 'Trang sau', current === pages) + button(pages, '»', 'Trang cuối', current === pages);
}

function fqIdScoreSetPage(page, footer = false) {
  fqIdScoreState.page = page;
  fqIdScoreRender();
  if (footer) fqIdScoreEl('pages')?.scrollIntoView?.({ block: 'start' });
}
function fqIdScorePage(delta) { fqIdScoreSetPage(fqIdScoreState.page + delta); }
function fqIdScoreStop() {
  const state = fqIdScoreState;
  state.stopped = true;
  if (state.stopSignal) {
    state.stopSignal.cancelled = true;
    state.stopSignal.resolve();
  }
  fqIdScoreRender();
}
function fqIdScoreClear() {
  if (fqIdScoreState.running) return;
  fqIdScoreState.rows = [];
  fqIdScoreState.stopped = false;
  fqIdScoreState.note = '';
  fqIdScoreState.unreadOnly = false;
  fqIdScoreState.retryStats = null;
  fqIdScoreRender();
}

async function fqIdScoreStart(retry = false, useBridge = false, unreadOnly = false) {
  const state = fqIdScoreState;
  if (state.running || state.yearsRunning) return;
  const parsed = retry ? null : fqIdScoreParse(fqIdScoreEl('input').value);
  const filterRead = retry ? state.unreadOnly : unreadOnly;
  if (parsed && !parsed.ids.length) { toast('Không tìm thấy ID Fanqie hợp lệ.', 'err'); return; }
  // Lock before async preflight; Stop also works during cleanup loading.
  state.running = true;
  fqIdScoreResetStop();
  state.phase = 'preparing';
  fqIdScoreRender();
  let policy, readIds;
  try {
    [, policy, readIds] = await Promise.all([
      ensureCleanupKeywords(true),
      fqIdScoreLoadCleanupPolicy().catch(error => {
        console.warn('[Score theo ID] Lỗi tải cấu hình cleanup', error);
        return null;
      }),
      filterRead ? fqIdScoreLoadReadIds() : Promise.resolve(null),
    ]);
  } catch (error) {
    toast('Không thể chuẩn bị lượt quét: ' + error.message, 'err');
    return;
  } finally {
    state.running = false;
    state.phase = '';
    fqIdScoreRender();
  }
  if (state.stopped) return;
  const candidates = parsed ? parsed.ids.filter(id => !readIds?.has(id)) : null;
  const fetchScore = window.fqShareApiFetchShareInfo;
  if (!retry && candidates.length && typeof fetchScore !== 'function') { toast('Cập nhật công cụ Fanqie score lên 1.5.1 rồi tải lại trang để lấy trực tiếp Share API.', 'err'); return; }
  state.cleanupPolicy = policy;
  state.unreadOnly = filterRead;
  state.retryStats = null;
  if (retry) {
    state.note = '';
    // Retry in the same mode, including a fresh read-list check.
    if (readIds) {
      const before = state.rows.length;
      state.rows = state.rows.filter(row => !readIds.has(row.id));
      const excluded = before - state.rows.length;
      if (excluded) state.note = `Đã bỏ ${excluded} ID đã đọc.`;
    }
    return fqIdScoreRetryMissing(useBridge);
  }
  // Preserve rows still visible anywhere in the result table (all pages).
  // Hidden rows in the input are deliberately fresh candidates again.
  const visible = new Map(fqIdScoreSorted(false).map(row => [row.id, row]));
  const queue = [];
  state.rows = candidates.map((id, order) => {
    const existing = visible.get(id);
    if (existing) {
      existing.order = order;
      return existing;
    }
    const row = { id, order, score: null, status: 'pending', error: '' };
    queue.push(row);
    return row;
  });
  state.note = [filterRead && parsed.ids.length > candidates.length ? `Đã bỏ ${parsed.ids.length - candidates.length} ID đã đọc` : '', parsed.duplicates ? `Bỏ ${parsed.duplicates} ID trùng` : ''].filter(Boolean).join(' · ');
  state.page = 1;
  if (!queue.length) {
    fqIdScoreRender();
    return;
  }
  state.running = true;
  state.phase = queue.length ? 'initial' : '';
  const scoreReady = new Map(queue.map(row => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return [row.id, {promise, resolve}];
  }));
  let next = 0;
  fqIdScoreRender();
  const worker = async () => {
    while (!state.stopped && next < queue.length) {
      const row = queue[next++];
      if (row.manuallyHidden || fqIdScoreCleanupHidden(row)) {
        scoreReady.get(row.id)?.resolve();
        continue;
      }
      row.status = 'loading';
      fqIdScoreScheduleRender();
      try {
        // Same response supplies score and display-only metadata.
        // Never call the normal score side-effect path.
        const response = await fqIdScoreRequest(() => fetchScore(row.id));
        const book = response?.book_info || response?.data?.book_info;
        if (book && typeof book === 'object' && !Array.isArray(book) && Object.keys(book).length) {
          fqIdScoreMergeMeta(row, response);
          scoreReady.get(row.id)?.resolve();
        }
        const firstTime = Number(book?.first_chapter_time || response?.first_chapter_time);
        if (!row.fanqieFirstYear && Number.isFinite(firstTime) && firstTime > 0) row.firstChapterTime = firstTime >= 1e12 ? Math.floor(firstTime / 1000) : firstTime;
        row.firstChapterYear = row.fanqieFirstYear || fqIdScoreYear(book?.first_chapter_time) || fqIdScoreYear(response?.first_chapter_time) || row.firstChapterYear;
        row.lastChapterYear = row.fanqieLastYear || fqIdScoreYear(book?.last_chapter_time) || fqIdScoreYear(response?.last_chapter_time) ||
          fqIdScoreYear(book?.last_chapter_first_pass_time) || fqIdScoreYear(book?.last_chapter_update_time) ||
          fqIdScoreYear(book?.last_publish_time) || row.lastChapterYear;
        const shareInfo = response?.share_info || response?.data;
        if (shareInfo) row.shareInfo = shareInfo;
        fqIdScoreCleanupHidden(row);
        const raw = response && typeof response === 'object' ? response.score : response;
        const value = raw == null ? '' : String(raw).trim();
        if (!value) throw new Error('Score trống; có thể thử lại.');
        const na = /^N\/?A$/i.test(value);
        row.shareScoreNA = na;
        if (na) {
          row.status = 'done';
          row.score = null;
          row.display = 'N/A';
          row.scoreUnavailableBoth = false;
          row.error = '';
          fqIdScoreScheduleRender();
          continue;
        }
        const score = Number(value);
        if (!na && (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) || !Number.isFinite(score) || score < 0 || score > 10)) throw new Error('Score trả về không hợp lệ.');
        row.scoreUnavailableBoth = false;
        row.score = na ? null : score;
        row.display = na ? 'N/A' : value;
        row.status = 'done';
        row.error = '';
        fqIdScoreCleanupHidden(row);
      } catch (error) {
        row.status = error === fqIdScoreStoppedRequest ? 'pending' : 'error';
        row.error = error === fqIdScoreStoppedRequest ? '' : String(error?.message || error);
      } finally {
        scoreReady.get(row.id)?.resolve();
        fqIdScoreScheduleRender();
      }
    }
  };
  // Initial scan uses Share API and WEB source only; APP relay is manual.
  try {
    await Promise.all([fqIdScoreLoadYears(scoreReady, queue.filter(row => !row.manuallyHidden && !fqIdScoreCleanupHidden(row))), Promise.all(Array.from({ length: Math.min(FQ_ID_SCORE_WORKERS, queue.length) }, worker)).finally(() => {
      for (const gate of scoreReady.values()) gate.resolve();
    })]);
  } finally {
    state.running = false;
    state.phase = '';
    clearTimeout(state.timer);
    state.timer = null;
    fqIdScoreRender();
  }
}

async function fqIdScoreCopy(withScore) {
  try { await ensureCleanupKeywords(true); }
  catch (error) { toast('Không tải được từ khóa cleanup: ' + error.message, 'err'); return; }
  fqIdScoreRender();
  const rows = fqIdScoreSorted().filter(row => row.status === 'done' || row.status === 'error');
  if (!rows.length) return;
  const text = withScore
    ? rows.map(row => row.id + '||' + (row.status === 'error' ? 'ERROR' : row.score === null ? 'N/A' : row.display + 'đ')).join('\n')
    : rows.map(row => row.id).join('\n');
  try {
    await navigator.clipboard.writeText(text);
    toast(`Đã copy ${rows.length} ID.`, 'ok');
  } catch (error) { toast('Không copy được: ' + error.message, 'err'); }
}

