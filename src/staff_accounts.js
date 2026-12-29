// Identidad institucional, cambio de contraseña y trazabilidad de emisiones.
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { q, pool } from "./db.js";
import { requireAuth, requireRole } from "./security.js";

export const STAFF_TITLES = ["", "Lic.", "Ing.", "Mtro.", "Mtra.", "Dr.", "Dra.", "C.P.", "T.S.U.", "L.C.", "Arq.", "L.A.", "L.A.E."];
export const isStaffRole = role => ["ADMIN","CAJERO","PROVEEDOR"].includes(role);

export function staffProfile(body, role) {
  if (!isStaffRole(role)) return { name: null, title: null };
  const name = typeof body.staff_full_name === "string" ? body.staff_full_name.trim().replace(/\s+/gu," ") : "";
  const title = typeof body.staff_title === "string" ? body.staff_title.trim() : "";
  if (!name || name.length > 120 || /[\p{C}<>]/u.test(name) || !STAFF_TITLES.includes(title)) return null;
  return { name, title: title || null };
}

export function staffIdentity(user) {
  const name = String(user?.staff_full_name || "").trim();
  const title = String(user?.staff_title || "").trim();
  const departments = { ADMIN: "Coordinación General de Graduaciones", CAJERO: "Coordinación de Finanzas", PROVEEDOR: "Proveedor autorizado" };
  return {
    name: name ? [title,name].filter(Boolean).join(" ") : "",
    department: departments[user?.role] || "Sin área institucional",
    username: String(user?.username || ""),
    id: user?.id || null
  };
}
export const validNewPassword = password => typeof password === "string" && password.trim().length >= 12 && Buffer.byteLength(password,"utf8") <= 72;
export const staffFormToken = req => req.session.staffFormToken ||= crypto.randomBytes(32).toString("hex");
export function checkStaffForm(req,res,next) {
  if (!req.session.staffFormToken || typeof req.body.staff_csrf !== "string" || req.body.staff_csrf !== req.session.staffFormToken) return res.status(403).send("Formulario vencido. Vuelve a abrir la página.");
  return next();
}

export async function prepareStaffAccounts() {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL lock_timeout='10s'");
    await c.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS staff_full_name TEXT,
        ADD COLUMN IF NOT EXISTS staff_title TEXT,
        ADD COLUMN IF NOT EXISTS auth_version INTEGER NOT NULL DEFAULT 0;
      DO $migration$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='users'::regclass AND attname='must_change_password' AND NOT attisdropped) THEN
          ALTER TABLE users ADD COLUMN must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
          UPDATE users SET must_change_password=TRUE WHERE role IN ('CAJERO','PROVEEDOR');
        END IF;
      END; $migration$;
      CREATE TABLE IF NOT EXISTS itcc_history_issues (
        code TEXT PRIMARY KEY, history_folio TEXT NOT NULL,
        student_id INTEGER NOT NULL, student_name TEXT NOT NULL,
        campus_id INTEGER, campus_name TEXT NOT NULL,
        actor_user_id INTEGER, actor_username TEXT, actor_name TEXT NOT NULL,
        actor_department TEXT NOT NULL, generated_at TIMESTAMPTZ NOT NULL,
        total_due NUMERIC NOT NULL, total_paid NUMERIC NOT NULL, balance NUMERIC NOT NULL,
        sha256 TEXT NOT NULL, pdf_bytes BYTEA NOT NULL
      );
      CREATE INDEX IF NOT EXISTS itcc_history_issues_folio ON itcc_history_issues(history_folio,generated_at DESC);
    `);
    await c.query("COMMIT");
  } catch (err) {
    await c.query("ROLLBACK").catch(()=>{});
    throw err;
  } finally { c.release(); }
}

export async function registerHistoryIssue(data, bytes, query=q) {
  await query(`INSERT INTO itcc_history_issues(code,history_folio,student_id,student_name,campus_id,campus_name,actor_user_id,actor_username,actor_name,actor_department,generated_at,total_due,total_paid,balance,sha256,pdf_bytes)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`, [
    data.code,data.folio,data.student.id,data.student.full_name,data.student.campus_id,data.student.campus_name || "Sin campus",
    data.actor.id,data.actor.username || null,data.actor.name,data.actor.department,data.generatedAt,
    data.totals.total_due,data.totals.total_paid,data.totals.balance,
    crypto.createHash("sha256").update(bytes).digest("hex"),bytes
  ]);
}
/* Únicamente el usuario autenticado cambia su propia contraseña; no puede editar su identidad. */
export function registerStaffAccounts(app) {
  const form = (req,res,error=null) => {
    res.setHeader("Cache-Control","private, no-store");
    return res.render("account_password", { mandatory: req.session.user.must_change_password === true, token:staffFormToken(req), username:req.session.user.username, returnPath:req.session.user.role==="PROVEEDOR"?"/provider/verify":req.session.user.role==="CAJERO"&&req.session.user.permissions?.create_payments?"/cash/open":req.session.user.role==="CAJERO"&&["view_finances","view_payments","view_payment_history","download_payment_history"].some(k=>req.session.user.permissions?.[k])?"/finance/collect":"/", error });
  };
  app.get("/account/password", requireAuth, requireRole("ADMIN","CAJERO","PROVEEDOR"), (req,res)=>form(req,res));
  app.post("/account/password",requireAuth,requireRole("ADMIN","CAJERO","PROVEEDOR"),checkStaffForm,async(req,res)=>{
    try {
      const {current_password,new_password,confirm_password}=req.body;
      if (typeof current_password!=="string" || Buffer.byteLength(current_password,"utf8")>72 || !validNewPassword(new_password) || new_password!==confirm_password) return form(req,res,"Usa una nueva contraseña de al menos 12 caracteres y confirma que coincida (máximo 72 bytes).");
      const user=req.session.user;
      const old=(await q("SELECT password_hash,auth_version FROM users WHERE id=$1 AND active=true",[user.id])).rows[0];
      if (!old || Number(old.auth_version)!==Number(user.auth_version) || !(await bcrypt.compare(current_password,old.password_hash))) return form(req,res,"La contraseña actual no es correcta o tu sesión cambió.");
      if (await bcrypt.compare(new_password,old.password_hash)) return form(req,res,"La nueva contraseña debe ser diferente a la anterior.");
      const hash=await bcrypt.hash(new_password,12);
      const c=await pool.connect();
      try{
        await c.query("BEGIN");
        const changed=await c.query("UPDATE users SET password_hash=$1,must_change_password=FALSE,auth_version=auth_version+1 WHERE id=$2 AND active=true AND auth_version=$3 AND password_hash=$4 RETURNING id",[hash,user.id,old.auth_version,old.password_hash]);
        if(!changed.rows.length){await c.query("ROLLBACK");return res.status(409).send("La cuenta cambió. Inicia sesión de nuevo.");}
        await c.query("INSERT INTO audit_log(actor_user_id,action,entity,entity_id,details) VALUES($1,'CHANGE_OWN_PASSWORD','USER',$1,$2)",[user.id,{initial:user.must_change_password===true}]);
        await c.query("COMMIT");
      }catch(e){await c.query("ROLLBACK").catch(()=>{});throw e;}finally{c.release();}
      // Obliga a iniciar sesión con la nueva contraseña e invalida todas las sesiones anteriores.
      return req.session.destroy(()=>res.redirect("/login?changed=1"));
    }catch(err){console.error("Error cambiando contraseña:",err.message);return form(req,res,"No se pudo cambiar la contraseña. Intenta nuevamente.");}
  });
}
