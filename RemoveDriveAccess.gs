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
  : 4 * 60 * 1000;             // production: 4 phút (buffer rộng trước giới hạn 6')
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
var DIRECT_PERMISSION_QUERY_PAGE_SIZE = 1000; // số item tối đa khi query quyền trực tiếp theo email
var CANDIDATE_PROGRESS_LOG_EVERY = 100; // log tiến độ mỗi N mục đã lọc để UI không trông như bị đứng
var TREE_FOLDER_PROGRESS_LOG_EVERY = 25; // log tiến độ mỗi N folder trong mode quét cây
var TREE_SCAN_CANDIDATE_THRESHOLD = 1000; // nếu mục đã lọc quá nhiều, quét cây folder sẽ nhanh hơn kiểm tra parent từng item
var TREE_PENDING_FLUSH_SIZE = 40; // flush quyền theo lô nhỏ để tránh timeout trong folder có nhiều match
var DIRECT_FOLDER_SCAN_ONLY = true; // true = chỉ quét cây folder đã nhập, không query toàn Drive trước
var REMOVE_INHERITED_PARENT_PERMISSION = true; // true = nếu quyền kế thừa, gỡ tại folder cha cấp quyền; có thể ảnh hưởng cả nhánh khác cùng kế thừa
var SCAN_MODE_VERSION = 'folder-direct-v1';
var _activePermissionSupportState = null;
var _activePermissionSupportLogged = false;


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
    var props = _getUserScopedProperties();
    existingState.batchConfirmRemoval = BATCH_CONFIRM_REMOVAL;
    existingState.updatedAt = new Date().toISOString();
    props.deleteProperty(PAUSED_JOB_ID_KEY);
    if (existingState.status === 'pause_requested') {
      existingState.status = 'paused';
    }
    existingState.waitingForResume = existingState.status === 'awaiting_confirm'
      ? false
      : !!existingState.waitingForResume;
    props.setProperty(ACTIVE_JOB_ID_KEY, existingState.jobId);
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
  _log(state, '▶ Đang chuẩn bị quét quyền trong folder đã nhập. Nếu lỗi, hãy bật Services (+) > Drive API.');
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
        _log(state, '▶ Tiếp tục lần ' + state.pass + ' — đã kiểm tra ' + (state.stats && state.stats.scanned ? state.stats.scanned : 0) + ' mục, còn ' + _getPendingCandidateCount(state) + ' mục/folder cần kiểm tra');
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
    scanModeVersion: SCAN_MODE_VERSION,
    phase:     'scan',
    rootId:    folderId,
    queue:     [folderId],
    visited:   {},
    scannedIds: {},
    directPermissionIds: null,
    directPermissionMap: {},
    permissionFieldSupported: null,
    permissionFieldError: '',
    directPermissionCandidates: [],
    directPermissionCandidateIndex: 0,
    scanStrategy: '',
    parentCache: {},
    nameCache: {},
    folderPathById: {},
    ancestorCache: {},
    folderDirectScanLogged: false,
    lastCandidateProgressLog: 0,
    treeFoldersScanned: 0,
    lastTreeFolderProgressLog: 0,
    queuedPermissionRemovalKeys: {},
    removedPermissionKeys: {},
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
  state._runStartedAtMs = Date.now();
  if (state.phase === 'remove') {
    _runRemove(state, cliMode);
    return;
  }
  _runScan(state, cliMode);
}

function _runScan(state, cliMode) {
  if (DIRECT_FOLDER_SCAN_ONLY) {
    state.scanStrategy = 'tree-direct';
    state.directPermissionIds = null;
    _runScanTree(state, cliMode);
    return;
  }

  _ensureDirectPermissionIndex(state, cliMode);
  if (_isRunNearTimeout(state)) {
    _checkpointScan(state, null, cliMode);
    return;
  }
  if (state.scanStrategy === 'tree') {
    _runScanTree(state, cliMode);
    return;
  }
  _runScanCandidates(state, cliMode);
}

