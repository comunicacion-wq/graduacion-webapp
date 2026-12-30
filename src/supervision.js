// ITCC 3.4 — Supervisión por responsable y avisos transaccionales.
import crypto from "node:crypto";
import ExcelJS from "exceljs";
import {q} from "./db.js";
import {requireAuth,requireRole} from "./security.js";

const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const money=v=>Number(v||0).toLocaleString("es-MX",{style:"currency",currency:"MXN"});
const fmt=v=>v?new Intl.DateTimeFormat("es-MX",{dateStyle:"short",timeStyle:"short",timeZone:"America/Matamoros"}).format(new Date(v)):"—";
const folio=(k,v)=>v?k+"-"+String(v).padStart(8,"0"):"—";
const validEmail=v=>typeof v==="string"&&v.length<=254&&/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(v);
const validPhone=v=>/^\+[1-9][0-9]{9,14}$/.test(String(v||""));
const validID=v=>/^\d{1,10}$/.test(String(v||""))&&+v>0&&+v<=2147483647;
const validDate=v=>/^\d{4}-\d{2}-\d{2}$/.test(v)&&!isNaN(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const labels={CREATE_PAYMENT:"Abono",CREATE_EXTRA_TICKET_SALE:"Venta de boletos extra",CANCEL_PAYMENT:"Cancelación de abono",APPROVE_CANCEL_PAYMENT:"Cancelación autorizada",CANCEL_EXTRA_TICKET_SALE:"Cancelación de boletos extra",CREATE_REFUND:"Devolución",OPEN_ITCC_CASH:"Apertura de caja",CLOSE_ITCC_CASH:"Cierre de caja",RECEIVE_ITCC_CASH:"Recepción de corte",CREATE_TARIFF:"Alta de tarifa",EDIT_TARIFF:"Edición de tarifa",DISABLE_TARIFF:"Desactivación de tarifa",UPDATE_PACKAGE_PRICE:"Cambio de precio de paquete",UPDATE_STUDENT:"Edición de alumno / paquete",CREATE_REQUEST:"Solicitud administrativa",APPROVE_REQUEST:"Solicitud aprobada",REJECT_REQUEST:"Solicitud rechazada",VOID_ITCC_TEST_CUT:"Anulación de corte de prueba"};
const err=(status,message)=>Object.assign(new Error(message),{status,publicMessage:message});
const safe=fn=>async(req,res)=>{try{res.set("Cache-Control","private, no-store");if(req.session.user?.role!=="ADMIN")throw err(403,"No autorizado.");await fn(req,res);}catch(e){console.error("ITCC supervisión",e.code||e.status||"error");if(!res.headersSent)res.status(e.status||500).send(esc(e.publicMessage||"No se pudo completar la consulta."));}};
const csrf=req=>'<input type="hidden" name="csrf" value="'+esc(req.session.supervisionCsrf ||= crypto.randomBytes(32).toString("hex"))+'">';
const check=req=>typeof req.body.csrf==="string"&&req.body.csrf===req.session.supervisionCsrf;
const card=(t,b)=>'<div class="card card-body mb-3"><h5>'+esc(t)+'</h5>'+b+'</div>';
const table=(h,rows)=>'<div class="table-responsive"><table class="table table-sm"><thead><tr>'+h.map(x=>'<th>'+esc(x)+'</th>').join("")+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(x=>'<td>'+esc(x)+'</td>').join("")+'</tr>').join("")+'</tbody></table></div>';

