// JinNiu — máy chủ chấm công + bảng lương, nhiều quán.
// Mọi xác thực nằm ở đây: token máy kiosk, PIN nhân viên, PIN quản lý.
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function secretKey(): string {
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const k = JSON.parse(raw);
      if (k?.default) return k.default;
    } catch (_) { /* fall through */ }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
}

const db = createClient(Deno.env.get("SUPABASE_URL")!, secretKey(), { auth: { persistSession: false } });

const TZ = "Asia/Ho_Chi_Minh";
const BUCKET = "punch-photos";
const OFF_DAYS_PER_MONTH = 4; // 1 ngày nghỉ mỗi tuần

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

class UserError extends Error {}

const localDate = (d: Date) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const dayStartUtc = (ymd: string) => new Date(`${ymd}T00:00:00+07:00`).toISOString();
const nextDay = (ymd: string) => {
  const d = new Date(`${ymd}T00:00:00+07:00`);
  d.setUTCDate(d.getUTCDate() + 1);
  return localDate(d);
};
const isYmd = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isYm = (s: unknown): s is string => typeof s === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);

function money(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/,/g, ""));
  if (!Number.isFinite(n) || n < 0 || n > 1_000_000_000) throw new UserError("Số tiền không hợp lệ");
  return Math.round(n);
}

function decodeJpeg(dataUrl: unknown): Uint8Array | null {
  if (typeof dataUrl !== "string") return null;
  const m = dataUrl.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return null;
  const bin = atob(m[1]);
  if (bin.length > 1_000_000) return null;
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function rpc<T = unknown>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) {
    // Lỗi do quy tắc nghiệp vụ trong SQL (raise exception) thì trả nguyên câu cho người dùng
    if (error.code === "P0001") throw new UserError(error.message);
    throw new Error(error.message);
  }
  return data as T;
}

async function deviceFromToken(token: unknown) {
  if (typeof token !== "string" || token.length < 20) return null;
  const rows = await rpc<{ id: string; branch_id: number; name: string; branch_name: string }[]>("device_by_token", { p_token: token });
  return rows?.[0] ?? null;
}

// ---------- Kiosk ----------
async function touch(b: any) {
  if (typeof b.token === "string" && b.token.length >= 20) {
    await db.rpc("device_touch", { p_token: b.token, p_ip: b._ip, p_ua: b._ua });
  }
}

async function kioskStaff(b: any) {
  const dev = await deviceFromToken(b.token);
  if (!dev) return json({ ok: false, error: "device" }, 401);
  await touch(b);
  const { data, error } = await db.from("employees")
    .select("id, full_name, role, employment_type")
    .eq("branch_id", dev.branch_id).eq("active", true).is("deleted_at", null).order("full_name");
  if (error) throw error;
  return json({ ok: true, device: dev.name, branch: dev.branch_name, staff: data });
}

async function kioskPunch(b: any) {
  const photo = decodeJpeg(b.photo);
  if (!photo) return json({ ok: false, error: "photo" }, 400);
  if (typeof b.pin !== "string" || !isUuid(b.employee_id)) return json({ ok: false, error: "input" }, 400);

  const r = await rpc<any>("kiosk_punch", { p_token: b.token, p_employee: b.employee_id, p_pin: b.pin });
  await touch(b);
  if (!r?.ok) return json(r, 200);

  const path = `${r.branch_id}/${localDate(new Date(r.at))}/${r.punch_id}-${r.kind}.jpg`;
  const up = await db.storage.from(BUCKET).upload(path, photo, { contentType: "image/jpeg", upsert: false });
  let photoSaved = false;
  if (!up.error) {
    const { error } = await db.from("punches").update({ photo_path: path }).eq("id", r.punch_id);
    photoSaved = !error;
  }
  return json({ ok: true, kind: r.kind, at: r.at, name: r.name, minutes: r.minutes, photo: photoSaved });
}

async function kioskScheduleGet(b: any) {
  if (typeof b.pin !== "string" || !isUuid(b.employee_id)) return json({ ok: false, error: "input" }, 400);
  return json(await rpc<any>("kiosk_schedule_get", { p_token: b.token, p_employee: b.employee_id, p_pin: b.pin }));
}

