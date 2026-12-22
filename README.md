# TiệmNail CRM — bản demo tạm trên Vercel

Bản này chỉ để xem và bấm thử qua link công khai. **Không dùng cho tiệm thật:**

- Dữ liệu SQLite nằm trong thư mục tạm của Vercel, có thể mất/reset bất cứ lúc nào khi hàm khởi động lại.
- Bộ máy nhắc hẹn chạy mỗi phút không chạy nền trên Vercel; tin xác nhận/nhắc vẫn được xếp khi đặt lịch hoặc khi bấm "Chạy nhắc hẹn ngay".
- Tài khoản demo: `owner@lotus.example` / `Demo1234!` (dữ liệu mẫu tự tạo lại sau mỗi lần reset).

Deploy: import thư mục này vào Vercel, framework preset "Other", không cần build command, root directory là thư mục chứa `vercel.json`.
Bản chạy thật cho tiệm dùng gói Docker/VPS v0.5.

Deploy tu dong: moi lan push len nhanh main, Vercel tu deploy ban moi.
