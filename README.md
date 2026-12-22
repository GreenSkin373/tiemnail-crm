# TiệmNail CRM — backend thật v2.2.1

## v2.2.2 (22/12/2026) — sửa toàn bộ lỗi QA

- **Bảo mật/phân quyền:** thợ không nhận phone/spent/note khách, không thấy doanh thu toàn tiệm/tickets người khác/split thợ khác; chặn thợ tạo thợ, đổi trạng thái thợ khác, gửi winback, chạy reminders (giữ walk-in/checkout/đặt lịch/tạo khách). Checkout validate amount/tip hữu hạn trong trần, sai trả 400 tiếng Việt, làm tròn cent. FK customer/tech/service/pref-tech/skill chéo tenant bị chặn. Escape tên dịch vụ chống stored XSS. `readBody` đếm byte, ngừng tích lũy khi quá giới hạn, 413 theo ngữ cảnh, JSON hỏng 400.
- **Header:** API/HTML `Cache-Control: private, no-store`, `X-Frame-Options: DENY` (kể cả `/book` vì trang khách không thiết kế nhúng iframe, chống clickjacking), favicon + `robots.txt` thật. CSP hiện là tối thiểu `frame-ancestors 'none'; object-src 'none'; base-uri 'self'` vì giao diện còn nhiều inline script/style; siết `script-src/style-src` cần refactor riêng.
- **Nghiệp vụ:** `online_today` đếm booking tạo hôm nay theo giờ tiệm; winback chống trùng theo khách+ngày; ngày/email/phone/mode/report-days sai trả 400; cọc held chỉ gồm tiền đã nhận, pending tách riêng; lịch mẫu seed vào giờ mở cửa ban ngày.
- **Điện thoại 390px:** hết tràn ngang mọi tab (bảng cuộn trong khung riêng + dòng “Vuốt ngang để xem thêm”), checkout khớp giá dịch vụ đang chọn, ghế hiện bận/tổng đúng, Việt hóa Bận/Rảnh/Nhận tin/mã tin nhắn, nhật ký + lịch hẹn theo giờ tiệm tiếng Việt, cài đặt 15 phút xếp dọc + thêm điện thoại/giờ mở cửa hiện trên trang khách, nút chọn ảnh tiếng Việt, giá mẫu để trống placeholder, ô màu marketing thấy swatch, textarea không cắt dòng, báo cáo xếp 2 cột, bỏ “.0” thừa, lưới KPI không mồ côi, bảng lương ghi rõ kỳ.
- **Giới hạn ghi nhận:** trang khách dài với preview trước booking là chủ đích; token đăng nhập còn ở `localStorage` (rủi ro nếu có XSS, cần chuyển cookie httpOnly ở bản production); đăng nhập sai bị khóa sau 10 lần; xếp slot online theo first-fit có thể dồn một thợ; demo Vercel dùng DB tạm `/tmp`, không phải production/VPS.


## v2.2.1 — Đăng nhập gọn một thẻ (22/12/2026)

- Màn đăng nhập rút thành một thẻ gọn giữa màn hình: logo/tên ngắn, email, mật khẩu có nút Hiện/Ẩn, nút Đăng nhập, hai link nhỏ Quên mật khẩu? / Mở tiệm mới. Bỏ cột giới thiệu dài và tính năng khỏi màn đăng nhập; quên mật khẩu và mở tiệm là màn riêng bấm link mới mở, có nút quay lại. Điện thoại phổ biến không phải cuộn. Logic auth/API giữ nguyên. Ảnh chụp `screenshots-v2-2-1/`.

## v2.2.0 — Xem trước dịch vụ/gói/mẫu, đặt nhóm, ảnh mẫu, cọc chống no-show (22/12/2026)