export async function prepareSupervision(){
  await q(`
    CREATE TABLE IF NOT EXISTS itcc_supervision_settings(
      id INTEGER PRIMARY KEY CHECK(id=1),email TEXT NOT NULL DEFAULT '',email_enabled BOOLEAN NOT NULL DEFAULT false,
      whatsapp_enabled BOOLEAN NOT NULL DEFAULT false,updated_by INTEGER,updated_at TIMESTAMPTZ
    );
    ALTER TABLE itcc_supervision_settings ADD COLUMN IF NOT EXISTS verified_email TEXT, ADD COLUMN IF NOT EXISTS verification_hash TEXT, ADD COLUMN IF NOT EXISTS verification_expires TIMESTAMPTZ;
    INSERT INTO itcc_supervision_settings(id) VALUES(1) ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS itcc_whatsapp_consents(student_id INTEGER PRIMARY KEY,phone TEXT NOT NULL,allowed BOOLEAN NOT NULL,recorded_by INTEGER NOT NULL,recorded_at TIMESTAMPTZ DEFAULT clock_timestamp());
    CREATE TABLE IF NOT EXISTS itcc_supervision_events(
      id BIGSERIAL PRIMARY KEY,audit_id BIGINT UNIQUE,action TEXT NOT NULL,actor_user_id INTEGER,actor_name TEXT NOT NULL,
      occurred_at TIMESTAMPTZ NOT NULL,payload JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS itcc_notice_outbox(
      id BIGSERIAL PRIMARY KEY,event_id BIGINT REFERENCES itcc_supervision_events(id),channel TEXT NOT NULL CHECK(channel IN ('EMAIL','WHATSAPP')),
      recipient TEXT NOT NULL,payload JSONB NOT NULL,state TEXT NOT NULL DEFAULT 'PENDING',attempts INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),next_attempt TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      claimed_at TIMESTAMPTZ,provider_id TEXT,last_error TEXT,UNIQUE(event_id,channel)
    );
    CREATE INDEX IF NOT EXISTS itcc_notices_pending_idx ON itcc_notice_outbox(state,next_attempt);
    CREATE TABLE IF NOT EXISTS itcc_notice_capture_failures(audit_id BIGINT PRIMARY KEY,action TEXT NOT NULL,error_code TEXT NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp());
    CREATE OR REPLACE FUNCTION itcc_supervision_capture() RETURNS TRIGGER AS $capture$
    DECLARE d JSONB; m JSONB; p JSONB; st JSONB; u JSONB; b JSONB; t JSONB; cfg itcc_supervision_settings%ROWTYPE; consent itcc_whatsapp_consents%ROWTYPE;
      eid BIGINT; sid INTEGER; oid INTEGER; actor TEXT; kind TEXT; code TEXT; campus TEXT; phone TEXT; amount TEXT; payload JSONB;
    BEGIN
      IF NEW.action NOT IN ('CREATE_PAYMENT','CREATE_EXTRA_TICKET_SALE','CANCEL_PAYMENT','APPROVE_CANCEL_PAYMENT','CANCEL_EXTRA_TICKET_SALE','CREATE_REFUND','OPEN_ITCC_CASH','CLOSE_ITCC_CASH','RECEIVE_ITCC_CASH','CREATE_TARIFF','EDIT_TARIFF','DISABLE_TARIFF','UPDATE_PACKAGE_PRICE','UPDATE_STUDENT','CREATE_REQUEST','APPROVE_REQUEST','REJECT_REQUEST','VOID_ITCC_TEST_CUT') THEN RETURN NEW; END IF;
      d:=COALESCE(to_jsonb(NEW)->'details','{}'::jsonb);
      IF d->>'test_box_id' IS NOT NULL THEN RETURN NEW; END IF;
      SELECT to_jsonb(x) INTO u FROM users x WHERE x.id=NEW.actor_user_id;
      actor:=COALESCE(NULLIF(CONCAT_WS(' ',NULLIF(u->>'staff_title',''),NULLIF(u->>'staff_full_name','')),''),u->>'username','Cuenta ID '||NEW.actor_user_id::text,'Sistema');
      IF NEW.action IN ('CREATE_PAYMENT','CANCEL_PAYMENT','APPROVE_CANCEL_PAYMENT') THEN
        kind:='PG'; oid:=NEW.entity_id;
        SELECT to_jsonb(x) INTO p FROM payments x WHERE x.id=oid;
        SELECT to_jsonb(x) INTO m FROM itcc_cash_movements x WHERE x.payment_id=oid;
        sid:=COALESCE((m->>'student_id')::int,(p->>'student_id')::int);
      ELSIF NEW.action IN ('CREATE_EXTRA_TICKET_SALE','CANCEL_EXTRA_TICKET_SALE') THEN
        kind:='BE'; oid:=(d->>'sale_id')::int;
        SELECT to_jsonb(x) INTO p FROM extra_ticket_sales x WHERE x.id=oid;
        SELECT to_jsonb(x) INTO m FROM itcc_cash_extra_movements x WHERE x.sale_id=oid;
        sid:=COALESCE((m->>'student_id')::int,(p->>'student_id')::int,NEW.entity_id);
      ELSIF NEW.action IN ('OPEN_ITCC_CASH','CLOSE_ITCC_CASH','RECEIVE_ITCC_CASH','VOID_ITCC_TEST_CUT') THEN
        kind:='CC'; oid:=NEW.entity_id;
        SELECT to_jsonb(x) INTO b FROM itcc_cash_boxes x WHERE x.id=oid;
      ELSIF NEW.action IN ('CREATE_REFUND','UPDATE_STUDENT') THEN
        sid:=NEW.entity_id;
        -- v3.5: registrar también ediciones generales del alumno.
      ELSIF NEW.action IN ('CREATE_TARIFF','EDIT_TARIFF','DISABLE_TARIFF') THEN
        SELECT to_jsonb(x) INTO t FROM itcc_extra_tariffs x WHERE x.id=NEW.entity_id;
      END IF;
      IF sid IS NOT NULL THEN
        SELECT to_jsonb(x) INTO st FROM students x WHERE x.id=sid;
        SELECT name INTO campus FROM campuses WHERE id=(st->>'campus_id')::int;
      END IF;
      IF kind IS NOT NULL AND oid IS NOT NULL THEN code:=kind||'-'||lpad(oid::text,GREATEST(8,length(oid::text)),'0'); END IF;
      amount:=COALESCE(m->>'amount',p->>'amount',p->>'total_amount',d->>'amount',d->>'total_amount',t->>'unit_price',d->>'new_cost');
      payload:=jsonb_strip_nulls(jsonb_build_object('action',NEW.action,'actor',actor,'at',NEW.created_at,'student_id',sid,
        'student_name',COALESCE(m->>'student_name',st->>'full_name'),'campus',COALESCE(m->>'campus_name',b->>'campus_name',campus),
        'folio',code,'amount',amount,'method',COALESCE(m->>'method',p->>'method',p->>'itcc_payment_method'),
        'receiver',COALESCE(m->>'owner_staff_label',m->>'owner_name',b->>'owner_staff_label',b->>'owner_name'),
        'box',CASE WHEN m->>'box_id' IS NOT NULL THEN 'CC-'||lpad(m->>'box_id',8,'0') END,
        'total_paid',COALESCE(m->>'total_paid_after',d->>'total_paid'),'balance',COALESCE(m->>'balance_after',d->>'balance'),'quantity',m->>'quantity',
        'cash_received',d->>'efectivo','transfer_received',d->>'transfer','card_received',d->>'tarjeta',
        'tariff',t->>'label','previous_price',COALESCE(d->'before'->>'unit_price',d->>'previous_cost'),
        'new_price',COALESCE(d->'after'->>'unit_price',d->>'new_cost'),'reference_id',NEW.entity_id)
        ||CASE WHEN NEW.action='UPDATE_STUDENT' THEN jsonb_build_object(
          'changed_fields',d->>'changed_fields','previous_package',d->>'previous_package','new_package',d->>'new_package',
          'previous_package_price',d->>'previous_package_price','new_package_price',d->>'new_package_price')
          ELSE '{}'::jsonb END);
      INSERT INTO itcc_supervision_events(audit_id,action,actor_user_id,actor_name,occurred_at,payload)
        VALUES(NEW.id,NEW.action,NEW.actor_user_id,actor,COALESCE(NEW.created_at::timestamptz,clock_timestamp()),payload)
        ON CONFLICT(audit_id) DO NOTHING RETURNING id INTO eid;
      IF eid IS NULL THEN RETURN NEW; END IF;
      SELECT * INTO cfg FROM itcc_supervision_settings WHERE id=1;
      IF cfg.email_enabled AND cfg.email<>'' AND cfg.verified_email=cfg.email THEN
        INSERT INTO itcc_notice_outbox(event_id,channel,recipient,payload) VALUES(eid,'EMAIL',cfg.email,payload);
      END IF;
      IF cfg.whatsapp_enabled AND NEW.action IN ('CREATE_PAYMENT','CREATE_EXTRA_TICKET_SALE') AND sid IS NOT NULL THEN
        phone:=st->>'phone_e164'; SELECT * INTO consent FROM itcc_whatsapp_consents WHERE student_id=sid;
        IF consent.allowed AND consent.phone=phone AND phone ~ '^[+][1-9][0-9]{9,14}$' THEN
          INSERT INTO itcc_notice_outbox(event_id,channel,recipient,payload) VALUES(eid,'WHATSAPP',phone,payload);
        ELSE
          INSERT INTO itcc_notice_outbox(event_id,channel,recipient,payload,state,last_error) VALUES(eid,'WHATSAPP','No autorizado',payload,'SKIPPED','Sin consentimiento vigente o teléfono válido.');
        END IF;
      END IF;
      RETURN NEW;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'ITCC: no se generó aviso del evento de auditoría % (SQLSTATE %)',NEW.id,SQLSTATE;
      BEGIN
        INSERT INTO itcc_notice_capture_failures(audit_id,action,error_code) VALUES(NEW.id,NEW.action,SQLSTATE) ON CONFLICT DO NOTHING;
      EXCEPTION WHEN OTHERS THEN NULL; END;
      RETURN NEW;
    END; $capture$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS itcc_capture_supervision_audit ON audit_log;
    CREATE TRIGGER itcc_capture_supervision_audit AFTER INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION itcc_supervision_capture();
  `);
}
const readyEmail=()=>Boolean(process.env.RESEND_API_KEY);
const readyWA=()=>Boolean(/^AC[0-9a-f]{32}$/i.test(process.env.ITCC_TWILIO_ACCOUNT_SID||"")&&process.env.ITCC_TWILIO_AUTH_TOKEN&&validPhone(process.env.ITCC_WHATSAPP_FROM)&&/^HX[0-9a-f]{32}$/i.test(process.env.ITCC_WHATSAPP_PAYMENT_TEMPLATE||"")&&/^HX[0-9a-f]{32}$/i.test(process.env.ITCC_WHATSAPP_EXTRA_TEMPLATE||""));
const clean=v=>String(v??"—").replace(/[\r\n\t]+/g," ").trim().slice(0,180)||"—";
export function emailBody(p){
 if(p.action==="VERIFY_EMAIL")return "ITCC · Confirma tu correo de Administración General\n\nCódigo de verificación: "+p.code+"\nEs válido por 15 minutos. Escríbelo dentro de Control financiero > Notificaciones administrativas. No contiene información de alumnos.";
 const fields=[["Movimiento",labels[p.action]||p.action],["Fecha",fmt(p.at)],["Realizó",p.actor],["Alumno",p.student_name],["Expediente",p.action==="UPDATE_STUDENT"?p.student_id:null],["Campos modificados",p.changed_fields],["Paquete anterior",p.previous_package],["Paquete nuevo",p.new_package],["Precio contratado anterior",p.previous_package_price==null?null:money(p.previous_package_price)],["Precio contratado nuevo",p.new_package_price==null?null:money(p.new_package_price)],["Campus/caja",p.campus],["Folio",p.folio],["Caja",p.box],["Responsable original",p.receiver],["Importe",p.amount==null?null:money(p.amount)],["Método",p.method],["Total abonado",p.total_paid==null?null:money(p.total_paid)],["Saldo",p.balance==null?null:money(p.balance)],["Cantidad",p.quantity],["Efectivo recibido",p.cash_received==null?null:money(p.cash_received)],["Transferencia verificada",p.transfer_received==null?null:money(p.transfer_received)],["Tarjeta verificada",p.card_received==null?null:money(p.card_received)],["Tarifa",p.tariff],["Precio anterior",p.previous_price==null?null:money(p.previous_price)],["Precio nuevo",p.new_price==null?null:money(p.new_price)]];
 return "CONTROL FINANCIERO ITCC\n\n"+fields.filter(([,v])=>v!=null&&v!=="").map(([k,v])=>k+": "+clean(v)).join("\n")+"\n\nConsulta con tu cuenta administrativa: https://portalitcc.com/finance/control\nRegistro interno; no confirma depósitos bancarios.";
}
export function waVariables(p){
 const v={1:clean(p.student_name),2:clean(p.campus),3:money(p.amount),4:clean(p.receiver||p.actor),5:clean(p.folio)};
 if(p.action==="CREATE_PAYMENT"){v[6]=p.total_paid==null?"Consulta tu portal":money(p.total_paid);v[7]=p.balance==null?"Consulta tu portal":Number(p.balance)<0?"A favor "+money(Math.abs(Number(p.balance))):money(p.balance);}
 else v[6]=clean(p.quantity);
 return v;
}
export async function deliver(row,fetcher=fetch,env=process.env){
 const p=row.payload,signal=AbortSignal.timeout(12000);let response;
 if(row.channel==="EMAIL"){
   response=await fetcher("https://api.resend.com/emails",{method:"POST",signal,headers:{Authorization:"Bearer "+env.RESEND_API_KEY,"Content-Type":"application/json","Idempotency-Key":"itcc-aviso-"+row.id},body:JSON.stringify({from:"Sistema de Graduación ITCC <notificaciones@avisos.portalitcc.com>",to:[row.recipient],subject:"ITCC | "+(labels[p.action]||"Prueba de notificación")+(p.folio?" | "+p.folio:""),text:emailBody(p)})});
 }else{
   const body=new URLSearchParams({From:"whatsapp:"+env.ITCC_WHATSAPP_FROM,To:"whatsapp:"+row.recipient,ContentSid:p.action==="CREATE_PAYMENT"?env.ITCC_WHATSAPP_PAYMENT_TEMPLATE:env.ITCC_WHATSAPP_EXTRA_TEMPLATE,ContentVariables:JSON.stringify(waVariables(p))});
   response=await fetcher("https://api.twilio.com/2010-04-01/Accounts/"+env.ITCC_TWILIO_ACCOUNT_SID+"/Messages.json",{method:"POST",signal,headers:{Authorization:"Basic "+Buffer.from(env.ITCC_TWILIO_ACCOUNT_SID+":"+env.ITCC_TWILIO_AUTH_TOKEN).toString("base64"),"Content-Type":"application/x-www-form-urlencoded"},body:body.toString()});
 }
 if(!response.ok)throw Object.assign(new Error("Proveedor HTTP "+response.status),{httpStatus:response.status});
 const result=await response.json();if(!(result.id||result.sid))throw new Error("Proveedor sin confirmación");
 return String(result.id||result.sid).slice(0,160);
}
let started=false,running=false;
export function startSupervisionWorker(){
 if(started)return;started=true;
 const run=async()=>{
   if(running)return;running=true;
   try{
     await q("UPDATE itcc_notice_outbox SET state='REVIEW',last_error='Envío interrumpido: revisar proveedor.' WHERE state='PROCESSING' AND claimed_at<clock_timestamp()-interval '5 minutes'");
     const cfg=(await q("SELECT * FROM itcc_supervision_settings WHERE id=1")).rows[0];if(!cfg)return;
     await q("UPDATE itcc_notice_outbox SET state='SKIPPED',last_error='Destinatario administrativo modificado.' WHERE channel='EMAIL' AND state='PENDING' AND recipient<>$1",[cfg.email]);
     const channels=[...(readyEmail()?["EMAIL"]:[]),...(cfg.whatsapp_enabled&&readyWA()?["WHATSAPP"]:[])];if(!channels.length)return;
     const row=(await q(`WITH next AS(SELECT id FROM itcc_notice_outbox WHERE state='PENDING' AND channel=ANY($1::text[]) AND next_attempt<=clock_timestamp() AND (channel='WHATSAPP' OR payload->>'action'='VERIFY_EMAIL' OR $2::boolean) ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
       UPDATE itcc_notice_outbox o SET state='PROCESSING',attempts=attempts+1,claimed_at=clock_timestamp() FROM next WHERE o.id=next.id RETURNING o.*`,[channels,Boolean(cfg.email_enabled&&cfg.verified_email===cfg.email)])).rows[0];if(!row)return;
     if(row.channel==="WHATSAPP"){
       const c=(await q("SELECT z.allowed,z.phone,s.phone_e164 FROM itcc_whatsapp_consents z JOIN students s ON s.id=z.student_id WHERE z.student_id=$1",[row.payload.student_id])).rows[0];
       if(!c?.allowed||c.phone!==row.recipient||c.phone_e164!==row.recipient){await q("UPDATE itcc_notice_outbox SET state='SKIPPED',last_error='Teléfono o autorización modificados.' WHERE id=$1",[row.id]);return;}
       const origin=Number(String(row.payload.folio||"").split("-").at(-1));
       const active=(await q(row.payload.action==="CREATE_PAYMENT"?
         "SELECT 1 FROM payments p JOIN itcc_cash_movements m ON m.payment_id=p.id JOIN itcc_cash_boxes b ON b.id=m.box_id WHERE p.id=$1 AND p.status='CONFIRMED' AND p.amount=m.amount AND p.student_id=m.student_id AND p.created_by=m.owner_user_id AND p.method::text=m.method AND b.test_voided_at IS NULL":
         "SELECT 1 FROM extra_ticket_sales e JOIN itcc_cash_extra_movements m ON m.sale_id=e.id JOIN itcc_cash_boxes b ON b.id=m.box_id WHERE e.id=$1 AND e.payment_status='PAID' AND e.total_amount=m.amount AND e.student_id=m.student_id AND e.created_by=m.owner_user_id AND e.quantity=m.quantity AND e.unit_price=m.unit_price AND e.itcc_payment_method=m.method AND b.test_voided_at IS NULL",[origin])).rows.length;
       if(!active){await q("UPDATE itcc_notice_outbox SET state='SKIPPED',last_error='Operación cancelada o modificada antes del envío.' WHERE id=$1",[row.id]);return;}
     }
     if(row.channel==="EMAIL"){
       const latest=(await q("SELECT email,email_enabled,verified_email FROM itcc_supervision_settings WHERE id=1")).rows[0];
       if(latest?.email!==row.recipient||row.payload.action!=="VERIFY_EMAIL"&&(!latest.email_enabled||latest.verified_email!==latest.email)){
         await q("UPDATE itcc_notice_outbox SET state='SKIPPED',last_error='Configuración de correo cambió antes del envío.',payload=payload-'code' WHERE id=$1",[row.id]);return;
       }
     }
     if(row.channel==="EMAIL"&&row.payload.action==="VERIFY_EMAIL"&&Date.now()-new Date(row.created_at).getTime()>15*60000){await q("UPDATE itcc_notice_outbox SET state='SKIPPED',last_error='Código vencido; solicita otra prueba.',payload=payload-'code' WHERE id=$1",[row.id]);return;}
     try{
       const id=await deliver(row);await q("UPDATE itcc_notice_outbox SET state='ACCEPTED',provider_id=$2,last_error=NULL,payload=payload-'code' WHERE id=$1",[row.id,id]);
     }catch(e){
       const retry=row.channel==="EMAIL"&&row.attempts<5&&[429,500,502,503,504].includes(e.httpStatus);
       await q("UPDATE itcc_notice_outbox SET state=$2,last_error=$3,next_attempt=clock_timestamp()+interval '1 hour',payload=CASE WHEN $2='PENDING' THEN payload ELSE payload-'code' END WHERE id=$1",[row.id,retry?"PENDING":"REVIEW",e.httpStatus?"Proveedor HTTP "+e.httpStatus:"No se confirmó el envío; revisa el proveedor."]);
     }
   }catch(e){console.error("ITCC cola de avisos",e.code||"error");}finally{running=false;}
 };
 setInterval(run,3000).unref();
}
export function summarize(rows){
 const live=rows.filter(r=>r.payment_status==="CONFIRMED"&&!r.changed),sum=rs=>rs.reduce((s,r)=>s+Math.round(Number(r.amount||0)*100),0)/100;
 return {count:rows.length,gross:sum(rows),valid:sum(live),packages:sum(live.filter(r=>r.kind==="PG")),extras:sum(live.filter(r=>r.kind==="BE")),cash:sum(live.filter(r=>r.method==="Efectivo")),transfer:sum(live.filter(r=>r.method==="Transferencia")),card:sum(live.filter(r=>r.method==="Tarjeta")),alerts:rows.length-live.length};
}
export function registerSupervision(app,render,{readOwnerReport,cashRows}){
 const staff=[requireAuth,requireRole("ADMIN")];
 const page=(req,res,title,body)=>render(req,res,"layout",{title,active:"finance_center",body:'<a class="btn btn-outline-secondary mb-3" href="/finance/control">Volver a Control financiero</a>'+body});
 app.get("/finance/supervision",...staff,safe(async(req,res)=>{
   const owner=req.query.owner||"",from=req.query.from||"",to=req.query.to||"";
   if(owner&&!validID(owner)||from&&!validDate(from)||to&&!validDate(to)||from&&to&&from>to)throw err(400,"Revisa responsable y fechas.");
   const choices=(await q(`WITH owners AS(SELECT id AS uid FROM users WHERE role IN ('ADMIN','CAJERO') UNION SELECT owner_user_id FROM itcc_cash_boxes UNION SELECT owner_user_id FROM itcc_payment_responsibles WHERE owner_user_id IS NOT NULL)
     SELECT o.uid,COALESCE(NULLIF(CONCAT_WS(' ',NULLIF(u.staff_title,''),NULLIF(u.staff_full_name,'')),''),h.staff_label,u.username,h.owner_username,'Cuenta ID '||o.uid::text) AS name,COALESCE(u.username,h.owner_username,'') AS username,COALESCE(u.active,false) AS active
     FROM owners o LEFT JOIN users u ON u.id=o.uid LEFT JOIN LATERAL(SELECT staff_label,owner_username FROM itcc_payment_responsibles WHERE owner_user_id=o.uid ORDER BY captured_at DESC LIMIT 1) h ON true ORDER BY name,uid`)).rows;
   const selected=choices.find(x=>Number(x.uid)===Number(owner));if(owner&&!selected)throw err(404,"Responsable no encontrado.");
   const filters='<form method="get" class="row g-2"><div class="col-md-6"><label>Responsable</label><select class="form-select" name="owner" required><option value="">Selecciona un responsable</option>'+choices.map(x=>'<option value="'+x.uid+'"'+(Number(x.uid)===Number(owner)?" selected":"")+'>'+esc(x.name+' · '+x.username+' · ID '+x.uid+(!x.active?' (baja)':''))+'</option>').join("")+'</select></div><div class="col-md-3"><label>Desde</label><input name="from" type="date" class="form-control" value="'+esc(from)+'"></div><div class="col-md-3"><label>Hasta</label><input name="to" type="date" class="form-control" value="'+esc(to)+'"></div><div class="col-12"><button class="btn btn-primary">Consultar</button> '+(selected?'<button class="btn btn-success" name="download" value="1">Descargar Excel</button>':'')+'</div></form>';
   if(!selected)return page(req,res,"Supervisión por coordinador",'<h3>Supervisión por coordinador</h3>'+card("Seleccionar responsable",filters));
   const rows=await readOwnerReport(Number(owner),from||null,to||null);if(rows.length>10000)throw err(413,"Reduce el intervalo a menos de 10,000 movimientos.");
   const boxes=(await cashRows()).filter(b=>Number(b.owner_user_id)===Number(owner)),s=summarize(rows);
   const summary=[["Responsable",selected.name],["ID de usuario",selected.uid],["Desde",from||"Sin límite"],["Hasta",to||"Sin límite"],["Movimientos",s.count],["Importe original",s.gross],["Vigente sin alertas",s.valid],["Abonos vigentes",s.packages],["Extras vigentes",s.extras],["Efectivo vigente",s.cash],["Transferencias vigentes",s.transfer],["Tarjeta vigente",s.card],["Movimientos a revisar",s.alerts]];
   const h=["Folio","Fecha","Alumno","Campus","Responsable original","Concepto","Método","Importe original","Vigente sin alerta","Estado","Caja"];
   const data=rows.map(r=>[folio(r.kind,r.origin_id),fmt(r.recorded_at),r.student_name,r.campus_name,r.responsible_label||r.owner_name,r.kind==="PG"?"Abono":"Extra",r.method||"No registrado",Number(r.amount),r.payment_status==="CONFIRMED"&&!r.changed?Number(r.amount):0,r.payment_status+(r.changed?" · revisar":""),r.box_id?folio("CC",r.box_id):"Histórico sin caja"]);
   const bh=["Corte","Caja","Apertura","Cierre","Estado","Efectivo registrado","Efectivo recibido","Diferencia de efectivo","Transferencias registradas","Transferencias verificadas","Tarjetas registradas","Tarjetas verificadas","Alertas"];
   const bd=boxes.map(b=>[folio("CC",b.id),b.campus_name,fmt(b.opened_at),fmt(b.closed_at),b.center_status,Number(b.efectivo),Number(b.received_efectivo),Math.round((Number(b.efectivo)-Number(b.received_efectivo))*100)/100,Number(b.transfer),Number(b.received_transfer),Number(b.tarjeta),Number(b.received_tarjeta),Number(b.alerts)]);
   const note="Los cortes se muestran completos, sin filtro de fecha. Los movimientos históricos sin corte no se consideran efectivo por entregar. Original incluye operaciones anuladas o modificadas.";
   const events=(await q(`SELECT action,actor_name,occurred_at,payload FROM itcc_supervision_events WHERE actor_user_id=$1
     AND ($2::date IS NULL OR occurred_at>=($2::date::timestamp AT TIME ZONE 'America/Matamoros'))
     AND ($3::date IS NULL OR occurred_at<(($3::date+1)::timestamp AT TIME ZONE 'America/Matamoros'))
     ORDER BY occurred_at,id LIMIT 10001`,[Number(owner),from||null,to||null])).rows;
   if(events.length>10000)throw err(413,"Demasiadas acciones. Reduce el intervalo.");
   const ah=["Fecha","Acción","Responsable","Folio","Alumno","Campus","Importe"];
   const ad=events.map(e=>[fmt(e.occurred_at),labels[e.action]||e.action,e.actor_name,e.payload.folio,e.payload.student_name,e.payload.campus,e.payload.amount==null?null:Number(e.payload.amount)]);
   const actionNote="Acciones de supervisión capturadas a partir de instalar esta actualización. El cobro y el actor de una cancelación pueden ser personas distintas.";
   if(req.query.download==="1"){
     const wb=new ExcelJS.Workbook();wb.creator="ITCC";
     const sheet=(name,head,rows,amounts=[])=>{const ws=wb.addWorksheet(name);ws.addRow(head);ws.getRow(1).font={bold:true,color:{argb:"FFFFFFFF"}};ws.getRow(1).fill={type:"pattern",pattern:"solid",fgColor:{argb:"FF45228A"}};for(const r of rows)ws.addRow(r);ws.columns=head.map(x=>({width:Math.max(18,Math.min(44,x.length+8))}));ws.views=[{state:"frozen",ySplit:1}];ws.autoFilter={from:{row:1,column:1},to:{row:Math.max(1,rows.length+1),column:head.length}};for(const n of amounts)ws.getColumn(n).numFmt='"$"#,##0.00';return ws;};
     const ws=sheet("Resumen",["Indicador","Valor"],[...summary,["Nota",note]]);ws.getColumn(2).width=85;ws.getCell(15,2).alignment={wrapText:true};ws.getRow(15).height=45;for(let i=7;i<=13;i++)ws.getCell(i,2).numFmt='"$"#,##0.00';
     sheet("Movimientos",h,data,[8,9]);sheet("Cortes completos",bh,bd,[6,7,8,9,10,11,12]);sheet("Acciones desde v3.4",ah,ad,[7]);res.type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").attachment("ITCC-supervision-"+selected.uid+".xlsx").send(Buffer.from(await wb.xlsx.writeBuffer()));return;
   }
   page(req,res,"Supervisión por coordinador",'<h3>Supervisión por coordinador</h3>'+card("Filtros",filters)+card("Resumen",table(["Indicador","Valor"],summary.map((r,i)=>i>=5&&i<=11?[r[0],money(r[1])]:r)))+card("Movimientos (primeros 100; Excel completo)",table(h,data.slice(0,100).map(r=>r.map((x,i)=>i===7||i===8?money(x):x))))+card("Cortes completos del responsable",'<p>'+esc(note)+'</p>'+table(bh,bd.map(r=>r.map((x,i)=>i>=5&&i<=11?money(x):x))))+card("Acciones financieras (primeras 100)",'<p>'+esc(actionNote)+'</p>'+table(ah,ad.slice(0,100).map(r=>r.map((x,i)=>i===6&&x!=null?money(x):x)))));
 }));
 app.get("/finance/supervision/notices",...staff,safe(async(req,res)=>{
   const cfg=(await q("SELECT * FROM itcc_supervision_settings WHERE id=1")).rows[0],jobs=(await q("SELECT id,channel,recipient,state,attempts,created_at,last_error,payload->>'action' AS action,payload->>'folio' AS folio FROM itcc_notice_outbox ORDER BY id DESC LIMIT 100")).rows,events=(await q("SELECT * FROM itcc_supervision_events ORDER BY id DESC LIMIT 100")).rows,failures=(await q("SELECT * FROM itcc_notice_capture_failures ORDER BY audit_id DESC LIMIT 100")).rows;
   const form='<form method="post">'+csrf(req)+'<label>Correo exclusivo de Administración General</label><input class="form-control" type="email" name="email" value="'+esc(cfg.email)+'" maxlength="254"><div class="mt-3"><label><input type="checkbox" name="email_enabled" value="1" '+(cfg.email_enabled?"checked":"")+'> Enviar avisos por correo</label></div><p>Correo: '+(readyEmail()?"Variables configuradas. Requiere prueba real.":"Pendiente de conectar Resend en Render.")+'</p><div><label><input type="checkbox" name="whatsapp_enabled" value="1" '+(cfg.whatsapp_enabled?"checked":"")+'> Avisar al alumno por WhatsApp (abonos y extras con autorización)</label></div><p>WhatsApp: '+(readyWA()?"Variables configuradas; requiere plantillas aprobadas.":"Pendiente conectar Twilio y aprobar plantillas.")+'</p><button class="btn btn-primary">Guardar configuración</button></form><form method="post" action="/finance/supervision/notices/test" class="mt-3">'+csrf(req)+'<button class="btn btn-outline-primary" '+(!validEmail(cfg.email)||!readyEmail()?"disabled":"")+'>Enviar código de prueba a mi correo</button></form><p class="small mt-2">'+(cfg.verified_email===cfg.email&&cfg.email?"Correo verificado.":"Guarda tu correo sin activar los avisos; después solicita un código y confírmalo.")+'</p><form method="post" action="/finance/supervision/notices/verify">'+csrf(req)+'<div class="d-flex gap-2"><input class="form-control" name="code" maxlength="8" placeholder="Código recibido" required><button class="btn btn-outline-primary">Verificar correo</button></div></form><a class="btn btn-outline-secondary mt-2" href="/finance/supervision/consents">Consentimientos de WhatsApp</a>';
   const status={PENDING:"Pendiente",PROCESSING:"En proceso",ACCEPTED:"Aceptado por proveedor",REVIEW:"Revisar",SKIPPED:"Omitido"};
   page(req,res,"Notificaciones administrativas",'<h3>Notificaciones administrativas</h3><p>Exclusivas de Administración General. No se generan avisos de movimientos anteriores a la activación. Los avisos pendientes se conservan. Aceptado por proveedor no significa entregado al destinatario.</p>'+card("Configurar avisos",form)+(failures.length?card("Avisos no generados · revisar auditoría",table(["Fecha","Auditoría ID","Acción","Código"],failures.map(f=>[fmt(f.created_at),f.audit_id,labels[f.action]||f.action,f.error_code]))):"")+card("Últimos 100 envíos",table(["Fecha","Canal","Destinatario","Movimiento","Folio","Estado","Intentos","Incidencia"],jobs.map(j=>[fmt(j.created_at),j.channel,j.recipient,labels[j.action]||j.action,j.folio,status[j.state]||j.state,j.attempts,j.last_error])))+card("Últimos 100 eventos",table(["Fecha","Movimiento","Responsable","Folio","Alumno","Importe"],events.map(e=>[fmt(e.occurred_at),labels[e.action],e.actor_name,e.payload.folio,e.payload.student_name,e.payload.amount==null?"—":money(e.payload.amount)]))));
 }));
 app.post("/finance/supervision/notices",...staff,safe(async(req,res)=>{
   if(!check(req))throw err(403,"Formulario vencido.");
   const mail=String(req.body.email||"").trim(),enable=req.body.email_enabled==="1",wa=req.body.whatsapp_enabled==="1";
   if((mail||enable)&&!validEmail(mail))throw err(400,"Escribe un correo válido.");
   if(enable&&!readyEmail()||wa&&!readyWA())throw err(409,"Conecta primero el servicio de envío en Render.");
   const cfg=(await q("SELECT * FROM itcc_supervision_settings WHERE id=1")).rows[0];
   if(enable&&cfg.verified_email!==mail)throw err(409,"Primero guarda la dirección con los avisos desactivados y verifica el código enviado.");
   await q("UPDATE itcc_supervision_settings SET email=$1,email_enabled=$2,whatsapp_enabled=$3,updated_by=$4,updated_at=clock_timestamp(),verified_email=CASE WHEN email=$1 THEN verified_email ELSE NULL END,verification_hash=CASE WHEN email=$1 THEN verification_hash ELSE NULL END,verification_expires=CASE WHEN email=$1 THEN verification_expires ELSE NULL END WHERE id=1",[mail,enable,wa,req.session.user.id]);res.redirect(303,"/finance/supervision/notices");
 }));
 app.post("/finance/supervision/notices/test",...staff,safe(async(req,res)=>{
   if(!check(req))throw err(403,"Formulario vencido.");const cfg=(await q("SELECT * FROM itcc_supervision_settings WHERE id=1")).rows[0];
   if(!readyEmail()||!validEmail(cfg.email))throw err(409,"Guarda el correo y conecta el servicio primero.");
   const code=crypto.randomBytes(4).toString("hex").toUpperCase(),hash=crypto.createHash("sha256").update(code).digest("hex");
   await q("UPDATE itcc_supervision_settings SET verification_hash=$2,verification_expires=clock_timestamp()+interval '15 minutes' WHERE id=1 AND email=$1",[cfg.email,hash]);
   await q("INSERT INTO itcc_notice_outbox(channel,recipient,payload) VALUES('EMAIL',$1,$2)",[cfg.email,{action:"VERIFY_EMAIL",code,actor:"Administración General",at:new Date().toISOString()}]);res.redirect(303,"/finance/supervision/notices");
 }));
 app.post("/finance/supervision/notices/verify",...staff,safe(async(req,res)=>{
   if(!check(req))throw err(403,"Formulario vencido.");
   const code=String(req.body.code||"").trim().toUpperCase();
   if(!/^[0-9A-F]{8}$/.test(code))throw err(400,"Código inválido.");
   const hash=crypto.createHash("sha256").update(code).digest("hex");
   const verified=(await q("UPDATE itcc_supervision_settings SET verified_email=email,verification_hash=NULL,verification_expires=NULL WHERE id=1 AND verification_hash=$1 AND verification_expires>clock_timestamp() AND email<>'' RETURNING id",[hash])).rows[0];
   if(!verified)throw err(400,"Código incorrecto o vencido. Solicita otro.");
   res.redirect(303,"/finance/supervision/notices");
 }));
 app.get("/finance/supervision/consents",...staff,safe(async(req,res)=>{
   const search=String(req.query.search||"").trim().slice(0,100),rows=search?(await q(`SELECT s.id,s.full_name,s.phone_e164,c.name AS campus,z.allowed,z.phone FROM students s LEFT JOIN campuses c ON c.id=s.campus_id LEFT JOIN itcc_whatsapp_consents z ON z.student_id=s.id WHERE s.full_name ILIKE '%'||$1||'%' OR s.id::text=$1 ORDER BY s.full_name LIMIT 100`,[search])).rows:[];
   const cards=rows.map(r=>card(r.full_name+' · '+r.campus,'<p>'+esc(r.phone_e164)+' · '+(r.allowed&&r.phone===r.phone_e164?"Autorizado":"Sin autorización vigente")+'</p><form method="post">'+csrf(req)+'<input type="hidden" name="student_id" value="'+r.id+'"><input type="hidden" name="search" value="'+esc(search)+'"><label><input type="checkbox" name="confirmed" value="1"> Verifiqué el teléfono y el alumno autorizó recibir avisos de pago.</label><div><button class="btn btn-primary btn-sm" name="decision" value="allow">Autorizar</button> <button class="btn btn-outline-danger btn-sm" name="decision" value="revoke">Retirar autorización</button></div></form>')).join("");
   page(req,res,"Consentimientos WhatsApp",'<h3>Consentimientos WhatsApp</h3><p>Solo registra una autorización realmente otorgada por el alumno. Un cambio de número exige verificarlo nuevamente; el envío manual sigue disponible.</p><form method="get"><input class="form-control" name="search" value="'+esc(search)+'" required placeholder="Nombre o ID"><button class="btn btn-primary my-2">Buscar</button></form>'+cards);
 }));
 app.post("/finance/supervision/consents",...staff,safe(async(req,res)=>{
   if(!check(req)||!validID(req.body.student_id)||!["allow","revoke"].includes(req.body.decision))throw err(403,"Formulario inválido.");const allowed=req.body.decision==="allow",s=(await q("SELECT id,phone_e164 FROM students WHERE id=$1",[Number(req.body.student_id)])).rows[0];
   if(!s||allowed&&(!validPhone(s.phone_e164)||req.body.confirmed!=="1"))throw err(400,"Verifica teléfono y autorización.");
   await q(`INSERT INTO itcc_whatsapp_consents(student_id,phone,allowed,recorded_by) VALUES($1,$2,$3,$4) ON CONFLICT(student_id) DO UPDATE SET phone=EXCLUDED.phone,allowed=EXCLUDED.allowed,recorded_by=EXCLUDED.recorded_by,recorded_at=clock_timestamp()`,[s.id,s.phone_e164||"",allowed,req.session.user.id]);res.redirect(303,"/finance/supervision/consents?search="+encodeURIComponent(String(req.body.search||"").slice(0,100)));
 }));
}