function _runScanCandidates(state, cliMode) {
  var startTime    = _getRunStartedAtMs(state);
  var lastSaveTime = startTime;
  var PERM_BATCH   = 50; // số ứng viên xử lý song song mỗi lượt

  var candidates = state.directPermissionCandidates || [];
  var emails     = _getStateEmails(state);
  state.directPermissionCandidateIndex = state.directPermissionCandidateIndex || 0;
  state.lastCandidateProgressLog = state.lastCandidateProgressLog || 0;

  while (state.directPermissionCandidateIndex < candidates.length) {
    if (_checkpointIfPaused(state, cliMode)) return;
    if (_isStaleJob(state)) return;

    // ── Sắp hết giờ → checkpoint để UI resume tiếp ───────────────────────────
    if (Date.now() - startTime > MAX_RUNTIME_MS) {
      _checkpointScan(state, null, cliMode);
      return;
    }

    // Xử lý batch PERM_BATCH mục đã lọc: kiểm tra vị trí rồi batch-fetch permissions
    var batchEnd     = Math.min(state.directPermissionCandidateIndex + PERM_BATCH, candidates.length);
    var underRootIds = [];
    var underRootMap = {};

    for (var i = state.directPermissionCandidateIndex; i < batchEnd; i++) {
      var candidate = candidates[i];
      if (!candidate || !candidate.id || state.scannedIds[candidate.id]) continue;
      state.stats.scanned++;
      if (_isCandidateUnderRoot(candidate, state)) {
        underRootIds.push(candidate.id);
        underRootMap[candidate.id] = candidate;
      }
      state.scannedIds[candidate.id] = true;
    }
    state.directPermissionCandidateIndex = batchEnd;

    // Một lần gọi song song cho tất cả ứng viên dưới root trong batch
    if (underRootIds.length > 0) {
      var permMap = _batchFindMissingDirectPermissions(underRootIds, emails, state);
      for (var k = 0; k < underRootIds.length; k++) {
        var itemId      = underRootIds[k];
        var permissions = permMap[itemId] || [];
        if (permissions.length === 0) continue;
        var c        = underRootMap[itemId];
        var itemName = _getDriveFileName(c);
        var isFolder = _isDriveFolder(c);
        var itemPath = _getCandidatePath(c, state);
        var roles    = [];
        for (var r = 0; r < permissions.length; r++) {
          roles.push(permissions[r].email + ': ' + permissions[r].role);
        }
        state.matches.push({ id: itemId, name: itemName, type: isFolder ? 'folder' : 'file', permissions: permissions });
        state.stats.found = state.matches.length;
        var foundMsg = '• TÌM THẤY → ' + (isFolder ? '[Folder] ' : '[File]   ') + itemPath + ' (' + roles.join(', ') + ')';
        if (state.batchConfirmRemoval) foundMsg += ' — chờ xác nhận gỡ batch này';
        _log(state, foundMsg);
        if (cliMode) Logger.log(foundMsg);
      }
    }

    _logCandidateProgressIfNeeded(state, cliMode);
    if (!cliMode && Date.now() - lastSaveTime >= SAVE_EVERY_MS) {
      state.updatedAt = new Date().toISOString();
      _saveState(state);
      lastSaveTime = Date.now();
    }
  }

  // Lưu lần cuối để đảm bảo UI có kết quả mới nhất
  if (!cliMode) {
    state.updatedAt = new Date().toISOString();
    _saveState(state);
  }

  _finishScan(state, cliMode, 'Đã kiểm tra   : ' + state.stats.scanned + ' mục được share theo email');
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

  if (!_hasDirectPermissionCandidate(state, itemId)) {
    state.scannedIds[itemId] = true;
    return;
  }

  var permissions = _getCachedDirectPermissions(itemId, _getStateEmails(state), state);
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

  if (!_hasDirectPermissionCandidate(state, itemId)) {
    state.scannedIds[itemId] = true;
    return;
  }

  var permissions = _getCachedDirectPermissions(itemId, _getStateEmails(state), state);
  state.scannedIds[itemId] = true;
  if (permissions.length === 0) return;

  var itemName = _getDriveFileName(file);
  var label = (isFolder ? '[Folder] ' : '[File]   ') + (file.path || itemName);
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
    fields: 'id,title,mimeType,parents(id)'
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

function _ensureDirectPermissionIndex(state, cliMode) {
  if (state.directPermissionIds && state.directPermissionCandidates) return;
  if (!USE_ADVANCED_DRIVE_API || typeof Drive === 'undefined' || !Drive.Files) {
    throw new Error('Chưa bật Advanced Drive API. Vào Apps Script: Services (+) > Drive API > Add, rồi deploy lại.');
  }

  var index = {};
  var candidates = [];
  var emails = _getStateEmails(state);
  // Gom tất cả email vào 1 query duy nhất thay vì query riêng từng email
  var pageToken = null;
  var queryPages = 0;
  _activePermissionSupportState = state;
  _activePermissionSupportLogged = false;
  try {
    do {
      var page = _listDirectPermissionCandidatesForAllEmails(emails, pageToken);
      queryPages++;
      var files = page.items || page.files || [];
      for (var f = 0; f < files.length; f++) {
        if (files[f] && files[f].id && !index[files[f].id]) {
          index[files[f].id] = true;
          _cacheDirectPermissionsFromFile(files[f], emails, state);
          candidates.push(files[f]);
        }
      }
      _logDirectPermissionQueryProgress(state, queryPages, candidates.length, cliMode);
      pageToken = page.nextPageToken || null;
    } while (pageToken);
  } finally {
    _activePermissionSupportState = null;
    _activePermissionSupportLogged = false;
  }

  state.directPermissionIds = index;
  state.directPermissionCandidates = candidates;
  state.directPermissionCandidateIndex = state.directPermissionCandidateIndex || 0;
  state.parentCache = state.parentCache || {};
  state.nameCache = state.nameCache || {};
  state.ancestorCache = state.ancestorCache || {};
  state.directPermissionMap = state.directPermissionMap || {};
  state.folderPathById = state.folderPathById || {};

  // Pre-cache parent chain từ kết quả query (parents(id) đã có sẵn).
  // Batch-fetch level cha tiếp theo để _isCandidateUnderRoot gần như chỉ dùng cache.
  var toFetch    = [];
  var toFetchSet = {};
  for (var ci = 0; ci < candidates.length; ci++) {
    _cacheParentsFromFile(candidates[ci], state);
    _cacheNameFromFile(candidates[ci], state);
    var pids = state.parentCache[candidates[ci].id] || [];
    for (var pi = 0; pi < pids.length; pi++) {
      var pid = pids[pi];
      if (pid !== state.rootId && !state.parentCache[pid] && !toFetchSet[pid]) {
        toFetchSet[pid] = true;
        toFetch.push(pid);
      }
    }
  }
  if (toFetch.length > 0) {
    _batchFetchFileMeta(toFetch, state);
  }
  state.scanStrategy = candidates.length > TREE_SCAN_CANDIDATE_THRESHOLD ? 'tree' : 'candidate';
  state.directPermissionCandidateTotal = candidates.length;
  if (state.scanStrategy === 'tree') {
    state.directPermissionCandidates = [];
    state.directPermissionCandidateIndex = 0;
  } else {
    state.directPermissionCandidates = candidates;
  }
  state.updatedAt = new Date().toISOString();
  var count = candidates.length;
  _log(state, '▶ Đã query danh sách item được share trực tiếp với email: ' + count + ' mục.');
  _log(state, '▶ Drive API permissions field: ' + (state.permissionFieldSupported === false ? 'không hỗ trợ, dùng fallback permission-list' : 'có hỗ trợ, dùng cache v3'));
  if (state.permissionFieldError) {
    _log(state, '   Chi tiết fallback: ' + state.permissionFieldError);
  }
  _log(state, '▶ Chế độ quét tối ưu: ' + (state.scanStrategy === 'tree' ? 'quét cây folder rồi đối chiếu danh sách đã lọc' : 'kiểm tra vị trí từng mục'));
  if (cliMode) Logger.log('Đã query danh sách item được share trực tiếp: %s mục.', count);
  if (!cliMode) _saveState(state);
}

function _listDirectPermissionCandidates(email, pageToken) {
  return _listDirectPermissionCandidatesForAllEmails([email], pageToken);
}

/** Gom nhiều email vào 1 query Drive duy nhất — nhanh hơn query riêng từng email. */
function _listDirectPermissionCandidatesForAllEmails(emails, pageToken) {
  var parts = [];
  for (var i = 0; i < emails.length; i++) {
    var q = "'" + _escapeDriveQueryValue(emails[i]) + "'";
    parts.push(q + ' in readers');
    parts.push(q + ' in writers');
  }
  var query = 'trashed = false and (' + parts.join(' or ') + ')';
  var options = {
    q: query,
    maxResults: DIRECT_PERMISSION_QUERY_PAGE_SIZE,
    pageSize: DIRECT_PERMISSION_QUERY_PAGE_SIZE,
    pageToken: pageToken || undefined,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
    fields: 'nextPageToken,items(id,title,mimeType,parents(id),permissions(id,role,type,value,emailAddress,permissionDetails(inherited)))'
  };
  try {
    var page = Drive.Files.list(options);
    _setPermissionFieldSupport(true);
    return page;
  } catch (e) {
    _setPermissionFieldSupport(false, e);
    options.fields = 'nextPageToken,items(id,title,mimeType,parents(id))';
    return Drive.Files.list(options);
  }
}

function _setPermissionFieldSupport(supported, error) {
  var state = _activePermissionSupportState;
  if (!state) return;
  if (state.permissionFieldSupported === false) return;
  state.permissionFieldSupported = supported;
  if (!supported && error) {
    state.permissionFieldError = error.message || String(error);
  }
  if (!_activePermissionSupportLogged) {
    _activePermissionSupportLogged = true;
    _log(state, '▶ Drive API permissions field: ' + (supported ? 'có hỗ trợ, dùng cache v3' : 'không hỗ trợ, dùng fallback permission-list'));
    if (!supported && state.permissionFieldError) {
      _log(state, '   Chi tiết fallback: ' + state.permissionFieldError);
    }
    state.updatedAt = new Date().toISOString();
    _saveState(state);
  }
}

function _logDirectPermissionQueryProgress(state, queryPages, candidateCount, cliMode) {
  var msg = '▶ Đang query quyền trực tiếp: page ' + queryPages + ' | mục đã lọc: ' + candidateCount;
  _log(state, msg);
  if (cliMode) Logger.log(msg);
  if (!cliMode) {
    state.updatedAt = new Date().toISOString();
    _saveState(state);
  }
}

function _hasDirectPermissionCandidate(state, itemId) {
  if (state && state.scanStrategy === 'tree-direct') return true;
  return !!(state.directPermissionIds && state.directPermissionIds[itemId]);
}

function _cacheDirectPermissionsFromFile(file, emails, state) {
  if (!file || !file.id || !file.permissions) return;
  state.directPermissionMap = state.directPermissionMap || {};
  var emailMap = _emailLookup(emails);
  var direct = [];
  for (var i = 0; i < file.permissions.length; i++) {
    var p = file.permissions[i];
    var permEmail = (p.emailAddress || p.value || '').toLowerCase();
    var inherited = !!p.inherited ||
      (p.permissionDetails && _hasInheritedPermissionDetail(p.permissionDetails));
    if (emailMap[permEmail] && !inherited) {
      direct.push({ id: p.id, role: p.role || 'unknown', email: permEmail });
    }
  }
  if (direct.length > 0) state.directPermissionMap[file.id] = direct;
}

function _getCachedDirectPermissions(fileId, emails, state) {
  state.directPermissionMap = state.directPermissionMap || {};
  if (state.directPermissionMap[fileId]) return state.directPermissionMap[fileId];
  var permissions = _findDirectPermissions(fileId, emails);
  if (permissions.length > 0) state.directPermissionMap[fileId] = permissions;
  return permissions;
}

function _recordDirectPermissionCandidate(candidate, state, cliMode) {
  var itemId = candidate.id;
  state.scannedIds[itemId] = true;

  var permissions = _getCachedDirectPermissions(itemId, _getStateEmails(state), state);
  if (permissions.length === 0) return;

  var itemName = _getDriveFileName(candidate);
  var isFolder = _isDriveFolder(candidate);
  var itemPath = _getCandidatePath(candidate, state);
  var label = (isFolder ? '[Folder] ' : '[File]   ') + itemPath;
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

function _isCandidateUnderRoot(candidate, state) {
  if (!candidate || !candidate.id) return false;
  if (candidate.id === state.rootId) return true;
  state.parentCache = state.parentCache || {};
  state.ancestorCache = state.ancestorCache || {};
  _cacheParentsFromFile(candidate, state);
  _cacheNameFromFile(candidate, state);
  return _hasAncestor(candidate.id, state.rootId, state, {});
}

function _hasAncestor(fileId, rootId, state, visiting) {
  if (fileId === rootId) return true;
  if (state.ancestorCache[fileId] !== undefined) return !!state.ancestorCache[fileId];
  if (visiting[fileId]) return false;
  visiting[fileId] = true;

  var parents = _getCachedParentIds(fileId, state);
  for (var i = 0; i < parents.length; i++) {
    if (parents[i] === rootId || _hasAncestor(parents[i], rootId, state, visiting)) {
      state.ancestorCache[fileId] = true;
      return true;
    }
  }

  state.ancestorCache[fileId] = false;
  return false;
}

function _getCachedParentIds(fileId, state) {
  state.parentCache = state.parentCache || {};
  if (state.parentCache[fileId]) return state.parentCache[fileId];

  var meta = _getDriveFileMeta(fileId);
  _cacheParentsFromFile(meta, state);
  _cacheNameFromFile(meta, state);
  return state.parentCache[fileId] || [];
}

function _cacheParentsFromFile(file, state) {
  if (!file || !file.id) return;
  state.parentCache = state.parentCache || {};
  var parents = file.parents || [];
  var ids = [];
  for (var i = 0; i < parents.length; i++) {
    if (parents[i] && parents[i].id) ids.push(parents[i].id);
  }
  state.parentCache[file.id] = ids;
}

function _cacheNameFromFile(file, state) {
  if (!file || !file.id) return;
  state.nameCache = state.nameCache || {};
  state.nameCache[file.id] = _getDriveFileName(file);
}

function _getCandidatePath(candidate, state) {
  state.nameCache = state.nameCache || {};
  _cacheNameFromFile(candidate, state);

  var parts = [_getDriveFileName(candidate)];
  var currentId = candidate.id;
  var guard = {};
  while (currentId && currentId !== state.rootId && !guard[currentId]) {
    guard[currentId] = true;
    var parentId = _getBestParentTowardRoot(currentId, state);
    if (!parentId) break;
    if (parentId === state.rootId) break;
    parts.unshift(_getCachedFileName(parentId, state));
    currentId = parentId;
  }
  return parts.join(' / ');
}

function _getBestParentTowardRoot(fileId, state) {
  var parents = _getCachedParentIds(fileId, state);
  for (var i = 0; i < parents.length; i++) {
    if (parents[i] === state.rootId || _hasAncestor(parents[i], state.rootId, state, {})) return parents[i];
  }
  return parents[0] || '';
}

function _getCachedFileName(fileId, state) {
  state.nameCache = state.nameCache || {};
  if (state.nameCache[fileId]) return state.nameCache[fileId];
  var meta = _getDriveFileMeta(fileId);
  _cacheParentsFromFile(meta, state);
  _cacheNameFromFile(meta, state);
  return state.nameCache[fileId] || fileId;
}

function _objectKeyCount(obj) {
  var count = 0;
  for (var key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) count++;
  }
  return count;
}

function _getPendingCandidateCount(state) {
  if (state && (state.scanStrategy === 'tree' || state.scanStrategy === 'tree-direct')) {
    return ((state.queue && state.queue.length) || 0);
  }
  var candidates = (state && state.directPermissionCandidates) || [];
  var index = (state && state.directPermissionCandidateIndex) || 0;
  return Math.max(0, candidates.length - index);
}

function _logCandidateProgressIfNeeded(state, cliMode) {
  var candidates = state.directPermissionCandidates || [];
  var checked = state.directPermissionCandidateIndex || 0;
  var total = candidates.length;
  if (checked >= total || checked - (state.lastCandidateProgressLog || 0) < CANDIDATE_PROGRESS_LOG_EVERY) return false;

  state.lastCandidateProgressLog = checked;
  var msg = '▶ Đang kiểm tra mục đã lọc: ' + checked + '/' + total + ' | Tìm thấy: ' + state.stats.found;
  _log(state, msg);
  if (cliMode) Logger.log(msg);
  return true;
}

function _logTreeProgressIfNeeded(state, folderPath, cliMode) {
  var scanned = state.treeFoldersScanned || 0;
  if (scanned === 1 || scanned - (state.lastTreeFolderProgressLog || 0) >= TREE_FOLDER_PROGRESS_LOG_EVERY) {
    state.lastTreeFolderProgressLog = scanned;
    var msg = '▶ Đang quét cây folder: ' + scanned + ' folder | Đã kiểm tra: ' + state.stats.scanned + ' mục | Tìm thấy: ' + state.stats.found;
    if (folderPath) msg += ' | Hiện tại: ' + folderPath;
    _log(state, msg);
    if (cliMode) Logger.log(msg);
    if (!cliMode) {
      state.updatedAt = new Date().toISOString();
      _saveState(state);
    }
  }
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
  _log(state, '   Mục/folder còn lại: ' + _getPendingCandidateCount(state) + ' | Đã kiểm tra: ' + state.stats.scanned + ' | Tìm thấy: ' + state.stats.found);
  _saveState(state);

  if (cliMode) {
    Logger.log('⏸ Sắp timeout — đã lưu checkpoint.');
    Logger.log('   Mục/folder còn lại: %s', _getPendingCandidateCount(state));
  }
}

function _getRunStartedAtMs(state) {
  return (state && state._runStartedAtMs) || Date.now();
}

function _isRunNearTimeout(state) {
  return Date.now() - _getRunStartedAtMs(state) > MAX_RUNTIME_MS;
}

function _runScanTree(state, cliMode) {
  var startTime    = _getRunStartedAtMs(state);
  var lastSaveTime = startTime;
  var emails       = _getStateEmails(state);
  state.folderPathById = state.folderPathById || {};
  state.treeFoldersScanned = state.treeFoldersScanned || 0;
  state.lastTreeFolderProgressLog = state.lastTreeFolderProgressLog || 0;
  if (state.folderPathById[state.rootId] === undefined) state.folderPathById[state.rootId] = '';

  while (state.queue.length > 0) {
    if (_checkpointIfPaused(state, cliMode)) return;
    if (_isStaleJob(state)) return;
    if (Date.now() - startTime > MAX_RUNTIME_MS) {
      _checkpointScan(state, null, cliMode);
      return;
    }

    var folderId = state.queue.shift();
    if (state.visited[folderId]) continue;
    state.visited[folderId] = true;

    var folderMeta;
    try {
      folderMeta = _getDriveFileMeta(folderId);
      _cacheNameFromFile(folderMeta, state);
    } catch (e) {
      var errMsg = '✗ Không mở được folder id=' + folderId + ': ' + e.message;
      _log(state, errMsg);
      if (cliMode) Logger.log(errMsg);
      if (!cliMode) _saveState(state);
      continue;
    }

    var folderPath = state.folderPathById[folderId];
    if (folderPath === undefined) folderPath = _getDriveFileName(folderMeta);
    if (!folderPath) folderPath = _getDriveFileName(folderMeta);
    state.treeFoldersScanned++;
    _logTreeProgressIfNeeded(state, folderPath || _getDriveFileName(folderMeta), cliMode);

    // Thu thập tất cả ứng viên trong folder này để batch permissions 1 lần
    var pending = [];

    // Kiểm tra chính folder
    if (!state.scannedIds[folderId]) {
      state.stats.scanned++;
      state.scannedIds[folderId] = true;
      if (_hasDirectPermissionCandidate(state, folderId)) {
        folderMeta.path = folderPath || _getDriveFileName(folderMeta);
        pending.push({ file: folderMeta, isFolder: true });
        if (pending.length >= TREE_PENDING_FLUSH_SIZE) {
          _flushTreePending(pending, emails, state, cliMode);
          pending = [];
          if (Date.now() - startTime > MAX_RUNTIME_MS) {
            _checkpointScan(state, folderId, cliMode);
            return;
          }
        }
      }
    }

    var pageToken = null;
    do {
      if (_checkpointIfPaused(state, cliMode)) return;
      if (_isStaleJob(state)) return;
      if (Date.now() - startTime > MAX_RUNTIME_MS) {
        _flushTreePending(pending, emails, state, cliMode);
        _checkpointScan(state, folderId, cliMode);
        return;
      }

      var childPage = _listDriveChildren(folderId, pageToken);
      var children  = childPage.items || childPage.files || [];

      for (var c = 0; c < children.length; c++) {
        // Kiểm tra timeout & pause BÊN TRONG vòng lặp để không bị kẹt trong folder lớn
        if (_checkpointIfPaused(state, cliMode)) return;
        if (_isStaleJob(state)) return;
        if (Date.now() - startTime > MAX_RUNTIME_MS) {
          _flushTreePending(pending, emails, state, cliMode);
          _checkpointScan(state, folderId, cliMode);
          return;
        }

        var child     = children[c];
        var childName = _getDriveFileName(child);
        var childPath = folderPath ? folderPath + ' / ' + childName : childName;
        child.path    = childPath;
        _cacheNameFromFile(child, state);

        if (_isDriveFolder(child)) {
          if (!state.visited[child.id]) {
            state.folderPathById[child.id] = childPath;
            state.queue.push(child.id);
          }
        } else if (!state.scannedIds[child.id]) {
          state.stats.scanned++;
          state.scannedIds[child.id] = true;
          if (_hasDirectPermissionCandidate(state, child.id)) {
            pending.push({ file: child, isFolder: false });
            if (pending.length >= TREE_PENDING_FLUSH_SIZE) {
              _flushTreePending(pending, emails, state, cliMode);
              pending = [];
              if (Date.now() - startTime > MAX_RUNTIME_MS) {
                _checkpointScan(state, folderId, cliMode);
                return;
              }
            }
          }
        }
      }
      pageToken = childPage.nextPageToken || null;
    } while (pageToken);

    // Flush trước rồi mới check timeout — tránh mất item đã đánh dấu scanned nhưng chưa check perm
    _flushTreePending(pending, emails, state, cliMode);

    if (Date.now() - startTime > MAX_RUNTIME_MS) {
      _checkpointScan(state, null, cliMode);
      return;
    }

    if (!cliMode && Date.now() - lastSaveTime >= SAVE_EVERY_MS) {
      state.updatedAt = new Date().toISOString();
      _saveState(state);
      lastSaveTime = Date.now();
    }
  }

  _finishScan(state, cliMode, 'Đã quét       : ' + state.stats.scanned + ' mục trong cây folder');
}

function _flushTreePending(pending, emails, state, cliMode) {
  if (!pending || pending.length === 0) return;
  var ids     = [];
  for (var i = 0; i < pending.length; i++) ids.push(pending[i].file.id);
  var permMap = _batchFindMissingDirectPermissions(ids, emails, state);

  for (var k = 0; k < pending.length; k++) {
    var bc          = pending[k];
    var permissions = permMap[bc.file.id] || [];
    if (permissions.length === 0) continue;
    var itemName    = _getDriveFileName(bc.file);
    var roles       = [];
    for (var r = 0; r < permissions.length; r++) {
      roles.push(permissions[r].email + ': ' + permissions[r].role);
    }
    var removeFromFileId = _getPermissionRemovalFileId(permissions, bc.file.id);
    var matchName = itemName;
    var removalNote = '';
    if (removeFromFileId !== bc.file.id) {
      matchName += ' (gỡ tại folder cha cấp quyền)';
      removalNote = ' — sẽ gỡ ở folder cha cấp quyền';
    }
    if (_hasQueuedPermissionRemoval(state, removeFromFileId, permissions)) {
      continue;
    }
    _markQueuedPermissionRemoval(state, removeFromFileId, permissions);
    state.matches.push({
      id: removeFromFileId,
      sourceId: bc.file.id,
      name: matchName,
      type: bc.isFolder ? 'folder' : 'file',
      permissions: permissions
    });
    state.stats.found = state.matches.length;
    var foundMsg = '• TÌM THẤY → ' + (bc.isFolder ? '[Folder] ' : '[File]   ') + (bc.file.path || itemName) + ' (' + roles.join(', ') + ')';
    foundMsg += removalNote;
    if (state.batchConfirmRemoval) foundMsg += ' — chờ xác nhận gỡ batch này';
    _log(state, foundMsg);
    if (cliMode) Logger.log(foundMsg);
  }
}

function _finishScan(state, cliMode, scannedLine) {
  _deleteTrigger();
  state.updatedAt = new Date().toISOString();

  _log(state, '---------------------------------------------');
  _log(state, '✅ QUÉT XONG (sau ' + state.pass + ' lần chạy)');
  _log(state, scannedLine);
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

function _runRemove(state, cliMode) {
  var startTime    = _getRunStartedAtMs(state);
  var lastSaveTime = startTime;
  var matches      = state.matches || [];
  var token        = ScriptApp.getOAuthToken();
  var REMOVE_BATCH = 50; // số mục xóa song song mỗi lượt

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

    var batchEnd = Math.min(state.removeIndex + REMOVE_BATCH, matches.length);

    // Thu thập tất cả permission cần xóa trong batch
    var tasks = [];
    var fallbackMatch = {};
    var taskMatch = {};
    state.removedPermissionKeys = state.removedPermissionKeys || {};
    var taskKeySeen = {};
    for (var i = state.removeIndex; i < batchEnd; i++) {
      var m = matches[i];
      if (m.permissions && m.permissions.length) {
        for (var j = 0; j < m.permissions.length; j++) {
          if (m.permissions[j].fallback === 'driveapp') {
            var resolvedPermId = _getPermissionIdForEmail(m.permissions[j].email);
            if (resolvedPermId) {
              m.permissions[j].id = resolvedPermId;
            }
            fallbackMatch[i] = true;
            if (m.permissions[j].role === 'writer') m.isEditor = true;
            if (m.permissions[j].role === 'reader') m.isViewer = true;
          } else if (m.permissions[j].id) {
            var taskKey = m.id + '|' + m.permissions[j].id;
            if (taskKeySeen[taskKey] || state.removedPermissionKeys[taskKey]) {
              taskMatch[i] = 'duplicate';
            } else {
              taskKeySeen[taskKey] = true;
              tasks.push({ matchIndex: i, fileId: m.id, permId: m.permissions[j].id, key: taskKey });
              taskMatch[i] = true;
            }
          }
        }
      }
    }

    var matchErr = {};
    if (tasks.length > 0) {
      // Gửi tất cả DELETE song song trong một lượt
      var requests = [];
      for (var t = 0; t < tasks.length; t++) {
        requests.push({
          url: 'https://www.googleapis.com/drive/v2/files/' + encodeURIComponent(tasks[t].fileId) +
               '/permissions/' + encodeURIComponent(tasks[t].permId) + '?supportsAllDrives=true&supportsTeamDrives=true',
          method: 'DELETE',
          headers: { Authorization: 'Bearer ' + token },
          muteHttpExceptions: true
        });
      }
      var responses = UrlFetchApp.fetchAll(requests);

      for (var t = 0; t < tasks.length; t++) {
        var code = responses[t].getResponseCode();
        var mi   = tasks[t].matchIndex;
        if (code !== 204 && code !== 200 && !matchErr[mi]) {
          matchErr[mi] = _formatPermissionDeleteError(responses[t]);
        } else {
          state.removedPermissionKeys[tasks[t].key] = true;
        }
      }
    }

    for (var i = state.removeIndex; i < batchEnd; i++) {
      if (fallbackMatch[i]) {
        _removeMatchedItem(matches[i], state, cliMode);
        continue;
      }

      var label = (matches[i].type === 'folder' ? '[Folder] ' : '[File]   ') + matches[i].name;
      if (matchErr[i]) {
        _log(state, '✗ LỖI (' + matchErr[i] + ') → ' + label);
        if (cliMode) Logger.log('✗ LỖI (%s) → %s', matchErr[i], label);
        state.stats.failed++;
      } else if (taskMatch[i]) {
        if (taskMatch[i] === 'duplicate') {
          _log(state, '↷ bỏ qua quyền trùng đã gỡ trong batch → ' + label);
          if (cliMode) Logger.log('↷ bỏ qua quyền trùng đã gỡ trong batch → ' + label);
        } else {
          _log(state, '✓ đã gỡ → ' + label);
          if (cliMode) Logger.log('✓ đã gỡ → ' + label);
          state.stats.removed++;
        }
      } else {
        _log(state, '✗ LỖI (không có permission id để gỡ) → ' + label);
        if (cliMode) Logger.log('✗ LỖI (không có permission id để gỡ) → ' + label);
        state.stats.failed++;
      }
    }

    state.removeIndex = batchEnd;

    if (!cliMode) {
      state.updatedAt = new Date().toISOString();
      _saveState(state);
      lastSaveTime = Date.now();
    }
  }

  _deleteTrigger();
  if (state.resumePhase === 'scan' && _getPendingCandidateCount(state) > 0) {
    state.phase = 'scan';
    state.status = 'paused';
    state.resumePhase = 'scan';
    state.waitingForResume = false;
    state.updatedAt = new Date().toISOString();
    _log(state, '▶ Đã gỡ xong các mục đã xác nhận. Còn ' + _getPendingCandidateCount(state) + ' mục/folder cần kiểm tra.');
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
  var label = (match.type === 'folder' ? '[Folder] ' : '[File]   ') + match.name;
  try {
    if (_hasPermissionIds(match)) {
      try {
        for (var i = 0; i < match.permissions.length; i++) {
          if (match.permissions[i].id) {
            Drive.Permissions.remove(match.id, match.permissions[i].id, {
              supportsAllDrives: true,
              supportsTeamDrives: true
            });
          }
        }
      } catch (apiError) {
        if (!_isDriveAppFallbackMatch(match)) throw apiError;
        _removeMatchedItemWithDriveApp(match, state);
      }
    } else {
      _removeMatchedItemWithDriveApp(match, state);
    }
    var okMsg = '✓ đã gỡ → ' + label;
    _log(state, okMsg);
    if (cliMode) Logger.log(okMsg);
    state.stats.removed++;
  } catch (e) {
    var errMsg = '✗ LỖI (' + _formatRemoveException(e, match) + ') → ' + label;
    _log(state, errMsg);
    if (cliMode) Logger.log(errMsg);
    state.stats.failed++;
  }
}

function _removeMatchedItemWithDriveApp(match, state) {
  var item = match.type === 'folder' ? DriveApp.getFolderById(match.id) : DriveApp.getFileById(match.id);
  var emails = _getStateEmails(state);
  for (var j = 0; j < emails.length; j++) {
    if (match.isEditor) item.removeEditor(emails[j]);
    if (match.isViewer) item.removeViewer(emails[j]);
  }
}

function _isDriveAppFallbackMatch(match) {
  if (!match || !match.permissions || !match.permissions.length) return false;
  for (var i = 0; i < match.permissions.length; i++) {
    if (match.permissions[i] && match.permissions[i].fallback === 'driveapp') return true;
  }
  return false;
}

function _hasPermissionIds(match) {
  if (!match || !match.permissions || !match.permissions.length) return false;
  for (var i = 0; i < match.permissions.length; i++) {
    if (match.permissions[i] && match.permissions[i].id) return true;
  }
  return false;
}

function _formatPermissionDeleteError(response) {
  var code = response.getResponseCode();
  var body = response.getContentText() || '';
  var detail = '';
  try {
    var data = JSON.parse(body);
    detail = data && data.error && data.error.message ? data.error.message : '';
  } catch (e) {
    var title = body.match(/<title>([^<]+)<\/title>/i);
    detail = title && title[1] ? title[1] : '';
  }
  return 'HTTP ' + code + (detail ? ': ' + detail : '');
}

function _formatRemoveException(e, match) {
  var msg = e && e.message ? e.message : String(e);
  if (_isDriveAppFallbackMatch(match)) {
    msg += ' — nếu đây là quyền kế thừa từ folder cha hoặc quyền nhóm/domain, không thể gỡ trực tiếp tại folder này.';
  }
  return msg;
}

function _findDirectPermissions(fileId, emails) {
  var result = _batchFindDirectPermissions([fileId], emails);
  return result[fileId] || [];
}

/**
 * Batch-fetch permissions cho nhiều file cùng lúc qua UrlFetchApp.fetchAll().
 * Thay thế N lần gọi Drive.Permissions.list() tuần tự bằng 1 lần gọi song song.
 * @returns {Object} map fileId → [{id, role, email}]
 */
function _batchFindDirectPermissions(fileIds, emails) {
  if (!fileIds || fileIds.length === 0) return {};
  var token    = ScriptApp.getOAuthToken();
  var emailMap = _emailLookup(emails);
  var result   = {};
  var CHUNK    = 50;

  for (var b = 0; b < fileIds.length; b += CHUNK) {
    var chunk    = fileIds.slice(b, b + CHUNK);
    var requests = [];
    for (var ci = 0; ci < chunk.length; ci++) {
      requests.push({
        url: 'https://www.googleapis.com/drive/v2/files/' + encodeURIComponent(chunk[ci]) +
             '/permissions?supportsAllDrives=true&supportsTeamDrives=true' +
             '&fields=items(id,type,role,value,emailAddress,permissionDetails(inherited,inheritedFrom,role,permissionType))',
        headers: { Authorization: 'Bearer ' + token },
        muteHttpExceptions: true
      });
    }
    var responses = UrlFetchApp.fetchAll(requests);
    for (var ri = 0; ri < responses.length; ri++) {
      var fileId = chunk[ri];
      result[fileId] = [];
      try {
        var data  = JSON.parse(responses[ri].getContentText());
        var items = data.items || data.permissions || [];
        for (var i = 0; i < items.length; i++) {
          var p         = items[i];
          var permEmail = _getPermissionEmail(p);
          var inherited = !!p.inherited ||
            (p.permissionDetails && _hasInheritedPermissionDetail(p.permissionDetails));
          if (!emailMap[permEmail]) continue;
          if (inherited) {
            var inheritedFrom = _getInheritedFromPermission(p);
            if (REMOVE_INHERITED_PARENT_PERMISSION && inheritedFrom) {
              result[fileId].push({
                id: p.id,
                role: p.role || 'unknown',
                email: permEmail,
                inherited: true,
                inheritedFrom: inheritedFrom,
                removeFromFileId: inheritedFrom,
                removeFromParent: true
              });
            }
          } else {
            result[fileId].push({ id: p.id, role: p.role || 'unknown', email: permEmail });
          }
        }
      } catch (e) {}
    }
  }
  return result;
}

function _batchFindMissingDirectPermissions(fileIds, emails, state) {
  state.directPermissionMap = state.directPermissionMap || {};
  var result = {};
  var missing = [];
  for (var i = 0; i < fileIds.length; i++) {
    var fileId = fileIds[i];
    if (state.directPermissionMap[fileId]) {
      result[fileId] = state.directPermissionMap[fileId];
    } else {
      missing.push(fileId);
    }
  }
  if (missing.length > 0) {
    var fetched = _batchFindDirectPermissions(missing, emails);
    for (var id in fetched) {
      if (!Object.prototype.hasOwnProperty.call(fetched, id)) continue;
      result[id] = fetched[id];
      if (fetched[id] && fetched[id].length > 0) {
        state.directPermissionMap[id] = fetched[id];
      }
    }
    for (var m = 0; m < missing.length; m++) {
      var missingId = missing[m];
      if (result[missingId] && result[missingId].length > 0) continue;
      var fallback = _findRootDriveAppPermissions(missingId, emails, state);
      if (fallback.length > 0) {
        result[missingId] = fallback;
        state.directPermissionMap[missingId] = fallback;
      }
    }
  }
  return result;
}

function _findRootDriveAppPermissions(fileId, emails, state) {
  if (!state || fileId !== state.rootId) return [];

  var direct = _findDirectPermissionsFromAdvancedDrive(fileId, emails, state);
  if (direct.length > 0) return direct;

  var item = null;
  try {
    item = DriveApp.getFolderById(fileId);
  } catch (folderError) {
    try {
      item = DriveApp.getFileById(fileId);
    } catch (fileError) {
      return [];
    }
  }

  var emailMap = _emailLookup(emails);
  var found = [];
  _collectDriveAppUsers(item.getEditors(), emailMap, 'writer', found, fileId);
  _collectDriveAppUsers(item.getViewers(), emailMap, 'reader', found, fileId);

  if (found.length > 0) {
    var roles = [];
    for (var i = 0; i < found.length; i++) {
      roles.push(found[i].email + ': ' + found[i].role);
    }
    _log(state, '▶ Fallback DriveApp: tìm thấy quyền trên folder gốc (' + roles.join(', ') + '). Sẽ gỡ bằng DriveApp nếu Drive API không gỡ được.');
  }
  return found;
}

function _findDirectPermissionsFromAdvancedDrive(fileId, emails, state) {
  var emailMap = _emailLookup(emails);
  var direct = [];
  var inheritedMatches = [];
  var summaries = [];
  try {
    var page = Drive.Permissions.list(fileId, {
      supportsAllDrives: true,
      supportsTeamDrives: true,
      fields: 'items(id,type,role,value,emailAddress,permissionDetails(inherited,inheritedFrom,role,permissionType))'
    });
    var items = page.items || page.permissions || [];
    for (var i = 0; i < items.length; i++) {
      var p = items[i] || {};
      var permEmail = _getPermissionEmail(p);
      var inherited = !!p.inherited ||
        (p.permissionDetails && _hasInheritedPermissionDetail(p.permissionDetails));
      summaries.push(_summarizePermissionForLog(p, permEmail, inherited));
      if (!permEmail || !emailMap[permEmail]) continue;
      if (inherited) {
        inheritedMatches.push({
          id: p.id || '',
          role: p.role || 'unknown',
          email: permEmail,
          inheritedFrom: _getInheritedFromPermission(p)
        });
      } else {
        direct.push({
          id: p.id || '',
          role: p.role || 'unknown',
          email: permEmail
        });
      }
    }
  } catch (e) {
    _log(state, '⚠ Không đọc được danh sách quyền trực tiếp trên folder gốc qua Drive API: ' + (e.message || e));
    return [];
  }

  if (direct.length > 0) {
    _log(state, '▶ Drive API tìm thấy quyền trực tiếp trên folder gốc: ' + _formatPermissionRoles(direct));
  } else if (inheritedMatches.length > 0) {
    _log(state, '⚠ Email cần gỡ đang có quyền kế thừa trên folder này: ' + _formatInheritedPermissionRoles(inheritedMatches));
    if (REMOVE_INHERITED_PARENT_PERMISSION) {
      var parentRemovals = _buildInheritedParentRemovalPermissions(inheritedMatches, state);
      if (parentRemovals.length > 0) {
        _log(state, '⚠ Đã bật xóa quyền kế thừa: tool sẽ gỡ quyền tại folder cha cấp quyền. Việc này có thể ảnh hưởng các folder/file khác cùng kế thừa từ folder cha đó.');
        return parentRemovals;
      }
      _log(state, '⚠ Không có inheritedFrom nên chưa xác định được folder cha để gỡ tự động.');
    } else {
      _log(state, '   Bật REMOVE_INHERITED_PARENT_PERMISSION=true nếu muốn gỡ quyền tại folder cha cấp quyền.');
    }
  }
  return direct;
}

function _getPermissionEmail(permission) {
  return String(
    permission.emailAddress ||
    permission.value ||
    permission.email ||
    ''
  ).toLowerCase();
}

function _summarizePermissionForLog(permission, email, inherited) {
  return [
    'id=' + (permission.id || '?'),
    'type=' + (permission.type || '?'),
    'role=' + (permission.role || '?'),
    'email=' + (email || '?'),
    'inherited=' + (inherited ? 'yes' : 'no'),
    'from=' + (_getInheritedFromPermission(permission) || '?')
  ].join(',');
}

function _formatPermissionRoles(permissions) {
  var roles = [];
  for (var i = 0; i < permissions.length; i++) {
    roles.push(permissions[i].email + ': ' + permissions[i].role);
  }
  return roles.join(', ');
}

function _formatInheritedPermissionRoles(permissions) {
  var roles = [];
  for (var i = 0; i < permissions.length; i++) {
    var source = permissions[i].inheritedFrom ? ' từ folder cha ' + permissions[i].inheritedFrom : '';
    roles.push(permissions[i].email + ': ' + permissions[i].role + source);
  }
  return roles.join(', ');
}

function _buildInheritedParentRemovalPermissions(permissions, state) {
  var removals = [];
  var seen = {};
  for (var i = 0; i < permissions.length; i++) {
    var p = permissions[i];
    if (!p || !p.id || !p.inheritedFrom) continue;
    var key = p.inheritedFrom + '|' + p.id;
    if (seen[key]) continue;
    seen[key] = true;
    removals.push({
      id: p.id,
      role: p.role || 'unknown',
      email: p.email,
      inherited: true,
      inheritedFrom: p.inheritedFrom,
      removeFromFileId: p.inheritedFrom,
      removeFromParent: true
    });
    _log(state, '▶ Chuẩn bị gỡ ' + p.email + ': ' + (p.role || 'unknown') + ' tại folder cha ' + p.inheritedFrom);
  }
  return removals;
}

function _getInheritedFromPermission(permission) {
  var details = permission && permission.permissionDetails ? permission.permissionDetails : [];
  for (var i = 0; i < details.length; i++) {
    if (details[i] && details[i].inheritedFrom) return details[i].inheritedFrom;
  }
  return '';
}

function _getPermissionRemovalFileId(permissions, defaultFileId) {
  for (var i = 0; i < permissions.length; i++) {
    if (permissions[i] && permissions[i].removeFromFileId) return permissions[i].removeFromFileId;
  }
  return defaultFileId;
}

function _hasQueuedPermissionRemoval(state, fileId, permissions) {
  state.queuedPermissionRemovalKeys = state.queuedPermissionRemovalKeys || {};
  var keys = _getPermissionRemovalKeys(fileId, permissions);
  for (var i = 0; i < keys.length; i++) {
    if (state.queuedPermissionRemovalKeys[keys[i]]) return true;
  }
  return false;
}

function _markQueuedPermissionRemoval(state, fileId, permissions) {
  state.queuedPermissionRemovalKeys = state.queuedPermissionRemovalKeys || {};
  var keys = _getPermissionRemovalKeys(fileId, permissions);
  for (var i = 0; i < keys.length; i++) {
    state.queuedPermissionRemovalKeys[keys[i]] = true;
  }
}

function _getPermissionRemovalKeys(fileId, permissions) {
  var keys = [];
  for (var i = 0; i < permissions.length; i++) {
    if (permissions[i] && permissions[i].id) {
      keys.push(fileId + '|' + permissions[i].id);
    }
  }
  return keys;
}

function _collectDriveAppUsers(users, emailMap, role, found, fileId) {
  for (var i = 0; i < users.length; i++) {
    var email = '';
    try {
      email = (users[i].getEmail() || '').toLowerCase();
    } catch (e) {}
    if (email && emailMap[email]) {
      found.push({ id: _getPermissionIdForEmail(email), role: role, email: email, fallback: 'driveapp', fileId: fileId });
    }
  }
}

function _getPermissionIdForEmail(email) {
  try {
    var perm = Drive.Permissions.getIdForEmail(email);
    return perm && perm.id ? perm.id : '';
  } catch (e) {
    return '';
  }
}

/**
 * Batch-fetch metadata cho nhiều file cùng lúc, điền vào parentCache và nameCache.
 * Dùng để pre-cache parent chain trước khi scan, giảm API call trong _isCandidateUnderRoot.
 */
function _batchFetchFileMeta(fileIds, state) {
  if (!fileIds || fileIds.length === 0) return;
  var token = ScriptApp.getOAuthToken();
  var CHUNK = 50;

  for (var b = 0; b < fileIds.length; b += CHUNK) {
    var chunk    = fileIds.slice(b, b + CHUNK);
    var requests = [];
    for (var ci = 0; ci < chunk.length; ci++) {
      requests.push({
        url: 'https://www.googleapis.com/drive/v2/files/' + encodeURIComponent(chunk[ci]) +
             '?supportsAllDrives=true&fields=id,title,mimeType,parents(id)',
        headers: { Authorization: 'Bearer ' + token },
        muteHttpExceptions: true
      });
    }
    var responses = UrlFetchApp.fetchAll(requests);
    for (var ri = 0; ri < responses.length; ri++) {
      try {
        var file = JSON.parse(responses[ri].getContentText());
        if (file && file.id) {
          _cacheParentsFromFile(file, state);
          _cacheNameFromFile(file, state);
        }
      } catch (e) {}
    }
  }
}

function _hasInheritedPermissionDetail(details) {
  if (!details || details.length === 0) return false;
  var hasDetail = false;
  for (var i = 0; i < details.length; i++) {
    if (!details[i]) continue;
    hasDetail = true;
    if (!details[i].inherited) return false;
  }
  return hasDetail;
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
  if (state.scanModeVersion !== SCAN_MODE_VERSION) return false;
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
