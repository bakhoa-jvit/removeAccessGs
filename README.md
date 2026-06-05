# Drive Cleanup Tool

Gỡ quyền truy cập trực tiếp của một hoặc nhiều email khỏi một folder Google Drive và toàn bộ folder con/file bên trong.

Tool chạy bằng Google Apps Script, dùng được cho Gmail cá nhân. Khi share cho người khác, có thể cấu hình để app chạy bằng quyền Drive của chính người đang mở app.

## Tính năng

- Quét toàn bộ cây folder theo đệ quy.
- Hỗ trợ nhập nhiều email trong một lần chạy; tool vẫn quét cây folder một lần rồi lọc nhiều email trên cùng dữ liệu quyền.
- Hiển thị log/progress gần realtime.
- Quét liên tục bằng Drive API (`Drive.Files.list`) để giảm thời gian duyệt cây folder lớn.
- Không gỡ quyền cho tới khi người dùng bấm `Xác nhận gỡ quyền`.
- Có thể bấm `Ngưng` bất cứ lúc nào để lưu checkpoint, xem các mục đã tìm thấy, rồi chọn `Xác nhận gỡ quyền` hoặc `Tiếp tục`.
- Danh sách quyền cần gỡ được lưu lại, nên lúc xác nhận không phải quét lại.
- Hỗ trợ Drive lớn bằng checkpoint và UI tự chạy tiếp khi gần timeout.
- Mỗi người dùng có tiến trình riêng khi app được share cho nhiều người.
- An toàn hơn khi reload, reset hoặc ngưng giữa chừng rồi chạy lại.
- Đảm bảo `Xác nhận gỡ quyền` luôn hoạt động đúng ngay sau khi bấm `Ngưng` (đã sửa race condition).

## Cài đặt Apps Script

1. Vào `script.google.com` và tạo project mới.
2. Dán nội dung `RemoveDriveAccess.gs` vào file script.
3. Tạo file HTML tên `index` và dán nội dung `index.html`.
4. Vào Project Settings, bật:
   `Show "appsscript.json" manifest file in editor`
5. Mở `appsscript.json` và dán nội dung file `appsscript.json` trong repo này.
6. Ở mục Services/Dịch vụ, bấm `+`, thêm `Drive API`.
7. Save project.

Tên file HTML phải là `index.html`, và code gọi:

```js
HtmlService.createHtmlOutputFromFile('index')
```

## Deploy Cho Người Khác Dùng Drive Của Họ

Khi deploy Web App, chọn:

```text
Execute as: User accessing the web app
Who has access: Anyone with Google account
```

Với cấu hình này:

- Mỗi người dùng đăng nhập Google của họ.
- Lần đầu dùng, họ sẽ cấp quyền Drive cho app.
- App chỉ thao tác trên Drive theo quyền của người đang dùng.
- Checkpoint/log/danh sách quét của mỗi người tách riêng.

Nếu chỉ dùng một mình, có thể để `Who has access: Only myself`.

## Cách Dùng Web App

1. Mở URL Web App.
2. Nhập email cần gỡ quyền. Có thể nhập nhiều email, ngăn cách bằng dấu phẩy, dấu chấm phẩy, khoảng trắng hoặc xuống dòng.
3. Nhập Folder ID gốc.
4. Bấm `Quét quyền`.
5. Trong lúc quét, có thể bấm `Ngưng` để lưu checkpoint và xem các mục đã tìm thấy.
6. Nếu muốn gỡ các mục đang chờ, bấm `Xác nhận gỡ quyền`.
7. Sau khi gỡ xong các mục đã xác nhận, app sẽ dừng ở checkpoint. Bấm `Tiếp tục` khi muốn quét tiếp.
8. Nếu để app chạy liên tục, app sẽ tự checkpoint và resume khi gần timeout.

Tool chỉ gỡ quyền trực tiếp. Nếu email có quyền do kế thừa từ folder cha khác, cần gỡ ở nơi cấp quyền gốc.

## Checkpoint Và Ngưng

Checkpoint được lưu theo từng người dùng. App lưu trạng thái job vào một file JSON trong Google Drive của người đang chạy app, đồng thời lưu ID file đó trong `PropertiesService.getUserProperties()`.

Khi bấm `Ngưng`, script không dừng giữa một thao tác nguy hiểm. Nó ghi yêu cầu ngưng, chờ tới điểm an toàn gần nhất, lưu checkpoint rồi chuyển nút `Ngưng` thành `Tiếp tục`.

**Cơ chế an toàn khi ngưng:** `pauseJob` chỉ đặt tín hiệu dừng (`PAUSED_JOB_ID_KEY`) khi worker đang chạy (`scanning`/`removing`) — không tự ghi state. Toàn bộ việc lưu checkpoint được thực hiện bởi worker qua `_finalizePauseCheckpoint`, đảm bảo trạng thái `awaiting_confirm` không bị ghi đè bởi một request `pauseJob` đến trễ. Trước đây, nếu `pauseJob` ghi state sau khi worker đã lưu checkpoint xong, trạng thái `awaiting_confirm` bị overwrite bởi `pause_requested`, khiến nút `Xác nhận gỡ quyền` trả về lỗi.

## Reset — Khi Nào Dùng

`Reset` xóa toàn bộ checkpoint hiện tại và đưa giao diện về trạng thái ban đầu. **Đây là nút thoát hiểm khi UI bị kẹt** — ví dụ khi log không cập nhật, các nút không phản hồi, hoặc job rơi vào trạng thái không nhất quán.

Sau khi Reset:

- Checkpoint bị xóa khỏi Drive và PropertiesService.
- Job cũ (nếu vẫn còn đang chạy trên server) sẽ tự dừng khi phát hiện bị đánh dấu reset — không thể ghi lại state.
- Mỗi user chỉ có một checkpoint hiện tại; bắt đầu job mới (khác email/folder) cũng tạo state mới và hủy state cũ.

> Nếu job bị lỗi hoặc UI không phản hồi, bấm Reset trước khi thử lại.

## Lấy Folder ID

Ví dụ URL:

```text
https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz
```

Folder ID là:

```text
1AbCdEfGhIjKlMnOpQrStUvWxYz
```

## CLI Mode Tùy Chọn

Trong `RemoveDriveAccess.gs`, sửa:

```js
var CLI_EMAIL     = 'user@example.com, other@example.com';
var CLI_FOLDER_ID = 'FOLDER_ID';
var CLI_DRY_RUN   = true;
```

Sau đó chạy hàm `removeAccess`.

- `CLI_DRY_RUN = true`: chỉ quét.
- `CLI_DRY_RUN = false`: quét xong thì gỡ quyền luôn.

Nếu đang chạy CLI và muốn ngưng tại checkpoint, chạy `pauseRemoveAccess()`, sau đó chạy `continueRemoveAccess()` để tiếp tục.

## Lưu Ý

- Cần bật `Drive API` trong Apps Script Services.
- Cần dùng `appsscript.json` trong repo này.
- Sau khi đổi code, manifest, service hoặc scope, phải deploy version mới.
- Web App không còn toggle xác nhận theo batch. Quy trình hiện tại là quét liên tục; người dùng chủ động bấm `Ngưng` để checkpoint/xác nhận khi cần.
- Nếu Google báo app chưa xác minh, người dùng nội bộ có thể chọn Advanced và tiếp tục. Public rộng có thể cần OAuth verification.
- Một số file/folder có thể không đọc hoặc không gỡ được quyền nếu người chạy app không có quyền quản lý chia sẻ trên item đó. Các mục này sẽ được ghi lỗi trong log và cần owner/người có quyền cao hơn xử lý.
