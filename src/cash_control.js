// ITCC 3.3 - Caja de Administración General, actas, Excel y anulación controlada de pruebas.
// Abonos y ventas de boletos extra en registros separados.
import crypto from "node:crypto";
import PDFDocument from "pdfkit";
import ExcelJS from "exceljs";
import multer from "multer";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pool, q } from "./db.js";
import { requireAuth, requireRole, hasPermission } from "./security.js";
import { getTariffQuote, lockTariffs, makeVerification, archiveVerification } from "./finance_center.js";
import { staffIdentity } from "./staff_accounts.js";
import {prepareSupervision,startSupervisionWorker,registerSupervision} from "./supervision.js";

let ready = false;
const methods = ["Efectivo", "Transferencia", "Tarjeta"];
const labels = ["efectivo", "transfer", "tarjeta"];
const folio = (prefix,id) => prefix + "-" + String(id).padStart(8,"0");
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const money = n => Number(n || 0).toLocaleString("es-MX",{style:"currency",currency:"MXN"});
const time = v => v ? new Intl.DateTimeFormat("es-MX",{dateStyle:"short",timeStyle:"medium",timeZone:"America/Matamoros"}).format(new Date(v)) : "—";
const admin = u => u?.role === "ADMIN";
// Ámbito reservado de la caja general. No es un campus del catálogo ni del alumno.
// La clave de caja sigue siendo (owner_user_id, campus_id): cada ADMIN tiene su propia caja.
const GENERAL_SCOPE = 0;
const GENERAL_NAME = "Caja de Administración General";
const boxScope = (u,studentCampus) => admin(u) ? GENERAL_SCOPE : Number(studentCampus);
const allowed = (u,c) => admin(u) || (Number(c)>0 && (u.campuses || []).map(Number).includes(Number(c)));
const isCashier = u => admin(u) || (u?.role === "CAJERO" && hasPermission(u,"create_payments"));
function requireStaffName(u) {
  const identity=staffIdentity(u);
  if(!identity.name)fail(409,"Administración General debe registrar tu nombre completo en Ajustes > Usuarios antes de emitir documentos o registrar operaciones.");
  return identity;
}
const historicalName=(name,username)=>name || (username ? "Usuario: "+username+" (nombre no registrado en origen)" : "No registrado en origen");
// Responsable del cobro: jamás se obtiene del usuario que consulta o imprime.
export function paymentResponsibility(r){
  const saved=String(r.owner_staff_label||"").trim();
  const archived=String(r.retained_staff_label||"").trim();
  const current=String(r.current_staff_label||"").trim();
  const account=String(r.owner_name||r.retained_username||r.current_username||"").trim();
  const campus=r.origin_campus_name||r.campus_name||"";
  const currentMatches=!account||account===r.current_username;
  const dept=r.owner_staff_department||r.retained_staff_department||(currentMatches?r.current_staff_department:"")||"";
  if(saved)return {name:saved,department:dept,campus,note:"",account,source:"Nombre guardado al cobrar",identified:true};
  if(archived)return {name:archived,department:dept,campus,note:"",account,source:r.retained_source==="ADMIN_CONFIRMED"?"Identidad histórica confirmada por Administración General":r.retained_source==="CAPTURED"?"Nombre guardado al cobrar":"Nombre recuperado y conservado de la cuenta original",identified:true};
  if(current&&currentMatches)return {name:current,department:dept,campus,note:"",account,source:"Nombre del perfil de la cuenta original",identified:true};
  const uid=r.retained_user_id||r.owner_user_id;
  return {name:account?"Usuario: "+account:uid?"Cuenta ID "+uid:"Responsable sin registro",department:dept,campus,note:"",account,source:"Solo se conserva la cuenta original; falta nombre completo",identified:false};
}
const currentIdentityColumns=`
  u.username AS current_username,
  CASE WHEN NULLIF(BTRIM(u.staff_full_name),'') IS NOT NULL THEN CONCAT_WS(' ',NULLIF(BTRIM(u.staff_title),''),BTRIM(u.staff_full_name)) END AS current_staff_label,
  CASE u.role WHEN 'ADMIN' THEN 'Coordinación General de Graduaciones' WHEN 'CAJERO' THEN 'Coordinación de Finanzas' ELSE NULL END AS current_staff_department,
  a.owner_user_id AS retained_user_id,a.owner_username AS retained_username,a.staff_label AS retained_staff_label,a.staff_department AS retained_staff_department,a.identity_source AS retained_source`;

// Mismo origen para el historial PDF, Control escolar y Mis pagos.
export async function listStudentPayments(studentId,query=q,confirmedOnly=false){
  const {rows}=await query(`SELECT p.*, COALESCE(m.owner_user_id,a.owner_user_id,p.created_by) AS owner_user_id,
    COALESCE(m.owner_name,a.owner_username,u.username) AS owner_name,m.owner_staff_label,m.owner_staff_department,m.campus_name AS origin_campus_name,
    ${currentIdentityColumns}
    FROM payments p LEFT JOIN itcc_cash_movements m ON m.payment_id=p.id
    LEFT JOIN itcc_payment_responsibles a ON a.kind='PG' AND a.origin_id=p.id
    LEFT JOIN users u ON u.id=COALESCE(m.owner_user_id,a.owner_user_id,p.created_by)
    WHERE p.student_id=$1 ${confirmedOnly?"AND p.status='CONFIRMED'":""}
    ORDER BY p.created_at ${confirmedOnly?"ASC":"DESC"},p.id ${confirmedOnly?"ASC":"DESC"}`,[studentId]);
  return rows.map(r=>({...r,responsible:paymentResponsibility(r)}));
}
class UserError extends Error { constructor(status,message){ super(message); this.status=status; } }
function fail(status,message){ throw new UserError(status,message); }
function id(v) {
  const n=Number(v);
  if (!Number.isSafeInteger(n) || n<=0 || n>2147483647) fail(400,"Identificador no válido.");
  return n;
}
function amount(v, zero=false){
  const str=String(v ?? "").trim();
  if(!/^\d{1,8}(\.\d{1,2})?$/.test(str)) fail(400,"Monto no válido. Utiliza hasta dos decimales.");
  const [whole,frac=""]=str.split(".");
  const cents=Number(whole)*100+Number(frac.padEnd(2,"0"));
  if(!zero && cents<=0) fail(400,"El importe debe ser mayor a cero.");
  return (cents/100).toFixed(2);
}
const cents = v => Math.round(Number(v||0)*100);
const balanceLabel = v => cents(v)<0 ? "Saldo a favor" : "Saldo pendiente";
const balanceAmount = v => money(Math.abs(Number(v||0)));
const logoPath = fileURLToPath(new URL("./public/images/logo-itcc.png",import.meta.url));
function uuid(v){
  if(!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(String(v||""))) fail(400,"Formulario vencido. Abre una pantalla nueva.");
  return String(v);
}
export function cashCsrf(req){
  if(!req.session.cashCsrf) req.session.cashCsrf=crypto.randomBytes(32).toString("hex");
  return req.session.cashCsrf;
}
function checkCsrf(req){
  if(!req.session.cashCsrf || typeof req.body.cash_csrf!=="string" || req.body.cash_csrf!==req.session.cashCsrf) fail(403,"Formulario vencido. Vuelve a abrir la pantalla.");
}
const csrfInput=req=> '<input type="hidden" name="cash_csrf" value="'+esc(cashCsrf(req))+'">';
const keyInput=()=> '<input type="hidden" name="request_key" value="'+crypto.randomUUID()+'">';
async function tx(fn){
  const c=await pool.connect();
  try{
    await c.query("BEGIN");
    await c.query("SET LOCAL lock_timeout = '5s'");
    await c.query("SET LOCAL statement_timeout = '30s'");
    const r=await fn(c);
    await c.query("COMMIT");
    return r;
  }catch(e){ await c.query("ROLLBACK").catch(()=>{}); throw e; }
  finally{ c.release(); }
}
async function log(c,u,action,entity,entityId,details){
  await c.query("INSERT INTO audit_log(actor_user_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5)",[u.id,action,entity,entityId,details]);
}
async function lockBox(c,userId,campusId){
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended('itcc-cash:' || $1::text || ':' || $2::text, 0))",[userId,campusId]);
}

// Lectura usada por la pantalla de abonos, sin sustituir la verificación transaccional.
export async function findOpenCashBox(userId,campusId){
  if(!ready) return null;
  // Usar el rol persistido, no un ámbito elegido por el navegador.
  return (await q("SELECT b.id,b.campus_id,b.campus_name FROM itcc_cash_boxes b JOIN users u ON u.id=b.owner_user_id WHERE u.id=$1 AND u.active=true AND u.role IN ('ADMIN','CAJERO') AND b.campus_id=CASE WHEN u.role='ADMIN' THEN 0 ELSE $2::integer END AND b.closed_at IS NULL AND b.manual_opened_at IS NOT NULL AND b.test_voided_at IS NULL",[userId,campusId])).rows[0] || null;
}

