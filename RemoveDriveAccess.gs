/**
 * ============================================================================
 *  Drive Cleanup Tool — Web App + CLI
 *  Gỡ quyền truy cập của 1 người (theo email) khỏi 1 folder Drive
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
 *   Script tự dừng trước 6 phút, lưu checkpoint, tạo trigger chạy tiếp sau 60s.
 *   Bạn không cần làm gì — theo dõi trên UI hoặc tab Executions.
 *
 *  HỦY GIỮA CHỪNG:
 *   Web App: bấm nút Hủy.  |  CLI: chạy cancelRemoveAccess().
 * ============================================================================
 */

// ========================= CLI CONFIG =========================================
var CLI_EMAIL     = 'dev_nghi_viec@gmail.com';  // email cần gỡ
var CLI_FOLDER_ID = 'DAN_ID_FOLDER_VAO_DAY';    // ID folder gốc
var CLI_DRY_RUN   = true;  // true = chỉ quét. false = quét xong thì gỡ thật.
// ==============================================================================

var MAX_RUNTIME_MS = 5 * 60 * 1000;  // dừng sau 5 phút (buffer trước giới hạn 6')
var PROPS_KEY      = 'REMOVE_ACCESS_STATE';
var STATE_FILE_ID_KEY = 'REMOVE_ACCESS_STATE_FILE_ID';
var ACTIVE_JOB_ID_KEY = 'REMOVE_ACCESS_ACTIVE_JOB_ID';
var CONTINUE_FUNC  = 'continueRemoveAccess';
var SAVE_EVERY     = 5;   // lưu state vào PropertiesService mỗi N mục (để UI cập nhật)
var SAVE_EVERY_MS  = 1000; // hoặc lưu tối đa mỗi N ms để log gần realtime hơn
var MAX_LOG_LINES  = 200; // giữ tối đa N dòng log gần nhất trong state
var USE_ADVANCED_DRIVE_API = true; // cần bật Services > Drive API trong Apps Script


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
 * UI sẽ gọi continueRemoveAccess() để bắt đầu xử lý; trigger chỉ dùng khi cần chạy tiếp.
 */
function startJob(email, folderId) {
  email    = (email    || '').trim().toLowerCase();
  folderId = (folderId || '').trim();

  if (!email)    throw new Error('Email không được để trống.');
  if (!folderId) throw new Error('Folder ID không được để trống.');

  // Kiểm tra folder tồn tại và có quyền truy cập
  try {
    DriveApp.getFolderById(folderId).getName();
  } catch (e) {
    throw new Error('Không tìm thấy folder hoặc bạn không có quyền truy cập. Kiểm tra lại Folder ID.');
  }

  _deleteTrigger();
  var state = _buildInitialState(email, folderId);
  _getUserScopedProperties().setProperty(ACTIVE_JOB_ID_KEY, state.jobId);
  _log(state, '▶ Dùng Drive API để đọc quyền trực tiếp. Nếu lỗi, hãy bật Services (+) > Drive API.');
  _saveState(state);

  return { ok: true, jobId: state.jobId };
}