- **Trang xem trước cho khách (tiếng Anh)** tại cùng link `/book/<slug>`: dịch vụ, gói combo và mẫu nail có ảnh, tên, giá từ/phụ thu, thời lượng/thời gian thêm, mô tả, nhãn nổi bật/mới/theo mùa; lọc Manicure/Pedicure/Gel/Acrylic/Designs/Packages, tìm kiếm, xem chi tiết, bấm **Book this/Add design** là đổ sẵn vào đặt lịch kể cả đặt nhóm. Demo Lotus seed 12 mục (6 dịch vụ, 2 gói, 4 mẫu) bằng ảnh minh họa SVG tự tạo, ghi rõ “Illustration”, không dùng ảnh mạng có bản quyền.
- **Chủ/lễ tân quản lý preview tiếng Việt** ở tab **Xem trước & mẫu**: thêm/sửa/xóa/ẩn-hiện, tải ảnh thật của tiệm (nén trình duyệt, kiểm tra file ảnh thật), giá/thời lượng, gói gồm nhiều dịch vụ, mẫu có phụ thu + thời gian thêm, sắp xếp lên/xuống, đánh dấu nổi bật/mới/theo mùa. Dịch vụ/gói đồng bộ vào bảng dịch vụ; mẫu khách chọn gắn vào lịch để thợ xem.
- **Đặt theo nhóm 1–6 người:** mỗi người chọn dịch vụ/gói, mẫu và thợ riêng hoặc First available. Hệ thống tìm giờ cả nhóm làm song song nhiều thợ; thiếu thợ thì xếp nối tiếp và ghi rõ giờ từng người trước khi xác nhận. Chống trùng giờ trong transaction, chủ thấy lịch nhóm gắn kết, hủy từng người hoặc cả nhóm, chỉ một tin xác nhận cho người đặt chính nếu opt-in.
- **Ảnh mẫu khách tải:** 1–3 ảnh JPG/PNG/WebP, nén phía trình duyệt, giới hạn 1,5 MB/ảnh và 4 MB tổng, kiểm tra magic bytes, khách xác nhận đồng ý gửi cho tiệm. Ảnh cách ly theo tiệm, không lộ API công khai; chủ/lễ tân và thợ được giao xem trong chi tiết lịch, thợ khác bị chặn. Hủy lịch là xóa ảnh theo chính sách ghi trên trang đặt.
- **Cọc chống no-show:** chủ cài tiếng Việt bật/tắt, cố định USD hoặc % giá, áp dụng khách mới/dịch vụ dài/tất cả, hạn hủy được hoàn. Trang khách hiện chính sách tiếng Anh và số cọc ước tính trước xác nhận. Tiền đi qua link Square/Stripe của chính tiệm hoặc Stripe Checkout bằng khóa của tiệm (khóa mã hóa AES-256-GCM, webhook xác thực chữ ký); hệ thống **không giữ tiền khách, không tự ghi đã thu**. Trạng thái rõ: chờ thanh toán/đã xác nhận nhận/hoàn/mất/miễn; chủ xác nhận và mọi thao tác ghi nhật ký.
- **Màn hình chủ + Tiền bị rò:** lịch nhóm 30 ngày, cọc chờ/đang giữ, no-show có cọc và tiền cọc mất, ảnh mẫu chưa xem.
- Kiểm tra tự động **224/224**, gồm nhóm song song/nối tiếp/chống trùng, ảnh hợp lệ/giả/quá lớn/thiếu đồng ý, cọc cố định/%/trạng thái, Stripe Checkout + webhook mock, catalog ẩn/hiện/lọc/tìm/gói/mẫu, phân quyền thợ và cách ly tenant. Ảnh chụp ở `screenshots-v2-2/`.
- Giới hạn thật: chưa có khóa Square/Stripe/Twilio của tiệm thật nên chưa thu cọc/gửi SMS thật; cấu hình xong mới chạy thật. Demo Vercel dùng DB `/tmp` tạm, ảnh/cọc demo có thể mất khi instance reset; chưa lên VPS.

## v2.1.0 — Typography + trình bày khoa học (22/12/2026)