async function kioskScheduleSave(b: any) {
  if (typeof b.pin !== "string" || !isUuid(b.employee_id) || !isYmd(b.week_start) || !Array.isArray(b.days)) {
    return json({ ok: false, error: "input", message: "Dữ liệu không hợp lệ" }, 400);
  }
  const days = b.days.slice(0, 7).map((d: any) => ({ date: String(d?.date ?? ""), start: Number(d?.start), end: Number(d?.end) }));
  return json(await rpc<any>("kiosk_schedule_save", {
    p_token: b.token, p_employee: b.employee_id, p_pin: b.pin, p_week: b.week_start, p_days: days,
  }));
}

// ---------- Quản lý ----------
const OT_RATE = 1.5;       // làm thêm ngày thường ≥ 150% (Điều 98 BLLĐ 2019)
const OFFDAY_RATE = 2.0;   // làm vào ngày nghỉ hằng tuần ≥ 200%
const NIGHT_EXTRA = 0.3;   // làm ban đêm 22:00–06:00 cộng thêm ≥ 30%
const OT_BLOCK = 15;       // tăng ca tính theo khối 15 phút
const DAY_MS = 86_400_000;

const vnMidnight = (ymd: string) => new Date(`${ymd}T00:00:00+07:00`).getTime();
const addDays = (ymd: string, n: number) => localDate(new Date(vnMidnight(ymd) + n * DAY_MS + 12 * 3_600_000));
const mondayOf = (ymd: string) => {
  const dow = new Date(vnMidnight(ymd) + 12 * 3_600_000).getUTCDay(); // 0 = CN
  return addDays(ymd, dow === 0 ? -6 : 1 - dow);
};

// Số phút của ca rơi vào khung 22:00–06:00 giờ VN
function nightMinutes(inIso: string, outIso: string) {
  const a = new Date(inIso).getTime(), b = new Date(outIso).getTime();
  let total = 0;
  for (let d = addDays(localDate(new Date(a)), -1); vnMidnight(d) <= b; d = addDays(d, 1)) {
    const s = vnMidnight(d) + 22 * 3_600_000, e = s + 8 * 3_600_000;
    total += Math.max(0, Math.min(b, e) - Math.max(a, s));
  }
  return Math.floor(total / 60_000);
}

async function branchOf(b: any): Promise<number> {
  const id = Number(b.branch_id);
  if (!Number.isInteger(id) || id <= 0) throw new UserError("Chưa chọn quán");
  const { data, error } = await db.from("branches").select("id").eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data) throw new UserError("Không tìm thấy quán");
  return id;
}

