'use strict';

const FQ_ID_SCORE_WORKERS = 8;
const fqIdScoreYearFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric' });
const fqIdScoreYear = time => fmtTime(time, fqIdScoreYearFormat);
const fqIdScoreState = { rows: [], running: false, stopped: false, page: 1, timer: null, note: '', phase: '', yearsRunning: false, cleanupPolicy: null, stopSignal: null, unreadOnly: false, retryStats: null };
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

function fqIdScoreMatchesFilters(row) {
  const book = row.book || {};
  if (typeof bookMatchesStoryType === 'function' && !bookMatchesStoryType(book, row.fullTags)) return false;
  if (typeof statusFilter === 'undefined' || statusFilter === 'all' || statusFilter === 'Hidden') return true;
  const creation = String(book.creation_status ?? '');
  const status = creation === '0' ? 'Completed' : creation === '1' ? 'Ongoing' : book.status;
  return status === statusFilter;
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
  if (row.status === 'done' && row.score === null && row.scoreUnavailableBoth) return false;
  return row.status !== 'done' || row.score == null || fqIdScoreMissingFields(row).length > 0;
}

function fqIdScoreCoverFailed(img) {
  const row = fqIdScoreState.rows.find(r => r.id === img.dataset.id);
  if (row) row.coverFailed = true;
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
    row.coverFailed = false;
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
      const tags = categories.map(c => typeof c?.Name === 'string' ? c.Name.trim() : '').filter(Boolean);
      if (tags.length) row.fullTags = [...new Set([...(row.fullTags || []), ...tags])];
      const counts = [0, 0, 0];
      for (const c of categories) if ([0, 1, 2, '0', '1', '2'].includes(c?.Gender)) counts[Number(c.Gender)]++;
      const gender = counts[0] || counts[1] ? (counts[0] > counts[1] ? 0 : 1) : counts[2] === categories.length ? 2 : null;
      if ([0, 1, 2].includes(gender)) row.categoryGender = gender;
    }
  } catch (_) {}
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
  state.running = true;
  fqIdScoreResetStop();
  state.phase = useBridge ? 'bridge' : 'initial';
  const stats = state.retryStats = {
    share: { done: 0, errors: 0, genderFixed: 0, genderMissing: 0 },
    web: { done: 0, errors: 0, genderFixed: 0, genderMissing: 0 },
    bridge: { done: 0, errors: 0, genderFixed: 0, genderMissing: 0 },
  };
  fqIdScoreRender();
  const direct = window.fqShareApiFetchShareInfo;
  const bridge = window.fqShareApiFetchBridgeMeta;
  const fallback = [];
  if (useBridge && typeof bridge !== 'function') {
    state.running = false;
    state.phase = '';
    fqIdScoreRender();
    toast('Cập nhật Fanqie Share API Score Bridge lên 1.6.4 và tải lại trang.', 'err');
    return;
  }
  const hasScore = row => row.score != null && Number.isFinite(row.score);
  const eligible = row => !row.manuallyHidden && !fqIdScoreCleanupHidden(row);
  const update = async (row, fetcher, options) => {
    if (typeof fetcher !== 'function') return { attempted: false, na: false };
    const source = fetcher === bridge ? stats.bridge : stats.share;
    const lackedGender = ![0, 1, 2].includes(row.categoryGender);
    try {
      const response = await fqIdScoreRequest(() => fetcher(row.id, options), fetcher === bridge ? '' : 'id-score');
      fqIdScoreMergeMeta(row, response);
      if ([0, 1, 2].includes(response?.gender)) row.categoryGender = response.gender;
      if (Array.isArray(response?.tags) && response.tags.length) row.fullTags = [...new Set([...(row.fullTags || []), ...response.tags])];
      const raw = response && typeof response === 'object' ? response.score : response;
      const value = String(raw ?? '').trim();
      if (!hasScore(row) && /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) && Number(value) <= 10) {
        row.score = Number(value);
        row.display = value;
        row.status = 'done';
        row.error = '';
        row.scoreUnavailableBoth = false;
      }
      source.done++;
      if (lackedGender) {
        if ([0, 1, 2].includes(row.categoryGender)) source.genderFixed++;
        else source.genderMissing++;
      }
      return { attempted: true, na: /^N\/?A$/i.test(value) };
    } catch (error) {
      if (error !== fqIdScoreStoppedRequest) {
        source.done++;
        source.errors++;
        console.warn('[Score theo ID] Retry', row.id, error);
      }
      return { attempted: error !== fqIdScoreStoppedRequest, na: false, error };
    }
  };
  try {
    let next = 0;
    const retryWorker = async () => {
      while (!state.stopped && next < rows.length) {
        const row = rows[next++];
        if (!eligible(row)) continue;
        // Share API category_v2 can supply gender/full tag too. Retry Share
        // first even when these are the only missing fields (e.g. after a VPN change).
        const needsMeta = fqIdScoreMissingFields(row).length > 0;
        if (useBridge) {
          fallback.push({ row, result: { na: row.shareScoreNA === true } });
        } else {
          const previousStatus = row.status;
          if (!hasScore(row)) {
            row.status = 'loading';
            fqIdScoreScheduleRender();
          }
          const result = (!hasScore(row) || needsMeta) ? await update(row, direct) : { attempted: false, na: false };
          if (result.attempted) row.shareScoreNA = result.na;
          if (!hasScore(row)) {
            if (result.error === fqIdScoreStoppedRequest) {
              row.status = previousStatus;
            } else if (result.na) {
              row.status = 'done';
              row.display = 'N/A';
              row.error = '';
            } else {
              row.status = 'error';
              row.error = String(result.error?.message || 'Chưa lấy được score; có thể thử lại.');
            }
          }
        }
        fqIdScoreScheduleRender();
      }
    };
    await Promise.all(Array.from({ length: Math.min(FQ_ID_SCORE_WORKERS, rows.length) }, retryWorker));
    state.phase = useBridge ? 'bridge' : '';
    for (const { row, result } of fallback) {
      if (state.stopped) break;
      if (!eligible(row)) continue;
      const second = await update(row, bridge, { knownScore: hasScore(row) ? row.score : null });
      if (!hasScore(row) && second.error !== fqIdScoreStoppedRequest) {
        row.scoreUnavailableBoth = result.na && second.attempted && second.na;
        row.status = row.scoreUnavailableBoth ? 'done' : 'error';
        row.display = row.scoreUnavailableBoth ? 'N/A' : row.display;
        row.error = row.scoreUnavailableBoth ? '' : 'Chưa lấy được score; có thể thử lại.';
      }
      fqIdScoreScheduleRender();
    }
    state.phase = '';
    // Retry WEB through the same flexible pool as the initial pass.
    if (!useBridge && !state.stopped) await fqIdScoreLoadYears(new Map(), rows, stats.web);
  } finally {
    state.running = false;
    state.yearsRunning = false;
    state.phase = '';
    clearTimeout(state.timer);
    state.timer = null;
    fqIdScoreRender();
  }
}

