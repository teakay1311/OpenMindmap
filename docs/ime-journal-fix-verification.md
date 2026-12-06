# Sửa P1 journal ghi chú sau IME — kiểm chứng 06/12/2026

Đã sửa theo kế hoạch được duyệt, giữ nguyên các bản sửa AG13 đang có. Phần sản phẩm chỉ thay `components/Inspector.tsx` và `lib/store.ts`; bổ sung test trong hai tệp hiện có và ca E2E vào script hiện có. Không sửa persistence, Transfer, native Swift, schema, dependency hoặc phiên bản.

## Thay đổi

- Inspector ghi nhận project/generation/session/node khi bắt đầu IME. Khi kết thúc, chuyển nội dung cuối tới `finishNotesComposition`; không cập nhật draft và cờ composing bằng hai lần riêng biệt nữa.
- Action store chỉ chấp nhận đúng phiên ghi chú đang composition, cập nhật `draft` và `composing=false` nguyên khối. Timer 500 ms được tạo từ editor cuối, giữ nguyên kiểm tra chống ghi từ editor cũ.
- Trong leave prompt, transition hoặc native close, chỉ hoàn tất đúng draft trong RAM, không tự commit/Lưu hoặc ép ghi journal. Hủy rời dự án, chuyển thất bại và hủy/đóng thất bại lên lịch lại journal đúng phiên/epoch bằng cơ chế `preserveForeign` hiện có.
- Nếu editor đổi sau snapshot native close, lần đóng cũ bị từ chối. Draft còn nguyên; hủy/thất bại tái lập lịch journal và lần đóng mới có thể Lưu nội dung cuối.
- Sự kiện khác project/generation/session/node/field hoặc compositionend lặp đã hoàn tất bị từ chối. Không có trạng thái lưu bền mới hay cơ chế tự thử lại nền.

## Bằng chứng trước/sau

Artifact của lượt này: `/private/tmp/omm-ime-p1-fix-20261206/`.

Cùng ca E2E `01b-ime-journal-and-recovery` được chạy trên production trước và sau sửa, dùng context Chromium riêng:

| Bản | Kết quả |
|---|---|
| Trước sửa | Thất bại khi chờ journal chứa nội dung cuối sau compositionend; timeout 8 giây. Không gõ thêm, blur hoặc Lưu. `browser-before.log`, `browser-before/results.json`. |
| Sau sửa | Journal cập nhật đúng, reload trang làm mất RAM/editor, hộp Khôi phục lấy đúng nội dung cuối. Cả Khôi phục vào dự án và thành bản sao đều đạt. `browser-after/ime-recovery-proof.json`, screenshot và `browser-after/results.json`. |

Source baseline đã đối chiếu với bản trước sửa; source được build sau sửa khớp bytes với các tệp bàn giao (`build-inputs.json`).

## Kiểm chứng tập trung

Thêm **33 ca test** vào suite hiện có; kết quả cuối thể hiện trong `full-tests.log`.

