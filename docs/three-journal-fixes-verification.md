# Sửa ba lỗi journal/native còn sót — 06/12/2026

Đã triển khai kế hoạch được duyệt cho R3/P2 (Undo), R2/P2 (ghi dở metadata) và R1/P3 (snapshot native). Mã sản phẩm chỉ sửa `lib/store.ts` và `lib/native/bridge.ts`. Bổ sung test trong hai tệp hiện có và mở rộng một nhóm E2E hiện có; giữ nguyên các bản sửa trước đó.

Artifact: `/private/tmp/omm-three-journal-fix-20261206-jsc4binh/`.

## Bằng chứng từng lỗi

| Lỗi | Cách sửa | Bằng chứng và kết quả |
|---|---|---|
| R3 — Undo trong lúc dọn journal đang chờ | Tách danh tính tác vụ khỏi nội dung ghi chú đối với editor đã bàn giao. Ràng buộc journal bằng key/raw được xác minh dưới khóa. Giữ tác vụ qua Undo/Redo; chỉ dọn sau khi document cần lưu đã được xác minh. Raw mới không được nhận thay bằng chứng cũ. | Test trước sửa thất bại vì journal trung gian còn sau Save; sau sửa đạt. UI production: giữ khóa, kết thúc IME, blur/Undo, trả khóa, Lưu và reload có 0 ứng viên Khôi phục. Topics trở về nội dung gốc, assets/crosslinks giữ nguyên. `red-tests.log`, `green-first.log`, `browser/three-fixes-proof.json` ca `R3-undo-save-reload`, ảnh `three-fixes-undo-saved.png`. |
| R2 — Cancel sau lỗi metadata dọn journal quá sớm | Bằng chứng Lưu tạm gắn project/generation/epoch/mã lần Lưu/snapshot, được ghi nhận trước khi ghi. `writtenRaw` phục vụ thử lại nhưng không chứng minh metadata hoàn tất. `clearEditorJournal` của notes dùng cùng chốt đối chiếu cho cả draft bằng/khác bản nền. Chỉ đúng lần Lưu đã xác minh mới giải quyết bằng chứng. | Cả Cancel trực tiếp và nhập thêm rồi Cancel đều thất bại trước sửa, đạt sau sửa. UI chạy timer autosave thật, tiêm lỗi registry, Escape giữ nguyên journal và bằng chứng ghi dở; nhập thêm và chờ journal mới rồi Escape cũng giữ đúng bytes đó. Lưu lại thành công: payload/meta cùng rev 2, history vẫn 1, journal được dọn. `red-tests.log`, `green-first.log`, `browser/three-fixes-proof.json` hai ca `R2-metadata-cancel-retry`, ảnh `three-fixes-metadata-retained-*.png`. |
| R1 — snapshot native giữ trạng thái dirty cũ | Subscription bridge so sánh trạng thái lưu hiệu lực; giữ debounce 16 ms, khử snapshot trùng và các điều kiện menu khác. | Test trước sửa thấy snapshot cuối khác trạng thái mới tính lại. Sau sửa: trong lúc giữ khóa native nhận dirty; sau đối chiếu snapshot đã gửi bằng snapshot hiện tại và dirty=false. Tác vụ cũ hoàn tất khi editor mới còn draft không phát clean. `red-tests.log`, `green-first.log`, các test `JR3 native snapshot...` và `JR3 completing an older task...` trong suite cuối. Chưa kiểm tra UI native macOS thật. |

Bốn ca ban đầu (R1, hai nhánh R2 và R3) chạy trên mã trước sửa: **0 pass, 4 fail**. Sau sửa: **4 pass, 0 fail**, 29 assertions. Đây là test hồi quy với kỳ vọng hành vi đúng, không phải probe cố ý mong đợi lỗi.

## Phối hợp các đường dọn và trạng thái kết thúc

- Commit/blur, Cancel/Escape, đổi editor và dọn notes qua `clearEditorJournal` dùng chung chốt. Nhập thêm rồi hủy không đi vòng qua bảo vệ ghi dở.
- Tác vụ chờ Lưu kết thúc promise hiện tại, không chờ vòng lặp với Save hoặc lấy khóa lồng nhau. `afterSave` chạy sau xác minh metadata trong khóa đang giữ. Snapshot đã bị document mới vượt qua không kết thúc việc dọn của document mới.
- Journal vắng được kết thúc riêng; nó không tự xác minh một lần Lưu metadata đang lỗi. Journal ngoại phiên, malformed, raw thay thế hoặc được bảo vệ được giữ nguyên; quyền dọn cũ kết thúc để tránh giữ dirty vô thời hạn.
- Lỗi xóa/xác minh giữ trạng thái thử lại; journal đã bị xóa rồi mất phản hồi không được dựng lại. Chỉ đúng mã tác vụ/lần Lưu được cập nhật; kết quả cũ không xóa bằng chứng của ngữ cảnh mới.
- Hủy rời dự án không phải Bỏ thay đổi. Bỏ thay đổi và Tải lại được truyền ý định rõ ràng trong transition; `skipGuard` riêng lẻ không được dùng làm bằng chứng bỏ dữ liệu. Các kiểm tra raw/native vẫn giữ nguyên.
- Bỏ qua/Khôi phục thành công có thể kết thúc nghĩa vụ journal đã được xử lý nhưng không tự xác minh metadata của nguồn đang ghi dở. Chuyển ngữ cảnh và native discard chỉ kết thúc ngữ cảnh theo lựa chọn người dùng, không được diễn giải là đã Lưu nguồn thành công.

