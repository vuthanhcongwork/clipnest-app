# Clipboard Sync

App lưu lịch sử clipboard cho Windows, xem dạng thẻ cuộn ngang (giống Paste trên macOS) và đồng bộ qua OneDrive, Google Drive hoặc Dropbox.

## Tính năng

- **Tự lưu khi copy**: văn bản (kèm HTML để dán giữ định dạng), hình ảnh, file/thư mục (lưu đường dẫn + bản sao file ≤ 20 MB, chỉnh được).
- **Panel cuộn ngang** ở đáy màn hình, mở bằng `Ctrl+Shift+V` (đổi được) hoặc bấm icon ở khay hệ thống.
  - Mỗi thẻ hiện app nguồn (icon + màu riêng), thời gian, nội dung xem trước; mã màu `#rrggbb` hiện thành ô màu.
  - Lăn chuột dọc = cuộn ngang. Tìm kiếm (cứ gõ là tìm), lọc theo Văn bản / Hình ảnh / File / Đã ghim.
  - `Space` xem trước toàn bộ nội dung (văn bản dài, ảnh cỡ thật, danh sách file kèm đường dẫn) trong khung lớn phía trên panel; `←` `→` để chuyển mục khi đang xem, `Space` hoặc `Esc` để đóng.
  - Panel mở mà không lấy focus của app đang gõ (giống Win+V của Windows), nên nội dung được chèn đúng chỗ con trỏ hoặc chỉ thay đoạn đang bôi đen.
  - `Enter` dán vào app đang dùng, `Shift+Enter` dán chữ thuần, `Ctrl+1..9` dán nhanh, `Ctrl+P` ghim, `Del` xoá, chuột phải để có thêm lựa chọn.
- **Riêng tư**: bỏ qua nội dung mà trình quản lý mật khẩu đánh dấu là nhạy cảm, bỏ qua các app trong danh sách loại trừ, có thể tạm dừng ghi từ khay hệ thống.
- **Đồng bộ cloud**: dữ liệu nằm trong thư mục riêng của app (OneDrive `Apps/…`, Google Drive *appDataFolder* ẩn, Dropbox `Apps/…`). Tuỳ chọn **mã hoá đầu-cuối** AES-256-GCM bằng mật khẩu của bạn. Token đăng nhập được mã hoá bằng DPAPI của Windows.

## Dùng Win+V thay clipboard của Windows

Bật **Cài đặt → Dùng Win+V thay cho clipboard của Windows**. App thêm `V` vào giá trị `DisabledHotkeys` trong `HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced` (chỉ tài khoản hiện tại, không cần quyền admin), rồi hỏi để khởi động lại Explorer. Sau đó Win+V mở Clipboard Sync. Trong lúc chờ, phím tắt thường (mặc định `Ctrl+Shift+V`) vẫn dùng được. Tắt tuỳ chọn thì `V` được gỡ khỏi giá trị đó, các phím khác bạn đã tắt vẫn giữ nguyên.

## Phiên bản Windows hỗ trợ

- **Windows 10 và Windows 11**, bản 64-bit (x64). Electron 33 không còn chạy trên Windows 7, 8 và 8.1.
- Tuỳ chọn Win+V áp dụng cho Windows 10 bản 1809 trở lên và Windows 11 (các bản có clipboard history của Windows).
- Muốn chạy trên máy ARM (Surface Pro X, Snapdragon) hoặc Windows 32-bit thì build thêm `--arm64` / `--ia32`.

## Chạy

```bash
npm install
npm start          # chạy bản dev
npm test           # test logic đồng bộ
npm run dist       # tạo bộ cài dist/Clipboard Sync Setup x.y.z.exe
```

Dữ liệu lưu tại `%APPDATA%\Clipboard Sync`.

## Cấu hình đăng nhập cloud

Đăng nhập luôn qua trình duyệt bằng tài khoản Microsoft / Google / Dropbox của người dùng (SSO). Tài khoản công ty (Microsoft 365, Google Workspace) dùng đúng cổng đăng nhập SSO của công ty; app không bao giờ thấy mật khẩu.

### Client ID dùng chung (đăng nhập một chạm)

Điền Client ID vào [src/main/sync/builtin-clients.js](src/main/sync/builtin-clients.js) rồi build lại: người dùng chỉ cần bấm **Đăng nhập bằng Microsoft / Google / Dropbox**, không phải tự đăng ký app. Ô Client ID riêng vẫn còn trong mục *Dùng Client ID riêng (nâng cao)* và được ưu tiên nếu có nhập. Client ID của app desktop là thông tin công khai (luồng PKCE bảo vệ việc đăng nhập), commit vào repo được. Đăng ký mỗi dịch vụ một lần theo các bước dưới đây, lưu ý:

