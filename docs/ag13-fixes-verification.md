# Kiểm chứng 13 bản sửa Antigravity — 06/12/2026

Đã triển khai trên nhánh `codex/fix-13-verified-issues`, nền `6ee8297` (v0.2.4). Chỉ sửa 13 vấn đề đã chốt. Không đổi phiên bản, schema, định dạng clipboard, chính sách Transfer/Khôi phục, không merge hoặc phát hành bản cài.

## Kết quả và bằng chứng từng lỗi

Các đường dẫn dưới đây tính từ gốc kho mã. Bằng chứng chạy được lưu tại `/private/tmp/omm-fix-13-20261206/`.

| # | Vị trí và thay đổi | Kiểm chứng thực tế |
|---|---|---|
| 1 | `lib/store.ts`, `components/AppShell.tsx`, `components/Inspector.tsx`, `lib/core/menuCatalog.ts`, `lib/native/bridge.ts`: Lưu thủ công áp dụng tiêu đề/ghi chú và nhãn đường nối trước khi chụp nội dung ghi. Dùng chung trạng thái bản nháp cho header, nút Lưu, native và `stillDirty`. Notes cập nhật trạng thái composition; autosave giữ nguyên editor. | `AG13-1`: title/notes được lưu, Undo/Redo đúng, một lần áp dụng; autosave còn bản nháp trả `stillDirty`; IME chặn Lưu; lỗi payload/metadata giữ RAM và thử lại không tăng history; ghi đang chạy không tiêu thụ session mới; dự án mới không nhận kết quả cũ. Test native có dấu bảo vệ chỉ ở native: Lưu bị chặn, toàn bộ storage giữ nguyên. Chromium gõ ngay trong title/notes rồi Ctrl+S: nội dung trên đĩa bằng tài liệu, editor đóng và trạng thái sạch. |
| 2 | `lib/io/exporters.ts`, `components/dialogs.tsx`: `prepareOPML` dùng chung XML và số ký tự/trường bị làm sạch cho xem trước/tải xuống. Chỉ loại ký tự XML 1.0 không hợp lệ ở đầu ra; báo tiêu đề trở thành rỗng, giữ outline và các con. | `AG13-2`: control, surrogate lẻ, U+FFFE/U+FFFF bị loại; tiếng Việt/emoji/TAB/CR/LF giữ đúng; tiêu đề rỗng vẫn có subtree/checkbox; scope/visibility đúng, tài liệu nguồn không đổi. WebKit parser thật không có `parsererror`; OPML tải bằng Chromium được Python ElementTree đọc thành công. |
| 3 | `lib/io/exporters.ts`: giới hạn PDF 64 trang dùng chung; kiểm tra kích thước hữu hạn/dương và số trang tối thiểu trước khi chia; vòng chia có giới hạn, vẫn tránh cắt node/nhãn. UI và gọi exporter trực tiếp cùng dùng planner. | `AG13-3`: 64 trang được nhận, 65 trang bị từ chối; gọi exporter trực tiếp từ chối trước raster; cực trị/NaN/Infinity/kích thước sai bị chặn; A4/A3 ngang/dọc hợp lệ. Fixture nét vẽ xa bị chặn trong hộp xuất; loại nét làm nút Xuất hoạt động lại. Có tải PDF nhỏ thành công, không xuất hàng trăm trang. |
| 4 | `lib/scene/scene.ts`, `components/Inspector.tsx`: tách chính sách của node và chính sách truyền xuống. Phân biệt Kế thừa (`null`) với Không đánh số (`none`). Root trung tâm/nổi giữ hành vi không có prefix riêng. | `AG13-4`: ma trận inherited on/off × null/none/decimal/dotted/alpha × cờ subtree; local override không lan khi false; explicit none chặn đúng phạm vi; root nổi và con đúng. Canvas scene/SVG và bytes nguồn được đối chiếu. |
| 5 | `lib/io/importers.ts`, `lib/io/exporters.ts`: note chuẩn bỏ chính xác indent wrapper từ marker mở, giữ khoảng trắng nội dung. Tái dùng encoding JSON hiện có cho CR hoặc marker dành riêng; note phi chuẩn giữ đường tương thích cũ. | `AG13-5`: ba vòng xuất–nhập giữ chính xác dòng trống, dòng toàn spaces/tab, indent chung, đầu/cuối newline, CRLF/CR và marker dành riêng; marker cũ vẫn đọc được. Không tự đoán để sửa khoảng trắng đã tích lũy trong tệp cũ. |
| 6 | `components/dialogs.tsx`: bỏ công tắc Auto Fit không có tác dụng, giữ Lề và mô tả bản xuất vừa nội dung. `ExportOptions.autoFit` giữ để tương thích caller cũ. | `AG13-6/10`: SVG/bounds khi caller cũ truyền true/false giống nhau; không đổi cách xuất. Chromium xác nhận công tắc không còn. |
| 7 | `components/CanvasView.tsx`: double-click không sửa/tạo node khi đang dùng công cụ vẽ khác Select. | Chromium bật bút, double-click node và vùng trống Freeform: không mở editor, số node không tăng. Quay lại Select vẫn sửa tiêu đề bằng F2 được. |
| 8 | `components/AppShell.tsx`, `components/CanvasView.tsx`, `lib/native/bridge.ts`, `lib/core/menuCatalog.ts`: chặn phím tắt nền/native khi bảng bố cục mở; giữ role region và thao tác bàn phím của các nút. | Chromium giữ focus canvas khi bảng mở: Enter/Delete/Ctrl+V không thay tài liệu/history, bảng vẫn mở; Escape đóng; Enter trên nút Tree áp dụng và đóng. |
| 9 | `components/AppShell.tsx`: thu nhãn tùy chọn ở màn nhỏ, nhóm trái cuộn khi cần, nhóm phải giữ chỗ, không thay chiều cao header. | Chromium đo 15 trường hợp: rộng 768/845/900/1024/1280 × clean/dirty/conflict; nhóm trái và phải luôn cách nhau ít nhất 6 px. WebKit riêng ở 900 px cũng không còn nút chồng trạng thái. `browser/header-geometry.json`. |
| 10 | `components/dialogs.tsx`: hiển thị Đã loại/Đang giữ, `aria-pressed`, khử ID loại trùng; Giữ xóa toàn bộ lần trùng, danh sách vẫn cho phép khôi phục đối tượng. | Chromium bấm Loại hai lần vẫn đúng trạng thái, Giữ hoàn nguyên, Loại lại cho xuất PDF nhỏ. `AG13-6/10` đối chiếu bounds, danh sách outlier và bytes nguồn; xuất không đổi tài liệu/history. |
| 11 | `components/Inspector.tsx`, `components/ui-bits.tsx`: Wrap hiển thị theo `wrapWidthExplicit`; Auto để trống, explicit giữ số, mixed giữ dấu gạch. Thêm tùy chọn trình bày rỗng cho NumberInput, giữ mặc định các trường khác. | Chromium: Auto rỗng; focus/blur không tạo history; đặt 240 hiện 240; xóa về null/Auto, không trở lại số 240 giả. Bộ kiểm tra kích thước node hiện có vẫn đạt. |
| 12 | `components/Inspector.tsx`: URL sai giữ draft và lỗi inline có liên kết accessibility; hợp lệ mới áp dụng; Escape trả về cũ; key theo dự án/node ngăn draft lẫn sang node khác. | Chromium: `example.com` giữ nguyên và có `aria-invalid`, history không tăng; Escape phục hồi; HTTPS áp dụng; javascript bị từ chối; đổi sang Beta không mang draft sai theo. |
| 13 | `components/Inspector.tsx`: Bên nhánh chỉ bật cho con trực tiếp trung tâm trong Balanced hai phía; ngữ cảnh khác bị vô hiệu hóa và có giải thích, không xóa cấu hình cũ. | Chromium: Logic bị vô hiệu; Balanced hai phía bật, đổi Trái đúng node; Undo về Auto. Không có lệnh ghi dọn `branch_side` khi chuyển bố cục. |