| Nhóm | Kết quả bắt buộc đã đạt |
|---|---|
| Journal sau IME | Journal vắng/cũ đều nhận nội dung cuối; nội dung cuối không cần có onChange riêng; input sau compositionend thắng; end lặp không ghi đè; nhiều composition nối tiếp vẫn đúng. Cập nhật store không công bố trạng thái trung gian và không tăng revision/history. |
| Timer và danh tính | Sai project/generation/session/node/field không sửa editor mới. Cancel, commit hoặc chuyển editor không làm timer cũ tạo lại journal. |
| Rời/chuyển dự án | Hủy giữ draft và khôi phục lịch journal; Lưu dùng nội dung cuối; Bỏ thay đổi giữ bản lưu nguồn như trước. Hoàn tất IME trong lúc transition chờ khóa rồi thất bại vẫn phục hồi lịch ghi đúng phiên. |
| Native close | Hủy/thất bại giữ nội dung cuối và tái lập timer kể cả timer vắng. Snapshot đóng cũ bị từ chối khi editor đổi; yêu cầu đóng mới Lưu được nội dung cuối. |
| Khôi phục và liên kết | Journal vắng/cũ × khôi phục vào dự án/thành bản sao: bỏ RAM không commit trước, thu thập ứng viên rồi gọi Khôi phục thật. Ghi chú Markdown/Unicode/indent phục hồi nguyên văn; toàn bộ topics ngoài notes đích, parent, style, checkbox, ảnh/asset, crosslink, drawing và layout được đối chiếu. Bản sao dùng project ID mới, bản lưu nguồn giữ nguyên bytes. |
| Ghi dở và thử lại | Cả hai chế độ Khôi phục × payload từ chối trước ghi / metadata thất bại trước ghi / metadata ghi thành công rồi báo lỗi: không dọn journal lúc thất bại; giữ ứng viên; thử lại cùng ID, revision, timestamp và payload, không tạo thêm bản sao. Lần thử lại trong dự án xử lý hộp thoại rời dữ liệu lỗi theo luồng hiện có. |
| Phương án A | Bảo vệ native khi thiếu dấu cục bộ giữ nguyên toàn bộ storage. Đổi epoch/session trong lúc chờ bằng chứng native không ghi journal cũ. Bảo vệ xuất hiện giữa hai lần Khôi phục giữ journal, payload đầu và ứng viên, không cố ghi tiếp. |
| Lỗi ghi/cài đặt | Tắt journal hoặc lỗi quota giữ draft trong RAM; Lưu sau đó vẫn hoạt động, Undo/Redo đúng và không tạo thêm history do journal. |

Fixture có liên kết được mở qua luồng mở dự án thật để nhận identity/epoch trước khi nhập. Fixture kiểm tra bảo vệ xuất hiện muộn hoàn tất thao tác Thùng rác của chính fixture trước khi thử Khôi phục, tránh trộn hai điều kiện chặn độc lập. Không thay cơ chế ghi/Khôi phục sản phẩm để làm các ca thử đạt.

## Kết quả cuối

- `bun test`: **337 pass, 0 fail, 3000 assertions**, 6 tệp, 37.25 giây. Toàn bộ 304 test trước đó vẫn đạt.
- TypeScript và ESLint hai tệp sản phẩm/script E2E thay đổi: đạt (`tsc.log`, `lint.log`).
- Production build từ bản sao QA riêng: đạt (`build.log`). Có cảnh báo deprecation của runtime, không có lỗi build.
- Một lượt E2E production: **9/9 nhóm đạt, 0 page errors**. Bao gồm ca IME/Khôi phục mới và các nhóm giao diện AG13 hiện có. Không chạy thêm chiến dịch smoke rộng.
- Các ca hồi quy hiện có về tạo node/bôi chọn tiêu đề, Focus, copy/paste nhiều nhánh, ảnh/crosslink, Transfer, V3, journal native và Thùng rác đều nằm trong suite đã đạt.
- `preservation.json`: ngoài đúng 5 tệp sản phẩm/test/script thuộc phạm vi, các tệp đã có giữ nguyên hash; `.env` và `db/custom.db` không đổi. Báo cáo AG13 trước đó cũng giữ nguyên. Báo cáo này là tệp tài liệu mới duy nhất của lượt sửa.

## Giới hạn và trạng thái bàn giao

Composition trên Chromium là mô phỏng sự kiện đi qua component React; chưa xác minh bộ gõ IME vật lý và thao tác native macOS trong lượt này. Bằng chứng native là test bridge/in-memory, không được diễn giải thành kiểm tra thiết bị thật.

Chưa commit, merge, push, đổi phiên bản hoặc phát hành DMG. Các server và browser QA chỉ dùng dữ liệu giả; đã dừng sau kiểm chứng.