function fqIdScoreNeedsYears(row) {
  return !fqIdScoreMetadataMissing(row) && (row.status === 'done' || row.status === 'error') && fqIdScoreChapterYears(row).some(year => !year);
}

async function fqIdScoreLoadYears(scoreReady = new Map(), candidates = fqIdScoreSorted(false), stats = null) {
  const state = fqIdScoreState;
  const fetchPage = window.fqShareApiFetchBookPage;
  const fetchDetails = fetchPage || window.fqShareApiFetchChapterTimes;
  if (typeof fetchDetails !== 'function') return;
  const needsPage = row => !row.chapterYearsChecked || fqIdScoreMissingFields(row).some(f => ['gender', 'full tag', 'Y-Y'].includes(f));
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
  if (fqIdScoreMetadataMissing(row)) return `<a href="https://fanqienovel.com/page/${row.id}" target="_blank" rel="noopener noreferrer">${escapeHTML(row.id)}</a><p style="color:var(--muted);font-size:12px">Share API không trả thông tin truyện cho ID này.</p>`;
  const book = row.book || {};
  const cover = fqIdScoreCoverUrl(book.thumb_url);
  const fieldText = value => value && typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value ?? '');
  const title = book.book_name || book.book_short_name || row.shareInfo?.text || row.id;
  const abstract = book.abstract || row.shareInfo?.sub_text || '';
  const [lastYear, firstYear] = fqIdScoreChapterYears(row);
  const years = row.chapterYearsChecked && fqIdScoreNeedsYears(row)
    ? 'Y-Y: lỗi, truyện ẩn'
    : [lastYear, firstYear].filter(Boolean).join('-');
  const chapters = Number(book.serial_count) > 1000 ? '+1k' : book.serial_count;
  const status = String(book.creation_status) === '0' ? 'Hoàn thành' : String(book.creation_status) === '1' ? 'Còn tiếp' : book.creation_status;
  const stats = [
    book.author ? authorLinkHTML(book.author) : '',
    chapters != null && chapters !== '' ? `${escapeHTML(fieldText(chapters))} chương` : '',
    escapeHTML(fieldText(status)),
    row.categoryGender === 0 ? 'Nữ tần' : row.categoryGender === 1 ? 'Nam tần' : row.categoryGender === 2 ? 'gender=2' : (row.chapterYearsChecked || (!window.fqShareApiFetchBookPage && (row.status === 'done' || row.status === 'error'))) ? 'gender=lỗi' : '',
  ].filter(Boolean).join(' · ');
  const bookTags = row.fullTags || book.tags;
  const rawTags = Array.isArray(bookTags) ? bookTags : fieldText(bookTags).split(',').filter(Boolean);
  const tags = rawTags.map(tag => typeof cleanupTagLabel === 'function' ? cleanupTagLabel(tag) : String(tag)).join(',');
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
  const sorted = allRows.filter(fqIdScoreMatchesFilters);
  const done = allRows.filter(row => row.status === 'done').length;
  const errors = allRows.filter(row => row.status === 'error').length;
  const pending = allRows.filter(row => row.status === 'pending' || row.status === 'loading' || row.status === 'deferred').length;
  const numeric = allRows.filter(row => row.status === 'done' && row.score !== null).length;
  const missingYears = allRows.filter(fqIdScoreNeedsYears).length;
  const retryCount = allRows.filter(fqIdScoreNeedsRetry).length;
  const retryProgress = state.retryStats ? Object.entries(state.retryStats)
    .filter(([, source]) => source.done > 0)
    .map(([name, source]) => `${name === 'share' ? 'Share API' : name === 'web' ? 'WEB' : 'Bridge'}: ${source.done} đã thử, ${source.genderFixed} lấy được gender, ${source.genderMissing} vẫn thiếu gender, ${source.errors} lỗi request`)
    .join(' · ') : '';
  const yearNote = missingYears && !state.running
    ? !window.fqShareApiFetchBookPage && !window.fqShareApiFetchChapterTimes
      ? 'Cập nhật Fanqie Share API Score Bridge lên 1.6.3 rồi tải lại trang để lấy năm, tag và gender.'
      : `${missingYears} ID thiếu năm chương. Có thể thử lại.`
    : '';
  const tagNote = state.rows.length && !state.running && window.fqShareApiFetchChapterTimes && !window.fqShareApiFetchBookPage
    ? 'Cập nhật Fanqie Share API Score Bridge lên 1.6.3 để lấy đủ tag và gender.'
    : '';
  const progress = [
    state.phase === 'preparing' ? 'Đang chuẩn bị quét' : state.phase === 'bridge' ? 'Đang lấy score và metadata qua Fanqie Bridge' : state.phase ? 'Đang lấy score' : '',
    state.yearsRunning ? (window.fqShareApiFetchBookPage ? 'Đang đọc WEB: năm chương, tag và gender' : 'Đang lấy năm chương') : '',
  ].filter(Boolean).join(' · ');
  const policyNote = state.rows.length && !state.cleanupPolicy ? 'Chưa tải được cấu hình cleanup theo năm.' : '';
  const statusText = state.running
    ? state.stopped ? 'Đang dừng…' : progress || 'Đang xử lý…'
    : state.stopped ? 'Đã dừng.' : 'Sẵn sàng.';
  fqIdScoreEl('info').textContent = `${statusText} ${done}/${allRows.length} ID xong · ${numeric} có điểm · ${done - numeric} N/A · ${errors} lỗi · ${pending} chưa xong. ${sorted.length !== allRows.length ? `Hiển thị ${sorted.length}/${allRows.length} theo bộ lọc.` : ''} ${retryCount ? `${retryCount} ID cần thử lại.` : ''} ${state.note} ${retryProgress} ${yearNote} ${tagNote} ${policyNote}`.trim();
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
  fqIdScoreEl('pages').innerHTML = sorted.length ? `<button class="pagination-btn" onclick="fqIdScorePage(-1)" ${state.page === 1 ? 'disabled' : ''}>←</button><span class="pagination-info">Trang ${state.page}/${pages} · ${sorted.length} ID</span><button class="pagination-btn" onclick="fqIdScorePage(1)" ${state.page === pages ? 'disabled' : ''}>→</button>` : '';
  fqIdScoreEl('results').innerHTML = sorted.slice(start, start + 200).map((row, index) => {
    const status = row.status === 'done' ? (row.score === null ? (row.scoreUnavailableBoth ? 'Chưa có điểm (đã thử hai nguồn)' : 'Chưa có điểm – cần thử lại') : fqIdScoreMissingFields(row).length ? 'Thiếu: ' + fqIdScoreMissingFields(row).join(', ') : 'Xong') : row.status === 'error' ? row.error : row.status === 'loading' ? 'Đang lấy…' : row.status === 'deferred' ? 'Chờ Fanqie Bridge ở pha cuối' : 'Chờ';
    return `<tr style="vertical-align:top;border-bottom:1px solid var(--border)"><td style="padding:12px 8px">${start + index + 1}<button type="button" class="btn btn-outline btn-sm" style="display:block;margin-top:8px" onclick="fqIdScoreHide(${htmlJSString(row.id)})" title="Ẩn truyện và bỏ qua khi copy ID">Ẩn</button><button type="button" class="btn-read${pendingRead.idscore.has(row.id) ? ' marked' : ''}" style="display:block;margin-top:8px" onclick="fqIdScoreToggleRead(${htmlJSString(row.id)})" title="Đánh dấu đã đọc">${pendingRead.idscore.has(row.id) ? '✓' : '+'}</button></td><td style="padding:12px 8px;min-width:300px;max-width:750px">${fqIdScoreBookHTML(row)}</td><td style="padding:12px 8px;font-weight:700;white-space:nowrap">${row.status === 'done' ? (row.score === null ? 'N/A' : escapeHTML(row.display)) : '—'}</td><td style="padding:12px 8px;font-size:12px">${escapeHTML(status)}</td></tr>`;
  }).join('');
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

