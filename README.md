# Clipnest

App lưu lịch sử clipboard cho Windows và macOS, xem dạng thẻ cuộn ngang (giống Paste trên macOS) và đồng bộ qua OneDrive, Google Drive hoặc Dropbox.

## Tính năng

- **Tự lưu khi copy**: văn bản (kèm HTML để dán giữ định dạng), hình ảnh, file/thư mục (lưu đường dẫn + bản sao file ≤ 20 MB, chỉnh được).
- **Panel cuộn ngang** ở đáy màn hình, mở bằng `Ctrl+Shift+V` (đổi được) hoặc bấm icon ở khay hệ thống.
  - Mỗi thẻ hiện app nguồn (icon + màu riêng), thời gian, nội dung xem trước; mã màu `#rrggbb` hiện thành ô màu.
  - Lăn chuột dọc = cuộn ngang. Tìm kiếm (cứ gõ là tìm), lọc theo Văn bản / Hình ảnh / File / Đã ghim.
  - `Space` xem trước toàn bộ nội dung (văn bản dài, ảnh cỡ thật, danh sách file kèm đường dẫn) trong khung lớn phía trên panel; `←` `→` để chuyển mục khi đang xem, `Space` hoặc `Esc` để đóng.
  - Panel mở mà không lấy focus của app đang gõ (giống Win+V của Windows), nên nội dung được chèn đúng chỗ con trỏ hoặc chỉ thay đoạn đang bôi đen.
  - `Enter` dán vào app đang dùng, `Shift+Enter` dán chữ thuần, `Ctrl+1..9` dán nhanh, `Ctrl+P` ghim, `Del` xoá, chuột phải để có thêm lựa chọn.
- **Riêng tư**: bỏ qua nội dung mà trình quản lý mật khẩu đánh dấu là nhạy cảm, bỏ qua các app trong danh sách loại trừ, có thể tạm dừng ghi từ khay hệ thống. Trên Windows, nội dung copy từ tab ẩn danh cũng được bỏ qua, trừ khi bạn bật trong Cài đặt.
- **Đồng bộ cloud**: dữ liệu nằm trong thư mục riêng của app (OneDrive `Apps/…`, Google Drive *appDataFolder* ẩn, Dropbox `Apps/…`). Tuỳ chọn **mã hoá đầu-cuối** AES-256-GCM bằng mật khẩu của bạn. Token đăng nhập được mã hoá bằng DPAPI (Windows) hoặc Keychain (macOS).

## Dùng Win+V thay clipboard của Windows

Bật **Cài đặt → Dùng Win+V thay cho clipboard của Windows**. App thêm `V` vào giá trị `DisabledHotkeys` trong `HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced` (chỉ tài khoản hiện tại, không cần quyền admin), rồi hỏi để khởi động lại Explorer. Sau đó Win+V mở Clipnest. Trong lúc chờ, phím tắt thường (mặc định `Ctrl+Shift+V`) vẫn dùng được. Tắt tuỳ chọn thì `V` được gỡ khỏi giá trị đó, các phím khác bạn đã tắt vẫn giữ nguyên.

## Trên macOS

- Chạy trên cả chip Apple và Intel.
- Mở bằng `Cmd+Shift+V` hoặc icon trên thanh menu. Các phím `Ctrl` ở trên đổi thành `Cmd`, xoá bằng `Cmd+Backspace`.
- App chưa có chữ ký của Apple nên lần đầu bị chặn: vào **System Settings → Privacy & Security** và bấm **Open Anyway**.
- Để app tự dán, bật Clipnest trong **Privacy & Security → Accessibility**. Không bật thì app chỉ copy, bạn tự nhấn `Cmd+V`.

## Phiên bản Windows hỗ trợ

- **Windows 10 và Windows 11**, bản 64-bit (x64). App dùng WebView2 có sẵn trong Windows; máy nào thiếu thì bộ cài tự tải về.
- Tuỳ chọn Win+V áp dụng cho Windows 10 bản 1809 trở lên và Windows 11 (các bản có clipboard history của Windows).
