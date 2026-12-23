// ITCC - Control de caja v1.0 (2026-12-23).
// Solamente abonos del paquete; no copia ni modifica el saldo ni los QR.
import crypto from "node:crypto";
import PDFDocument from "pdfkit";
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
      CREATE INDEX IF NOT EXISTS itcc_cash_movements_box ON itcc_cash_movements(box_id,payment_id);
      CREATE TABLE IF NOT EXISTS itcc_cash_handover (
        id SERIAL PRIMARY KEY, box_id INTEGER NOT NULL REFERENCES itcc_cash_boxes(id),
        efectivo NUMERIC(14,2) NOT NULL CHECK(efectivo>=0),
        transfer NUMERIC(14,2) NOT NULL CHECK(transfer>=0),
        tarjeta NUMERIC(14,2) NOT NULL CHECK(tarjeta>=0),
        receiver_id INTEGER NOT NULL, receiver_name TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '', request_key TEXT UNIQUE NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
      );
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
        SELECT id INTO bid FROM itcc_cash_boxes WHERE owner_user_id=NEW.created_by AND campus_id=sid AND closed_at IS NULL;
        IF bid IS NULL THEN
          INSERT INTO itcc_cash_boxes(owner_user_id,owner_name,campus_id,campus_name)
          VALUES(NEW.created_by,uname,sid,cname) RETURNING id INTO bid;
        END IF;
        INSERT INTO itcc_cash_movements(payment_id,box_id,student_id,student_name,campus_id,campus_name,owner_user_id,owner_name,amount,method,request_key)
          VALUES(NEW.id,bid,NEW.student_id,sname,sid,cname,NEW.created_by,uname,NEW.amount,st_method,NEW.itcc_request_key);
        RETURN NEW;
      END; $cash$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS itcc_capture_payment ON payments;
      CREATE TRIGGER itcc_capture_payment AFTER INSERT ON payments FOR EACH ROW EXECUTE FUNCTION itcc_capture_cash_payment();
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
  console.log("ITCC: control de caja, comprobantes y cortes preparados.");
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
    // Se conserva el registro de pagos que alimenta saldos, historial y tablero.
    const inserted=await c.query("INSERT INTO payments(student_id,amount,method,note,created_by,status,itcc_request_key) VALUES($1,$2,$3,$4,$5,'CONFIRMED',$6) RETURNING id",[studentId,paid,method,note,u.id,key]);
    const pid=inserted.rows[0].id;
    const snapshot=(await c.query("SELECT payment_id FROM itcc_cash_movements WHERE payment_id=$1",[pid])).rows[0];
    if(!snapshot) throw new Error("No se registró el movimiento de caja.");
    const totals=(await c.query(`SELECT GREATEST(0,COALESCE(s.contracted_package_price,p.cost,0)-COALESCE(s.discount_amount,0)) AS due,
      (SELECT COALESCE(SUM(amount),0) FROM payments WHERE student_id=s.id AND status='CONFIRMED') AS paid
      FROM students s LEFT JOIN packages p ON p.id=s.package_id WHERE s.id=$1`,[studentId])).rows[0];
    const remaining=cents(totals.due)-cents(totals.paid);
    await c.query("UPDATE itcc_cash_movements SET total_paid_after=$2,balance_after=$3 WHERE payment_id=$1",[pid,totals.paid,(remaining/100).toFixed(2)]);
    const message=paymentMessage(s.full_name,paid,pid,totals.paid,remaining);
    await log(c,u,"CREATE_PAYMENT","PAYMENT",pid,{student_id:studentId,amount:Number(paid),method,folio:folio("PG",pid)});
    await c.query("INSERT INTO message_log(student_id,to_phone_e164,type,body,status) VALUES($1,$2,$3,$4,$5)",[studentId,s.phone_e164,"ABONO",message,s.phone_e164?"PENDING_MANUAL":"NO_PHONE"]);
    return pid;
  });
  res.redirect(303,"/finance/receipts/"+paymentId);
});
function paymentMessage(name,paid,pid,total,balanceCents){
  return "Hola "+name+". ITCC registró tu abono de "+money(paid)+".\nFolio: "+folio("PG",pid)+(total==null?"":"\nTotal abonado: "+money(total)+"\nSaldo pendiente: "+money(balanceCents/100))+"\nConsulta y descarga tu comprobante en https://portalitcc.com/estudiantes";
}
function staffReceiptAccess(u,r){
  return admin(u) || (u?.role==="CAJERO" && allowed(u,r.campus_id) && (hasPermission(u,"download_receipts") || (hasPermission(u,"create_payments") && Number(r.owner_user_id)===Number(u.id))));
}
async function getReceipt(pid){
  const row=(await q(`SELECT m.*, s.phone_e164 AS student_phone, COALESCE(p.status::text,'ELIMINADO') AS payment_status, TRUE AS tracked
    FROM itcc_cash_movements m LEFT JOIN payments p ON p.id=m.payment_id LEFT JOIN students s ON s.id=m.student_id WHERE m.payment_id=$1`,[pid])).rows[0];
  if(row) return row;
  return (await q(`SELECT p.id AS payment_id,p.student_id,s.full_name AS student_name,s.phone_e164 AS student_phone,s.campus_id,c.name AS campus_name,p.created_by AS owner_user_id,u.username AS owner_name,p.amount,p.method,p.created_at AS recorded_at,p.status::text AS payment_status,FALSE AS tracked
    FROM payments p JOIN students s ON s.id=p.student_id LEFT JOIN campuses c ON c.id=s.campus_id LEFT JOIN users u ON u.id=p.created_by WHERE p.id=$1`,[pid])).rows[0];
}
function statusText(r){
  return r.payment_status==="CONFIRMED"?"CONFIRMADO":r.payment_status==="CANCELED"?"CANCELADO":"NO VIGENTE ("+String(r.payment_status||"")+")";
}
async function pdf(res,filename,draw){
  const doc=new PDFDocument({size:"LETTER",margin:42,bufferPages:true});
  const chunks=[];
  const result=new Promise((ok,no)=>{doc.on("data",b=>chunks.push(b));doc.once("end",()=>ok(Buffer.concat(chunks)));doc.once("error",no);});
  // Render entero antes de responder: evita una descarga parcial por una excepción.
  try{draw(doc);doc.end();}catch(e){doc.destroy();result.catch(()=>{});throw e;}
  const data=await result;
  res.set("Content-Type","application/pdf");
  res.set("Content-Disposition",'attachment; filename="'+filename+'.pdf"');
  res.send(data);
}
function heading(doc,title,number){
  doc.fillColor("#482080").font("Helvetica-Bold").fontSize(23).text("Universidad y Preparatoria ITCC");
  doc.fontSize(17).text(title).fillColor("#17003E").fontSize(13).text(number).moveDown();
}
function line(doc,label,value){
  doc.fillColor("#17003E").font("Helvetica-Bold").fontSize(11).text(label+": ",{continued:true});
  doc.font("Helvetica").text(String(value??"—"));
}
function receiptPDF(res,r){
  return pdf(res,"comprobante-"+folio("PG",r.payment_id),doc=>{
    heading(doc,"Comprobante de abono de graduación",folio("PG",r.payment_id));
    line(doc,"Alumno",r.student_name);line(doc,"Campus",r.campus_name);
    line(doc,"Fecha y hora",time(r.recorded_at));line(doc,"Registró",r.owner_name||"No disponible");
    line(doc,"Método",r.method);line(doc,"Estado",statusText(r));
    doc.moveDown().fillColor("#482080").font("Helvetica-Bold").fontSize(28).text(money(r.amount)).moveDown();
    if(r.total_paid_after!=null){line(doc,"Total abonado al registrar",money(r.total_paid_after));line(doc,"Saldo al registrar",money(r.balance_after));doc.moveDown();}
    if(!r.tracked) doc.font("Helvetica").fontSize(11).text("Pago histórico: no se incorpora a los cortes nuevos.");
    if(r.payment_status!=="CONFIRMED") doc.fillColor("#b91c1c").font("Helvetica-Bold").fontSize(14).text("NO VÁLIDO COMO ABONO VIGENTE").moveDown();
    doc.fillColor("#17003E").font("Helvetica").fontSize(11).text("Comprobante interno de pago. No es una factura fiscal. Consulta el estado actualizado en el portal estudiantil: portalitcc.com/estudiantes.");
  });
}
const cutQuery=`SELECT b.*,
  COALESCE(m.n,0)::int AS n, COALESCE(m.total,0) AS total,
  COALESCE(m.efectivo,0) AS efectivo, COALESCE(m.transfer,0) AS transfer, COALESCE(m.tarjeta,0) AS tarjeta,
  COALESCE(m.alerts,0)::int AS alerts,
  COALESCE(h.n,0)::int AS handovers,
  COALESCE(h.efectivo,0) AS received_efectivo,COALESCE(h.transfer,0) AS received_transfer,COALESCE(h.tarjeta,0) AS received_tarjeta
  FROM itcc_cash_boxes b
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS n,SUM(m.amount) AS total,
      SUM(m.amount) FILTER(WHERE m.method='Efectivo') AS efectivo,
      SUM(m.amount) FILTER(WHERE m.method='Transferencia') AS transfer,
      SUM(m.amount) FILTER(WHERE m.method='Tarjeta') AS tarjeta,
      COUNT(*) FILTER(WHERE p.status::text IS DISTINCT FROM 'CONFIRMED' OR p.amount IS DISTINCT FROM m.amount OR p.method::text IS DISTINCT FROM m.method
        OR EXISTS(SELECT 1 FROM itcc_cash_payment_events ev WHERE ev.payment_id=m.payment_id)) AS alerts
    FROM itcc_cash_movements m LEFT JOIN payments p ON p.id=m.payment_id WHERE m.box_id=b.id
  ) m ON true
  LEFT JOIN LATERAL (SELECT COUNT(*) AS n,SUM(efectivo) AS efectivo,SUM(transfer) AS transfer,SUM(tarjeta) AS tarjeta FROM itcc_cash_handover WHERE box_id=b.id) h ON true`;
