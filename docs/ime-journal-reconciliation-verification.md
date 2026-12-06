# Sửa P2 đối chiếu journal khi IME trở về bản nền — 06/12/2026

Đã triển khai kế hoạch được duyệt. Phần sản phẩm chỉ sửa `lib/store.ts`; bổ sung hồi quy vào hai tệp test và nhóm E2E IME/Khôi phục hiện có. Giữ nguyên các thay đổi AG13 và P1 trước lượt này. Không thay schema, dependency, phiên bản, thuật toán chọn backup, Transfer, Thùng rác hoặc mở V3.

## Hành vi sau sửa

- Khi ghi chú trở về bản nền, đối chiếu journal ngay qua khóa ghi hiện có thay vì bỏ qua hoặc chờ debounce 500 ms. Hoàn tất composition trong hộp thoại/transition/native close vẫn chỉ cập nhật RAM; tiếp tục đối chiếu khi luồng đó trả quyền.
- Tác vụ tạm trong RAM mang project/generation/epoch/createdAt/session/node/baseText và mã riêng. Các phiên đã commit/cancel có thể bàn giao công việc dọn mà không phụ thuộc editor còn mở. Callback cũ không kết thúc tác vụ mới; thao tác nhập hoặc composition mới vô hiệu hóa tác vụ chưa bàn giao.
- Chỉ dọn journal hợp lệ thuộc đúng phiên, không được bảo vệ, khi bản lưu và ghi chú hiện tại khớp bản nền. Đọc lại raw trước xóa và xác minh key vắng sau xóa. Journal ngoại phiên, malformed và journal được native bảo vệ được giữ nguyên.
- Bản nền chưa được lưu đưa tác vụ sang `waiting-save`: giữ journal và kết thúc promise hiện tại, tránh vòng chờ với Lưu. Sau khi payload và metadata được xác minh, hook `afterSave` đối chiếu trong khóa đang giữ; không lấy khóa lồng nhau. Lỗi ghi giữ `writtenRaw` và bằng chứng thử lại.
- Trạng thái chờ/thất bại được tính trong trạng thái lưu hiệu lực, kiểm tra chuyển dự án và `beforeunload`. Native close tiếp tục kiểm tra snapshot và công việc đang ghi. Lưu từ phiên mới vẫn dọn journal của commit mới được xác minh, dù tác vụ cũ đang chờ.
- Không tự commit nội dung, sửa document, tăng revision hoặc thêm history chỉ để dọn journal. Không có cơ chế lưu bền hoặc tự thử lại nền mới.

## Bằng chứng trước/sau

Artifact: `/private/tmp/omm-ime-p2-fix-20261206-t6zlhevh/`.

Hai test mới chạy trước sửa đều thất bại: Hủy rời dự án và Hủy native close vẫn để journal chứa `Old intermediate note` (`red-tests.log`). Cùng hai test sau sửa đạt; journal đã vắng, không còn ứng viên nháp trung gian, document/history/bản lưu giữ nguyên. Lần đóng native mới hoàn tất sạch (`green-first.log`).

## Kiểm chứng tập trung

