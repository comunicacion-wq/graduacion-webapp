// ITCC - Control de caja v1.1 (2026-12-23). Apertura explícita y PDF individual.
// Abonos y ventas de boletos extra en registros separados.
import crypto from "node:crypto";
import PDFDocument from "pdfkit";
import multer from "multer";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pool, q } from "./db.js";
import { requireAuth, requireRole, hasPermission } from "./security.js";

let ready = false;
const methods = ["Efectivo", "Transferencia", "Tarjeta"];
const labels = ["efectivo", "transfer", "tarjeta"];
const folio = (prefix,id) => prefix + "-" + String(id).padStart(8,"0");
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const money = n => Number(n || 0).toLocaleString("es-MX",{style:"currency",currency:"MXN"});
const time = v => v ? new Intl.DateTimeFormat("es-MX",{dateStyle:"short",timeStyle:"medium",timeZone:"America/Matamoros"}).format(new Date(v)) : "—";
const admin = u => u?.role === "ADMIN";
const allowed = (u,c) => admin(u) || (u.campuses || []).map(Number).includes(Number(c));
const isCashier = u => admin(u) || (u?.role === "CAJERO" && hasPermission(u,"create_payments"));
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
  return (await q("SELECT id FROM itcc_cash_boxes WHERE owner_user_id=$1 AND campus_id=$2 AND closed_at IS NULL AND manual_opened_at IS NOT NULL",[userId,campusId])).rows[0] || null;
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
      ALTER TABLE itcc_cash_boxes ADD COLUMN IF NOT EXISTS manual_opened_at TIMESTAMPTZ;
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
      ALTER TABLE itcc_cash_movements ADD COLUMN IF NOT EXISTS total_paid_after NUMERIC(14,2), ADD COLUMN IF NOT EXISTS balance_after NUMERIC(14,2);
      CREATE TABLE IF NOT EXISTS itcc_cash_receipt_files (
        payment_id INTEGER PRIMARY KEY REFERENCES itcc_cash_movements(payment_id),
        pdf_bytes BYTEA NOT NULL, sha256 TEXT NOT NULL,
        generated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS itcc_cash_movements_box ON itcc_cash_movements(box_id,payment_id);
      ALTER TABLE extra_ticket_sales ADD COLUMN IF NOT EXISTS itcc_request_key TEXT, ADD COLUMN IF NOT EXISTS itcc_payment_method TEXT;
      ALTER TABLE graduation_tickets ADD COLUMN IF NOT EXISTS itcc_extra_sale_id INTEGER;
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
      CREATE INDEX IF NOT EXISTS itcc_cash_extra_box ON itcc_cash_extra_movements(box_id,sale_id);
      CREATE TABLE IF NOT EXISTS itcc_cash_extra_receipts (
        sale_id INTEGER PRIMARY KEY REFERENCES itcc_cash_extra_movements(sale_id),
        pdf_bytes BYTEA NOT NULL, sha256 TEXT NOT NULL, generated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
      );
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
        sid INTEGER; sname TEXT; cname TEXT; uname TEXT; bid INTEGER; st_method TEXT;
      BEGIN
        IF NEW.status IS DISTINCT FROM 'CONFIRMED' THEN RETURN NEW; END IF;
        SELECT s.campus_id,s.full_name,COALESCE(c.name,'Campus '||s.campus_id::text)
          INTO sid,sname,cname FROM students s LEFT JOIN campuses c ON c.id=s.campus_id WHERE s.id=NEW.student_id;
        SELECT username INTO uname FROM users WHERE id=NEW.created_by;
        IF sid IS NULL OR sname IS NULL OR uname IS NULL THEN RAISE EXCEPTION 'ITCC: pago sin alumno, campus o cajero'; END IF;
        st_method := CASE lower(trim(COALESCE(NEW.method,'Efectivo')))
          WHEN 'efectivo' THEN 'Efectivo' WHEN 'transferencia' THEN 'Transferencia' WHEN 'tarjeta' THEN 'Tarjeta' ELSE NULL END;
        IF st_method IS NULL THEN RAISE EXCEPTION 'ITCC: metodo de pago no reconocido'; END IF;
        PERFORM pg_advisory_xact_lock(hashtextextended('itcc-cash:'||NEW.created_by::text||':'||sid::text,0));
        SELECT id INTO bid FROM itcc_cash_boxes WHERE owner_user_id=NEW.created_by AND campus_id=sid AND closed_at IS NULL AND manual_opened_at IS NOT NULL;
        IF bid IS NULL THEN RAISE EXCEPTION 'ITCC: abre caja manualmente antes de registrar un pago'; END IF;
        INSERT INTO itcc_cash_movements(payment_id,box_id,student_id,student_name,campus_id,campus_name,owner_user_id,owner_name,amount,method,request_key)
          VALUES(NEW.id,bid,NEW.student_id,sname,sid,cname,NEW.created_by,uname,NEW.amount,st_method,NEW.itcc_request_key);
        RETURN NEW;
      END; $cash$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS itcc_capture_payment ON payments;
      CREATE TRIGGER itcc_capture_payment AFTER INSERT ON payments FOR EACH ROW EXECUTE FUNCTION itcc_capture_cash_payment();
      CREATE OR REPLACE FUNCTION itcc_capture_cash_extra() RETURNS TRIGGER AS $cash$
      DECLARE sid INTEGER; sname TEXT; cname TEXT; uname TEXT; bid INTEGER;
      BEGIN
        IF NEW.payment_status IS DISTINCT FROM 'PAID' THEN RETURN NEW; END IF;
        SELECT s.campus_id,s.full_name,COALESCE(c.name,'Campus '||s.campus_id::text)
          INTO sid,sname,cname FROM students s LEFT JOIN campuses c ON c.id=s.campus_id WHERE s.id=NEW.student_id;
        SELECT username INTO uname FROM users WHERE id=NEW.created_by;
        IF sid IS NULL OR sname IS NULL OR uname IS NULL OR NEW.itcc_payment_method IS NULL THEN RAISE EXCEPTION 'ITCC: venta extra sin datos de caja'; END IF;
        PERFORM pg_advisory_xact_lock(hashtextextended('itcc-cash:'||NEW.created_by::text||':'||sid::text,0));
        SELECT id INTO bid FROM itcc_cash_boxes WHERE owner_user_id=NEW.created_by AND campus_id=sid AND closed_at IS NULL AND manual_opened_at IS NOT NULL;
        IF bid IS NULL THEN RAISE EXCEPTION 'ITCC: abre caja antes de vender boletos extra'; END IF;
        INSERT INTO itcc_cash_extra_movements(sale_id,box_id,student_id,student_name,campus_id,campus_name,owner_user_id,owner_name,quantity,unit_price,amount,method,request_key)
          VALUES(NEW.id,bid,NEW.student_id,sname,sid,cname,NEW.created_by,uname,NEW.quantity,NEW.unit_price,NEW.total_amount,NEW.itcc_payment_method,NEW.itcc_request_key);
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
  console.log("ITCC v1.1: caja manual, comprobantes PDF, ventas extra y evidencias preparados.");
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
      res.status(e.status || 500).type("text/plain").send(e instanceof UserError?e.message:"No se pudo completar la operación. Verifica el estado en el sistema antes de volver a intentar.");
    }
  };
}
export const registerPayment = safe(async (req,res)=>{
  checkCsrf(req);
  const u=req.session.user;
  if(!isCashier(u)) fail(403,"No autorizado.");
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
    await lockBox(c,u.id,s.campus_id);
    const current=(await c.query("SELECT id FROM itcc_cash_boxes WHERE owner_user_id=$1 AND campus_id=$2 AND closed_at IS NULL AND manual_opened_at IS NOT NULL",[u.id,s.campus_id])).rows[0];
    if(!current) fail(409,"Abre caja en el campus del alumno antes de cobrar.");
    if(Number(current.id)!==id(req.body.cash_box_id)) fail(409,"La caja del formulario cambió. Vuelve a abrir la pantalla de abonos.");
    // Se conserva el registro de pagos que alimenta saldos, historial y tablero.
    const inserted=await c.query("INSERT INTO payments(student_id,amount,method,note,created_by,status,itcc_request_key) VALUES($1,$2,$3,$4,$5,'CONFIRMED',$6) RETURNING id",[studentId,paid,method,note,u.id,key]);
    const pid=inserted.rows[0].id;
    const snapshot=(await c.query("SELECT * FROM itcc_cash_movements WHERE payment_id=$1",[pid])).rows[0];
    if(!snapshot) throw new Error("No se registró el movimiento de caja.");
    const totals=(await c.query(`SELECT GREATEST(0,COALESCE(s.contracted_package_price,p.cost,0)-COALESCE(s.discount_amount,0)) AS due,
      (SELECT COALESCE(SUM(amount),0) FROM payments WHERE student_id=s.id AND status='CONFIRMED') AS paid
      FROM students s LEFT JOIN packages p ON p.id=s.package_id WHERE s.id=$1`,[studentId])).rows[0];
    const remaining=cents(totals.due)-cents(totals.paid);
    await c.query("UPDATE itcc_cash_movements SET total_paid_after=$2,balance_after=$3 WHERE payment_id=$1",[pid,totals.paid,(remaining/100).toFixed(2)]);
    // Generación y conservación real del PDF en la misma transacción que el abono.
    // Si falla la generación/guardado, no se confirma el pago ni su movimiento.
    const original={...snapshot,payment_status:"CONFIRMED",tracked:true,total_paid_after:totals.paid,balance_after:(remaining/100).toFixed(2)};
    const bytes=await receiptBytes(original);
    await c.query("INSERT INTO itcc_cash_receipt_files(payment_id,pdf_bytes,sha256) VALUES($1,$2,$3)",[pid,bytes,crypto.createHash("sha256").update(bytes).digest("hex")]);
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
  const studentId=id(req.params.id), quantity=id(req.body.quantity), unitPrice=amount(req.body.unit_price);
  if(quantity>500||cents(unitPrice)*quantity>999999999999)fail(400,"Cantidad o importe demasiado grande.");
  const total=(cents(unitPrice)*quantity/100).toFixed(2);
  const method=String(req.body.method||"");
  if(!methods.includes(method))fail(400,"Método de pago no válido.");
  const notes=String(req.body.notes||"").trim();if(notes.length>1000)fail(400,"Observaciones demasiado largas.");
  const key=uuid(req.body.request_key);
  const sid=await tx(async c=>{
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended('itcc-extra:'||$1,0))",[key]);
    const previous=(await c.query("SELECT * FROM itcc_cash_extra_movements WHERE request_key=$1",[key])).rows[0];
    if(previous){
      if(Number(previous.owner_user_id)!==Number(u.id)||Number(previous.student_id)!==studentId||Number(previous.quantity)!==quantity||cents(previous.unit_price)!==cents(unitPrice)||previous.method!==method||!allowed(u,previous.campus_id))fail(409,"El formulario ya fue utilizado.");
      return previous.sale_id;
    }
    const st=(await c.query("SELECT * FROM students WHERE id=$1 FOR UPDATE",[studentId])).rows[0];
    if(!st)fail(404,"Alumno no encontrado.");
    if(!allowed(u,st.campus_id))fail(403,"Campus no autorizado.");
    if(st.billing_active!==true||st.graduation_active===false||st.graduation_status==="REFUNDED"||!st.package_id)fail(409,"El alumno no tiene cobranza activa.");
    await lockBox(c,u.id,st.campus_id);
    const box=(await c.query("SELECT id FROM itcc_cash_boxes WHERE owner_user_id=$1 AND campus_id=$2 AND closed_at IS NULL AND manual_opened_at IS NOT NULL",[u.id,st.campus_id])).rows[0];
    if(!box||Number(box.id)!==id(req.body.cash_box_id))fail(409,"Abre caja o vuelve a cargar el formulario.");
    const result=await c.query("INSERT INTO extra_ticket_sales(student_id,quantity,unit_price,total_amount,payment_status,notes,created_by,created_at,itcc_payment_method,itcc_request_key) VALUES($1,$2,$3,$4,'PAID',$5,$6,NOW(),$7,$8) RETURNING id",[studentId,quantity,unitPrice,total,notes||null,u.id,method,key]);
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
    if(!m)throw new Error("No se registró la venta en caja");
    const bytes=await receiptBytes({...m,tracked:true,payment_status:"CONFIRMED"});
    await c.query("INSERT INTO itcc_cash_extra_receipts(sale_id,pdf_bytes,sha256) VALUES($1,$2,$3)",[saleId,bytes,crypto.createHash("sha256").update(bytes).digest("hex")]);
    await log(c,u,"CREATE_EXTRA_TICKET_SALE","student",studentId,{sale_id:saleId,quantity,unit_price:unitPrice,total_amount:total,method,notes});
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
async function getExtraReceipt(sid){
  return (await q(`SELECT m.*,s.phone_e164 AS student_phone,TRUE AS tracked,
    CASE WHEN e.id IS NULL THEN 'ELIMINADO' WHEN e.payment_status IS DISTINCT FROM 'PAID' THEN COALESCE(e.payment_status,'NO VIGENTE')
      WHEN e.quantity IS DISTINCT FROM m.quantity OR e.unit_price IS DISTINCT FROM m.unit_price OR e.total_amount IS DISTINCT FROM m.amount OR e.itcc_payment_method IS DISTINCT FROM m.method OR e.student_id IS DISTINCT FROM m.student_id OR e.created_by IS DISTINCT FROM m.owner_user_id THEN 'MODIFICADO' ELSE 'CONFIRMED' END AS payment_status
    FROM itcc_cash_extra_movements m LEFT JOIN extra_ticket_sales e ON e.id=m.sale_id LEFT JOIN students s ON s.id=m.student_id WHERE m.sale_id=$1`,[sid])).rows[0];
}
async function getExtraBytes(r){
  return (r.payment_status==="CONFIRMED"?(await q("SELECT pdf_bytes FROM itcc_cash_extra_receipts WHERE sale_id=$1",[r.sale_id])).rows[0]?.pdf_bytes:null)||await receiptBytes(r);
}
function paymentMessage(name,paid,pid,total,balanceCents){
  return "Hola "+name+". ITCC registró tu abono de "+money(paid)+".\nFolio: "+folio("PG",pid)+(total==null?"":"\nTotal abonado: "+money(total)+"\n"+balanceLabel(balanceCents/100)+": "+balanceAmount(balanceCents/100))+"\nConserva este folio y tu comprobante de pago.";
}
function staffReceiptAccess(u,r){
  return admin(u) || (u?.role==="CAJERO" && allowed(u,r.campus_id) && (hasPermission(u,"download_receipts") || (hasPermission(u,"create_payments") && Number(r.owner_user_id)===Number(u.id))));
}
async function getReceipt(pid){
  const row=(await q(`SELECT m.*, s.phone_e164 AS student_phone,
    CASE WHEN p.id IS NULL THEN 'ELIMINADO'
         WHEN p.status::text IS DISTINCT FROM 'CONFIRMED' THEN COALESCE(p.status::text,'NO VIGENTE')
         WHEN p.amount IS DISTINCT FROM m.amount OR p.method::text IS DISTINCT FROM m.method OR p.student_id IS DISTINCT FROM m.student_id OR p.created_by IS DISTINCT FROM m.owner_user_id THEN 'MODIFICADO'
         ELSE 'CONFIRMED' END AS payment_status, TRUE AS tracked
    FROM itcc_cash_movements m LEFT JOIN payments p ON p.id=m.payment_id LEFT JOIN students s ON s.id=m.student_id WHERE m.payment_id=$1`,[pid])).rows[0];
  if(row) return row;
  return (await q(`SELECT p.id AS payment_id,p.student_id,s.full_name AS student_name,s.phone_e164 AS student_phone,s.campus_id,c.name AS campus_name,p.created_by AS owner_user_id,u.username AS owner_name,p.amount,p.method,p.created_at AS recorded_at,p.status::text AS payment_status,FALSE AS tracked
    FROM payments p JOIN students s ON s.id=p.student_id LEFT JOIN campuses c ON c.id=s.campus_id LEFT JOIN users u ON u.id=p.created_by WHERE p.id=$1`,[pid])).rows[0];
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
function receiptBytes(r){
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
    line(doc,"Fecha y hora",time(r.recorded_at));line(doc,"Registró",r.owner_name||"No disponible");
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
    doc.fillColor("#17003E").font("Helvetica").fontSize(10).text("Comprobante institucional de abono; no es una factura fiscal. Conserva tu folio y consulta el estado actualizado del pago en portalitcc.com/estudiantes.");
    doc.moveDown().fillColor("#482080").font("Helvetica-Bold").fontSize(10).text("#YoSoyITCC",{align:"center"});
  });
}
async function receiptPDF(res,r,inline=false){
  // Los originales emitidos permanecen resguardados. Si se cancela/elimina,
  // se entrega una versión marcada NO VÁLIDA, nunca el original como vigente.
  const original=r.payment_status==="CONFIRMED" && r.tracked
    ? (await q("SELECT pdf_bytes FROM itcc_cash_receipt_files WHERE payment_id=$1",[r.payment_id])).rows[0] : null;
  sendPDF(res,"comprobante-"+folio("PG",r.payment_id),original?.pdf_bytes || await receiptBytes(r),inline);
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
function cutStatus(b){return !b.closed_at?(b.manual_opened_at?"ABIERTA":"PENDIENTE DE APERTURA"):reconciled(b)?"CONCILIADA":b.handovers?"CON DIFERENCIA / PARCIAL":"PENDIENTE DE RECEPCIÓN";}
function boxAccess(u,b){return admin(u)||(Number(b.owner_user_id)===Number(u.id)&&allowed(u,b.campus_id));}
async function loadBox(req){
  const b=(await q(cutQuery+" WHERE b.id=$1",[id(req.params.id)])).rows[0];
  if(!b) fail(404,"Corte no encontrado.");
  if(!boxAccess(req.session.user,b)) fail(403,"No autorizado para este corte.");
  return b;
}
async function movements(b){
  return (await q(`SELECT m.*,CASE WHEN p.id IS NULL THEN 'ELIMINADO' WHEN p.status::text IS DISTINCT FROM 'CONFIRMED' THEN COALESCE(p.status::text,'NO VIGENTE') WHEN p.amount IS DISTINCT FROM m.amount OR p.method::text IS DISTINCT FROM m.method OR p.student_id IS DISTINCT FROM m.student_id OR p.created_by IS DISTINCT FROM m.owner_user_id THEN 'MODIFICADO' ELSE 'CONFIRMED' END AS payment_status,
    EXISTS(SELECT 1 FROM itcc_cash_payment_events e WHERE e.payment_id=m.payment_id) AS changed
    FROM itcc_cash_movements m LEFT JOIN payments p ON p.id=m.payment_id WHERE m.box_id=$1 ORDER BY m.recorded_at,m.payment_id`,[b.id])).rows;
}
async function extras(b){
  return (await q(`SELECT x.*, CASE WHEN e.id IS NULL THEN 'ELIMINADO' WHEN e.payment_status IS DISTINCT FROM 'PAID' THEN COALESCE(e.payment_status,'NO VIGENTE') WHEN e.total_amount IS DISTINCT FROM x.amount OR e.quantity IS DISTINCT FROM x.quantity OR e.unit_price IS DISTINCT FROM x.unit_price OR e.itcc_payment_method IS DISTINCT FROM x.method OR e.student_id IS DISTINCT FROM x.student_id OR e.created_by IS DISTINCT FROM x.owner_user_id THEN 'MODIFICADO' ELSE 'CONFIRMED' END AS payment_status
    FROM itcc_cash_extra_movements x LEFT JOIN extra_ticket_sales e ON e.id=x.sale_id WHERE x.box_id=$1 ORDER BY x.recorded_at,x.sale_id`,[b.id])).rows;
}
function priceGroups(rows){
  const result=new Map();
  for(const r of rows){const k=cents(r.unit_price);const group=result.get(k)||{price:r.unit_price,qty:0,total:0};group.qty+=Number(r.quantity);group.total+=cents(r.amount);result.set(k,group);}
  return Array.from(result.values()).sort((a,b)=>Number(a.price)-Number(b.price));
}
function categorySummary(b){
  return '<div class="row g-2 mb-3">'+[["Abonos y pagos de paquetes",b.package_total],["Boletos extra",b.extra_total],["Total recaudado",b.total]].map(([label,n])=>'<div class="col-md-4"><div class="border rounded p-3"><small>'+label+'</small><h4>'+money(n)+'</h4></div></div>').join("")+'</div>';
}
async function handovers(b){return (await q("SELECT id,box_id,efectivo,transfer,tarjeta,receiver_id,receiver_name,note,created_at,(evidence_bytes IS NOT NULL) AS has_evidence FROM itcc_cash_handover WHERE box_id=$1 ORDER BY id",[b.id])).rows;}
function summaryTable(b){
  return '<div class="table-responsive"><table class="table table-sm"><thead><tr><th>Método</th><th>Registrado</th><th>Recibido / verificado</th><th>Por conciliar</th></tr></thead><tbody>'+labels.map((k,i)=>'<tr><td>'+methods[i]+'</td><td>'+money(b[k])+'</td><td>'+money(b["received_"+k])+'</td><td>'+money((cents(b[k])-cents(b["received_"+k]))/100)+'</td></tr>').join("")+'</tbody></table></div>';
}
function alertBox(b){return b.alerts?'<div class="alert alert-warning">'+b.alerts+' movimiento(s) con cambios, cancelación o eliminación en origen. La responsabilidad de caja conserva el importe original; revisa el ajuste por separado antes de darlo por resuelto.</div>':"";}
function badge(b){return '<span class="badge '+(!b.closed_at?(b.manual_opened_at?"bg-primary":"bg-warning text-dark"):reconciled(b)?"bg-success":"bg-warning text-dark")+'">'+cutStatus(b)+'</span>';}
function pdfCut(res,b,moves,received,extraRows=[]){
  return pdf(res,"corte-"+folio("CC",b.id),doc=>{
    heading(doc,b.closed_at?"Acta de corte y recepción de caja":"Estado de caja abierta (no es un corte)",folio("CC",b.id));
    line(doc,"Responsable",b.owner_name);line(doc,"Campus",b.campus_name);line(doc,"Apertura original",time(b.opened_at));
    if(b.manual_opened_at) line(doc,"Apertura confirmada",time(b.manual_opened_at));
    line(doc,"Cierre",time(b.closed_at));
    line(doc,"Cerró",b.closed_by_name);line(doc,"Estado",cutStatus(b));line(doc,"Abonos",b.package_count);line(doc,"Ventas extra",b.extra_count);line(doc,"Abonos y pagos de paquetes",money(b.package_total));line(doc,"Boletos extra",money(b.extra_total));
    for(const g of priceGroups(extraRows))line(doc,"Boletos a "+money(g.price),g.qty+" | "+money(g.total/100));
    doc.moveDown();
    for(let i=0;i<labels.length;i++){const k=labels[i];line(doc,methods[i],money(b[k])+" | Recibido/verificado: "+money(b["received_"+k])+" | Diferencia: "+money((cents(b[k])-cents(b["received_"+k]))/100));}
    doc.moveDown().font("Helvetica-Bold").fontSize(19).text("TOTAL REGISTRADO: "+money(b.total));
    if(b.alerts) doc.moveDown().font("Helvetica").fontSize(11).text("ALERTA: "+b.alerts+" movimiento(s) con cambios. No se descuentan del total original automáticamente.");
    doc.moveDown().font("Helvetica-Bold").fontSize(13).text("Recepciones administrativas");
    if(!received.length) doc.font("Helvetica").fontSize(10).text("Sin recepción registrada.");
    for(const h of received){
      doc.fontSize(10).font("Helvetica").text(folio("RC",h.id)+" | "+time(h.created_at)+" | "+h.receiver_name);
      doc.text("Efectivo "+money(h.efectivo)+" | Transferencia "+money(h.transfer)+" | Tarjeta "+money(h.tarjeta));
      if(h.note) doc.text("Observaciones: "+h.note);
      doc.text(h.has_evidence?"Evidencia firmada resguardada en sistema":"Sin evidencia adjunta (registro anterior).");
      doc.moveDown(.5);
    }
    if(b.closed_at){
      if(doc.y>625) doc.addPage();
      doc.moveDown(2).fontSize(10).text("____________________________     ____________________________");
      doc.text("Entrega: "+b.owner_name+"     Recibe: Administración");
    }
    doc.addPage();heading(doc,"Detalle de pagos registrados",folio("CC",b.id));
    for(const m of moves){
      const entry=folio("PG",m.payment_id)+" | "+time(m.recorded_at)+" | "+money(m.amount)+" | "+m.method+"\n"+m.student_name+" | "+statusText(m)+(m.changed?" | CON CAMBIOS":"");
      doc.font("Helvetica").fontSize(10);
      if(doc.y+doc.heightOfString(entry)+17>doc.page.height-doc.page.margins.bottom)doc.addPage();
      doc.text(entry).moveDown(.5);
    }
    if(extraRows.length){
      doc.addPage();heading(doc,"Detalle de boletos extra",folio("CC",b.id));
      for(const m of extraRows){
        const entry=folio("BE",m.sale_id)+" | "+time(m.recorded_at)+" | "+m.method+"\n"+m.student_name+" | "+m.quantity+" x "+money(m.unit_price)+" = "+money(m.amount)+" | "+statusText(m);
        doc.font("Helvetica").fontSize(10);
        if(doc.y+doc.heightOfString(entry)+17>doc.page.height-doc.page.margins.bottom)doc.addPage();
        doc.text(entry).moveDown(.5);
      }
    }
  });
}
function shareForm(req,r,kind){
  if(r.payment_status!=="CONFIRMED")return "";
  if(!/^\d{10,15}$/.test(String(r.student_phone||"").replace(/\D/g,"")))return '<p class="alert alert-warning mt-3">No hay teléfono válido. Descarga el PDF y entrégalo al alumno.</p>';
  return '<form class="mt-3" method="post" action="/finance/receipt-share/'+kind+'/'+(r.sale_id||r.payment_id)+'" target="_blank">'+csrfInput(req)+'<label class="form-check"><input class="form-check-input" type="checkbox" name="confirm_phone" value="1" required> Confirmo que '+esc(r.student_phone)+' pertenece al alumno y autorizó recibir su comprobante por WhatsApp.</label><button class="btn btn-success mt-2">Enviar comprobante por WhatsApp</button><p class="small text-muted mt-2">Abre el chat con una liga privada de descarga del PDF, sin acceso al portal. Confirma Enviar en WhatsApp. Sin API no se puede enviar automáticamente ni confirmar su recepción.</p></form>';
}
export function registerCashControl(app,render,requireStudentPortal){
  const staff=[requireAuth,requireRole("ADMIN","CAJERO")];
  const uploadEvidence=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1,fields:10,fieldSize:4096}}).single("evidence");
  function evidenceMiddleware(req,res,next){
    uploadEvidence(req,res,e=>e?res.status(400).send("No se pudo cargar el archivo. Utiliza JPG, PNG o PDF de hasta 5 MB."):next());
  }
  const cashHandler=fn=>safe(async(req,res)=>{if(!isCashier(req.session.user))fail(403,"No autorizado.");await fn(req,res);});
  function page(req,res,title,body){render(req,res,"layout",{title,active:"cash",body});}
  app.get("/cash/open",...staff,cashHandler(async(req,res)=>{
    const u=req.session.user;
    const campuses=(await q("SELECT id,name FROM campuses WHERE active=true"+(admin(u)?"":" AND id=ANY($1::int[])")+" ORDER BY name",admin(u)?[]:[(u.campuses||[]).map(Number)])).rows;
    const latest=(await q("SELECT DISTINCT ON (campus_id) z.*, (z.n>0) AS has_payments FROM ("+cutQuery+" WHERE b.owner_user_id=$1) z ORDER BY campus_id,id DESC",[u.id])).rows;
    const selected=String(req.query.campus||"");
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
    page(req,res,"Apertura de caja",'<div class="card card-body mb-3"><h3>Apertura de caja</h3><p class="mb-1">Responsable: <strong>'+esc(u.username)+'</strong></p><p class="mb-0">Abre tu caja antes de operar. Los abonos y las ventas extra se acumulan hasta que cierres el corte, aunque pasen varios días. Para abrir una nueva caja, administración debe confirmar la recepción de la anterior. Si una caja está abierta, continúa con la misma al volver a iniciar sesión.</p></div><div class="row g-3">'+(cards||'<div class="alert alert-warning">No tienes campus activos asignados. Contacta al administrador.</div>')+'</div><div class="mt-3 d-flex gap-2"><a class="btn btn-outline-secondary" href="/cash">Consultar cortes</a><a class="btn btn-outline-secondary" href="/logout">Cerrar sesión</a></div>');
  }));
  app.post("/cash/open",...staff,cashHandler(async(req,res)=>{
    checkCsrf(req);const u=req.session.user,campusId=id(req.body.campus_id);
    if(!allowed(u,campusId)) fail(403,"Campus no autorizado.");
    const expected=String(req.body.expected_id ?? "");
    if(!/^\d+$/.test(expected)||!["0","1"].includes(req.body.expected_closed))fail(400,"Formulario vencido. Vuelve a abrir Mi caja.");
    await tx(async c=>{
      const campus=(await c.query("SELECT id,name FROM campuses WHERE id=$1 AND active=true",[campusId])).rows[0];
      if(!campus)fail(409,"Campus no disponible.");
      await lockBox(c,u.id,campusId);
      const last=(await c.query("SELECT * FROM itcc_cash_boxes WHERE owner_user_id=$1 AND campus_id=$2 ORDER BY id DESC LIMIT 1 FOR UPDATE",[u.id,campusId])).rows[0];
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
        boxId=(await c.query("INSERT INTO itcc_cash_boxes(owner_user_id,owner_name,campus_id,campus_name,manual_opened_at) VALUES($1,$2,$3,$4,clock_timestamp()) RETURNING id",[u.id,u.username,campusId,campus.name])).rows[0].id;
      }
      await log(c,u,"OPEN_ITCC_CASH","CASHBOX",boxId,{campus_id:campusId,initial_balance:0,confirmed_existing:!!(last&&!last.closed_at)});
    });
    res.redirect(303,"/finance/collect");
  }));
  app.get("/finance/receipts/:id.pdf",...staff,safe(async(req,res)=>{
    const r=await getReceipt(id(req.params.id));
    if(!r) fail(404,"Pago no encontrado.");
    if(!staffReceiptAccess(req.session.user,r)) fail(403,"No autorizado.");
    await receiptPDF(res,r,req.query.inline==="1");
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
    sendPDF(res,"comprobante-"+folio("BE",r.sale_id),await getExtraBytes(r),req.query.inline==="1");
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
    const u=req.session.user;
    const scope=admin(u)?"": " WHERE b.owner_user_id=$1 AND b.campus_id=ANY($2::int[])";
    const allRows=(await q(cutQuery+scope+" ORDER BY (b.closed_at IS NULL) DESC,b.id DESC",admin(u)?[]:[u.id,(u.campuses||[]).map(Number)])).rows;
    const chosenCampus=String(req.query.campus||"");
    const chosenOwner=String(req.query.owner||"");
    const chosenStatus=String(req.query.status||"");
    const options=(key,name,value)=>Array.from(new Map(allRows.map(b=>[String(b[key]),b[name]])).entries()).sort((a,b)=>String(a[1]).localeCompare(String(b[1]),"es")).map(([k,n])=>'<option value="'+esc(k)+'" '+(k===value?"selected":"")+'>'+esc(n)+'</option>').join("");
    const filterForm='<form class="row g-2 mb-3" method="get" action="/cash"><div class="col-md-3"><label class="form-label">Campus</label><select class="form-select" name="campus"><option value="">Todos</option>'+options("campus_id","campus_name",chosenCampus)+'</select></div><div class="col-md-3"><label class="form-label">Responsable</label><select class="form-select" name="owner"><option value="">Todos</option>'+options("owner_user_id","owner_name",chosenOwner)+'</select></div><div class="col-md-3"><label class="form-label">Estado</label><select class="form-select" name="status"><option value="">Todos</option>'+[["open","Abierta"],["pending","Pendiente / parcial"],["done","Conciliada"]].map(([k,n])=>'<option value="'+k+'" '+(k===chosenStatus?"selected":"")+'>'+n+'</option>').join("")+'</select></div><div class="col-md-3 d-flex align-items-end gap-2"><button class="btn btn-primary">Filtrar</button><a class="btn btn-outline-secondary" href="/cash">Limpiar</a></div></form>';
    const rows=allRows.filter(b=>(!chosenCampus||String(b.campus_id)===chosenCampus)&&(!chosenOwner||String(b.owner_user_id)===chosenOwner)&&(!chosenStatus||(chosenStatus==="open"&&!b.closed_at)||(chosenStatus==="pending"&&b.closed_at&&!reconciled(b))||(chosenStatus==="done"&&reconciled(b))));
    const open=rows.filter(b=>!b.closed_at && b.manual_opened_at);
    const pending=rows.filter(b=>b.closed_at&&!reconciled(b));
    const cashDue=pending.reduce((sum,b)=>sum+cents(b.efectivo)-cents(b.received_efectivo),0)/100;
    const list=rows.map(b=>'<tr><td>'+folio("CC",b.id)+'</td><td>'+esc(b.owner_name)+'</td><td>'+esc(b.campus_name)+'</td><td>'+esc(time(b.opened_at))+'</td><td>'+esc(time(b.closed_at))+'</td><td>'+b.n+'</td><td>'+money(b.package_total)+'</td><td>'+money(b.extra_total)+'</td><td>'+money(b.total)+'</td><td>'+badge(b)+(b.alerts?' <span class="badge bg-danger">Revisar</span>':'')+'</td><td><a class="btn btn-sm btn-outline-primary" href="/cash/'+b.id+'">Ver</a></td></tr>').join("");
    page(req,res,admin(u)?"Cortes de caja":"Mi caja",'<div class="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2"><h3 class="mb-0">'+(admin(u)?"Cortes de caja":"Mi caja")+'</h3><div class="d-flex gap-2"><a class="btn btn-primary" href="/cash/open">Abrir caja</a><a class="btn btn-outline-primary" href="/finance/collect">Registrar abono</a></div></div>'+filterForm+'<div class="row g-3 mb-3"><div class="col-md-4"><div class="card card-body"><small>Cajas abiertas</small><h3>'+open.length+'</h3><strong>'+money(open.reduce((s,b)=>s+Number(b.total),0))+'</strong></div></div><div class="col-md-4"><div class="card card-body"><small>Cortes pendientes o parciales</small><h3>'+pending.length+'</h3></div></div><div class="col-md-4"><div class="card card-body"><small>Efectivo pendiente de recepción (cortes cerrados)</small><h3>'+money(cashDue)+'</h3></div></div></div><p class="text-muted">Incluye abonos y boletos extra registrados en esta caja desde la activación de cada registro. Las ventas históricas no se recontabilizan. Transferencias y tarjetas se verifican por separado; no representan efectivo a entregar.</p><div class="card card-body"><div class="table-responsive"><table class="table table-hover align-middle"><thead><tr><th>Folio</th><th>Usuario</th><th>Campus</th><th>Apertura</th><th>Cierre</th><th>Movimientos</th><th>Paquetes</th><th>Extras</th><th>Total</th><th>Estado</th><th></th></tr></thead><tbody>'+ (list||'<tr><td colspan="11">No hay movimientos nuevos. Abre caja antes del primer abono.</td></tr>')+'</tbody></table></div></div>');
  }));
  app.get("/cash/:id",...staff,cashHandler(async(req,res)=>{
    const b=await loadBox(req), u=req.session.user;
    const [moves,received,extraRows]=await Promise.all([movements(b),handovers(b),extras(b)]);
    const rows=moves.map(m=>'<tr><td>'+esc(time(m.recorded_at))+'</td><td><a href="/finance/receipts/'+m.payment_id+'.pdf">'+folio("PG",m.payment_id)+'</a></td><td>'+esc(m.student_name)+'</td><td>'+esc(m.method)+'</td><td>'+money(m.amount)+'</td><td>'+esc(statusText(m))+(m.changed?' · Revisar':'')+'</td></tr>').join("");
    const extraTable='<div class="card card-body mt-3"><h5>Boletos extra ('+b.extra_count+')</h5><p>'+priceGroups(extraRows).map(g=>esc(g.qty+" boletos a "+money(g.price)+" = "+money(g.total/100))).join(" · ")+'</p><div class="table-responsive"><table class="table table-sm"><thead><tr><th>Fecha</th><th>Comprobante</th><th>Alumno</th><th>Cantidad</th><th>Precio</th><th>Método</th><th>Total</th><th>Estado</th></tr></thead><tbody>'+extraRows.map(x=>'<tr><td>'+esc(time(x.recorded_at))+'</td><td><a href="/finance/extra-receipts/'+x.sale_id+'">'+folio("BE",x.sale_id)+'</a></td><td>'+esc(x.student_name)+'</td><td>'+x.quantity+'</td><td>'+money(x.unit_price)+'</td><td>'+esc(x.method)+'</td><td>'+money(x.amount)+'</td><td>'+esc(statusText(x))+'</td></tr>').join("")+'</tbody></table></div></div>';
    const history=received.map(h=>'<tr><td>'+folio("RC",h.id)+'</td><td>'+esc(time(h.created_at))+'</td><td>'+esc(h.receiver_name)+'</td><td>'+money(h.efectivo)+'</td><td>'+money(h.transfer)+'</td><td>'+money(h.tarjeta)+'</td><td>'+esc(h.note)+'</td><td>'+(h.has_evidence?'<a href="/cash/'+b.id+'/evidence/'+h.id+'">Ver evidencia</a>':'Sin evidencia')+'</td></tr>').join("");
    const close=!b.closed_at&&b.manual_opened_at?'<form method="post" action="/cash/'+b.id+'/close" onsubmit="return confirm(\'¿Cerrar este corte? Para volver a cobrar deberás abrir una nueva caja.\')">'+csrfInput(req)+'<button class="btn btn-warning">Cerrar corte</button></form>':"";
    const receive=admin(u)&&b.closed_at&&!reconciled(b)?'<div class="card card-body mt-3"><h5>Registrar recepción administrativa</h5><p>Escribe solo lo que recibes ahora en efectivo y lo que verificas ahora en el banco. No repitas entregas anteriores. Los importes parciales mantienen el corte pendiente.</p><form method="post" action="/cash/'+b.id+'/receive" enctype="multipart/form-data">'+csrfInput(req)+keyInput()+'<div class="row g-2">'+labels.map((k,i)=>'<div class="col-md-4"><label class="form-label">'+methods[i]+'</label><input class="form-control" type="number" min="0" step="0.01" required name="'+k+'" value="0"><small>Pendiente: '+money((cents(b[k])-cents(b["received_"+k]))/100)+'</small></div>').join("")+'<div class="col-12"><label class="form-label">Observaciones / referencias bancarias</label><textarea name="note" class="form-control" maxlength="1000"></textarea></div><div class="col-12"><label class="form-label">Evidencia: acta firmada o comprobante de entrega (JPG, PNG, PDF, máximo 5 MB)</label><input type="file" name="evidence" class="form-control" accept="image/jpeg,image/png,application/pdf" required><small>Descarga el acta, fírmala con la coordinadora y adjunta una foto o escaneo antes de confirmar.</small></div></div><button class="btn btn-success mt-3">Confirmar recepción</button></form></div>':"";
    page(req,res,"Detalle de caja",'<a href="/cash" class="btn btn-outline-secondary mb-3">Volver a cortes</a><div class="card card-body"><div class="d-flex justify-content-between flex-wrap gap-2"><h3>'+folio("CC",b.id)+'</h3>'+badge(b)+'</div><p>'+esc(b.owner_name)+' · '+esc(b.campus_name)+'</p><p>Apertura: '+esc(time(b.opened_at))+' | Cierre: '+esc(time(b.closed_at))+'</p><p>Cerró: '+esc(b.closed_by_name||'—')+'</p>'+categorySummary(b)+summaryTable(b)+alertBox(b)+'<div class="d-flex flex-wrap gap-2">'+close+((b.closed_at||!b.manual_opened_at)&&Number(b.owner_user_id)===Number(u.id)?'<a class="btn btn-outline-primary" href="/cash/open?campus='+b.campus_id+'">Abrir caja</a>':'')+'<a class="btn btn-primary" href="/cash/'+b.id+'/pdf">Descargar '+(b.closed_at?"acta de corte":"estado de caja")+' PDF</a></div></div>'+receive+'<div class="card card-body mt-3"><h5>Abonos de paquetes ('+b.package_count+')</h5><div class="table-responsive"><table class="table table-sm"><thead><tr><th>Fecha</th><th>Folio</th><th>Alumno</th><th>Método</th><th>Importe</th><th>Estado actual</th></tr></thead><tbody>'+rows+'</tbody></table></div></div>'+extraTable+'<div class="card card-body mt-3"><h5>Recepciones registradas</h5><div class="table-responsive"><table class="table table-sm"><thead><tr><th>Folio</th><th>Fecha</th><th>Recibió</th><th>Efectivo</th><th>Transferencia</th><th>Tarjeta</th><th>Observaciones</th><th>Evidencia</th></tr></thead><tbody>'+(history||'<tr><td colspan="8">Sin recepciones.</td></tr>')+'</tbody></table></div></div>');
  }));
  app.get("/cash/:id/pdf",...staff,cashHandler(async(req,res)=>{
    const b=await loadBox(req);
    const [moves,received,extraRows]=await Promise.all([movements(b),handovers(b),extras(b)]);
    await pdfCut(res,b,moves,received,extraRows);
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
    await tx(async c=>{
      const initial=(await c.query("SELECT * FROM itcc_cash_boxes WHERE id=$1",[bid])).rows[0];
      if(!initial)fail(404,"Corte no encontrado.");
      if(!boxAccess(u,initial))fail(403,"No autorizado.");
      await lockBox(c,initial.owner_user_id,initial.campus_id);
      const b=(await c.query("SELECT * FROM itcc_cash_boxes WHERE id=$1 FOR UPDATE",[bid])).rows[0];
      if(b.closed_at)return;
      const n=(await c.query("SELECT ((SELECT COUNT(*) FROM itcc_cash_movements WHERE box_id=$1)+(SELECT COUNT(*) FROM itcc_cash_extra_movements WHERE box_id=$1))::int AS n",[bid])).rows[0].n;
      if(!b.manual_opened_at)fail(409,"Confirma la apertura de esta caja antes de cerrarla.");
      await c.query("UPDATE itcc_cash_boxes SET closed_at=clock_timestamp(),closed_by=$2,closed_by_name=$3 WHERE id=$1",[bid,u.id,u.username]);
      await log(c,u,"CLOSE_ITCC_CASH","CASHBOX",bid,{payments:n,owner_user_id:b.owner_user_id,campus_id:b.campus_id});
      // No se abre otra caja. El próximo ciclo exige una nueva apertura explícita.
    });
    res.redirect(303,"/cash/"+bid);
  }));
  app.post("/cash/:id/receive",...staff,requireRole("ADMIN"),evidenceMiddleware,cashHandler(async(req,res)=>{
    checkCsrf(req);const u=req.session.user,bid=id(req.params.id),key=uuid(req.body.request_key);
    if(!admin(u))fail(403,"Solo administración puede recibir el corte.");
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
      if(!b.closed_at || reconciled(b)) fail(409,"El corte debe estar cerrado y pendiente.");
      if(labels.some((k,i)=>cents(vals[i])>cents(b[k])-cents(b["received_"+k])))fail(409,"El importe supera lo pendiente. Verifica las cantidades; registra incidencias por separado.");
      if(labels.some((k,i)=>cents(vals[i])<cents(b[k])-cents(b["received_"+k]))&&!note)fail(400,"Indica una observación cuando la recepción no sea completa.");
      const r=(await c.query("INSERT INTO itcc_cash_handover(box_id,efectivo,transfer,tarjeta,receiver_id,receiver_name,note,request_key,evidence_bytes,evidence_type,evidence_sha256) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id",[bid,...vals,u.id,u.username,note,key,file,fileType,sha])).rows[0];
      await log(c,u,"RECEIVE_ITCC_CASH","CASHBOX",bid,{receipt_id:r.id,efectivo:vals[0],transfer:vals[1],tarjeta:vals[2],evidence_sha256:sha});
    });
    res.redirect(303,"/cash/"+bid);
  }));
}