## Phương án A và các chức năng liên quan

Không sửa các module storage/persistence/Transfer hoặc native Swift trong kho mã. Luồng Lưu vẫn đi qua khóa ghi, kiểm tra identity/epoch, expected bytes, revision, metadata và bảo vệ journal hiện có. Sau lỗi ghi metadata, tiếp tục dùng bằng chứng `writtenRaw`; không tự hoàn tác dữ liệu ghi thành công hoặc mở thêm kho lưu dự phòng.

Các ca Transfer, Thùng rác/Khôi phục, mở V3 revision 0/1, thử lại thiếu updated_at, bảo vệ native khi dấu cục bộ vắng, đổi tên, native close và dữ liệu phụ vẫn đạt trong bộ test hiện có. Các ca tạo node/bôi chọn title, Focus, copy/paste nhiều nhánh, remap ảnh và crosslink, Undo nguyên khối cũng đạt.

Hash `.env` và `db/custom.db` trước/sau giống nhau (`preservation.json`). QA build trong bản sao nguồn riêng; WebKit dùng non-persistent store và thư mục native-state riêng; Chromium dùng browser context riêng. Không thay `/Applications/OpenMindmap.app` hoặc DMG đã phát hành. Tiến trình QA đã được dừng.

## Lệnh và kết quả

