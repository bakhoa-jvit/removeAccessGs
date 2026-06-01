/**
 * ============================================================================
 *  GỠ QUYỀN TRUY CẬP của 1 người (theo email) khỏi 1 folder Drive
 *  và TẤT CẢ folder con + file bên trong (đệ quy).
 *
 *  Dùng cho tài khoản Gmail cá nhân — KHÔNG cần admin, KHÔNG cần credential.
 *  Bạn (người đang nắm quyền trên folder) tự chạy bằng tài khoản của mình.
 * ============================================================================
 *
 *  CÁCH DÙNG:
 *   1. Mở https://script.google.com  →  New project (Dự án mới)
 *   2. Xóa code mẫu, dán TOÀN BỘ file này vào.
 *   3. Sửa 3 dòng trong phần CONFIG bên dưới.
 *   4. Chọn hàm `removeAccess` ở thanh trên cùng → bấm Run (Chạy).
 *      Lần đầu Google sẽ hỏi cấp quyền → bấm Allow (cho phép tài khoản của bạn).
 *   5. Để DRY_RUN = true ở lần chạy đầu → tool chỉ LIỆT KÊ, KHÔNG xóa.
 *      Xem kết quả ở Execution log (Ctrl+Enter hoặc menu View > Logs).
 *   6. Nếu danh sách đúng → đổi DRY_RUN = false → chạy lại để gỡ THẬT.
 *
 *  LẤY ID FOLDER Ở ĐÂU?
 *   Mở folder `online_doctor` trong Drive, nhìn thanh địa chỉ:
 *   https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz
 *                                          └────────── phần này là ID ──────────┘
 * ============================================================================
 */

// ============================ CONFIG ============================
var TARGET_EMAIL   = 'dev_nghi_viec@gmail.com';  // email người cần gỡ quyền
var ROOT_FOLDER_ID = 'DAN_ID_FOLDER_VAO_DAY';    // ID folder online_doctor
var DRY_RUN        = true;   // true = chỉ XEM trước (không xóa). false = gỡ THẬT.
// ================================================================


function removeAccess() {
  var email = TARGET_EMAIL.trim().toLowerCase();
  var root  = DriveApp.getFolderById(ROOT_FOLDER_ID);

  var stats   = { scanned: 0, removed: 0, failed: 0 };
  var visited = {};   // tránh lặp vô hạn nếu folder có nhiều parent / shortcut

  Logger.log('===== %s =====', DRY_RUN ? 'DRY RUN — CHỈ XEM, KHÔNG XÓA' : 'THỰC THI — GỠ QUYỀN THẬT');
  Logger.log('Email cần gỡ : %s', email);
  Logger.log('Folder gốc   : %s', root.getName());
  Logger.log('---------------------------------------------');

  // Xử lý chính folder gốc, rồi đệ quy xuống bên trong
  processItem(root, true, email, stats);
  walk(root, email, stats, visited);

  Logger.log('---------------------------------------------');
  Logger.log('Tổng đã quét : %s mục', stats.scanned);
  Logger.log('%s quyền trên : %s mục', DRY_RUN ? 'SẼ gỡ' : 'ĐÃ gỡ', stats.removed);
  if (stats.failed) {
    Logger.log('⚠️  %s mục KHÔNG gỡ được (bạn không phải owner, hoặc quyền kế thừa từ folder cha) — xem dòng có dấu ✗', stats.failed);
  }
  if (stats.removed === 0) {
    Logger.log('Không tìm thấy quyền trực tiếp nào của email này trong cây folder.');
  }
}


/** Duyệt đệ quy: folder con trước, rồi tới file trong folder hiện tại. */
function walk(folder, email, stats, visited) {
  var subs = folder.getFolders();
  while (subs.hasNext()) {
    var f  = subs.next();
    var id = f.getId();
    if (visited[id]) continue;     // đã đi qua rồi thì bỏ
    visited[id] = true;
    processItem(f, true, email, stats);
    walk(f, email, stats, visited);
  }
  var files = folder.getFiles();
  while (files.hasNext()) {
    processItem(files.next(), false, email, stats);
  }
}


/** Kiểm tra 1 mục: nếu email có quyền (editor/viewer/commenter) thì gỡ. */
function processItem(item, isFolder, email, stats) {
  stats.scanned++;

  var editors = item.getEditors();
  var viewers = item.getViewers();   // gồm cả viewer và commenter

  var isEditor = false, isViewer = false;
  for (var i = 0; i < editors.length; i++) {
    if (editors[i].getEmail().toLowerCase() === email) { isEditor = true; break; }
  }
  for (var j = 0; j < viewers.length; j++) {
    if (viewers[j].getEmail().toLowerCase() === email) { isViewer = true; break; }
  }
  if (!isEditor && !isViewer) return;

  var label = (isFolder ? '[Folder] ' : '[File]   ') + item.getName();

  if (DRY_RUN) {
    Logger.log('• SẼ GỠ → %s', label);
    stats.removed++;
    return;
  }

  try {
    if (isEditor) item.removeEditor(email);
    if (isViewer) item.removeViewer(email);
    Logger.log('✓ đã gỡ → %s', label);
    stats.removed++;
  } catch (e) {
    Logger.log('✗ LỖI (%s) → %s', e.message, label);
    stats.failed++;
  }
}
