# Drive Cleanup Tool

Gỡ quyền truy cập trực tiếp của một email khỏi một folder Google Drive và toàn bộ folder con/file bên trong.

Tool chạy bằng Google Apps Script, dùng được cho Gmail cá nhân. Khi share cho người khác, có thể cấu hình để app chạy bằng quyền Drive của chính người đang mở app.

## Tính năng

- Quét toàn bộ cây folder theo đệ quy.
- Hiển thị log/progress gần realtime.
- Quét trước, xác nhận sau: không gỡ quyền cho tới khi người dùng bấm xác nhận.
- Sau khi quét, danh sách quyền cần gỡ được lưu lại, nên lúc xác nhận không phải quét lại.
- Hỗ trợ Drive lớn bằng checkpoint và trigger chạy tiếp khi gần timeout.
- Mỗi người dùng có tiến trình riêng khi app được share cho nhiều người.
- An toàn hơn khi reload, reset hoặc hủy giữa chừng rồi chạy lại.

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
2. Nhập email cần gỡ quyền.
3. Nhập Folder ID gốc.
4. Bấm `Quét quyền`.
5. Xem số mục tìm thấy và log.
6. Nếu đúng, bấm `Xác nhận gỡ quyền`.

Tool chỉ gỡ quyền trực tiếp. Nếu email có quyền do kế thừa từ folder cha khác, cần gỡ ở nơi cấp quyền gốc.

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
var CLI_EMAIL     = 'user@example.com';
var CLI_FOLDER_ID = 'FOLDER_ID';
var CLI_DRY_RUN   = true;
```

Sau đó chạy hàm `removeAccess`.

- `CLI_DRY_RUN = true`: chỉ quét.
- `CLI_DRY_RUN = false`: quét xong thì gỡ quyền luôn.

## Lưu Ý

- Cần bật `Drive API` trong Apps Script Services.
- Cần dùng `appsscript.json` trong repo này.
- Sau khi đổi code, manifest, service hoặc scope, phải deploy version mới.
- Nếu Google báo app chưa xác minh, người dùng nội bộ có thể chọn Advanced và tiếp tục. Public rộng có thể cần OAuth verification.
- Một số file/folder có thể không đọc hoặc không gỡ được quyền nếu người chạy app không có quyền quản lý chia sẻ trên item đó. Các mục này sẽ được ghi lỗi trong log và cần owner/người có quyền cao hơn xử lý.