export async function prepareCashControl(){
  await tx(async c => {
    await c.query(`
      ALTER TABLE payments ADD COLUMN IF NOT EXISTS itcc_request_key TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS itcc_payment_request_unique ON payments(itcc_request_key);
      CREATE TABLE IF NOT EXISTS itcc_cash_boxes (
        id SERIAL PRIMARY KEY,
        owner_user_id INTEGER NOT NULL, owner_name TEXT NOT NULL,
        campus_id INTEGER NOT NULL, campus_name TEXT NOT NULL,
        opened_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
        closed_at TIMESTAMPTZ, closed_by INTEGER, closed_by_name TEXT
      );
      ALTER TABLE itcc_cash_boxes ADD COLUMN IF NOT EXISTS manual_opened_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS owner_staff_label TEXT, ADD COLUMN IF NOT EXISTS owner_staff_department TEXT,
        ADD COLUMN IF NOT EXISTS closed_staff_label TEXT;
      ALTER TABLE itcc_cash_boxes ADD COLUMN IF NOT EXISTS test_voided_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS test_voided_by INTEGER,
        ADD COLUMN IF NOT EXISTS test_voided_by_name TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS itcc_one_open_box ON itcc_cash_boxes(owner_user_id,campus_id) WHERE closed_at IS NULL;
      CREATE TABLE IF NOT EXISTS itcc_cash_movements (
        payment_id INTEGER PRIMARY KEY, box_id INTEGER NOT NULL REFERENCES itcc_cash_boxes(id),
        student_id INTEGER NOT NULL, student_name TEXT NOT NULL,
        campus_id INTEGER NOT NULL, campus_name TEXT NOT NULL,
        owner_user_id INTEGER NOT NULL, owner_name TEXT NOT NULL,
        amount NUMERIC(14,2) NOT NULL CHECK(amount>0),
        method TEXT NOT NULL CHECK(method IN ('Efectivo','Transferencia','Tarjeta')),
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
        request_key TEXT UNIQUE,
        total_paid_after NUMERIC(14,2), balance_after NUMERIC(14,2)
      );
      ALTER TABLE itcc_cash_movements ADD COLUMN IF NOT EXISTS total_paid_after NUMERIC(14,2), ADD COLUMN IF NOT EXISTS balance_after NUMERIC(14,2),
        ADD COLUMN IF NOT EXISTS owner_staff_label TEXT, ADD COLUMN IF NOT EXISTS owner_staff_department TEXT;
      CREATE TABLE IF NOT EXISTS itcc_cash_receipt_files (
        payment_id INTEGER PRIMARY KEY REFERENCES itcc_cash_movements(payment_id),
        pdf_bytes BYTEA NOT NULL, sha256 TEXT NOT NULL,
        generated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS itcc_cash_movements_box ON itcc_cash_movements(box_id,payment_id);
      ALTER TABLE extra_ticket_sales ADD COLUMN IF NOT EXISTS itcc_request_key TEXT, ADD COLUMN IF NOT EXISTS itcc_payment_method TEXT;
      ALTER TABLE graduation_tickets ADD COLUMN IF NOT EXISTS itcc_extra_sale_id INTEGER,
        ADD COLUMN IF NOT EXISTS itcc_test_voided_at TIMESTAMPTZ;
      CREATE UNIQUE INDEX IF NOT EXISTS itcc_extra_request_unique ON extra_ticket_sales(itcc_request_key);
      CREATE INDEX IF NOT EXISTS itcc_tickets_sale ON graduation_tickets(itcc_extra_sale_id);
      CREATE TABLE IF NOT EXISTS itcc_cash_extra_movements (
        sale_id INTEGER PRIMARY KEY, box_id INTEGER NOT NULL REFERENCES itcc_cash_boxes(id),
        student_id INTEGER NOT NULL, student_name TEXT NOT NULL,
        campus_id INTEGER NOT NULL, campus_name TEXT NOT NULL,
        owner_user_id INTEGER NOT NULL, owner_name TEXT NOT NULL,
        quantity INTEGER NOT NULL CHECK(quantity>0), unit_price NUMERIC(14,2) NOT NULL CHECK(unit_price>0),
        amount NUMERIC(14,2) NOT NULL CHECK(amount>0), method TEXT NOT NULL CHECK(method IN ('Efectivo','Transferencia','Tarjeta')),
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), request_key TEXT UNIQUE
      );
      ALTER TABLE itcc_cash_extra_movements ADD COLUMN IF NOT EXISTS owner_staff_label TEXT, ADD COLUMN IF NOT EXISTS owner_staff_department TEXT;
      CREATE INDEX IF NOT EXISTS itcc_cash_extra_box ON itcc_cash_extra_movements(box_id,sale_id);
      CREATE TABLE IF NOT EXISTS itcc_cash_extra_receipts (
        sale_id INTEGER PRIMARY KEY REFERENCES itcc_cash_extra_movements(sale_id),
        pdf_bytes BYTEA NOT NULL, sha256 TEXT NOT NULL, generated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
      );
      -- Identidad histórica independiente de la cuenta de acceso. No cambia saldos ni cortes.
      CREATE TABLE IF NOT EXISTS itcc_payment_responsibles (
        kind TEXT NOT NULL CHECK(kind IN ('PG','BE')), origin_id INTEGER NOT NULL,
        owner_user_id INTEGER, owner_username TEXT, staff_label TEXT, staff_department TEXT,
        identity_source TEXT NOT NULL, captured_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY(kind,origin_id)
      );
      CREATE INDEX IF NOT EXISTS itcc_payment_responsibles_owner ON itcc_payment_responsibles(owner_user_id);
      WITH originals AS (
        SELECT 'PG'::text AS kind,p.id AS origin_id,COALESCE(m.owner_user_id,p.created_by) AS uid,m.owner_name,m.owner_staff_label,m.owner_staff_department
        FROM payments p LEFT JOIN itcc_cash_movements m ON m.payment_id=p.id
        UNION ALL
        SELECT 'BE',e.id,COALESCE(m.owner_user_id,e.created_by),m.owner_name,m.owner_staff_label,m.owner_staff_department
        FROM extra_ticket_sales e LEFT JOIN itcc_cash_extra_movements m ON m.sale_id=e.id
      ), identities AS (
        SELECT o.*,u.username AS current_username,
          CASE WHEN NULLIF(BTRIM(u.staff_full_name),'') IS NOT NULL AND (o.owner_name IS NULL OR o.owner_name=u.username)
            THEN CONCAT_WS(' ',NULLIF(BTRIM(u.staff_title),''),BTRIM(u.staff_full_name)) END AS profile_label,
          CASE WHEN o.owner_name IS NULL OR o.owner_name=u.username THEN
            CASE u.role WHEN 'ADMIN' THEN 'Coordinación General de Graduaciones' WHEN 'CAJERO' THEN 'Coordinación de Finanzas' ELSE NULL END END AS profile_department
        FROM originals o LEFT JOIN users u ON u.id=o.uid
      )
      INSERT INTO itcc_payment_responsibles(kind,origin_id,owner_user_id,owner_username,staff_label,staff_department,identity_source)
        SELECT kind,origin_id,uid,COALESCE(owner_name,current_username),COALESCE(NULLIF(owner_staff_label,''),profile_label),
          COALESCE(NULLIF(owner_staff_department,''),profile_department),
          CASE WHEN NULLIF(owner_staff_label,'') IS NOT NULL THEN 'CAPTURED' WHEN profile_label IS NOT NULL THEN 'PROFILE_RECOVERED' ELSE 'ACCOUNT_ONLY' END
        FROM identities WHERE uid IS NOT NULL OR owner_name IS NOT NULL OR owner_staff_label IS NOT NULL
      ON CONFLICT(kind,origin_id) DO UPDATE SET
        staff_label=COALESCE(itcc_payment_responsibles.staff_label,EXCLUDED.staff_label),
        staff_department=COALESCE(itcc_payment_responsibles.staff_department,EXCLUDED.staff_department),
        identity_source=CASE WHEN itcc_payment_responsibles.staff_label IS NULL AND EXCLUDED.staff_label IS NOT NULL THEN EXCLUDED.identity_source ELSE itcc_payment_responsibles.identity_source END
      WHERE itcc_payment_responsibles.owner_user_id IS NOT DISTINCT FROM EXCLUDED.owner_user_id
        AND itcc_payment_responsibles.owner_username IS NOT DISTINCT FROM EXCLUDED.owner_username
        AND (itcc_payment_responsibles.staff_label IS NULL OR itcc_payment_responsibles.staff_department IS NULL);
      -- Al completar un perfil antiguo, conserva el nombre para cada cobro previo.
      -- Una identidad ya guardada nunca se reemplaza al editar o desactivar la cuenta.
      CREATE OR REPLACE FUNCTION itcc_keep_responsible_profile() RETURNS TRIGGER AS $identity$
      DECLARE profile_name TEXT; profile_department TEXT; profile_username TEXT; profile_id INTEGER; profile_role TEXT;
      BEGIN
        IF TG_OP='DELETE' OR TG_WHEN='BEFORE' THEN
          profile_id:=OLD.id; profile_username:=OLD.username; profile_role:=OLD.role::text;
          IF NULLIF(BTRIM(OLD.staff_full_name),'') IS NOT NULL THEN profile_name:=CONCAT_WS(' ',NULLIF(BTRIM(OLD.staff_title),''),BTRIM(OLD.staff_full_name)); END IF;
        ELSE
          profile_id:=NEW.id; profile_username:=NEW.username; profile_role:=NEW.role::text;
          IF NULLIF(BTRIM(NEW.staff_full_name),'') IS NOT NULL THEN profile_name:=CONCAT_WS(' ',NULLIF(BTRIM(NEW.staff_title),''),BTRIM(NEW.staff_full_name)); END IF;
        END IF;
        profile_department:=CASE profile_role WHEN 'ADMIN' THEN 'Coordinación General de Graduaciones' WHEN 'CAJERO' THEN 'Coordinación de Finanzas' ELSE NULL END;
        IF profile_name IS NOT NULL OR profile_department IS NOT NULL THEN
          UPDATE itcc_payment_responsibles SET staff_label=COALESCE(staff_label,profile_name),
            staff_department=COALESCE(staff_department,profile_department),
            identity_source=CASE WHEN staff_label IS NULL AND profile_name IS NOT NULL THEN 'PROFILE_RECOVERED' ELSE identity_source END
          WHERE owner_user_id=profile_id AND owner_username=profile_username
            AND (staff_label IS NULL OR staff_department IS NULL);
        END IF;
        IF TG_OP='DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
      END; $identity$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS itcc_preserve_responsible_before ON users;
      CREATE TRIGGER itcc_preserve_responsible_before BEFORE UPDATE OF username,role,staff_full_name,staff_title OR DELETE ON users FOR EACH ROW EXECUTE FUNCTION itcc_keep_responsible_profile();
      DROP TRIGGER IF EXISTS itcc_preserve_responsible_after ON users;
      CREATE TRIGGER itcc_preserve_responsible_after AFTER UPDATE OF username,role,staff_full_name,staff_title ON users FOR EACH ROW EXECUTE FUNCTION itcc_keep_responsible_profile();
      ALTER TABLE itcc_cash_receipt_files ADD COLUMN IF NOT EXISTS receipt_format SMALLINT NOT NULL DEFAULT 1;
      ALTER TABLE itcc_cash_extra_receipts ADD COLUMN IF NOT EXISTS receipt_format SMALLINT NOT NULL DEFAULT 1;
      CREATE SEQUENCE IF NOT EXISTS itcc_receipt_reissue_seq;
      CREATE SEQUENCE IF NOT EXISTS itcc_history_issue_seq;
      CREATE TABLE IF NOT EXISTS itcc_receipt_reissues (
        code TEXT PRIMARY KEY, fingerprint TEXT UNIQUE NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('PG','BE')),
        origin_id INTEGER NOT NULL, student_id INTEGER NOT NULL, student_name TEXT NOT NULL,
        campus_name TEXT NOT NULL, amount NUMERIC(14,2) NOT NULL, status_at_issue TEXT NOT NULL,
        receiver_name TEXT NOT NULL, receiver_department TEXT, receiver_note TEXT, receiver_user_id INTEGER,
        actor_name TEXT NOT NULL, actor_department TEXT NOT NULL, actor_username TEXT, actor_user_id INTEGER,
        generated_at TIMESTAMPTZ NOT NULL, pdf_bytes BYTEA NOT NULL, sha256 TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS itcc_receipt_reissues_origin ON itcc_receipt_reissues(kind,origin_id,generated_at DESC);
      CREATE TABLE IF NOT EXISTS itcc_cash_receipt_links (
        token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('PG','BE')), origin_id INTEGER NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS itcc_cash_links_expiry ON itcc_cash_receipt_links(expires_at);
      CREATE TABLE IF NOT EXISTS itcc_cash_handover (
        id SERIAL PRIMARY KEY, box_id INTEGER NOT NULL REFERENCES itcc_cash_boxes(id),
        efectivo NUMERIC(14,2) NOT NULL CHECK(efectivo>=0),
        transfer NUMERIC(14,2) NOT NULL CHECK(transfer>=0),
        tarjeta NUMERIC(14,2) NOT NULL CHECK(tarjeta>=0),
        receiver_id INTEGER NOT NULL, receiver_name TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '', request_key TEXT UNIQUE NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
      );
      ALTER TABLE itcc_cash_handover ADD COLUMN IF NOT EXISTS receiver_staff_label TEXT;
      ALTER TABLE itcc_cash_handover ADD COLUMN IF NOT EXISTS evidence_bytes BYTEA,
        ADD COLUMN IF NOT EXISTS evidence_type TEXT, ADD COLUMN IF NOT EXISTS evidence_sha256 TEXT;
      CREATE INDEX IF NOT EXISTS itcc_handover_box ON itcc_cash_handover(box_id);
      CREATE TABLE IF NOT EXISTS itcc_cash_payment_events (
        id BIGSERIAL PRIMARY KEY, payment_id INTEGER NOT NULL,
        event_type TEXT NOT NULL, previous_status TEXT, new_status TEXT,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS itcc_cash_events_payment ON itcc_cash_payment_events(payment_id);
      CREATE OR REPLACE FUNCTION itcc_capture_cash_payment() RETURNS TRIGGER AS $cash$
      DECLARE
        sid INTEGER; sname TEXT; cname TEXT; uname TEXT; slabel TEXT; sdept TEXT; bid INTEGER; box_scope INTEGER; st_method TEXT;
      BEGIN
        IF NEW.status IS DISTINCT FROM 'CONFIRMED' THEN RETURN NEW; END IF;
        SELECT s.campus_id,s.full_name,COALESCE(c.name,'Campus '||s.campus_id::text)
          INTO sid,sname,cname FROM students s LEFT JOIN campuses c ON c.id=s.campus_id WHERE s.id=NEW.student_id;
        SELECT username,
          CASE WHEN NULLIF(BTRIM(staff_full_name),'') IS NOT NULL THEN CONCAT_WS(' ',NULLIF(BTRIM(staff_title),''),BTRIM(staff_full_name)) END,
          CASE role WHEN 'ADMIN' THEN 'Coordinación General de Graduaciones' WHEN 'CAJERO' THEN 'Coordinación de Finanzas' ELSE 'Sin área institucional' END
          ,CASE WHEN role='ADMIN' THEN 0 ELSE sid END
          INTO uname,slabel,sdept,box_scope FROM users WHERE id=NEW.created_by AND active=true AND role IN ('ADMIN','CAJERO') AND must_change_password=false;
        IF slabel IS NULL THEN RAISE EXCEPTION 'ITCC: responsable institucional sin nombre registrado o acceso pendiente'; END IF;
        IF sid IS NULL OR sname IS NULL OR uname IS NULL THEN RAISE EXCEPTION 'ITCC: pago sin alumno, campus o cajero'; END IF;
        st_method := CASE lower(trim(COALESCE(NEW.method,'Efectivo')))
          WHEN 'efectivo' THEN 'Efectivo' WHEN 'transferencia' THEN 'Transferencia' WHEN 'tarjeta' THEN 'Tarjeta' ELSE NULL END;
        IF st_method IS NULL THEN RAISE EXCEPTION 'ITCC: metodo de pago no reconocido'; END IF;
        PERFORM pg_advisory_xact_lock(hashtextextended('itcc-cash:'||NEW.created_by::text||':'||box_scope::text,0));
        SELECT id INTO bid FROM itcc_cash_boxes WHERE owner_user_id=NEW.created_by AND campus_id=box_scope AND closed_at IS NULL AND manual_opened_at IS NOT NULL AND test_voided_at IS NULL;
        IF bid IS NULL THEN RAISE EXCEPTION 'ITCC: abre caja manualmente antes de registrar un pago'; END IF;
        INSERT INTO itcc_cash_movements(payment_id,box_id,student_id,student_name,campus_id,campus_name,owner_user_id,owner_name,amount,method,request_key,owner_staff_label,owner_staff_department)
          VALUES(NEW.id,bid,NEW.student_id,sname,sid,cname,NEW.created_by,uname,NEW.amount,st_method,NEW.itcc_request_key,slabel,sdept);
        RETURN NEW;
      END; $cash$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS itcc_capture_payment ON payments;
      CREATE TRIGGER itcc_capture_payment AFTER INSERT ON payments FOR EACH ROW EXECUTE FUNCTION itcc_capture_cash_payment();
      CREATE OR REPLACE FUNCTION itcc_capture_cash_extra() RETURNS TRIGGER AS $cash$
      DECLARE sid INTEGER; sname TEXT; cname TEXT; uname TEXT; slabel TEXT; sdept TEXT; bid INTEGER; box_scope INTEGER;
      BEGIN
        IF NEW.payment_status IS DISTINCT FROM 'PAID' THEN RETURN NEW; END IF;
        SELECT s.campus_id,s.full_name,COALESCE(c.name,'Campus '||s.campus_id::text)
          INTO sid,sname,cname FROM students s LEFT JOIN campuses c ON c.id=s.campus_id WHERE s.id=NEW.student_id;
        SELECT username,
          CASE WHEN NULLIF(BTRIM(staff_full_name),'') IS NOT NULL THEN CONCAT_WS(' ',NULLIF(BTRIM(staff_title),''),BTRIM(staff_full_name)) END,
          CASE role WHEN 'ADMIN' THEN 'Coordinación General de Graduaciones' WHEN 'CAJERO' THEN 'Coordinación de Finanzas' ELSE 'Sin área institucional' END
          ,CASE WHEN role='ADMIN' THEN 0 ELSE sid END
          INTO uname,slabel,sdept,box_scope FROM users WHERE id=NEW.created_by AND active=true AND role IN ('ADMIN','CAJERO') AND must_change_password=false;
        IF slabel IS NULL THEN RAISE EXCEPTION 'ITCC: responsable institucional sin nombre registrado o acceso pendiente'; END IF;
        IF sid IS NULL OR sname IS NULL OR uname IS NULL OR NEW.itcc_payment_method IS NULL THEN RAISE EXCEPTION 'ITCC: venta extra sin datos de caja'; END IF;
        PERFORM pg_advisory_xact_lock(hashtextextended('itcc-cash:'||NEW.created_by::text||':'||box_scope::text,0));
        SELECT id INTO bid FROM itcc_cash_boxes WHERE owner_user_id=NEW.created_by AND campus_id=box_scope AND closed_at IS NULL AND manual_opened_at IS NOT NULL AND test_voided_at IS NULL;
        IF bid IS NULL THEN RAISE EXCEPTION 'ITCC: abre caja antes de vender boletos extra'; END IF;
        INSERT INTO itcc_cash_extra_movements(sale_id,box_id,student_id,student_name,campus_id,campus_name,owner_user_id,owner_name,quantity,unit_price,amount,method,request_key,owner_staff_label,owner_staff_department)
          VALUES(NEW.id,bid,NEW.student_id,sname,sid,cname,NEW.created_by,uname,NEW.quantity,NEW.unit_price,NEW.total_amount,NEW.itcc_payment_method,NEW.itcc_request_key,slabel,sdept);
        RETURN NEW;
      END; $cash$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS itcc_capture_extra ON extra_ticket_sales;
      CREATE TRIGGER itcc_capture_extra AFTER INSERT ON extra_ticket_sales FOR EACH ROW EXECUTE FUNCTION itcc_capture_cash_extra();
      CREATE OR REPLACE FUNCTION itcc_log_cash_payment_event() RETURNS TRIGGER AS $cash$
      BEGIN
        IF EXISTS(SELECT 1 FROM itcc_cash_movements WHERE payment_id=OLD.id) THEN
          IF TG_OP='DELETE' THEN
            INSERT INTO itcc_cash_payment_events(payment_id,event_type,previous_status,new_status) VALUES(OLD.id,'DELETE',OLD.status::text,NULL);
          ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
            INSERT INTO itcc_cash_payment_events(payment_id,event_type,previous_status,new_status) VALUES(OLD.id,'STATUS',OLD.status::text,NEW.status::text);
          END IF;
        END IF;
        IF TG_OP='DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
      END; $cash$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS itcc_log_payment_event ON payments;
      CREATE TRIGGER itcc_log_payment_event AFTER UPDATE OF status OR DELETE ON payments FOR EACH ROW EXECUTE FUNCTION itcc_log_cash_payment_event();
    `);
  });
  ready=true;
  try { await prepareSupervision(); startSupervisionWorker(); console.log("ITCC v3.4: supervisión y cola de avisos preparadas."); } catch(e) { console.error("ITCC: supervisión no preparada; revisa logs antes de activar avisos.",e.code||e.message); }
  console.log("ITCC v2.2: control de caja, reportes y anulación revisada de boletos de prueba preparados.");
}
function safe(fn){
  return async (req,res)=>{
    try{
      res.set("Cache-Control","no-store");
      if(!ready) fail(503,"Control de caja no disponible. Contacta al administrador antes de cobrar.");
      await fn(req,res);
    }catch(e){
      if(!(e instanceof UserError)) console.error("ITCC control de caja:",e);
      if(res.headersSent){res.destroy();return;}
      res.status(e.status || 500).type("text/plain").send((e instanceof UserError||e.publicMessage)?(e.publicMessage||e.message):"No se pudo completar la operación. Verifica el estado en el sistema antes de volver a intentar.");
    }
  };
}
export const registerPayment = safe(async (req,res)=>{
  checkCsrf(req);
  const u=req.session.user;
  if(!isCashier(u)) fail(403,"No autorizado.");
  requireStaffName(u);
  const studentId=id(req.body.student_id);
  const paid=amount(req.body.amount);
  const method=String(req.body.method||"Efectivo");
  if(!methods.includes(method)) fail(400,"Método de pago no válido.");
  const note=String(req.body.note||"").trim();
  if(note.length>1000) fail(400,"La nota es demasiado larga.");
  const key=uuid(req.body.request_key);
  const paymentId=await tx(async c=>{
    // El mismo formulario no puede generar dos pagos, aun con solicitudes simultáneas.
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended('itcc-payment:'||$1,0))",[key]);
    const previous=(await c.query("SELECT * FROM itcc_cash_movements WHERE request_key=$1",[key])).rows[0];
    if(previous){
      if(Number(previous.owner_user_id)!==Number(u.id) || Number(previous.student_id)!==studentId || cents(previous.amount)!==cents(paid) || previous.method!==method || !allowed(u,previous.campus_id)) fail(409,"El formulario ya fue utilizado. Abre uno nuevo.");
      return previous.payment_id;
    }
    const s=(await c.query("SELECT * FROM students WHERE id=$1 FOR UPDATE",[studentId])).rows[0];
    if(!s) fail(404,"Alumno no encontrado.");
    if(!allowed(u,s.campus_id)) fail(403,"Campus no autorizado.");
    if(s.billing_active!==true || s.graduation_active===false || s.graduation_status==="REFUNDED" || !s.package_id) fail(409,"El alumno no tiene una cobranza de graduación activa.");
    // Bloqueo compartido por apertura, cierre y registro. Un formulario antiguo
    // nunca puede acreditar un pago a una caja nueva luego de cerrar la anterior.
    const scope=boxScope(u,s.campus_id);
    await lockBox(c,u.id,scope);
    const current=(await c.query("SELECT id FROM itcc_cash_boxes WHERE owner_user_id=$1 AND campus_id=$2 AND closed_at IS NULL AND manual_opened_at IS NOT NULL AND test_voided_at IS NULL",[u.id,scope])).rows[0];
    if(!current) fail(409,admin(u)?"Abre tu Caja de Administración General antes de cobrar.":"Abre caja en el campus del alumno antes de cobrar.");
    if(Number(current.id)!==id(req.body.cash_box_id)) fail(409,"La caja del formulario cambió. Vuelve a abrir la pantalla de abonos.");
    // Se conserva el registro de pagos que alimenta saldos, historial y tablero.
    const inserted=await c.query("INSERT INTO payments(student_id,amount,method,note,created_by,status,itcc_request_key) VALUES($1,$2,$3,$4,$5,'CONFIRMED',$6) RETURNING id",[studentId,paid,method,note,u.id,key]);
    const pid=inserted.rows[0].id;
    const snapshot=(await c.query("SELECT * FROM itcc_cash_movements WHERE payment_id=$1",[pid])).rows[0];
    if(!snapshot||Number(snapshot.box_id)!==Number(current.id)) throw new Error("El movimiento no corresponde a la caja autorizada.");
    const totals=(await c.query(`SELECT GREATEST(0,COALESCE(s.contracted_package_price,p.cost,0)-COALESCE(s.discount_amount,0)) AS due,
      (SELECT COALESCE(SUM(amount),0) FROM payments WHERE student_id=s.id AND status='CONFIRMED') AS paid
      FROM students s LEFT JOIN packages p ON p.id=s.package_id WHERE s.id=$1`,[studentId])).rows[0];
    const remaining=cents(totals.due)-cents(totals.paid);
    await c.query("UPDATE itcc_cash_movements SET total_paid_after=$2,balance_after=$3 WHERE payment_id=$1",[pid,totals.paid,(remaining/100).toFixed(2)]);
    // Generación y conservación real del PDF en la misma transacción que el abono.
    // Si falla la generación/guardado, no se confirma el pago ni su movimiento.
    const original={...snapshot,payment_status:"CONFIRMED",tracked:true,total_paid_after:totals.paid,balance_after:(remaining/100).toFixed(2)};
    const verification=await makeVerification({code:folio("PG",pid),kind:"PG",originId:pid,studentId,campusName:snapshot.campus_name,amount:paid,status:"CONFIRMED"});
    const bytes=await receiptBytes(original,null,verification);
    await archiveVerification(c.query.bind(c),verification,bytes);
    await c.query("INSERT INTO itcc_cash_receipt_files(payment_id,pdf_bytes,sha256,receipt_format) VALUES($1,$2,$3,4)",[pid,bytes,crypto.createHash("sha256").update(bytes).digest("hex")]);
    const message=paymentMessage(s.full_name,paid,pid,totals.paid,remaining);
    await log(c,u,"CREATE_PAYMENT","PAYMENT",pid,{student_id:studentId,amount:Number(paid),method,folio:folio("PG",pid)});
    await c.query("INSERT INTO message_log(student_id,to_phone_e164,type,body,status) VALUES($1,$2,$3,$4,$5)",[studentId,s.phone_e164,"ABONO",message,s.phone_e164?"PENDING_MANUAL":"NO_PHONE"]);
    return pid;
  });
  res.redirect(303,"/finance/receipts/"+paymentId);
});
export const registerExtraSale = safe(async(req,res)=>{
  checkCsrf(req); const u=req.session.user;
  if(!isCashier(u)||!hasPermission(u,"create_extra_tickets"))fail(403,"No autorizado.");
  requireStaffName(u);
  const studentId=id(req.params.id), quantity=id(req.body.quantity), tariffId=id(req.body.tariff_id);
  if(quantity>500)fail(400,"Cantidad demasiado grande.");
  // El precio se calcula en el servidor para todos, incluido ADMIN.
  // Una excepción requiere activación explícita, rol ADMIN y motivo.
  const priceMode=req.body.price_override;
  if(priceMode!==undefined&&priceMode!=="0"&&priceMode!=="1")fail(400,"Modalidad de precio no válida.");
  const manualPrice=priceMode==="1";
  if(manualPrice&&!admin(u))fail(403,"Solo Administración General puede modificar el precio.");
  const requestedPrice=manualPrice?amount(req.body.unit_price):null;
  const overrideReason=manualPrice?String(req.body.price_override_reason||"").trim():null;
  if(manualPrice&&(!overrideReason||overrideReason.length>300))fail(400,"Escribe un motivo de ajuste de precio (máximo 300 caracteres).");
  const method=String(req.body.method||"");
  if(!methods.includes(method))fail(400,"Método de pago no válido.");
  const notes=String(req.body.notes||"").trim();if(notes.length>1000)fail(400,"Observaciones demasiado largas.");
  const key=uuid(req.body.request_key);
  const sid=await tx(async c=>{
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended('itcc-extra:'||$1,0))",[key]);
    const previous=(await c.query("SELECT * FROM itcc_cash_extra_movements WHERE request_key=$1",[key])).rows[0];
    if(previous){
      if(Number(previous.owner_user_id)!==Number(u.id)||Number(previous.student_id)!==studentId||Number(previous.quantity)!==quantity||previous.method!==method||!allowed(u,previous.campus_id))fail(409,"El formulario ya fue utilizado.");
      const saved=(await c.query("SELECT itcc_tariff_id,itcc_price_override_reason,itcc_price_override_by FROM extra_ticket_sales WHERE id=$1",[previous.sale_id])).rows[0];
      if(!saved||Number(saved.itcc_tariff_id)!==tariffId||Boolean(saved.itcc_price_override_by)!==manualPrice||
        (manualPrice&&(Number(saved.itcc_price_override_by)!==Number(u.id)||cents(previous.unit_price)!==cents(requestedPrice)||saved.itcc_price_override_reason!==overrideReason)))fail(409,"El formulario ya fue utilizado con otras condiciones de precio.");
      return previous.sale_id;
    }
    const st=(await c.query("SELECT * FROM students WHERE id=$1 FOR UPDATE",[studentId])).rows[0];
    if(!st)fail(404,"Alumno no encontrado.");
    if(!allowed(u,st.campus_id))fail(403,"Campus no autorizado.");
    if(st.billing_active!==true||st.graduation_active===false||st.graduation_status==="REFUNDED"||!st.package_id)fail(409,"El alumno no tiene cobranza activa.");
    const scope=boxScope(u,st.campus_id);
    await lockBox(c,u.id,scope);
    const box=(await c.query("SELECT id FROM itcc_cash_boxes WHERE owner_user_id=$1 AND campus_id=$2 AND closed_at IS NULL AND manual_opened_at IS NOT NULL AND test_voided_at IS NULL",[u.id,scope])).rows[0];
    if(!box||Number(box.id)!==id(req.body.cash_box_id))fail(409,admin(u)?"Abre tu Caja de Administración General o vuelve a cargar el formulario.":"Abre caja o vuelve a cargar el formulario.");
    await lockTariffs(c);
    const quote=await getTariffQuote(studentId,c.query.bind(c));
    if(!quote?.rule||Number(quote.rule.id)!==tariffId)fail(409,"La tarifa cambió o ya no está vigente. Abre nuevamente Boletos extra.");
    const automaticPrice=amount(quote.rule.unit_price);
    const unitPrice=manualPrice?requestedPrice:automaticPrice;
    if(cents(unitPrice)*quantity>999999999999)fail(400,"Importe demasiado grande.");
    const total=(cents(unitPrice)*quantity/100).toFixed(2);
    const result=await c.query("INSERT INTO extra_ticket_sales(student_id,quantity,unit_price,total_amount,payment_status,notes,created_by,created_at,itcc_payment_method,itcc_request_key,itcc_tariff_id,itcc_tariff_label,itcc_automatic_unit_price,itcc_price_override_reason,itcc_price_override_by,itcc_price_override_at) VALUES($1,$2,$3,$4,'PAID',$5,$6,NOW(),$7,$8,$9,$10,$11,$12,$13,CASE WHEN $13::integer IS NOT NULL THEN NOW() ELSE NULL END) RETURNING id",[studentId,quantity,unitPrice,total,notes||null,u.id,method,key,tariffId,quote.rule.label,automaticPrice,overrideReason,manualPrice?u.id:null]);
    const saleId=result.rows[0].id;
    const start=(await c.query("SELECT COALESCE(MAX(CASE WHEN folio ~ '-[0-9]+$' THEN substring(folio from '-([0-9]+)$')::bigint ELSE 0 END),0) AS last_number FROM graduation_tickets WHERE student_id=$1",[studentId])).rows[0];
    let n=Number(start.last_number);
    const year=new Date().getFullYear();
    for(let i=0;i<quantity;i++){
      // Nunca se cambian ni reutilizan los QR existentes.
      let inserted=false;
      for(let attempt=0;attempt<30&&!inserted;attempt++){
        const code="ITCC-"+year+"-"+studentId+"-"+String(++n).padStart(3,"0");
        const r=await c.query("INSERT INTO graduation_tickets(student_id,folio,secure_token,ticket_type,status,itcc_extra_sale_id) VALUES($1,$2,$3,'EXTRA','AVAILABLE',$4) ON CONFLICT(folio) DO NOTHING RETURNING id",[studentId,code,crypto.randomUUID(),saleId]);
        inserted=!!r.rows.length;
      }
      if(!inserted)throw new Error("No se pudo reservar folio extra");
    }
    const m=(await c.query("SELECT * FROM itcc_cash_extra_movements WHERE sale_id=$1",[saleId])).rows[0];
    if(!m||Number(m.box_id)!==Number(box.id))throw new Error("La venta no corresponde a la caja autorizada.");
    const verification=await makeVerification({code:folio("BE",saleId),kind:"BE",originId:saleId,studentId,campusName:m.campus_name,amount:total,status:"CONFIRMED"});
    const bytes=await receiptBytes({...m,tracked:true,payment_status:"CONFIRMED"},null,verification);
    await archiveVerification(c.query.bind(c),verification,bytes);
    await c.query("INSERT INTO itcc_cash_extra_receipts(sale_id,pdf_bytes,sha256,receipt_format) VALUES($1,$2,$3,4)",[saleId,bytes,crypto.createHash("sha256").update(bytes).digest("hex")]);
    await log(c,u,"CREATE_EXTRA_TICKET_SALE","student",studentId,{sale_id:saleId,quantity,unit_price:unitPrice,total_amount:total,method,notes,tariff_id:tariffId,tariff_label:quote.rule.label,automatic_unit_price:automaticPrice,price_mode:manualPrice?"ADMIN_OVERRIDE":"AUTOMATIC",price_override_reason:overrideReason,price_override_by:manualPrice?u.id:null});
    return saleId;
  });
  res.redirect(303,"/finance/extra-receipts/"+sid);
});
export const cancelCashExtraSale = safe(async(req,res)=>{
  checkCsrf(req);const u=req.session.user;if(!admin(u))fail(403,"Solo administración.");
  const studentId=id(req.params.studentId),saleId=id(req.params.saleId);
  await tx(async c=>{
    const st=(await c.query("SELECT id FROM students WHERE id=$1 FOR UPDATE",[studentId])).rows[0];
    if(!st)fail(404,"Alumno no encontrado.");
    const sale=(await c.query("SELECT * FROM extra_ticket_sales WHERE student_id=$1 AND payment_status='PAID' ORDER BY created_at DESC,id DESC LIMIT 1 FOR UPDATE",[studentId])).rows[0];
    if(!sale||Number(sale.id)!==saleId)fail(409,"Solo se puede cancelar la última venta activa.");
    const tracked=(await c.query("SELECT sale_id FROM itcc_cash_extra_movements WHERE sale_id=$1",[saleId])).rows.length>0;
    const tickets=(await c.query(tracked?
      "SELECT id,status FROM graduation_tickets WHERE student_id=$1 AND itcc_extra_sale_id=$2 ORDER BY id FOR UPDATE":
      "SELECT id,status FROM graduation_tickets WHERE student_id=$1 AND ticket_type='EXTRA' AND status<>'CANCELLED' AND itcc_extra_sale_id IS NULL ORDER BY id DESC LIMIT $2 FOR UPDATE",
      [studentId,tracked?saleId:sale.quantity])).rows;
    if(tickets.length!==Number(sale.quantity)||tickets.some(t=>t.status!=="AVAILABLE"))fail(409,"Algún boleto no está disponible o ya fue usado. No se canceló la venta.");
    await c.query("UPDATE graduation_tickets SET status='CANCELLED',updated_at=NOW() WHERE id=ANY($1::int[])",[tickets.map(t=>t.id)]);
    await c.query("UPDATE extra_ticket_sales SET payment_status='CANCELLED',notes=concat_ws(' | ',NULLIF(notes,''),'Operación cancelada por administrador') WHERE id=$1",[saleId]);
    await log(c,u,"CANCEL_EXTRA_TICKET_SALE","student",studentId,{sale_id:saleId,total_amount:sale.total_amount,ticket_ids:tickets.map(t=>t.id)});
  });
  res.redirect(303,"/students/"+studentId+"/extra-tickets?cancelled=1");
});
export async function getExtraReceipt(sid){
  return (await q(`SELECT m.*,s.phone_e164 AS student_phone,TRUE AS tracked,
    ${currentIdentityColumns},
    CASE WHEN e.id IS NULL THEN 'ELIMINADO' WHEN e.payment_status IS DISTINCT FROM 'PAID' THEN COALESCE(e.payment_status,'NO VIGENTE')
      WHEN e.quantity IS DISTINCT FROM m.quantity OR e.unit_price IS DISTINCT FROM m.unit_price OR e.total_amount IS DISTINCT FROM m.amount OR e.itcc_payment_method IS DISTINCT FROM m.method OR e.student_id IS DISTINCT FROM m.student_id OR e.created_by IS DISTINCT FROM m.owner_user_id THEN 'MODIFICADO' ELSE 'CONFIRMED' END AS payment_status
    FROM itcc_cash_extra_movements m LEFT JOIN extra_ticket_sales e ON e.id=m.sale_id LEFT JOIN students s ON s.id=m.student_id LEFT JOIN itcc_payment_responsibles a ON a.kind='BE' AND a.origin_id=m.sale_id LEFT JOIN users u ON u.id=m.owner_user_id WHERE m.sale_id=$1`,[sid])).rows[0];
}
async function getExtraBytes(r){
  return receiptDocument(r);
}
function paymentMessage(name,paid,pid,total,balanceCents){
  return "Hola "+name+". ITCC registró tu abono de "+money(paid)+".\nFolio: "+folio("PG",pid)+(total==null?"":"\nTotal abonado: "+money(total)+"\n"+balanceLabel(balanceCents/100)+": "+balanceAmount(balanceCents/100))+"\nConserva este folio y tu comprobante de pago.";
}
function staffReceiptAccess(u,r){
  return admin(u) || (u?.role==="CAJERO" && allowed(u,r.campus_id) && (hasPermission(u,"download_receipts") || (hasPermission(u,"create_payments") && Number(r.owner_user_id)===Number(u.id))));
}
export async function getReceipt(pid){
  const row=(await q(`SELECT m.*, s.phone_e164 AS student_phone,
    ${currentIdentityColumns},
    CASE WHEN p.id IS NULL THEN 'ELIMINADO'
         WHEN p.status::text IS DISTINCT FROM 'CONFIRMED' THEN COALESCE(p.status::text,'NO VIGENTE')
         WHEN p.amount IS DISTINCT FROM m.amount OR p.method::text IS DISTINCT FROM m.method OR p.student_id IS DISTINCT FROM m.student_id OR p.created_by IS DISTINCT FROM m.owner_user_id THEN 'MODIFICADO'
         ELSE 'CONFIRMED' END AS payment_status, TRUE AS tracked
    FROM itcc_cash_movements m LEFT JOIN payments p ON p.id=m.payment_id LEFT JOIN students s ON s.id=m.student_id LEFT JOIN itcc_payment_responsibles a ON a.kind='PG' AND a.origin_id=m.payment_id LEFT JOIN users u ON u.id=m.owner_user_id WHERE m.payment_id=$1`,[pid])).rows[0];
  if(row) return row;
  return (await q(`SELECT p.id AS payment_id,p.student_id,s.full_name AS student_name,s.phone_e164 AS student_phone,s.campus_id,c.name AS campus_name,COALESCE(a.owner_user_id,p.created_by) AS owner_user_id,COALESCE(a.owner_username,u.username) AS owner_name,p.amount,p.method,p.created_at AS recorded_at,p.status::text AS payment_status,FALSE AS tracked,
    ${currentIdentityColumns}
    FROM payments p JOIN students s ON s.id=p.student_id LEFT JOIN campuses c ON c.id=s.campus_id LEFT JOIN itcc_payment_responsibles a ON a.kind='PG' AND a.origin_id=p.id LEFT JOIN users u ON u.id=COALESCE(a.owner_user_id,p.created_by) WHERE p.id=$1`,[pid])).rows[0];
}
function statusText(r){
  return r.payment_status==="CONFIRMED"?"CONFIRMADO":["CANCELED","CANCELLED"].includes(r.payment_status)?"CANCELADO":"NO VIGENTE ("+String(r.payment_status||"")+")";
}
async function pdfBytes(draw){
  const doc=new PDFDocument({size:"LETTER",margin:42,bufferPages:true});
  const chunks=[];
  const result=new Promise((ok,no)=>{doc.on("data",b=>chunks.push(b));doc.once("end",()=>ok(Buffer.concat(chunks)));doc.once("error",no);});
  // Render entero antes de responder: evita una descarga parcial por una excepción.
  try{draw(doc);doc.end();}catch(e){doc.destroy();result.catch(()=>{});throw e;}
  return await result;
}
function sendPDF(res,filename,data,inline=false){
  res.set("Content-Type","application/pdf");
  res.set("X-Content-Type-Options","nosniff");
  res.set("Content-Disposition",(inline?"inline":"attachment")+'; filename="'+filename+'.pdf"');
  res.send(data);
}
async function pdf(res,filename,draw){sendPDF(res,filename,await pdfBytes(draw));}
function heading(doc,title,number){
  doc.fillColor("#482080").font("Helvetica-Bold").fontSize(23).text("Universidad y Preparatoria ITCC");
  doc.fontSize(17).text(title).fillColor("#17003E").fontSize(13).text(number).moveDown();
}
function line(doc,label,value){
  doc.fillColor("#17003E").font("Helvetica-Bold").fontSize(11).text(label+": ",{continued:true});
  doc.font("Helvetica").text(String(value??"—"));
}
function receiptBytes(r,emission=null,verification=null){
  const receiver=paymentResponsibility(r);
  const actor=emission?.actor || {name:receiver.name,department:receiver.department};
  return pdfBytes(doc=>{
    const left=42,w=doc.page.width-84;
    doc.roundedRect(left,32,w,110,14).fill("#35106B");
    doc.rect(left,132,w,5).fill("#FFC400");
    // El mismo logotipo institucional que ya usa el portal estudiantil.
    if(existsSync(logoPath)){
      try{doc.image(logoPath,left+18,45,{fit:[190,56],align:"left",valign:"center"});}catch(e){console.warn("ITCC comprobante: no se pudo cargar logo",e.message);}
    }
    doc.fillColor("#FFFFFF").font("Helvetica-Bold").fontSize(12).text("UNIVERSIDAD Y PREPARATORIA ITCC",left+18,109,{width:w-36});
    doc.fillColor("#FFC400").fontSize(11).text("COMPROBANTE DE PAGO",left+220,52,{width:w-238,align:"right"});
    doc.fillColor("#FFFFFF").fontSize(16).text(folio(r.sale_id?"BE":"PG",r.sale_id||r.payment_id),left+220,70,{width:w-238,align:"right"});
    doc.x=left;doc.y=164;
    line(doc,"Alumno",r.student_name);line(doc,"Campus",r.campus_name);
    line(doc,"Concepto",r.sale_id?"Boletos adicionales de graduación":"Abono de paquete de graduación");
    if(r.sale_id){line(doc,"Cantidad",r.quantity);line(doc,"Precio unitario",money(r.unit_price));}
    line(doc,"Fecha y hora del pago",time(r.recorded_at));
    line(doc,"Código de consulta",folio(r.sale_id?"BE":"PG",r.sale_id||r.payment_id));
    line(doc,"Método",r.method);line(doc,"Estado al emitir",statusText(r));
    if(r.tracked) line(doc,"Caja",folio("CC",r.box_id));
    doc.moveDown();
    const y=doc.y;
    doc.roundedRect(left,y,w,85,12).fill("#F3ECFF");
    doc.fillColor("#482080").font("Helvetica-Bold").fontSize(11).text(r.payment_status==="CONFIRMED"?"IMPORTE RECIBIDO":"IMPORTE DEL REGISTRO",left+16,y+14,{width:w-32,align:"center"});
    doc.fontSize(28).text(money(r.amount)+" MXN",left+16,y+32,{width:w-32,align:"center"});
    doc.x=left;doc.y=y+103;
    if(r.total_paid_after!=null){line(doc,"Total abonado al registrar",money(r.total_paid_after));line(doc,balanceLabel(r.balance_after)+" al registrar",balanceAmount(r.balance_after));doc.moveDown();}
    if(!r.tracked) doc.fillColor("#17003E").font("Helvetica").fontSize(10).text("Pago histórico: no se incorpora a los cortes nuevos.").moveDown();
    if(r.payment_status!=="CONFIRMED") doc.fillColor("#b91c1c").font("Helvetica-Bold").fontSize(14).text("NO VÁLIDO COMO ABONO VIGENTE").moveDown();
    const paragraphs=[
      ["RECIBIÓ Y REGISTRÓ EL PAGO",true,10],
      [receiver.name,true,12],
      ...(receiver.department?[[receiver.department,false,9]]:[]),
      ...(receiver.note?[[receiver.note+(receiver.account?" · Cuenta: "+receiver.account:""),false,8]]:[]),
      ["EMITIDO POR: "+actor.name,true,10],
      [actor.department+" · "+(r.campus_name||"Campus no registrado"),false,9],
      ...(emission?[[ "COPIA ACTUALIZADA · "+emission.code+" · "+time(emission.generatedAt),true,8]]:[])
    ];
    // Mide el bloque antes de colocarlo: si un nombre largo ocupa varias líneas,
    // se pasa a la página siguiente sin cortar la identificación.
    const blockHeight=paragraphs.reduce((h,[t,bold,size])=>h+doc.font(bold?"Helvetica-Bold":"Helvetica").fontSize(size).heightOfString(t,{width:w-20,align:"center"})+4,18);
    if(doc.y+blockHeight+125>doc.page.height-42){
      doc.addPage();heading(doc,"Identificación del comprobante",folio(r.sale_id?"BE":"PG",r.sale_id||r.payment_id));
    }
    doc.moveDown(.25);
    const blockY=doc.y;
    doc.roundedRect(left,blockY,w,blockHeight,7).fill("#F3ECFF");
    let ty=blockY+8;
    for(const [t,bold,size] of paragraphs){
      doc.font(bold?"Helvetica-Bold":"Helvetica").fontSize(size).fillColor("#35106B").text(t,left+10,ty,{width:w-20,align:"center"});
      ty+=doc.heightOfString(t,{width:w-20,align:"center"})+4;
    }
    doc.x=left;doc.y=blockY+blockHeight+8;
    doc.fillColor("#17003E").font("Helvetica").fontSize(10).text("Comprobante institucional de abono; no es una factura fiscal. Conserva tu folio y consulta el estado actualizado del pago en portalitcc.com/estudiantes.");
    if(verification){
      if(doc.y+84>doc.page.height-42)doc.addPage();
      const yq=doc.y+8;doc.image(verification.qr,left,yq,{width:68});
      doc.font("Helvetica-Bold").fontSize(10).fillColor("#35106B").text("Verificación oficial ITCC · "+verification.code,left+82,yq+10,{width:w-82});
      doc.font("Helvetica").fontSize(9).text("Escanea el código QR y compara el folio e importe en portalitcc.com.",left+82,yq+29,{width:w-82});
      doc.x=left;doc.y=yq+72;
    }
    doc.moveDown(.25).fillColor("#482080").font("Helvetica-Bold").fontSize(10).text("#YoSoyITCC",{align:"center"});
  });
}
const systemReceiptIssuer={id:null,username:null,name:"Sistema ITCC (emisión automática)",department:"Sistema de Graduación ITCC"};
async function receiptDocument(r,requestedActor=null){
  const kind=r.sale_id?"BE":"PG", originId=r.sale_id||r.payment_id;
  const original=r.tracked?(await q(kind==="PG"?
    "SELECT pdf_bytes,sha256,receipt_format FROM itcc_cash_receipt_files WHERE payment_id=$1":
    "SELECT pdf_bytes,sha256,receipt_format FROM itcc_cash_extra_receipts WHERE sale_id=$1",[originId])).rows[0]:null;
  if(original && original.sha256 && crypto.createHash("sha256").update(original.pdf_bytes).digest("hex")!==original.sha256)fail(409,"El PDF original no coincide con su huella.");
  // Nueva versión original: descargas del alumno o del emisor conservan el archivo exacto.
  if(r.payment_status==="CONFIRMED" && Number(original?.receipt_format)>=4 && (!requestedActor||Number(requestedActor.id)===Number(r.owner_user_id)))return original.pdf_bytes;
  const actor=requestedActor||systemReceiptIssuer,receiver=paymentResponsibility(r);
  const sourceFields=["v3.0",kind,originId,r.student_id,r.student_name,r.campus_name,r.box_id,r.owner_user_id,r.recorded_at,r.amount,r.method,r.quantity,r.unit_price,r.payment_status,r.total_paid_after,r.balance_after,receiver,actor];
  const fingerprint=crypto.createHash("sha256").update(JSON.stringify(sourceFields)).digest("hex");
  const existing=(await q("SELECT pdf_bytes,sha256 FROM itcc_receipt_reissues WHERE fingerprint=$1",[fingerprint])).rows[0];
  if(existing){
    if(crypto.createHash("sha256").update(existing.pdf_bytes).digest("hex")!==existing.sha256)fail(409,"La copia archivada no coincide con su huella.");
    return existing.pdf_bytes;
  }
  const serial=(await q("SELECT nextval('itcc_receipt_reissue_seq')::text AS n")).rows[0].n;
  const code="RE-"+String(serial).padStart(6,"0"),generatedAt=new Date();
  const verification=await makeVerification({code,kind,originId,studentId:r.student_id,campusName:r.campus_name,amount:r.amount,status:r.payment_status,generatedAt});
  const bytes=await receiptBytes(r,{actor,code,generatedAt},verification);
  const sha=crypto.createHash("sha256").update(bytes).digest("hex");
  const result=await tx(async c=>{const inserted=await c.query(`INSERT INTO itcc_receipt_reissues(code,fingerprint,kind,origin_id,student_id,student_name,campus_name,amount,status_at_issue,receiver_name,receiver_department,receiver_note,receiver_user_id,actor_name,actor_department,actor_username,actor_user_id,generated_at,pdf_bytes,sha256)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
    ON CONFLICT(fingerprint) DO NOTHING RETURNING pdf_bytes`,[code,fingerprint,kind,originId,r.student_id,r.student_name||"No registrado",r.campus_name||"No registrado",r.amount,r.payment_status||"NO VIGENTE",receiver.name,receiver.department,receiver.source,r.owner_user_id||null,actor.name,actor.department,actor.username||null,actor.id||null,generatedAt,bytes,sha]);
    if(inserted.rows.length)await archiveVerification(c.query.bind(c),verification,bytes);return inserted;});
  if(result.rows.length)return result.rows[0].pdf_bytes;
  const concurrent=(await q("SELECT pdf_bytes,sha256 FROM itcc_receipt_reissues WHERE fingerprint=$1",[fingerprint])).rows[0];
  if(!concurrent || crypto.createHash("sha256").update(concurrent.pdf_bytes).digest("hex")!==concurrent.sha256)fail(409,"No se pudo recuperar la copia archivada.");
  return concurrent.pdf_bytes;
}
async function receiptPDF(res,r,inline=false,actor=null){
  sendPDF(res,"comprobante-"+folio("PG",r.payment_id),await receiptDocument(r,actor),inline);
}
const cutQuery=`SELECT b.*,
  (COALESCE(m.n,0)+COALESCE(x.n,0))::int AS n, COALESCE(m.n,0)::int AS package_count, COALESCE(x.n,0)::int AS extra_count, COALESCE(m.total,0) AS package_total, COALESCE(x.total,0) AS extra_total, (COALESCE(m.total,0)+COALESCE(x.total,0)) AS total,
  (COALESCE(m.efectivo,0)+COALESCE(x.efectivo,0)) AS efectivo, (COALESCE(m.transfer,0)+COALESCE(x.transfer,0)) AS transfer, (COALESCE(m.tarjeta,0)+COALESCE(x.tarjeta,0)) AS tarjeta,
  (COALESCE(m.alerts,0)+COALESCE(x.alerts,0))::int AS alerts,
  COALESCE(h.n,0)::int AS handovers,
  COALESCE(h.efectivo,0) AS received_efectivo,COALESCE(h.transfer,0) AS received_transfer,COALESCE(h.tarjeta,0) AS received_tarjeta
  FROM itcc_cash_boxes b
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS n,SUM(m.amount) AS total,
      SUM(m.amount) FILTER(WHERE m.method='Efectivo') AS efectivo,
      SUM(m.amount) FILTER(WHERE m.method='Transferencia') AS transfer,
      SUM(m.amount) FILTER(WHERE m.method='Tarjeta') AS tarjeta,
      COUNT(*) FILTER(WHERE p.status::text IS DISTINCT FROM 'CONFIRMED' OR p.amount IS DISTINCT FROM m.amount OR p.method::text IS DISTINCT FROM m.method OR p.student_id IS DISTINCT FROM m.student_id OR p.created_by IS DISTINCT FROM m.owner_user_id
        OR EXISTS(SELECT 1 FROM itcc_cash_payment_events ev WHERE ev.payment_id=m.payment_id)) AS alerts
    FROM itcc_cash_movements m LEFT JOIN payments p ON p.id=m.payment_id WHERE m.box_id=b.id
  ) m ON true
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS n,SUM(x.amount) AS total,
      SUM(x.amount) FILTER(WHERE x.method='Efectivo') AS efectivo,
      SUM(x.amount) FILTER(WHERE x.method='Transferencia') AS transfer,
      SUM(x.amount) FILTER(WHERE x.method='Tarjeta') AS tarjeta,
      COUNT(*) FILTER(WHERE e.payment_status IS DISTINCT FROM 'PAID' OR e.total_amount IS DISTINCT FROM x.amount OR e.unit_price IS DISTINCT FROM x.unit_price OR e.quantity IS DISTINCT FROM x.quantity OR e.itcc_payment_method IS DISTINCT FROM x.method OR e.student_id IS DISTINCT FROM x.student_id OR e.created_by IS DISTINCT FROM x.owner_user_id) AS alerts
    FROM itcc_cash_extra_movements x LEFT JOIN extra_ticket_sales e ON e.id=x.sale_id WHERE x.box_id=b.id
  ) x ON true
  LEFT JOIN LATERAL (SELECT COUNT(*) AS n,SUM(efectivo) AS efectivo,SUM(transfer) AS transfer,SUM(tarjeta) AS tarjeta FROM itcc_cash_handover WHERE box_id=b.id) h ON true`;