function fqIdScorePage(delta) { fqIdScoreState.page += delta; fqIdScoreRender(); }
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
  if (!useBridge && (retry || candidates.length) && typeof fetchScore !== 'function') { toast('Cập nhật công cụ Fanqie score lên 1.5.1 rồi tải lại trang để lấy trực tiếp Share API.', 'err'); return; }
  state.cleanupPolicy = policy;
  state.unreadOnly = filterRead;
  state.retryStats = null;
  if (retry) {
    // Retry in the same mode, including a fresh read-list check.
    if (readIds) {
      const before = state.rows.length;
      state.rows = state.rows.filter(row => !readIds.has(row.id));
      const excluded = before - state.rows.length;
      if (excluded) state.note += ` Bỏ thêm ${excluded} ID đã đọc khi thử lại.`;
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
  state.note = [filterRead ? `Chỉ ID chưa đọc: đã bỏ ${parsed.ids.length - candidates.length} ID trong read.json hoặc đang chờ lưu.` : 'Tất cả ID.', parsed.duplicates ? `Đã bỏ ${parsed.duplicates} ID trùng.` : '', `Giữ ${state.rows.length - queue.length} ID đã có trong bảng · Lấy ${queue.length} ID chưa có.`].filter(Boolean).join(' ');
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
    toast(`Đã copy ${rows.length} ID theo score; gồm ID lỗi; đã bỏ truyện ẩn, truyện khớp cleanup và ID chưa chạy.`, 'ok');
  } catch (error) { toast('Không copy được: ' + error.message, 'err'); }
}