- **Microsoft**: chọn *personal Microsoft accounts* + *any organizational directory* để cả tài khoản cá nhân lẫn tài khoản công ty đăng nhập được. Một số công ty chặn người dùng tự cấp quyền cho app lạ; khi đó quản trị viên phải *Grant admin consent* một lần.
- **Google**: ở chế độ *Testing* chỉ tối đa 100 email trong *Test users* đăng nhập được và phải đăng nhập lại sau 7 ngày. Muốn ai cũng dùng được thì *Publish app*; Google có thể yêu cầu xác minh app cho scope `drive.appdata`.
- **Dropbox**: app mới ở trạng thái *Development* cho tối đa 500 người dùng; muốn hơn thì *Apply for production*.

### Client ID riêng

Mỗi dịch vụ cần một "app" đăng ký dưới tài khoản của bạn để lấy Client ID. Làm một lần, rồi dán vào **Cài đặt → Đồng bộ cloud** và bấm **Đăng nhập & kết nối**. App mở trình duyệt để bạn đăng nhập, rồi nhận mã qua `http://127.0.0.1:53682/callback` (hoặc `http://localhost:53682/callback`).

### OneDrive (Microsoft)

1. Vào <https://entra.microsoft.com> → **App registrations** → **New registration**.
2. *Supported account types*: chọn **Accounts in any organizational directory and personal Microsoft accounts**.
3. *Redirect URI*: nền tảng **Public client/native (mobile & desktop)**, URI `http://localhost`.
4. Mở **Authentication** → bật **Allow public client flows** = Yes.
5. **API permissions** → Microsoft Graph → Delegated → thêm `Files.ReadWrite.AppFolder` và `offline_access`.
6. Copy **Application (client) ID** vào ô OneDrive.

### Google Drive

1. Vào <https://console.cloud.google.com> → tạo project → **APIs & Services → Library** → bật **Google Drive API**.
2. **OAuth consent screen**: loại External, thêm scope `.../auth/drive.appdata`, thêm email của bạn vào **Test users** (khi app còn ở chế độ Testing, refresh token hết hạn sau 7 ngày — bấm *Publish app* để bỏ giới hạn này).
3. **Credentials → Create credentials → OAuth client ID** → loại **Desktop app**.
4. Copy **Client ID** và **Client secret** vào ô Google Drive (với app desktop, Google coi secret này là không bí mật).

### Dropbox

1. Vào <https://www.dropbox.com/developers/apps> → **Create app** → **Scoped access** → **App folder**.
2. Tab **Permissions**: tick `files.content.write` và `files.content.read` → Submit.
3. Tab **Settings** → *Redirect URIs*: thêm `http://127.0.0.1:53682/callback`.
4. Copy **App key** vào ô Dropbox.

## Cách đồng bộ hoạt động

- `index.json` trên cloud chứa metadata mọi mục; mỗi mục có `updatedAt`, bản mới hơn thắng. Xoá được ghi thành "tombstone" để máy khác cũng xoá theo (giữ 30 ngày).
- Ảnh, văn bản dài (> 8 KB) và bản sao file được tải lên thành file riêng, chỉ một lần.
- Đồng bộ chạy 5 giây sau mỗi lần copy và định kỳ (mặc định 2 phút).
- Bật mã hoá trước lần đồng bộ đầu tiên và dùng cùng mật khẩu trên mọi máy. Quên mật khẩu thì không đọc lại được dữ liệu trên cloud.

## Cấu trúc

```
src/main/main.js          cửa sổ, khay hệ thống, phím tắt, IPC, dán vào app trước đó
src/main/win32.js         gọi Win32 qua koffi: số thứ tự clipboard, CF_HDROP, gửi Ctrl+V
src/main/watcher.js       theo dõi clipboard và ghi nhận nội dung mới
src/main/store.js         lưu lịch sử (items.json + blobs/ + thumbs/)
src/main/settings.js      cài đặt + bí mật mã hoá DPAPI
src/main/sync/            OAuth PKCE, OneDrive / Google Drive / Dropbox, engine đồng bộ
src/renderer/             giao diện panel và trang cài đặt (Fluent 2)
src/renderer/vendor/      token Fluent 2 + Fluent System Icons, tạo bằng `npm run fluent`
```

Giao diện theo design system [Fluent 2](https://fluent2.microsoft.design) của Microsoft: token màu, bo góc, bóng đổ lấy từ `@fluentui/tokens`, icon từ `@fluentui/svg-icons`, tự đổi sáng/tối theo Windows.