User phán giao diện v2.0 tạm được nhưng text lỗi font, rối mắt. Sửa triệt để lớp trình bày, giữ nguyên backend/API/tính năng:

- **Một họ chữ duy nhất Be Vietnam Pro** (400/600/700, subset tiếng Việt + latin, giấy phép OFL trong `public/fonts/OFL.txt`) nhúng thẳng trong repo, không phụ thuộc mạng ngoài. Bỏ hẳn font serif Georgia lỗi dấu tiếng Việt ở tiêu đề/số tiền. Số tiền/số liệu dùng tabular numbers thẳng cột.
- **Thang chữ 4 cỡ chính:** 24 tiêu đề trang, 18 tiêu đề thẻ, 15 nội dung, 13 chú thích; trọng lượng chỉ 400/600/700; không chữ nội dung dưới 13px.
- **Tổng quan bớt rối:** bỏ 8 thẻ KPI số 0 ngang hàng, thay bằng một hàng chỉ số phụ gọn và ẩn số 0; còn 3 khối chính Tiền hôm nay + ghế, Việc cần xử lý, Lịch hôm nay + lương thợ. Thẻ KPI số 0 ở Tiền bị rò/Marketing cũng ẩn.
- **Chuẩn sạch, khoảng trắng rộng:** thanh bên sáng, màu nhấn đỏ mận tiết chế, thẻ mềm, điều hướng gọn, chữ to cho chủ tiệm lớn tuổi.
- **Đối chiếu độ đầy đủ kiểu phần mềm nail chuyên dụng:** thêm trình bày từ API hiện có — thứ tự turn tiếp theo đánh số ở tab Walk-in, lịch hôm nay theo cột từng thợ ở tab Lịch hẹn, in phiếu lương từng thợ liệt kê từng hóa đơn/ăn chia/tip ở tab Tính tiền. Mảnh cần backend mới (chưa làm, không hứa): thẻ quà tặng, tích điểm, gói/thành viên, cà thẻ + chia thanh toán, hóa đơn nhiều dịch vụ/nhiều thợ, bán lẻ + kho, chốt két cuối ngày, màn hình nhân viên 4 ngôn ngữ, turn nửa/không tính theo dịch vụ.
- Ảnh chụp kiểm chứng desktop + điện thoại ở `screenshots-v2-1/`. Kiểm tra tự động 196/196 (thêm test font nhúng + không còn serif).

## v2.0.0 — Thiết kế lại toàn bộ giao diện (22/12/2026)

Frontend mới chuẩn thương mại: nền ngà ấm, đỏ mận/hồng phấn, thanh bên điều hướng theo nhóm Vận hành/Khách hàng/Quản lý, màn hình Tổng quan doanh thu hôm nay thật to + ghế bận/trống trực quan, điện thoại có thanh nút dưới + menu Thêm, trang đăng nhập và đặt lịch online thiết kế lại. Backend/API/dữ liệu giữ nguyên v1.2, không mất tính năng. Ảnh chụp kiểm chứng ở thư mục `screenshots-v2/` cạnh gói này.


CRM cho tiệm nail người Việt tại Mỹ. Node.js từ 22 trở lên, **không cần cài thêm thư viện nào** (dùng `node:http` + `node:sqlite` có sẵn).

## Chạy

```bash
cd backend
npm start
# Mở http://localhost:8787
```

Tài khoản demo tạo tự động lần đầu: `owner@lotus.example` / `Demo1234!`
Đổi mật khẩu hoặc xóa tài khoản demo trước khi đưa lên máy chủ thật. Dữ liệu nằm ở `tiemnail.db` cạnh `server.js` (đổi bằng biến môi trường `DB_PATH`, cổng bằng `PORT`).

## Kiểm tra

```bash
npm test
```

