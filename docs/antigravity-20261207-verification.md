# OpenMindmap — triển khai kế hoạch Antigravity đã duyệt

Ngày: 07/12/2026. Nhánh: `codex/fix-antigravity-20261207`. Nền: `5324fab802b83be9bb030114313aac0f2f2b6295` (0.2.5).

Phạm vi: 8 lỗi và 4 nhóm điều chỉnh của kế hoạch đã duyệt. Không thêm tính năng, dependency, schema hay phiên bản phát hành. Các thay đổi chưa merge/push/build DMG.

Kế hoạch gốc: https://chatgpt.com/space/page_58c236878fb8819197b0198fa9dcdf6d

Ma trận đã duyệt: https://chatgpt.com/space/page_7745523375308191a79549ae591fc586

## Kết quả theo từng mục

| Mục | Vị trí / điều chỉnh | Kiểm chứng và kết quả |
| --- | --- | --- |
| BUG01 — màu sau transparent | `components/ui-bits.tsx`, ColorField: palette RGB trở về alpha 100 khi opacity chưa được người dùng sửa. HEX 8 ký tự và alpha được chọn có chủ ý vẫn giữ nguyên. | Trước sửa palette cho `#2563EB00`; sau sửa `#2563EB`. UI kiểm tra thêm HEX `#12345600`, opacity 50% → `#2563eb80`, và xóa override để kế thừa. PASS. |
| BUG02 — kết quả tìm kiếm đầu | `components/CanvasView.tsx`, SearchPanel: đồng bộ kết quả đầu khi query/match đổi, gọi lại cơ chế reveal tạm hiện có. | Trước sửa selection giữ Beta dù hiển thị kết quả Alpha. Sau sửa chọn Alpha; tìm lá trong nhánh thu gọn ngoài Focus hiện được lá. Đóng tìm kiếm giữ nguyên document, history, trạng thái collapsed và camera của Focus. PASS. |
| BUG03 — ngày giờ / Registry / dữ liệu cũ | `lib/core/types.ts`, `lib/storage/persistence.ts`, `lib/storage/projects.ts`, `lib/store.ts`. Kiểm tra ISO date-time thực tại ranh giới nhập và commit native trực tiếp; phân biệt trường thiếu với giá trị lỗi được chỉ định. Metadata hỏng được nhận diện; dùng luồng mở/ghi metadata hiện có. Bản sao độc lập chuẩn hóa ngày lỗi và giữ proof nguồn/ID/ngày qua retry. | 28 test AG12 gồm ngày rỗng/khoảng trắng/sai lịch/null/sai kiểu; offset hợp lệ; V3 revision 0/1 thiếu updated_at; OLD-M không ghi lại main; Duplicate/Save As/Recovery Copy; lỗi payload/metadata/mất phản hồi; thay raw/epoch/created identity khi chờ khóa; native protection. PASS. Nguồn/backup và các liên kết giữ nguyên. |
| BUG04 — kéo nhiều node | `components/CanvasView.tsx`, pointerdown/pointerup: đọc selection hiện tại, giữ cả nhóm trong lúc kéo, chỉ thu chọn về một node sau click không kéo. Modifier bỏ node không khởi động kéo nhóm cũ. | Trước sửa mất viền chọn nhóm ngay pointerdown. Sau sửa giữ selection, một history entry, kéo nhóm Freeform, Undo/Redo và Shift bỏ chọn đều qua. Bộ test reparent/drop hiện có vẫn qua. PASS. |
| BUG05 — phím trên Sidebar | `components/AppShell.tsx`: đánh dấu project row là control; chặn Delete/Backspace lan đến Canvas; Enter/F2 xử lý tại row. | Trước sửa Delete xóa node và crosslink trên Canvas. Sau sửa không đổi document/history. Enter đã đúng trước sửa và tiếp tục đúng; không coi Enter là lỗi đã tái hiện. PASS. |
| BUG06 — badge trong Drawing | `components/CanvasView.tsx`: truyền controlsEnabled qua cả hai lớp memo; tắt pointer events/callback checkbox, note, URL khi công cụ vẽ hoạt động. Tool Select vẫn dùng được. | Trước sửa checkbox chặn điểm bắt đầu nét vẽ. Sau sửa vẽ bắt đầu tại checkbox được, không đổi checkbox. Tool Select trong Drawing vẫn toggle checkbox và Undo đúng. Note/URL dùng cùng prop và guard; chưa chạy riêng thao tác URL ngoài ứng dụng. PASS cho các ca đã chạy. |
| BUG07 — tên nhập toàn khoảng trắng | `components/dialogs.tsx`: một effectiveName đã trim dùng chung cho collision preview, native open, JSON remap và outline. Thứ tự fallback: tên nhập → tên native → gợi ý → tên tệp → tên mặc định. | UI Markdown/TXT/OPML/JSON remap và JSON giữ project_id; tên trống có fallback, tên được trim, preview/commit dùng cùng biến. Giữ task invalidation theo file/name/mode. PASS. |
| BUG08 — xóa stroke drawing không có tác dụng | `components/ui-bits.tsx`, `components/Inspector.tsx`: allowClear mặc định true, chỉ false ở stroke drawing bắt buộc có màu. | Trước sửa có nút Clear nhưng không thay đổi dữ liệu; sau sửa không hiển thị nút ở stroke. ColorField cho override node vẫn có và dùng được Clear. PASS. |
| TĐ01 — scaffolding không dùng | Xóa đúng 44 UI + 2 hook + `src/lib/db.ts` không có caller; giữ 4 UI được ví dụ WebSocket dùng và `src/lib/utils.ts`. | Manifest 47 tệp; quét import/alias/dynamic import, không còn tham chiếu đến tệp xóa. TypeScript, ESLint, production build qua. `/api` vẫn trả 200 và `{ message: 'Hello, world!' }`. Giữ Prisma/schema, package/lockfile, `.zscripts`, ví dụ và DB. PASS. |
| TĐ02 — phiên bản | About và diagnostic dùng package.version; native metadata đọc Info.plist. Script đóng gói từ chối package/plist khác phiên bản trước khi staging. | About và file log UI đều 0.2.5. Thử mismatch trong bản sao QA cho exit 1 với thông báo đúng. Swift typecheck qua. Info.plist, bundle ID, profile và origin production không đổi. PASS. |
| TĐ03 — mã dư / comparator | Xóa topicPathOf không có caller, tNew/kids thừa, themePickerOpen/setThemePicker không có caller; rút gọn theme.edge ternary; sort Sidebar trả 0 khi bằng nhau. | Quét caller; compile/lint/build và toàn bộ unit suite qua. Giữ trường persisted helpTooltips, reset/fixtures; không thêm toggle. PASS. |
| TĐ04 — hình học URL | `lib/scene/scene.ts`: dùng validTopicUrl cho badge reserve, urlPos và hasUrl. | URL javascript không tạo badge hoặc khoảng chừa; box bằng node không URL, raw document không đổi. Scene dùng chung Canvas/SVG/export. PASS. |

