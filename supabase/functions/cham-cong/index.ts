// JinNiu — máy chủ chấm công. Mọi xác thực nằm ở đây (token máy kiosk, PIN nhân viên, PIN quản lý).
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

const db = createClient(Deno.env.get("SUPABASE_URL")!, secretKey(), {
  auth: { persistSession: false },
});

const TZ = "Asia/Ho_Chi_Minh";
const BUCKET = "punch-photos";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const localDate = (d: Date) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

// Ranh giới ngày theo giờ VN (UTC+7, không đổi giờ mùa hè)
const dayStartUtc = (ymd: string) => new Date(`${ymd}T00:00:00+07:00`).toISOString();
const nextDay = (ymd: string) => {
  const d = new Date(`${ymd}T00:00:00+07:00`);
  d.setUTCDate(d.getUTCDate() + 1);
  return localDate(d);
};

const isYmd = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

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
  if (error) throw new Error(error.message);
  return data as T;
}

async function deviceFromToken(token: unknown) {
  if (typeof token !== "string" || token.length < 20) return null;
  const rows = await rpc<{ id: string; branch_id: number; name: string }[]>("device_by_token", { p_token: token });
  return rows?.[0] ?? null;
}

// ---------- Kiosk ----------
async function kioskStaff(b: any) {
  const dev = await deviceFromToken(b.token);
  if (!dev) return json({ ok: false, error: "device" }, 401);
  const { data, error } = await db.from("employees")
    .select("id, full_name, role").eq("branch_id", dev.branch_id).eq("active", true).order("full_name");
  if (error) throw error;
  return json({ ok: true, device: dev.name, staff: data });
}

async function kioskPunch(b: any) {
  const photo = decodeJpeg(b.photo);
  if (!photo) return json({ ok: false, error: "photo" }, 400);
  if (typeof b.pin !== "string" || typeof b.employee_id !== "string") return json({ ok: false, error: "input" }, 400);

  const r = await rpc<any>("kiosk_punch", { p_token: b.token, p_employee: b.employee_id, p_pin: b.pin });
  if (!r?.ok) return json(r, 200);

  const day = localDate(new Date(r.at));
  const path = `${r.branch_id}/${day}/${r.punch_id}-${r.kind}.jpg`;
  const up = await db.storage.from(BUCKET).upload(path, photo, { contentType: "image/jpeg", upsert: false });
  let photoSaved = false;
  if (!up.error) {
    const { error } = await db.from("punches").update({ photo_path: path }).eq("id", r.punch_id);
    photoSaved = !error;
  }
  return json({ ok: true, kind: r.kind, at: r.at, name: r.name, minutes: r.minutes, photo: photoSaved });
}

// ---------- Quản lý ----------
async function requireManager(b: any) {
  const s = await rpc<string>("check_manager", { p_pin: typeof b.mpin === "string" ? b.mpin : "" });
  return s;
}

async function admin(action: string, b: any) {
  const auth = await requireManager(b);
  if (auth !== "ok") return json({ ok: false, error: auth }, 401);
  const branch = 1;

  switch (action) {
    case "admin.login":
      return json({ ok: true });

    case "admin.employees": {
      const { data, error } = await db.from("employees")
        .select("id, full_name, role, active, created_at").eq("branch_id", branch).order("active", { ascending: false }).order("full_name");
      if (error) throw error;
      return json({ ok: true, employees: data });
    }

    case "admin.addEmployee": {
      const id = await rpc<string>("add_employee", { p_branch: branch, p_name: String(b.name ?? ""), p_role: String(b.role ?? ""), p_pin: String(b.pin ?? "") });
      return json({ ok: true, id });
    }

    case "admin.setActive": {
      const { error } = await db.from("employees").update({ active: !!b.active }).eq("id", b.id).eq("branch_id", branch);
      if (error) throw error;
      return json({ ok: true });
    }

    case "admin.resetPin": {
      await rpc("reset_employee_pin", { p_id: b.id, p_pin: String(b.pin ?? "") });
      return json({ ok: true });
    }

    case "admin.registerDevice": {
      const name = String(b.name ?? "").trim() || "Máy chấm công";
      const token = await rpc<string>("register_device", { p_branch: branch, p_name: name.slice(0, 60) });
      return json({ ok: true, token });
    }

    case "admin.devices": {
      const { data, error } = await db.from("kiosk_devices")
        .select("id, name, active, created_at, last_seen").eq("branch_id", branch).order("created_at");
      if (error) throw error;
      return json({ ok: true, devices: data });
    }

    case "admin.revokeDevice": {
      const { error } = await db.from("kiosk_devices").update({ active: false }).eq("id", b.id);
      if (error) throw error;
      return json({ ok: true });
    }

    case "admin.feed": {
      const day = isYmd(b.date) ? b.date : localDate(new Date());
      const { data, error } = await db.from("punches")
        .select("id, kind, at, photo_path, voided, employee_id, employees(full_name)")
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
          id: p.id, kind: p.kind, at: p.at, voided: p.voided,
          name: p.employees?.full_name ?? "", photo: p.photo_path ? urls[p.photo_path] ?? null : null,
        })),
      });
    }

    case "admin.report": {
      if (!isYmd(b.from) || !isYmd(b.to)) return json({ ok: false, error: "input" }, 400);
      const rows = await rpc<any[]>("shift_report", { p_branch: branch, p_from: b.from, p_to: b.to });
      return json({ ok: true, shifts: rows });
    }

    case "admin.voidPunch": {
      const { error } = await db.from("punches").update({ voided: !!b.voided }).eq("id", b.id).eq("branch_id", branch);
      if (error) throw error;
      return json({ ok: true });
    }

    case "admin.changePin": {
      await rpc("set_manager_pin", { p_new: String(b.newPin ?? "") });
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
    const action = String(b?.action ?? "");
    if (action === "kiosk.staff") return await kioskStaff(b);
    if (action === "kiosk.punch") return await kioskPunch(b);
    if (action.startsWith("admin.")) return await admin(action, b);
    return json({ ok: false, error: "action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ ok: false, error: "server", message: String((e as Error)?.message ?? e) }, 500);
  }
});