175 kiểm tra tự động: đăng nhập sai bị chặn, không token không xem được dữ liệu, chia turn công bằng, giao trùng bị chặn, checkout tự xếp tin review, khách chưa opt-in bị chặn gửi tin, tiệm này không thấy dữ liệu tiệm kia, múi giờ sai bị chặn, đặt lịch trùng giờ thợ bị chặn, đặt vào quá khứ bị chặn, nhắc hẹn 48h/24h xếp đúng một lần không trùng, sửa/xóa thợ/khách/dịch vụ có chốt giữ lịch sử, tạo/khóa/mở khóa tài khoản nhân viên, phân quyền lễ tân/thợ, báo cáo 7/30 ngày từ dữ liệu thật, tìm khách, nhật ký thao tác cách ly theo tiệm, quên/đặt lại mật khẩu bằng mã hết hạn, đổi mật khẩu, đăng nhập sai 10 lần bị khóa 15 phút, mô phỏng gọi nhỡ + chống nhắn trùng 4 giờ, webhook Twilio sai chữ ký bị chặn, tin đến vào hộp thư chưa đọc, trả lời khách từ hộp thư, STOP chặn nhắn lại/trả lời và START mở lại, voice webhook không bắt máy tự nhắn lại, danh sách chờ mời khi hủy lịch/hết hạn mời người tiếp theo/xác nhận chỗ không trùng lịch, khách tự đăng ký chờ online, thợ không xem hộp thư/danh sách chờ và không thấy số điện thoại khách.

## Đã có trong bản này

- **Cứu khách bị mất (v1.1):** **gọi nhỡ nhắn lại** — khách gọi vào số Twilio của tiệm lúc thợ bận hoặc ngoài giờ sẽ nhận SMS tiếng Anh kèm link đặt lịch trong 60 giây; trong giờ mở cửa hệ thống chuyển cuộc gọi về số thật của tiệm trước, không bắt máy mới nhắn lại. Cài đặt tiếng Việt trong tab **Tin nhắn**: bật/tắt, sửa mẫu tin, giờ mở/đóng cửa, giờ yên lặng, chống nhắn trùng cùng số trong 4 giờ; số đã nhắn STOP không bị nhắn lại. Chưa cấu hình Twilio thì có **nút mô phỏng cuộc gọi nhỡ** để demo cho chủ tiệm, tin vào hộp thư và ghi rõ mô phỏng chưa gửi thật. **Hộp thư 2 chiều** cho chủ/lễ tân: hội thoại theo khách, tin đến qua webhook Twilio (STOP/START/HELP, C xác nhận lịch), chưa đọc, tìm theo tên/số, mẫu trả lời nhanh tiếng Anh (giá, giờ mở cửa, link đặt lịch), trả lời gửi thật khi đã cấu hình Twilio, chưa cấu hình thì nằm hàng đợi ghi rõ; thợ không xem được hộp thư và không thấy số điện thoại khách. **Danh sách chờ lấp chỗ hủy:** chủ/lễ tân thêm tay hoặc khách tự đăng ký ở cuối trang đặt lịch online (dịch vụ/thợ/ngày/khung giờ mong muốn); lịch bị hủy hoặc no-show là hệ thống tự nhắn mời khách chờ phù hợp nhất kèm link xác nhận hạn 30 phút, ai xác nhận trước được chỗ, chống trùng giờ ở máy chủ, hết hạn tự mời người tiếp theo; chỉ nhắn khách đã đồng ý nhận tin. Màn hình chủ, Tiền bị rò và đo pilot có số cuộc gọi nhỡ đã cứu, tin chưa đọc, chỗ hủy đã lấp 7/30 ngày. Webhook Twilio được xác thực chữ ký `X-Twilio-Signature` khi tiệm đã cấu hình token và có giới hạn tần suất.