/** UI gọi mỗi giây để lấy tiến độ. */
function getProgress() {
  var state = _loadState();
  if (!state) {
    return { status: 'idle', stats: { scanned: 0, found: 0, removed: 0, failed: 0 }, logs: [], pass: 1 };
  }
  return {
    status:      state.status,
    phase:       state.phase,
    jobId:       state.jobId || '',
    stats:       state.stats,
    logs:        state.logs  || [],
    pass:        state.pass  || 1,
    updatedAt:   state.updatedAt || '',
    matchCount:  state.matches ? state.matches.length : 0,
    removeIndex: state.removeIndex || 0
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
  state.stats.removed = 0;
  state.stats.failed = 0;
  state.updatedAt = new Date().toISOString();
  _log(state, '▶ Đã xác nhận. Bắt đầu gỡ quyền trên ' + state.matches.length + ' mục đã tìm thấy...');
  _saveState(state);
  return { ok: true };
}

/** UI gọi để hủy job giữa chừng. */
function cancelJob(jobId) {
  _deleteTrigger();
  var state = _loadState();
  if (state) {
    if (jobId && state.jobId && jobId !== state.jobId) return { ok: true, stale: true };
    _getUserScopedProperties().setProperty(ACTIVE_JOB_ID_KEY, state.jobId);
    state.status    = 'cancelled';
    state.updatedAt = new Date().toISOString();
    _log(state, '🛑 Đã hủy bởi người dùng.');
    _saveState(state);
  }
  return { ok: true };
}


// ==============================================================================
//  CLI MODE — Chạy trực tiếp từ Apps Script editor
// ==============================================================================

function removeAccess() {
  _deleteCheckpoint();
  _deleteTrigger();
  var state = _buildInitialState(
    CLI_EMAIL.trim().toLowerCase(), CLI_FOLDER_ID
  );
  Logger.log('===== QUÉT QUYỀN TRỰC TIẾP =====');
  Logger.log('Email cần gỡ : %s', state.email);
  Logger.log('Folder gốc   : %s [%s]', DriveApp.getFolderById(CLI_FOLDER_ID).getName(), CLI_FOLDER_ID);
  Logger.log('---------------------------------------------');
  _run(state, /*cliMode=*/true);
  if (!CLI_DRY_RUN && state.status === 'awaiting_confirm') {
    state.phase = 'remove';
    state.status = 'removing';
    state.removeIndex = 0;
    _run(state, /*cliMode=*/true);
  }
}

function cancelRemoveAccess() {
  _deleteTrigger();
  _deleteCheckpoint();
  Logger.log('🛑 Đã hủy. Trigger và checkpoint đã được xóa.');
}


// ==============================================================================
//  TRIGGER HANDLER — Được gọi bởi trigger (cả lần đầu lẫn các lần tiếp theo)
// ==============================================================================

function continueRemoveAccess(jobId) {
  var lock = LockService.getUserLock();
  if (!lock.tryLock(1000)) return;

  var state = null;
  try {
    state = _loadState();
    if (!state) { _deleteTrigger(); return; }
    if (jobId && state.jobId && jobId !== state.jobId) return;
    if (state.status === 'cancelled') { _deleteTrigger(); return; }

    if (state.pass > 1) {
      if (state.phase === 'remove') {
        _log(state, '▶ Tiếp tục lần ' + state.pass + ' — còn ' + ((state.matches || []).length - (state.removeIndex || 0)) + ' mục cần gỡ');
      } else {
        _log(state, '▶ Tiếp tục lần ' + state.pass + ' — còn ' + state.queue.length + ' folder trong queue');
      }
    }

    _run(state, /*cliMode=*/false);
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

function _buildInitialState(email, folderId) {
  return {
    jobId:     Utilities.getUuid(),
    email:     email,
    phase:     'scan',
    rootId:    folderId,
    queue:     [folderId],
    visited:   {},
    matches:   [],
    removeIndex: 0,
    stats:     { scanned: 0, found: 0, removed: 0, failed: 0 },
    pass:      1,
    status:    'scanning',
    logs:      [],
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

    // ── Sắp hết giờ → checkpoint + trigger tiếp ──────────────────────────────
    if (Date.now() - startTime > MAX_RUNTIME_MS) {
      state.pass++;
      state.updatedAt = new Date().toISOString();
      _log(state, '⏸ Sắp timeout — đã lưu checkpoint. Trigger chạy tiếp sau 60 giây...');
      _log(state, '   Queue còn: ' + state.queue.length + ' folder | Đã quét: ' + state.stats.scanned + ' | Tìm thấy: ' + state.stats.found);
      _saveState(state);
      _deleteTrigger();
      ScriptApp.newTrigger(CONTINUE_FUNC).timeBased().after(60 * 1000).create();
      if (cliMode) {
        Logger.log('⏸ Sắp timeout — đã lưu checkpoint. Trigger chạy tiếp sau 60 giây.');
        Logger.log('   Queue còn: %s folder', state.queue.length);
      }
      return;
    }

    // ── Lấy folder tiếp theo ─────────────────────────────────────────────────
    var folderId = state.queue.shift();
    if (state.visited[folderId]) continue;
    state.visited[folderId] = true;

    var folder;
    try {
      folder = DriveApp.getFolderById(folderId);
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

    var scanMsg = '▶ Đang quét folder: ' + folder.getName();
    _log(state, scanMsg);
    if (cliMode) Logger.log(scanMsg);

    // ── Xử lý bản thân folder này ────────────────────────────────────────────
    _scanItem(folder, true, state, cliMode);
    itemsSinceLastSave++;
    if (!cliMode && _shouldSave(itemsSinceLastSave, lastSaveTime)) {
      state.updatedAt = new Date().toISOString();
      _saveState(state);
      itemsSinceLastSave = 0;
      lastSaveTime = Date.now();
    }

    // ── Thêm folder con vào queue (BFS) ──────────────────────────────────────
    var subs = folder.getFolders();
    while (subs.hasNext()) {
      var sub = subs.next();
      if (!state.visited[sub.getId()]) state.queue.push(sub.getId());
    }

    // ── Xử lý file trong folder ───────────────────────────────────────────────
    var files = folder.getFiles();
    while (files.hasNext()) {
      _scanItem(files.next(), false, state, cliMode);
      itemsSinceLastSave++;
      if (!cliMode && _shouldSave(itemsSinceLastSave, lastSaveTime)) {
        state.updatedAt = new Date().toISOString();
        _saveState(state);
        itemsSinceLastSave = 0;
        lastSaveTime = Date.now();
      }
    }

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
  state.status    = 'awaiting_confirm';
  state.updatedAt = new Date().toISOString();

  _log(state, '---------------------------------------------');
  _log(state, '✅ QUÉT XONG (sau ' + state.pass + ' lần chạy)');
  _log(state, 'Đã quét       : ' + state.stats.scanned + ' mục');
  _log(state, 'Tìm thấy      : ' + state.stats.found + ' mục có quyền trực tiếp');
  if (state.stats.found === 0) {
    _log(state, 'Không tìm thấy quyền trực tiếp nào của email này trong cây folder.');
    state.status = 'done';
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
function _scanItem(item, isFolder, state, cliMode) {
  state.stats.scanned++;

  var permissions = _findDirectPermissions(item.getId(), state.email);
  if (permissions.length === 0) return;

  var label = (isFolder ? '[Folder] ' : '[File]   ') + item.getName();
  var roles = [];
  for (var i = 0; i < permissions.length; i++) {
    roles.push(permissions[i].role);
  }

  state.matches.push({
    id: item.getId(),
    name: item.getName(),
    type: isFolder ? 'folder' : 'file',
    permissions: permissions
  });
  state.stats.found = state.matches.length;

  var foundMsg = '• TÌM THẤY → ' + label + ' (' + roles.join(', ') + ')';
  _log(state, foundMsg);
  if (cliMode) Logger.log(foundMsg);
}

function _runRemove(state, cliMode) {
  var startTime = Date.now();
  var itemsSinceLastSave = 0;
  var lastSaveTime = startTime;
  var matches = state.matches || [];

  while (state.removeIndex < matches.length) {
    if (Date.now() - startTime > MAX_RUNTIME_MS) {
      state.pass++;
      state.updatedAt = new Date().toISOString();
      _log(state, '⏸ Sắp timeout — đã lưu checkpoint. Trigger gỡ tiếp sau 60 giây...');
      _log(state, '   Còn: ' + (matches.length - state.removeIndex) + ' mục | Đã gỡ: ' + state.stats.removed);
      _saveState(state);
      _deleteTrigger();
      ScriptApp.newTrigger(CONTINUE_FUNC).timeBased().after(60 * 1000).create();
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
      if (match.isEditor) item.removeEditor(state.email);
      if (match.isViewer) item.removeViewer(state.email);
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

function _findDirectPermissions(fileId, email) {
  if (!USE_ADVANCED_DRIVE_API || typeof Drive === 'undefined' || !Drive.Permissions) {
    throw new Error('Chưa bật Advanced Drive API. Vào Apps Script: Services (+) > Drive API > Add, rồi deploy lại.');
  }

  var res = Drive.Permissions.list(fileId, { supportsAllDrives: true });
  var items = res.items || res.permissions || [];
  var found = [];

  for (var i = 0; i < items.length; i++) {
    var p = items[i];
    var permEmail = (p.emailAddress || p.value || '').toLowerCase();
    var inherited = !!p.inherited || !!p.permissionDetails && _hasInheritedPermissionDetail(p.permissionDetails);

    if (permEmail === email && !inherited) {
      found.push({
        id: p.id,
        role: p.role || 'unknown'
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
//  HELPERS — Log, Checkpoint, Trigger
// ==============================================================================

/** Thêm dòng vào state.logs, giữ tối đa MAX_LOG_LINES dòng gần nhất. */
function _log(state, msg) {
  if (!state.logs) state.logs = [];
  state.logs.push(msg);
  if (state.logs.length > MAX_LOG_LINES) state.logs.shift();
}

function _saveState(state) {
  var json = JSON.stringify(state);
  var props = _getUserScopedProperties();
  var activeJobId = props.getProperty(ACTIVE_JOB_ID_KEY);
  if (activeJobId && state.jobId && activeJobId !== state.jobId) return;
  if (!activeJobId && state.jobId) props.setProperty(ACTIVE_JOB_ID_KEY, state.jobId);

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