## Kiểm chứng bổ sung

Thêm **24 ca test** vào hai tệp hiện có. Ngoài ba lỗi gốc, đã kiểm tra:

| Nhóm | Kết quả |
|---|---|
| Ghi dở và thử lại | Metadata lỗi trước ghi, ghi rồi mất phản hồi; Escape trực tiếp, nhập thêm/chờ journal rồi Escape, blur và phiên mới. Journal và bằng chứng giữ đến Lưu xác minh; không tăng thêm history. Journal vắng không làm mất bằng chứng Save chưa hoàn tất. |
| Quyền sở hữu và lịch sử | Undo/Redo, xóa node theo command hiện có, Save snapshot cũ khi document tiếp tục Undo, journal vắng và raw bị thay nhưng vẫn mang session cũ. Không nhận raw thay thế; không xóa journal mới; tác vụ kết thúc đúng. |
| Ý định người dùng/native | Hủy giữ journal; Bỏ thay đổi xử lý theo luồng hiện có; Bỏ qua Khôi phục không làm mất nghĩa vụ xác minh metadata. Tải lại, native Save và native Discard xử lý riêng. Native Discard không được tính là lần Save xác minh metadata. |
| Phương án A | Native protection xuất hiện sau lỗi metadata giữ nguyên toàn bộ storage trong lúc Cancel, kể cả không có dấu bảo vệ cục bộ. Native unavailable giữ dữ liệu; thử Lưu sau khi có bằng chứng thành công. Các ca foreign/malformed journal, epoch/session, Transfer, Thùng rác và V3 trước đó tiếp tục đạt. |
| Dữ liệu liên kết/chức năng hiện có | Fixture có node/parent, image/asset, crosslink, style/checkbox và history; các đối chiếu sau Undo/Save/Khôi phục đạt. Suite hiện có về clipboard nhiều nhánh, title mới, Focus, layout/drawing, import/export và Undo/Redo tiếp tục đạt. |

Rà soát cuối bổ sung ca JSON có thụt lề: so sánh chuỗi raw sẽ gây chờ Lưu giả. Đã đổi sang so sánh document đọc được, vẫn giữ kiểm tra expected raw riêng. `formatted-red.log` tái hiện điều kiện đó; `formatted-green.log` đạt, giữ nguyên bytes nguồn và không thêm history/dirty.

## Kết quả cuối

- Toàn bộ suite trên bản sao QA: **393 pass, 0 fail, 3359 assertions**, 6 tệp, **65.41 giây** (`full-tests.log`). Bao gồm toàn bộ 369 ca trước lượt sửa và 24 ca mới.
- TypeScript và ESLint store/bridge/script E2E đạt (`tsc.log`, `lint.log`); `git diff --check` đạt.
- Production build từ bản sao nguồn/dependency QA riêng đạt (`build.log`). **90 đầu vào sản phẩm/cấu hình khớp mã bàn giao**, mismatch=0 (`production-inputs.json`).
- Một nhóm E2E IME/Khôi phục trên bản build cuối đạt, không page errors (`browser/results.json`). Nhóm này giữ hai chế độ Khôi phục P1, hai nhánh P2 gốc và thêm ba kịch bản R2/R3; không chạy chiến dịch smoke rộng.
- Các ảnh, JSON nguồn/journal/metadata và bằng chứng thử lại nằm trong `browser/three-fixes-proof.json`, `ime-recovery-proof.json`, `ime-reverted-proof.json` và ảnh cùng thư mục.
- `preservation.json` đối chiếu 137 tệp ban đầu: chỉ năm tệp sản phẩm/test/script thuộc phạm vi thay đổi, không tệp cũ bị xóa; `.env`, `db/custom.db`, các tệp khác và báo cáo trước giữ nguyên hash. Báo cáo này là tài liệu mới duy nhất của lượt sửa.

## Giới hạn và bàn giao

Composition trên Chromium là sự kiện mô phỏng qua React. Native snapshot/close/protection dùng bridge/store in-memory; chưa kiểm tra bộ gõ vật lý hoặc UI native macOS thật. Không suy rộng các test đã đạt thành kiểm thử mọi thiết bị.

Không đổi schema, dependency, phiên bản, định dạng clipboard hoặc thuật toán Transfer/Khôi phục/chọn backup; không sửa native Swift. Không commit, merge, push hay phát hành DMG. Browser/server QA đã được dừng.