- **Dễ chốt với chủ tiệm (v1.0):** tab **Tiền bị rò** ước tính ghế trống giờ thấp điểm, khách lặn, no-show và tin chờ quy ra USD với giả định ghi rõ, không hứa doanh số; **đo pilot trước/sau** 14/30 ngày (bill, doanh thu, bill giờ thấp điểm, khách quay lại, lịch online, no-show) từ mốc chủ chốt; **wizard Cài đặt 15 phút** 7 bước tiếng Việt (thông tin tiệm, sửa giá dịch vụ, thêm thợ + ca, nhập khách CSV có file mẫu, link/QR đặt lịch, link review Google, Twilio) bỏ qua bước được; **mã QR đặt lịch tự sinh trong code** (không gọi dịch vụ ngoài) + tờ rơi tiếng Anh in dán quầy/gương; **link review Google** của tiệm tự kèm vào tin xin review; **Twilio cấu hình trong app** (token mã hóa AES-256-GCM phía máy chủ, không hiển thị lại, đặt `APP_SECRET` trên VPS), gửi thử tới số chủ, gửi tin hàng đợi thật khi đã cấu hình, webhook STOP/START tự tắt/bật nhận tin; chưa cấu hình thì tin nằm hàng đợi và hệ thống nói rõ chưa gửi thật. **Nhập khách/dịch vụ từ CSV** báo lỗi từng dòng, **xuất CSV lương + doanh thu** cho kế toán. Cần A2P 10DLC bằng EIN của tiệm trước khi gửi tin marketing.

- **Đặt lịch online cho khách (v1.0):** mỗi tiệm một link riêng `/book/<slug>` (tiệm demo: `/book/lotus-nail-spa`), trang tiếng Anh cho khách cuối tại Mỹ: chọn dịch vụ → chọn thợ hoặc First available → giờ trống thật tính từ giờ làm việc thợ + lịch đã có + thời lượng dịch vụ + múi giờ tiệm → tên, điện thoại, đồng ý nhận tin (không bắt buộc). Chống đặt trùng giờ ở máy chủ, giới hạn spam theo IP/điện thoại, API công khai không lộ khách/lương. Khách cũ nhận diện theo số điện thoại, không tạo hồ sơ trùng. Chủ bật/tắt đặt online, đặt khoảng đặt trước tối thiểu/tối đa trong tab Đặt lịch online, copy link gửi khách. Lịch online ghi nguồn Online, tin xác nhận xếp hàng đợi nếu khách opt-in.
- **Giờ làm việc thợ (v1.0):** chủ/lễ tân khai ca tuần cho từng thợ + ngày nghỉ riêng trong tab Đặt lịch online. Thợ ngoài ca không được đề xuất chia turn, khách không đặt online được vào giờ nghỉ, đặt nội bộ ngoài ca bị chặn (chủ ghi đè được khi xác nhận). Thợ chưa khai ca: đặt online mặc định 9:00–19:00 mọi ngày.

- **Màn hình chủ (v0.8, tối ưu cho chủ tiệm):** mở lên thấy ngay doanh thu/tip/bill hôm nay kèm so sánh hôm qua và cùng thứ tuần trước, ticket trung bình, ghế bận/trống, lịch hôm nay, khách đang chờ; khối "Việc cần xử lý" bấm vào đi thẳng chỗ xử lý (walk-in chờ lâu, lịch chưa xác nhận, khách lặn, khách sắp chu kỳ đặt lại, tin đang chờ, no-show); nút thao tác nhanh + thanh nút cố định trên điện thoại; lương thợ hôm nay/7 ngày; thợ rảnh lâu; dịch vụ hay dùng xếp đầu form, giờ hẹn mặc định làm tròn 30 phút theo giờ tiệm; thông báo thành công tiếng Việt, xác nhận trước hủy/no-show. Thợ không thấy số liệu chủ.
- **Vận hành đúng ngày (v0.7):** turn reset theo ngày của tiệm, checkout khách quen cập nhật lịch sử, tin review chỉ cho khách opt-in có số điện thoại, chủ hủy bill kèm lý do ghi nhật ký.

