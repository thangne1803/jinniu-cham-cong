# JinNiu · Chấm công

Trang chấm công cho quán (máy tính bảng kiosk + màn quản lý).

- `index.html` — giao diện, chạy trên GitHub Pages
- `supabase/functions/cham-cong/index.ts` — máy chủ xử lý (Supabase Edge Function, project `jinniu-ops`)

Trang chỉ chứa địa chỉ máy chủ, không chứa khoá bí mật. Mọi xác thực (token máy kiosk, PIN nhân viên, PIN quản lý) nằm ở máy chủ.
