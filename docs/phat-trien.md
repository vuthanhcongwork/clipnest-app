# Ghi chú phát triển

App viết bằng [Tauri 2](https://tauri.app): phần lõi là Rust trong `src-tauri/`, giao diện là HTML/JS trong `src/renderer/`. Bản đầu tiên (0.1) viết bằng Electron, xem ở tag `v0.1.0`.

## Chạy

Cần Node.js, [Rust](https://rustup.rs), và trên Windows là *Desktop development with C++* của Visual Studio Build Tools.

```bash
npm install
npm run dev        # chạy bản dev
npm test           # test đồng bộ, mã hoá, đăng nhập, nhập dữ liệu cũ
npm run build -- --bundles nsis   # Windows; trên Mac dùng --bundles dmg
```

Không cài Rust cũng được: push lên `main` hoặc `tauri` thì GitHub Actions (`.github/workflows/build.yml`) build và test trên cả Windows lẫn macOS, bộ cài nằm ở mục **Artifacts** của lần chạy.

Dữ liệu nằm trong thư mục `com.vuthanhcong.clipnest.tauri`, bên trong `%APPDATA%` (Windows) hoặc `~/Library/Application Support` (macOS). Lần chạy đầu, app chép lịch sử và cài đặt của bản 0.1 từ `Clipboard Sync` (Windows) hoặc `Clipnest` (macOS); đăng nhập cloud và mật khẩu mã hoá phải nhập lại.

## Đăng nhập cloud

Đăng nhập qua trình duyệt bằng tài khoản Microsoft / Google / Dropbox của người dùng, app không bao giờ thấy mật khẩu. App nhận mã đăng nhập qua `http://127.0.0.1:53682/callback` (hoặc `http://localhost:53682/callback`).

Client ID nằm trong `src-tauri/clients.json` và được đóng vào app khi build. File này không commit lên git; trên GitHub Actions nó lấy từ secret `OAUTH_CLIENTS_JSON`. Dịch vụ nào chưa có Client ID thì không hiện trong Cài đặt.

```json
{
  "gdrive": { "clientId": "…", "clientSecret": "…" },
  "onedrive": { "clientId": "…" },
  "dropbox": { "clientId": "…" }
}
```

Đăng ký mỗi dịch vụ một lần theo các bước dưới đây, lưu ý:

- **Microsoft**: một số công ty chặn người dùng tự cấp quyền cho app lạ; khi đó quản trị viên phải *Grant admin consent* một lần.
- **Google**: ở chế độ *Testing* chỉ email trong *Test users* đăng nhập được và phải đăng nhập lại sau 7 ngày. *Publish app* để bỏ giới hạn này; trang *Branding* cần trang chủ và chính sách quyền riêng tư (thư mục `site/`, đăng tại <https://vuthanhcongwork.github.io/clipnest/>).
- **Dropbox**: app mới ở trạng thái *Development* cho tối đa 500 người dùng; muốn hơn thì *Apply for production*.

### OneDrive (Microsoft)

1. Vào <https://entra.microsoft.com> → **App registrations** → **New registration**.
2. *Supported account types*: chọn **Accounts in any organizational directory and personal Microsoft accounts**.
3. *Redirect URI*: nền tảng **Public client/native (mobile & desktop)**, URI `http://localhost`.
4. Mở **Authentication** → bật **Allow public client flows** = Yes.
5. **API permissions** → Microsoft Graph → Delegated → thêm `Files.ReadWrite.AppFolder` và `offline_access`.
6. Copy **Application (client) ID** vào `onedrive.clientId`.

### Google Drive

1. Vào <https://console.cloud.google.com> → tạo project → **APIs & Services → Library** → bật **Google Drive API**.
2. **OAuth consent screen**: loại External, thêm scope `.../auth/drive.appdata`, thêm email của bạn vào **Test users** (khi app còn ở chế độ Testing, refresh token hết hạn sau 7 ngày — bấm *Publish app* để bỏ giới hạn này).
3. **Credentials → Create credentials → OAuth client ID** → loại **Desktop app**.
4. Copy **Client ID** và **Client secret** vào `gdrive`.

### Dropbox

1. Vào <https://www.dropbox.com/developers/apps> → **Create app** → **Scoped access** → **App folder**.
2. Tab **Permissions**: tick `files.content.write` và `files.content.read` → Submit.
3. Tab **Settings** → *Redirect URIs*: thêm `http://127.0.0.1:53682/callback`.
4. Copy **App key** vào `dropbox.clientId`.

## Cách đồng bộ hoạt động

- `index.json` trên cloud chứa metadata mọi mục; mỗi mục có `updatedAt`, bản mới hơn thắng. Xoá được ghi thành "tombstone" để máy khác cũng xoá theo (giữ 30 ngày).
- Ảnh, văn bản dài (> 8 KB) và bản sao file được tải lên thành file riêng, chỉ một lần.
- Đồng bộ chạy 5 giây sau mỗi lần copy và định kỳ (mặc định 2 phút).
- Bật mã hoá trước lần đồng bộ đầu tiên và dùng cùng mật khẩu trên mọi máy. Quên mật khẩu thì không đọc lại được dữ liệu trên cloud.

## Cấu trúc

```
src-tauri/src/main.rs      cửa sổ, khay hệ thống, phím tắt, lệnh cho giao diện, lịch đồng bộ
src-tauri/src/win.rs       clipboard, cửa sổ, dán trên Windows
src-tauri/src/mac.rs       phần tương đương trên macOS (AppKit, CoreGraphics)
src-tauri/src/winkey.rs    lấy phím Win+V từ Windows
src-tauri/src/store.rs     lưu lịch sử (items.json + blobs/ + thumbs/)
src-tauri/src/settings.rs  cài đặt + bí mật (DPAPI / Keychain)
src-tauri/src/import.rs    chép dữ liệu từ bản 0.1
src-tauri/src/sync/        OAuth PKCE, OneDrive / Google Drive / Dropbox, đồng bộ và mã hoá
src/renderer/              giao diện panel và trang cài đặt (Fluent 2)
src/renderer/tauri-api.js  cầu nối giữa giao diện và phần Rust
src/renderer/vendor/       token Fluent 2 + Fluent System Icons, tạo bằng `npm run fluent`
test/                      test đầu-cuối chạy trên GitHub Actions
```

Giao diện theo design system [Fluent 2](https://fluent2.microsoft.design) của Microsoft: token màu, bo góc, bóng đổ lấy từ `@fluentui/tokens`, icon từ `@fluentui/svg-icons`, tự đổi sáng/tối theo hệ thống.