- **Nhiều tiệm, tách dữ liệu tuyệt đối theo `salon_id`**; đăng ký tiệm mới tự có sẵn bảng dịch vụ mẫu.
- Đăng nhập bằng email/mật khẩu (hash scrypt), phiên đăng nhập 7 ngày, đăng xuất thu hồi phiên.
- **Tài khoản nhân viên (tab Nhân viên, chỉ chủ):** chủ tạo tài khoản lễ tân/thợ với mật khẩu tạm, xem danh sách, khóa/mở khóa (khóa là thu hồi phiên ngay), đặt lại mật khẩu hoặc tạo mã đặt lại 60 phút cho nhân viên. Email trùng toàn hệ thống bị chặn rõ ràng.
- **Phân quyền máy chủ:** lễ tân đặt lịch/chia turn/checkout/xem báo cáo, không quản lý tài khoản; thợ không xem lương người khác, không xem báo cáo doanh thu, không xuất CSV, không sửa dịch vụ/hồ sơ thợ/khách, không xem nhật ký.
- **Báo cáo cho chủ (tab Báo cáo):** 7 hoặc 30 ngày — doanh thu, tip, số bill, ticket trung bình, bill + lương theo thợ, lịch hẹn/no-show/hủy/sắp tới, khách lặn cần kéo, tin đang chờ; tính từ dữ liệu thật của tiệm.
- **Nhật ký thao tác (tab Nhật ký, chỉ chủ):** ai tạo/sửa/xóa/giao turn/checkout/đặt lịch/tạo-khóa tài khoản, cách ly theo tiệm.
- **Đổi/quên mật khẩu:** mọi vai trò đổi mật khẩu trong tab Tài khoản. Quên mật khẩu dùng mã đặt lại hết hạn 60 phút, DB chỉ lưu hash của mã, API công khai không bao giờ trả mã. **Gửi mã qua email cần cấu hình SMTP khi lên VPS** (chưa nối SMTP trong bản này); trên demo, chủ đặt lại giúp nhân viên trong tab Nhân viên.
- Tìm khách theo tên/số điện thoại; lọc lịch hẹn theo ngày.
- Walk-in chia turn công bằng trên máy chủ (thợ rảnh + làm được dịch vụ + ít turn nhất; khách request chờ đúng thợ), giao turn là giao dịch nguyên tử chống giao trùng.
- **Lịch hẹn theo giờ thật:** mỗi tiệm một múi giờ Mỹ (đổi được), giờ hẹn lưu dạng mốc thời gian, hiển thị theo giờ của tiệm; chủ ở Việt Nam đặt lịch vẫn đúng giờ tiệm bên Mỹ. Thợ trùng giờ bị máy chủ chặn, không đặt vào quá khứ.
- **Nhắc hẹn tự động:** máy chủ kiểm tra mỗi phút, tự xếp tin xác nhận khi đặt lịch, nhắc trước 48 giờ và 24 giờ; khóa chống trùng bảo đảm mỗi tin chỉ xếp đúng một lần kể cả khi máy chủ khởi động lại. Chỉ khách đã đồng ý nhận tin mới được xếp tin.
- Lịch hẹn + cọc + xác nhận/no-show/hủy; khách hàng + thợ quen + opt-in; checkout tip + ăn chia + bảng lương thợ.
- Hàng đợi tin nhắn trên máy chủ: checkout tự xếp tin xin review trung tính + đặt lại; kéo khách lặn chỉ cho khách đã opt-in, máy chủ chặn khách chưa đồng ý.
- Xuất CSV khách hàng.


## Deploy lên máy chủ thật (Docker + HTTPS tự động)

Cần: một VPS Linux có Docker, một tên miền trỏ bản ghi A về IP của VPS, cổng 80/443 mở.

```bash
# Trên VPS
git clone <repo-cua-ban> tiemnail-crm   # hoặc giải nén gói tar
cd tiemnail-crm/backend
cp .env.example .env
# Sửa .env: DOMAIN=crm.tenmiencuaban.com
docker compose up -d --build
docker compose logs -f app   # xem log, Ctrl+C để thoát xem log
```

