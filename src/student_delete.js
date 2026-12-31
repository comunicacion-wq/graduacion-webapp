// ITCC 3.6 — eliminación administrativa segura. Nunca borra movimientos contables.
import crypto from "node:crypto";
import { reportServerError } from "./runtime_safety.js";

const failure = message => Object.assign(new Error(message), { publicMessage: message });
const validId = value => (typeof value === "string" || typeof value === "number") &&
  /^\d{1,10}$/.test(String(value)) && Number.isInteger(Number(value)) &&
  Number(value) > 0 && Number(value) <= 2147483647;

export function normalizeStudentIds(raw) {
  const values = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
  if (!values.length) throw failure("Selecciona al menos un alumno.");
  if (values.length > 500 || !values.every(validId)) throw failure("La selección contiene alumnos inválidos. Vuelve a cargar la lista.");
  return [...new Set(values.map(Number))].sort((a, b) => a - b);
}

// The first five tables are required by the current application. The others
// can be absent on an older installation, but if present their history protects
// the student even if no longer linked by a foreign key.
const historyTables = [
  ["payments", "abonos", true],
  ["extra_ticket_sales", "ventas de boletos extra", true],
  ["graduation_refunds", "devoluciones", true],
  ["graduation_tickets", "boletos emitidos", true],
  ["change_requests", "solicitudes administrativas", true],
  ["itcc_cash_movements", "movimientos de caja", false],
  ["itcc_cash_extra_movements", "movimientos de extras", false],
  ["physical_ticket_deliveries", "entregas físicas", false],
  ["itcc_history_issues", "historiales emitidos", false],
  ["itcc_document_verifications", "documentos financieros", false],
  ["itcc_receipt_reissues", "recibos reemitidos", false],
  ["itcc_student_payment_reports", "aclaraciones de pago", false]
];
const exists = async (c, table) => Boolean((await c.query("SELECT to_regclass($1) AS relation", [table])).rows[0]?.relation);

export async function deleteStudentsSafely(transaction, actorId, rawIds, multiple = false) {
  const ids = normalizeStudentIds(rawIds);
  if (!validId(actorId)) throw failure("Sesión administrativa no válida.");
  return transaction(async c => {
    const admin = await c.query("SELECT id FROM users WHERE id=$1 AND role='ADMIN' AND active=true FOR SHARE", [actorId]);
    if (!admin.rows.length) throw failure("Solo Administración General puede eliminar alumnos.");
    const students = (await c.query("SELECT id,full_name FROM students WHERE id=ANY($1::int[]) ORDER BY id FOR UPDATE", [ids])).rows;
    if (students.length !== ids.length) throw failure("Uno o más alumnos ya no existen. Actualiza la lista; no se eliminó ningún alumno.");

    const blocked = new Map();
    for (const [table, label, required] of historyTables) {
      if (!required && !(await exists(c, table))) continue;
      const records = (await c.query("SELECT DISTINCT student_id FROM " + table + " WHERE student_id=ANY($1::int[])", [ids])).rows;
      for (const row of records) {
        const labels = blocked.get(Number(row.student_id)) || [];
        labels.push(label);
        blocked.set(Number(row.student_id), labels);
      }
    }
    // Also protect previously recorded financial audit events, e.g. a legacy
    // payment already removed outside the current application.
    const oldFinancial = (await c.query(`
      SELECT DISTINCT s.id AS student_id FROM students s JOIN audit_log a ON
        (a.details->>'student_id'=s.id::text OR (UPPER(a.entity)='STUDENT' AND a.entity_id=s.id))
      WHERE s.id=ANY($1::int[]) AND a.action IN
        ('CREATE_PAYMENT','CANCEL_PAYMENT','APPROVE_CANCEL_PAYMENT','CREATE_EXTRA_TICKET_SALE',
         'CANCEL_EXTRA_TICKET_SALE','CREATE_REFUND','ISSUE_SETTLEMENT','GENERATE_PHYSICAL_TICKETS_PDF')
    `, [ids])).rows;
    for (const row of oldFinancial) {
      const labels = blocked.get(Number(row.student_id)) || [];
      labels.push("auditoría financiera");
      blocked.set(Number(row.student_id), labels);
    }
    if (blocked.size) {
      const examples = [...blocked.entries()].slice(0, 5).map(([id, labels]) => "ID " + id + " (" + labels.join(", ") + ")").join("; ");
      throw failure("No se eliminó ningún alumno. " + blocked.size + " expediente(s) tienen historial protegido: " + examples +
        (blocked.size > 5 ? "; y otros." : ".") + " Conserva el historial; para detener cobros usa Desactivar cobranza.");
    }
    return deleteCore(c,actorId,ids,students,multiple?"DELETE_MULTIPLE_STUDENTS":"DELETE_STUDENT");

  });
}

