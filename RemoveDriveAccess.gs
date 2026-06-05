/**
 * ============================================================================
 *  Drive Cleanup Tool — Web App + CLI
 *  Gỡ quyền truy cập của 1 hoặc nhiều người (theo email) khỏi 1 folder Drive
 *  và TẤT CẢ folder con + file bên trong.
 *
 *  Dùng cho tài khoản Gmail cá nhân — KHÔNG cần admin, KHÔNG cần credential.
 *  Cần bật Advanced Google service: Drive API.
 * ============================================================================
 *
 *  CÁCH DÙNG — WEB APP (có giao diện):
 *   1. Deploy > New deployment > Web app
 *      Execute as: Me  |  Who has access: Only myself
 *      Services (+) > Drive API > Add
 *   2. Copy URL → mở trên trình duyệt
 *   3. Điền form → bấm nút
 *
 *  CÁCH DÙNG — CLI (chạy trực tiếp trong editor):
 *   1. Sửa 3 biến trong phần CLI CONFIG bên dưới.
 *   2. Chọn hàm removeAccess → Run. Lần đầu cấp quyền → Allow.
 *   3. Xem kết quả ở Execution log (Ctrl+Enter).
 *
 *  XỬ LÝ TIMEOUT:
 *   Script tự dừng trước 6 phút, lưu checkpoint.
 *   Nếu tab web app còn mở, UI sẽ gọi chạy tiếp sau vài giây.
 *
 *  NGƯNG GIỮA CHỪNG:
 *   Web App: bấm nút Ngưng.  |  CLI: chạy pauseRemoveAccess().
 * ============================================================================
 */

// ========================= CLI CONFIG =========================================
var CLI_EMAIL     = 'dev_nghi_viec@gmail.com';  // email cần gỡ; có thể ngăn cách bằng dấu phẩy hoặc xuống dòng
var CLI_FOLDER_ID = 'DAN_ID_FOLDER_VAO_DAY';    // ID folder gốc
var CLI_DRY_RUN   = true;  // true = chỉ quét. false = quét xong thì gỡ thật.
// ==============================================================================

// ========================= DEBUG CONFIG =======================================
// Bật DEBUG_MODE = true để timeout sớm (~1 phút) → dễ test checkpoint & resume
// Nhớ tắt lại (false) trước khi dùng thật.
var DEBUG_MODE        = false;           // true = timeout sớm để debug checkpoint/resume
var DEBUG_TIMEOUT_MS  = 1 * 60 * 1000; // timeout khi debug: 1 phút
// ==============================================================================

var MAX_RUNTIME_MS = DEBUG_MODE
  ? DEBUG_TIMEOUT_MS           // debug: 1 phút
  : 5 * 60 * 1000;             // production: 5 phút (buffer trước giới hạn 6')
var PROPS_KEY      = 'REMOVE_ACCESS_STATE';
var STATE_FILE_ID_KEY = 'REMOVE_ACCESS_STATE_FILE_ID';
var ACTIVE_JOB_ID_KEY = 'REMOVE_ACCESS_ACTIVE_JOB_ID';
var PAUSED_JOB_ID_KEY = 'REMOVE_ACCESS_PAUSED_JOB_ID';
var RESET_JOB_ID_KEY = 'REMOVE_ACCESS_RESET_JOB_ID';
var CONTINUE_FUNC  = 'continueRemoveAccess';
var SAVE_EVERY     = 25;   // lưu state vào PropertiesService mỗi N mục (để UI cập nhật)
var SAVE_EVERY_MS  = 3000; // hoặc lưu tối đa mỗi N ms để log gần realtime hơn
var MAX_LOG_LINES  = 200; // giữ tối đa N dòng log gần nhất trong state
var USE_ADVANCED_DRIVE_API = true; // cần bật Services > Drive API trong Apps Script
var BATCH_CONFIRM_REMOVAL = false; // false = quét liên tục; dùng nút Ngưng để checkpoint và xác nhận khi muốn
var DRIVE_LIST_PAGE_SIZE = 1000; // số item tối đa mỗi lần gọi Drive.Files.list


// ==============================================================================
//  WEB APP — Các hàm phục vụ giao diện
// ==============================================================================