## Phương án A và bảo toàn dữ liệu

1. Nhập mới: từ chối ngày được cung cấp nhưng rỗng/sai trước bất kỳ ghi nào. Không sửa tệp nguồn. Trường ngày thực sự thiếu vẫn đi qua migration/provenance hiện có; không nới phép so sánh canonical, created_at hay revision.
2. OLD-M: main hợp lệ, danh tính tạo/epoch khớp mới cho mở và xác thực metadata dưới khóa ghi hiện có. Không đổi payload main, không tăng revision/history. createdAt rỗng khác ngày tạo của main hợp lệ vẫn bị chặn.
3. OLD-P: chỉ các hành động sao chép có sẵn mới tạo ID đích độc lập và chuẩn hóa trường ngày lỗi trên bản sao. Ngày hợp lệ giữ nguyên. Nguồn, backup, node ID/parent/order, crosslink, assets, drawings, layout/style giữ nguyên. ID, tên, ngày tổng hợp của candidate được giữ qua lỗi ghi và retry trong cùng phiên.
4. OLD-U: nguồn không đọc được, danh tính/proof/epoch thay đổi, pending native open, đang khôi phục hoặc native protection chưa xác minh → chặn an toàn, giữ dữ liệu và bản ghi dở. Không tự gỡ dấu bảo vệ hay xóa nghĩa vụ journal/Transfer. Guard từ chối đúng điều kiện là PASS.
5. Không thay đổi định dạng lưu trữ hoặc thêm cơ chế retry bền qua restart. Các proof/candidate mới này nằm trong RAM như luồng candidate hiện có; không hứa giữ cùng ID bản sao qua khởi động lại.

## Bằng chứng thực thi

Thư mục bằng chứng: `/private/tmp/omm-ag12-fix-20261207-f4830_ac`.