async function deleteCore(c,actorId,ids,students,auditAction,auditDetails={}) {
    const links = (await c.query("SELECT student_id,user_id FROM student_accounts WHERE student_id=ANY($1::int[]) ORDER BY student_id FOR UPDATE", [ids])).rows;
    const linkedIds = [...new Set(links.filter(x => x.user_id != null).map(x => Number(x.user_id)))].sort((a,b)=>a-b);
    if (linkedIds.length) {
      const accounts = (await c.query("SELECT id,role FROM users WHERE id=ANY($1::int[]) ORDER BY id FOR UPDATE", [linkedIds])).rows;
      if (accounts.length !== linkedIds.length || accounts.some(a => a.role !== "STUDENT"))
        throw failure("Existe una cuenta vinculada inconsistente o protegida. No se eliminó ningún alumno.");
    }
    if (await exists(c, "itcc_whatsapp_consents")) await c.query("DELETE FROM itcc_whatsapp_consents WHERE student_id=ANY($1::int[])", [ids]);
    await c.query("DELETE FROM student_accounts WHERE student_id=ANY($1::int[])", [ids]);
    const deleted = await c.query("DELETE FROM students WHERE id=ANY($1::int[]) RETURNING id", [ids]);
    if (deleted.rowCount !== ids.length) throw new Error("Unexpected student deletion count");

    let deletedUsers = [], disabledUsers = [];
    if (linkedIds.length) {
      // Do not null historical audit actors. A referenced student account is
      // retained but disabled and unlinked; an unused account is removed.
      deletedUsers = (await c.query(`DELETE FROM users u WHERE u.id=ANY($1::int[]) AND u.role='STUDENT'
        AND NOT EXISTS(SELECT 1 FROM audit_log a WHERE a.actor_user_id=u.id) RETURNING u.id`, [linkedIds])).rows.map(r=>Number(r.id));
      const retain = linkedIds.filter(id=>!deletedUsers.includes(id));
      if (retain.length) {
        const retired = await c.query("UPDATE users SET active=false,auth_version=auth_version+1 WHERE id=ANY($1::int[]) AND role='STUDENT' RETURNING id", [retain]);
        if (retired.rowCount !== retain.length) throw new Error("Unexpected retained user count");
        disabledUsers=retired.rows.map(r=>Number(r.id));
      }
    }
    await c.query("INSERT INTO audit_log(actor_user_id,action,entity,entity_id,details) VALUES($1,$2,'STUDENT',$3,$4)", [
      actorId, auditAction, ids.length===1?ids[0]:null,
      {student_ids:ids,students:students.map(s=>({id:s.id,full_name:s.full_name})),deleted_user_ids:deletedUsers,disabled_user_ids:disabledUsers,...auditDetails}
    ]);
    return {count:deleted.rowCount,deletedUsers,disabledUsers};
}