function reconciled(b){return !!b.closed_at && labels.every(k=>cents(b[k])===cents(b["received_"+k]));}
export async function getCenterCashRows(){return (await q(cutQuery+" WHERE b.test_voided_at IS NULL ORDER BY b.id DESC")).rows.map(b=>({...b,center_status:cutStatus(b)}));}
function cutStatus(b){return b.test_voided_at?"ANULADO · PRUEBA":!b.closed_at?(b.manual_opened_at?"ABIERTA":"PENDIENTE DE APERTURA"):reconciled(b)?"CONCILIADA":b.handovers?"CON DIFERENCIA / PARCIAL":"PENDIENTE DE RECEPCIÓN";}
function boxAccess(u,b){return admin(u)||(!b.test_voided_at&&Number(b.owner_user_id)===Number(u.id)&&allowed(u,b.campus_id));}
async function loadBox(req,query=q){
  const b=(await query(cutQuery+" WHERE b.id=$1",[id(req.params.id)])).rows[0];
  if(!b) fail(404,"Corte no encontrado.");
  if(!boxAccess(req.session.user,b)) fail(403,"No autorizado para este corte.");
  return b;
}
async function movements(b,query=q){
  return (await query(`SELECT m.*,CASE WHEN p.id IS NULL THEN 'ELIMINADO' WHEN p.status::text IS DISTINCT FROM 'CONFIRMED' THEN COALESCE(p.status::text,'NO VIGENTE') WHEN p.amount IS DISTINCT FROM m.amount OR p.method::text IS DISTINCT FROM m.method OR p.student_id IS DISTINCT FROM m.student_id OR p.created_by IS DISTINCT FROM m.owner_user_id THEN 'MODIFICADO' ELSE 'CONFIRMED' END AS payment_status,
    EXISTS(SELECT 1 FROM itcc_cash_payment_events e WHERE e.payment_id=m.payment_id) AS changed,
    ${currentIdentityColumns}
    FROM itcc_cash_movements m LEFT JOIN payments p ON p.id=m.payment_id LEFT JOIN itcc_payment_responsibles a ON a.kind='PG' AND a.origin_id=m.payment_id LEFT JOIN users u ON u.id=m.owner_user_id WHERE m.box_id=$1 ORDER BY m.recorded_at,m.payment_id`,[b.id])).rows;
}
async function extras(b,query=q){
  return (await query(`SELECT x.*, CASE WHEN e.id IS NULL THEN 'ELIMINADO' WHEN e.payment_status IS DISTINCT FROM 'PAID' THEN COALESCE(e.payment_status,'NO VIGENTE') WHEN e.total_amount IS DISTINCT FROM x.amount OR e.quantity IS DISTINCT FROM x.quantity OR e.unit_price IS DISTINCT FROM x.unit_price OR e.itcc_payment_method IS DISTINCT FROM x.method OR e.student_id IS DISTINCT FROM x.student_id OR e.created_by IS DISTINCT FROM x.owner_user_id THEN 'MODIFICADO' ELSE 'CONFIRMED' END AS payment_status,
    ${currentIdentityColumns}
    FROM itcc_cash_extra_movements x LEFT JOIN extra_ticket_sales e ON e.id=x.sale_id LEFT JOIN itcc_payment_responsibles a ON a.kind='BE' AND a.origin_id=x.sale_id LEFT JOIN users u ON u.id=x.owner_user_id WHERE x.box_id=$1 ORDER BY x.recorded_at,x.sale_id`,[b.id])).rows;
}
function priceGroups(rows){
  const result=new Map();
  for(const r of rows){const k=cents(r.unit_price);const group=result.get(k)||{price:r.unit_price,qty:0,total:0};group.qty+=Number(r.quantity);group.total+=cents(r.amount);result.set(k,group);}
  return Array.from(result.values()).sort((a,b)=>Number(a.price)-Number(b.price));
}
function categorySummary(b){
  return '<div class="row g-2 mb-3">'+[["Abonos y pagos de paquetes",b.package_total],["Boletos extra",b.extra_total],["Total recaudado",b.total]].map(([label,n])=>'<div class="col-md-4"><div class="border rounded p-3"><small>'+label+'</small><h4>'+money(n)+'</h4></div></div>').join("")+'</div>';
}
async function handovers(b,query=q){return (await query("SELECT id,box_id,efectivo,transfer,tarjeta,receiver_id,receiver_name,receiver_staff_label,note,created_at,(evidence_bytes IS NOT NULL) AS has_evidence FROM itcc_cash_handover WHERE box_id=$1 ORDER BY id",[b.id])).rows;}
function summaryTable(b){
  return '<div class="table-responsive"><table class="table table-sm"><thead><tr><th>Método</th><th>Registrado</th><th>Recibido / verificado</th><th>Por conciliar</th></tr></thead><tbody>'+labels.map((k,i)=>'<tr><td>'+methods[i]+'</td><td>'+money(b[k])+'</td><td>'+money(b["received_"+k])+'</td><td>'+money((cents(b[k])-cents(b["received_"+k]))/100)+'</td></tr>').join("")+'</tbody></table></div>';
}
function alertBox(b){return b.test_voided_at?'<div class="alert alert-danger"><strong>Corte de prueba anulado.</strong> Los importes siguientes son históricos y no corresponden a dinero por recibir. Anuló: '+esc(b.test_voided_by_name)+' · '+esc(time(b.test_voided_at))+'</div>':b.alerts?'<div class="alert alert-warning">'+b.alerts+' movimiento(s) con cambios, cancelación o eliminación en origen. La responsabilidad de caja conserva el importe original; revisa el ajuste por separado antes de darlo por resuelto.</div>':"";}
function badge(b){return '<span class="badge '+(b.test_voided_at?"bg-secondary":!b.closed_at?(b.manual_opened_at?"bg-primary":"bg-warning text-dark"):reconciled(b)?"bg-success":"bg-warning text-dark")+'">'+cutStatus(b)+'</span>';}
function reportDate(v){
  if(!v)return ["—","—"];
  const d=new Date(v);
  if(!Number.isFinite(d.getTime()))return ["—","—"];
  const p=Object.fromEntries(new Intl.DateTimeFormat("en-GB",{
    timeZone:"America/Matamoros",year:"numeric",month:"2-digit",day:"2-digit",
    hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"
  }).formatToParts(d).map(x=>[x.type,x.value]));
  return [p.day+"/"+p.month+"/"+p.year,p.hour+":"+p.minute+":"+p.second];
}
function displayTime(v){const [d,h]=reportDate(v);return d==="—"?d:d+" "+h;}
async function pdfCut(res,b,moves,received,extraRows=[],issuedAt=new Date(),issuer=null){
  const code="AC-"+String((await q("SELECT nextval('itcc_acta_issue_seq')::text AS n")).rows[0].n).padStart(6,"0");
  const verification=await makeVerification({code,kind:"AC",originId:b.id,campusName:b.campus_name,status:b.test_voided_at?"ANULADO":cutStatus(b),generatedAt:issuedAt});
  const bytes=await pdfBytes(doc=>{
    const left=42, width=doc.page.width-84, bottom=doc.page.height-82;
    const purple="#35106B", black="#17003E";
    const cutoff=folio("CC",b.id);
    const bounded=(value,max=400)=>{const s=String(value??"—");return s.length>max?s.slice(0,max-1)+"…":s;};
    const headingPage=(title,add=false)=>{
      if(add)doc.addPage();
      doc.fillColor(purple).font("Helvetica-Bold").fontSize(10).text("UNIVERSIDAD Y PREPARATORIA ITCC",left,42,{width:width-105});
      if(existsSync(logoPath)){
        try{doc.roundedRect(left+width-100,34,100,40,5).fill(purple);doc.image(logoPath,left+width-97,38,{fit:[94,32],align:"right",valign:"center"});}catch{}
      }
      doc.fillColor(purple).fontSize(17).text(title,left,63,{width:width-100});
      doc.fillColor(black).font("Helvetica").fontSize(9).text(cutoff+" | "+bounded(b.campus_name,100)+(b.test_voided_at?" | PRUEBA ANULADA · NO VÁLIDA":""),left,103,{width});
      doc.moveTo(left,124).lineTo(left+width,124).lineWidth(1).strokeColor("#BBAACF").stroke();
      doc.x=left;doc.y=136;
    };
    const section=t=>{doc.fillColor(purple).font("Helvetica-Bold").fontSize(12).text(t,{width});doc.moveDown(.35);};
    const pair=(label,value)=>{
      doc.fillColor(black).font("Helvetica").fontSize(10).text(label+": "+bounded(value),{width});
    };
    const ensure=(height,title)=>{if(doc.y+height>bottom)headingPage(title,true);};
    const actualReceived=labels.reduce((a,k)=>a+cents(b["received_"+k]),0);
    const difference=cents(b.total)-actualReceived;
    headingPage(b.test_voided_at?"ACTA ANULADA — PRUEBA":b.closed_at?"ACTA DE CORTE Y ENTREGA DE CAJA":"ESTADO DE CAJA ABIERTA");
    pair("Responsable de caja",historicalName(b.owner_staff_label,b.owner_name));if(b.owner_staff_department)pair("Área",b.owner_staff_department);pair("Apertura",displayTime(b.opened_at));
    pair("Cierre",displayTime(b.closed_at));pair("Responsable del cierre",historicalName(b.closed_staff_label,b.closed_by_name));
    pair("Estado",cutStatus(b));if(b.test_voided_at)pair("Anulación",displayTime(b.test_voided_at)+" / "+b.test_voided_by_name);pair("Fecha de emisión",displayTime(issuedAt)+" (hora local del campus)");if(issuer)pair("Emitió",issuer.name+" · "+issuer.department);
    doc.moveDown(.5);
    section("Resumen de ingresos");
    const figures=[["Abonos / pagos ("+moves.length+")",money(b.package_total)],["Boletos extra ("+extraRows.length+" ventas)",money(b.extra_total)],["TOTAL REGISTRADO",money(b.total)]];
    for(const [label,val] of figures){
      const y=doc.y;
      doc.fillColor(black).font(label.startsWith("TOTAL")?"Helvetica-Bold":"Helvetica").fontSize(11).text(label,left,y,{width:width-140});
      doc.text(val,left+width-140,y,{width:140,align:"right"});
      doc.x=left;doc.y=y+18;
    }
    doc.moveDown(.35);
    section("Conciliación por método");
    const h=[["Método",112],["Registrado",138],["Recibido / verificado",150],["Pendiente",128]];
    const methodsRow=(cells,y,isHeader=false)=>{
      let x=left;
      if(isHeader)doc.rect(left,y,width,19).fill(purple);
      doc.font(isHeader?"Helvetica-Bold":"Helvetica").fontSize(9).fillColor(isHeader?"#FFFFFF":black);
      for(let i=0;i<h.length;i++){doc.text(String(cells[i]),x+4,y+4,{width:h[i][1]-8,align:i===0?"left":"right",lineBreak:false});x+=h[i][1];}
      doc.x=left;doc.y=y+20;
    };
    methodsRow(h.map(v=>v[0]),doc.y,true);
    for(let i=0;i<labels.length;i++){const k=labels[i];methodsRow([methods[i],money(b[k]),money(b["received_"+k]),money((cents(b[k])-cents(b["received_"+k]))/100)],doc.y);}
    methodsRow(["TOTAL",money(b.total),money(actualReceived/100),money(difference/100)],doc.y);
    doc.moveDown(.35);
    doc.font("Helvetica").fontSize(8.5).fillColor(black).text("Efectivo: entrega física. Transferencias y tarjeta: verificación bancaria. El total registrado conserva los importes originales del corte; las cancelaciones y cambios requieren revisión por separado.");
    if(b.alerts)doc.font("Helvetica-Bold").fontSize(9).fillColor("#991B1B").text("ATENCIÓN: "+b.alerts+" movimiento(s) con cambios en origen. Consulta el detalle.");
    if(b.test_voided_at){
      doc.font("Helvetica-Bold").fontSize(11).fillColor("#991B1B").text("DOCUMENTO DE PRUEBA ANULADO. NO ACREDITA UNA RECEPCIÓN NI UN IMPORTE PENDIENTE.");
    }else if(b.closed_at){
      ensure(175,"FIRMAS DE ENTREGA Y RECEPCIÓN");
      doc.moveDown(.4);section("Constancia de entrega y recepción");
      pair("Efectivo contado en esta entrega","$_____________________");
      pair("Transferencias / tarjeta verificadas","$_____________________");
      pair("Observaciones o diferencias","________________________________________________");
      const y=doc.y+31;
      doc.strokeColor("#444444").lineWidth(.7).moveTo(left,y).lineTo(left+188,y).stroke().moveTo(left+204,y).lineTo(left+392,y).stroke();
      doc.fillColor(black).font("Helvetica").fontSize(9).text("Entrega: "+bounded(b.owner_staff_label||b.owner_name,135),left,y+5,{width:188,align:"center"});
      doc.text("Recibe: Administración General",left+204,y+5,{width:188,align:"center"});
      doc.rect(left+414,y-40,108,66).strokeColor("#999999").stroke();
      doc.fontSize(8).text("SELLO",left+414,y-12,{width:108,align:"center"});
      doc.x=left;doc.y=y+43;
      doc.font("Helvetica").fontSize(8).fillColor(black).text("Firmar y sellar al entregar; adjuntar evidencia en la recepción administrativa del corte. Este documento no confirma una entrega por sí solo.");
    }else{
      doc.font("Helvetica-Bold").fontSize(9).fillColor("#991B1B").text("Caja abierta: documento informativo; no es acta de entrega.");
    }

    const tableTitle="DETALLE DE MOVIMIENTOS";
    const columns=[["Folio / concepto",84],["Fecha / hora",74],["Alumno / ID",122],["Campus / acreditó",90],["Método / estado",80],["Importe",78]];
    const tableHeader=()=>{
      const y=doc.y;
      doc.rect(left,y,width,26).fill(purple);
      doc.font("Helvetica-Bold").fontSize(8.3).fillColor("#FFFFFF");
      let x=left;
      for(const [label,w] of columns){doc.text(label,x+4,y+6,{width:w-8});x+=w;}
      doc.x=left;doc.y=y+26;
    };
    const items=[...moves.map(m=>({...m,kind:"PG"})),...extraRows.map(m=>({...m,kind:"BE"}))]
      .sort((a,b)=>new Date(a.recorded_at)-new Date(b.recorded_at)||a.kind.localeCompare(b.kind)||Number(a.payment_id||a.sale_id)-Number(b.payment_id||b.sale_id));
    headingPage(tableTitle,true);
    doc.font("Helvetica").fontSize(9).fillColor(black).text(items.length+" movimiento(s) de la caja "+cutoff+". Importes originales y estado consultado al emitir.",{width});
    doc.moveDown(.5);tableHeader();
    if(!items.length){doc.fillColor(black).font("Helvetica").fontSize(10).text("Sin movimientos registrados.",left,doc.y+6,{width});}
    for(let i=0;i<items.length;i++){
      const m=items[i],[date,clock]=reportDate(m.recorded_at);
      const amt=money(m.amount)+(m.kind==="BE"?"\n"+m.quantity+" x "+money(m.unit_price):"");
      const values=[folio(m.kind,m.payment_id||m.sale_id)+"\n"+(m.kind==="PG"?"Abono paquete":"Boletos extra"),date+"\n"+clock,bounded(m.student_name,180)+"\nID: "+m.student_id,bounded(m.campus_name,110)+"\n"+bounded(paymentResponsibility(m).name,140),bounded(m.method,50)+"\n"+bounded(statusText(m),95)+(m.changed?"\nRevisar":""),amt];
      doc.font("Helvetica").fontSize(8.2);
      const height=Math.max(34,...values.map((v,j)=>doc.heightOfString(v,{width:columns[j][1]-8,lineGap:1})+10));
      if(doc.y+height>bottom){headingPage(tableTitle,true);tableHeader();}
      const y=doc.y;
      if(i%2===0)doc.rect(left,y,width,height).fill("#F7F5FA");
      let x=left;doc.font("Helvetica").fontSize(8.2).fillColor(black);
      values.forEach((v,j)=>{doc.text(v,x+4,y+5,{width:columns[j][1]-8,lineGap:1,align:j===5?"right":"left"});x+=columns[j][1];});
      doc.moveTo(left,y+height).lineTo(left+width,y+height).strokeColor("#D8D3DE").lineWidth(.35).stroke();
      doc.x=left;doc.y=y+height;
    }
    ensure(28,tableTitle);doc.fillColor(purple).font("Helvetica-Bold").fontSize(10).text("TOTAL DEL DETALLE: "+money(b.total),left,doc.y+8,{width,align:"right"});
    if(extraRows.length){
      doc.moveDown(.7);ensure(40,"DESGLOSE DE BOLETOS EXTRA");section("Boletos extra por precio unitario");
      for(const g of priceGroups(extraRows)){ensure(23,"DESGLOSE DE BOLETOS EXTRA");pair(g.qty+" boletos a "+money(g.price),money(g.total/100));}
    }
    if(received.length)headingPage("RECEPCIONES ADMINISTRATIVAS",true);
    for(const h of received){
      const note=bounded(h.note||"Sin observaciones",1000);
      doc.font("Helvetica").fontSize(10);
      ensure(105+doc.heightOfString(note,{width}),"RECEPCIONES ADMINISTRATIVAS");
      section(folio("RC",h.id));pair("Fecha y hora",displayTime(h.created_at));pair("Recibió",historicalName(h.receiver_staff_label,h.receiver_name));
      pair("Efectivo",money(h.efectivo));pair("Transferencias verificadas",money(h.transfer));pair("Tarjeta verificada",money(h.tarjeta));
      pair("Evidencia",h.has_evidence?"Adjunta y resguardada":"Sin evidencia adjunta");
      doc.font("Helvetica").fontSize(10).fillColor(black).text("Observaciones: "+note,{width});doc.moveDown(.75);
    }
    const range=doc.bufferedPageRange();
    for(let i=range.start;i<range.start+range.count;i++){
      doc.switchToPage(i);
      // Deshabilita temporalmente el margen inferior: pie fijo sin salto automático.
      const margin=doc.page.margins.bottom;doc.page.margins.bottom=0;
      doc.image(verification.qr,left,doc.page.height-75,{width:52});
      if(issuer)doc.font("Helvetica-Bold").fontSize(8).fillColor("#35106B")
        .text("EMITIDO POR: "+issuer.name+" · "+issuer.department,left+64,doc.page.height-71,{width:width-64,align:"center",height:26,ellipsis:true});
      doc.font("Helvetica").fontSize(8).fillColor("#5B5264")
        .text(cutoff+" · "+code+" · "+displayTime(issuedAt)+" · Pág. "+(i-range.start+1)+" de "+range.count,left+64,doc.page.height-32,{width:width-64,align:"center",lineBreak:false});
      doc.page.margins.bottom=margin;
    }
  });
  await archiveVerification(q,verification,bytes,true);
  sendPDF(res,"acta-corte-"+folio("CC",b.id)+"-"+code,bytes);
}
// Concentrado de lectura: conserva los movimientos originales y añade históricos
// únicamente cuando no existe su movimiento de caja. Sin recalcular saldos ni escribir datos.
const ledgerCTE=`WITH ledger AS (
  SELECT 'PG'::text AS kind,m.payment_id AS origin_id,m.box_id,m.student_id,m.student_name,m.campus_id,m.campus_name,m.owner_user_id,m.owner_name,m.amount,m.method::text AS method,m.recorded_at,
    NULL::integer AS quantity,NULL::numeric AS unit_price,
    CASE WHEN p.id IS NULL THEN 'ELIMINADO' WHEN p.status::text IS DISTINCT FROM 'CONFIRMED' THEN COALESCE(p.status::text,'NO VIGENTE')
      WHEN p.amount IS DISTINCT FROM m.amount OR p.method::text IS DISTINCT FROM m.method OR p.student_id IS DISTINCT FROM m.student_id OR p.created_by IS DISTINCT FROM m.owner_user_id THEN 'MODIFICADO'
      ELSE 'CONFIRMED' END AS payment_status,
    EXISTS(SELECT 1 FROM itcc_cash_payment_events ev WHERE ev.payment_id=m.payment_id) AS changed, TRUE AS tracked
  FROM itcc_cash_movements m JOIN itcc_cash_boxes tb ON tb.id=m.box_id AND tb.test_voided_at IS NULL LEFT JOIN payments p ON p.id=m.payment_id
  WHERE ($1::int[] IS NULL OR m.campus_id=ANY($1))
  UNION ALL
  SELECT 'BE',x.sale_id,x.box_id,x.student_id,x.student_name,x.campus_id,x.campus_name,x.owner_user_id,x.owner_name,x.amount,x.method::text,x.recorded_at,x.quantity,x.unit_price,
    CASE WHEN e.id IS NULL THEN 'ELIMINADO' WHEN e.payment_status IS DISTINCT FROM 'PAID' THEN COALESCE(e.payment_status,'NO VIGENTE')
      WHEN e.total_amount IS DISTINCT FROM x.amount OR e.quantity IS DISTINCT FROM x.quantity OR e.unit_price IS DISTINCT FROM x.unit_price OR e.itcc_payment_method IS DISTINCT FROM x.method OR e.student_id IS DISTINCT FROM x.student_id OR e.created_by IS DISTINCT FROM x.owner_user_id THEN 'MODIFICADO'
      ELSE 'CONFIRMED' END, FALSE, TRUE
  FROM itcc_cash_extra_movements x JOIN itcc_cash_boxes tb ON tb.id=x.box_id AND tb.test_voided_at IS NULL LEFT JOIN extra_ticket_sales e ON e.id=x.sale_id
  WHERE ($1::int[] IS NULL OR x.campus_id=ANY($1))
  UNION ALL
  SELECT 'PG',p.id,NULL::integer,p.student_id,COALESCE(s.full_name,'Alumno '||p.student_id::text),s.campus_id,COALESCE(c.name,'Sin campus registrado'),p.created_by,COALESCE(u.username,'Sin usuario registrado'),p.amount,p.method::text,p.created_at::timestamptz,
    NULL::integer,NULL::numeric,COALESCE(p.status::text,'NO VIGENTE'),FALSE,FALSE
  FROM payments p LEFT JOIN students s ON s.id=p.student_id LEFT JOIN campuses c ON c.id=s.campus_id LEFT JOIN users u ON u.id=p.created_by
  WHERE ($1::int[] IS NULL OR s.campus_id=ANY($1)) AND NOT EXISTS(SELECT 1 FROM itcc_cash_movements m WHERE m.payment_id=p.id)
  UNION ALL
  SELECT 'BE',e.id,NULL::integer,e.student_id,COALESCE(s.full_name,'Alumno '||e.student_id::text),s.campus_id,COALESCE(c.name,'Sin campus registrado'),e.created_by,COALESCE(u.username,'Sin usuario registrado'),e.total_amount,e.itcc_payment_method,e.created_at::timestamptz,e.quantity,e.unit_price,
    CASE WHEN e.payment_status='PAID' THEN 'CONFIRMED' ELSE COALESCE(e.payment_status,'NO VIGENTE') END,FALSE,FALSE
  FROM extra_ticket_sales e LEFT JOIN students s ON s.id=e.student_id LEFT JOIN campuses c ON c.id=s.campus_id LEFT JOIN users u ON u.id=e.created_by
  WHERE ($1::int[] IS NULL OR s.campus_id=ANY($1)) AND NOT EXISTS(SELECT 1 FROM itcc_cash_extra_movements x WHERE x.sale_id=e.id)
), report_boxes AS (
  ${cutQuery} WHERE b.test_voided_at IS NULL AND ($1::int[] IS NULL OR b.campus_id=ANY($1) OR b.campus_id=0)
)`;
function optionalId(v){return v===undefined||v===""?null:id(v);}
function filterDate(v){
  if(v===undefined||v==="")return null;
  if(typeof v!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(v)||v<"1900-01-01"||v>"2100-12-31")fail(400,"Fecha no válida.");
  const d=new Date(v+"T00:00:00Z");
  if(!Number.isFinite(+d)||d.toISOString().slice(0,10)!==v)fail(400,"Fecha no válida.");
  return v;
}
function reportFilters(req){
  const u=req.session.user;
  const campus=optionalId(req.query.campus);
  if(campus&&!allowed(u,campus))fail(403,"Campus no autorizado.");
  const scope=campus?[campus]:admin(u)?null:[...new Set((u.campuses||[]).map(Number).filter(n=>Number.isInteger(n)&&n>0))];
  if(!admin(u)&&!scope.length)fail(403,"No tienes campus asignados.");
  const start=filterDate(req.query.from),end=filterDate(req.query.to);
  if(start&&end&&start>end)fail(400,"La fecha inicial debe ser anterior a la final.");
  const cut=String(req.query.cut||"").trim().replace(/^CC-/i,"");
  const owner=String(req.query.responsible||"").trim();
  if(owner.length>100)fail(400,"Responsable demasiado largo.");
  return {scope,campus,start,end,owner,box:cut?id(cut):null,period:optionalId(req.query.period),year:optionalId(req.query.year)};
}
async function readReport(f){
  const client=await pool.connect();
  try{
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '30s'");
    const result=await client.query(ledgerCTE+`
    SELECT l.*,b.campus_name AS box_campus_name,b.closed_at,b.manual_opened_at,b.handovers,b.efectivo,b.transfer,b.tarjeta,b.received_efectivo,b.received_transfer,b.received_tarjeta,
      COALESCE(to_jsonb(s)->>'matricula',to_jsonb(s)->>'student_number',to_jsonb(s)->>'registration_number','') AS matricula,
      gp.name AS current_period,gy.year AS current_year
    FROM ledger l
    LEFT JOIN report_boxes b ON b.id=l.box_id
    LEFT JOIN students s ON s.id=l.student_id
    LEFT JOIN graduation_periods gp ON gp.id=s.period_id
    LEFT JOIN graduation_years gy ON gy.id=s.year_id
    WHERE ($2::date IS NULL OR l.recorded_at >= ($2::date::timestamp AT TIME ZONE 'America/Matamoros'))
      AND ($3::date IS NULL OR l.recorded_at < (($3::date+1)::timestamp AT TIME ZONE 'America/Matamoros'))
      AND ($4::text IS NULL OR lower(l.owner_name)=lower($4))
      AND ($5::int IS NULL OR l.box_id=$5)
      AND ($6::int IS NULL OR s.period_id=$6)
      AND ($7::int IS NULL OR s.year_id=$7)
    ORDER BY l.recorded_at NULLS LAST,l.kind,l.origin_id LIMIT 10001
  `,[f.scope,f.start,f.end,f.owner||null,f.box,f.period,f.year]);
    await client.query("COMMIT");
    return result.rows;
  }catch(e){await client.query("ROLLBACK").catch(()=>{});throw e;}finally{client.release();}
}
// Consulta de solo lectura por ID histórico estable. No depende del campus actual del responsable.
async function readOwnerReport(ownerId,from,to){
  return (await q(ledgerCTE+`
    SELECT l.*, COALESCE(NULLIF(mp.owner_staff_label,''),NULLIF(mx.owner_staff_label,''),NULLIF(a.staff_label,''),l.owner_name) AS responsible_label
    FROM ledger l
    LEFT JOIN itcc_payment_responsibles a ON a.kind=l.kind AND a.origin_id=l.origin_id
    LEFT JOIN itcc_cash_movements mp ON l.kind='PG' AND mp.payment_id=l.origin_id
    LEFT JOIN itcc_cash_extra_movements mx ON l.kind='BE' AND mx.sale_id=l.origin_id
    WHERE COALESCE(a.owner_user_id,l.owner_user_id)=$2::integer
    AND ($3::date IS NULL OR l.recorded_at>=($3::date::timestamp AT TIME ZONE 'America/Matamoros'))
    AND ($4::date IS NULL OR l.recorded_at<(($4::date+1)::timestamp AT TIME ZONE 'America/Matamoros'))
    ORDER BY l.recorded_at,l.kind,l.origin_id LIMIT 10001`,[null,ownerId,from,to])).rows;
}
function reportState(r){
  return r.payment_status==="CONFIRMED"?(r.changed?"CONFIRMADO · REVISAR CAMBIOS":"CONFIRMADO"):r.payment_status==="MODIFICADO"?"MODIFICADO · REVISAR":statusText(r);
}
function reportEligible(r){return r.payment_status==="CONFIRMED"&&!r.changed;}
async function writeCampusExcel(res,rows,f,issuedAt){
  if(rows.length>10000)fail(413,"El concentrado supera 10,000 movimientos. Selecciona un intervalo de fechas menor.");
  const workbook=new ExcelJS.Workbook();
  workbook.creator="Universidad y Preparatoria ITCC";workbook.created=issuedAt;
  const columns=[["Folio",19],["Folio de corte",22],["ID alumno",12],["Matrícula (si existe)",20],["Alumno",38],["Campus",28],["Fecha",14],["Hora",13],["Concepto",22],["Cantidad boletos",18],["Precio unitario",17],["Importe original (MXN)",23],["Vigente sin alerta (MXN)",25],["Método de pago",21],["Usuario que acreditó",24],["Estado del pago",33],["Estado del corte",27],["Origen",25],["Periodo actual alumno",25],["Año académico actual",24],["Caja de cobro",33]];
  const toRow=r=>{
    const [date,clock]=reportDate(r.recorded_at);
    const [day,month,year]=date.split("/").map(Number);
    const [hour,minute,second]=clock.split(":").map(Number);
    const excelDate=date==="—"?null:new Date(Date.UTC(year,month-1,day));
    const excelClock=clock==="—"?null:(hour*3600+minute*60+second)/86400;
    return [folio(r.kind,r.origin_id),r.box_id?folio("CC",r.box_id):"Sin caja histórica",r.student_id??"",r.matricula||"",r.student_name||"",r.campus_name||"Sin campus registrado",excelDate,excelClock,r.kind==="PG"?"Abono / paquete":"Boletos extra",r.quantity==null?null:Number(r.quantity),r.unit_price==null?null:Number(r.unit_price),Number(r.amount||0),reportEligible(r)?Number(r.amount||0):0,r.method||"No registrado",r.owner_name||"Sin usuario",reportState(r),r.box_id?cutStatus(r):"Sin corte",r.tracked?"Movimiento de caja":"Histórico sin caja",r.current_period||"",r.current_year==null?"":String(r.current_year),r.box_id?(r.box_campus_name||"Caja registrada"):"Histórico sin caja"];
  };
  const sheets=[["Concentrado general",rows],["Pagos de paquetes",rows.filter(r=>r.kind==="PG")],["Ventas de boletos extra",rows.filter(r=>r.kind==="BE")]];
  for(const [name,entries] of sheets){
    const ws=workbook.addWorksheet(name);
    ws.columns=columns.map(([header,width])=>({width}));
    ws.addRow(["Universidad y Preparatoria ITCC — "+name]);ws.getRow(1).font={bold:true,size:13};
    ws.addRow(["Emitido (hora de Matamoros)",displayTime(issuedAt)]);
    ws.addRow(["Campus",f.campus?"ID "+f.campus:f.scope?"Campus autorizados":"Todos los campus","Desde",f.start||"Sin límite","Hasta",f.end||"Todos"]);
    ws.addRow(["Responsable",f.owner||"Todos","Corte",f.box?folio("CC",f.box):"Todos"]);
    ws.addRow(["Periodo actual (ID)",f.period||"Todos","Año académico actual (ID)",f.year||"Todos"]);
    const gross=entries.reduce((a,r)=>a+cents(r.amount),0)/100;
    const valid=entries.filter(reportEligible).reduce((a,r)=>a+cents(r.amount),0)/100;
    ws.addRow(["Movimientos",entries.length,"Total original",gross,"Vigente sin alertas",valid,"No vigente / revisar",(cents(gross)-cents(valid))/100]);
    [4,6,8].forEach(c=>ws.getRow(6).getCell(c).numFmt='"$"#,##0.00');
    ws.getRow(6).font={bold:true};
    ws.addRow(["Importes originales incluyen cancelados y cambios; NO equivalen a dinero vigente. Vigente sin alertas excluye registros no vigentes o con cambios."]);
    ws.addRow(["Históricos sin caja: campus, periodo y año según expediente actual; no se asignan retroactivamente a un corte. Métodos faltantes se indican como no registrados."]);
    ws.addRow(columns.map(c=>c[0]));ws.getRow(9).font={bold:true};
    ws.getRow(9).alignment={vertical:"middle",wrapText:true};ws.getRow(9).height=32;
    ws.views=[{state:"frozen",ySplit:9}];
    ws.autoFilter={from:{row:9,column:1},to:{row:Math.max(9,9+entries.length),column:columns.length}};
    for(const r of entries){
      const row=ws.addRow(toRow(r));
      row.getCell(7).numFmt="dd/mm/yyyy";row.getCell(8).numFmt="hh:mm:ss";
      [11,12,13].forEach(c=>row.getCell(c).numFmt='"$"#,##0.00');
    }
  }
  const bytes=Buffer.from(await workbook.xlsx.writeBuffer());
  const date=reportDate(issuedAt)[0].split("/").reverse().join("-");
  res.set("Content-Type","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.set("Content-Disposition",'attachment; filename="ITCC-concentrado-'+(f.campus?"campus-"+f.campus+"-":"")+date+'.xlsx"');
  res.set("X-Content-Type-Options","nosniff");res.send(bytes);
}
async function campusReportPage(req,res,page){
  const f=reportFilters(req);
  if(req.query.download==="1")return writeCampusExcel(res,await readReport(f),f,new Date());
  const [campuses,periods,years]=await Promise.all([
    q("SELECT id,name FROM campuses WHERE ($1::int[] IS NULL OR id=ANY($1)) ORDER BY name",[admin(req.session.user)?null:[...(req.session.user.campuses||[])].map(Number)]),
    q("SELECT id,name FROM graduation_periods ORDER BY id"),
    q("SELECT id,year FROM graduation_years ORDER BY year DESC")
  ]);
  const opts=(rows,sel,key="name")=>rows.map(r=>'<option value="'+esc(r.id)+'"'+(Number(r.id)===sel?' selected':'')+'>'+esc(r[key])+'</option>').join("");
  const body='<a class="btn btn-outline-secondary mb-3" href="/cash">Volver a cortes</a><div class="card card-body"><h3>Concentrado general de pagos por campus</h3><p>Descarga los abonos y ventas de boletos extra de los campus autorizados, incluyendo registros históricos que siguen existiendo. Las ventas históricas no se asignan a los cortes nuevos.</p><form method="get" action="/cash"><input type="hidden" name="report" value="1"><input type="hidden" name="download" value="1"><div class="row g-3">'+
  '<div class="col-md-6"><label class="form-label">Campus</label><select class="form-select" name="campus"><option value="">'+(admin(req.session.user)?"Todos los campus":"Mis campus autorizados")+'</option>'+opts(campuses.rows,f.campus)+'</select></div>'+
  '<div class="col-md-3"><label class="form-label">Desde (opcional)</label><input class="form-control" type="date" name="from" value="'+esc(f.start||"")+'"></div>'+
  '<div class="col-md-3"><label class="form-label">Hasta (opcional)</label><input class="form-control" type="date" name="to" value="'+esc(f.end||"")+'"></div>'+
  '<div class="col-md-6"><label class="form-label">Usuario responsable (exacto, opcional)</label><input class="form-control" name="responsible" maxlength="100" value="'+esc(f.owner)+'" placeholder="Ej. edercontreras"></div>'+
  '<div class="col-md-6"><label class="form-label">Folio de corte (opcional)</label><input class="form-control" name="cut" value="'+esc(f.box?folio("CC",f.box):"")+'" placeholder="CC-00000002"></div>'+
  '<div class="col-md-6"><label class="form-label">Periodo académico actual del alumno</label><select class="form-select" name="period"><option value="">Todos</option>'+opts(periods.rows,f.period)+'</select></div>'+
  '<div class="col-md-6"><label class="form-label">Año académico actual del alumno</label><select class="form-select" name="year"><option value="">Todos</option>'+opts(years.rows,f.year,"year")+'</select></div></div>'+
  '<p class="small text-muted mt-3">Sin fechas, se exporta todo lo registrado hasta el momento de la consulta (máximo 10,000 movimientos por archivo; para más, divide por fechas). Los filtros académicos usan el expediente actual, no una fotografía histórica. El Excel incluye estados y separa importes originales de importes vigentes sin alertas.</p><button class="btn btn-success" type="submit">Descargar concentrado Excel (.xlsx)</button></form></div>';
  page(req,res,"Concentrado general de pagos",body);
}
// Limpieza de puesta en marcha: exclusivamente cortes cerrados anteriores al 07/01/2027.
// No borra folios ni tablas. Mantiene trazabilidad, y no procesa automáticamente ningún corte.
const TEST_CUTOFF = new Date("2027-01-07T06:00:00.000Z"); // 00:00 de Matamoros
function testWindowOpen(){return Date.now()<TEST_CUTOFF.getTime();}
function testIds(value){
  if(value===undefined)return [];
  const list=Array.isArray(value)?value:[value];
  if(!list.length||list.length>100||list.some(v=>typeof v!=="string"||!/^\d+$/.test(v)))fail(400,"Selecciona de uno a 100 cortes específicos.");
  return [...new Set(list.map(id))].sort((a,b)=>a-b);
}
function eligibleTestBox(b){
  return !!b.closed_at&&!b.test_voided_at&&new Date(b.opened_at)<TEST_CUTOFF&&new Date(b.closed_at)<TEST_CUTOFF;
}
function testName(b){return folio("CC",b.id);}
async function testSnapshot(query,ids){
  const boxes=(await query(cutQuery+" WHERE b.id=ANY($1::int[]) ORDER BY b.id",[ids])).rows;
  if(boxes.length!==ids.length||boxes.some(b=>!eligibleTestBox(b)))fail(409,"Algún corte ya fue anulado, sigue abierto o no pertenece al periodo de pruebas.");
  const pays=(await query(`SELECT m.payment_id,m.box_id,m.student_id,m.student_name,m.campus_name,m.owner_user_id,m.owner_name,m.amount,m.method,m.recorded_at,
    p.id AS source_id,p.status::text AS source_status,p.student_id AS source_student,p.created_by AS source_user,p.amount AS source_amount,p.method::text AS source_method
    FROM itcc_cash_movements m LEFT JOIN payments p ON p.id=m.payment_id WHERE m.box_id=ANY($1::int[]) ORDER BY m.payment_id`,[ids])).rows;
  const sales=(await query(`SELECT x.sale_id,x.box_id,x.student_id,x.student_name,x.campus_name,x.owner_user_id,x.owner_name,x.quantity,x.unit_price,x.amount,x.method,x.recorded_at,
    e.id AS source_id,e.payment_status::text AS source_status,e.student_id AS source_student,e.created_by AS source_user,e.total_amount AS source_amount,e.quantity AS source_quantity,e.unit_price AS source_price,e.itcc_payment_method AS source_method
    FROM itcc_cash_extra_movements x LEFT JOIN extra_ticket_sales e ON e.id=x.sale_id WHERE x.box_id=ANY($1::int[]) ORDER BY x.sale_id`,[ids])).rows;
  const linked=(await query(`SELECT id,student_id,itcc_extra_sale_id,ticket_type,status,folio,used_at FROM graduation_tickets WHERE itcc_extra_sale_id=ANY($1::int[]) ORDER BY id`,[sales.map(x=>x.sale_id)])).rows;
  const handovers=(await query(`SELECT id,box_id,efectivo,transfer,tarjeta,receiver_id,created_at,evidence_sha256 FROM itcc_cash_handover WHERE box_id=ANY($1::int[]) ORDER BY id`,[ids])).rows;
  const students=[...new Set([...pays,...sales].map(x=>Number(x.student_id)))].sort((a,b)=>a-b);
  const studentInfo=(await query(`SELECT s.id,s.full_name,s.package_id,s.billing_active,s.graduation_active,s.graduation_status,
    GREATEST(0,COALESCE(s.contracted_package_price,p.cost,0)-COALESCE(s.discount_amount,0)) AS due,
    (SELECT COALESCE(SUM(amount),0) FROM payments WHERE student_id=s.id AND status='CONFIRMED') AS paid,
    EXISTS(SELECT 1 FROM graduation_refunds r WHERE r.student_id=s.id) AS has_refund
    FROM students s LEFT JOIN packages p ON p.id=s.package_id WHERE s.id=ANY($1::int[]) ORDER BY s.id`,[students])).rows;
  const otherTickets=(await query(`SELECT id,student_id,folio,ticket_type,status,used_at,created_at,itcc_extra_sale_id
    FROM graduation_tickets WHERE student_id=ANY($1::int[]) AND status IN ('AVAILABLE','USED')
      AND (itcc_extra_sale_id IS NULL OR NOT(itcc_extra_sale_id=ANY($2::int[]))) ORDER BY student_id,id`,[students,sales.map(x=>x.sale_id)])).rows;
  const problems=[];
  const payIds=[],saleIds=[],ticketIds=[],includedTestTickets=[];
  const commonChanged=x=>Number(x.source_student)!==Number(x.student_id)||Number(x.source_user)!==Number(x.owner_user_id)||cents(x.source_amount)!==cents(x.amount)||String(x.source_method||"").toLowerCase()!==String(x.method||"").toLowerCase();
  for(const x of pays){
    const f=folio("PG",x.payment_id);
    if(new Date(x.recorded_at)>=TEST_CUTOFF){problems.push(f+": registrado después del inicio oficial.");continue;}
    if(!x.source_id)continue; // Ya no existe en el origen; el folio de prueba queda resguardado en caja.
    if(commonChanged(x)){problems.push(f+": cambió respecto al registro original.");continue;}
    if(x.source_status==="CONFIRMED")payIds.push(x.payment_id);
    else if(!["CANCELED","CANCELLED"].includes(x.source_status))problems.push(f+": estado de pago no reconocido.");
  }
  for(const x of sales){
    const f=folio("BE",x.sale_id);
    const tickets=linked.filter(t=>Number(t.itcc_extra_sale_id)===Number(x.sale_id));
    if(new Date(x.recorded_at)>=TEST_CUTOFF){problems.push(f+": registrado después del inicio oficial.");continue;}
    if(tickets.some(t=>Number(t.student_id)!==Number(x.student_id)||t.ticket_type!=="EXTRA"||t.used_at||t.status==="USED"||!["CANCELLED","AVAILABLE"].includes(t.status))){problems.push(f+": contiene boletos usados o datos inconsistentes. Revisión manual.");continue;}
    if(!x.source_id){
      if(tickets.some(t=>t.status!=="CANCELLED"))problems.push(f+": venta eliminada con boletos todavía activos.");
      continue;
    }
    if(commonChanged(x)||Number(x.source_quantity)!==Number(x.quantity)||cents(x.source_price)!==cents(x.unit_price)){problems.push(f+": cambió respecto a la venta original.");continue;}
    if(x.source_status==="PAID"){
      if(tickets.length!==Number(x.quantity)||tickets.some(t=>t.status!=="AVAILABLE")){problems.push(f+": los boletos vinculados no coinciden con la venta.");continue;}
      saleIds.push(x.sale_id);ticketIds.push(...tickets.map(t=>t.id));
    }else if(x.source_status==="CANCELLED"){
      if(tickets.length!==Number(x.quantity)||tickets.some(t=>t.status!=="CANCELLED"))problems.push(f+": venta cancelada con boletos inconsistentes.");
    }else problems.push(f+": estado de venta no reconocido.");
  }
  const activeStudents=new Set([...pays.filter(x=>payIds.includes(x.payment_id)),...sales.filter(x=>saleIds.includes(x.sale_id))].map(x=>Number(x.student_id)));
  for(const sid of activeStudents){
    const s=studentInfo.find(x=>Number(x.id)===sid);
    if(!s){problems.push("Alumno ID "+sid+": expediente no encontrado.");continue;}
    if(s.has_refund||s.graduation_status==="REFUNDED"){problems.push("Alumno ID "+sid+": registra devolución; no se modifica automáticamente.");continue;}
    const adjustment=pays.filter(x=>Number(x.student_id)===sid&&payIds.includes(x.payment_id)).reduce((a,x)=>a+cents(x.amount),0);
    // No se toca un boleto ajeno a las pruebas. Si el pago de prueba fue el que
    // permitió liquidar, mostrar únicamente incluidos sin uso, emitidos durante
    // o después de los pagos seleccionados, para aprobación expresa del ADMIN.
    const other=otherTickets.filter(t=>Number(t.student_id)===sid);
    if(adjustment>0&&cents(s.paid)>=cents(s.due)&&cents(s.paid)-adjustment<cents(s.due)&&other.length){
      const selected=pays.filter(x=>Number(x.student_id)===sid&&payIds.includes(x.payment_id));
      const first=Math.min(...selected.map(x=>new Date(x.recorded_at).getTime()));
      const eligible=other.every(t=>t.ticket_type==="INCLUDED"&&t.status==="AVAILABLE"&&!t.used_at&&t.itcc_extra_sale_id==null&&t.created_at&&new Date(t.created_at).getTime()>=first&&new Date(t.created_at)<TEST_CUTOFF);
      if(!eligible){
        problems.push("Alumno ID "+sid+": la anulación reabre un saldo y tiene otros boletos utilizados, anteriores a los pagos de prueba o no vinculados. Requiere revisión individual.");
      }else{
        includedTestTickets.push(...other);
      }
    }
  }
  // Firma de los datos revisados: cualquier cambio posterior exige nueva vista previa.
  const snapshot={boxes,pays,sales,linked,handovers,studentInfo,otherTickets,payIds,saleIds,ticketIds,includedTestTickets,problems};
  const signature=crypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  return {...snapshot,signature};
}
async function applyTestVoid(req,ids,signature){
  if(!testWindowOpen())fail(403,"La limpieza de puesta en marcha terminó el 7 de enero de 2027.");
  await tx(async c=>{
    // Operación administrativa breve y excepcional: bloquea escrituras en las tablas
    // relacionadas durante la verificación y anulación. Si hay actividad, falla sin cambios.
    await c.query("LOCK TABLE students, packages, graduation_refunds, payments, extra_ticket_sales, graduation_tickets, itcc_cash_boxes, itcc_cash_movements, itcc_cash_extra_movements, itcc_cash_handover IN SHARE ROW EXCLUSIVE MODE");
    if(!testWindowOpen())fail(403,"La limpieza de puesta en marcha ya terminó.");
    const query=(sql,params)=>c.query(sql,params);
    const s=await testSnapshot(query,ids);
    if(s.signature!==signature)fail(409,"Los datos cambiaron desde la vista previa. Vuelve a revisar los cortes.");
    if(s.problems.length)fail(409,"No se efectuó ninguna anulación. Hay movimientos que requieren revisión individual.");
    if(s.includedTestTickets.length&&req.body.confirm_included!=="1")fail(400,"Confirma expresamente que los boletos incluidos listados son de prueba.");
    const u=req.session.user, reason="Prueba preoperativa ITCC, anulada por administración antes del inicio oficial del 07/01/2027";
    const p=await c.query("UPDATE payments SET status='CANCELED',canceled_by=$1,canceled_at=NOW(),cancel_reason=$2 WHERE id=ANY($3::int[]) AND status='CONFIRMED' RETURNING id",[u.id,reason,s.payIds]);
    if(p.rows.length!==s.payIds.length)fail(409,"Cambió un pago durante la limpieza.");
    const t=await c.query("UPDATE graduation_tickets SET status='CANCELLED',updated_at=NOW() WHERE id=ANY($1::int[]) AND status='AVAILABLE' AND ticket_type='EXTRA' RETURNING id",[s.ticketIds]);
    if(t.rows.length!==s.ticketIds.length)fail(409,"Cambió un boleto durante la limpieza.");
    const inc=await c.query("UPDATE graduation_tickets SET status='CANCELLED',itcc_test_voided_at=clock_timestamp(),updated_at=NOW() WHERE id=ANY($1::int[]) AND status='AVAILABLE' AND ticket_type='INCLUDED' AND used_at IS NULL AND itcc_test_voided_at IS NULL RETURNING id",[s.includedTestTickets.map(t=>t.id)]);
    if(inc.rows.length!==s.includedTestTickets.length)fail(409,"Cambió un boleto incluido durante la limpieza.");
    for(const ticket of s.includedTestTickets)await log(c,u,"VOID_ITCC_TEST_INCLUDED_TICKET","GRADUATION_TICKET",ticket.id,{reason,student_id:ticket.student_id,folio:ticket.folio,previous_status:"AVAILABLE",new_status:"CANCELLED"});
  const e=await c.query("UPDATE extra_ticket_sales SET payment_status='CANCELLED',notes=concat_ws(' | ',NULLIF(notes,''),$1::text) WHERE id=ANY($2::int[]) AND payment_status='PAID' RETURNING id",[reason,s.saleIds]);
    if(e.rows.length!==s.saleIds.length)fail(409,"Cambió una venta durante la limpieza.");
    for(const x of s.pays.filter(x=>s.payIds.includes(x.payment_id)))
      await log(c,u,"CANCEL_PAYMENT","PAYMENT",x.payment_id,{student_id:x.student_id,amount:x.amount,reason,test_box_id:x.box_id});
    for(const x of s.sales.filter(x=>s.saleIds.includes(x.sale_id)))
      await log(c,u,"CANCEL_EXTRA_TICKET_SALE","student",x.student_id,{sale_id:x.sale_id,total_amount:x.amount,reason,test_box_id:x.box_id,ticket_ids:s.linked.filter(t=>Number(t.itcc_extra_sale_id)===Number(x.sale_id)).map(t=>t.id)});
    const b=await c.query("UPDATE itcc_cash_boxes SET test_voided_at=clock_timestamp(),test_voided_by=$1,test_voided_by_name=$2 WHERE id=ANY($3::int[]) AND closed_at IS NOT NULL AND test_voided_at IS NULL RETURNING id",[u.id,u.username,ids]);
    if(b.rows.length!==ids.length)fail(409,"Cambió un corte durante la limpieza.");
    // Las ligas públicas de los comprobantes de prueba dejan de estar disponibles.
    await c.query("DELETE FROM itcc_cash_receipt_links WHERE (kind='PG' AND origin_id=ANY($1::int[])) OR (kind='BE' AND origin_id=ANY($2::int[]))",[s.pays.map(x=>x.payment_id),s.sales.map(x=>x.sale_id)]);
    for(const box of s.boxes)await log(c,u,"VOID_ITCC_TEST_CUT","CASHBOX",box.id,{reason,campus_id:box.campus_id,owner_user_id:box.owner_user_id,package_total:box.package_total,extra_total:box.extra_total,total:box.total,payment_ids:s.pays.filter(x=>Number(x.box_id)===Number(box.id)).map(x=>x.payment_id),sale_ids:s.sales.filter(x=>Number(x.box_id)===Number(box.id)).map(x=>x.sale_id),original_handover_ids:s.handovers.filter(x=>Number(x.box_id)===Number(box.id)).map(x=>x.id)});
  });
}
function testTable(boxes,selectable){
  return '<div class="table-responsive"><table class="table table-sm align-middle"><thead><tr>'+(selectable?'<th></th>':'')+'<th>Folio</th><th>Usuario</th><th>Campus</th><th>Cierre</th><th>Mov.</th><th>Importe original</th><th>Estado</th></tr></thead><tbody>'+boxes.map(b=>'<tr>'+(selectable?'<td><input class="form-check-input test-box" aria-label="Seleccionar '+testName(b)+'" type="checkbox" name="box" value="'+b.id+'"></td>':'')+'<td><a href="/cash/'+b.id+'">'+testName(b)+'</a></td><td>'+esc(b.owner_name)+'</td><td>'+esc(b.campus_name)+'</td><td>'+esc(time(b.closed_at))+'</td><td>'+b.n+'</td><td>'+money(b.total)+'</td><td>'+esc(cutStatus(b))+'</td></tr>').join("")+'</tbody></table></div>';
}
function testPreview(req,s){
  const pList=s.pays.map(x=>'<tr><td>'+folio("CC",x.box_id)+'</td><td>'+folio("PG",x.payment_id)+'</td><td>'+esc(x.student_name)+' (ID '+esc(x.student_id)+')</td><td>'+esc(x.campus_name)+'</td><td>'+esc(time(x.recorded_at))+'</td><td>'+esc(x.method)+'</td><td>'+money(x.amount)+'</td><td>'+esc(x.source_status||"Sin origen")+'</td></tr>').join("");
  const eList=s.sales.map(x=>'<tr><td>'+folio("CC",x.box_id)+'</td><td>'+folio("BE",x.sale_id)+'</td><td>'+esc(x.student_name)+' (ID '+esc(x.student_id)+')</td><td>'+esc(x.campus_name)+'</td><td>'+esc(time(x.recorded_at))+'</td><td>'+esc(x.quantity)+' x '+money(x.unit_price)+'</td><td>'+money(x.amount)+'</td><td>'+esc(x.source_status||"Sin origen")+'</td></tr>').join("");
  const header=cols=>'<thead><tr>'+cols.map(c=>'<th>'+esc(c)+'</th>').join("")+'</tr></thead>';
  const table=(list,cols)=>list?'<div class="table-responsive"><table class="table table-sm">'+header(cols)+'<tbody>'+list+'</tbody></table></div>':'<p class="text-muted">Sin movimientos de este tipo.</p>';
  const warnings=s.problems.length?'<div class="alert alert-danger"><strong>No se puede aplicar la limpieza:</strong><ul>'+s.problems.map(x=>'<li>'+esc(x)+'</li>').join("")+'</ul>Deselecciona estos cortes y revisa los casos señalados por separado.</div>':'';
  const incRows=s.includedTestTickets.map(t=>'<tr><td>'+esc(t.student_id)+'</td><td>'+esc(t.folio)+'</td><td>'+esc(time(t.created_at))+'</td><td>'+esc(t.status)+'</td></tr>').join("");
  const incReview=s.includedTestTickets.length?'<div class="alert alert-warning"><h5>Boletos incluidos que perderán validez</h5><p>La anulación de estos abonos reabre un saldo. Los QR y folios de la tabla se cancelarán permanentemente, pero cuando se liquide realmente el paquete el sistema podrá emitir nuevos boletos. Verifica que cada uno se generó solo como prueba.</p>'+table(incRows,["Alumno ID","Folio","Fecha de emisión","Estado"])+'</div>':'';
  const incConfirm=s.includedTestTickets.length?'<label class="form-check mb-3"><input type="checkbox" class="form-check-input" name="confirm_included" value="1" required> Confirmo que todos los boletos incluidos de la tabla anterior son de prueba, no se entregaron para un evento real y autorizo invalidar esos folios y QR.</label>':'';
  const submit=!s.problems.length&&testWindowOpen()?'<form method="post" action="/cash/tests/void" class="card card-body mt-3">'+csrfInput(req)+s.boxes.map(b=>'<input type="hidden" name="box" value="'+b.id+'">').join("")+'<input type="hidden" name="signature" value="'+s.signature+'"><div class="alert alert-warning">La operación cancelará únicamente los abonos y las ventas de prueba listados y los boletos extra vinculados y, si se muestran y autorizan expresamente, los incluidos de prueba. Los folios y evidencias originales quedarán archivados. No genera devoluciones ficticias ni cambia pagos históricos.</div><label class="form-check mb-2"><input type="checkbox" class="form-check-input" name="confirm" value="1" required> Confirmo que todos los cobros de estos cortes son ficticios y que no corresponde entregar ni devolver dinero real.</label>'+incConfirm+'<label class="form-label" for="confirmText">Escribe ANULAR PRUEBAS para confirmar</label><input id="confirmText" class="form-control" name="confirm_text" required autocomplete="off" maxlength="30"><button class="btn btn-danger mt-3" type="submit">Anular cortes seleccionados</button></form>':'';
  return '<a href="/cash?tests=1" class="btn btn-outline-secondary mb-3">Volver a seleccionar</a><h3>Revisión antes de anular pruebas</h3>'+testTable(s.boxes,false)+'<div class="card card-body mb-3"><p><strong>'+s.boxes.length+' corte(s), '+s.pays.length+' abono(s), '+s.sales.length+' venta(s) extra.</strong></p><p>Importe original de los cortes: '+money(s.boxes.reduce((a,b)=>a+cents(b.total),0)/100)+'</p><p>Por cancelar ahora: '+s.payIds.length+' abono(s), '+s.saleIds.length+' venta(s), '+s.ticketIds.length+' boleto(s) extra y '+s.includedTestTickets.length+' boleto(s) incluido(s) de prueba.</p><p>Recepciones de prueba conservadas en auditoría: '+s.handovers.length+'</p></div><h5>Abonos de paquetes</h5>'+table(pList,["Corte","Folio","Alumno","Campus","Fecha y hora","Método","Importe","Estado actual"])+'<h5>Ventas de boletos extra</h5>'+table(eList,["Corte","Folio","Alumno","Campus","Fecha y hora","Cantidad/precio","Importe","Estado actual"])+incReview+warnings+submit;
}
async function testPage(req,res,page){
  if(!admin(req.session.user))fail(403,"Solo el administrador general puede consultar las pruebas.");
  const ids=testIds(req.query.box);
  if(ids.length){
    if(!testWindowOpen())fail(403,"El periodo de limpieza terminó el 7 de enero de 2027.");
    const c=await pool.connect();
    let s;
    try{await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");await c.query("SET LOCAL statement_timeout = '30s'");s=await testSnapshot((sql,params)=>c.query(sql,params),ids);await c.query("COMMIT");}catch(e){await c.query("ROLLBACK").catch(()=>{});throw e;}finally{c.release();}
    return page(req,res,"Revisión de pruebas",testPreview(req,s));
  }
  const all=(await q(cutQuery+" WHERE b.test_voided_at IS NOT NULL OR (b.opened_at<$1 AND b.closed_at<$1) ORDER BY b.id",[TEST_CUTOFF])).rows;
  const candidates=all.filter(eligibleTestBox), archived=all.filter(b=>b.test_voided_at);
  const selectable=testWindowOpen()&&candidates.length;
  const status=req.query.done==="1"?'<div class="alert alert-success">Anulación registrada. Los cortes archivados ya no se incluyen en la caja operativa.</div>':'';
  page(req,res,"Cortes de prueba",'<a class="btn btn-outline-secondary mb-3" href="/cash">Volver a cortes</a><h3>Cortes de prueba · inicio oficial 7 de enero de 2027</h3>'+status+'<p>Solo se pueden seleccionar cajas cerradas anteriores al inicio oficial. La anulación deja evidencia permanente. Si hay una caja abierta, ciérrala primero. No necesitas inventar una recepción.</p>'+(selectable?'<form action="/cash" method="get"><input type="hidden" name="tests" value="1"><label class="form-check mb-2"><input type="checkbox" class="form-check-input" onchange="document.querySelectorAll(\'.test-box\').forEach(x=>x.checked=this.checked)"> Seleccionar todos los cortes elegibles</label>'+testTable(candidates,true)+'<button class="btn btn-warning" type="submit">Revisar cortes seleccionados</button></form>':!testWindowOpen()?'<div class="alert alert-info">La posibilidad de anular pruebas finalizó el 7 de enero; aquí solo puedes consultar el archivo.</div>':'<p>No quedan cortes de prueba cerrados elegibles.</p>')+'<div class="card card-body mt-3"><h5>Archivo de cortes anulados</h5>'+(archived.length?testTable(archived,false):'<p class="text-muted">Aún no hay cortes anulados.</p>')+'</div>');
}

// Simulador administrativo: sus datos viven exclusivamente en la sesión,
// sin acceso de escritura a las tablas de cobranza, alumnos, QR ni WhatsApp.
function practiceState(req){
  const s=req.session.itccCashPractice;
  return s&&s.owner===Number(req.session.user.id)?s:{owner:Number(req.session.user.id),boxes:[],next:1};
}
function practiceTotals(b){
  const packageTotal=b.moves.filter(m=>m.kind==="PG").reduce((n,m)=>n+m.cents,0);
  const extraTotal=b.moves.filter(m=>m.kind==="BE").reduce((n,m)=>n+m.cents,0);
  const byMethod=methods.map(method=>b.moves.filter(m=>m.method===method).reduce((n,m)=>n+m.cents,0));
  return {packageTotal,extraTotal,total:packageTotal+extraTotal,byMethod};
}
function practiceFolio(b){return "PRUEBA-CC-"+String(b.number).padStart(3,"0");}
function practiceTitle(b){return b.reconciledAt?"CONCILIADA":b.closedAt?"PENDIENTE DE RECEPCIÓN":"ABIERTA";}
const practiceMoney=n=>money(n/100);
function practiceAction(req){
  if(!admin(req.session.user))fail(403,"Solo administración puede usar el simulador.");
  checkCsrf(req);
  const s=practiceState(req), b=s.boxes.at(-1), action=req.body.action;
  if(action==="reset"){
    if(req.body.confirm!=="LIMPIAR SIMULACION")fail(400,"Escribe LIMPIAR SIMULACION para borrar solamente tus datos simulados.");
    delete req.session.itccCashPractice;
    return;
  }
  if(action==="open"){
    if(b&&!b.reconciledAt)fail(409,"Cierra y concilia el corte de prueba anterior antes de abrir otro.");
    if(s.boxes.length>=20)fail(400,"Límite de 20 cortes simulados. Puedes limpiar la simulación.");
    const campus=String(req.body.campus||"");
    if(!["Campus de prueba A","Campus de prueba B","Campus de prueba C"].includes(campus))fail(400,"Selecciona un campus ficticio.");
    s.boxes.push({number:s.next++,campus,openedAt:new Date().toISOString(),moves:[],closedAt:null,reconciledAt:null});
  }else{
    if(!b||String(b.number)!==req.body.box)fail(409,"Abre otra vez el simulador; cambió el corte actual.");
    if(action==="add"){
      if(b.closedAt)fail(409,"El corte de prueba está cerrado.");
      if(b.moves.length>=100)fail(400,"Límite de 100 movimientos simulados por corte.");
      const kind=req.body.kind, method=req.body.method, student=String(req.body.student||"");
      if(!["PG","BE"].includes(kind)||!methods.includes(method)||!["01","02","03"].includes(student))fail(400,"Selecciona un concepto, alumno y método válidos.");
      let qty=1, price=cents(amount(req.body.amount));
      if(kind==="BE"){qty=id(req.body.quantity);if(qty>50)fail(400,"Máximo 50 boletos simulados por movimiento.");}
      b.moves.push({n:b.moves.length+1,kind,method,student:"Alumno de prueba "+student,qty,price,cents:price*qty,at:new Date().toISOString()});
    }else if(action==="close"){
      if(b.closedAt)fail(409,"Este corte de prueba ya está cerrado.");
      b.closedAt=new Date().toISOString();
    }else if(action==="receive"){
      if(!b.closedAt||b.reconciledAt)fail(409,"El corte debe estar cerrado y pendiente.");
      const received=labels.map(k=>cents(amount(req.body[k],true))), t=practiceTotals(b);
      if(received.some((n,i)=>n!==t.byMethod[i]))fail(400,"El importe simulado no coincide con lo cobrado. Regresa y verifica los tres métodos.");
      b.received=received;b.reconciledAt=new Date().toISOString();
    }else fail(400,"Operación de simulación no válida.");
  }
  req.session.itccCashPractice=s;
}
async function practicePage(req,res,page){
  if(!admin(req.session.user))fail(403,"Solo administración puede usar el simulador.");
  const s=practiceState(req), b=s.boxes.at(-1);
  if(req.query.pdf!==undefined){
    const selected=s.boxes.find(x=>String(x.number)===String(req.query.pdf));
    if(!selected)fail(404,"Corte de prueba no encontrado.");
    const t=practiceTotals(selected);
    if(req.query.receipt!==undefined){
      const m=selected.moves.find(x=>String(x.n)===String(req.query.receipt));
      if(!m)fail(404,"Comprobante de prueba no encontrado.");
      const receipt="PRUEBA-"+m.kind+"-"+selected.number+"-"+m.n;
      return pdf(res,receipt,doc=>{
        heading(doc,"COMPROBANTE SIMULADO - SIN VALIDEZ",receipt);
        line(doc,"Advertencia","No acredita pagos ni recepción de dinero real.");
        line(doc,"Alumno ficticio",m.student);line(doc,"Campus ficticio",selected.campus);line(doc,"Fecha y hora",time(m.at));line(doc,"Concepto",m.kind==="PG"?"Abono a paquete":"Boletos extra");
        if(m.kind==="BE"){line(doc,"Cantidad",m.qty);line(doc,"Precio unitario",practiceMoney(m.price));}
        line(doc,"Método",m.method);line(doc,"Importe de prueba",practiceMoney(m.cents));
      });
    }
    return pdf(res,practiceFolio(selected),doc=>{
      heading(doc,"SIMULACIÓN - SIN VALIDEZ",practiceFolio(selected));
      line(doc,"Advertencia","No acredita pagos ni recepción de dinero real.");
      line(doc,"Campus ficticio",selected.campus);line(doc,"Administrador",req.session.user.username);
      line(doc,"Apertura",time(selected.openedAt));line(doc,"Cierre",time(selected.closedAt));line(doc,"Estado",practiceTitle(selected));
      line(doc,"Paquetes",practiceMoney(t.packageTotal));line(doc,"Boletos extra",practiceMoney(t.extraTotal));line(doc,"Total de prueba",practiceMoney(t.total));
      methods.forEach((m,i)=>line(doc,m,practiceMoney(t.byMethod[i])));
      doc.moveDown().font("Helvetica-Bold").fontSize(12).text("Detalle de movimientos simulados");
      selected.moves.forEach(m=>{if(doc.y>doc.page.height-100){doc.addPage();doc.font("Helvetica-Bold").fontSize(14).text("SIMULACIÓN - SIN VALIDEZ");}doc.font("Helvetica").fontSize(10).text("PRUEBA-"+m.kind+"-"+selected.number+"-"+m.n+" | "+m.student+" | "+time(m.at)+" | "+m.method+" | "+practiceMoney(m.cents));});
    });
  }
  const form=(action,html)=>'<form method="post" action="/cash/practice" class="card card-body mb-3">'+csrfInput(req)+'<input type="hidden" name="action" value="'+action+'">'+(b?'<input type="hidden" name="box" value="'+b.number+'">':'')+html+'</form>';
  const select=(name,items)=>'<select class="form-select" name="'+name+'">'+items.map(([v,n])=>'<option value="'+esc(v)+'">'+esc(n)+'</option>').join("")+'</select>';
  const input=(name,value="0")=>'<input class="form-control" name="'+name+'" type="number" min="0" max="99999999" step="0.01" value="'+value+'" required>';
  let controls="";
  if(!b||b.reconciledAt){
    controls=form("open",'<h5>Abrir caja simulada</h5><label>Campus ficticio</label>'+select("campus",["A","B","C"].map(x=>["Campus de prueba "+x,"Campus de prueba "+x]))+'<button class="btn btn-primary mt-3">Abrir caja de prueba</button>');
  }else if(!b.closedAt){
    const common='<label>Alumno ficticio</label>'+select("student",["01","02","03"].map(x=>[x,"Alumno de prueba "+x]))+'<label class="mt-2">Método</label>'+select("method",methods.map(x=>[x,x]));
    controls='<div class="row"><div class="col-md-6">'+form("add",'<h5>Registrar abono de prueba</h5><input type="hidden" name="kind" value="PG">'+common+'<label class="mt-2">Importe</label>'+input("amount","100")+'<button class="btn btn-primary mt-3">Simular abono</button>')+'</div><div class="col-md-6">'+form("add",'<h5>Registrar boletos extra de prueba</h5><input type="hidden" name="kind" value="BE">'+common+'<label class="mt-2">Cantidad</label><input class="form-control" type="number" min="1" max="50" name="quantity" value="1" required><label class="mt-2">Precio por boleto</label>'+input("amount","200")+'<button class="btn btn-primary mt-3">Simular venta extra</button>')+'</div></div>'+form("close",'<button class="btn btn-warning">Cerrar corte de prueba</button>');
  }else{
    controls=form("receive",'<h5>Conciliar corte de prueba</h5><p>Introduce las cantidades simuladas para practicar la comparación.</p>'+labels.map((k,i)=>'<label class="mt-2">'+methods[i]+' esperado: '+practiceMoney(practiceTotals(b).byMethod[i])+'</label>'+input(k)).join("")+'<button class="btn btn-success mt-3">Confirmar recepción simulada</button>');
  }
  const totals=b?practiceTotals(b):{packageTotal:0,extraTotal:0,total:0,byMethod:[0,0,0]};
  const current=b?'<p>'+practiceFolio(b)+' · '+esc(b.campus)+' · '+practiceTitle(b)+'</p><p>Paquetes: <strong>'+practiceMoney(totals.packageTotal)+'</strong> · Extras: <strong>'+practiceMoney(totals.extraTotal)+'</strong> · Total: <strong>'+practiceMoney(totals.total)+'</strong></p><p>Efectivo: '+practiceMoney(totals.byMethod[0])+' · Transferencia: '+practiceMoney(totals.byMethod[1])+' · Tarjeta: '+practiceMoney(totals.byMethod[2])+'</p>':'<p>No hay caja de prueba abierta.</p>';
  const moveRows=b?b.moves.map(m=>'<tr><td>'+esc(time(m.at))+'</td><td>'+esc(m.student)+'</td><td>'+ (m.kind==="PG"?"Abono":"Extra ("+m.qty+" × "+practiceMoney(m.price)+")")+'</td><td>'+esc(m.method)+'</td><td>'+practiceMoney(m.cents)+'</td><td><a href="/cash?practice=1&amp;pdf='+b.number+'&amp;receipt='+m.n+'">PDF de prueba</a></td></tr>').join(""):"";
  const detail=moveRows?'<div class="card card-body mb-3"><h5>Movimientos del corte simulado</h5><div class="table-responsive"><table class="table table-sm"><thead><tr><th>Fecha</th><th>Alumno ficticio</th><th>Concepto</th><th>Método</th><th>Importe</th><th>Comprobante</th></tr></thead><tbody>'+moveRows+'</tbody></table></div></div>':'';
  const history=s.boxes.map(x=>'<tr><td>'+practiceFolio(x)+'</td><td>'+esc(x.campus)+'</td><td>'+esc(time(x.openedAt))+'</td><td>'+practiceMoney(practiceTotals(x).total)+'</td><td>'+practiceTitle(x)+'</td><td><a href="/cash?practice=1&amp;pdf='+x.number+'">Descargar PDF de prueba</a></td></tr>').join("");
  page(req,res,"Modo de prueba · Cortes de caja",'<div class="alert alert-warning border-warning"><h3>MODO DE PRUEBA — SOLO ADMINISTRACIÓN</h3><p>Este simulador utiliza alumnos y campus ficticios. No registra abonos reales, no modifica saldos, no genera QR válidos, no envía WhatsApp y no se incluye en tus reportes oficiales. Solo conserva datos temporales en tu sesión. Sirve para practicar el flujo, no para comprobar las integraciones de producción.</p><a class="btn btn-outline-dark" href="/cash">Salir y volver a la caja real</a></div><div class="card card-body mb-3"><h5>Caja simulada</h5>'+current+'</div>'+controls+detail+'<div class="card card-body mb-3"><h5>Historial de cortes simulados</h5><div class="table-responsive"><table class="table table-sm"><thead><tr><th>Folio de prueba</th><th>Campus</th><th>Apertura</th><th>Total</th><th>Estado</th><th>Acta de prueba</th></tr></thead><tbody>'+history+'</tbody></table></div></div>'+form("reset",'<h5>Limpiar solo la simulación</h5><label>Escribe LIMPIAR SIMULACION</label><input class="form-control" name="confirm" autocomplete="off" required><button class="btn btn-outline-danger mt-3">Eliminar datos simulados</button>'));
}

function shareForm(req,r,kind){
  if(r.payment_status!=="CONFIRMED")return "";
  if(!/^\d{10,15}$/.test(String(r.student_phone||"").replace(/\D/g,"")))return '<p class="alert alert-warning mt-3">No hay teléfono válido. Descarga el PDF y entrégalo al alumno.</p>';
  return '<form class="mt-3" method="post" action="/finance/receipt-share/'+kind+'/'+(r.sale_id||r.payment_id)+'" target="_blank">'+csrfInput(req)+'<label class="form-check"><input class="form-check-input" type="checkbox" name="confirm_phone" value="1" required> Confirmo que '+esc(r.student_phone)+' pertenece al alumno y autorizó recibir su comprobante por WhatsApp.</label><button class="btn btn-success mt-2">Enviar comprobante por WhatsApp</button><p class="small text-muted mt-2">Abre el chat con una liga privada de descarga del PDF, sin acceso al portal. Confirma Enviar en WhatsApp. Si se habilitaron avisos automáticos, verifica antes si el alumno ya recibió el mensaje. Este botón sigue siendo manual.</p></form>';
}
export function registerCashControl(app,render,requireStudentPortal){
  registerSupervision(app,render,{readOwnerReport,cashRows:getCenterCashRows});
  const staff=[requireAuth,requireRole("ADMIN","CAJERO")];
  const uploadEvidence=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1,fields:10,fieldSize:4096}}).single("evidence");
  function evidenceMiddleware(req,res,next){
    uploadEvidence(req,res,e=>e?res.status(400).send("No se pudo cargar el archivo. Utiliza JPG, PNG o PDF de hasta 5 MB."):next());
  }
  const cashHandler=fn=>safe(async(req,res)=>{if(!isCashier(req.session.user))fail(403,"No autorizado.");await fn(req,res);});
  function page(req,res,title,body){render(req,res,"layout",{title,active:"cash",body});}
  // Buscador central: consultas exactas por folio. No accesible para cajeros.
  const traceTable=rows=>'<div class="table-responsive"><table class="table table-sm align-middle mb-0">'+rows.map(([k,v])=>'<tr><th scope="row" style="width:35%">'+esc(k)+'</th><td>'+esc(v??"—")+'</td></tr>').join("")+'</table></div>';
  const originalHistoryLink=code=>'/finance/trace/history/'+encodeURIComponent(code)+'.pdf';
  const historyIssueColumns="code,history_folio,student_id,student_name,campus_name,actor_user_id,actor_username,actor_name,actor_department,generated_at,total_due,total_paid,balance,sha256";
  const historyIssueResult=h=>'<div class="card card-body mb-3"><h5>Historial emitido</h5>'+traceTable([
    ["Código de emisión",h.code],["Folio del historial",h.history_folio],["Alumno / ID",h.student_name+" / "+h.student_id],
    ["Campus",h.campus_name],["Emitió",h.actor_name],["Área",h.actor_department],["Cuenta / ID",h.actor_username? h.actor_username+" / "+h.actor_user_id:"Portal estudiantil"],
    ["Fecha y hora de emisión",time(h.generated_at)],["Total al emitir",money(h.total_due)],["Abonado al emitir",money(h.total_paid)],["Saldo al emitir",money(h.balance)],
    ["SHA-256 del PDF original",h.sha256]
  ])+'<p class="small text-muted mt-2 mb-2">Este es el documento archivado en la fecha de emisión. No acredita que el saldo siga siendo el mismo actualmente.</p><a class="btn btn-primary align-self-start" href="'+originalHistoryLink(h.code)+'">Descargar PDF original</a></div>';
  app.get("/finance/trace",...staff,requireRole("ADMIN"),safe(async(req,res)=>{
    res.set("Cache-Control","private, no-store");
    const code=typeof req.query.code==="string"?req.query.code.trim().toUpperCase().slice(0,80):"";
    let result="";
    const detail=(title,fields,link="",label="Consultar documento registrado")=>'<div class="card card-body mb-3"><h5>'+esc(title)+'</h5>'+traceTable(fields)+(link?'<a class="btn btn-primary align-self-start mt-3" href="'+esc(link)+'">'+esc(label)+'</a>':"")+'</div>';
    if(code){
      const numeric=/^(PG|BE|CC|RC)-(\d{1,10})$/.exec(code);
      if(/^(AC|LQ)-[0-9]{6,19}$/.test(code)){
        const doc=(await q("SELECT code,origin_id,campus_name,generated_at,status_at_issue,sha256 FROM itcc_document_verifications WHERE code=$1 AND kind IN ('AC','LQ')",[code])).rows[0];
        if(doc)result=detail(code.startsWith("LQ")?"Constancia de liquidación archivada":"Acta de corte archivada",[["Código",doc.code],[code.startsWith("LQ")?"Alumno ID":"Corte",code.startsWith("LQ")?doc.origin_id:folio("CC",doc.origin_id)],["Campus",doc.campus_name],["Emisión",time(doc.generated_at)],["Estado al emitir",doc.status_at_issue],["Huella SHA-256",doc.sha256]],"/finance/document/"+code+".pdf","Descargar documento archivado");
      }else if(/^HE-(?:[0-9]{6,19}|[A-F0-9]{20})$/.test(code)){
        const h=(await q("SELECT "+historyIssueColumns+" FROM itcc_history_issues WHERE code=$1",[code])).rows[0];
        if(h)result=historyIssueResult(h);
      }else if(/^RE-(?:[0-9]{6,19}|[A-F0-9]{20})$/.test(code)){
        const re=(await q(`SELECT code,kind,origin_id,student_name,student_id,campus_name,amount,status_at_issue,receiver_name,receiver_department,receiver_note,actor_name,actor_department,generated_at,sha256 FROM itcc_receipt_reissues WHERE code=$1`,[code])).rows[0];
        if(re){
          const current=re.kind==="PG"?await getReceipt(re.origin_id):await getExtraReceipt(re.origin_id);
          const valid=current?.payment_status==="CONFIRMED";
          result=detail("Copia actualizada del comprobante",[
            ["Código de copia",re.code],["Folio de origen",folio(re.kind,re.origin_id)],["Alumno",re.student_name],["Campus",re.campus_name],["Importe",money(re.amount)],
            ["Responsable del cobro",re.receiver_name],["Área del responsable",re.receiver_department],["Nota de identidad",re.receiver_note||"Nombre guardado al cobrar"],
            ["Emitió la copia",re.actor_name],["Área de emisión",re.actor_department],["Emisión",time(re.generated_at)],["Estado al emitir",statusText({payment_status:re.status_at_issue})],["Estado actual",current?statusText(current):"NO VIGENTE"],["SHA-256",re.sha256]
          ],valid||re.status_at_issue!=="CONFIRMED"?"/finance/trace/reissue/"+encodeURIComponent(code)+".pdf":"","Descargar copia archivada");
          if(!valid)result+='<div class="alert alert-warning">El pago no está vigente. No aceptes esta copia como acreditación de pago.</div>';
          result+='<a href="/finance/trace?code='+encodeURIComponent(folio(re.kind,re.origin_id))+'">Abrir operación original</a>';
        }
      }else if(/^HP-\d{4}-\d{1,10}$/.test(code)){
        const st=(await q("SELECT s.id,s.full_name,c.name AS campus_name,s.billing_active,s.payment_history_status FROM students s LEFT JOIN campuses c ON c.id=s.campus_id WHERE UPPER(s.payment_history_folio)=$1",[code])).rows[0];
        const issues=(await q("SELECT "+historyIssueColumns+" FROM itcc_history_issues WHERE UPPER(history_folio)=$1 ORDER BY generated_at DESC LIMIT 100",[code])).rows;
        if(st||issues.length){
          if(st)result=detail("Folio de historial del alumno",[
            ["Folio",code],["Alumno / ID",st.full_name+" / "+st.id],["Campus actual",st.campus_name],
            ["Cobranza actual",st.billing_active?"Activa":"Inactiva"],["Estado del folio",st.payment_history_status||"—"]
          ]);
          result+='<h5>Emisiones registradas (hasta las 100 más recientes)</h5>'+(issues.length?issues.map(h=>'<div class="card card-body mb-2"><strong>'+esc(h.code)+'</strong><p class="mb-1">'+esc(time(h.generated_at))+' · '+esc(h.actor_name)+' · '+esc(h.campus_name)+'</p><a href="/finance/trace?code='+encodeURIComponent(h.code)+'">Consultar emisión exacta</a></div>').join(""):'<div class="alert alert-info">No existen emisiones archivadas con código HE. Los documentos anteriores a esta actualización no identificaban al emisor individual.</div>');
        }
      }else if(numeric && Number(numeric[2])>0 && Number(numeric[2])<=2147483647){
        const kind=numeric[1],n=Number(numeric[2]);
        if(kind==="PG"||kind==="BE"){
          let r=kind==="PG"?await getReceipt(n):await getExtraReceipt(n);
          if(!r && kind==="BE"){
            r=(await q(`SELECT e.id AS sale_id,e.student_id,s.full_name AS student_name,c.name AS campus_name,COALESCE(a.owner_user_id,e.created_by) AS owner_user_id,COALESCE(a.owner_username,u.username) AS owner_name,e.created_at AS recorded_at,e.total_amount AS amount,e.quantity,e.unit_price,e.itcc_payment_method AS method,CASE WHEN e.payment_status='PAID' THEN 'CONFIRMED' ELSE e.payment_status::text END AS payment_status,FALSE AS tracked, ${currentIdentityColumns} FROM extra_ticket_sales e LEFT JOIN students s ON s.id=e.student_id LEFT JOIN campuses c ON c.id=s.campus_id LEFT JOIN itcc_payment_responsibles a ON a.kind='BE' AND a.origin_id=e.id LEFT JOIN users u ON u.id=COALESCE(a.owner_user_id,e.created_by) WHERE e.id=$1`,[n])).rows[0];
          }
          if(r){
            let saved=null;
            if(r.tracked)saved=(await q(kind==="PG"?"SELECT sha256,generated_at FROM itcc_cash_receipt_files WHERE payment_id=$1":"SELECT sha256,generated_at FROM itcc_cash_extra_receipts WHERE sale_id=$1",[n])).rows[0];
            result=detail(kind==="PG"?"Comprobante de abono":"Comprobante de boletos extra",[
              ["Folio",folio(kind,n)],["Alumno / ID",(r.student_name||"—")+" / "+r.student_id],["Campus",r.campus_name],["Fecha y hora",time(r.recorded_at)],["Responsable al registrar",paymentResponsibility(r).name],["Área",paymentResponsibility(r).department],["Origen de identidad",paymentResponsibility(r).source],["Cuenta / ID",(r.owner_name||"—")+" / "+(r.owner_user_id||"—")],["Importe",money(r.amount)],["Método",r.method],["Estado actual",statusText(r)],...(kind==="BE"?[["Cantidad",r.quantity],["Precio unitario",money(r.unit_price)]]:[]),["Corte",r.tracked?folio("CC",r.box_id):"Histórico sin caja"],["SHA-256 del PDF original",saved?.sha256||"No archivado"]
            ],kind==="PG"?"/finance/receipts/"+n+".pdf":r.tracked?"/finance/extra-receipts/"+n+".pdf":"",r.payment_status==="CONFIRMED"?"Descargar comprobante / copia actualizada":"Descargar comprobante marcado no vigente");
            const responsibility=paymentResponsibility(r);
            if(!responsibility.identified && (r.owner_user_id||r.retained_user_id)){
              const accountId=Number(r.retained_user_id||r.owner_user_id);
              result+='<div class="alert alert-info">Para completar el nombre de la cuenta original, abre <a href="/settings/users/'+accountId+'/edit">Ajustes &gt; Editar usuario</a>. Si la cuenta existe, puedes actualizar el nombre aunque esté inactiva. El cobro conservará su responsable para futuras consultas.</div>';
            }
            if(!responsibility.identified && r.retained_username && r.retained_user_id){
              result+='<div class="card card-body mb-3"><h5>Completar responsable histórico</h5><p class="small">Solo si verificaste documentalmente quién recibió este pago de la cuenta <strong>'+esc(r.retained_username)+'</strong>. No cambia el importe, el folio ni el PDF original.</p><form method="POST" action="/finance/trace/responsible">'+csrfInput(req)+'<input type="hidden" name="kind" value="'+kind+'"><input type="hidden" name="origin_id" value="'+n+'"><label class="form-label">Nombre profesional completo</label><input class="form-control mb-2" name="staff_label" maxlength="145" required placeholder="Mtro. Nombre Apellidos"><label class="form-label">Área (si no estaba registrada)</label><select class="form-select mb-2" name="department"><option value="">Conservar área registrada</option><option>Coordinación de Finanzas</option><option>Coordinación General de Graduaciones</option></select><label class="form-check mb-2"><input class="form-check-input" type="checkbox" name="confirmed" value="1" required> Confirmo que verifiqué al responsable de este folio.</label><button class="btn btn-primary">Guardar responsable histórico</button></form></div>';
            }
            if(saved&&r.payment_status==="CONFIRMED")result+='<div class="mb-3"><a class="btn btn-outline-secondary" href="/finance/trace/original/'+kind+'/'+n+'.pdf">Descargar PDF original archivado (sin modificaciones)</a><p class="small text-muted">La copia actualizada tiene código RE y una huella independiente.</p></div>';
            const copies=(await q("SELECT code,actor_name,generated_at FROM itcc_receipt_reissues WHERE kind=$1 AND origin_id=$2 ORDER BY generated_at DESC LIMIT 100",[kind,n])).rows;
            if(copies.length)result+='<h5>Copias registradas</h5>'+copies.map(c=>'<div class="card card-body mb-2"><a href="/finance/trace?code='+encodeURIComponent(c.code)+'">'+esc(c.code)+'</a><small>'+esc(c.actor_name)+' · '+esc(time(c.generated_at))+'</small></div>').join("");
          }
        }else if(kind==="CC"){
          const b=(await q(cutQuery+" WHERE b.id=$1",[n])).rows[0];
          if(b)result=detail("Corte de caja",[
            ["Folio",folio("CC",b.id)],["Campus",b.campus_name],["Responsable",historicalName(b.owner_staff_label,b.owner_name)],["Usuario / ID",b.owner_name+" / "+b.owner_user_id],["Apertura",time(b.opened_at)],["Cierre",time(b.closed_at)],["Cerró",historicalName(b.closed_staff_label,b.closed_by_name)],["Paquetes",money(b.package_total)],["Extras",money(b.extra_total)],["Importe total",money(b.total)],["Estado actual",cutStatus(b)]
          ],"/cash/"+b.id,"Abrir detalle y acta de corte");
        }else{
          const h=(await q("SELECT h.id,h.box_id,h.receiver_id,h.receiver_name,h.receiver_staff_label,h.created_at,h.efectivo,h.transfer,h.tarjeta,b.campus_name FROM itcc_cash_handover h JOIN itcc_cash_boxes b ON b.id=h.box_id WHERE h.id=$1",[n])).rows[0];
          if(h)result=detail("Recepción de corte",[
            ["Folio",folio("RC",h.id)],["Corte",folio("CC",h.box_id)],["Campus",h.campus_name],["Recibió",historicalName(h.receiver_staff_label,h.receiver_name)],["Usuario / ID",h.receiver_name+" / "+h.receiver_id],["Fecha y hora",time(h.created_at)],["Efectivo",money(h.efectivo)],["Transferencia",money(h.transfer)],["Tarjeta",money(h.tarjeta)]
          ],"/cash/"+h.box_id,"Abrir corte y evidencia");
        }
      }else result='<div class="alert alert-warning">Escribe un folio completo de pago, venta extra, historial, emisión, corte o recepción.</div>';
      if(!result)result='<div class="alert alert-warning">No existe un registro con ese código. No aceptes el documento sin revisarlo.</div>';
      await log({query:q},req.session.user,"TRACE_DOCUMENT","DOCUMENT",null,{code,found:!!result&&!result.includes("No existe un registro")&&!result.includes("Escribe un folio completo")});
    }
    render(req,res,"layout",{title:"Rastreo de comprobantes",active:"trace",body:'<h3>Rastreo de comprobantes</h3><p class="text-muted">Consulta los folios reales registrados por el sistema. Solo Administración General.</p><form class="card card-body mb-3" method="GET" action="/finance/trace"><label class="form-label" for="traceCode">Folio o código de emisión</label><div class="input-group"><input id="traceCode" class="form-control" name="code" maxlength="80" value="'+esc(code)+'" placeholder="PG-00001267 o HE-..." required><button class="btn btn-primary">Rastrear</button></div><p class="form-text mb-0">PG: abonos · BE: extras · HP: historial · HE: emisión de historial · RE: copia de comprobante · CC: corte · AC: acta emitida · LQ: liquidación · RC: recepción.</p></form>'+result});
  }));
  // Confirmación individual, únicamente para un cobro antiguo con cuenta original conservada.
  // No permite sobrescribir un nombre documentado ni modificar el pago.
  app.post("/finance/trace/responsible",...staff,requireRole("ADMIN"),safe(async(req,res)=>{
    checkCsrf(req);
    const u=req.session.user;
    if(!admin(u))fail(403,"Solo Administración General.");
    const kind=req.body.kind;
    if(!["PG","BE"].includes(kind)||req.body.confirmed!=="1")fail(400,"Confirma el folio y su identidad.");
    const originId=id(req.body.origin_id);
    const name=typeof req.body.staff_label==="string"?req.body.staff_label.trim().replace(/\s+/gu," "):"";
    const dept=req.body.department||null;
    if(!name||name.length>145||/[\p{C}<>]/u.test(name)||![null,"Coordinación de Finanzas","Coordinación General de Graduaciones"].includes(dept))fail(400,"Nombre o área no válidos.");
    await tx(async c=>{
      const old=(await c.query("SELECT * FROM itcc_payment_responsibles WHERE kind=$1 AND origin_id=$2 FOR UPDATE",[kind,originId])).rows[0];
      if(!old||!old.owner_user_id||!old.owner_username||old.staff_label)fail(409,"La identidad ya está registrada o no se conserva una cuenta original verificable.");
      const known=(await c.query(kind==="PG"?"SELECT owner_staff_label FROM itcc_cash_movements WHERE payment_id=$1":"SELECT owner_staff_label FROM itcc_cash_extra_movements WHERE sale_id=$1",[originId])).rows[0];
      if(known?.owner_staff_label)fail(409,"Este pago ya tiene un responsable registrado.");
      const changed=await c.query("UPDATE itcc_payment_responsibles SET staff_label=$1,staff_department=COALESCE(staff_department,$2),identity_source='ADMIN_CONFIRMED' WHERE kind=$3 AND origin_id=$4 AND staff_label IS NULL RETURNING origin_id",[name,dept,kind,originId]);
      if(!changed.rows.length)fail(409,"La identidad ya fue registrada.");
      await log(c,u,"CONFIRM_HISTORICAL_PAYMENT_RESPONSIBLE","PAYMENT_RESPONSIBLE",originId,{kind,folio:folio(kind,originId),original_account_id:old.owner_user_id,original_username:old.owner_username,staff_label:name,staff_department:old.staff_department||dept});
    });
    res.redirect(303,"/finance/trace?code="+encodeURIComponent(folio(kind,originId)));
  }));
  app.get("/finance/trace/history/:code.pdf",...staff,requireRole("ADMIN"),safe(async(req,res)=>{
    const code=String(req.params.code||"").toUpperCase();
    if(!/^HE-(?:[0-9]{6,19}|[A-F0-9]{20})$/.test(code))fail(404,"Documento no disponible.");
    const r=(await q("SELECT pdf_bytes,sha256 FROM itcc_history_issues WHERE code=$1",[code])).rows[0];
    if(!r)fail(404,"Documento no disponible.");
    if(crypto.createHash("sha256").update(r.pdf_bytes).digest("hex")!==r.sha256)fail(409,"El archivo no coincide con su huella. Revisa la integridad.");
    await log({query:q},req.session.user,"DOWNLOAD_ORIGINAL_HISTORY","DOCUMENT",null,{code});
    res.set("Cache-Control","private, no-store");sendPDF(res,"historial-original-"+code,r.pdf_bytes);
  }));
  app.get("/finance/trace/original/:kind/:id.pdf",...staff,requireRole("ADMIN"),safe(async(req,res)=>{
    const kind=req.params.kind,originId=id(req.params.id);
    if(!["PG","BE"].includes(kind))fail(404,"Documento no disponible.");
    const current=kind==="PG"?await getReceipt(originId):await getExtraReceipt(originId);
    if(current?.payment_status!=="CONFIRMED")fail(409,"La operación no está vigente; consulta la copia marcada no vigente.");
    const original=(await q(kind==="PG"?"SELECT pdf_bytes,sha256 FROM itcc_cash_receipt_files WHERE payment_id=$1":"SELECT pdf_bytes,sha256 FROM itcc_cash_extra_receipts WHERE sale_id=$1",[originId])).rows[0];
    if(!original)fail(404,"No existe un PDF original archivado.");
    if(crypto.createHash("sha256").update(original.pdf_bytes).digest("hex")!==original.sha256)fail(409,"El documento original no coincide con su huella.");
    await log({query:q},req.session.user,"DOWNLOAD_ORIGINAL_RECEIPT","DOCUMENT",originId,{kind});
    sendPDF(res,"original-"+folio(kind,originId),original.pdf_bytes);
  }));
  app.get("/finance/trace/reissue/:code.pdf",...staff,requireRole("ADMIN"),safe(async(req,res)=>{
    const code=String(req.params.code||"").toUpperCase();
    if(!/^RE-(?:[0-9]{6,19}|[A-F0-9]{20})$/.test(code))fail(404,"Copia no disponible.");
    const re=(await q("SELECT kind,origin_id,status_at_issue,pdf_bytes,sha256 FROM itcc_receipt_reissues WHERE code=$1",[code])).rows[0];
    if(!re)fail(404,"Copia no disponible.");
    const current=re.kind==="PG"?await getReceipt(re.origin_id):await getExtraReceipt(re.origin_id);
    if(re.status_at_issue==="CONFIRMED"&&current?.payment_status!=="CONFIRMED")fail(409,"La operación ya no está vigente. Consulta su comprobante actualizado.");
    if(crypto.createHash("sha256").update(re.pdf_bytes).digest("hex")!==re.sha256)fail(409,"La copia archivada no coincide con su huella.");
    await log({query:q},req.session.user,"DOWNLOAD_RECEIPT_REISSUE","DOCUMENT",null,{code});
    sendPDF(res,"copia-archivada-"+code,re.pdf_bytes);
  }));
  app.get("/cash/open",...staff,cashHandler(async(req,res)=>{
    const u=req.session.user;
    const campuses=admin(u)?[{id:GENERAL_SCOPE,name:GENERAL_NAME}]:(await q("SELECT id,name FROM campuses WHERE active=true AND id=ANY($1::int[]) ORDER BY name",[(u.campuses||[]).map(Number)])).rows;
    const latest=(await q("SELECT DISTINCT ON (campus_id) z.*, (z.n>0) AS has_payments FROM ("+cutQuery+" WHERE b.owner_user_id=$1 AND b.test_voided_at IS NULL) z ORDER BY campus_id,id DESC",[u.id])).rows;
    const selected=admin(u)?String(GENERAL_SCOPE):String(req.query.campus||"");
    campuses.sort((a,b)=>(String(b.id)===selected)-(String(a.id)===selected));
    const cards=campuses.map(c=>{
      const old=latest.find(b=>Number(b.campus_id)===Number(c.id));
      const active=old && !old.closed_at && old.manual_opened_at;
      const pending=old && !old.closed_at && !active;
      const needsReception=old && old.closed_at && !reconciled(old);
      const state=needsReception?"Corte "+folio("CC",old.id)+" pendiente de recepción administrativa":active?"Caja abierta "+folio("CC",old.id):pending?"Confirma la apertura de la caja existente "+folio("CC",old.id)+(old.has_payments?" (con abonos previos, se conservan)":""):"Sin caja abierta · Saldo inicial $0.00";
      const form=needsReception?'<a class="btn btn-outline-warning" href="/cash/'+old.id+'">Consultar corte pendiente</a>':active?'<a class="btn btn-primary" href="/finance/collect">Continuar cobranza</a> <a class="btn btn-outline-secondary" href="/cash/'+old.id+'">Ver caja</a>':'<form method="post" action="/cash/open">'+csrfInput(req)+'<input type="hidden" name="campus_id" value="'+c.id+'"><input type="hidden" name="expected_id" value="'+(old?.id||0)+'"><input type="hidden" name="expected_closed" value="'+(old?.closed_at?"1":"0")+'"><button class="btn btn-primary" type="submit">'+(pending?"Confirmar apertura":"Abrir caja")+'</button></form>';
      return '<div class="col-md-6"><div class="card card-body h-100"><h5>'+esc(c.name)+'</h5><p>'+esc(state)+'</p>'+form+'</div></div>';
    }).join("");
    const legacy=admin(u)?latest.filter(b=>Number(b.campus_id)>0&&(!b.closed_at||!reconciled(b))):[];
    const legacyNotice=legacy.length?'<div class="alert alert-warning mt-3"><strong>Cortes anteriores por campus</strong><p class="mb-1">Se conservan separados. No recibirán nuevos cobros tuyos; revisa y cierra o concilia cada corte pendiente sin trasladar sus movimientos.</p>'+legacy.map(b=>'<div><a href="/cash/'+b.id+'">'+esc(b.campus_name)+' · '+folio("CC",b.id)+'</a> · '+esc(cutStatus(b))+'</div>').join("")+'</div>':"";
    page(req,res,"Apertura de caja",'<div class="card card-body mb-3"><h3>Apertura de caja</h3><p class="mb-1">Responsable: <strong>'+esc(u.username)+'</strong></p><p class="mb-0">'+(admin(u)?"Tu caja general recibe abonos y ventas de boletos extra de todos los campus, sin agregar movimientos a las cajas de las coordinaciones. Cada cobro conserva el campus del alumno. Abre una sola caja, ciérrala al terminar tu jornada y concilia el corte antes de abrir otro.":"Abre tu caja antes de operar. Los abonos y las ventas extra se acumulan hasta que cierres el corte, aunque pasen varios días. Para abrir una nueva caja, administración debe confirmar la recepción de la anterior. Si una caja está abierta, continúa con la misma al volver a iniciar sesión.")+'</p></div><div class="row g-3">'+(cards||'<div class="alert alert-warning">No tienes campus activos asignados. Contacta al administrador.</div>')+'</div>'+legacyNotice+'<div class="mt-3 d-flex gap-2"><a class="btn btn-outline-secondary" href="/cash">Consultar cortes</a><a class="btn btn-outline-secondary" href="/logout">Cerrar sesión</a></div>');
  }));
  app.post("/cash/open",...staff,cashHandler(async(req,res)=>{
    checkCsrf(req);const u=req.session.user;
    const requested=String(req.body.campus_id??"");
    if(admin(u)&&requested!=="0")fail(409,"Administración General cobra desde su caja general. Vuelve a abrir la pantalla de apertura.");
    if(!admin(u)&&requested==="0")fail(403,"La Caja de Administración General es exclusiva de ADMIN.");
    const campusId=admin(u)?GENERAL_SCOPE:id(req.body.campus_id);
    const identity=requireStaffName(u);
    if(!allowed(u,campusId)) fail(403,"Campus no autorizado.");
    const expected=String(req.body.expected_id ?? "");
    if(!/^\d+$/.test(expected)||!["0","1"].includes(req.body.expected_closed))fail(400,"Formulario vencido. Vuelve a abrir Mi caja.");
    await tx(async c=>{
      const campus=admin(u)?{id:GENERAL_SCOPE,name:GENERAL_NAME}:(await c.query("SELECT id,name FROM campuses WHERE id=$1 AND active=true",[campusId])).rows[0];
      if(!campus)fail(409,"Campus no disponible.");
      await lockBox(c,u.id,campusId);
      const last=(await c.query("SELECT * FROM itcc_cash_boxes WHERE owner_user_id=$1 AND campus_id=$2 AND test_voided_at IS NULL ORDER BY id DESC LIMIT 1 FOR UPDATE",[u.id,campusId])).rows[0];
      if(last && !last.closed_at && last.manual_opened_at)return;
      if(String(last?.id||0)!==expected || (last?.closed_at?"1":"0")!==req.body.expected_closed) fail(409,"La caja cambió desde que abriste esta pantalla. Vuelve a entrar a Apertura de caja.");
      if(last?.closed_at){
        const prior=(await c.query(cutQuery+" WHERE b.id=$1",[last.id])).rows[0];
        if(!reconciled(prior))fail(409,"Administración debe confirmar la recepción del corte anterior antes de abrir una nueva caja.");
      }
      let boxId;
      if(last && !last.closed_at){
        const has=(await c.query("SELECT (EXISTS(SELECT 1 FROM itcc_cash_movements WHERE box_id=$1) OR EXISTS(SELECT 1 FROM itcc_cash_extra_movements WHERE box_id=$1)) AS has_payments",[last.id])).rows[0].has_payments;
        // Las cajas de la versión anterior con cobros conservan su fecha y todos sus importes.
        await c.query("UPDATE itcc_cash_boxes SET manual_opened_at=clock_timestamp(), opened_at=CASE WHEN $2 THEN opened_at ELSE clock_timestamp() END WHERE id=$1",[last.id,has]);
        boxId=last.id;
      }else{
        boxId=(await c.query("INSERT INTO itcc_cash_boxes(owner_user_id,owner_name,campus_id,campus_name,manual_opened_at,owner_staff_label,owner_staff_department) VALUES($1,$2,$3,$4,clock_timestamp(),$5,$6) RETURNING id",[u.id,u.username,campusId,campus.name,identity.name,identity.department])).rows[0].id;
      }
      await log(c,u,"OPEN_ITCC_CASH","CASHBOX",boxId,{campus_id:campusId,initial_balance:0,scope:admin(u)?"ADMIN_GENERAL":"CAMPUS",confirmed_existing:!!(last&&!last.closed_at)});
    });
    res.redirect(303,"/finance/collect");
  }));
  app.get("/finance/receipts/:id.pdf",...staff,safe(async(req,res)=>{
    const r=await getReceipt(id(req.params.id));
    if(!r) fail(404,"Pago no encontrado.");
    if(!staffReceiptAccess(req.session.user,r)) fail(403,"No autorizado.");
    await receiptPDF(res,r,req.query.inline==="1",requireStaffName(req.session.user));
  }));
  app.get("/finance/receipts/:id",...staff,safe(async(req,res)=>{
    const r=await getReceipt(id(req.params.id));
    if(!r) fail(404,"Pago no encontrado.");
    if(!staffReceiptAccess(req.session.user,r)) fail(403,"No autorizado.");
    const pdfUrl="/finance/receipts/"+r.payment_id+".pdf";
    const fileName="comprobante-"+folio("PG",r.payment_id)+".pdf";
    const share=r.payment_status==="CONFIRMED"?'<button id="shareReceipt" class="btn btn-success" type="button" disabled>Preparando PDF para compartir…</button>':"";
    const help=r.payment_status==="CONFIRMED"?'<p class="text-muted mt-3" id="shareHelp">En un dispositivo compatible, comparte el PDF y elige el alumno en WhatsApp. Si no es compatible, descárgalo y adjúntalo manualmente al chat.</p>':"";
    const script=r.payment_status==="CONFIRMED"?`<script>
    (function(){
      const b=document.getElementById("shareReceipt"),info=document.getElementById("shareHelp");
      let file;
      fetch(${JSON.stringify(pdfUrl)},{credentials:"same-origin",cache:"no-store"})
      .then(function(r){if(!r.ok||!(r.headers.get("content-type")||"").includes("application/pdf"))throw Error("PDF no disponible");return r.blob();})
      .then(function(blob){
        file=new File([blob],${JSON.stringify(fileName)},{type:"application/pdf"});
        if(navigator.share && navigator.canShare && navigator.canShare({files:[file]})){
          b.disabled=false;b.textContent="Compartir comprobante PDF";
        }else{b.textContent="Compartir PDF no disponible en este navegador";info.textContent="Descarga el PDF y adjúntalo al chat del alumno en WhatsApp. El botón Abrir chat solo prepara el mensaje.";}
      }).catch(function(){b.textContent="No se pudo preparar el PDF; usa Descargar";});
      b.addEventListener("click",function(){
        if(!file||!navigator.share)return;
        navigator.share({files:[file],title:"Comprobante de pago ITCC"}).catch(function(e){if(e.name!=="AbortError")info.textContent="No se pudo compartir. Descarga el PDF y adjúntalo manualmente."});
      });
    })();
    </script>`:"";
    page(req,res,"Comprobante de pago",'<div class="card"><div class="card-body"><h3>'+esc(folio("PG",r.payment_id))+'</h3><p>'+esc(r.student_name)+' · '+esc(r.campus_name)+'</p><h2>'+money(r.amount)+'</h2><p>'+esc(r.method)+' · '+esc(time(r.recorded_at))+' · '+esc(statusText(r))+'</p>'+(r.total_paid_after!=null?'<p>Total abonado al registrar: '+money(r.total_paid_after)+' · '+balanceLabel(r.balance_after)+': '+balanceAmount(r.balance_after)+'</p>':'')+(r.tracked?'<p>Caja '+esc(folio("CC",r.box_id))+'</p>':'<p>Pago histórico, fuera de cortes nuevos.</p>')+'<div class="d-flex flex-wrap gap-2"><a class="btn btn-primary" href="'+pdfUrl+'">Descargar comprobante PDF</a><a class="btn btn-outline-primary" target="_blank" rel="noopener" href="'+pdfUrl+'?inline=1">Ver / imprimir PDF</a>'+share+'<a class="btn btn-outline-secondary" href="/finance/collect">Registrar otro abono</a><a class="btn btn-outline-secondary" href="/cash">Cortes de caja</a></div>'+help+shareForm(req,r,"PG")+'</div></div>'+script);
  }));
  app.get("/finance/extra-receipts/:id.pdf",...staff,safe(async(req,res)=>{
    const r=await getExtraReceipt(id(req.params.id));
    if(!r)fail(404,"Comprobante no encontrado.");
    if(!staffReceiptAccess(req.session.user,r))fail(403,"No autorizado.");
    sendPDF(res,"comprobante-"+folio("BE",r.sale_id),await receiptDocument(r,requireStaffName(req.session.user)),req.query.inline==="1");
  }));
  app.get("/finance/extra-receipts/:id",...staff,safe(async(req,res)=>{
    const r=await getExtraReceipt(id(req.params.id));
    if(!r)fail(404,"Comprobante no encontrado.");
    if(!staffReceiptAccess(req.session.user,r))fail(403,"No autorizado.");
    page(req,res,"Comprobante de boletos extra",'<div class="card card-body"><h3>'+folio("BE",r.sale_id)+'</h3><p>'+esc(r.student_name)+' · '+esc(r.campus_name)+'</p><h3>'+money(r.amount)+'</h3><p>'+r.quantity+' boletos x '+money(r.unit_price)+' · '+esc(r.method)+' · '+esc(statusText(r))+'</p><div class="d-flex flex-wrap gap-2"><a class="btn btn-primary" href="/finance/extra-receipts/'+r.sale_id+'.pdf">Descargar comprobante PDF</a><a class="btn btn-outline-primary" href="/finance/extra-receipts/'+r.sale_id+'.pdf?inline=1">Ver / imprimir</a><a class="btn btn-outline-secondary" href="/students/'+r.student_id+'/extra-tickets">Volver a boletos extra</a></div>'+shareForm(req,r,"BE")+'</div>');
  }));
  app.post("/finance/receipt-share/:kind/:id",...staff,safe(async(req,res)=>{
    checkCsrf(req);
    const kind=req.params.kind;
    if(!["PG","BE"].includes(kind))fail(404,"Comprobante no encontrado.");
    const pid=id(req.params.id),r=kind==="PG"?await getReceipt(pid):await getExtraReceipt(pid);
    if(!r||!staffReceiptAccess(req.session.user,r))fail(403,"No autorizado.");
    if(r.payment_status!=="CONFIRMED")fail(409,"El comprobante no está vigente.");
    const phone=String(r.student_phone||"").replace(/\D/g,"");
    if(!/^\d{10,15}$/.test(phone)||req.body.confirm_phone!=="1")fail(400,"Verifica el teléfono y confirma autorización de envío.");
    const token=crypto.randomBytes(32).toString("hex");
    const hash=crypto.createHash("sha256").update(token).digest("hex");
    await tx(async c=>{
      await c.query("INSERT INTO itcc_cash_receipt_links(token_hash,kind,origin_id,expires_at) VALUES($1,$2,$3,NOW()+INTERVAL '7 days')",[hash,kind,pid]);
      await log(c,req.session.user,"PREPARE_RECEIPT_WHATSAPP",kind==="PG"?"PAYMENT":"EXTRA_TICKET_SALE",pid,{student_id:r.student_id,delivery_confirmed:false});
    });
    const msg="Universidad y Preparatoria ITCC. Tu comprobante de "+(kind==="PG"?"abono":"boletos extra")+" por "+money(r.amount)+". Folio: "+folio(kind,pid)+". Descarga el PDF sin iniciar sesión (liga válida por 7 días): https://portalitcc.com/comprobantes/"+token+"/comprobante.pdf";
    res.set("Referrer-Policy","no-referrer");
    res.redirect(303,"https://wa.me/"+phone+"?text="+encodeURIComponent(msg));
  }));
  app.get("/comprobantes/:token/comprobante.pdf",safe(async(req,res)=>{
    res.set("Referrer-Policy","no-referrer");res.set("X-Robots-Tag","noindex, nofollow");
    const token=String(req.params.token||"");
    if(!/^[a-f0-9]{64}$/.test(token))fail(404,"Comprobante no disponible.");
    const l=(await q("SELECT kind,origin_id FROM itcc_cash_receipt_links WHERE token_hash=$1 AND expires_at>NOW()",[crypto.createHash("sha256").update(token).digest("hex")])).rows[0];
    if(!l)fail(404,"La liga venció o no está disponible.");
    const r=l.kind==="PG"?await getReceipt(l.origin_id):await getExtraReceipt(l.origin_id);
    if(!r||r.payment_status!=="CONFIRMED")fail(404,"Este comprobante ya no está vigente.");
    if(l.kind==="PG")await receiptPDF(res,r);else sendPDF(res,"comprobante-"+folio("BE",r.sale_id),await getExtraBytes(r));
  }));
  app.get("/portal/receipts/:id.pdf",requireStudentPortal,safe(async(req,res)=>{
    const r=await getReceipt(id(req.params.id));
    if(!r || Number(r.student_id)!==Number(req.session.studentUser.student_id)) fail(404,"Pago no encontrado.");
    await receiptPDF(res,r);
  }));
  app.get("/cash",...staff,cashHandler(async(req,res)=>{
    if(req.query.practice==="1")return practicePage(req,res,page);
    if(req.query.tests==="1")return testPage(req,res,page);
    if(req.query.report==="1")return campusReportPage(req,res,page);
    const u=req.session.user;
    const scope=admin(u)?" WHERE b.test_voided_at IS NULL": " WHERE b.test_voided_at IS NULL AND b.owner_user_id=$1 AND b.campus_id=ANY($2::int[])";
    const allRows=(await q(cutQuery+scope+" ORDER BY (b.closed_at IS NULL) DESC,b.id DESC",admin(u)?[]:[u.id,(u.campuses||[]).map(Number)])).rows;
    const chosenCampus=String(req.query.campus||"");
    const chosenOwner=String(req.query.owner||"");
    const chosenStatus=String(req.query.status||"");
    const options=(key,name,value)=>Array.from(new Map(allRows.map(b=>[String(b[key]),b[name]])).entries()).sort((a,b)=>String(a[1]).localeCompare(String(b[1]),"es")).map(([k,n])=>'<option value="'+esc(k)+'" '+(k===value?"selected":"")+'>'+esc(n)+'</option>').join("");
    const filterForm='<form class="row g-2 mb-3" method="get" action="/cash"><div class="col-md-3"><label class="form-label">Caja / campus</label><select class="form-select" name="campus"><option value="">Todos</option>'+options("campus_id","campus_name",chosenCampus)+'</select></div><div class="col-md-3"><label class="form-label">Responsable</label><select class="form-select" name="owner"><option value="">Todos</option>'+options("owner_user_id","owner_name",chosenOwner)+'</select></div><div class="col-md-3"><label class="form-label">Estado</label><select class="form-select" name="status"><option value="">Todos</option>'+[["open","Abierta"],["pending","Pendiente / parcial"],["done","Conciliada"]].map(([k,n])=>'<option value="'+k+'" '+(k===chosenStatus?"selected":"")+'>'+n+'</option>').join("")+'</select></div><div class="col-md-3 d-flex align-items-end gap-2"><button class="btn btn-primary">Filtrar</button><a class="btn btn-outline-secondary" href="/cash">Limpiar</a></div></form>';
    const rows=allRows.filter(b=>(!chosenCampus||String(b.campus_id)===chosenCampus)&&(!chosenOwner||String(b.owner_user_id)===chosenOwner)&&(!chosenStatus||(chosenStatus==="open"&&!b.closed_at)||(chosenStatus==="pending"&&b.closed_at&&!reconciled(b))||(chosenStatus==="done"&&reconciled(b))));
    const open=rows.filter(b=>!b.closed_at && b.manual_opened_at);
    const pending=rows.filter(b=>b.closed_at&&!reconciled(b));
    const cashDue=pending.reduce((sum,b)=>sum+cents(b.efectivo)-cents(b.received_efectivo),0)/100;
    const list=rows.map(b=>'<tr><td>'+folio("CC",b.id)+'</td><td>'+esc(b.owner_name)+'</td><td>'+esc(b.campus_name)+'</td><td>'+esc(time(b.opened_at))+'</td><td>'+esc(time(b.closed_at))+'</td><td>'+b.n+'</td><td>'+money(b.package_total)+'</td><td>'+money(b.extra_total)+'</td><td>'+money(b.total)+'</td><td>'+badge(b)+(b.alerts?' <span class="badge bg-danger">Revisar</span>':'')+'</td><td><a class="btn btn-sm btn-outline-primary" href="/cash/'+b.id+'">Ver</a></td></tr>').join("");
    page(req,res,admin(u)?"Cortes de caja":"Mi caja",'<div class="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2"><h3 class="mb-0">'+(admin(u)?"Cortes de caja":"Mi caja")+'</h3><div class="d-flex gap-2 flex-wrap">'+(admin(u)?'<a class="btn btn-outline-warning" href="/cash?practice=1">Modo de prueba</a><a class="btn btn-outline-danger" href="/cash?tests=1">'+(testWindowOpen()?"Limpiar cortes de prueba":"Archivo de pruebas")+'</a>':"")+'<a class="btn btn-success" href="/cash?report=1">Concentrado Excel por campus</a><a class="btn btn-primary" href="/cash/open">Abrir caja</a><a class="btn btn-outline-primary" href="/finance/collect">Registrar abono</a></div></div>'+filterForm+'<div class="row g-3 mb-3"><div class="col-md-4"><div class="card card-body"><small>Cajas abiertas</small><h3>'+open.length+'</h3><strong>'+money(open.reduce((s,b)=>s+Number(b.total),0))+'</strong></div></div><div class="col-md-4"><div class="card card-body"><small>Cortes pendientes o parciales</small><h3>'+pending.length+'</h3></div></div><div class="col-md-4"><div class="card card-body"><small>Efectivo pendiente de recepción (cortes cerrados)</small><h3>'+money(cashDue)+'</h3></div></div></div><p class="text-muted">Incluye abonos y boletos extra registrados en esta caja desde la activación de cada registro. Las ventas históricas no se recontabilizan. Transferencias y tarjetas se verifican por separado; no representan efectivo a entregar.</p><div class="card card-body"><div class="table-responsive"><table class="table table-hover align-middle"><thead><tr><th>Folio</th><th>Usuario</th><th>Campus</th><th>Apertura</th><th>Cierre</th><th>Movimientos</th><th>Paquetes</th><th>Extras</th><th>Total</th><th>Estado</th><th></th></tr></thead><tbody>'+ (list||'<tr><td colspan="11">No hay movimientos nuevos. Abre caja antes del primer abono.</td></tr>')+'</tbody></table></div></div>');
  }));
  app.post("/cash/practice",...staff,requireRole("ADMIN"),cashHandler(async(req,res)=>{
    practiceAction(req);
    res.redirect(303,"/cash?practice=1");
  }));
  app.post("/cash/tests/void",...staff,requireRole("ADMIN"),cashHandler(async(req,res)=>{
    checkCsrf(req);
    if(!admin(req.session.user))fail(403,"Solo administración.");
    if(req.body.confirm!=="1"||req.body.confirm_text!=="ANULAR PRUEBAS")fail(400,"Confirma que los cobros son ficticios y escribe ANULAR PRUEBAS.");
    const ids=testIds(req.body.box);
    if(!ids.length||typeof req.body.signature!=="string"||! /^[a-f0-9]{64}$/.test(req.body.signature))fail(400,"Vuelve a revisar los cortes antes de confirmar.");
    await applyTestVoid(req,ids,req.body.signature);
    res.redirect(303,"/cash?tests=1&done=1");
  }));
  app.get("/cash/:id",...staff,cashHandler(async(req,res)=>{
    const b=await loadBox(req), u=req.session.user;
    const [moves,received,extraRows]=await Promise.all([movements(b),handovers(b),extras(b)]);
    const rows=moves.map(m=>'<tr><td>'+esc(time(m.recorded_at))+'</td><td><a href="/finance/receipts/'+m.payment_id+'.pdf">'+folio("PG",m.payment_id)+'</a></td><td>'+esc(m.student_name)+'</td><td>'+esc(m.campus_name)+'</td><td>'+esc(m.method)+'</td><td>'+money(m.amount)+'</td><td>'+esc(statusText(m))+(m.changed?' · Revisar':'')+'</td></tr>').join("");
    const extraTable='<div class="card card-body mt-3"><h5>Boletos extra ('+b.extra_count+')</h5><p>'+priceGroups(extraRows).map(g=>esc(g.qty+" boletos a "+money(g.price)+" = "+money(g.total/100))).join(" · ")+'</p><div class="table-responsive"><table class="table table-sm"><thead><tr><th>Fecha</th><th>Comprobante</th><th>Alumno</th><th>Campus del alumno</th><th>Cantidad</th><th>Precio</th><th>Método</th><th>Total</th><th>Estado</th></tr></thead><tbody>'+extraRows.map(x=>'<tr><td>'+esc(time(x.recorded_at))+'</td><td><a href="/finance/extra-receipts/'+x.sale_id+'">'+folio("BE",x.sale_id)+'</a></td><td>'+esc(x.student_name)+'</td><td>'+esc(x.campus_name)+'</td><td>'+x.quantity+'</td><td>'+money(x.unit_price)+'</td><td>'+esc(x.method)+'</td><td>'+money(x.amount)+'</td><td>'+esc(statusText(x))+'</td></tr>').join("")+'</tbody></table></div></div>';
    const breakdown=new Map();
    for(const [kind,items] of [["package",moves],["extra",extraRows]])for(const m of items){
      const key=String(m.campus_id),g=breakdown.get(key)||{name:m.campus_name,package:0,extra:0};
      g[kind]+=cents(m.amount);breakdown.set(key,g);
    }
    const campusBreakdown=Number(b.campus_id)===GENERAL_SCOPE?'<div class="card card-body mt-3"><h5>Recaudación por campus del alumno</h5><p class="small text-muted">Importes originales de este corte, incluidos los movimientos que requieren revisión. No forman parte de las cajas de coordinadores.</p><div class="table-responsive"><table class="table table-sm"><thead><tr><th>Campus</th><th>Paquetes</th><th>Boletos extra</th><th>Total</th></tr></thead><tbody>'+[...breakdown.values()].sort((a,b)=>String(a.name).localeCompare(String(b.name),"es")).map(g=>'<tr><td>'+esc(g.name)+'</td><td>'+money(g.package/100)+'</td><td>'+money(g.extra/100)+'</td><td>'+money((g.package+g.extra)/100)+'</td></tr>').join("")+'</tbody></table></div></div>':"";
    const history=received.map(h=>'<tr><td>'+folio("RC",h.id)+'</td><td>'+esc(time(h.created_at))+'</td><td>'+esc(h.receiver_name)+'</td><td>'+money(h.efectivo)+'</td><td>'+money(h.transfer)+'</td><td>'+money(h.tarjeta)+'</td><td>'+esc(h.note)+'</td><td>'+(h.has_evidence?'<a href="/cash/'+b.id+'/evidence/'+h.id+'">Ver evidencia</a>':'Sin evidencia')+'</td></tr>').join("");
    const close=!b.closed_at&&b.manual_opened_at?'<form method="post" action="/cash/'+b.id+'/close" onsubmit="return confirm(\'¿Cerrar este corte? Para volver a cobrar deberás abrir una nueva caja.\')">'+csrfInput(req)+'<button class="btn btn-warning">Cerrar corte</button></form>':"";
    const receive=admin(u)&&!b.test_voided_at&&b.closed_at&&!reconciled(b)?'<div class="card card-body mt-3"><h5>Registrar recepción administrativa</h5><p>Escribe solo lo que recibes ahora en efectivo y lo que verificas ahora en el banco. No repitas entregas anteriores. Los importes parciales mantienen el corte pendiente.</p><form method="post" action="/cash/'+b.id+'/receive" enctype="multipart/form-data">'+csrfInput(req)+keyInput()+'<div class="row g-2">'+labels.map((k,i)=>'<div class="col-md-4"><label class="form-label">'+methods[i]+'</label><input class="form-control" type="number" min="0" step="0.01" required name="'+k+'" value="0"><small>Pendiente: '+money((cents(b[k])-cents(b["received_"+k]))/100)+'</small></div>').join("")+'<div class="col-12"><label class="form-label">Observaciones / referencias bancarias</label><textarea name="note" class="form-control" maxlength="1000"></textarea></div><div class="col-12"><label class="form-label">Evidencia: acta firmada o comprobante de entrega (JPG, PNG, PDF, máximo 5 MB)</label><input type="file" name="evidence" class="form-control" accept="image/jpeg,image/png,application/pdf" required><small>Descarga el acta, fírmala con la coordinadora y adjunta una foto o escaneo antes de confirmar.</small></div></div><button class="btn btn-success mt-3">Confirmar recepción</button></form></div>':"";
    page(req,res,"Detalle de caja",'<a href="/cash" class="btn btn-outline-secondary mb-3">Volver a cortes</a><div class="card card-body"><div class="d-flex justify-content-between flex-wrap gap-2"><h3>'+folio("CC",b.id)+'</h3>'+badge(b)+'</div><p>'+esc(b.owner_name)+' · '+esc(b.campus_name)+'</p><p>Apertura: '+esc(time(b.opened_at))+' | Cierre: '+esc(time(b.closed_at))+'</p><p>Cerró: '+esc(b.closed_by_name||'—')+'</p>'+categorySummary(b)+summaryTable(b)+alertBox(b)+'<div class="d-flex flex-wrap gap-2">'+close+(!b.test_voided_at&&(b.closed_at||!b.manual_opened_at)&&Number(b.owner_user_id)===Number(u.id)?'<a class="btn btn-outline-primary" href="/cash/open?campus='+b.campus_id+'">Abrir caja</a>':'')+'<a class="btn btn-primary" href="/cash/'+b.id+'/pdf">Descargar '+(b.test_voided_at?"acta anulada":b.closed_at?"acta de corte":"estado de caja")+' PDF</a><a class="btn btn-outline-success" href="/cash?report=1&amp;'+(Number(b.campus_id)===GENERAL_SCOPE?'cut='+b.id:'campus='+b.campus_id)+'">'+(Number(b.campus_id)===GENERAL_SCOPE?'Concentrado Excel de esta caja':'Concentrado Excel del campus')+'</a></div></div>'+campusBreakdown+receive+'<div class="card card-body mt-3"><h5>Abonos de paquetes ('+b.package_count+')</h5><div class="table-responsive"><table class="table table-sm"><thead><tr><th>Fecha</th><th>Folio</th><th>Alumno</th><th>Campus del alumno</th><th>Método</th><th>Importe</th><th>Estado actual</th></tr></thead><tbody>'+rows+'</tbody></table></div></div>'+extraTable+'<div class="card card-body mt-3"><h5>Recepciones registradas</h5><div class="table-responsive"><table class="table table-sm"><thead><tr><th>Folio</th><th>Fecha</th><th>Recibió</th><th>Efectivo</th><th>Transferencia</th><th>Tarjeta</th><th>Observaciones</th><th>Evidencia</th></tr></thead><tbody>'+(history||'<tr><td colspan="8">Sin recepciones.</td></tr>')+'</tbody></table></div></div>');
  }));
  app.get("/cash/:id/pdf",...staff,cashHandler(async(req,res)=>{
    const issuer=requireStaffName(req.session.user);
    const client=await pool.connect();
    let snapshot;
    try{
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query("SET LOCAL statement_timeout = '30s'");
      const query=(statement,params)=>client.query(statement,params);
      const b=await loadBox(req,query);
      const moves=await movements(b,query),received=await handovers(b,query),extraRows=await extras(b,query);
      snapshot={b,moves,received,extraRows,issuedAt:new Date()};
      await client.query("COMMIT");
    }catch(e){await client.query("ROLLBACK").catch(()=>{});throw e;}
    finally{client.release();}
    await pdfCut(res,snapshot.b,snapshot.moves,snapshot.received,snapshot.extraRows,snapshot.issuedAt,issuer);
  }));
  app.get("/cash/:id/evidence/:receiptId",...staff,cashHandler(async(req,res)=>{
    const b=await loadBox(req);
    const e=(await q("SELECT evidence_bytes,evidence_type FROM itcc_cash_handover WHERE id=$1 AND box_id=$2",[id(req.params.receiptId),b.id])).rows[0];
    if(!e?.evidence_bytes||!["application/pdf","image/jpeg","image/png"].includes(e.evidence_type))fail(404,"Evidencia no encontrada.");
    res.set("Content-Type",e.evidence_type);res.set("X-Content-Type-Options","nosniff");
    const ext=e.evidence_type==="application/pdf"?"pdf":e.evidence_type==="image/jpeg"?"jpg":"png";
    res.set("Content-Disposition",'attachment; filename="evidencia-'+folio("CC",b.id)+'-'+id(req.params.receiptId)+'.'+ext+'"');
    res.send(e.evidence_bytes);
  }));
  app.post("/cash/:id/close",...staff,cashHandler(async(req,res)=>{
    checkCsrf(req);const u=req.session.user,bid=id(req.params.id);
    const identity=requireStaffName(u);
    await tx(async c=>{
      const initial=(await c.query("SELECT * FROM itcc_cash_boxes WHERE id=$1",[bid])).rows[0];
      if(!initial)fail(404,"Corte no encontrado.");
      if(!boxAccess(u,initial))fail(403,"No autorizado.");
      await lockBox(c,initial.owner_user_id,initial.campus_id);
      const b=(await c.query("SELECT * FROM itcc_cash_boxes WHERE id=$1 FOR UPDATE",[bid])).rows[0];
      if(b.test_voided_at)fail(409,"Este corte fue anulado como prueba.");
      if(b.closed_at)return;
      const n=(await c.query("SELECT ((SELECT COUNT(*) FROM itcc_cash_movements WHERE box_id=$1)+(SELECT COUNT(*) FROM itcc_cash_extra_movements WHERE box_id=$1))::int AS n",[bid])).rows[0].n;
      if(!b.manual_opened_at)fail(409,"Confirma la apertura de esta caja antes de cerrarla.");
      await c.query("UPDATE itcc_cash_boxes SET closed_at=clock_timestamp(),closed_by=$2,closed_by_name=$3,closed_staff_label=$4 WHERE id=$1",[bid,u.id,u.username,identity.name]);
      await log(c,u,"CLOSE_ITCC_CASH","CASHBOX",bid,{payments:n,owner_user_id:b.owner_user_id,campus_id:b.campus_id});
      // No se abre otra caja. El próximo ciclo exige una nueva apertura explícita.
    });
    res.redirect(303,"/cash/"+bid);
  }));
  app.post("/cash/:id/receive",...staff,requireRole("ADMIN"),evidenceMiddleware,cashHandler(async(req,res)=>{
    checkCsrf(req);const u=req.session.user,bid=id(req.params.id),key=uuid(req.body.request_key);
    if(!admin(u))fail(403,"Solo administración puede recibir el corte.");
    const identity=requireStaffName(u);
    const file=req.file?.buffer;
    let fileType;
    if(file && file.length<=5*1024*1024){
      if(file.subarray(0,5).toString()==="%PDF-")fileType="application/pdf";
      else if(file[0]===255&&file[1]===216&&file[2]===255)fileType="image/jpeg";
      else if(file.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))fileType="image/png";
    }
    if(!fileType)fail(400,"Adjunta el acta firmada o evidencia en PDF, JPG o PNG (hasta 5 MB).");
    const sha=crypto.createHash("sha256").update(file).digest("hex");
    const vals=labels.map(k=>amount(req.body[k],true));
    if(vals.every(v=>cents(v)===0))fail(400,"Registra al menos un importe mayor a cero.");
    const note=String(req.body.note||"").trim();
    if(note.length>1000)fail(400,"Observaciones demasiado largas.");
    await tx(async c=>{
      const lock=(await c.query("SELECT id FROM itcc_cash_boxes WHERE id=$1 FOR UPDATE",[bid])).rows[0];
      if(!lock)fail(404,"Corte no encontrado.");
      const previous=(await c.query("SELECT * FROM itcc_cash_handover WHERE request_key=$1",[key])).rows[0];
      if(previous){
        if(Number(previous.box_id)!==bid||Number(previous.receiver_id)!==Number(u.id)||labels.some((k,i)=>cents(previous[k])!==cents(vals[i])))fail(409,"Este formulario ya fue usado.");
        return;
      }
      const b=(await c.query(cutQuery+" WHERE b.id=$1",[bid])).rows[0];
      if(b.test_voided_at)fail(409,"Este corte fue anulado como prueba.");
      if(!b.closed_at || reconciled(b)) fail(409,"El corte debe estar cerrado y pendiente.");
      if(labels.some((k,i)=>cents(vals[i])>cents(b[k])-cents(b["received_"+k])))fail(409,"El importe supera lo pendiente. Verifica las cantidades; registra incidencias por separado.");
      if(labels.some((k,i)=>cents(vals[i])<cents(b[k])-cents(b["received_"+k]))&&!note)fail(400,"Indica una observación cuando la recepción no sea completa.");
      const r=(await c.query("INSERT INTO itcc_cash_handover(box_id,efectivo,transfer,tarjeta,receiver_id,receiver_name,note,request_key,evidence_bytes,evidence_type,evidence_sha256,receiver_staff_label) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id",[bid,...vals,u.id,u.username,note,key,file,fileType,sha,identity.name])).rows[0];
      await log(c,u,"RECEIVE_ITCC_CASH","CASHBOX",bid,{receipt_id:r.id,efectivo:vals[0],transfer:vals[1],tarjeta:vals[2],evidence_sha256:sha});
    });
    res.redirect(303,"/cash/"+bid);
  }));
}