function daysInMonth(ym: string) {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

async function payroll(branch: number, ym: string, stdIn: unknown) {
  const dim = daysInMonth(ym);
  const from = `${ym}-01`, to = `${ym}-${String(dim).padStart(2, "0")}`;
  let std = Number(stdIn);
  if (!Number.isFinite(std) || std < 1 || std > 31) std = dim - OFF_DAYS_PER_MONTH;
  std = Math.round(std);

  const shifts = await rpc<any[]>("shift_report", { p_branch: branch, p_from: from, p_to: to });
  const { data: emps, error } = await db.from("employees")
    .select("id, full_name, role, employment_type, monthly_salary, hourly_rate, deleted_at")
    .eq("branch_id", branch);
  if (error) throw error;

  // Lịch ca các tuần chạm vào tháng này: để biết giờ kết thúc ca và ngày nghỉ đã đăng ký
  const { data: sched, error: se } = await db.from("schedules")
    .select("employee_id, week_start, work_date, end_min")
    .eq("branch_id", branch).gte("week_start", addDays(from, -6)).lte("week_start", to);
  if (se) throw se;
  const ftEnd = Number((await db.from("settings").select("value").eq("key", "ft_end_min").maybeSingle()).data?.value ?? 1260);
  const schedDay = new Map<string, number>();       // employee|date -> end_min
  const schedWeek = new Set<string>();               // employee|week_start đã đăng ký
  for (const s of sched ?? []) {
    schedDay.set(`${s.employee_id}|${s.work_date}`, s.end_min);
    schedWeek.add(`${s.employee_id}|${s.week_start}`);
  }

  const worked = new Set(shifts.map((s) => s.employee_id));
  const rows = (emps ?? [])
    .filter((e: any) => !e.deleted_at || worked.has(e.id))
    .map((e: any) => {
      const mine = shifts.filter((s) => s.employee_id === e.id);
      const done = mine.filter((s) => s.minutes != null);
      const minutes = done.reduce((a, s) => a + s.minutes, 0);
      const open = mine.length - done.length;
      let night = 0, ot = 0;
      const dayMin = new Map<string, number>(), dayOt = new Map<string, number>(), offMin = new Map<string, number>();
      for (const s of done) {
        night += nightMinutes(s.in_at, s.out_at);
        const key = `${e.id}|${s.work_date}`;
        if (e.employment_type === "full") {
          const isOff = schedWeek.has(`${e.id}|${mondayOf(s.work_date)}`) && !schedDay.has(key);
          if (isOff) { offMin.set(s.work_date, (offMin.get(s.work_date) ?? 0) + s.minutes); continue; }
          dayMin.set(s.work_date, (dayMin.get(s.work_date) ?? 0) + s.minutes);
          const endMs = vnMidnight(s.work_date) + (schedDay.get(key) ?? ftEnd) * 60_000;
          const extra = Math.floor((new Date(s.out_at).getTime() - endMs) / 60_000);
          if (extra > 0) {
            const blk = Math.floor(extra / OT_BLOCK) * OT_BLOCK;
            ot += blk; dayOt.set(s.work_date, (dayOt.get(s.work_date) ?? 0) + blk);
          }
        } else {
          dayMin.set(s.work_date, (dayMin.get(s.work_date) ?? 0) + s.minutes);
          if (s.minutes > 480) ot += s.minutes - 480; // part time quá 8 tiếng/ca
        }
      }
      // 1 công = 8 tiếng; ngày làm thiếu giờ tính theo tỷ lệ, tối đa 1 công/ngày (giờ tăng ca tính riêng)
      let cong = 0, offCong = 0;
      for (const [d, m] of dayMin) cong += Math.min(480, Math.max(0, m - (dayOt.get(d) ?? 0))) / 480;
      for (const m of offMin.values()) offCong += Math.min(480, m) / 480;
      cong = Math.round(cong * 100) / 100; offCong = Math.round(offCong * 100) / 100;

      let base: number | null = null, otPay = 0, nightPay = 0, offPay = 0;
      if (e.employment_type === "full" && e.monthly_salary != null) {
        const dayRate = e.monthly_salary / std, hourRate = dayRate / 8;
        base = dayRate * cong;
        offPay = dayRate * OFFDAY_RATE * offCong;
        otPay = hourRate * OT_RATE * ot / 60;
        nightPay = hourRate * NIGHT_EXTRA * night / 60;
      }
      if (e.employment_type === "part" && e.hourly_rate != null) {
        base = e.hourly_rate * minutes / 60;
        otPay = e.hourly_rate * (OT_RATE - 1) * ot / 60; // phần trả thêm cho giờ vượt 8 tiếng
        nightPay = e.hourly_rate * NIGHT_EXTRA * night / 60;
      }
      const pay = base == null ? null : Math.round(base + otPay + nightPay + offPay);
      return {
        id: e.id, name: e.full_name, role: e.role, type: e.employment_type, left: !!e.deleted_at,
        monthly_salary: e.monthly_salary, hourly_rate: e.hourly_rate,
        days: cong, days_worked: dayMin.size, off_days: offCong, shifts: done.length, minutes, open,
        ot_minutes: ot, night_minutes: night,
        base: base == null ? null : Math.round(base), ot_pay: Math.round(otPay), night_pay: Math.round(nightPay), off_pay: Math.round(offPay),
        pay,
      };
    })
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "full" ? -1 : 1));

  const total = rows.reduce((a, r) => a + (r.pay ?? 0), 0);
  return { ok: true, month: ym, std_days: std, days_in_month: dim, rows, total,
    rates: { ot: OT_RATE, offday: OFFDAY_RATE, night_extra: NIGHT_EXTRA, ot_block: OT_BLOCK } };
}

// ---------- Phân quyền ----------
type Role = "owner" | "accountant" | "manager";
type Acct = { id: string; name: string; role: Role; branch_id: number | null };
const ALL: Role[] = ["owner", "accountant", "manager"];
const OWNER: Role[] = ["owner"];
const OPS: Role[] = ["owner", "manager"];
const PAY: Role[] = ["owner", "accountant"];

