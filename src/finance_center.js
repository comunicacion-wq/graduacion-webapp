// ITCC 3.2: edición versionada de tarifas, apertura comprobable, alertas y autenticidad documental.
import crypto from "node:crypto";
import QRCode from "qrcode";
import bcrypt from "bcryptjs";
import {pool,q} from "./db.js";
import {requireAuth,requireRole,hasPermission} from "./security.js";
const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const money=v=>Number(v||0).toLocaleString("es-MX",{style:"currency",currency:"MXN"});
const tz="America/Matamoros";
const fmt=v=>v?new Intl.DateTimeFormat("es-MX",{dateStyle:"short",timeStyle:"short",timeZone:tz}).format(new Date(v)):"—";
const folio=(kind,id)=>kind+"-"+String(id).padStart(8,"0");
const today=()=>{const parts=Object.fromEntries(new Intl.DateTimeFormat("en-CA",{timeZone:tz,year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date()).map(x=>[x.type,x.value]));return parts.year+"-"+parts.month+"-"+parts.day;};
const admin=u=>u?.role==="ADMIN";
const int=v=>Number.isSafeInteger(Number(v))&&Number(v)>0&&Number(v)<=2147483647?Number(v):null;
const validDate=v=>typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&!isNaN(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const price=v=>/^\d{1,7}(\.\d{1,2})?$/.test(String(v))&&Number(v)>0?Number(v).toFixed(2):null;
const token=req=>req.session.financeCsrf ||= crypto.randomBytes(32).toString("hex");
const csrf=req=>'<input type="hidden" name="finance_csrf" value="'+esc(token(req))+'">';
const check=req=>typeof req.body.finance_csrf==="string"&&req.body.finance_csrf===req.session.financeCsrf;
const err=(status,message)=>Object.assign(new Error(message),{status,publicMessage:message});
const safe=fn=>async(req,res)=>{try{res.set("Cache-Control","private, no-store");await fn(req,res);}catch(e){console.error("ITCC control financiero:",e.message);if(!res.headersSent)res.status(e.status||500).send(esc(e.publicMessage||"No se pudo completar la operación. Consulta a Administración General."));}};
export async function financeTransaction(fn){
  const c=await pool.connect();
  try{await c.query("BEGIN");await c.query("SET LOCAL lock_timeout='5s'");await c.query("SET LOCAL statement_timeout='30s'");const r=await fn(c);await c.query("COMMIT");return r;}
  catch(e){await c.query("ROLLBACK").catch(()=>{});throw e;}finally{c.release();}
}
export async function prepareFinanceCenter(){
  await financeTransaction(async c=>{await c.query(`
    CREATE TABLE IF NOT EXISTS itcc_extra_tariffs(
      id SERIAL PRIMARY KEY, label TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      unit_price NUMERIC(12,2) NOT NULL CHECK(unit_price>0), campus_id INTEGER,
      sale_from DATE NOT NULL, sale_to DATE NOT NULL CHECK(sale_to>=sale_from),
      first_from DATE, first_to DATE, first_minimum NUMERIC(12,2),
      enabled BOOLEAN NOT NULL DEFAULT true, created_by INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      disabled_by INTEGER, disabled_at TIMESTAMPTZ,
      CHECK((first_from IS NULL AND first_to IS NULL AND first_minimum IS NULL) OR
        (first_from IS NOT NULL AND first_to IS NOT NULL AND first_to>=first_from AND first_minimum>0))
    );
    ALTER TABLE itcc_extra_tariffs ADD COLUMN IF NOT EXISTS replaced_by_id INTEGER;
    ALTER TABLE extra_ticket_sales ADD COLUMN IF NOT EXISTS itcc_tariff_id INTEGER, ADD COLUMN IF NOT EXISTS itcc_tariff_label TEXT,
      ADD COLUMN IF NOT EXISTS itcc_automatic_unit_price NUMERIC(14,2),
      ADD COLUMN IF NOT EXISTS itcc_price_override_reason TEXT,
      ADD COLUMN IF NOT EXISTS itcc_price_override_by INTEGER,
      ADD COLUMN IF NOT EXISTS itcc_price_override_at TIMESTAMPTZ;
    CREATE TABLE IF NOT EXISTS itcc_finance_settings(
      id INTEGER PRIMARY KEY CHECK(id=1), cash_threshold NUMERIC(12,2) NOT NULL DEFAULT 0,
      days_pending INTEGER NOT NULL DEFAULT 1, expiry_days INTEGER NOT NULL DEFAULT 3
    );
    INSERT INTO itcc_finance_settings(id) VALUES(1) ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS itcc_student_payment_reports(
      id SERIAL PRIMARY KEY, student_id INTEGER NOT NULL, campus_id INTEGER, student_name TEXT NOT NULL,
      paid_on DATE NOT NULL, claimed_amount NUMERIC(12,2) NOT NULL CHECK(claimed_amount>0),
      method TEXT NOT NULL, reference TEXT NOT NULL DEFAULT '', description TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), status TEXT NOT NULL DEFAULT 'PENDING',
      response TEXT, reviewed_at TIMESTAMPTZ, reviewed_by INTEGER
    );
    CREATE INDEX IF NOT EXISTS itcc_reports_student_idx ON itcc_student_payment_reports(student_id,id);
    CREATE SEQUENCE IF NOT EXISTS itcc_acta_issue_seq;
    CREATE SEQUENCE IF NOT EXISTS itcc_settlement_issue_seq;
    CREATE TABLE IF NOT EXISTS itcc_document_verifications(
      code TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, origin_id INTEGER NOT NULL,
      student_id INTEGER, campus_name TEXT, amount NUMERIC(14,2), status_at_issue TEXT NOT NULL,
      generated_at TIMESTAMPTZ NOT NULL, sha256 TEXT NOT NULL, pdf_bytes BYTEA
    );
  `);});
}
const audit=(c,u,action,entity,id,details)=>c.query("INSERT INTO audit_log(actor_user_id,action,entity,entity_id,details) VALUES($1,$2,$3,$4,$5)",[u.id,action,entity,id,details]);
const rulesSQL=`SELECT t.*,t.sale_from::text AS from_day,t.sale_to::text AS to_day,t.first_from::text AS first_from_day,t.first_to::text AS first_to_day,c.name AS campus_name FROM itcc_extra_tariffs t LEFT JOIN campuses c ON c.id=t.campus_id`;
export async function getRules(query=q){return (await query(rulesSQL+" ORDER BY t.sale_from DESC,t.id DESC")).rows;}
const matchesCampus=(r,s)=>r.campus_id==null||Number(r.campus_id)===Number(s.campus_id);
export function eligibleFirst(r,first){return !!(first&&r.first_minimum!=null&&first.day>=r.first_from_day&&first.day<=r.first_to_day&&Math.round(Number(first.amount)*100)>=Math.round(Number(r.first_minimum)*100));}
const priority=r=>(r.first_minimum!=null?2:0)+(r.campus_id!=null?1:0);
export function chooseTariff(rules,s,first,day){
  const candidates=rules.filter(r=>r.enabled&&matchesCampus(r,s)&&r.from_day<=day&&day<=r.to_day&&(r.first_minimum==null||eligibleFirst(r,first))).sort((a,b)=>priority(b)-priority(a));
  if(candidates.length>1&&priority(candidates[0])===priority(candidates[1]))throw err(409,"Hay tarifas superpuestas. Administración debe resolverlas antes de cobrar.");
  return candidates[0]||null;
}
// La apertura es el primer pago confirmado de PAQUETE, no la fecha de alta ni la venta de extras.
export async function firstPayments(ids,query=q){
  if(!ids.length)return new Map();
  const rows=(await query(`SELECT DISTINCT ON(p.student_id) p.student_id,p.id,p.amount,COALESCE(m.recorded_at,p.created_at::timestamptz) AS created_at,
    (COALESCE(m.recorded_at,p.created_at::timestamptz) AT TIME ZONE 'America/Matamoros')::date::text AS day,
    COALESCE(NULLIF(m.owner_staff_label,''),NULLIF(a.staff_label,''),CASE WHEN COALESCE(m.owner_name,a.owner_username,u.username)=u.username AND NULLIF(BTRIM(u.staff_full_name),'') IS NOT NULL THEN CONCAT_WS(' ',NULLIF(BTRIM(u.staff_title),''),BTRIM(u.staff_full_name)) END,m.owner_name,a.owner_username,u.username,'Cuenta no registrada') AS receiver
    FROM payments p LEFT JOIN itcc_cash_movements m ON m.payment_id=p.id
    LEFT JOIN itcc_cash_boxes b ON b.id=m.box_id
    LEFT JOIN itcc_payment_responsibles a ON a.kind='PG' AND a.origin_id=p.id
    LEFT JOIN users u ON u.id=COALESCE(m.owner_user_id,a.owner_user_id,p.created_by)
    WHERE p.student_id=ANY($1::int[]) AND p.status='CONFIRMED' AND p.amount>0 AND b.test_voided_at IS NULL AND (m.payment_id IS NULL OR (m.amount=p.amount AND m.student_id=p.student_id AND m.owner_user_id=p.created_by AND m.method=p.method::text))
    ORDER BY p.student_id,COALESCE(m.recorded_at,p.created_at::timestamptz),p.id`,[ids])).rows;
  return new Map(rows.map(r=>[Number(r.student_id),{...r,folio:folio("PG",r.id),dateLabel:fmt(r.created_at)}]));
}
export function openingFilter(value){
  const first=`SELECT p.id,p.amount,(COALESCE(m.recorded_at,p.created_at::timestamptz) AT TIME ZONE 'America/Matamoros')::date AS day FROM payments p LEFT JOIN itcc_cash_movements m ON m.payment_id=p.id LEFT JOIN itcc_cash_boxes b ON b.id=m.box_id WHERE p.student_id=s.id AND p.status='CONFIRMED' AND p.amount>0 AND b.test_voided_at IS NULL AND (m.payment_id IS NULL OR (m.amount=p.amount AND m.student_id=p.student_id AND m.owner_user_id=p.created_by AND m.method=p.method::text)) ORDER BY COALESCE(m.recorded_at,p.created_at::timestamptz),p.id LIMIT 1`;
  if(value==="WITH")return " AND EXISTS ("+first+")";
  if(value==="WITHOUT")return " AND NOT EXISTS ("+first+")";
  if(value==="ELIGIBLE")return " AND EXISTS (SELECT 1 FROM ("+first+") opening JOIN itcc_extra_tariffs t ON t.enabled AND (t.campus_id IS NULL OR t.campus_id=s.campus_id) AND t.first_minimum IS NOT NULL AND opening.amount>=t.first_minimum AND opening.day BETWEEN t.first_from AND t.first_to)";
  return "";
}
export async function annotateStudents(students,query=q){
  const [payments,rules]=await Promise.all([firstPayments(students.map(s=>Number(s.id)),query),getRules(query)]);
  return students.map(s=>{const first=payments.get(Number(s.id))||null;const relevant=rules.filter(r=>r.enabled&&matchesCampus(r,s)&&r.first_minimum!=null);const eligible=relevant.filter(r=>eligibleFirst(r,first));return {...s,firstPayment:first,openingRuleCount:relevant.length,openingPromotions:eligible.map(r=>r.label)};});
}
export async function getTariffQuote(studentId,query=q){
  const s=(await query("SELECT id,campus_id FROM students WHERE id=$1",[studentId])).rows[0];
  if(!s)return null;
  const first=(await firstPayments([studentId],query)).get(studentId)||null;
  const day=(await query("SELECT (clock_timestamp() AT TIME ZONE 'America/Matamoros')::date::text AS day")).rows[0].day;
  return {rule:chooseTariff(await getRules(query),s,first,day),first,day};
}
export async function lockTariffs(c){await c.query("SELECT pg_advisory_xact_lock(hashtextextended('itcc-extra-tariff-config',0))");}
export async function makeVerification({code,kind,originId,studentId=null,campusName="",amount=null,status="EMITIDO",generatedAt=new Date()}){
  const publicToken=crypto.randomBytes(32).toString("hex");
  return {code,kind,originId,studentId,campusName,amount,status,generatedAt,hash:crypto.createHash("sha256").update(publicToken).digest("hex"),qr:await QRCode.toBuffer("https://portalitcc.com/verificar/"+publicToken,{errorCorrectionLevel:"M",margin:2,width:260})};
}
export async function archiveVerification(query,v,bytes,retain=false){
  await query(`INSERT INTO itcc_document_verifications(code,token_hash,kind,origin_id,student_id,campus_name,amount,status_at_issue,generated_at,sha256,pdf_bytes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[v.code,v.hash,v.kind,v.originId,v.studentId,v.campusName,v.amount,v.status,v.generatedAt,crypto.createHash("sha256").update(bytes).digest("hex"),retain?bytes:null]);
}
export function registerFinanceCenter(app,render,requireStudentPortal,{cashRows,getReceipt,getExtraReceipt,getTotals}){
  const staff=[requireAuth,requireRole("ADMIN")];
  const page=(req,res,title,body)=>render(req,res,"layout",{title,active:"finance_center",body});
  const card=(title,body)=>'<div class="card card-body mb-3"><h5>'+esc(title)+'</h5>'+body+'</div>';
  const field=(label,name,type="text",extra="")=>'<div class="col-md-4"><label class="form-label">'+esc(label)+'</label><input class="form-control" name="'+name+'" type="'+type+'" '+extra+'></div>';
  const ruleStatus=r=>r.replaced_by_id?"Sustituida":!r.enabled?"Desactivada":r.to_day<today()?"Finalizada":r.from_day>today()?"Programada":"Vigente";
  const ruleTable=(rules,req,editable)=>'<div class="table-responsive"><table class="table table-sm align-middle"><thead><tr><th>Tarifa / aviso</th><th>Campus</th><th>Venta</th><th>Primer abono</th><th>Precio</th><th>Estado</th></tr></thead><tbody>'+rules.map(r=>'<tr><td><strong>'+esc(r.label)+'</strong><div style="white-space:pre-wrap">'+esc(r.description)+'</div></td><td>'+esc(r.campus_name||"Todos")+'</td><td>'+esc(r.from_day)+' al '+esc(r.to_day)+'</td><td>'+(r.first_minimum!=null?esc(r.first_from_day)+' al '+esc(r.first_to_day)+' · mínimo '+money(r.first_minimum):"Sin requisito")+'</td><td>'+money(r.unit_price)+'</td><td>'+ruleStatus(r)+(editable&&r.enabled?'<div class="d-flex flex-wrap gap-1 mt-1"><a class="btn btn-sm btn-outline-primary" href="/settings/tariffs/'+r.id+'/edit">Editar tarifa</a><form method="post" action="/settings/tariffs/'+r.id+'/disable">'+csrf(req)+'<button class="btn btn-sm btn-outline-danger">Desactivar</button></form></div>':"")+(editable&&r.replaced_by_id?'<div class="small text-muted">Versión #'+esc(r.id)+' · sustituida por #'+esc(r.replaced_by_id)+'</div>':"")+'</td></tr>').join("")+'</tbody></table></div>';
  const campusChoices=async(original=null)=>{
    const campuses=(await q("SELECT id,name FROM campuses WHERE active=true ORDER BY name")).rows;
    if(original?.campus_id!=null&&!campuses.some(c=>Number(c.id)===Number(original.campus_id)))campuses.push({id:original.campus_id,name:(original.campus_name||"Campus "+original.campus_id)+" (inactivo)"});
    return campuses;
  };
  const tariffForm=(req,campuses,values={},editingId=null)=>{
    const v=values,conditional=v.conditional==="1"||(v.conditional===undefined&&v.first_minimum!=null&&v.first_minimum!=="");
    const val=x=>' value="'+esc(x??"")+'"';
    return '<form method="post" action="/settings/tariffs'+(editingId?'/'+editingId+'/edit':'')+'">'+csrf(req)+'<div class="row g-3">'+
      field("Nombre de la tarifa","label","text","required maxlength=100"+val(v.label))+
      field("Precio por boleto (MXN)","unit_price","number","required min=0.01 step=0.01 max=9999999"+val(v.unit_price))+
      '<div class="col-md-4"><label>Campus</label><select class="form-select" name="campus_id"><option value="">Todos los campus</option>'+campuses.map(c=>'<option value="'+esc(c.id)+'"'+(Number(v.campus_id)===Number(c.id)?' selected':'')+'>'+esc(c.name)+'</option>').join("")+'</select></div>'+
      field("Venta desde","sale_from","date","required"+val(v.from_day??v.sale_from))+
      field("Venta hasta (inclusive)","sale_to","date","required"+val(v.to_day??v.sale_to))+
      '<div class="col-12"><label>Descripción / aviso para coordinadores</label><textarea class="form-control" name="description" maxlength=2000 rows=3>'+esc(v.description??"")+'</textarea></div>'+
      '<div class="col-12"><label><input type="checkbox" name="conditional" value="1"'+(conditional?' checked':'')+'> Solo alumnos cuyo primer abono cumpla el requisito</label><p class="small">Completa estas tres fechas/importes únicamente si marcaste la casilla.</p></div>'+
      field("Primer abono desde","first_from","date",val(v.first_from_day??v.first_from))+
      field("Primer abono hasta (inclusive)","first_to","date",val(v.first_to_day??v.first_to))+
      field("Mínimo del primer abono (MXN)","first_minimum","number","min=0.01 step=0.01 max=9999999"+val(v.first_minimum))+
      '</div><div class="mt-3 d-flex flex-wrap gap-2"><button class="btn btn-primary">'+(editingId?'Guardar cambios':'Guardar tarifa')+'</button>'+(editingId?'<a class="btn btn-outline-secondary" href="/settings/tariffs">Cancelar</a>':'')+'</div></form>';
  };
  const tariffValues=b=>{
    const label=String(b.label||"").trim(),description=String(b.description||"").trim(),p=price(b.unit_price),campus=b.campus_id?int(b.campus_id):null,conditional=b.conditional==="1",f=conditional?String(b.first_from||""):null,t=conditional?String(b.first_to||""):null,min=conditional?price(b.first_minimum):null;
    if(!label||label.length>100||description.length>2000||!p||(b.campus_id&&!campus)||!validDate(b.sale_from)||!validDate(b.sale_to)||b.sale_to<b.sale_from||(conditional&&(!validDate(f)||!validDate(t)||t<f||!min)))throw err(400,"Revisa los importes y fechas de la tarifa.");
    return {label,description,unit_price:p,campus_id:campus,sale_from:b.sale_from,sale_to:b.sale_to,first_from:f,first_to:t,first_minimum:min};
  };
  const tariffSnapshot=r=>({label:r.label,description:r.description,unit_price:Number(r.unit_price).toFixed(2),campus_id:r.campus_id==null?null:Number(r.campus_id),sale_from:r.from_day,sale_to:r.to_day,first_from:r.first_from_day??null,first_to:r.first_to_day??null,first_minimum:r.first_minimum==null?null:Number(r.first_minimum).toFixed(2)});
  const validateTariff=async(c,v,old=null)=>{
    if(v.campus_id&&Number(old?.campus_id)!==v.campus_id&&!(await c.query("SELECT id FROM campuses WHERE id=$1 AND active=true",[v.campus_id])).rows.length)throw err(400,"Campus inválido.");
    const conflicts=await c.query(`SELECT id FROM itcc_extra_tariffs WHERE enabled AND campus_id IS NOT DISTINCT FROM $1::integer AND (first_minimum IS NOT NULL)=$2::boolean AND sale_from<=$3::date AND sale_to>=$4::date AND ($5::integer IS NULL OR id<>$5::integer) LIMIT 1`,[v.campus_id,v.first_minimum!==null,v.sale_to,v.sale_from,old?.id??null]);
    if(conflicts.rows.length)throw err(409,"Existe otra tarifa del mismo tipo y campus en esas fechas. Ajusta el intervalo o desactiva la otra tarifa.");
  };
  const insertTariff=async(c,v,u)=>(await c.query("INSERT INTO itcc_extra_tariffs(label,description,unit_price,campus_id,sale_from,sale_to,first_from,first_to,first_minimum,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id",[v.label,v.description,v.unit_price,v.campus_id,v.sale_from,v.sale_to,v.first_from,v.first_to,v.first_minimum,u.id])).rows[0].id;
  const renderTariffs=async(req,res,values={},errorMessage="")=>{
    const [campuses,rules]=await Promise.all([campusChoices(),getRules()]);
    const history=rules.filter(r=>r.replaced_by_id);
    page(req,res,"Tarifas y promociones",'<h3>Tarifas y promociones</h3><p>Solo Administración General fija el precio. Programa una tarifa general y una promoción con requisito de primer abono; la promoción tiene prioridad. Sin tarifa vigente no se vende boleto extra.</p>'+(req.query?.updated==="1"?'<div class="alert alert-success">Tarifa actualizada. Los cobros ya registrados no se modificaron.</div>':"")+(errorMessage?'<div class="alert alert-danger">'+esc(errorMessage)+'</div>':"")+card("Nueva tarifa",tariffForm(req,campuses,values))+card("Tarifas registradas",ruleTable(rules.filter(r=>!r.replaced_by_id),req,true))+(history.length?card("Historial de cambios",'<details><summary>Ver versiones anteriores ('+history.length+')</summary>'+ruleTable(history,req,true)+'</details>'):""));
  };
  const renderEdit=async(req,res,original,values=original,errorMessage="")=>{
    page(req,res,"Editar tarifa",'<h3>Editar tarifa</h3><p>Corrige la información. Los cambios aplican a futuras ventas; los comprobantes y cobros anteriores conservan su precio original.</p>'+(errorMessage?'<div class="alert alert-danger">'+esc(errorMessage)+'</div>':"")+card("Datos de la tarifa",tariffForm(req,await campusChoices(original),values,original.id)));
  };
  app.get("/settings/tariffs",...staff,safe(async(req,res)=>{await renderTariffs(req,res);}));
  app.post("/settings/tariffs",...staff,safe(async(req,res)=>{
    if(!check(req))throw err(403,"Formulario vencido.");
    try{
      const v=tariffValues(req.body);
      await financeTransaction(async c=>{await lockTariffs(c);await validateTariff(c,v);const id=await insertTariff(c,v,req.session.user);await audit(c,req.session.user,"CREATE_TARIFF","TARIFF",id,v);});
    }catch(e){if(e.status===400||e.status===409){res.status(e.status);return renderTariffs(req,res,{...req.body,conditional:req.body.conditional==="1"?"1":"0"},e.publicMessage);}throw e;}
    res.redirect(303,"/settings/tariffs");
  }));
  app.get("/settings/tariffs/:id/edit",...staff,safe(async(req,res)=>{
    if(!admin(req.session.user))throw err(403,"No autorizado.");
    const tariffId=int(req.params.id);
    if(!tariffId)throw err(400,"Tarifa inválida.");
    const original=(await getRules()).find(r=>Number(r.id)===tariffId&&r.enabled);
    if(!original)throw err(409,"La tarifa ya no está habilitada. Vuelve a Tarifas y promociones.");
    await renderEdit(req,res,original);
  }));
  app.post("/settings/tariffs/:id/edit",...staff,safe(async(req,res)=>{
    if(!admin(req.session.user)||!check(req))throw err(403,"Formulario vencido o no autorizado.");
    const tariffId=int(req.params.id);
    if(!tariffId)throw err(400,"Tarifa inválida.");
    try{
      const v=tariffValues(req.body);
      await financeTransaction(async c=>{
        await lockTariffs(c);
        const original=(await c.query(rulesSQL+" WHERE t.id=$1 FOR UPDATE OF t",[tariffId])).rows[0];
        if(!original?.enabled)throw err(409,"La tarifa fue modificada o desactivada. Vuelve al listado para cargar la versión vigente.");
        const before=tariffSnapshot(original);
        if(JSON.stringify(before)===JSON.stringify(v))return;
        await validateTariff(c,v,original);
        // Conserva la regla anterior y su ID para todos los recibos ya registrados;
        // la versión nueva tiene otro ID, por lo que los formularios de caja antiguos se rechazan.
        const newId=await insertTariff(c,v,req.session.user);
        const retired=await c.query("UPDATE itcc_extra_tariffs SET enabled=false,disabled_by=$1,disabled_at=NOW(),replaced_by_id=$2 WHERE id=$3 AND enabled RETURNING id",[req.session.user.id,newId,tariffId]);
        if(retired.rows.length!==1)throw err(409,"La tarifa ya no está habilitada.");
        await audit(c,req.session.user,"EDIT_TARIFF","TARIFF",newId,{previous_id:tariffId,new_id:newId,before,after:v});
      });
    }catch(e){
      if(e.status===400||e.status===409){
        const original=(await getRules()).find(r=>Number(r.id)===tariffId&&r.enabled);
        res.status(e.status);
        if(!original)return renderTariffs(req,res,{},e.publicMessage);
        return renderEdit(req,res,original,{...req.body,conditional:req.body.conditional==="1"?"1":"0"},e.publicMessage);
      }
      throw e;
    }
    res.redirect(303,"/settings/tariffs?updated=1");
  }));
  app.post("/settings/tariffs/:id/disable",...staff,safe(async(req,res)=>{if(!check(req)||!int(req.params.id))throw err(403,"Formulario inválido.");await financeTransaction(async c=>{await lockTariffs(c);const r=await c.query("UPDATE itcc_extra_tariffs SET enabled=false,disabled_by=$1,disabled_at=NOW() WHERE id=$2 AND enabled RETURNING id",[req.session.user.id,int(req.params.id)]);if(r.rows.length)await audit(c,req.session.user,"DISABLE_TARIFF","TARIFF",int(req.params.id),{});});res.redirect(303,"/settings/tariffs");}));
  app.get("/finance/promotions",requireAuth,requireRole("ADMIN","CAJERO"),safe(async(req,res)=>{const u=req.session.user;if(!admin(u)&&!hasPermission(u,"create_extra_tickets"))throw err(403,"No autorizado.");const rules=(await getRules()).filter(r=>r.enabled&&r.to_day>=today()&&(admin(u)||r.campus_id==null||u.campuses.includes(Number(r.campus_id))));page(req,res,"Promociones",'<h3>Tarifas y avisos de Administración General</h3>'+card("Vigentes y programadas",ruleTable(rules,req,false)));}));
  app.get("/finance/control",...staff,safe(async(req,res)=>{
    const [rows,settings,requests,reports,rules]=await Promise.all([cashRows(),q("SELECT * FROM itcc_finance_settings WHERE id=1"),q("SELECT COUNT(*)::int AS n FROM change_requests WHERE status='PENDING'"),q("SELECT COUNT(*)::int AS n FROM itcc_student_payment_reports WHERE status<>'RESOLVED'"),getRules()]);
    const cfg=settings.rows[0],alerts=[];const now=Date.now();
    let physical=0,noncash=0;
    for(const b of rows){const cash=Number(b.efectivo)-Number(b.received_efectivo),other=Number(b.transfer)-Number(b.received_transfer)+Number(b.tarjeta)-Number(b.received_tarjeta);if(b.closed_at){physical+=Math.max(0,cash);noncash+=Math.max(0,Number(b.transfer)-Number(b.received_transfer))+Math.max(0,Number(b.tarjeta)-Number(b.received_tarjeta));}
      const link='<a href="/cash/'+b.id+'">'+folio("CC",b.id)+' · '+esc(b.campus_name)+' · '+esc(b.owner_staff_label||b.owner_name)+'</a>';
      if(!b.closed_at&&cfg.days_pending>0&&now-new Date(b.opened_at).getTime()>=cfg.days_pending*86400000)alerts.push(link+": caja abierta desde hace "+cfg.days_pending+" día(s) o más.");
      if(b.alerts>0)alerts.push(link+": "+b.alerts+" movimientos modificados o cancelados.");
      if(b.closed_at&&[cash,Number(b.transfer)-Number(b.received_transfer),Number(b.tarjeta)-Number(b.received_tarjeta)].some(v=>Math.abs(v)>.005)&&b.handovers>0)alerts.push(link+": diferencia o recepción parcial.");
      if(b.closed_at&&(cash>.005||Number(b.transfer)-Number(b.received_transfer)>.005||Number(b.tarjeta)-Number(b.received_tarjeta)>.005)&&now-new Date(b.closed_at).getTime()>=cfg.days_pending*86400000)alerts.push(link+": corte pendiente de conciliación.");
      if(!b.closed_at&&Number(cfg.cash_threshold)>0&&cash>=Number(cfg.cash_threshold))alerts.push(link+": efectivo registrado alcanza el umbral ("+money(cash)+").");
    }
    if(requests.rows[0].n)alerts.push('<a href="/requests">Solicitudes pendientes: '+requests.rows[0].n+'</a>');
    if(reports.rows[0].n)alerts.push('<a href="/finance/incidents">Aclaraciones de alumnos: '+reports.rows[0].n+'</a>');
    for(const r of rules.filter(r=>r.enabled&&r.to_day>=today())){if((Date.parse(r.to_day)-Date.parse(today()))/86400000<=cfg.expiry_days)alerts.push('<a href="/settings/tariffs">'+esc(r.label)+'</a> finaliza el '+esc(r.to_day));}
    page(req,res,"Control financiero",'<h3>Centro de control financiero</h3><p>Actualizado al consultar · '+esc(fmt(new Date()))+' · <a href="/finance/trace">Rastreo por folio</a> · <a href="/finance/incidents">Aclaraciones</a> · <a href="/finance/supervision" class="btn btn-sm btn-outline-primary">Supervisión por coordinador</a> <a href="/finance/supervision/notices" class="btn btn-sm btn-outline-primary">Notificaciones administrativas</a></p><div class="row"><div class="col-md-4">'+card("Efectivo pendiente (cerradas)",'<h3>'+money(physical)+'</h3>')+'</div><div class="col-md-4">'+card("Transferencias / tarjetas pendientes",'<h3>'+money(noncash)+'</h3>')+'</div><div class="col-md-4">'+card("Alertas de revisión",'<h3>'+alerts.length+'</h3>')+'</div></div>'+card("Alertas automáticas",alerts.length?'<ul>'+alerts.map(a=>'<li>'+a+'</li>').join("")+'</ul>':"Sin alertas de acuerdo con los criterios actuales.")+card("Cajas por campus",'<p>Los importes son registros de caja, no una confirmación bancaria automática.</p><a class="btn btn-outline-success mb-2" href="/cash?report=1">Concentrado Excel</a><div class="table-responsive"><table class="table table-sm"><thead><tr><th>Corte</th><th>Campus / responsable</th><th>Abonos</th><th>Extras</th><th>Efectivo registrado</th><th>Efectivo recibido</th><th>Estado</th></tr></thead><tbody>'+rows.map(b=>'<tr><td><a href="/cash/'+b.id+'">'+folio("CC",b.id)+'</a></td><td>'+esc(b.campus_name)+'<br>'+esc(b.owner_staff_label||b.owner_name)+'</td><td>'+money(b.package_total)+'</td><td>'+money(b.extra_total)+'</td><td>'+money(b.efectivo)+'</td><td>'+money(b.received_efectivo)+'</td><td>'+esc(b.center_status)+'</td></tr>').join("")+'</tbody></table></div>')+card("Configurar alertas",'<form method="post" action="/finance/control/settings">'+csrf(req)+'<div class="row g-3">'+field("Efectivo desde (0 = sin alerta)","cash_threshold","number",'required min=0 step=0.01 value="'+esc(cfg.cash_threshold)+'"')+field("Días de corte pendiente","days_pending","number",'required min=0 max=365 value="'+cfg.days_pending+'"')+field("Días antes de fin de tarifa","expiry_days","number",'required min=0 max=365 value="'+cfg.expiry_days+'"')+'</div><button class="btn btn-primary mt-3">Guardar criterios</button><p class="small mt-2">Alertas internas al consultar esta página. Correo electrónico pendiente de configurar servicio de envío.</p></form>'));
  }));
  app.post("/finance/control/settings",...staff,safe(async(req,res)=>{const b=req.body,days=Number(b.days_pending),expiry=Number(b.expiry_days);if(!check(req)||!/^\d{1,7}(\.\d{1,2})?$/.test(b.cash_threshold)||![days,expiry].every(d=>Number.isInteger(d)&&d>=0&&d<=365))throw err(400,"Criterios inválidos.");await financeTransaction(async c=>{await c.query("UPDATE itcc_finance_settings SET cash_threshold=$1,days_pending=$2,expiry_days=$3 WHERE id=1",[b.cash_threshold,days,expiry]);await audit(c,req.session.user,"FINANCE_ALERT_SETTINGS","FINANCE_SETTINGS",1,{cash_threshold:b.cash_threshold,days,expiry});});res.redirect(303,"/finance/control");}));
  const portalPage=(res,title,body)=>res.type("html").send('<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>'+esc(title)+'</title><style>body{font:16px system-ui;max-width:700px;margin:30px auto;padding:20px;background:#f6f1fd;color:#28134d}a{color:#5025ae}section{background:white;padding:22px;border-radius:14px;margin:16px 0}input,textarea,select,button{box-sizing:border-box;width:100%;padding:12px;margin:8px 0 16px;font:inherit}button{background:#5025ae;color:white;border:0;border-radius:8px}p{overflow-wrap:anywhere}</style><body><h1>'+esc(title)+'</h1>'+body+'</body></html>');
  app.get("/portal/password",requireStudentPortal,safe(async(req,res)=>{
    portalPage(res,"Cambiar contraseña del portal",'<section><form method="post">'+csrf(req)+'<label>Contraseña actual</label><input type="password" name="current_password" autocomplete="current-password" required><label>Nueva contraseña (mínimo 12 caracteres)</label><input type="password" name="new_password" autocomplete="new-password" minlength="12" required><label>Confirma la nueva contraseña</label><input type="password" name="confirm_password" autocomplete="new-password" required><button>Cambiar contraseña</button></form><a href="/portal/logout">Cerrar sesión</a></section>');
  }));
  app.post("/portal/password",requireStudentPortal,safe(async(req,res)=>{
    const b=req.body,u=req.session.studentUser;
    if(!check(req)||typeof b.current_password!=="string"||typeof b.new_password!=="string"||b.new_password.length<12||Buffer.byteLength(b.new_password,"utf8")>72||Buffer.byteLength(b.current_password,"utf8")>72||b.new_password!==b.confirm_password||b.new_password===b.current_password)throw err(400,"Revisa las contraseñas; deben ser distintas y la nueva debe tener al menos 12 caracteres.");
    const old=(await q("SELECT password_hash,auth_version FROM users WHERE id=$1 AND active AND role='STUDENT'",[u.id])).rows[0];
    if(!old||Number(old.auth_version)!==Number(u.auth_version||0)||!await bcrypt.compare(b.current_password,old.password_hash))throw err(403,"Contraseña actual incorrecta.");
    const hash=await bcrypt.hash(b.new_password,12);
    const changed=(await q("UPDATE users SET password_hash=$1,must_change_password=false,auth_version=auth_version+1 WHERE id=$2 AND role='STUDENT' AND active AND auth_version=$3 AND password_hash=$4 RETURNING auth_version",[hash,u.id,old.auth_version,old.password_hash])).rows[0];
    if(!changed)throw err(409,"La cuenta cambió; inicia sesión de nuevo.");
    u.auth_version=Number(changed.auth_version);res.redirect(303,"/portal/payments");
  }));
  app.get("/portal/payment-reports",requireStudentPortal,safe(async(req,res)=>{const rows=(await q("SELECT * FROM itcc_student_payment_reports WHERE student_id=$1 ORDER BY id DESC",[req.session.studentUser.student_id])).rows;portalPage(res,"Aclaraciones de pagos",'<a href="/portal/payments">Volver a mis pagos</a><section><p>Si entregaste dinero y no aparece acreditado, envía una aclaración directamente a Administración General. No modifica tu saldo hasta que se revise.</p><form method="post">'+csrf(req)+'<label>Fecha en que pagaste</label><input type="date" name="paid_on" required><label>Importe en pesos</label><input type="number" name="amount" min="0.01" step="0.01" required><label>Método</label><select name="method"><option>Efectivo</option><option>Transferencia</option><option>Tarjeta</option><option>Depósito</option></select><label>Referencia o folio, si lo tienes</label><input name="reference" maxlength="150"><label>Explica qué sucedió</label><textarea name="description" required maxlength="2000"></textarea><button>Enviar a Administración General</button></form></section>'+rows.map(r=>'<section><strong>'+folio("AP",r.id)+' · '+(r.status==="RESOLVED"?"Resuelta":r.status==="IN_REVIEW"?"En revisión":"Recibida")+'</strong><p>'+esc(r.paid_on instanceof Date?r.paid_on.toISOString().slice(0,10):r.paid_on)+' · '+money(r.claimed_amount)+'</p><p>'+esc(r.description)+'</p><p>'+esc(r.response||"Pendiente de respuesta.")+'</p></section>').join(""));}));
  app.post("/portal/payment-reports",requireStudentPortal,safe(async(req,res)=>{const b=req.body,p=price(b.amount),description=String(b.description||"").trim(),reference=String(b.reference||"").trim();if(!check(req)||!validDate(b.paid_on)||b.paid_on>today()||!p||!["Efectivo","Transferencia","Tarjeta","Depósito"].includes(b.method)||!description||description.length>2000||reference.length>150)throw err(400,"Completa correctamente la aclaración.");await financeTransaction(async c=>{const studentId=req.session.studentUser.student_id;await c.query("SELECT id FROM students WHERE id=$1 FOR UPDATE",[studentId]);const n=(await c.query("SELECT COUNT(*)::int AS n FROM itcc_student_payment_reports WHERE student_id=$1 AND created_at>NOW()-INTERVAL '1 day'",[studentId])).rows[0].n;if(n>=5)throw err(429,"Ya enviaste cinco aclaraciones hoy. Consulta tus solicitudes.");await c.query("INSERT INTO itcc_student_payment_reports(student_id,campus_id,student_name,paid_on,claimed_amount,method,reference,description) SELECT id,campus_id,full_name,$2,$3,$4,$5,$6 FROM students WHERE id=$1",[studentId,b.paid_on,p,b.method,reference,description]);});res.redirect(303,"/portal/payment-reports");}));
  app.get("/finance/incidents",...staff,safe(async(req,res)=>{const rows=(await q("SELECT r.*,c.name AS campus_name FROM itcc_student_payment_reports r LEFT JOIN campuses c ON c.id=r.campus_id ORDER BY (status='RESOLVED'),id DESC LIMIT 500")).rows;page(req,res,"Aclaraciones de alumnos",'<h3>Aclaraciones de pagos</h3><p>Acceso reservado a Administración General. Resolver una aclaración no registra ni cancela pagos automáticamente.</p>'+rows.map(r=>card(folio("AP",r.id)+" · "+r.student_name+" · "+(r.campus_name||"Campus sin registro"),'<p>'+esc(fmt(r.created_at))+' · Pago declarado: '+esc(r.paid_on instanceof Date?r.paid_on.toISOString().slice(0,10):r.paid_on)+' · '+money(r.claimed_amount)+' · '+esc(r.method)+' · Referencia: '+esc(r.reference)+'</p><p>'+esc(r.description)+'</p><p>Estado: '+esc(r.status)+'</p><a href="/students/'+r.student_id+'">Consultar historial</a><form method="post" action="/finance/incidents/'+r.id+'">'+csrf(req)+'<select class="form-select my-2" name="status"><option value="IN_REVIEW">En revisión</option><option value="RESOLVED">Resuelta</option></select><textarea class="form-control" name="response" maxlength="2000" required>'+esc(r.response||"")+'</textarea><button class="btn btn-primary mt-2">Guardar respuesta</button></form>')).join("")+(rows.length?"":"<p>No hay aclaraciones.</p>"));}));
  app.post("/finance/incidents/:id",...staff,safe(async(req,res)=>{const b=req.body,n=int(req.params.id),response=String(b.response||"").trim();if(!check(req)||!n||!["IN_REVIEW","RESOLVED"].includes(b.status)||!response||response.length>2000)throw err(400,"Datos inválidos.");await financeTransaction(async c=>{const r=await c.query("UPDATE itcc_student_payment_reports SET status=$1,response=$2,reviewed_by=$3,reviewed_at=NOW() WHERE id=$4 RETURNING id",[b.status,response,req.session.user.id,n]);if(!r.rows.length)throw err(404,"Aclaración no encontrada.");await audit(c,req.session.user,"REVIEW_PAYMENT_REPORT","PAYMENT_REPORT",n,{status:b.status,response});});res.redirect(303,"/finance/incidents");}));
  app.get("/verificar/:token",safe(async(req,res)=>{
    if(!/^[a-f0-9]{64}$/.test(req.params.token))return res.status(404).send("Código no válido.");
    const v=(await q("SELECT code,kind,origin_id,student_id,campus_name,amount,status_at_issue,generated_at FROM itcc_document_verifications WHERE token_hash=$1",[crypto.createHash("sha256").update(req.params.token).digest("hex")])).rows[0];
    if(!v)return res.status(404).send("Documento no encontrado en el registro ITCC.");
    let state="EMISIÓN REGISTRADA",details="Este código acredita que el documento fue emitido por el sistema. No certifica un saldo ni una recepción actuales.";
    if(v.kind==="PG"||v.kind==="BE"){const r=await (v.kind==="PG"?getReceipt(v.origin_id):getExtraReceipt(v.origin_id));const valid=r&&r.payment_status==="CONFIRMED"&&Number(r.student_id)===Number(v.student_id)&&Number(r.amount)===Number(v.amount)&&v.status_at_issue==="CONFIRMED";state=valid?"PAGO VIGENTE":"PAGO NO VIGENTE O MODIFICADO — CONSULTAR ADMINISTRACIÓN";details="Folio de operación: "+folio(v.kind,v.origin_id)+" · Importe del documento: "+money(v.amount)+". Compara estos datos con el PDF.";}
    if(v.kind==="LQ"){const info=await getTotals(v.student_id);if(!info||info.student.billing_active!==true||info.student.graduation_active===false||info.student.graduation_status==="REFUNDED"||info.totals.balance>0){state="LIQUIDACIÓN YA NO VIGENTE";details="El expediente actual ya no refleja una liquidación válida. Consulta Administración General.";}}
    if(v.kind==="AC"){const b=(await q("SELECT test_voided_at FROM itcc_cash_boxes WHERE id=$1",[v.origin_id])).rows[0];if(!b||b.test_voided_at){state="CORTE NO VIGENTE";details="Este corte fue anulado o ya no existe.";}}
    res.set("Referrer-Policy","no-referrer");portalPage(res,"Verificación oficial ITCC",'<section><h2>'+esc(state)+'</h2><p>Código: '+esc(v.code)+'</p><p>Emisión: '+esc(fmt(v.generated_at))+'</p><p>Campus: '+esc(v.campus_name||"ITCC")+'</p><p>'+esc(details)+'</p><p>Para verificar el archivo PDF completo, Administración General puede contrastarlo con la copia y huella archivadas. Un código auténtico no certifica por sí solo que una impresión no haya sido alterada.</p></section>');
  }));
  app.get("/finance/document/:code.pdf",...staff,safe(async(req,res)=>{const v=(await q("SELECT pdf_bytes,sha256 FROM itcc_document_verifications WHERE code=$1",[String(req.params.code).toUpperCase()])).rows[0];if(!v?.pdf_bytes)throw err(404,"Documento no encontrado.");if(crypto.createHash("sha256").update(v.pdf_bytes).digest("hex")!==v.sha256)throw err(409,"Huella del documento no coincide.");res.type("application/pdf").attachment("documento-"+String(req.params.code).replace(/[^A-Za-z0-9-]/g,"")+".pdf").send(v.pdf_bytes);}));
}