| Kiểm tra | Bằng chứng | Kết quả |
| --- | --- | --- |
| Nền chưa sửa | `baseline-tests.log` | 393 pass, 0 fail, 3359 assertions |
| Tái hiện core | `red-core-final.log` trên source nền với test mới | 22 fail / 6 pass; thất bại đúng các điều kiện được bổ sung sửa; OLD-M và một số hành vi đã đúng vẫn PASS |
| Tái hiện UI | `red-ui-integrated.log`, `red-ui-integrated/results.json`, ảnh/proof JSON | 7 fail / Enter PASS |
| Test cuối | `tests-final.log` | 421 pass, 0 fail, 3508 assertions, 65 giây |
| UI cuối | `verified-ui.log`, `verified-ui/results.json`, 11 ảnh; `verified-native-name` bổ sung JSON open | 11/11 PASS, runtimeErrors rỗng; bổ sung name/version PASS |
| Smoke tích hợp | `verified-ui/linked-smoke.json`, ảnh và kết quả smoke | Tạo node chọn sẵn text → copy/paste 2 nhánh đủ con/crosslink → Save → reload → JSON export; dữ liệu khớp JSON snapshot |
| Compile/lint | `typecheck-final.log`, `lint-final.log` | Exit 0 |
| Build | `build-final.log` | Production build exit 0; source QA khớp source làm việc |
| Native compile | `swift-typecheck.log`; `bash -n macos/build-mac-app.sh` | Exit 0 |
| Version guard | `version-guard.json` | Bản đúng 0.2.5; mismatch QA bị chặn exit 1 trước staging |
| Dữ liệu thật | `protected-before.json`, `protected-verification.json` | SHA-256 26 tệp được bảo vệ không đổi |
| Phạm vi cleanup | `scaffold-removal-manifest.json`, `cleanup-import-audit.json` | 47 tệp đúng manifest; 0 import còn trỏ tới tệp đã xóa |
| Mã nguồn | `source-hashes-before.json`, `source-hashes-final.json` | package/lockfile/Info.plist/schema/API/ví dụ giữ nguyên; production source QA không drift |

Tái chạy unit: `bun test`.

Tái chạy UI với production server QA riêng:

```sh
OMM_TEST_SCOPE=ag12 OMM_TEST_URL=http://127.0.0.1:4518 \
OMM_PLAYWRIGHT_MODULE=/path/to/existing/playwright/package \
OMM_TEST_EVIDENCE=/private/tmp/omm-ag12-evidence \
node scripts/e2e/ag13-regressions.mjs
```

Dùng `OMM_CASE=AG12-name` để chạy riêng nhóm nhập tên/phiên bản. Script chỉ xóa localStorage trong browser context QA do chính script tạo, không dùng profile người dùng.

## Giới hạn và bàn giao

- UI được kiểm chứng trên Chrome headless với bản production riêng. Native bridge/journal/Transfer được kiểm tra bằng bộ test hiện có và fault injection; Swift được typecheck. Chưa chạy ứng dụng cài đặt trên WKWebView thật, IME vật lý hay mở URL ngoài ứng dụng trong lượt này.
- 26 hash là tập tệp được chụp trước kiểm tra, không phải chứng minh mọi tệp trên máy. Không mở app thật, không di chuyển/xóa DB hay dữ liệu người dùng.
- Nếu cần rollback mã nguồn, dùng diff trên nhánh này và baseline commit/snapshot để phục hồi đúng các tệp thuộc phạm vi; không reset/clean dữ liệu hay thay đổi khác.
- Chưa merge main, push GitHub hay tạo/phát hành DMG trong lượt triển khai này.

## Bổ sung: sửa hai lỗi P2 sau review — 07/12/2026

Phần này thay thế kết luận còn lỗi P2 trong review tại `/private/tmp/omm-ocr-ag12-20261207-npvh3wfn/REVIEW.md`. Các số liệu phía trên là bằng chứng của lượt triển khai trước; kết quả mới bên dưới dành cho hai bản sửa P2 đã được duyệt.

### Phạm vi và kết quả

| Lỗi | Điều chỉnh | Bằng chứng mới |
| --- | --- | --- |
| Chọn nhóm trong auto layout | `CanvasView.tsx`: trạng thái tạm `node-click` giữ quyền hoàn tất click khi drag bị cấm. Chỉ thu selection khi pointerup hợp lệ và chưa vượt ngưỡng 5 px; ghi nhớ đã di chuyển kể cả khi quay về điểm đầu. Không drop preview/auto-scroll/command cho trạng thái này. Các guard cấm kéo cây giữ nguyên. | Trước sửa Central + Alpha không thu về Alpha; sau sửa đúng. Nhóm khác cha thu về lá vừa click. Escape, pointercancel, lost capture, blur, đổi document, đổi generation và đổi tool đều hủy, pointerup muộn không áp dụng selection; click tiếp theo không bị kẹt. Kéo nhóm hợp lệ Freeform và auto reparent giữ selection, hierarchy/crosslink và Undo/Redo đúng. |
| Fixed sau đổi URL lỗi → hợp lệ | `scene.ts`: signature chuẩn hóa dùng `validTopicUrl`, cùng predicate với phép đo badge. Tiếp tục chuẩn hóa trong command hiện có; không đổi writer. | UI khung 48 → 53, RAM/payload/JSON sau mở lại khớp. URL và kích thước Undo/Redo cùng nhau trước Save. Unit xác nhận Auto, legacy undersized, không tự thu nhỏ, no-op và giới hạn 1200 × 800 giữ hợp đồng. |

