// ITCC 3.5: edición autorizada y ascenso de paquete, sin alterar los pagos.
import crypto from "node:crypto";
import {q} from "./db.js";
import {financeTransaction} from "./finance_center.js";
import {getStudentTotals} from "./totals.js";
import {requireAuth,requireRole,requirePermission,requireStudentCampus,hasPermission} from "./security.js";

const labels={full_name:"Nombre",phone_e164:"Teléfono",campus_id:"Campus",shift_id:"Turno",period_id:"Periodo",year_id:"Año",career_id:"Carrera",grade:"Grado",group:"Grupo",package_id:"Paquete",discount_amount:"Descuento",discount_reason:"Motivo del descuento"};
const fields=Object.keys(labels);
const fail=(status,message)=>Object.assign(new Error(message),{status,publicMessage:message});
const equal=(a,b)=>String(a??"")===String(b??"");
const id=v=>typeof v!=="object"&&/^\d{1,10}$/.test(String(v??""))&&Number(v)>0&&Number(v)<=2147483647?Number(v):null;
const clean=(v,limit,label,required=false)=>{
  if(typeof v!=="string"||v.length>limit||required&&!v.trim())throw fail(400,"Revisa el campo "+label+".");
  return v.trim();
};
const validMoney=v=>v!==null&&v!==undefined&&String(v).trim()!==""&&/^\d{1,10}(\.\d{1,2})?$/.test(String(v))&&Number.isFinite(Number(v));
const admin=u=>u.role==="ADMIN";
const canAssign=u=>hasPermission(u,"assign_packages");
const activeStudent=s=>s.graduation_status!=="REFUNDED"&&s.graduation_active!==false&&(!s.status||s.status==="ACTIVE");
const onCampus=(u,s)=>admin(u)||(u.campuses||[]).map(Number).includes(Number(s.campus_id));
// La jerarquía es el nivel explícito del nombre, no el orden de IDs ni el costo.
export const packageLevel=p=>{
  const m=String(p?.name||"").trim().match(/^paquete\s+([123])(?:\s*[-–—:]\s*.+)?$/i);
  return m?Number(m[1]):null;
};
export function canUpgradePackage(student,current,target){
  if(!activeStudent(student)||!target||target.active!==true||!packageLevel(target)||!validMoney(target.cost))return false;
  if(student.package_id==null)return true;
  if(!current||!packageLevel(current)||packageLevel(target)<=packageLevel(current))return false;
  const prior=student.contracted_package_price??current.cost;
  return validMoney(prior)&&Number(target.cost)>=Number(prior);
}
const csrf=req=>req.session.studentEditCsrf ||= crypto.randomBytes(32).toString("hex");
const catalogFields={campus_id:["campuses","campuses"],shift_id:["shifts","shifts"],period_id:["periods","graduation_periods"],year_id:["years","graduation_years"],career_id:["careers","careers"],package_id:["packages","packages"]};
const snapshot=s=>Object.fromEntries([...fields,"contracted_package_price"].map(k=>[k,s[k]??null]));
const redirectAfter=(req,res,studentId)=>res.redirect(303,hasPermission(req.session.user,"view_payment_history")?"/students/"+studentId:"/students");
const safe=fn=>async(req,res)=>{
  try{res.set("Cache-Control","private, no-store");await fn(req,res);}
  catch(e){console.error("ITCC edición alumno",e.code||e.status||"error");if(!res.headersSent)res.status(e.status||500).type("text/plain").send(e.publicMessage||"No se pudo guardar. Revisa el expediente antes de reintentar.");}
};
export function registerStudentEdit(app,render,flash,catalogs,createStudentAccountAndSend){
  const guards=[requireAuth,requireRole("ADMIN","CAJERO"),requirePermission("edit_students"),requireStudentCampus];
  app.get("/students/:id/edit",...guards,safe(async(req,res)=>{
    const studentId=id(req.params.id);
    if(!studentId)throw fail(400,"Alumno inválido.");
    const student=(await q("SELECT * FROM students WHERE id=$1",[studentId])).rows[0];
    const user=req.session.user,isAdmin=admin(user);
    if(!student)throw fail(404,"Alumno no encontrado.");
    if(!onCampus(user,student))throw fail(403,"Campus no autorizado.");
    const cats=await catalogs();
    // Conservar el valor actual si un catálogo histórico dejó de estar activo.
    for(const [field,[list,table]] of Object.entries(catalogFields)){
      const current=student[field];
      if(current!=null&&!cats[list].some(x=>equal(x.id,current))){
        const old=(await q("SELECT * FROM "+table+" WHERE id=$1",[current])).rows[0];
        if(old)cats[list].unshift(old);
      }
    }
    const current=cats.packages.find(p=>equal(p.id,student.package_id));
    if(!isAdmin){
      cats.campuses=cats.campuses.filter(c=>equal(c.id,student.campus_id));
      cats.periods=cats.periods.filter(c=>equal(c.id,student.period_id));
      cats.years=cats.years.filter(c=>equal(c.id,student.year_id));
      // Siempre se muestra el contratado aunque esté inactivo.
      cats.packages=cats.packages.filter(p=>equal(p.id,student.package_id)||canAssign(user)&&canUpgradePackage(student,current,p));
    }
    const body=await new Promise((resolve,reject)=>res.render("student_edit",{
      ...cats,student,isAdmin,canChangePackage:isAdmin||canAssign(user),csrf:csrf(req),
      currentPackage:current||null,action:"/students/"+studentId+"/edit"
    },(e,html)=>e?reject(e):resolve(html)));
    render(req,res,"layout",{title:"Editar alumno",active:"students",body});
  }));
  app.post("/students/:id/edit",...guards,safe(async(req,res)=>{
    const user=req.session.user,isAdmin=admin(user),b=req.body,studentId=id(req.params.id);
    if(!studentId)throw fail(400,"Alumno inválido.");
    if(!req.session.studentEditCsrf||typeof b.student_edit_csrf!=="string"||b.student_edit_csrf!==req.session.studentEditCsrf)
      throw fail(403,"Formulario vencido. Vuelve a abrir la edición del alumno.");
    if(!isAdmin&&b.resend_credentials)throw fail(403,"Solo Administración General restablece credenciales.");
    await financeTransaction(async c=>{
      // Mismo orden de bloqueo que la actualización administrativa de precios.
      await c.query("LOCK TABLE students IN ROW EXCLUSIVE MODE");
      const old=(await c.query("SELECT * FROM students WHERE id=$1 FOR UPDATE",[studentId])).rows[0];
      if(!old)throw fail(404,"Alumno no encontrado.");
      if(!onCampus(user,old))throw fail(403,"Campus no autorizado.");
      if(typeof b.original_package_id!=="string"||!equal(b.original_package_id,old.package_id))
        throw fail(409,"El paquete cambió desde que abriste este formulario. Vuelve a editar el alumno.");
      const next={...old};
      next.full_name=clean(b.full_name,250,"Nombre completo",true);
      next.phone_e164=clean(b.phone_e164??"",40,"Teléfono");
      next.grade=clean(b.grade??"",80,"Grado");
      next.group=clean(b.group??"",80,"Grupo");
      for(const [field,[,table]] of Object.entries(catalogFields)){
        if(field==="package_id")continue;
        if(!isAdmin&&["campus_id","period_id","year_id"].includes(field)){
          if(b[field]!==undefined&&!equal(b[field],old[field]))throw fail(403,"Solo Administración General puede cambiar campus, periodo o año.");
          continue;
        }
        const supplied=b[field]===undefined?old[field]:b[field];
        const value=field==="career_id"&&(supplied===""||supplied==null)?null:id(supplied);
        if(value===null&&field!=="career_id")throw fail(400,"Revisa "+labels[field]+".");
        if(field==="career_id"&&value===null&&supplied!==""&&supplied!=null)throw fail(400,"Carrera inválida.");
        if(value!=null&&!equal(value,old[field])){
          const valid=(await c.query("SELECT id FROM "+table+" WHERE id=$1 AND active=true",[value])).rows[0];
          if(!valid)throw fail(400,"El catálogo seleccionado no está disponible: "+labels[field]+".");
        }
        next[field]=value;
      }
      const selected=b.package_id===undefined?old.package_id:b.package_id;
      next.package_id=selected==null||selected===""?null:id(selected);
      if(selected!=null&&selected!==""&&!next.package_id)throw fail(400,"Paquete inválido.");
      const changing=!equal(next.package_id,old.package_id);
      if(changing&&(!next.package_id||!isAdmin&&!canAssign(user)))throw fail(403,"No autorizado para modificar el paquete.");
      if(!isAdmin){
        // Nunca aplicar los valores de descuento que lleguen desde el navegador.
        if(b.discount_amount!==undefined&&(!validMoney(b.discount_amount)||Number(b.discount_amount)!==Number(old.discount_amount||0))
          ||b.discount_reason!==undefined&&!equal(b.discount_reason,old.discount_reason))
          throw fail(403,"Solo Administración General modifica descuentos.");
      }else{
        const amount=b.discount_amount===""||b.discount_amount===undefined?"0":b.discount_amount;
        if(!validMoney(amount))throw fail(400,"Descuento inválido.");
        next.discount_amount=Number(amount).toFixed(2);
        next.discount_reason=clean(b.discount_reason??"",500,"Motivo del descuento");
      }
      let current,target;
      if(changing){
        const rows=(await c.query("SELECT id,name,cost,active FROM packages WHERE id=ANY($1::int[]) ORDER BY id FOR SHARE",[[old.package_id,next.package_id].filter(v=>v!=null).map(Number)])).rows;
        current=rows.find(p=>equal(p.id,old.package_id));
        target=rows.find(p=>equal(p.id,next.package_id));
        if(!target||target.active!==true||!validMoney(target.cost))throw fail(400,"Paquete no disponible.");
        if(!isAdmin&&!canUpgradePackage(old,current,target))throw fail(403,"Solo puedes subir a un paquete superior sin reducir el precio contratado. Una reducción requiere Administración General.");
      }
      const changed=fields.filter(k=>k==="discount_amount"?Number(old[k]||0)!==Number(next[k]||0):!equal(old[k],next[k]));
      if(!changed.length)return;
      const before=changing?await getStudentTotals(studentId,c.query.bind(c)):null;
      const saved=(await c.query(`UPDATE students SET full_name=$1,phone_e164=$2,campus_id=$3,shift_id=$4,period_id=$5,year_id=$6,
        career_id=$7,grade=$8,"group"=$9,package_id=$10,discount_amount=$11,discount_reason=$12,
        contracted_package_price=CASE WHEN package_id IS DISTINCT FROM $10::int THEN $14::numeric ELSE contracted_package_price END
        WHERE id=$13 RETURNING *`,
        [next.full_name,next.phone_e164,next.campus_id,next.shift_id,next.period_id,next.year_id,next.career_id,next.grade,next.group,next.package_id,next.discount_amount,next.discount_reason,studentId,changing?target.cost:null])).rows[0];
      const after=changing?await getStudentTotals(studentId,c.query.bind(c)):null;
      const details={before:snapshot(old),after:snapshot(saved),changed_fields:changed.map(k=>labels[k]).join(", ")};
      if(changing)Object.assign(details,{previous_package:current?.name||"Sin paquete",new_package:target.name,previous_package_price:before?.totals.package_cost,new_package_price:after?.totals.package_cost,total_paid:after?.totals.total_paid,balance:after?.totals.balance});
      await c.query("INSERT INTO audit_log(actor_user_id,action,entity,entity_id,details) VALUES($1,'UPDATE_STUDENT','STUDENT',$2,$3)",[user.id,studentId,details]);
    });
    if(isAdmin&&b.resend_credentials==="1"){
      try{const result=await createStudentAccountAndSend(req,studentId);flash(req,"success","Alumno actualizado y tarjeta reenviada.");if(result?.whatsappLink)return res.redirect(result.whatsappLink);}
      catch(e){console.error("ITCC reenvío de acceso",e.code||"error");flash(req,"warning","Alumno actualizado. No se pudo reenviar la tarjeta; revisa el acceso del alumno.");}
    }else flash(req,"success","Alumno actualizado correctamente.");
    return redirectAfter(req,res,studentId);
  }));
}