export function studentDeleteHandler(transaction, flash, multiple = false) {
  return async (req,res) => {
    if (req.session?.user?.role !== "ADMIN") return res.status(403).send("No autorizado.");
    if (!req.session.cashCsrf || typeof req.body?.cash_csrf !== "string" || req.session.cashCsrf !== req.body.cash_csrf) {
      flash(req,"danger","Formulario vencido. Vuelve a abrir Control Escolar.");
      return res.redirect(303,"/students");
    }
    try {
      const result = await deleteStudentsSafely(transaction, req.session.user.id, multiple ? req.body.student_ids : req.params.id, multiple);
      flash(req,"success",result.count === 1 ? "Alumno eliminado correctamente." : "Se eliminaron " + result.count + " alumnos correctamente.");
    } catch (error) {
      if (!error.publicMessage) reportServerError(error,req);
      const known = error.code === "23503" ? "Existe un registro relacionado protegido. No se eliminó ningún alumno." :
        ["55P03","57014","40P01","40001"].includes(error.code) ? "Hay otra operación en curso. Actualiza la lista antes de reintentar." :
        "No se pudo confirmar la eliminación. Revisa la lista antes de reintentar.";
      flash(req,"danger",error.publicMessage || known);
    }
    return res.redirect(303,"/students");
  };
}