// Thao tác không gắn với quán
const GLOBAL: Record<string, Role[]> = {
  "admin.me": ALL, "admin.logout": ALL, "admin.changeMyPin": ALL, "admin.branches": ALL,
  "admin.addBranch": OWNER, "admin.renameBranch": OWNER,
  "admin.accounts": OWNER, "admin.accountAdd": OWNER, "admin.accountUpdate": OWNER, "admin.accountPin": OWNER,
  "admin.audit": OWNER,
};
// Thao tác theo quán (Quản lý quán luôn bị khoá vào quán của mình)
const SCOPED: Record<string, Role[]> = {
  // Quản lý quán chỉ xem (Hôm nay, Lịch ca, Bảng giờ, danh sách nhân viên) và nhập giờ ra cho người quên chấm.
  "admin.employees": ALL, "admin.addEmployee": OWNER, "admin.updateEmployee": OWNER, "admin.setActive": OWNER,
  "admin.deleteEmployee": OWNER, "admin.resetPin": OWNER,
  "admin.registerDevice": OWNER, "admin.devices": OWNER, "admin.renameDevice": OWNER, "admin.revokeDevice": OWNER, "admin.deleteDevice": OWNER,
  "admin.feed": ALL, "admin.voidPunch": OWNER, "admin.report": ALL, "admin.manualOut": OPS,
  "admin.schedule": ALL, "admin.scheduleSet": OWNER,
  "admin.payroll": PAY, "admin.payrollLock": PAY, "admin.payrollUnlock": OWNER,
};

async function audit(a: Acct, branch: number | null, action: string, target: string | null, detail: unknown = null) {
  await db.from("audit_log").insert({ account_id: a.id, account_name: a.name, branch_id: branch, action, target, detail });
}

async function assertOpen(branch: number, ymd: string) {
  const { data } = await db.from("payroll_locks").select("month").eq("branch_id", branch).eq("month", ymd.slice(0, 7)).maybeSingle();
  if (data) throw new UserError(`Tháng ${ymd.slice(5, 7)}/${ymd.slice(0, 4)} đã chốt lương, không sửa được. Chủ phải mở khoá trước.`);
}

async function empName(id: string) {
  const { data } = await db.from("employees").select("full_name").eq("id", id).maybeSingle();
  return data?.full_name ?? id;
}

