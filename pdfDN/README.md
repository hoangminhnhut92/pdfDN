# PDF DN

Ứng dụng xử lý PDF trực tiếp trên trình duyệt (nhập, kéo thả đổi chỗ, xem full kèm thumbnail + mũi tên lên/xuống, chuyển ảnh PNG, xóa trang, tách PDF, ghép PDF, xuất file).

## Cấu trúc file lẻ (GitHub Pages)
- `index.html`: giao diện chính
- `styles.css`: CSS tối ưu (hỗ trợ sáng/tối qua `localStorage` khóa `pdfdn-theme`)
- `app.js`: logic xử lý PDF/PNG, kéo thả 60fps, dọn bộ nhớ phiên làm việc
- `pdf-dn-final.html`: bản 1 file HTML duy nhất gộp sẵn CSS + JS

## Lưu ý bộ nhớ
- `localStorage` chỉ lưu `pdfdn-theme`.
- Toàn bộ file/ảnh chỉ nằm trong RAM phiên làm việc và được dọn khi đóng/rời trang (`pagehide`, `pdf.destroy()`, giải phóng canvas khi đóng viewer).