// Explicit test-only cleanup. Ordinary deletion never takes this path.
// Cut snapshots and issued financial documents are archived, not destructively
// edited. No source belonging to a non-voided cut can be purged here.
const isTestName = name => /(?:^|\s)(?:PRUEBA|PRUEBAS|TEST)(?:\s|$)/i.test(String(name||""));
const maxTestStudents = 50;
const summarizeRows = rows => rows.map(x=>({id:x.id,student_id:x.student_id,amount:x.amount,status:x.status ?? x.payment_status}));
export async function testStudentSnapshot(c,rawIds) {
  const ids=normalizeStudentIds(rawIds);
  if(ids.length>maxTestStudents) throw failure("Selecciona un máximo de 50 expedientes de prueba.");
  const students=(await c.query("SELECT id,full_name,campus_id,period_id,year_id FROM students WHERE id=ANY($1::int[]) ORDER BY id FOR UPDATE",[ids])).rows;
  if(students.length!==ids.length) throw failure("Cambió la selección. Vuelve a buscar los alumnos.");
  if(students.some(s=>!isTestName(s.full_name))) throw failure("Solo se permiten expedientes identificados con PRUEBA o TEST en el nombre. No cambies el nombre de un alumno real para usar esta función.");
  const payments=(await c.query("SELECT id,student_id,amount,status,method,created_by FROM payments WHERE student_id=ANY($1::int[]) ORDER BY id",[ids])).rows;
  const extras=(await c.query("SELECT id,student_id,total_amount AS amount,payment_status,quantity,created_by FROM extra_ticket_sales WHERE student_id=ANY($1::int[]) ORDER BY id",[ids])).rows;
  const refunds=(await c.query("SELECT id,student_id,amount,refund_date FROM graduation_refunds WHERE student_id=ANY($1::int[]) ORDER BY id",[ids])).rows;
  const tickets=(await c.query("SELECT id,student_id,folio,ticket_type,status,used_at,itcc_extra_sale_id FROM graduation_tickets WHERE student_id=ANY($1::int[]) ORDER BY id",[ids])).rows;
  const requests=(await c.query("SELECT id,student_id,status,request_type FROM change_requests WHERE student_id=ANY($1::int[]) ORDER BY id",[ids])).rows;
  const deliveries=await exists(c,"physical_ticket_deliveries")?(await c.query("SELECT id,student_id,delivered_at FROM physical_ticket_deliveries WHERE student_id=ANY($1::int[]) ORDER BY id",[ids])).rows:[];
  const claims=await exists(c,"itcc_student_payment_reports")?(await c.query("SELECT id,student_id,status FROM itcc_student_payment_reports WHERE student_id=ANY($1::int[]) ORDER BY id",[ids])).rows:[];
  const payMoves=(await c.query(`SELECT m.payment_id AS origin_id,m.student_id,m.amount,m.box_id,b.test_voided_at,p.student_id AS source_student,p.status AS source_status
    FROM itcc_cash_movements m LEFT JOIN itcc_cash_boxes b ON b.id=m.box_id LEFT JOIN payments p ON p.id=m.payment_id
    WHERE m.student_id=ANY($1::int[]) OR m.payment_id=ANY($2::int[]) ORDER BY m.payment_id`,[ids,payments.map(p=>p.id)])).rows;
  const extraMoves=(await c.query(`SELECT m.sale_id AS origin_id,m.student_id,m.amount,m.box_id,b.test_voided_at,e.student_id AS source_student,e.payment_status AS source_status
    FROM itcc_cash_extra_movements m LEFT JOIN itcc_cash_boxes b ON b.id=m.box_id LEFT JOIN extra_ticket_sales e ON e.id=m.sale_id
    WHERE m.student_id=ANY($1::int[]) OR m.sale_id=ANY($2::int[]) ORDER BY m.sale_id`,[ids,extras.map(p=>p.id)])).rows;
  const movements=[...payMoves,...extraMoves];
  const blockers=[];
  const unvoided=[...new Set(movements.filter(m=>!m.test_voided_at).map(m=>m.box_id))];
  if(unvoided.length) blockers.push("Cortes no anulados: "+unvoided.map(id=>"CC-"+String(id).padStart(8,"0")).join(", ")+". Primero revisa y anula solamente los cortes que sean íntegramente de prueba. Si contienen cobros reales, no los anules.");
  if(movements.some(m=>!ids.includes(Number(m.student_id)) || (m.source_student!=null&&Number(m.source_student)!==Number(m.student_id))))
    blockers.push("Existe una relación inconsistente con otro alumno. Revisión administrativa obligatoria.");
  if(payMoves.some(m=>m.source_status!=null&&m.source_status!=="CANCELED")||extraMoves.some(m=>m.source_status!=null&&m.source_status!=="CANCELLED"))
    blockers.push("Hay movimientos de caja que aún no están anulados correctamente.");
  const snapshot={ids,students,payments,extras,refunds,tickets,requests,deliveries,claims,payMoves,extraMoves,blockers};
  return {...snapshot,signature:crypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex")};
}

export async function purgeTestStudents(transaction,actorId,ids,signature,password,comparePassword) {
  if (!validId(actorId) || typeof password!=="string" || !password || password.length>200) throw failure("Confirma tu contraseña de administrador.");
  return transaction(async c=>{
    const admin=(await c.query("SELECT id,password_hash FROM users WHERE id=$1 AND role='ADMIN' AND active=true FOR SHARE",[actorId])).rows[0];
    if(!admin||!await comparePassword(password,admin.password_hash)) throw failure("Contraseña administrativa incorrecta.");
    // Lock originals and snapshots while rechecking the preview. Concurrent
    // financial writes either finish before the snapshot or wait for this transaction.
    await c.query("LOCK TABLE students, payments, extra_ticket_sales, graduation_refunds, graduation_tickets, change_requests, itcc_cash_boxes, itcc_cash_movements, itcc_cash_extra_movements IN SHARE ROW EXCLUSIVE MODE");
    const snapshot=await testStudentSnapshot(c,ids);
    if(snapshot.signature!==signature) throw failure("Cambió la información desde la revisión. Abre nuevamente Eliminar prueba.");
    if(snapshot.blockers.length) throw failure(snapshot.blockers.join(" "));
    const selected=snapshot.ids;
    // Explicit dependent deletes only from the selected students. Do not
    // delete archived cash movements, receipts, handovers, issued docs, or notices.
    if(snapshot.deliveries.length) await c.query("DELETE FROM physical_ticket_deliveries WHERE student_id=ANY($1::int[])",[selected]);
    if(snapshot.claims.length) await c.query("DELETE FROM itcc_student_payment_reports WHERE student_id=ANY($1::int[])",[selected]);
    for(const table of ["change_requests","graduation_tickets","extra_ticket_sales","graduation_refunds","payments"])
      await c.query("DELETE FROM "+table+" WHERE student_id=ANY($1::int[])",[selected]);
    return deleteCore(c,actorId,selected,snapshot.students,"PURGE_TEST_STUDENTS",{
      reason:"Limpieza manual de expedientes y movimientos ficticios confirmados por Administración General",
      payments:summarizeRows(snapshot.payments),extras:summarizeRows(snapshot.extras),refunds:summarizeRows(snapshot.refunds),
      tickets:snapshot.tickets.map(t=>({id:t.id,student_id:t.student_id,folio:t.folio,status:t.status,ticket_type:t.ticket_type})),
      requests:snapshot.requests,deliveries:snapshot.deliveries,claims:snapshot.claims,
      archived_cash_boxes:[...new Set([...snapshot.payMoves,...snapshot.extraMoves].map(x=>x.box_id))]
    });
  });
}

export function registerTestStudentDeletion(app,{transaction,requireAuth,requireRole,render,flash,cashCsrf,comparePassword}) {
  const guards=[requireAuth,requireRole("ADMIN")];
  const check=req=>req.session.cashCsrf&&typeof req.body?.cash_csrf==="string"&&req.body.cash_csrf===req.session.cashCsrf;
  const review=async(req,res,ids)=>{
    try {
      const snapshot=await transaction(c=>testStudentSnapshot(c,ids));
      const token=crypto.randomBytes(32).toString("hex");
      req.session.testStudentPurge={ids:snapshot.ids,signature:snapshot.signature,token,expires:Date.now()+10*60000};
      res.set("Cache-Control","no-store");
      const body=await new Promise((resolve,reject)=>res.render("student_test_delete",{snapshot,token,cashCsrf:cashCsrf(req)},(error,html)=>error?reject(error):resolve(html)));
      return render(req,res,"layout",{title:"Eliminar expedientes de prueba",active:"students",body});
    } catch(error) {
      if(!error.publicMessage) reportServerError(error,req);
      flash(req,"danger",error.publicMessage||"No fue posible revisar los expedientes de prueba.");
      return res.redirect(303,"/students");
    }
  };
  app.get("/students/:id/delete-test",...guards,(req,res)=>review(req,res,req.params.id));
  app.post("/students/delete-test-review",...guards,(req,res)=>{
    if(!check(req)) {flash(req,"danger","Formulario vencido. Vuelve a abrir Control Escolar.");return res.redirect(303,"/students");}
    return review(req,res,req.body.student_ids);
  });
  app.post("/students/delete-test-confirm",...guards,async(req,res)=>{
    const plan=req.session.testStudentPurge;
    if(!check(req)||!plan||plan.expires<Date.now()||req.body.token!==plan.token||req.body.confirm!=="1"||req.body.confirmation!=="ELIMINAR PRUEBAS"){
      flash(req,"danger","Confirmación incompleta o vencida. Vuelve a revisar los alumnos.");
      return res.redirect(303,"/students");
    }
    delete req.session.testStudentPurge;
    try {
      const result=await purgeTestStudents(transaction,req.session.user.id,plan.ids,plan.signature,req.body.password,comparePassword);
      flash(req,"success",result.count+" expediente(s) de prueba eliminados. Se conservaron la auditoría y las evidencias financieras archivadas.");
    } catch(error) {
      if(!error.publicMessage)reportServerError(error,req);
      flash(req,"danger",error.publicMessage||"No fue posible confirmar la limpieza. Revisa la lista antes de reintentar.");
    }
    return res.redirect(303,"/students");
  });
}