Caddy tự xin và gia hạn chứng chỉ HTTPS cho `DOMAIN`. App chạy trong container riêng, không mở cổng trực tiếp ra ngoài; dữ liệu SQLite nằm trong volume `tiemnail-data`. Chế độ production **không tạo tài khoản demo** (`SEED_DEMO=false`); tiệm đầu tiên tự đăng ký trên trang đăng nhập.

Kiểm tra sau deploy:

```bash
curl https://crm.tenmiencuaban.com/api/health
```

### Sao lưu

```bash
# Chạy tay trong container (bản sao nằm trong volume dữ liệu):
docker compose exec app node backup.js /data/backups
# Lịch tự động 2:30 sáng, giữ 14 bản gần nhất — thêm vào crontab của VPS:
# 30 2 * * * cd /opt/tiemnail-crm/backend && docker compose exec -T app node backup.js /data/backups >> /var/log/tiemnail-backup.log 2>&1
```

Bản sao lưu nên được đồng bộ thêm ra ngoài máy chủ (object storage hoặc máy khác); chỉ lưu cùng VPS thì mất máy là mất cả hai. Khôi phục: dừng app, thay file `tiemnail.db` trong volume bằng bản sao lưu, khởi động lại.

### Cập nhật phiên bản mới

```bash
cd tiemnail-crm/backend
docker compose exec app node backup.js /data/backups   # sao lưu trước
docker compose up -d --build           # build và thay container, volume dữ liệu giữ nguyên
curl https://crm.tenmiencuaban.com/api/health
```

### Bảo mật đã có sẵn

- Mật khẩu băm scrypt, phiên 7 ngày, đăng xuất/đổi mật khẩu thu hồi các phiên khác.
- Đăng nhập sai 10 lần theo IP+email bị khóa 15 phút.
- Header chống nhúng khung và sniff nội dung; giới hạn dung lượng yêu cầu 1MB.
- Container chạy bằng user không phải root; tắt máy chủ êm khi nhận SIGTERM, chốt dữ liệu SQLite trước khi thoát.
- Chưa có: gửi email đặt lại mật khẩu qua SMTP (cấu hình khi lên VPS), xác thực hai lớp. Thêm trước khi mở đăng ký công khai rộng.

## Chưa có — giai đoạn tiếp theo, theo thứ tự

1. **Gửi SMS thật:** nối Twilio để gửi hàng đợi tin đã xếp, đăng ký A2P 10DLC bằng EIN của từng tiệm, xử lý STOP/START và trả lời C/R của khách tự động.
2. **Vận hành thật:** cấu hình SMTP để gửi mã đặt lại mật khẩu qua email, xác thực hai lớp, đồng bộ bản sao lưu ra ngoài máy chủ; chuyển PostgreSQL khi số tiệm lớn.
3. **Thanh toán:** cà thẻ tại quầy và cọc online cần cổng thanh toán Mỹ đứng tên tiệm; không giữ số thẻ trong CRM.
4. **Đồng bộ POS/booking sẵn có** (Square/Vagaro/Fresha) cho tiệm không muốn bỏ hệ cũ.
5. Lương W-2/1099, bao lương, thuế theo bang: nối payroll/CPA, CRM chỉ minh bạch số liệu, không tự quyết thay.

## Cấu trúc

- `server.js` — toàn bộ backend + API
- `public/index.html` — giao diện chủ tiệm tiếng Việt, gọi API thật
- `test.js` — kiểm tra tự động
- `Dockerfile`, `docker-compose.yml`, `Caddyfile`, `.env.example` — deploy HTTPS
- `backup.js` — sao lưu SQLite giữ 14 bản

## Nối số Twilio thật (Voice + SMS webhook)

Khi tiệm đã có tài khoản Twilio, số điện thoại Twilio của tiệm và đăng ký A2P 10DLC bằng EIN của tiệm:

1. Trong app, tab **Cài đặt 15 phút** bước 7: nhập Account SID, Auth Token, số gửi (From). Token mã hóa phía máy chủ, đặt `APP_SECRET` trên VPS.
2. Tab **Tin nhắn**: nhập số điện thoại thật của tiệm, giờ mở/đóng cửa, giờ yên lặng, mẫu tin nhắn lại.
3. Trong Twilio Console, mở số điện thoại của tiệm:
   - **Voice — A call comes in:** Webhook `POST https://<ten-mien>/api/webhooks/twilio-voice/<slug-cua-tiem>`
   - **Messaging — A message comes in:** Webhook `POST https://<ten-mien>/api/webhooks/twilio/<slug-cua-tiem>`
   Hai link này app tự hiện đúng theo tên miền và slug trong tab Tin nhắn, copy nguyên văn.
4. Gọi thử vào số Twilio ngoài giờ mở cửa: phải nhận SMS kèm link đặt lịch trong khoảng 60 giây. Nhắn thử `STOP` rồi gọi lại: hệ thống không nhắn nữa; nhắn `START` để bật lại.
5. Đặt biến `PUBLIC_BASE_URL=https://<ten-mien>` nếu máy chủ đứng sau proxy mà link trong SMS chưa đúng tên miền.

Chưa nối Twilio thì mọi tin vẫn nằm hàng đợi/hộp thư và hệ thống ghi rõ chưa gửi thật; nút mô phỏng gọi nhỡ dùng để demo luồng cho chủ tiệm.


## v1.2 — Module Marketing (lịch đăng bài, banner, trả lời review)

Tab **Marketing** (chủ/lễ tân, thợ không xem) là công cụ để phía dịch vụ chuẩn bị sẵn, chủ chỉ duyệt 1 chạm:

- **Lịch đăng bài** Facebook/Instagram/Google: tự sinh bài mẫu tiếng Anh theo giờ thấp điểm thứ Hai–Năm, bộ nail mới, thợ giỏi, cuối tuần và dịp lễ Mỹ sắp tới (Valentine, Mother's Day, prom, July 4, back to school, Halloween, Thanksgiving, Christmas; Tết thêm theo lựa chọn). Mỗi bài có kênh, ngày giờ theo múi giờ tiệm, nội dung sửa được, trạng thái nháp/chờ duyệt/đã duyệt/đã đăng/đã từ chối, nút copy. **Chưa nối API mạng xã hội**: bài đã duyệt thì copy đăng tay lên fanpage/Google, hệ thống không tự đăng thay. Bài tới giờ đăng được nhắc ở Việc cần xử lý.
- **Banner mẫu PNG 1080×1080**: 9 mẫu theo dịp lễ/giờ thấp điểm, sửa tiêu đề/ưu đãi/dòng giá/màu, tự điền tên tiệm + QR/link đặt lịch, xem trước và tải PNG đăng fanpage hoặc in dán tiệm. PNG sinh phía máy chủ, không gọi dịch vụ ngoài.
- **Trả lời review/feedback**: dán review Google/Facebook (sao + tên + nội dung), hệ thống soạn sẵn câu trả lời tiếng Anh theo mức sao (5 sao cảm ơn + mời quay lại, 3–4 sao cảm ơn + ghi nhận, 1–2 sao xin lỗi + mời liên hệ riêng với chủ, không tranh cãi, không hứa bồi thường thay chủ). Chủ duyệt/sửa rồi copy dán trả lời. Review xấu chưa trả lời được cảnh báo. Luật sạch: không review giả, không lọc review, không thưởng đổi review.
- **Ý tưởng quảng cáo giờ thấp điểm**: mẫu chữ quảng cáo Facebook/Google bán kính quanh tiệm, đối tượng và ngân sách gợi ý theo ngày. Ngân sách quảng cáo chủ tự trả, không hứa kết quả.
- **Đo lường**: bài chờ duyệt/đã đăng 30 ngày, review đã trả lời, điểm sao trung bình hiện trên màn hình chủ, Tiền bị rò và bảng pilot trước/sau. Duyệt bài/trả lời review/tải banner đều ghi nhật ký.