| Nhóm | Bằng chứng đạt |
|---|---|
| IME về bản nền | Hủy leave/native close, transition thất bại và hoàn tất thông thường tiếp tục đối chiếu mà không cần gõ thêm. Ghi chú rỗng được kiểm tra bằng store; ghi chú tiếng Việt không rỗng được kiểm tra qua UI production. |
| Editor kết thúc và kết quả muộn | Commit/cancel làm editor thành null khi đang giữ khóa vẫn giữ trạng thái chưa hoàn tất. Phiên mới có thể nhập, Lưu hoặc đóng native; tác vụ cũ không xóa journal mới. Đổi input/composition/project/generation/epoch không cho ghi từ nguồn cũ. |
| Ghi dở, xác minh và thử lại | Bản nền chưa lưu giữ journal đến sau Lưu thành công. Lỗi payload, metadata trước ghi và metadata ghi rồi mất phản hồi đều giữ journal; thử lại thành công không thêm history. Xóa bị từ chối, xóa không có tác dụng, xóa rồi mất phản hồi và lỗi đọc lại đều không báo sạch giả; thử lại không dựng lại journal đã xóa. |
| Phương án A | Journal legacy/scoped, ngoại phiên, malformed và tắt journal được kiểm tra. Native bảo vệ journal khi thiếu dấu cục bộ giữ nguyên storage; native unavailable giữ dữ liệu và cho thử Lưu lại sau khi có bằng chứng. Đổi epoch/session trong lúc chờ native không xóa journal hoặc báo lỗi cho phiên thay thế. |
| Autosave, Khôi phục và liên kết | Hai ca bổ sung chạy timer autosave thật khi khóa bị giữ: hoàn tất được tác vụ chờ lưu, hoặc giữ trạng thái chưa lưu và journal mới nếu người dùng nhập tiếp. P1 Khôi phục vào dự án/thành bản sao và thử lại ghi dở tiếp tục đạt. Fixture đối chiếu topics/parent/style/checkbox/image, assets, crosslinks, drawings, layout, document và history. |

## Kết quả chạy cuối

- Toàn bộ suite: **367 pass, 0 fail, 3176 assertions**, 6 tệp, **51.08 giây** (`full-tests.log`). Bao gồm toàn bộ 337 test trước lượt sửa và 30 ca mới.
- Sau đó bổ sung **2 ca autosave**, chạy riêng đạt **2/2, 15 assertions** (`autosave.log`). Không thay mã sản phẩm sau lượt suite/build cuối. Tổng cộng bổ sung 32 ca; không diễn giải thành một lượt chạy suite 369 ca.
- TypeScript và ESLint phần sản phẩm/script thay đổi đạt (`tsc.log`, `lint.log`); `git diff --check` đạt.
- Production build từ bản sao QA riêng đạt (`build.log`). Ban đầu Turbopack từ chối symlink dependency ra ngoài root và sandbox chặn cổng nội bộ; đã dùng bản sao dependency riêng và quyền chạy build QA phù hợp. Không thay cấu hình dự án để né lỗi môi trường.
- Một nhóm E2E production **đạt, không có page errors** (`browser/results.json`). Cả hai chế độ Khôi phục P1 tiếp tục đạt (`browser/ime-recovery-proof.json`).
- Hai nhánh UI P2 — hoàn tất bình thường và Hủy rời dự án — giữ khóa ghi chậm, xác minh `beforeunload` chặn và header hiện Chưa lưu. Sau đối chiếu: journal=0, history=0, bản lưu giữ nguyên bytes; tải lại có 0 ứng viên Khôi phục và document nguyên vẹn (`browser/ime-reverted-proof.json`, ảnh `ime-reverted-pending-*.png`).
- Đối chiếu **136 tệp** trước/sau: chỉ 4 tệp trong phạm vi thay đổi, không có tệp cũ bị xóa; `.env`, `db/custom.db`, các tệp sản phẩm khác và báo cáo trước đó giữ nguyên hash (`preservation.json`). Tệp báo cáo này là tài liệu mới duy nhất của lượt sửa.
- **91 đầu vào sản phẩm/cấu hình** khớp bản build QA đã chạy E2E; không có mismatch. Manifest build là ảnh chụp trước khi bổ sung hai test autosave, vốn nằm ngoài nguồn được build.

## Giới hạn và bàn giao

Composition trong Chromium là sự kiện mô phỏng qua component React; chưa kiểm tra bộ gõ vật lý hoặc UI native macOS. Native close/protection được kiểm chứng bằng bridge/store in-memory. Không suy rộng kết quả thành kiểm thử mọi thiết bị hoặc mọi tính năng.

Không commit, merge, push hoặc phát hành DMG. QA dùng storage/browser context riêng; server và browser QA được dừng sau kiểm chứng.
