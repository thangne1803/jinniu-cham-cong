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

async function admin(action: string, b: any) {
  const auth = await rpc<string>("check_manager", { p_pin: typeof b.mpin === "string" ? b.mpin : "" });
  if (auth !== "ok") return json({ ok: false, error: auth }, 401);

  // Thao tác không gắn với quán
  switch (action) {
    case "admin.login":
      return json({ ok: true });
    case "admin.changePin":
      await rpc("set_manager_pin", { p_new: String(b.newPin ?? "") });
      return json({ ok: true });
    case "admin.branches": {
      const { data, error } = await db.from("branches").select("id, name, created_at").order("id");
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
      return json({ ok: true, id: data.id });
    }
    case "admin.renameBranch": {
      const id = await branchOf(b);
      const name = String(b.name ?? "").trim();
      if (name.length < 2 || name.length > 60) throw new UserError("Tên quán từ 2 đến 60 ký tự");
      const { error } = await db.from("branches").update({ name }).eq("id", id);
      if (error) throw new UserError(error.code === "23505" ? "Tên quán đã có" : error.message);
      return json({ ok: true });
    }
  }

  // Thao tác theo quán
  const branch = await branchOf(b);
  switch (action) {
    case "admin.employees": {
      const { data, error } = await db.from("employees")
        .select("id, full_name, role, active, employment_type, monthly_salary, hourly_rate, created_at")
        .eq("branch_id", branch).is("deleted_at", null)
        .order("active", { ascending: false }).order("full_name");
      if (error) throw error;
      return json({ ok: true, employees: data });
    }

    case "admin.addEmployee": {
      const type = b.type === "part" ? "part" : "full";
      const id = await rpc<string>("add_employee", {
        p_branch: branch, p_name: String(b.name ?? ""), p_role: String(b.role ?? ""), p_pin: String(b.pin ?? ""),
        p_type: type, p_salary: type === "full" ? money(b.salary) : null, p_rate: type === "part" ? money(b.rate) : null,
      });
      return json({ ok: true, id });
    }

    case "admin.updateEmployee": {
      if (!isUuid(b.id)) throw new UserError("Thiếu nhân viên");
      const type = b.type === "part" ? "part" : "full";
      const name = String(b.name ?? "").trim();
      if (name.length < 2 || name.length > 80) throw new UserError("Họ tên từ 2 đến 80 ký tự");
      const { error } = await db.from("employees").update({
        full_name: name, role: String(b.role ?? "").trim() || null, employment_type: type,
        monthly_salary: type === "full" ? money(b.salary) : null,
        hourly_rate: type === "part" ? money(b.rate) : null,
      }).eq("id", b.id).eq("branch_id", branch).is("deleted_at", null);
      if (error) throw error;
      return json({ ok: true });
    }

    case "admin.setActive": {
      if (!isUuid(b.id)) throw new UserError("Thiếu nhân viên");
      const { error } = await db.from("employees").update({ active: !!b.active }).eq("id", b.id).eq("branch_id", branch);
      if (error) throw error;
      return json({ ok: true });
    }

    case "admin.deleteEmployee": {
      if (!isUuid(b.id)) throw new UserError("Thiếu nhân viên");
      const result = await rpc<string>("delete_employee", { p_branch: branch, p_id: b.id });
      return json({ ok: true, result });
    }

    case "admin.resetPin": {
      if (!isUuid(b.id)) throw new UserError("Thiếu nhân viên");
      const { data } = await db.from("employees").select("id").eq("id", b.id).eq("branch_id", branch).maybeSingle();
      if (!data) throw new UserError("Không tìm thấy nhân viên");
      await rpc("reset_employee_pin", { p_id: b.id, p_pin: String(b.pin ?? "") });
      return json({ ok: true });
    }

    case "admin.registerDevice": {
      const name = String(b.name ?? "").trim() || "Máy chấm công";
      const token = await rpc<string>("register_device", { p_branch: branch, p_name: name.slice(0, 60), p_ip: b._ip, p_ua: b._ua });
      return json({ ok: true, token });
    }

    case "admin.devices": {
      const { data, error } = await db.from("kiosk_devices")
        .select("id, name, active, created_at, last_seen, reg_ip, reg_ua, last_ip, last_ua").eq("branch_id", branch).order("created_at");
      if (error) throw error;
      return json({ ok: true, devices: data });
    }

    case "admin.renameDevice": {
      const name = String(b.name ?? "").trim();
      if (name.length < 2 || name.length > 60) throw new UserError("Tên máy từ 2 đến 60 ký tự");
      const { error } = await db.from("kiosk_devices").update({ name }).eq("id", b.id).eq("branch_id", branch);
      if (error) throw error;
      return json({ ok: true });
    }

    case "admin.revokeDevice": {
      const { error } = await db.from("kiosk_devices").update({ active: false }).eq("id", b.id).eq("branch_id", branch);
      if (error) throw error;
      return json({ ok: true });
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

    case "admin.report": {
      if (!isYmd(b.from) || !isYmd(b.to)) throw new UserError("Chọn khoảng ngày");
      const rows = await rpc<any[]>("shift_report", { p_branch: branch, p_from: b.from, p_to: b.to });
      return json({ ok: true, shifts: rows });
    }

    case "admin.payroll": {
      if (!isYm(b.month)) throw new UserError("Chọn tháng");
      return json(await payroll(branch, b.month, b.std_days));
    }

    case "admin.schedule": {
      const { data: tw } = await db.rpc("_target_week");
      const target = tw?.[0];
      const week = isYmd(b.week_start) ? mondayOf(b.week_start) : target.week_start;
      const { data: emps, error } = await db.from("employees")
        .select("id, full_name, role, employment_type").eq("branch_id", branch).eq("active", true).is("deleted_at", null)
        .order("employment_type").order("full_name");
      if (error) throw error;
      const { data: rows, error: e2 } = await db.from("schedules")
        .select("employee_id, work_date, start_min, end_min, set_by").eq("branch_id", branch).eq("week_start", week);
      if (e2) throw e2;
      return json({
        ok: true, week_start: week, target_week: target.week_start, deadline: target.deadline,
        employees: (emps ?? []).map((e: any) => ({
          id: e.id, name: e.full_name, role: e.role, type: e.employment_type,
          days: (rows ?? []).filter((r: any) => r.employee_id === e.id)
            .map((r: any) => ({ date: r.work_date, start: r.start_min, end: r.end_min, by: r.set_by })),
        })),
      });
    }

    case "admin.scheduleSet": {
      if (!isUuid(b.employee_id) || !isYmd(b.date)) throw new UserError("Thiếu nhân viên hoặc ngày");
      const { data: emp } = await db.from("employees").select("id").eq("id", b.employee_id).eq("branch_id", branch).maybeSingle();
      if (!emp) throw new UserError("Không tìm thấy nhân viên");
      if (b.off) {
        const { error } = await db.from("schedules").delete().eq("employee_id", b.employee_id).eq("work_date", b.date);
        if (error) throw error;
        return json({ ok: true });
      }
      const s = Number(b.start), e = Number(b.end);
      if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e > 1440 || e <= s) throw new UserError("Giờ ca không hợp lệ");
      const { error } = await db.from("schedules").upsert({
        employee_id: b.employee_id, branch_id: branch, week_start: mondayOf(b.date), work_date: b.date,
        start_min: s, end_min: e, set_by: "manager", updated_at: new Date().toISOString(),
      });
      if (error) throw error;
      return json({ ok: true });
    }

    case "admin.manualOut": {
      const inId = Number(b.in_punch);
      const at = new Date(String(b.at ?? ""));
      if (!Number.isInteger(inId) || isNaN(at.getTime())) throw new UserError("Thiếu giờ ra");
      const id = await rpc<number>("manual_out", { p_branch: branch, p_in_punch: inId, p_at: at.toISOString() });
      return json({ ok: true, id });
    }

    case "admin.voidPunch": {
      const { error } = await db.from("punches").update({ voided: !!b.voided }).eq("id", b.id).eq("branch_id", branch);
      if (error) throw error;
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
