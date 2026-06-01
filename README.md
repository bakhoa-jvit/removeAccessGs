# Tool gỡ quyền Drive của 1 người khỏi folder (đệ quy)

Gỡ quyền truy cập của 1 email khỏi 1 folder Drive **và toàn bộ folder con + file bên trong**.
Dùng cho **Gmail cá nhân**, **không cần admin**, **không cần dev kia làm gì** — bạn (người nắm
quyền trên folder cha) tự chạy bằng tài khoản của mình.

## Các bước

1. Mở https://script.google.com → **New project**.
2. Xóa code mẫu, dán toàn bộ nội dung file [`RemoveDriveAccess.gs`](RemoveDriveAccess.gs) vào.
3. Sửa phần `CONFIG` đầu file:
   - `TARGET_EMAIL`  → email dev cần gỡ.
   - `ROOT_FOLDER_ID` → ID folder `online_doctor` (lấy từ URL khi mở folder, xem dưới).
   - `DRY_RUN`        → để **`true`** cho lần đầu.
4. Chọn hàm `removeAccess` → bấm **Run**. Lần đầu Google hỏi cấp quyền → **Allow**.
5. Mở **Execution log** (`Ctrl+Enter`) để xem danh sách "SẼ GỠ".
6. Nếu đúng → đổi `DRY_RUN = false` → **Run** lại để gỡ thật.

### Lấy `ROOT_FOLDER_ID` ở đâu?

Mở folder trong Drive, nhìn thanh địa chỉ:

```
https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz
                                        └──────────── đây là ID ───────────┘
```

## Lưu ý

- **DRY_RUN = true trước đã.** Luôn xem trước rồi mới gỡ thật (gỡ nhầm thì phải share lại tay).
- File/folder **bạn không phải owner** có thể gỡ không được → log sẽ ghi dấu `✗`, xử lý tay những cái đó.
- Quyền **kế thừa từ folder cha**: nếu dev được add thẳng vào `online_doctor` thì gỡ ở chính
  folder đó là mất luôn quyền bên trong. Tool vẫn quét hết để dọn cả các chỗ được share *trực tiếp*.
- Folder rất lớn: Apps Script giới hạn ~6 phút/lần chạy. Nếu báo timeout, nhắn mình thêm phần
  chạy tiếp (resume) theo từng đợt.