- `bun test`: **304 pass, 0 fail, 2760 assertions**, 6 tệp, 17.22 giây; `full-tests.log`. Nền trước sửa là 291 test; thêm 13 ca hồi quy trong hai tệp test hiện có.
- `bunx tsc --noEmit`: đạt, `tsc.log`.
- ESLint 11 tệp sản phẩm thay đổi và script E2E mới: đạt, `lint.log`, `e2e-lint.log`.
- Production `bun run build`: đạt; `build.log`. Lần đầu sandbox chặn cổng nội bộ Turbopack; lần chạy có quyền phù hợp đạt. Hash 11 đầu vào sản phẩm khớp bản build (`build-inputs.json`).
- `scripts/e2e/ag13-regressions.mjs`: **8/8 nhóm đạt, 0 page errors**, Chromium headless trên bản production. Kết quả/screenshot tại `browser/results.json` và `browser/*.png`; có `sanitized.opml`, `small.pdf`, `artifact-proof.json`.

Để chạy lại E2E, khởi động production server trên cổng riêng, dùng `OMM_TEST_URL`, `OMM_TEST_EVIDENCE`, `OMM_PLAYWRIGHT_MODULE` trỏ tới Playwright sẵn có và chạy script bằng Node. Không cần cài dependency mới. `browser-initial-and-retry.log` giữ log thử đầu và lần thử lại; ba lỗi thử đầu là sai tên nút/bố trí fixture trong script, đã chỉnh. Kết quả cuối `browser/results.json` và tiến trình E2E trả mã 0.

## Giới hạn kiểm chứng

CUA macOS hai lần báo `unknown or expired node_repl continuation`, nên chưa thực hiện được lượt thao tác native bằng chuột/phím. WebKit thật chỉ được dùng để xác nhận parser OPML và đo header 900 px; các thao tác giao diện được xác minh bằng Chromium. Kiểm tra composition trong store là mô phỏng; chưa xác nhận bộ gõ IME vật lý và phím Command trong lượt này. Không chạy xuất PDF 64 trang thật để tránh kiểm thử nặng; đã kiểm tra planner và chặn exporter trực tiếp, cùng tệp PDF nhỏ xuất thành công.