async function admin(action: string, b: any) {
  if (action === "admin.login") {
    const r = await rpc<any>("admin_login", { p_pin: typeof b.pin === "string" ? b.pin : "", p_ip: b._ip });
    return json(r, r.ok ? 200 : 401);
  }

  const rows = await rpc<Acct[]>("admin_session", { p_token: typeof b.session === "string" ? b.session : "" });
  const a = rows?.[0];
  if (!a) return json({ ok: false, error: "session" }, 401);

  // ----- Không gắn quán -----
  if (action in GLOBAL) {
    if (!GLOBAL[action].includes(a.role)) return json({ ok: false, error: "forbidden" }, 403);
    switch (action) {
      case "admin.me":
        return json({ ok: true, account: a });
      case "admin.logout":
        await rpc("admin_logout", { p_token: b.session });
        return json({ ok: true });
      case "admin.changeMyPin":
        await rpc("account_set_pin", { p_id: a.id, p_pin: String(b.pin ?? "") });
        await audit(a, a.branch_id, "change_my_pin", a.name);
        return json({ ok: true });
      case "admin.branches": {
        let q = db.from("branches").select("id, name, created_at").order("id");
        if (a.role === "manager") q = q.eq("id", a.branch_id!);
        const { data, error } = await q;
        if (error) throw error;
        const { data: emps } = await db.from("employees").select("branch_id").is("deleted_at", null).eq("active", true);
        const count: Record<number, number> = {};
        for (const e of emps ?? []) count[e.branch_id] = (count[e.branch_id] ?? 0) + 1;
        return json({ ok: true, branches: (data ?? []).map((x: any) => ({ ...x, staff: count[x.id] ?? 0 })) });
      }
      case "admin.addBranch": {
        const name = String(b.name ?? "").trim();
        if (name.length < 2 || name.length > 60) throw new UserError("Tên quán từ 2 đến 60 ký tự");
        const { data, error } = await db.from("branches").insert({ name }).select("id").single();
        if (error) throw new UserError(error.code === "23505" ? "Tên quán đã có" : error.message);
        await audit(a, data.id, "add_branch", name);
        return json({ ok: true, id: data.id });
      }
      case "admin.renameBranch": {
        const id = await branchOf(b);
        const name = String(b.name ?? "").trim();
        if (name.length < 2 || name.length > 60) throw new UserError("Tên quán từ 2 đến 60 ký tự");
        const { error } = await db.from("branches").update({ name }).eq("id", id);
        if (error) throw new UserError(error.code === "23505" ? "Tên quán đã có" : error.message);
        await audit(a, id, "rename_branch", name);
        return json({ ok: true });
      }
      case "admin.accounts": {
        const { data, error } = await db.from("admin_accounts")
          .select("id, name, role, branch_id, active, created_at, last_login").order("active", { ascending: false }).order("role").order("name");
        if (error) throw error;
        return json({ ok: true, accounts: data, me: a.id });
      }
      case "admin.accountAdd": {
        const role = String(b.role) as Role;
        const name = String(b.name ?? "").trim();
        if (name.length < 2 || name.length > 60) throw new UserError("Tên từ 2 đến 60 ký tự");
        const branch = role === "manager" ? await branchOf({ branch_id: b.for_branch }) : null;
        const id = await rpc<string>("account_create", { p_name: name, p_role: role, p_branch: branch, p_pin: String(b.pin ?? "") });
        await audit(a, branch, "account_add", name, { role, branch });
        return json({ ok: true, id });
      }
      case "admin.accountUpdate": {
        if (!isUuid(b.id)) throw new UserError("Thiếu tài khoản");
        const role = String(b.role) as Role;
        if (!ALL.includes(role)) throw new UserError("Vai trò không hợp lệ");
        const name = String(b.name ?? "").trim();
        if (name.length < 2 || name.length > 60) throw new UserError("Tên từ 2 đến 60 ký tự");
        const branch = role === "manager" ? await branchOf({ branch_id: b.for_branch }) : null;
        const active = b.active !== false;
        // Luôn phải còn ít nhất 1 Chủ đang hoạt động
        if (role !== "owner" || !active) {
          const { count } = await db.from("admin_accounts").select("id", { count: "exact", head: true })
            .eq("role", "owner").eq("active", true).neq("id", b.id);
          if (!count) throw new UserError("Phải còn ít nhất 1 tài khoản Chủ đang hoạt động");
        }
        const { error } = await db.from("admin_accounts").update({ name, role, branch_id: branch, active }).eq("id", b.id);
        if (error) throw error;
        if (!active) await db.from("admin_sessions").delete().eq("account_id", b.id);
        await audit(a, branch, "account_update", name, { role, branch, active });
        return json({ ok: true });
      }
      case "admin.accountPin": {
        if (!isUuid(b.id)) throw new UserError("Thiếu tài khoản");
        await rpc("account_set_pin", { p_id: b.id, p_pin: String(b.pin ?? "") });
        const { data } = await db.from("admin_accounts").select("name").eq("id", b.id).maybeSingle();
        await audit(a, null, "account_pin_reset", data?.name ?? b.id);
        return json({ ok: true });
      }
      case "admin.audit": {
        let q = db.from("audit_log").select("at, account_name, branch_id, action, target, detail").order("at", { ascending: false }).limit(300);
        if (Number(b.branch_id) > 0) q = q.eq("branch_id", Number(b.branch_id));
        const { data, error } = await q;
        if (error) throw error;
        return json({ ok: true, entries: data });
      }
    }
  }

  // ----- Theo quán -----
  if (!(action in SCOPED)) return json({ ok: false, error: "action" }, 400);
  if (!SCOPED[action].includes(a.role)) return json({ ok: false, error: "forbidden" }, 403);
  const branch = a.role === "manager" ? a.branch_id! : await branchOf(b);
  const isMgr = a.role === "manager";

  switch (action) {
    case "admin.employees": {
      const cols = isMgr ? "id, full_name, role, active, employment_type, created_at"
        : "id, full_name, role, active, employment_type, monthly_salary, hourly_rate, created_at";
      const { data, error } = await db.from("employees").select(cols)
        .eq("branch_id", branch).is("deleted_at", null).order("active", { ascending: false }).order("full_name");
      if (error) throw error;
      return json({ ok: true, employees: data });
    }

    case "admin.addEmployee": {
      const type = b.type === "part" ? "part" : "full";
      const name = String(b.name ?? "");
      const id = await rpc<string>("add_employee", {
        p_branch: branch, p_name: name, p_role: String(b.role ?? ""), p_pin: String(b.pin ?? ""), p_type: type,
        p_salary: !isMgr && type === "full" ? money(b.salary) : null, p_rate: !isMgr && type === "part" ? money(b.rate) : null,
      });
      await audit(a, branch, "employee_add", name.trim(), { type, salary: isMgr ? null : money(type === "full" ? b.salary : b.rate) });
      return json({ ok: true, id });
    }

    case "admin.updateEmployee": {
      if (!isUuid(b.id)) throw new UserError("Thiếu nhân viên");
      const name = String(b.name ?? "").trim();
      if (name.length < 2 || name.length > 80) throw new UserError("Họ tên từ 2 đến 80 ký tự");
      const { data: before } = await db.from("employees").select("full_name, role, employment_type, monthly_salary, hourly_rate")
        .eq("id", b.id).eq("branch_id", branch).is("deleted_at", null).maybeSingle();
      if (!before) throw new UserError("Không tìm thấy nhân viên");
      const patch: Record<string, unknown> = { full_name: name, role: String(b.role ?? "").trim() || null };
      if (!isMgr) {
        const type = b.type === "part" ? "part" : "full";
        patch.employment_type = type;
        patch.monthly_salary = type === "full" ? money(b.salary) : null;
        patch.hourly_rate = type === "part" ? money(b.rate) : null;
      }
      const { error } = await db.from("employees").update(patch).eq("id", b.id).eq("branch_id", branch);
      if (error) throw error;
      await audit(a, branch, "employee_update", name, { before, after: patch });
      return json({ ok: true });
    }

    case "admin.setActive": {
      if (!isUuid(b.id)) throw new UserError("Thiếu nhân viên");
      const { error } = await db.from("employees").update({ active: !!b.active }).eq("id", b.id).eq("branch_id", branch);
      if (error) throw error;
      await audit(a, branch, b.active ? "employee_resume" : "employee_pause", await empName(b.id));
      return json({ ok: true });
    }

    case "admin.deleteEmployee": {
      if (!isUuid(b.id)) throw new UserError("Thiếu nhân viên");
      const name = await empName(b.id);
      const result = await rpc<string>("delete_employee", { p_branch: branch, p_id: b.id });
      await audit(a, branch, "employee_delete", name, { result });
      return json({ ok: true, result });
    }

    case "admin.resetPin": {
      if (!isUuid(b.id)) throw new UserError("Thiếu nhân viên");
      const { data } = await db.from("employees").select("id, full_name").eq("id", b.id).eq("branch_id", branch).maybeSingle();
      if (!data) throw new UserError("Không tìm thấy nhân viên");
      await rpc("reset_employee_pin", { p_id: b.id, p_pin: String(b.pin ?? "") });
      await audit(a, branch, "employee_pin_reset", data.full_name);
      return json({ ok: true });
    }

    case "admin.registerDevice": {
      const name = String(b.name ?? "").trim() || "Máy chấm công";
      const token = await rpc<string>("register_device", { p_branch: branch, p_name: name.slice(0, 60), p_ip: b._ip, p_ua: b._ua });
      await audit(a, branch, "device_register", name, { ip: b._ip });
      return json({ ok: true, token });
    }

    case "admin.devices": {
      const { data, error } = await db.from("kiosk_devices")
        .select("id, name, active, created_at, last_seen, reg_ip, reg_ua, last_ip, last_ua").eq("branch_id", branch).is("deleted_at", null).order("created_at");
      if (error) throw error;
      return json({ ok: true, devices: data });
    }

    case "admin.renameDevice": {
      const name = String(b.name ?? "").trim();
      if (name.length < 2 || name.length > 60) throw new UserError("Tên máy từ 2 đến 60 ký tự");
      const { error } = await db.from("kiosk_devices").update({ name }).eq("id", b.id).eq("branch_id", branch);
      if (error) throw error;
      await audit(a, branch, "device_rename", name);
      return json({ ok: true });
    }

    case "admin.revokeDevice": {
      const { data } = await db.from("kiosk_devices").update({ active: false }).eq("id", b.id).eq("branch_id", branch).select("name").maybeSingle();
      await audit(a, branch, "device_revoke", data?.name ?? String(b.id));
      return json({ ok: true });
    }

    case "admin.deleteDevice": {
      if (!isUuid(b.id)) throw new UserError("Thiếu máy");
      const { data } = await db.from("kiosk_devices").select("name").eq("id", b.id).eq("branch_id", branch).maybeSingle();
      const result = await rpc<string>("delete_device", { p_branch: branch, p_id: b.id });
      await audit(a, branch, "device_delete", data?.name ?? String(b.id), { result });
      return json({ ok: true, result });
    }

    case "admin.feed": {
      const day = isYmd(b.date) ? b.date : localDate(new Date());
      const { data, error } = await db.from("punches")
        .select("id, kind, at, photo_path, voided, manual, employee_id, employees(full_name)")
        .eq("branch_id", branch).gte("at", dayStartUtc(day)).lt("at", dayStartUtc(nextDay(day)))
        .order("at", { ascending: false });
      if (error) throw error;
      const paths = (data ?? []).map((p: any) => p.photo_path).filter(Boolean);
      const urls: Record<string, string> = {};
      if (paths.length) {
        const s = await db.storage.from(BUCKET).createSignedUrls(paths, 3600);
        for (const x of s.data ?? []) if (x.path && x.signedUrl) urls[x.path] = x.signedUrl;
      }
      return json({
        ok: true, date: day,
        punches: (data ?? []).map((p: any) => ({
          id: p.id, kind: p.kind, at: p.at, voided: p.voided, manual: p.manual,
          name: p.employees?.full_name ?? "", photo: p.photo_path ? urls[p.photo_path] ?? null : null,
        })),
      });
    }

    case "admin.voidPunch": {
      const { data: p } = await db.from("punches").select("id, at, kind, employees(full_name)").eq("id", b.id).eq("branch_id", branch).maybeSingle();
      if (!p) throw new UserError("Không tìm thấy lượt chấm");
      await assertOpen(branch, localDate(new Date(p.at)));
      const { error } = await db.from("punches").update({ voided: !!b.voided }).eq("id", b.id).eq("branch_id", branch);
      if (error) throw error;
      await audit(a, branch, b.voided ? "punch_void" : "punch_restore", (p as any).employees?.full_name ?? "", { at: p.at, kind: p.kind });
      return json({ ok: true });
    }

    case "admin.report": {
      if (!isYmd(b.from) || !isYmd(b.to)) throw new UserError("Chọn khoảng ngày");
      const r = await rpc<any[]>("shift_report", { p_branch: branch, p_from: b.from, p_to: b.to });
      return json({ ok: true, shifts: r });
    }

    case "admin.manualOut": {
      const inId = Number(b.in_punch);
      const at = new Date(String(b.at ?? ""));
      if (!Number.isInteger(inId) || isNaN(at.getTime())) throw new UserError("Thiếu giờ ra");
      const { data: p } = await db.from("punches").select("at, employees(full_name)").eq("id", inId).eq("branch_id", branch).maybeSingle();
      if (!p) throw new UserError("Không tìm thấy lượt vào ca");
      await assertOpen(branch, localDate(new Date(p.at)));
      const id = await rpc<number>("manual_out", { p_branch: branch, p_in_punch: inId, p_at: at.toISOString() });
      await audit(a, branch, "manual_out", (p as any).employees?.full_name ?? "", { in_at: p.at, out_at: at.toISOString() });
      return json({ ok: true, id });
    }

    case "admin.schedule": {
      const { data: tw } = await db.rpc("_target_week");
      const target = tw?.[0];
      const week = isYmd(b.week_start) ? mondayOf(b.week_start) : target.week_start;
      const { data: emps, error } = await db.from("employees")
        .select("id, full_name, role, employment_type").eq("branch_id", branch).eq("active", true).is("deleted_at", null)
        .order("employment_type").order("full_name");
      if (error) throw error;
      const { data: rs, error: e2 } = await db.from("schedules")
        .select("employee_id, work_date, start_min, end_min, set_by").eq("branch_id", branch).eq("week_start", week);
      if (e2) throw e2;
      return json({
        ok: true, week_start: week, target_week: target.week_start, deadline: target.deadline,
        employees: (emps ?? []).map((e: any) => ({
          id: e.id, name: e.full_name, role: e.role, type: e.employment_type,
          days: (rs ?? []).filter((r: any) => r.employee_id === e.id)
            .map((r: any) => ({ date: r.work_date, start: r.start_min, end: r.end_min, by: r.set_by })),
        })),
      });
    }

    case "admin.scheduleSet": {
      if (!isUuid(b.employee_id) || !isYmd(b.date)) throw new UserError("Thiếu nhân viên hoặc ngày");
      const { data: emp } = await db.from("employees").select("id, full_name").eq("id", b.employee_id).eq("branch_id", branch).maybeSingle();
      if (!emp) throw new UserError("Không tìm thấy nhân viên");
      await assertOpen(branch, b.date);
      if (b.off) {
        const { error } = await db.from("schedules").delete().eq("employee_id", b.employee_id).eq("work_date", b.date);
        if (error) throw error;
        await audit(a, branch, "schedule_off", emp.full_name, { date: b.date });
        return json({ ok: true });
      }
      const s = Number(b.start), e = Number(b.end);
      if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e > 1440 || e <= s) throw new UserError("Giờ ca không hợp lệ");
      const { error } = await db.from("schedules").upsert({
        employee_id: b.employee_id, branch_id: branch, week_start: mondayOf(b.date), work_date: b.date,
        start_min: s, end_min: e, set_by: "manager", updated_at: new Date().toISOString(),
      });
      if (error) throw error;
      await audit(a, branch, "schedule_set", emp.full_name, { date: b.date, start: s, end: e });
      return json({ ok: true });
    }

    case "admin.payroll": {
      if (!isYm(b.month)) throw new UserError("Chọn tháng");
      const { data: lk } = await db.from("payroll_locks").select("locked_at, locked_by_name, snapshot").eq("branch_id", branch).eq("month", b.month).maybeSingle();
      if (lk) return json({ ...lk.snapshot, locked: { at: lk.locked_at, by: lk.locked_by_name } });
      return json({ ...(await payroll(branch, b.month, b.std_days)), locked: null });
    }

    case "admin.payrollLock": {
      if (!isYm(b.month)) throw new UserError("Chọn tháng");
      const snap = await payroll(branch, b.month, b.std_days);
      const { error } = await db.from("payroll_locks").insert({ branch_id: branch, month: b.month, locked_by: a.id, locked_by_name: a.name, snapshot: snap });
      if (error) throw new UserError(error.code === "23505" ? "Tháng này đã chốt rồi" : error.message);
      await audit(a, branch, "payroll_lock", b.month, { total: snap.total, std_days: snap.std_days });
      return json({ ok: true });
    }

    case "admin.payrollUnlock": {
      if (!isYm(b.month)) throw new UserError("Chọn tháng");
      const { error } = await db.from("payroll_locks").delete().eq("branch_id", branch).eq("month", b.month);
      if (error) throw error;
      await audit(a, branch, "payroll_unlock", b.month);
      return json({ ok: true });
    }
  }
  return json({ ok: false, error: "action" }, 400);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, error: "method" }, 405);
  try {
    const b = await req.json();
    const h = req.headers;
    b._ip = (h.get("x-forwarded-for") ?? "").split(",")[0].trim() || h.get("cf-connecting-ip") || h.get("x-real-ip") || "";
    b._ua = h.get("user-agent") ?? "";
    const action = String(b?.action ?? "");
    if (action === "kiosk.staff") return await kioskStaff(b);
    if (action === "kiosk.punch") return await kioskPunch(b);
    if (action === "kiosk.scheduleGet") return await kioskScheduleGet(b);
    if (action === "kiosk.scheduleSave") return await kioskScheduleSave(b);
    if (action.startsWith("admin.")) return await admin(action, b);
    return json({ ok: false, error: "action" }, 400);
  } catch (e) {
    if (e instanceof UserError) return json({ ok: false, error: "input", message: e.message }, 400);
    console.error(e);
    return json({ ok: false, error: "server", message: String((e as Error)?.message ?? e) }, 500);
  }
});