Mã sản phẩm chỉ sửa hai tệp trên. Test bổ sung ở `tests/verified-fixes.test.ts` và `scripts/e2e/ag13-regressions.mjs`; báo cáo cập nhật tại tệp này. Không thay đổi identity, raw/proof, storageEpoch, native protection, migration, dependency hoặc schema. Giữ các thay đổi đã có trước lượt sửa P2.

### Ghi lỗi và thử lại

Ba ca fault injection đều dùng fixture có nhánh con, crosslink, ảnh/assets và drawing:

| Giai đoạn | Kết quả lỗi | Kết quả thử lại |
| --- | --- | --- |
| Trước payload | Payload cũ giữ nguyên; RAM giữ URL/kích thước mới; trạng thái error và save verification chưa được xóa | Lưu đúng snapshot mới, clean chỉ sau xác minh |
| Sau payload, trước metadata | Payload mới đầy đủ; Registry vẫn cũ; báo error | Hoàn tất cùng snapshot, không thêm command/revision/history |
| Metadata đã ghi nhưng mất phản hồi | Vẫn error và còn save verification, không giả báo clean | Xác minh lại rồi hoàn tất; raw payload giữ nguyên |

Các journal/backup không liên quan giữ nguyên bytes. Các ca bảo vệ ownership/epoch/Transfer đang có vẫn qua trong full suite. Không gỡ guard, không xóa bằng chứng hay sửa writer để làm test vượt qua.

### Kết quả thực thi mới

Thư mục bằng chứng: `/private/tmp/omm-p2-fix-20261207-03b2jyh_`.

- `red-unit.log`: 9 ca mới trên source trước sửa — 5 fail/4 pass, đúng các lỗi URL/Fixed cần sửa. `green-unit.log`: 9/9 pass sau sửa.
- `red-ui/results.json`: chọn nhóm và Fixed smoke FAIL trước sửa; nhóm Freeform đối chứng PASS.
- `green-ui/results.json`: 3/3 nhóm PASS, gồm một smoke dữ liệu liên kết. `selection-final/results.json`: 3/3 nhóm chọn/kéo/hủy PASS sau bổ sung tách riêng document/generation và auto reparent. Tổng 4 nhóm UI duy nhất; không chạy lại smoke trong lượt bổ sung.
- `tests.log`: **430 pass, 0 fail, 3610 assertions, 64.87 giây**. TypeScript, ESLint và production build QA exit 0 (`typecheck.log`, `lint.log`, `build.log`).
- Smoke: chọn nhiều nhánh → copy/paste đủ con/crosslink → Undo paste → sửa URL qua Inspector → Undo/Redo URL và kích thước trong cùng phiên → Save → mở lại → xuất JSON. Topics/assets/crosslinks/drawings/layout/theme/style khớp. History sau mở lại bằng 0 theo hợp đồng hiện có, không thêm lưu history qua restart.
- Bằng chứng thao tác: `green-ui/p2-fixed-proof.json`, `green-ui/p2-linked-export.json`, `selection-final/p2-selection-proof.json`, `selection-final/p2-auto-drag-proof.json`, cùng ảnh từng nhóm UI.
- `final-verification.json` ghi danh sách đúng 5 tệp thay đổi thêm, hash mã nguồn/build QA và 26 tệp dữ liệu/cấu hình được bảo vệ không đổi. Snapshot nguyên trạng trước lượt sửa ở `original/`; `before/` là source cũ với test mới được đưa vào để chạy phản chứng.

UI kiểm chứng trên Chrome production với profile QA riêng. Không mở app thật, thay app đã cài hoặc tác động DB/người dùng. Không có thay đổi Swift/native bridge trong lượt này; không coi kiểm chứng Chrome là kiểm chứng WKWebView/IME vật lý. Chưa merge/push hoặc phát hành DMG trong lượt sửa P2.