/** Serve giao diện HTML khi người dùng mở URL web app. */
function doGet() {
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle('Drive Cleanup Tool')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

/**
 * UI gọi để bắt đầu job.
 * Hàm này validate input, lưu state ban đầu và trả về ngay.
 * UI sẽ gọi continueRemoveAccess() để bắt đầu xử lý và resume sau checkpoint.
 */
function startJob(email, folderId) {
  var emails = _parseEmailList(email);
  folderId = (folderId || '').trim();

  if (emails.length === 0) throw new Error('Email không được để trống.');
  if (!folderId) throw new Error('Folder ID không được để trống.');

  // Kiểm tra folder tồn tại và có quyền truy cập
  try {
    DriveApp.getFolderById(folderId).getName();
  } catch (e) {
    throw new Error('Không tìm thấy folder hoặc bạn không có quyền truy cập. Kiểm tra lại Folder ID.');
  }

  var existingState = _loadState();
  if (_canResumeExistingJob(existingState, emails, folderId)) {
    existingState.batchConfirmRemoval = BATCH_CONFIRM_REMOVAL;
    existingState.updatedAt = new Date().toISOString();
    existingState.waitingForResume = existingState.status === 'awaiting_confirm'
      ? false
      : !!existingState.waitingForResume;
    _getUserScopedProperties().setProperty(ACTIVE_JOB_ID_KEY, existingState.jobId);
    _log(existingState, '▶ Tìm thấy checkpoint cùng Email + Folder ID. Tiếp tục từ lần chạy trước...');
    _saveState(existingState);
    return { ok: true, jobId: existingState.jobId, resumed: true };
  }

  _deleteTrigger();
  _deleteCheckpoint();
  _getUserScopedProperties().deleteProperty(RESET_JOB_ID_KEY);
  var state = _buildInitialState(emails, folderId);
  state.batchConfirmRemoval = BATCH_CONFIRM_REMOVAL;
  _getUserScopedProperties().setProperty(ACTIVE_JOB_ID_KEY, state.jobId);
  _logDebugRuntime(state);
  _log(state, '▶ Dùng Drive API để đọc quyền trực tiếp. Nếu lỗi, hãy bật Services (+) > Drive API.');
  _saveState(state);

  return { ok: true, jobId: state.jobId };
}

/** UI gọi mỗi giây để lấy tiến độ. */
function getProgress() {
  var state = _loadState();
  if (!state) {
    return { status: 'idle', stats: { scanned: 0, found: 0, removed: 0, failed: 0 }, logs: [], logOffset: 0, logSeq: 0, pass: 1 };
  }
  var isPausedAfterCheckpoint = !!state.waitingForResume ||
    ((state.status === 'scanning' || state.status === 'removing') && (state.pass || 1) > 1);

  return {
    status:      state.status,
    phase:       state.phase,
    jobId:       state.jobId || '',
    stats:       state.stats,
    logs:        state.logs  || [],
    logOffset:   state.logOffset || 0,
    logSeq:      state.logSeq || ((state.logOffset || 0) + ((state.logs || []).length)),
    pass:        state.pass  || 1,
    updatedAt:   state.updatedAt || '',
    matchCount:  state.matches ? state.matches.length : 0,
    removeIndex: state.removeIndex || 0,
    pendingRemove: state.matches ? state.matches.length - (state.removeIndex || 0) : 0,
    batchConfirmRemoval: !!state.batchConfirmRemoval,
    resumePhase: state.resumePhase || '',
    waitingForResume: isPausedAfterCheckpoint
  };
}

/** UI gọi sau khi scan xong và người dùng xác nhận gỡ quyền. */
function confirmRemoval() {
  var state = _loadState();
  if (!state) throw new Error('Không có kết quả quét để xác nhận.');
  if (state.status !== 'awaiting_confirm') {
    throw new Error('Job hiện tại chưa sẵn sàng để xác nhận gỡ quyền.');
  }

  state.phase = 'remove';
  state.status = 'removing';
  state.removeIndex = state.removeIndex || 0;
  state.stats.removed = state.stats.removed || 0;
  state.stats.failed = state.stats.failed || 0;
  state.updatedAt = new Date().toISOString();
  var confirmScope = state.batchConfirmRemoval ? ' trong batch này' : '';
  _log(state, '▶ Đã xác nhận. Bắt đầu gỡ quyền trên ' + ((state.matches || []).length - (state.removeIndex || 0)) + ' mục' + confirmScope + '...');
  _saveState(state);
  return { ok: true };
}

/** UI gọi để tiếp tục quét mà chưa gỡ các mục đã tìm thấy. */
function continueScanOnly() {
  var state = _loadState();
  if (!state) throw new Error('Không có checkpoint để tiếp tục.');
  if (state.status === 'pause_requested') {
    _log(state, '⏸ Đang chờ checkpoint hoàn tất trước khi tiếp tục quét.');
    _saveState(state);
    return { ok: true, jobId: state.jobId, pauseRequested: true };
  }
  if (state.status === 'scanning' || state.status === 'removing') {
    return { ok: true, jobId: state.jobId, alreadyRunning: true };
  }
  if (state.status === 'done' || state.status === 'error') {
    return { ok: false, jobId: state.jobId, notReady: true, status: state.status };
  }
  if (state.status !== 'paused' && state.status !== 'awaiting_confirm') {
    return { ok: false, jobId: state.jobId, notReady: true, status: state.status };
  }

  state.phase = state.phase || 'scan';
  state.status = state.phase === 'remove' ? 'removing' : 'scanning';
  state.waitingForResume = false;
  state.updatedAt = new Date().toISOString();
  _getUserScopedProperties().setProperty(ACTIVE_JOB_ID_KEY, state.jobId);
  _log(state, '▶ Tiếp tục quét từ checkpoint. Các mục đã tìm thấy vẫn được giữ để xác nhận sau.');
  _saveState(state);
  return { ok: true, jobId: state.jobId };
}

/** UI gọi để ngưng job tại checkpoint, không xóa state để có thể tiếp tục sau. */
function pauseJob(jobId) {
  _deleteTrigger();
  var state = _loadState();
  if (state) {
    if (jobId && state.jobId && jobId !== state.jobId) return { ok: true, stale: true };
    _getUserScopedProperties().setProperty(PAUSED_JOB_ID_KEY, state.jobId);
    // Khi worker đang chạy (scanning/removing), chỉ set signal PAUSED_JOB_ID_KEY và để
    // worker tự lưu checkpoint qua _finalizePauseCheckpoint — tránh race condition ghi đè
    // trạng thái awaiting_confirm mà worker vừa lưu.
    if (state.status !== 'scanning' && state.status !== 'removing') {
      state.waitingForResume = false;
      state.updatedAt = new Date().toISOString();
      _log(state, '⏸ Đã yêu cầu ngưng. Script sẽ lưu checkpoint ở điểm an toàn gần nhất...');
      _saveState(state);
    }
  }
  return { ok: true };
}

/** UI gọi để xóa sạch checkpoint/state hiện tại của user. */
function clearCheckpoint() {
  _deleteTrigger();
  var state = _loadState();
  if (state && state.jobId) {
    _getUserScopedProperties().setProperty(RESET_JOB_ID_KEY, state.jobId);
  }
  _deleteCheckpoint();
  return { ok: true };
}


// ==============================================================================
//  CLI MODE — Chạy trực tiếp từ Apps Script editor
// ==============================================================================

function removeAccess() {
  _deleteCheckpoint();
  _deleteTrigger();
  var state = _buildInitialState(
    _parseEmailList(CLI_EMAIL), CLI_FOLDER_ID
  );
  state.batchConfirmRemoval = BATCH_CONFIRM_REMOVAL && !CLI_DRY_RUN;
  Logger.log('===== QUÉT QUYỀN TRỰC TIẾP =====');
  Logger.log('Email cần gỡ : %s', _formatEmailList(state));
  Logger.log('Folder gốc   : %s [%s]', DriveApp.getFolderById(CLI_FOLDER_ID).getName(), CLI_FOLDER_ID);
  Logger.log('---------------------------------------------');
  _logDebugRuntime(state);
  if (DEBUG_MODE) Logger.log('DEBUG TIMEOUT đang bật: script sẽ checkpoint sau khoảng %s giây.', DEBUG_TIMEOUT_MS / 1000);
  _run(state, /*cliMode=*/true);
  if (!CLI_DRY_RUN && state.status === 'awaiting_confirm') {
    state.phase = 'remove';
    state.status = 'removing';
    state.removeIndex = 0;
    _run(state, /*cliMode=*/true);
  }
}

function pauseRemoveAccess() {
  var state = _loadState();
  if (state && state.jobId) {
    _getUserScopedProperties().setProperty(PAUSED_JOB_ID_KEY, state.jobId);
    Logger.log('⏸ Đã yêu cầu ngưng. Chạy continueRemoveAccess() để lưu checkpoint ở điểm an toàn gần nhất.');
    return;
  }
  Logger.log('Không có checkpoint/job đang chạy để ngưng.');
}


// ==============================================================================
//  RESUME HANDLER — Được UI gọi để chạy lần đầu và tiếp tục sau checkpoint
// ==============================================================================

function continueRemoveAccess(jobId) {
  var lock = LockService.getUserLock();
  if (!lock.tryLock(1000)) {
    return { ok: false, busy: true };
  }

  var state = null;
  try {
    state = _loadState();
    if (!state) { _deleteTrigger(); return; }
    if (jobId && state.jobId && jobId !== state.jobId) return;
    if (state.status === 'pause_requested') {
      _deleteTrigger();
      _finalizePauseCheckpoint(state, /*cliMode=*/false);
      return { ok: true, pauseRequested: true };
    }
    if (state.status === 'paused') {
      state.status = state.phase === 'remove' ? 'removing' : 'scanning';
    }
    if (state.status === 'awaiting_confirm') { _deleteTrigger(); return; }
    state.waitingForResume = false;

    if (state.pass > 1) {
      if (state.phase === 'remove') {
        _log(state, '▶ Tiếp tục lần ' + state.pass + ' — còn ' + ((state.matches || []).length - (state.removeIndex || 0)) + ' mục cần gỡ');
      } else {
        _log(state, '▶ Tiếp tục lần ' + state.pass + ' — còn ' + state.queue.length + ' folder trong queue');
      }
    }

    _run(state, /*cliMode=*/false);
    return { ok: true };
  } catch (e) {
    _deleteTrigger();
    if (state) {
      state.status    = 'error';
      state.updatedAt = new Date().toISOString();
      _log(state, '✗ LỖI: ' + (e && e.message ? e.message : e));
      _saveState(state);
    }
    throw e;
  } finally {
    lock.releaseLock();
  }
}


// ==============================================================================
//  CORE LOGIC
// ==============================================================================

function _buildInitialState(emails, folderId) {
  emails = _parseEmailList(emails);
  return {
    jobId:     Utilities.getUuid(),
    email:     emails[0] || '',
    emails:    emails,
    emailKey:  _emailKey(emails),
    phase:     'scan',
    rootId:    folderId,
    queue:     [folderId],
    visited:   {},
    scannedIds: {},
    matches:   [],
    removeIndex: 0,
    resumePhase: '',
    batchConfirmRemoval: BATCH_CONFIRM_REMOVAL,
    stats:     { scanned: 0, found: 0, removed: 0, failed: 0 },
    pass:      1,
    status:    'scanning',
    logs:      [],
    logOffset: 0,
    logSeq:    0,
    waitingForResume: false,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

/**
 * Vòng lặp chính. Phase scan duyệt BFS; phase remove dùng danh sách đã tìm thấy.
 * @param {object}  state    - Trạng thái hiện tại (queue, visited, stats, logs, ...)
 * @param {boolean} cliMode  - true = dùng Logger.log thay vì chỉ lưu vào state
 */
function _run(state, cliMode) {
  if (state.phase === 'remove') {
    _runRemove(state, cliMode);
    return;
  }
  _runScan(state, cliMode);
}

function _runScan(state, cliMode) {
  var startTime       = Date.now();
  var itemsSinceLastSave = 0;
  var lastSaveTime    = startTime;

  while (state.queue.length > 0) {
    if (_checkpointIfPaused(state, cliMode)) return;
    if (_isStaleJob(state)) return;

    // ── Sắp hết giờ → checkpoint để UI resume tiếp ───────────────────────────
    if (Date.now() - startTime > MAX_RUNTIME_MS) {
      _checkpointScan(state, null, cliMode);
      return;
    }

    // ── Lấy folder tiếp theo ─────────────────────────────────────────────────
    var folderId = state.queue.shift();
    if (state.visited[folderId]) continue;
    state.visited[folderId] = true;

    var folderMeta;
    try {
      folderMeta = _getDriveFileMeta(folderId);
    } catch (e) {
      var errMsg = '✗ Không mở được folder id=' + folderId + ': ' + e.message;
      _log(state, errMsg);
      if (cliMode) Logger.log(errMsg);
      if (!cliMode) {
        _saveState(state);
        itemsSinceLastSave = 0;
        lastSaveTime = Date.now();
      }
      continue;
    }

    var scanMsg = '▶ Đang quét folder: ' + _getDriveFileName(folderMeta);
    _log(state, scanMsg);
    if (cliMode) Logger.log(scanMsg);
    if (!cliMode) {
      state.updatedAt = new Date().toISOString();
      _saveState(state);
    }

    // ── Xử lý bản thân folder này ────────────────────────────────────────────
    _scanDriveFileMeta(folderMeta, true, state, cliMode, lastSaveTime);
    itemsSinceLastSave++;
    if (!cliMode && _shouldSave(itemsSinceLastSave, lastSaveTime)) {
      state.updatedAt = new Date().toISOString();
      _saveState(state);
      itemsSinceLastSave = 0;
      lastSaveTime = Date.now();
    }

    // ── Thêm folder con + xử lý file trong folder bằng Drive API ─────────────
    var pageToken = null;
    do {
      if (_checkpointIfPaused(state, cliMode)) return;
      if (_isStaleJob(state)) return;
      if (Date.now() - startTime > MAX_RUNTIME_MS) {
        _checkpointScan(state, folderId, cliMode);
        return;
      }

      var childPage = _listDriveChildren(folderId, pageToken);
      var children = childPage.items || childPage.files || [];
      for (var c = 0; c < children.length; c++) {
        if (_checkpointIfPaused(state, cliMode)) return;
        if (_isStaleJob(state)) return;
        if (Date.now() - startTime > MAX_RUNTIME_MS) {
          _checkpointScan(state, folderId, cliMode);
          return;
        }

        var child = children[c];
        var isChildFolder = _isDriveFolder(child);
        if (isChildFolder) {
          if (!state.visited[child.id]) state.queue.push(child.id);
        } else {
          _scanDriveFileMeta(child, false, state, cliMode, lastSaveTime);
          itemsSinceLastSave++;
          if (!cliMode && _shouldSave(itemsSinceLastSave, lastSaveTime)) {
            state.updatedAt = new Date().toISOString();
            _saveState(state);
            itemsSinceLastSave = 0;
            lastSaveTime = Date.now();
          }
        }
      }
      pageToken = childPage.nextPageToken || null;
    } while (pageToken);

    // ── Lưu định kỳ để UI cập nhật tiến độ ───────────────────────────────────
    if (!cliMode && itemsSinceLastSave >= SAVE_EVERY) {
      state.updatedAt = new Date().toISOString();
      _saveState(state);
      itemsSinceLastSave = 0;
      lastSaveTime = Date.now();
    }
  }

  // ── Hoàn tất ─────────────────────────────────────────────────────────────────
  _deleteTrigger();
  state.updatedAt = new Date().toISOString();

  _log(state, '---------------------------------------------');
  _log(state, '✅ QUÉT XONG (sau ' + state.pass + ' lần chạy)');
  _log(state, 'Đã quét       : ' + state.stats.scanned + ' mục');
  _log(state, 'Tìm thấy      : ' + state.stats.found + ' mục có quyền trực tiếp');
  if (state.batchConfirmRemoval && state.removeIndex < state.matches.length) {
    state.status = 'awaiting_confirm';
    state.resumePhase = 'done';
    _log(state, '▶ Quét xong. Tìm thấy ' + (state.matches.length - state.removeIndex) + ' mục còn lại, chờ bạn xác nhận gỡ...');
    _saveState(state);
    return;
  }
  state.status = 'awaiting_confirm';
  state.resumePhase = 'done';
  if (state.stats.found === 0) {
    _log(state, 'Không tìm thấy quyền trực tiếp nào của email này trong cây folder.');
    state.status = 'done';
    state.resumePhase = '';
  } else {
    _log(state, 'Chờ xác nhận để gỡ quyền. Danh sách đã được lưu, không cần quét lại.');
  }
  _saveState(state);

  if (cliMode) {
    Logger.log('---------------------------------------------');
    Logger.log('✅ QUÉT XONG (sau %s lần chạy)', state.pass);
    Logger.log('Đã quét: %s | Tìm thấy: %s | Lỗi: %s',
      state.stats.scanned,
      state.stats.found,
      state.stats.failed);
  }
}

/** Kiểm tra 1 item; nếu email có quyền direct thì thêm vào danh sách chờ xác nhận. */
function _scanItem(item, isFolder, state, cliMode, lastSaveTime) {
  if (!state.scannedIds) state.scannedIds = {};
  var itemId = item.getId();
  if (state.scannedIds[itemId]) return;

  state.stats.scanned++;
  if (!cliMode && Date.now() - lastSaveTime >= SAVE_EVERY_MS) {
    state.updatedAt = new Date().toISOString();
    _saveState(state);
  }

  var permissions = _findDirectPermissions(itemId, _getStateEmails(state));
  state.scannedIds[itemId] = true;
  if (permissions.length === 0) return;

  var label = (isFolder ? '[Folder] ' : '[File]   ') + item.getName();
  var roles = [];
  for (var i = 0; i < permissions.length; i++) {
    roles.push(permissions[i].email + ': ' + permissions[i].role);
  }

  state.matches.push({
    id: itemId,
    name: item.getName(),
    type: isFolder ? 'folder' : 'file',
    permissions: permissions
  });
  state.stats.found = state.matches.length;

  var foundMsg = '• TÌM THẤY → ' + label + ' (' + roles.join(', ') + ')';
  if (state.batchConfirmRemoval) foundMsg += ' — chờ xác nhận gỡ batch này';
  _log(state, foundMsg);
  if (cliMode) Logger.log(foundMsg);
}

function _scanDriveFileMeta(file, isFolder, state, cliMode, lastSaveTime) {
  if (!state.scannedIds) state.scannedIds = {};
  var itemId = file.id;
  if (state.scannedIds[itemId]) return;

  state.stats.scanned++;
  if (!cliMode && Date.now() - lastSaveTime >= SAVE_EVERY_MS) {
    state.updatedAt = new Date().toISOString();
    _saveState(state);
  }

  var permissions = _findDirectPermissions(itemId, _getStateEmails(state));
  state.scannedIds[itemId] = true;
  if (permissions.length === 0) return;

  var itemName = _getDriveFileName(file);
  var label = (isFolder ? '[Folder] ' : '[File]   ') + itemName;
  var roles = [];
  for (var i = 0; i < permissions.length; i++) {
    roles.push(permissions[i].email + ': ' + permissions[i].role);
  }

  state.matches.push({
    id: itemId,
    name: itemName,
    type: isFolder ? 'folder' : 'file',
    permissions: permissions
  });
  state.stats.found = state.matches.length;

  var foundMsg = '• TÌM THẤY → ' + label + ' (' + roles.join(', ') + ')';
  if (state.batchConfirmRemoval) foundMsg += ' — chờ xác nhận gỡ batch này';
  _log(state, foundMsg);
  if (cliMode) Logger.log(foundMsg);
}

function _getDriveFileMeta(fileId) {
  return Drive.Files.get(fileId, {
    supportsAllDrives: true,
    fields: 'id,title,mimeType'
  });
}

function _listDriveChildren(folderId, pageToken) {
  var query = "'" + _escapeDriveQueryValue(folderId) + "' in parents and trashed = false";
  return Drive.Files.list({
    q: query,
    maxResults: DRIVE_LIST_PAGE_SIZE,
    pageSize: DRIVE_LIST_PAGE_SIZE,
    pageToken: pageToken || undefined,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
    fields: 'nextPageToken,items(id,title,mimeType)'
  });
}

function _isDriveFolder(file) {
  return file && file.mimeType === 'application/vnd.google-apps.folder';
}

function _getDriveFileName(file) {
  return file.title || file.name || file.id;
}

function _escapeDriveQueryValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function _checkpointScan(state, currentFolderId, cliMode) {
  state.pass++;

  if (currentFolderId) {
    state.visited[currentFolderId] = false;
    state.queue.unshift(currentFolderId);
  }

  var pendingRemove = (state.matches || []).length - (state.removeIndex || 0);
  if (state.batchConfirmRemoval && pendingRemove > 0) {
    state.waitingForResume = false;
    state.status = 'awaiting_confirm';
    state.resumePhase = 'scan';
    _log(state, '⏸ Sắp timeout — đã lưu checkpoint. Tìm thấy ' + pendingRemove + ' mục trong batch này, chờ bạn xác nhận gỡ rồi sẽ quét tiếp...');
  } else {
    state.waitingForResume = true;
    _log(state, '⏸ Sắp timeout — đã lưu checkpoint. Sẽ tiếp tục quét sau vài giây...');
  }

  state.updatedAt = new Date().toISOString();
  _log(state, '   Queue còn: ' + state.queue.length + ' folder | Đã quét: ' + state.stats.scanned + ' | Tìm thấy: ' + state.stats.found);
  _saveState(state);

  if (cliMode) {
    Logger.log('⏸ Sắp timeout — đã lưu checkpoint.');
    Logger.log('   Queue còn: %s folder', state.queue.length);
  }
}

function _runRemove(state, cliMode) {
  var startTime = Date.now();
  var itemsSinceLastSave = 0;
  var lastSaveTime = startTime;
  var matches = state.matches || [];

  while (state.removeIndex < matches.length) {
    if (_checkpointIfPaused(state, cliMode)) return;
    if (_isStaleJob(state)) return;

    if (Date.now() - startTime > MAX_RUNTIME_MS) {
      state.pass++;
      state.waitingForResume = true;
      state.updatedAt = new Date().toISOString();
      _log(state, '⏸ Sắp timeout — đã lưu checkpoint. Sẽ tiếp tục gỡ sau vài giây...');
      _log(state, '   Còn: ' + (matches.length - state.removeIndex) + ' mục | Đã gỡ: ' + state.stats.removed);
      _saveState(state);
      return;
    }

    _removeMatchedItem(matches[state.removeIndex], state, cliMode);
    state.removeIndex++;
    itemsSinceLastSave++;

    if (!cliMode && _shouldSave(itemsSinceLastSave, lastSaveTime)) {
      state.updatedAt = new Date().toISOString();
      _saveState(state);
      itemsSinceLastSave = 0;
      lastSaveTime = Date.now();
    }
  }

  _deleteTrigger();
  if (state.resumePhase === 'scan' && state.queue && state.queue.length > 0) {
    state.phase = 'scan';
    state.status = 'paused';
    state.resumePhase = 'scan';
    state.waitingForResume = false;
    state.updatedAt = new Date().toISOString();
    _log(state, '▶ Đã gỡ xong các mục đã xác nhận. Còn ' + state.queue.length + ' folder trong queue.');
    _log(state, '⏸ Đã lưu checkpoint. Bấm Tiếp tục để quét tiếp.');
    _saveState(state);
    return;
  }

  state.resumePhase = '';
  state.status = 'done';
  state.updatedAt = new Date().toISOString();
  _log(state, '---------------------------------------------');
  _log(state, '✅ ĐÃ GỠ QUYỀN XONG (sau ' + state.pass + ' lần chạy)');
  _log(state, 'Đã quét       : ' + state.stats.scanned + ' mục');
  _log(state, 'Tìm thấy      : ' + state.stats.found + ' mục');
  _log(state, 'Đã gỡ quyền   : ' + state.stats.removed + ' mục');
  if (state.stats.failed) {
    _log(state, '⚠️  Không gỡ được: ' + state.stats.failed + ' mục (xem dòng ✗)');
  }
  _saveState(state);
}

function _removeMatchedItem(match, state, cliMode) {
  var item;
  var label = (match.type === 'folder' ? '[Folder] ' : '[File]   ') + match.name;
  try {
    if (match.permissions && match.permissions.length) {
      for (var i = 0; i < match.permissions.length; i++) {
        Drive.Permissions.remove(match.id, match.permissions[i].id, { supportsAllDrives: true });
      }
    } else {
      item = match.type === 'folder' ? DriveApp.getFolderById(match.id) : DriveApp.getFileById(match.id);
      var emails = _getStateEmails(state);
      for (var j = 0; j < emails.length; j++) {
        if (match.isEditor) item.removeEditor(emails[j]);
        if (match.isViewer) item.removeViewer(emails[j]);
      }
    }
    var okMsg = '✓ đã gỡ → ' + label;
    _log(state, okMsg);
    if (cliMode) Logger.log(okMsg);
    state.stats.removed++;
  } catch (e) {
    var errMsg = '✗ LỖI (' + e.message + ') → ' + label;
    _log(state, errMsg);
    if (cliMode) Logger.log(errMsg);
    state.stats.failed++;
  }
}

function _findDirectPermissions(fileId, emails) {
  if (!USE_ADVANCED_DRIVE_API || typeof Drive === 'undefined' || !Drive.Permissions) {
    throw new Error('Chưa bật Advanced Drive API. Vào Apps Script: Services (+) > Drive API > Add, rồi deploy lại.');
  }

  var res = Drive.Permissions.list(fileId, { supportsAllDrives: true });
  var items = res.items || res.permissions || [];
  var found = [];
  var emailMap = _emailLookup(emails);

  for (var i = 0; i < items.length; i++) {
    var p = items[i];
    var permEmail = (p.emailAddress || p.value || '').toLowerCase();
    var inherited = !!p.inherited || !!p.permissionDetails && _hasInheritedPermissionDetail(p.permissionDetails);

    if (emailMap[permEmail] && !inherited) {
      found.push({
        id: p.id,
        role: p.role || 'unknown',
        email: permEmail
      });
    }
  }

  return found;
}

function _hasInheritedPermissionDetail(details) {
  for (var i = 0; i < details.length; i++) {
    if (details[i].inherited) return true;
  }
  return false;
}


// ==============================================================================
//  HELPERS — Log, Checkpoint, Cleanup
// ==============================================================================

/** Thêm dòng vào state.logs, giữ tối đa MAX_LOG_LINES dòng gần nhất. */
function _log(state, msg) {
  if (!state.logs) state.logs = [];
  if (!state.logOffset) state.logOffset = 0;
  if (!state.logSeq) state.logSeq = state.logOffset + state.logs.length;
  state.logs.push(msg);
  state.logSeq++;
  while (state.logs.length > MAX_LOG_LINES) {
    state.logs.shift();
    state.logOffset++;
  }
}

function _saveState(state) {
  if (!state || !state.jobId) return;
  var props = _getUserScopedProperties();

  if (props.getProperty(RESET_JOB_ID_KEY) === state.jobId) return;

  var activeJobId = props.getProperty(ACTIVE_JOB_ID_KEY);
  if (activeJobId && state.jobId && activeJobId !== state.jobId) return;
  if (!activeJobId && state.jobId) props.setProperty(ACTIVE_JOB_ID_KEY, state.jobId);

  if (props.getProperty(PAUSED_JOB_ID_KEY) === state.jobId &&
      (state.status === 'scanning' || state.status === 'removing')) {
    state.status = 'pause_requested';
    state.waitingForResume = false;
  }

  var json = JSON.stringify(state);
  var fileId = props.getProperty(STATE_FILE_ID_KEY);

  if (fileId) {
    try {
      DriveApp.getFileById(fileId).setContent(json);
      props.setProperty(PROPS_KEY, 'drive-file:' + fileId);
      return;
    } catch (e) {
      props.deleteProperty(STATE_FILE_ID_KEY);
    }
  }

  var file = DriveApp.createFile('drive-cleanup-state-' + new Date().getTime() + '.json', json, MimeType.PLAIN_TEXT);
  props.setProperty(STATE_FILE_ID_KEY, file.getId());
  props.setProperty(PROPS_KEY, 'drive-file:' + file.getId());
}

function _loadState() {
  var props = _getUserScopedProperties();
  var fileId = props.getProperty(STATE_FILE_ID_KEY);
  if (fileId) {
    try {
      return JSON.parse(DriveApp.getFileById(fileId).getBlob().getDataAsString());
    } catch (e) {
      props.deleteProperty(STATE_FILE_ID_KEY);
    }
  }

  var raw = props.getProperty(PROPS_KEY);
  if (!raw || raw.indexOf('drive-file:') === 0) return null;
  return JSON.parse(raw);
}

function _shouldSave(itemsSinceLastSave, lastSaveTime) {
  return itemsSinceLastSave >= SAVE_EVERY || Date.now() - lastSaveTime >= SAVE_EVERY_MS;
}

function _checkpointIfPaused(state, cliMode) {
  if (!state || !state.jobId) return false;
  var props = _getUserScopedProperties();
  if (props.getProperty(PAUSED_JOB_ID_KEY) !== state.jobId) return false;

  _finalizePauseCheckpoint(state, cliMode);
  return true;
}

function _finalizePauseCheckpoint(state, cliMode) {
  var props = _getUserScopedProperties();
  props.deleteProperty(PAUSED_JOB_ID_KEY);
  state.waitingForResume = false;
  state.updatedAt = new Date().toISOString();

  var pendingRemove = (state.matches || []).length - (state.removeIndex || 0);
  if (pendingRemove > 0) {
    state.status = 'awaiting_confirm';
    state.resumePhase = state.phase === 'remove' ? '' : 'scan';
    _log(state, '⏸ Đã ngưng tại checkpoint. Có ' + pendingRemove + ' mục đang chờ xác nhận gỡ.');
  } else {
    state.status = 'paused';
    _log(state, '⏸ Đã ngưng tại checkpoint. Chưa có mục cần gỡ trong batch hiện tại.');
  }

  _saveState(state);
  if (cliMode) Logger.log('⏸ Đã ngưng tại checkpoint.');
}

function _isStaleJob(state) {
  if (!state || !state.jobId) return false;
  var props = _getUserScopedProperties();
  if (props.getProperty(RESET_JOB_ID_KEY) === state.jobId) {
    state.waitingForResume = false;
    _deleteTrigger();
    return true;
  }
  var activeJobId = props.getProperty(ACTIVE_JOB_ID_KEY);
  if (activeJobId && activeJobId !== state.jobId) {
    state.waitingForResume = false;
    _deleteTrigger();
    return true;
  }
  return false;
}

function _canResumeExistingJob(state, emails, folderId) {
  if (!state || !state.jobId) return false;
  if (_emailKey(_getStateEmails(state)) !== _emailKey(emails) || state.rootId !== folderId) return false;
  if (state.status === 'done' || state.status === 'error') return false;
  return state.status === 'scanning' ||
    state.status === 'removing' ||
    state.status === 'pause_requested' ||
    state.status === 'awaiting_confirm' ||
    state.status === 'paused';
}

function _parseEmailList(value) {
  if (Object.prototype.toString.call(value) === '[object Array]') {
    value = value.join(',');
  }
  var raw = String(value || '').split(/[\s,;]+/);
  var emails = [];
  var seen = {};
  for (var i = 0; i < raw.length; i++) {
    var email = raw[i].trim().toLowerCase();
    if (!email) continue;
    if (email.indexOf('@') === -1) {
      throw new Error('Email không hợp lệ: ' + email);
    }
    if (!seen[email]) {
      seen[email] = true;
      emails.push(email);
    }
  }
  return emails;
}

function _getStateEmails(state) {
  return _parseEmailList((state && state.emails && state.emails.length) ? state.emails : (state ? state.email : ''));
}

function _emailLookup(emails) {
  var list = _parseEmailList(emails);
  var map = {};
  for (var i = 0; i < list.length; i++) map[list[i]] = true;
  return map;
}

function _emailKey(emails) {
  return _parseEmailList(emails).sort().join(',');
}

function _formatEmailList(state) {
  return _getStateEmails(state).join(', ');
}

function _logDebugRuntime(state) {
  if (DEBUG_MODE) {
    _log(state, '⚙ DEBUG TIMEOUT đang bật: checkpoint sau khoảng ' + (DEBUG_TIMEOUT_MS / 1000) + ' giây.');
  }
}

function _deleteCheckpoint() {
  var props = _getUserScopedProperties();
  var fileId = props.getProperty(STATE_FILE_ID_KEY);
  if (fileId) {
    try {
      DriveApp.getFileById(fileId).setTrashed(true);
    } catch (e) {}
  }
  props.deleteProperty(PROPS_KEY);
  props.deleteProperty(STATE_FILE_ID_KEY);
  props.deleteProperty(ACTIVE_JOB_ID_KEY);
  props.deleteProperty(PAUSED_JOB_ID_KEY);
}

function _getUserScopedProperties() {
  return PropertiesService.getUserProperties();
}

function _deleteTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === CONTINUE_FUNC) {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}
