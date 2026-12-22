# TiệmNail CRM — bản demo tạm trên Vercel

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


Bản này chỉ để xem và bấm thử qua link công khai. **Không dùng cho tiệm thật:**

- Dữ liệu SQLite nằm trong thư mục tạm của Vercel, có thể mất/reset bất cứ lúc nào khi hàm khởi động lại.
- Bộ máy nhắc hẹn chạy mỗi phút không chạy nền trên Vercel; tin xác nhận/nhắc vẫn được xếp khi đặt lịch hoặc khi bấm "Chạy nhắc hẹn ngay".
- Tài khoản demo: `owner@lotus.example` / `Demo1234!` (dữ liệu mẫu tự tạo lại sau mỗi lần reset).

Deploy: import thư mục này vào Vercel, framework preset "Other", không cần build command, root directory là thư mục chứa `vercel.json`.
Bản chạy thật cho tiệm dùng gói Docker/VPS v1.1.

Deploy tu dong: moi lan push len nhanh main, Vercel tu deploy ban moi.

Bản v0.6: tab Nhân viên (chủ tạo/khóa tài khoản lễ tân, thợ; đặt lại mật khẩu), tab Báo cáo 7/30 ngày, tab Nhật ký thao tác, tab Tài khoản để đổi mật khẩu, tìm khách, lọc lịch theo ngày. Quên mật khẩu: bản demo chưa có SMTP nên chủ đặt lại giúp trong tab Nhân viên hoặc tạo mã đặt lại đưa nhân viên nhập ở màn hình đăng nhập; lên VPS cấu hình SMTP mới gửi mã qua email. Gói chạy thật: tiemnail-crm-backend-v0.6.tar.gz.

Ban v0.8: man hinh chu toi uu cho chu tiem (so lieu hom nay, viec can xu ly, nut nhanh tren dien thoai).

Bản v1.0: đặt lịch online cho khách tại /book/lotus-nail-spa (tiếng Anh, chọn dịch vụ/thợ/giờ trống thật) + giờ làm việc thợ (ca tuần, ngày nghỉ, ngoài ca không chia turn/đặt lịch). Chủ copy link, bật/tắt và khai ca trong tab Đặt lịch online. Gói chạy thật: tiemnail-crm-backend-v1.0.tar.gz.

## v1.2 — Module Marketing
Tab Marketing (chủ/lễ tân): lịch đăng bài Facebook/Instagram/Google mẫu tiếng Anh theo giờ thấp điểm + dịp lễ Mỹ (thêm Tết theo lựa chọn), chủ duyệt 1 chạm rồi copy đăng tay (chưa tự đăng qua API mạng xã hội); 9 mẫu banner PNG 1080×1080 sửa chữ/màu, tự điền tên tiệm + QR đặt lịch; hộp thư review soạn sẵn câu trả lời tiếng Anh theo số sao, review xấu được cảnh báo, luật sạch không review giả/lọc review; ý tưởng quảng cáo giờ thấp điểm kèm ngân sách gợi ý (chủ tự trả ngân sách quảng cáo). Số bài đã đăng/review đã trả lời/điểm sao trung bình hiện trên màn hình chủ + pilot.