function reconciled(b){return !!b.closed_at && labels.every(k=>cents(b[k])===cents(b["received_"+k]));}
function cutStatus(b){return !b.closed_at?"ABIERTA":reconciled(b)?"CONCILIADA":b.handovers?"CON DIFERENCIA / PARCIAL":"PENDIENTE DE RECEPCIÓN";}
function boxAccess(u,b){return admin(u)||(Number(b.owner_user_id)===Number(u.id)&&allowed(u,b.campus_id));}
async function loadBox(req){
  const b=(await q(cutQuery+" WHERE b.id=$1",[id(req.params.id)])).rows[0];
  if(!b) fail(404,"Corte no encontrado.");
  if(!boxAccess(req.session.user,b)) fail(403,"No autorizado para este corte.");
  return b;
}
async function movements(b){
  return (await q(`SELECT m.*,COALESCE(p.status::text,'ELIMINADO') AS payment_status,
    EXISTS(SELECT 1 FROM itcc_cash_payment_events e WHERE e.payment_id=m.payment_id) AS changed
    FROM itcc_cash_movements m LEFT JOIN payments p ON p.id=m.payment_id WHERE m.box_id=$1 ORDER BY m.recorded_at,m.payment_id`,[b.id])).rows;
}
async function handovers(b){return (await q("SELECT * FROM itcc_cash_handover WHERE box_id=$1 ORDER BY id",[b.id])).rows;}
function summaryTable(b){
  return '<div class="table-responsive"><table class="table table-sm"><thead><tr><th>Método</th><th>Registrado</th><th>Recibido / verificado</th><th>Por conciliar</th></tr></thead><tbody>'+labels.map((k,i)=>'<tr><td>'+methods[i]+'</td><td>'+money(b[k])+'</td><td>'+money(b["received_"+k])+'</td><td>'+money((cents(b[k])-cents(b["received_"+k]))/100)+'</td></tr>').join("")+'</tbody></table></div>';
}
function alertBox(b){return b.alerts?'<div class="alert alert-warning">'+b.alerts+' pago(s) con cambios, cancelación o eliminación en origen. La responsabilidad de caja conserva el importe original; revisa el ajuste por separado antes de darlo por resuelto.</div>':"";}
function badge(b){return '<span class="badge '+(!b.closed_at?"bg-primary":reconciled(b)?"bg-success":"bg-warning text-dark")+'">'+cutStatus(b)+'</span>';}
function pdfCut(res,b,moves,received){
  return pdf(res,"corte-"+folio("CC",b.id),doc=>{
    heading(doc,b.closed_at?"Acta de corte y recepción de caja":"Estado de caja abierta (no es un corte)",folio("CC",b.id));
    line(doc,"Responsable",b.owner_name);line(doc,"Campus",b.campus_name);line(doc,"Apertura",time(b.opened_at));line(doc,"Cierre",time(b.closed_at));
    line(doc,"Cerró",b.closed_by_name);line(doc,"Estado",cutStatus(b));line(doc,"Abonos",b.n);
    doc.moveDown();
    for(let i=0;i<labels.length;i++){const k=labels[i];line(doc,methods[i],money(b[k])+" | Recibido/verificado: "+money(b["received_"+k])+" | Diferencia: "+money((cents(b[k])-cents(b["received_"+k]))/100));}
    doc.moveDown().font("Helvetica-Bold").fontSize(19).text("TOTAL REGISTRADO: "+money(b.total));
    if(b.alerts) doc.moveDown().font("Helvetica").fontSize(11).text("ALERTA: "+b.alerts+" pago(s) con cambios. No se descuentan del total original automáticamente.");
    doc.moveDown().font("Helvetica-Bold").fontSize(13).text("Recepciones administrativas");
    if(!received.length) doc.font("Helvetica").fontSize(10).text("Sin recepción registrada.");
    for(const h of received){
      doc.fontSize(10).font("Helvetica").text(folio("RC",h.id)+" | "+time(h.created_at)+" | "+h.receiver_name);
      doc.text("Efectivo "+money(h.efectivo)+" | Transferencia "+money(h.transfer)+" | Tarjeta "+money(h.tarjeta));
      if(h.note) doc.text("Observaciones: "+h.note);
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
  });
}
export function registerCashControl(app,render,requireStudentPortal){
  const staff=[requireAuth,requireRole("ADMIN","CAJERO")];
  const cashHandler=fn=>safe(async(req,res)=>{if(!isCashier(req.session.user))fail(403,"No autorizado.");await fn(req,res);});
  function page(req,res,title,body){render(req,res,"layout",{title,active:"cash",body});}
  app.get("/finance/receipts/:id.pdf",...staff,safe(async(req,res)=>{
    const r=await getReceipt(id(req.params.id));
    if(!r) fail(404,"Pago no encontrado.");
    if(!staffReceiptAccess(req.session.user,r)) fail(403,"No autorizado.");
    await receiptPDF(res,r);
  }));
  app.get("/finance/receipts/:id",...staff,safe(async(req,res)=>{
    const r=await getReceipt(id(req.params.id));
    if(!r) fail(404,"Pago no encontrado.");
    if(!staffReceiptAccess(req.session.user,r)) fail(403,"No autorizado.");
    const phone=String(r.student_phone||"").replace(/\D/g,"");
    const message=paymentMessage(r.student_name,r.amount,r.payment_id,r.total_paid_after,cents(r.balance_after));
    const wa=r.payment_status==="CONFIRMED"&&/^\d{10,15}$/.test(phone)?'<a class="btn btn-success" target="_blank" rel="noopener noreferrer" href="https://wa.me/'+phone+'?text='+encodeURIComponent(message)+'">Enviar aviso por WhatsApp</a>':"";
    page(req,res,"Comprobante de pago",'<div class="card"><div class="card-body"><h3>'+esc(folio("PG",r.payment_id))+'</h3><p>'+esc(r.student_name)+' · '+esc(r.campus_name)+'</p><h2>'+money(r.amount)+'</h2><p>'+esc(r.method)+' · '+esc(time(r.recorded_at))+' · '+esc(statusText(r))+'</p>'+(r.total_paid_after!=null?'<p>Total abonado al registrar: '+money(r.total_paid_after)+' · Saldo: '+money(r.balance_after)+'</p>':'')+(r.tracked?'<p>Caja '+esc(folio("CC",r.box_id))+'</p>':'<p>Pago histórico, fuera de cortes nuevos.</p>')+'<div class="d-flex flex-wrap gap-2"><a class="btn btn-primary" href="/finance/receipts/'+r.payment_id+'.pdf">Descargar comprobante PDF</a>'+wa+'<a class="btn btn-outline-secondary" href="/finance/collect">Registrar otro abono</a><a class="btn btn-outline-secondary" href="/cash">Cortes de caja</a></div></div></div>');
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
    const open=rows.filter(b=>!b.closed_at);
    const pending=rows.filter(b=>b.closed_at&&!reconciled(b));
    const cashDue=pending.reduce((sum,b)=>sum+cents(b.efectivo)-cents(b.received_efectivo),0)/100;
    const list=rows.map(b=>'<tr><td>'+folio("CC",b.id)+'</td><td>'+esc(b.owner_name)+'</td><td>'+esc(b.campus_name)+'</td><td>'+esc(time(b.opened_at))+'</td><td>'+esc(time(b.closed_at))+'</td><td>'+b.n+'</td><td>'+money(b.total)+'</td><td>'+badge(b)+(b.alerts?' <span class="badge bg-danger">Revisar</span>':'')+'</td><td><a class="btn btn-sm btn-outline-primary" href="/cash/'+b.id+'">Ver</a></td></tr>').join("");
    page(req,res,admin(u)?"Cortes de caja":"Mi caja",'<div class="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2"><h3 class="mb-0">'+(admin(u)?"Cortes de caja":"Mi caja")+'</h3><a class="btn btn-primary" href="/finance/collect">Registrar abono</a></div>'+filterForm+'<div class="row g-3 mb-3"><div class="col-md-4"><div class="card card-body"><small>Cajas abiertas</small><h3>'+open.length+'</h3><strong>'+money(open.reduce((s,b)=>s+Number(b.total),0))+'</strong></div></div><div class="col-md-4"><div class="card card-body"><small>Cortes pendientes o parciales</small><h3>'+pending.length+'</h3></div></div><div class="col-md-4"><div class="card card-body"><small>Efectivo pendiente de recepción (cortes cerrados)</small><h3>'+money(cashDue)+'</h3></div></div></div><p class="text-muted">Solo abonos de paquetes registrados después de activar el módulo. Transferencias y tarjetas se verifican por separado; no representan efectivo a entregar.</p><div class="card card-body"><div class="table-responsive"><table class="table table-hover align-middle"><thead><tr><th>Folio</th><th>Usuario</th><th>Campus</th><th>Apertura</th><th>Cierre</th><th>Pagos</th><th>Registrado</th><th>Estado</th><th></th></tr></thead><tbody>'+ (list||'<tr><td colspan="9">No hay movimientos nuevos. La primera caja se abre con el primer abono.</td></tr>')+'</tbody></table></div></div>');
  }));
  app.get("/cash/:id",...staff,cashHandler(async(req,res)=>{
    const b=await loadBox(req), u=req.session.user;
    const [moves,received]=await Promise.all([movements(b),handovers(b)]);
    const rows=moves.map(m=>'<tr><td>'+esc(time(m.recorded_at))+'</td><td><a href="/finance/receipts/'+m.payment_id+'.pdf">'+folio("PG",m.payment_id)+'</a></td><td>'+esc(m.student_name)+'</td><td>'+esc(m.method)+'</td><td>'+money(m.amount)+'</td><td>'+esc(statusText(m))+(m.changed?' · Revisar':'')+'</td></tr>').join("");
    const history=received.map(h=>'<tr><td>'+folio("RC",h.id)+'</td><td>'+esc(time(h.created_at))+'</td><td>'+esc(h.receiver_name)+'</td><td>'+money(h.efectivo)+'</td><td>'+money(h.transfer)+'</td><td>'+money(h.tarjeta)+'</td><td>'+esc(h.note)+'</td></tr>').join("");
    const close=!b.closed_at&&b.n?'<form method="post" action="/cash/'+b.id+'/close" onsubmit="return confirm(\'¿Cerrar este corte? Los siguientes pagos quedarán en otra caja.\')">'+csrfInput(req)+'<button class="btn btn-warning">Cerrar corte</button></form>':"";
    const receive=admin(u)&&b.closed_at&&!reconciled(b)?'<div class="card card-body mt-3"><h5>Registrar recepción administrativa</h5><p>Escribe solo lo que recibes ahora en efectivo y lo que verificas ahora en el banco. No repitas entregas anteriores. Los importes parciales mantienen el corte pendiente.</p><form method="post" action="/cash/'+b.id+'/receive">'+csrfInput(req)+keyInput()+'<div class="row g-2">'+labels.map((k,i)=>'<div class="col-md-4"><label class="form-label">'+methods[i]+'</label><input class="form-control" type="number" min="0" step="0.01" required name="'+k+'" value="0"><small>Pendiente: '+money((cents(b[k])-cents(b["received_"+k]))/100)+'</small></div>').join("")+'<div class="col-12"><label class="form-label">Observaciones / referencias bancarias</label><textarea name="note" class="form-control" maxlength="1000"></textarea></div></div><button class="btn btn-success mt-3">Confirmar recepción</button></form></div>':"";
    page(req,res,"Detalle de caja",'<a href="/cash" class="btn btn-outline-secondary mb-3">Volver a cortes</a><div class="card card-body"><div class="d-flex justify-content-between flex-wrap gap-2"><h3>'+folio("CC",b.id)+'</h3>'+badge(b)+'</div><p>'+esc(b.owner_name)+' · '+esc(b.campus_name)+'</p><p>Apertura: '+esc(time(b.opened_at))+' | Cierre: '+esc(time(b.closed_at))+'</p><h3>'+money(b.total)+' <small class="fs-6">registrados</small></h3>'+summaryTable(b)+alertBox(b)+'<div class="d-flex flex-wrap gap-2">'+close+'<a class="btn btn-primary" href="/cash/'+b.id+'/pdf">Descargar '+(b.closed_at?"acta de corte":"estado de caja")+' PDF</a></div></div>'+receive+'<div class="card card-body mt-3"><h5>Pagos del corte ('+b.n+')</h5><div class="table-responsive"><table class="table table-sm"><thead><tr><th>Fecha</th><th>Folio</th><th>Alumno</th><th>Método</th><th>Importe</th><th>Estado actual</th></tr></thead><tbody>'+rows+'</tbody></table></div></div><div class="card card-body mt-3"><h5>Recepciones registradas</h5><div class="table-responsive"><table class="table table-sm"><thead><tr><th>Folio</th><th>Fecha</th><th>Recibió</th><th>Efectivo</th><th>Transferencia</th><th>Tarjeta</th><th>Observaciones</th></tr></thead><tbody>'+(history||'<tr><td colspan="7">Sin recepciones.</td></tr>')+'</tbody></table></div></div>');
  }));
  app.get("/cash/:id/pdf",...staff,cashHandler(async(req,res)=>{
    const b=await loadBox(req);
    const [moves,received]=await Promise.all([movements(b),handovers(b)]);
    await pdfCut(res,b,moves,received);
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
      const n=(await c.query("SELECT COUNT(*)::int AS n FROM itcc_cash_movements WHERE box_id=$1",[bid])).rows[0].n;
      if(!n)fail(409,"No hay pagos para cerrar.");
      const closed=(await c.query("UPDATE itcc_cash_boxes SET closed_at=clock_timestamp(),closed_by=$2,closed_by_name=$3 WHERE id=$1 RETURNING closed_at",[bid,u.id,u.username])).rows[0];
      await c.query("INSERT INTO itcc_cash_boxes(owner_user_id,owner_name,campus_id,campus_name,opened_at) VALUES($1,$2,$3,$4,$5)",[b.owner_user_id,b.owner_name,b.campus_id,b.campus_name,closed.closed_at]);
      await log(c,u,"CLOSE_ITCC_CASH","CASHBOX",bid,{payments:n,owner_user_id:b.owner_user_id,campus_id:b.campus_id});
      // La siguiente caja queda abierta con fecha de inicio igual al cierre anterior.
    });
    res.redirect(303,"/cash/"+bid);
  }));
  app.post("/cash/:id/receive",...staff,requireRole("ADMIN"),cashHandler(async(req,res)=>{
    checkCsrf(req);const u=req.session.user,bid=id(req.params.id),key=uuid(req.body.request_key);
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
      const r=(await c.query("INSERT INTO itcc_cash_handover(box_id,efectivo,transfer,tarjeta,receiver_id,receiver_name,note,request_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",[bid,...vals,u.id,u.username,note,key])).rows[0];
      await log(c,u,"RECEIVE_ITCC_CASH","CASHBOX",bid,{receipt_id:r.id,efectivo:vals[0],transfer:vals[1],tarjeta:vals[2]});
    });
    res.redirect(303,"/cash/"+bid);
  }));
}
