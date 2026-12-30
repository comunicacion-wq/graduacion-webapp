import express from "express";
import session from "express-session";
import path from "path";
import crypto from "crypto";
import QRCode from "qrcode";
import PDFDocument from "pdfkit";
import cookieParser from "cookie-parser";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import dayjs from "dayjs";
import multer from "multer";
import xlsx from "xlsx";
import ExcelJS from "exceljs";
import { fileURLToPath } from "url";

import { v2 as cloudinary } from "cloudinary";
import { CloudinaryStorage } from "multer-storage-cloudinary";
import { q, pool } from "./db.js";
import { prepareFinanceCenter, registerFinanceCenter, annotateStudents, openingFilter, getTariffQuote, makeVerification, archiveVerification, financeTransaction } from "./finance_center.js";
import { prepareCashControl, getCenterCashRows, getReceipt, getExtraReceipt, cashCsrf, registerPayment, registerExtraSale, cancelCashExtraSale, registerCashControl, findOpenCashBox, listStudentPayments } from "./cash_control.js";
import {
  registerPhysicalDeliveries,
  ensureDeliveryTables
} from "./physical_deliveries.js";

import {
  registerPhysicalBatchPrint
} from "./physical_batch_print.js";
import {
  requireAuth,
  requireRole,
  requirePermission,
  hasPermission,
  requireStudentCampus
} from "./security.js";

import {
  PERMISSION_GROUPS,
  parsePermissions
} from "./permissions.js";
import { sendWhatsApp } from "./whatsapp.js";
import { getStudentTotals } from "./totals.js";
import { generateLiquidationPDF } from "./pdf.js";
import { STAFF_TITLES, isStaffRole, staffProfile, staffIdentity, validNewPassword, staffFormToken, checkStaffForm, prepareStaffAccounts, registerStaffAccounts, registerHistoryIssue } from "./staff_accounts.js";

dotenv.config();
// ===============================
// CONFIGURACIÓN DE CORREOS RESEND
// ===============================

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const RESEND_FROM = "Sistema de Graduación ITCC <notificaciones@avisos.portalitcc.com>";

async function sendEmail({ to, subject, html }) {
  if (!RESEND_API_KEY) {
    throw new Error("Resend no configurado");
  }

  const response = await fetch(
    "https://api.resend.com/emails",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: Array.isArray(to) ? to : [to],
        subject,
        html
      })
    }
  );

  if (!response.ok) {
    throw new Error(`Error Resend: ${response.status}`);
  }

  return await response.json();
}

// ===============================
// PRUEBA DE CORREO RESEND
// ===============================

if (process.env.RESEND_TEST_EMAIL) {
  sendEmail({
    to: process.env.RESEND_TEST_EMAIL,
    subject: "Prueba de notificaciones ITCC",
    html: "<h2>Sistema de Graduación ITCC</h2><p>Correo de prueba de la integración con Resend.</p>"
  })
    .then(() => {
      console.log("RESEND: Correo de prueba aceptado");
    })
    .catch((error) => {
      console.error("RESEND: Error de envio", error.message);
    });
}

// ===============================
// CONFIGURACIÓN DEL SISTEMA
// ===============================

// false = producción
// true = modo desarrollo
const DEVELOPMENT_MODE = true;

// Usuarios que pueden probar funciones nuevas
const DEVELOPMENT_STUDENTS = [ 
  766
  ];
  // Agrega aquí los ID de alumnos autorizados

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const storage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: "comprobantes",
    allowed_formats: ["jpg", "png", "jpeg", "pdf"]
  }
});

const upload = multer({ storage });

const uploadExcel = multer({ storage: multer.memoryStorage() });

const app = express();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use(cookieParser());
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(
  express.static(
    path.join(__dirname, "public")
  )
);
app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));
app.use(session({
  secret: process.env.SESSION_SECRET || "dev_secret",
  resave: false,
  saveUninitialized: false
}));
// ===================================
// MODO DESARROLLO
// ===================================

function canUseDevelopmentModules(studentId) {
  if (!DEVELOPMENT_MODE) {
    return false;
  }

  return DEVELOPMENT_STUDENTS.includes(studentId);
}


// ==========================================
// INFORMACIÓN DE GRADUACIÓN POR CAMPUS
// ==========================================

function getGraduationEventInfo(campusName = "") {

  const normalizedCampus =
    String(campusName || "")
      .trim()
      .toUpperCase();

  const baseInfo = {
    event_name: "Graduación ITCC 2026",
    event_date_text: "30 de agosto de 2026",
    venue: "Centro de Convenciones Reynosa",
    address_line: "Centro de Convenciones Reynosa, Reynosa, Tamaulipas",
    recommendation:
      "Presenta este boleto en formato digital o impreso al ingresar."
  };


  if (normalizedCampus.includes("DOCTORES")) {
    return {
      ...baseInfo,
      campus_label: "Campus Doctores",
      event_time_text: "9:00 A.M."
    };
  }


  if (normalizedCampus.includes("CUMBRES")) {
    return {
      ...baseInfo,
      campus_label: "Campus Cumbres",
      event_time_text: "9:00 A.M."
    };
  }


  if (normalizedCampus.includes("CAMPESTRE")) {
    return {
      ...baseInfo,
      campus_label: "Campus Campestre",
      event_time_text: "1:00 P.M."
    };
  }


  return {

    ...baseInfo,

    campus_label:

      campusName || "Campus ITCC",

    event_time_text:

      "Por confirmar"

  };

}
// flash messages (simple)
// ===================================
// CONTROL DE ACCESO - OPERADORES
// ===================================

function requireTicketOperator(req, res, next) {

  const operator = req.session.ticketOperator;

  // Si nunca inició sesión con PIN
  if (!operator) {
    return res.redirect("/tickets/access-login");
  }

  const now = Date.now();

  // 5 minutos de inactividad
  const MAX_INACTIVITY = 5 * 60 * 1000;

  const lastActivity = Number(
    operator.last_activity || 0
  );

  // Si pasaron más de 5 minutos sin actividad
  if (
    !lastActivity ||
    (now - lastActivity) > MAX_INACTIVITY
  ) {

    delete req.session.ticketOperator;

    return req.session.save(() => {
      res.redirect("/tickets/access-login?expired=1");
    });
  }

  // Cada acción renueva los 5 minutos
  req.session.ticketOperator.last_activity = now;

  req.session.touch();

  next();
}
app.use((req, res, next) => {
  res.locals.flash = req.session.flash || [];
  req.session.flash = [];
  res.locals.user = req.session.user || null;
  next();
});
function flash(req, type, msg) {
  req.session.flash = req.session.flash || [];
  req.session.flash.push({ type, msg });
}

function render(req, res, view, params) {
  res.render("layout", {
    title: params.title || "Graduación",
    active: params.active || "",
    user: req.session.user,
    flash: res.locals.flash,
    body: params.body
  });
}

// helper: load catalogs
async function catalogs() {
  const [campuses, shifts, periods, years, careers, packages] = await Promise.all([
    q(`SELECT * FROM campuses WHERE active=true ORDER BY name`),
    q(`SELECT * FROM shifts WHERE active=true ORDER BY name`),
    q(`SELECT * FROM graduation_periods WHERE active=true ORDER BY id`),
    q(`SELECT * FROM graduation_years WHERE active=true ORDER BY year`),
    q(`SELECT * FROM careers WHERE active=true ORDER BY name`),
    q(`SELECT * FROM packages WHERE active=true ORDER BY id`)
  ]);
  return {
    campuses: campuses.rows,
    shifts: shifts.rows,
    periods: periods.rows,
    years: years.rows,
    careers: careers.rows,
    packages: packages.rows
  };
}

// Catálogos de consulta histórica. No cambia los catálogos de altas ni cobranza.
async function academicHistoryCatalogs(user) {
  const permitted = (user.campuses || []).map(Number)
    .filter(id => Number.isSafeInteger(id) && id > 0);
  const [campuses, periods, years] = await Promise.all([
    q("SELECT id, name, active FROM campuses WHERE ($1::int[] IS NULL OR id = ANY($1::int[])) ORDER BY name", [user.role === "ADMIN" ? null : permitted]),
    q("SELECT id, name, active FROM graduation_periods ORDER BY id"),
    q("SELECT id, year, active FROM graduation_years ORDER BY year DESC")
  ]);
  return { campuses: campuses.rows, periods: periods.rows, years: years.rows };
}

// Cuatrimestre de calendario local. No altera altas, cobros ni catálogos.
function resolveDashboardTerm(cats, now = new Date()) {
  const dateParts = new Intl.DateTimeFormat("es-MX", {
    timeZone: "America/Matamoros", year: "numeric", month: "numeric"
  }).formatToParts(now);
  const localYear = Number(dateParts.find(part => part.type === "year").value);
  const localMonth = Number(dateParts.find(part => part.type === "month").value);
  const terms = [
    { label: "Enero-Abril", words: ["eneroabril"] },
    { label: "Mayo-Agosto", words: ["mayoagosto"] },
    { label: "Septiembre-Diciembre", words: ["septiembrediciembre", "setiembrediciembre"] }
  ];
  const expected = terms[Math.floor((localMonth - 1) / 4)];
  const normalize = name => String(name || "").normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/\b(?:a|al|de)\b/g, "")
    .replace(/[^a-z]/g, "");
  const periodMatches = cats.periods.filter(p => p.active === true &&
    expected.words.includes(normalize(p.name)));
  const yearMatches = cats.years.filter(y => y.active === true &&
    Number(y.year) === localYear);
  const period = periodMatches.length === 1 ? periodMatches[0] : null;
  const year = yearMatches.length === 1 ? yearMatches[0] : null;
  return {
    period_id: period ? String(period.id) : "",
    year_id: year ? String(year.id) : "",
    label: expected.label + " " + localYear,
    available: Boolean(period && year)
  };
}

// helper: apply filters to students query and compute balances inline
function studentQueryWhere(filters, user) {
  const w = [];
  const p = [];
  let i = 1;
  
if (filters.status === "GRADUATED") {
  w.push(`COALESCE(s.status, 'ACTIVE') = 'GRADUATED'`);
} else if (filters.status === "ALL") {
  // no filtrar
} else {
  w.push(`COALESCE(s.status, 'ACTIVE') = 'ACTIVE'`);
}
  
  const add = (cond, val) => { w.push(cond.replace("?", `$${i++}`)); p.push(val); };

  if (filters.campus_id) add("s.campus_id = ?", Number(filters.campus_id));
  if (filters.shift_id) add("s.shift_id = ?", Number(filters.shift_id));
  if (filters.period_id) add("s.period_id = ?", Number(filters.period_id));
  if (filters.year_id) add("s.year_id = ?", Number(filters.year_id));
  if (filters.career_id) add("s.career_id = ?", Number(filters.career_id));

if (filters.grade) add("s.grade = ?", filters.grade);

if (filters.group) add('s."group" = ?', filters.group);
  if (filters.package_id) add("s.package_id = ?", Number(filters.package_id));
  if (filters.package_id) add("COALESCE(s.billing_active, false) = ?", true);
if (filters.q) {

  const search = String(filters.q)
    .trim()
    .slice(0, 100);

  if (search) {

    w.push(`(
      LOWER(s.full_name) LIKE $${i}
      OR s.phone_e164 LIKE $${i + 1}
      OR s.id::text = $${i + 2}
    )`);

    p.push(
      `%${search.toLowerCase()}%`,
      `%${search}%`,
      search
    );

    i += 3;

  }

}
// Restrict users to authorized campuses
  if (user.role !== "ADMIN") {

    const ids = (user.campuses || [])
      .map(Number)
      .filter(id =>
        Number.isSafeInteger(id) && id > 0
      );

    if (ids.length) {

      w.push(`s.campus_id = ANY($${i++})`);
      p.push(ids);

    } else {

      w.push("FALSE");

    }

  }

  const where = w.length ? "WHERE " + w.join(" AND ") : "";
  return { where, params: p };
}

async function computeMetrics(filters, user) {

  const { where, params } =
    studentQueryWhere(filters, user);

  const balance = `
    GREATEST(
      0,
      COALESCE(s.contracted_package_price, p.cost, 0)
        - COALESCE(s.discount_amount, 0)
    ) - COALESCE(pay.total_paid, 0)
  `;

  const estadoCondition =
    filters.estado === "adeudo"
      ? `AND (${balance}) > 0`
      : filters.estado === "pagado"
        ? `AND (${balance}) <= 0`
        : "";

  const rows = await q(`

    SELECT

      COUNT(*)::int AS total_students,

      COUNT(*) FILTER (
        WHERE (${balance}) <= 0
      )::int AS paid,

      COUNT(*) FILTER (
        WHERE (${balance}) > 0
      )::int AS arrears,

      COALESCE(
        SUM(COALESCE(pay.total_paid, 0)), 0
      ) AS total_collected,

      COALESCE(
        SUM(GREATEST(0, ${balance})), 0
      ) AS total_balance

    FROM students s

    LEFT JOIN packages p
      ON p.id = s.package_id

    LEFT JOIN (

      SELECT student_id, SUM(amount) AS total_paid

      FROM payments

      WHERE status = 'CONFIRMED'

      GROUP BY student_id

    ) pay ON pay.student_id = s.id

    ${where}

    AND COALESCE(s.billing_active, false) = true

    AND COALESCE(s.graduation_active, true) = true

    AND COALESCE(s.graduation_status, 'ACTIVE')
      <> 'REFUNDED'

    AND p.id IS NOT NULL

    ${estadoCondition}

  `, params);

  return rows.rows[0];

}
async function getTemplate(code) {
  const r = await q(`SELECT * FROM message_templates WHERE code=$1 AND active=true`, [code]);
  return r.rows[0];
}
function applyVars(body, vars) {
  let out = body;
  for (const [k,v] of Object.entries(vars)) {
    out = out.split(k).join(String(v ?? ""));
  }
  return out;
}

async function audit(req, action, entity, entity_id, details) {
  const actor = req.session.user?.id || null;
  await q(
    `INSERT INTO audit_log(actor_user_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5)`,
    [actor, action, entity, entity_id || null, details || {}]
  );
}

// Auth
app.get("/login", (req,res) => {
  res.render("login", {
    error: null,
    changed: req.query.changed === "1",
    next: req.query.next || ""
  });
});
app.post("/login", async (req,res) => {
  const { username, password } = req.body;
  if (typeof username !== "string" || typeof password !== "string" || Buffer.byteLength(password,"utf8") > 72) return res.render("login",{error:"Usuario o contraseña inválidos",next:"",changed:false});
  const r = await q(`SELECT * FROM users WHERE username=$1 AND active=true`, [username]);
  const u = r.rows[0];
  if (!u) return res.render("login", { error: "Usuario o contraseña inválidos",next:"",changed:false });
  const ok = await bcrypt.compare(password, u.password_hash);
  if (!ok) return res.render("login", { error: "Usuario o contraseña inválidos",next:"",changed:false });

  // campuses assigned for cajeros
  let campuses = [];
  if (u.role === "CAJERO") {
    const c = await q(`SELECT campus_id FROM user_campuses WHERE user_id=$1`, [u.id]);
    campuses = c.rows.map(x => x.campus_id);
  }

await new Promise((resolve,reject)=>req.session.regenerate(err=>err?reject(err):resolve()));
req.session.user = {
  id: u.id,
  username: u.username,
  role: u.role,
  campuses,
  permissions: u.permissions || {},
  staff_full_name: u.staff_full_name,
  staff_title: u.staff_title,
  auth_version: Number(u.auth_version || 0),
  must_change_password: u.must_change_password === true
};
  await audit(req, "LOGIN", "USER", u.id, {});
  if (isStaffRole(u.role) && u.must_change_password === true) return res.redirect("/account/password");
  if (u.role === "PROVEEDOR") {
  return res.redirect("/provider/verify");
}
// El acceso de cobranza empieza en la apertura (o continuación) de su caja.
if (u.role === "CAJERO" && u.permissions?.create_payments === true) {
  return res.redirect("/cash/open");
}
// Un cajero de consulta no necesita permisos del Dashboard para entrar a Finanzas.
if (u.role === "CAJERO" && !req.body.next &&
    !["view_dashboard", "view_financial_indicators", "view_graduation_statistics"].every(key => hasPermission(u,key)) &&
    ["view_finances", "view_payments", "view_payment_history", "download_payment_history"].some(key => hasPermission(u,key))) {
  return res.redirect("/finance/collect");
}
const nextPath = typeof req.body.next === "string" && /^\/(?![\/\\])/.test(req.body.next) && !/[\r\n\\]/.test(req.body.next) ? req.body.next : "/";
return res.redirect(nextPath);
});
registerStaffAccounts(app);
app.get("/logout", requireAuth, async (req,res) => {
  await audit(req, "LOGOUT", "USER", req.session.user.id, {});
  req.session.destroy(() => res.redirect("/login"));
});

// ==========================================
// DASHBOARD GENERAL DE GRADUACIONES
// ==========================================

// Exportación de los mismos indicadores consultados por el Dashboard.
async function writeDashboardExcel(req, res, data) {
  const { campuses, years, periods, filters, dashboardStatus, currentTerm,
    historyCounts, metrics, campusMetrics, financial, ticketMetrics, periodMetrics, studentDetail } = data;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Graduación ITCC";
  workbook.created = new Date();
  const number = v => Number(v || 0);
  const pct = (a, b) => number(b) > 0 ? Number((number(a) / number(b) * 100).toFixed(1)) / 100 : 0;
  const amount = v => v == null ? "No disponible" : number(v);
  const currency = '$#,##0.00;[Red]($#,##0.00)';
  const integer = '#,##0';
  const percent = '0.0%';
  const dateLabel = new Intl.DateTimeFormat("es-MX", {
    timeZone: "America/Matamoros", dateStyle: "short", timeStyle: "medium"
  }).format(workbook.created);
  const statusLabel = { ACTIVE: "Activos", GRADUATED: "Egresados", ALL: "Todos" }[dashboardStatus];
  const label = (list, id, key, fallback) => id
    ? String(list.find(item => String(item.id) === String(id))?.[key] ?? "ID " + id)
    : fallback;

  // Las filas se conservan como números, excepto conceptos, nombres y avisos.
  // Cada hoja permite ordenar/filtrar y mantiene visible la fila de encabezados.
  function table(name, headers, rows, widths, formats = {}) {
    const sheet = workbook.addWorksheet(name);
    sheet.columns = headers.map((header, i) => ({ header, width: widths[i] || 18 }));
    for (const row of rows) sheet.addRow(row);
    sheet.views = [{ state: "frozen", ySplit: 1 }];
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, sheet.rowCount), column: headers.length } };
    const first = sheet.getRow(1);
    first.height = 32;
    first.font = { bold: true, color: { argb: "FFFFFFFF" } };
    first.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF482080" } };
    first.alignment = { vertical: "middle", wrapText: true };
    for (const [col, format] of Object.entries(formats)) {
      sheet.getColumn(Number(col)).numFmt = format;
    }
    return sheet;
  }

  const queryRows = [
    ["Fecha de descarga (hora local)", dateLabel],
    ["Campus", label(campuses, filters.campus_id, "name", req.session.user.role === "ADMIN" ? "Todos" : "Campus autorizados")],
    ["Año", label(years, filters.year_id, "year", "Todos")],
    ["Cuatrimestre", label(periods, filters.period_id, "name", "Todos")],
    ["Estatus de alumnos y cobranza", statusLabel],
    ["Cuatrimestre vigente del calendario", currentTerm.label],
    ["Historial académico", "Cuenta activos y egresados sin aplicar el filtro de estatus."],
    ["Comparativa por cuatrimestre", "Compara todos los periodos del año y campus seleccionados. En Automático incluye activos y egresados."],
    ["Finanzas y boletos", "Mismo alcance del Dashboard: campus, periodo y año; incluye todos los estatus. Gastos y saldo operativo solo disponibles para todos los campus."],
    ["Moneda", "MXN"],
    ["Alcance", "Indicadores del Dashboard. La hoja Detalle de alumnos, cuando está autorizada, muestra los importes por alumno; no es un corte de caja."],
    ...(studentDetail !== null ? [
      ["Detalle de alumnos", "Una fila por alumno del filtro de año, periodo, campus y estatus. Solo abonos CONFIRMED de paquetes; no incluye boletos extra ni pagos cancelados."],
      ["Saldo pendiente", "Solo para alumnos en cobranza efectiva. El saldo en blanco significa que no aplica para la cobranza del Dashboard. Los abonos confirmados fuera de cobranza se muestran como historial; para conciliar el resumen, filtra En cobranza = Sí."],
      ["Devoluciones", "Un alumno con devolución queda fuera de cobranza efectiva. Total abonado muestra los pagos que siguen confirmados; no resta devoluciones y no equivale al ingreso neto."]
    ] : [])
  ];
  const querySheet = table("Consulta", ["Filtro / referencia", "Valor"], queryRows, [48, 90]);
  querySheet.getColumn(2).alignment = { vertical: "middle", wrapText: true };
  querySheet.getRows(2, queryRows.length).forEach((row, i) => {
    row.height = Math.max(34, Math.ceil(String(queryRows[i][1]).length / 75) * 16);
  });
  const summaryRows = [
    ["Historial académico", "Alumnos activos", number(historyCounts.active), "Alumnos"],
    ["Historial académico", "Alumnos egresados", number(historyCounts.graduated), "Alumnos"],
    ["Alumnos", "Registrados (estatus seleccionado)", number(metrics.total_students), "Alumnos"],
    ["Alumnos", "En cobranza", number(metrics.billing_students), "Alumnos"],
    ["Alumnos", "Fuera de cobranza", Math.max(0, number(metrics.total_students) - number(metrics.billing_students)), "Alumnos"],
    ["Alumnos", "Liquidados", number(metrics.paid), "Alumnos"],
    ["Alumnos", "Con adeudo", number(metrics.arrears), "Alumnos"],
    ["Cobranza", "Porcentaje en cobranza", pct(metrics.billing_students, metrics.total_students), "Porcentaje"],
    ["Cobranza", "Porcentaje liquidados", pct(metrics.paid, metrics.billing_students), "Porcentaje"],
    ["Cobranza", "Porcentaje con adeudo", pct(metrics.arrears, metrics.billing_students), "Porcentaje"],
    ["Recaudación", "Total contratado", number(metrics.total_contracted), "MXN"],
    ["Recaudación", "Total abonado", number(metrics.total_collected), "MXN"],
    ["Recaudación", "Total aplicado al paquete", number(metrics.total_applied), "MXN"],
    ["Recaudación", "Saldo por cobrar", number(metrics.total_balance), "MXN"],
    ["Recaudación", "Avance de recaudación", pct(metrics.total_applied, metrics.total_contracted), "Porcentaje"]
  ];
  const summary = table("Resumen", ["Sección", "Indicador", "Valor", "Unidad"], summaryRows, [26, 44, 22, 18]);
  function formatValues(sheet, rows, unitIndex, valueIndex) {
    rows.forEach((row, i) => {
      const unit = row[unitIndex];
      sheet.getRow(i + 2).getCell(valueIndex + 1).numFmt =
        unit === "MXN" ? currency : unit === "Porcentaje" ? percent : integer;
    });
  }
  formatValues(summary, summaryRows, 3, 2);

  // Incluye los planteles con cero registros que aparecen en el Dashboard.
  const campusRows = campusMetrics.slice();
  campuses.forEach(c => {
    if ((!filters.campus_id || String(c.id) === String(filters.campus_id)) &&
        !campusRows.some(row => String(row.campus_id) === String(c.id))) {
      campusRows.push({ campus_id: c.id, campus_name: c.name });
    }
  });
  campusRows.sort((a, b) => number(b.total_students) - number(a.total_students) ||
    String(a.campus_name).localeCompare(String(b.campus_name), "es"));
  table("Cobranza por campus",
    ["Campus", "Alumnos", "% del total", "En cobranza", "% en cobranza", "Liquidados", "% liquidados",
      "Con adeudo", "% con adeudo", "Contratado", "Recaudado", "Aplicado", "Saldo pendiente", "% recaudación"],
    campusRows.map(c => [
      c.campus_name || "Sin campus asignado",
      number(c.total_students), pct(c.total_students, metrics.total_students),
      number(c.billing_students), pct(c.billing_students, c.total_students),
      number(c.paid), pct(c.paid, c.billing_students),
      number(c.arrears), pct(c.arrears, c.billing_students),
      number(c.total_contracted), number(c.total_collected), number(c.total_applied),
      number(c.total_balance), pct(c.total_applied, c.total_contracted)
    ]), [34, 14, 14, 16, 16, 14, 16, 14, 16, 19, 19, 19, 19, 19],
    { 2: integer, 3: percent, 4: integer, 5: percent, 6: integer, 7: percent, 8: integer,
      9: percent, 10: currency, 11: currency, 12: currency, 13: currency, 14: percent });

  // Los datos nominativos solo existen si se autorizaron en el servidor.
  if (studentDetail !== null) {
    if (!Array.isArray(studentDetail)) throw new Error("Detalle de alumnos no disponible.");
    const detail = table("Detalle de alumnos",
      ["Alumno", "Campus", "Paquete", "Total a pagar", "Total abonado",
        "Saldo pendiente", "Estado de pago", "Tiene adeudo", "En cobranza",
        "Pago confirmado", "Número de pagos", "Costo del paquete", "Descuento",
        "Estatus académico", "Turno", "Periodo", "Año", "ID alumno"],
      studentDetail.map(student => {
        const inBilling = student.in_billing === true;
        const confirmedCount = number(student.payment_count);
        const paid = number(student.total_paid);
        const refunded = student.graduation_status === "REFUNDED";
        const state = refunded ? "Con devolución" : !inBilling ? "Fuera de cobranza" :
          student.settled === true ? "Liquidado" : paid > 0 ? "Abono parcial" : "Sin pago";
        const academic = { ACTIVE: "Activo", GRADUATED: "Egresado" }[student.student_status]
          || String(student.student_status || "Activo");
        return [
          String(student.full_name || ""), String(student.campus_name || "Sin campus asignado"),
          String(student.package_name || "Sin paquete"),
          student.package_cost == null ? null : number(student.total_due),
          paid, inBilling ? number(student.balance) : null, state,
          inBilling ? (student.settled === true ? "No" : "Sí") : "No aplica",
          inBilling ? "Sí" : "No", confirmedCount > 0 ? "Sí" : "No", confirmedCount,
          student.package_cost == null ? null : number(student.package_cost),
          student.package_cost == null ? null : number(student.discount_amount),
          academic, String(student.shift_name || ""), String(student.period_name || ""),
          student.grad_year == null ? null : number(student.grad_year), number(student.id)
        ];
      }),
      [42, 30, 24, 19, 19, 19, 24, 17, 17, 20, 17, 19, 17, 21, 14, 25, 12, 14],
      { 4: currency, 5: currency, 6: currency, 11: integer, 12: currency, 13: currency, 17: "0", 18: "0" });
    // Congela encabezados y las dos primeras columnas para consultar grupos grandes.
    detail.views = [{ state: "frozen", xSplit: 2, ySplit: 1 }];
  }

  if (financial) {
    const financialRows = [
      ["Ingresos por paquetes", amount(financial.package_income), "MXN"],
      ["Boletos adicionales", amount(financial.extra_income), "MXN"],
      ["Gastos y egresos", amount(financial.expenses), "MXN"],
      ["Devoluciones", amount(financial.refunds), "MXN"],
      ["Ingresos totales", amount(financial.gross_income), "MXN"],
      ["Ingresos netos", amount(financial.net_income), "MXN"],
      ["Saldo operativo", amount(financial.operating_balance), "MXN"],
      ["Gastos / ingresos netos", financial.expenses == null ? "No disponible" :
        number(financial.net_income) > 0 ? pct(financial.expenses, financial.net_income) : "Sin base de cálculo", "Porcentaje"],
      ["Saldo operativo / ingresos netos", financial.operating_balance == null ? "No disponible" :
        number(financial.net_income) > 0 ? pct(financial.operating_balance, financial.net_income) : "Sin base de cálculo", "Porcentaje"]
    ];
    const fin = table("Finanzas", ["Indicador", "Valor", "Unidad"], financialRows, [45, 25, 18]);
    formatValues(fin, financialRows, 2, 1);
  }
  if (ticketMetrics) {
    const t = ticketMetrics;
    const ticketRows = [
      ["Boletos generados", number(t.total), "Boletos"],
      ["Disponibles", number(t.available), "Boletos"],
      ["Acreditados", number(t.used), "Boletos"],
      ["Cancelados", number(t.cancelled), "Boletos"],
      ["Incluidos generados", number(t.included), "Boletos"],
      ["Extra generados", number(t.extra), "Boletos"],
      ["Alumnos con boletos", number(t.students_with_tickets), "Alumnos"],
      ["Avance de acreditación", pct(t.used, number(t.available) + number(t.used)), "Porcentaje"]
    ];
    const tickets = table("Boletos", ["Indicador", "Valor", "Unidad"], ticketRows, [40, 22, 18]);
    formatValues(tickets, ticketRows, 2, 1);
  }
  table("Cuatrimestres",
    ["Año", "Periodo", "Alumnos", "Activos", "Egresados", "En cobranza",
      "Liquidados", "% liquidados", "Con adeudo", "% con adeudo", "Saldo pendiente"],
    periodMetrics.map(p => [number(p.year_name), p.period_name, number(p.total_students),
      number(p.active_students), number(p.graduated_students), number(p.billing_students),
      number(p.paid), pct(p.paid, p.billing_students), number(p.arrears),
      pct(p.arrears, p.billing_students), number(p.total_balance)]),
    [12, 28, 14, 14, 14, 16, 14, 16, 14, 16, 20],
    { 3: integer, 4: integer, 5: integer, 6: integer, 7: integer, 8: percent,
      9: integer, 10: percent, 11: currency });

  const alerts = [];
  if (number(metrics.total_students) > number(metrics.billing_students)) {
    alerts.push(["Alumnos fuera de cobranza", number(metrics.total_students) - number(metrics.billing_students), "", "Revisar expedientes y paquetes."]);
  }
  if (number(metrics.arrears) > 0) {
    alerts.push(["Alumnos con adeudo", number(metrics.arrears), number(metrics.total_balance), "Saldo pendiente."]);
  }
  if (ticketMetrics && number(ticketMetrics.available) > 0) {
    alerts.push(["Boletos disponibles", number(ticketMetrics.available), "", "Pendientes de acreditación."]);
  }
  if (!alerts.length) alerts.push(["Sin pendientes detectados", 0, "", ""]);
  table("Alertas", ["Alerta", "Cantidad", "Saldo (MXN)", "Observación"], alerts,
    [35, 16, 20, 46], { 2: integer, 3: currency });

  const buffer = await workbook.xlsx.writeBuffer();
  const fileName = "Dashboard_ITCC_" + dayjs().format("YYYY-MM-DD_HHmm") + ".xlsx";
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="' + fileName + '"');
  return res.send(Buffer.from(buffer));
}

app.get(["/", "/dashboard.xlsx"], requireAuth,
  requireRole("ADMIN", "CAJERO"),
  requirePermission("view_dashboard"),
  requirePermission("view_financial_indicators"),
  requirePermission("view_graduation_statistics"),
  async (req, res) => {

    try {

      const filters = {
        campus_id: req.query.campus_id || "",
        period_id: req.query.period_id || "",
        year_id: req.query.year_id || "",
        status: ["ACTIVE", "GRADUATED", "ALL"].includes(req.query.status)
          ? req.query.status : ""
      };

      const user = req.session.user;
      const exportExcel = req.path.toLowerCase().replace(/\/$/, "") === "/dashboard.xlsx";
      const canExportDashboard = hasPermission(user, "export_reports_excel");
      if (exportExcel && !canExportDashboard) {
        return res.status(403).send("No tienes autorización para descargar este reporte.");
      }
      const includeStudentDetail = exportExcel && canExportDashboard &&
        hasPermission(user, "view_students") &&
        (hasPermission(user, "view_payments") || hasPermission(user, "view_payment_history"));
      const cats = await academicHistoryCatalogs(user);
      const currentTerm = resolveDashboardTerm(cats);
      // Una visita sin filtros académicos abre el cuatrimestre vigente.
      // Un envío explícito permite elegir otro periodo o "Todos" sin
      // que el periodo vigente se imponga nuevamente.
      const explicitAcademicFilter = req.query.dashboard_filter === "1" ||
        Object.prototype.hasOwnProperty.call(req.query, "period_id") ||
        Object.prototype.hasOwnProperty.call(req.query, "year_id");
      if (!explicitAcademicFilter && currentTerm.available) {
        filters.period_id = currentTerm.period_id;
        filters.year_id = currentTerm.year_id;
      }
      if (!explicitAcademicFilter && !currentTerm.available) {
        if (exportExcel) {
          return res.status(400).send("Selecciona un año y periodo en el Dashboard antes de descargar.");
        }
        // Si falta el catálogo vigente, no sumar otros periodos como si
        // fueran el vigente. El usuario puede seleccionar filtros manuales.
        const body = await new Promise((resolve, reject) => {
          res.render("dashboard", {
            ...cats, filters, currentTerm, dashboardNeedsPeriod: true, canExportDashboard
          }, (err, html) => err ? reject(err) : resolve(html));
        });
        return render(req, res, "layout", {
          title: "Dashboard", active: "dashboard", body
        });
      }
      const isCurrentTerm = currentTerm.available &&
        String(filters.period_id) === currentTerm.period_id &&
        String(filters.year_id) === currentTerm.year_id;
      const dashboardStatus = filters.status || (isCurrentTerm ? "ACTIVE" : "ALL");

      const { where, params } =
        studentQueryWhere({ ...filters, status: dashboardStatus }, user);
      const historyScope = studentQueryWhere({ ...filters, status: "ALL" }, user);
      const historyResult = await q(`
        SELECT COUNT(*) FILTER (WHERE COALESCE(s.status, 'ACTIVE') = 'ACTIVE')::int AS active,
               COUNT(*) FILTER (WHERE COALESCE(s.status, 'ACTIVE') = 'GRADUATED')::int AS graduated
        FROM students s
        ${historyScope.where}
      `, historyScope.params);
      const historyCounts = historyResult.rows[0];

      const extraScope =
        user.role === "CAJERO" &&
        !(user.campuses || []).length
          ? "AND FALSE"
          : "";
const result = await q(`

  WITH student_data AS (

    SELECT

      s.id,
      s.campus_id,
      COALESCE(s.status, 'ACTIVE') AS student_status,

      COALESCE(c.name, 'Sin campus asignado')
        AS campus_name,

      (
        COALESCE(s.billing_active, false)
        AND COALESCE(s.graduation_active, true)
        AND COALESCE(s.graduation_status, 'ACTIVE')
          <> 'REFUNDED'
        AND p.id IS NOT NULL
      ) AS in_billing,

      GREATEST(
        0,
        COALESCE(
          s.contracted_package_price,
          p.cost,
          0
        ) - COALESCE(s.discount_amount, 0)
      ) AS total_due,

      COALESCE(pay.total_paid, 0) AS total_paid
      ${includeStudentDetail ? `,
        s.full_name,
        sh.name AS shift_name,
        gp.name AS period_name,
        gy.year AS grad_year,
        p.name AS package_name,
        COALESCE(s.graduation_status, 'ACTIVE') AS graduation_status,
        CASE WHEN p.id IS NOT NULL OR s.contracted_package_price IS NOT NULL
          THEN COALESCE(s.contracted_package_price, p.cost, 0)
          ELSE NULL END AS package_cost,
        COALESCE(s.discount_amount, 0) AS discount_amount,
        COALESCE(pay.payment_count, 0)::int AS payment_count
      ` : ""}

    FROM students s

    LEFT JOIN campuses c
      ON c.id = s.campus_id

    LEFT JOIN packages p
      ON p.id = s.package_id
    ${includeStudentDetail ? `
      LEFT JOIN shifts sh ON sh.id = s.shift_id
      LEFT JOIN graduation_periods gp ON gp.id = s.period_id
      LEFT JOIN graduation_years gy ON gy.id = s.year_id
    ` : ""}

    LEFT JOIN (

      SELECT
        student_id,
        SUM(amount) AS total_paid
        ${includeStudentDetail ? ", COUNT(*)::int AS payment_count" : ""}

      FROM payments

      WHERE status = 'CONFIRMED'

      GROUP BY student_id

    ) pay ON pay.student_id = s.id

    ${where}
    ${extraScope}

  )

  SELECT

    GROUPING(campus_id)::int AS is_total,

    campus_id,
    campus_name,

    COUNT(*)::int AS total_students,
    COUNT(*) FILTER (WHERE student_status = 'ACTIVE')::int AS active_students,
    COUNT(*) FILTER (WHERE student_status = 'GRADUATED')::int AS graduated_students,

    COUNT(*) FILTER (
      WHERE in_billing
    )::int AS billing_students,

    COUNT(*) FILTER (
      WHERE in_billing
        AND total_paid >= total_due
    )::int AS paid,

    COUNT(*) FILTER (
      WHERE in_billing
        AND total_paid < total_due
    )::int AS arrears,

    COALESCE(
      SUM(total_due) FILTER (
        WHERE in_billing
      ), 0
    ) AS total_contracted,

    COALESCE(
      SUM(total_paid) FILTER (
        WHERE in_billing
      ), 0
    ) AS total_collected,

    COALESCE(
      SUM(
        LEAST(
          total_due,
          GREATEST(0, total_paid)
        )
      ) FILTER (
        WHERE in_billing
      ), 0
    ) AS total_applied,

    COALESCE(
      SUM(
        GREATEST(0, total_due - total_paid)
      ) FILTER (
        WHERE in_billing
      ), 0
    ) AS total_balance
    ${includeStudentDetail ? `,
      CASE WHEN GROUPING(campus_id) = 1 THEN (
        SELECT COALESCE(jsonb_agg(
          to_jsonb(d) || jsonb_build_object(
            'balance', CASE WHEN d.in_billing THEN GREATEST(0, d.total_due - d.total_paid) ELSE NULL END,
            'settled', d.in_billing AND d.total_paid >= d.total_due
          )
          ORDER BY d.campus_name, d.full_name, d.id
        ), '[]'::jsonb)
        FROM student_data d
      ) ELSE NULL END AS student_detail
    ` : ""}

  FROM student_data

  GROUP BY GROUPING SETS (
    (),
    (campus_id, campus_name)
  )

  ORDER BY is_total DESC, campus_name ASC

`, params);

const metrics = result.rows.find(
  row => Number(row.is_total) === 1
);

const campusMetrics = result.rows.filter(
  row => Number(row.is_total) === 0
);

let financial = null;

if (user.role === "ADMIN") {

  const financialResult = await q(`

    WITH selected_students AS (

      SELECT id
      FROM students
      WHERE
        ($1::int IS NULL OR period_id = $1)
        AND ($2::int IS NULL OR year_id = $2)
        AND ($3::int IS NULL OR campus_id = $3)

    ),

    amounts AS (

      SELECT

        COALESCE((
          SELECT SUM(amount)
          FROM payments
          WHERE status = 'CONFIRMED'
          AND student_id IN (
            SELECT id FROM selected_students
          )
        ), 0) AS package_income,

        COALESCE((
          SELECT SUM(total_amount)
          FROM extra_ticket_sales
          WHERE payment_status = 'PAID'
          AND student_id IN (
            SELECT id FROM selected_students
          )
        ), 0) AS extra_income,

        COALESCE((
          SELECT SUM(amount)
          FROM graduation_refunds
          WHERE student_id IN (
            SELECT id FROM selected_students
          )
        ), 0) AS refunds,

        CASE WHEN $3::int IS NULL THEN

          COALESCE((
            SELECT SUM(amount)
            FROM expenses
            WHERE
              ($1::int IS NULL OR period_id = $1)
              AND ($2::int IS NULL OR year_id = $2)
          ), 0)

        ELSE NULL END AS expenses

    )

    SELECT
      *,
      package_income + extra_income
        AS gross_income,

      package_income + extra_income - refunds
        AS net_income,

      package_income + extra_income
        - refunds - expenses
        AS operating_balance

    FROM amounts

  `, [
    filters.period_id || null,
    filters.year_id || null,
    filters.campus_id || null
  ]);

financial = financialResult.rows[0];

}

let ticketMetrics = null;

if (user.role === "ADMIN") {

  const ticketResult = await q(`

    SELECT

      COUNT(*)::int AS total,

      COUNT(*) FILTER (
        WHERE gt.status = 'AVAILABLE'
      )::int AS available,

      COUNT(*) FILTER (
        WHERE gt.status = 'USED'
      )::int AS used,

      COUNT(*) FILTER (
        WHERE gt.status = 'CANCELLED'
      )::int AS cancelled,

      COUNT(*) FILTER (
        WHERE gt.ticket_type = 'INCLUDED'
      )::int AS included,

      COUNT(*) FILTER (
        WHERE gt.ticket_type = 'EXTRA'
      )::int AS extra,

      COUNT(DISTINCT gt.student_id)::int
        AS students_with_tickets

    FROM graduation_tickets gt

    JOIN students s
      ON s.id = gt.student_id

    WHERE
      ($1::int IS NULL OR s.period_id = $1)
      AND ($2::int IS NULL OR s.year_id = $2)
      AND ($3::int IS NULL OR s.campus_id = $3)

  `, [

    filters.period_id || null,
    filters.year_id || null,
    filters.campus_id || null

  ]);

ticketMetrics = ticketResult.rows[0];

}

const periodScope = studentQueryWhere(
  { ...filters, period_id: "", status: filters.status || "ALL" },
  user
);

const periodResult = await q(`

  WITH period_data AS (

    SELECT

      gp.id AS period_id,
      gp.name AS period_name,
      gy.id AS year_id,
      gy.year AS year_name,
      COALESCE(s.status, 'ACTIVE') AS student_status,

      (
        COALESCE(s.billing_active, false)
        AND COALESCE(s.graduation_active, true)
        AND COALESCE(s.graduation_status, 'ACTIVE')
          <> 'REFUNDED'
        AND p.id IS NOT NULL
      ) AS in_billing,

      GREATEST(
        0,
        COALESCE(
          s.contracted_package_price,
          p.cost,
          0
        ) - COALESCE(s.discount_amount, 0)
      ) AS total_due,

      COALESCE(pay.total_paid, 0) AS total_paid

    FROM students s

    JOIN graduation_periods gp
      ON gp.id = s.period_id

    JOIN graduation_years gy
      ON gy.id = s.year_id

    LEFT JOIN packages p
      ON p.id = s.package_id

    LEFT JOIN (

      SELECT
        student_id,
        SUM(amount) AS total_paid

      FROM payments

      WHERE status = 'CONFIRMED'

      GROUP BY student_id

    ) pay ON pay.student_id = s.id

    ${periodScope.where}
    ${extraScope}

  )

  SELECT

    period_id,
    period_name,
    year_id,
    year_name,

    COUNT(*)::int AS total_students,
    COUNT(*) FILTER (WHERE student_status = 'ACTIVE')::int AS active_students,
    COUNT(*) FILTER (WHERE student_status = 'GRADUATED')::int AS graduated_students,

    COUNT(*) FILTER (
      WHERE in_billing
    )::int AS billing_students,

    COUNT(*) FILTER (
      WHERE in_billing
        AND total_paid >= total_due
    )::int AS paid,

    COUNT(*) FILTER (
      WHERE in_billing
        AND total_paid < total_due
    )::int AS arrears,

    COALESCE(
      SUM(
        GREATEST(0, total_due - total_paid)
      ) FILTER (
        WHERE in_billing
      ), 0
    ) AS total_balance

  FROM period_data

  GROUP BY period_id, period_name, year_id, year_name

  ORDER BY year_name DESC, period_id ASC

`, periodScope.params);

const periodMetrics = periodResult.rows;

      const campuses = user.role === "CAJERO"
        ? cats.campuses.filter(c =>
            (user.campuses || [])
              .map(Number)
              .includes(Number(c.id))
          )
        : cats.campuses;

      const dashboardData = {
        ...cats,
        campuses,
        filters,
        dashboardStatus,
        currentTerm,
        isCurrentTerm,
        dashboardNeedsPeriod: false,
        canExportDashboard,
        historyCounts,
        metrics,
        campusMetrics,
        financial,
        ticketMetrics,
        periodMetrics,
        studentDetail: includeStudentDetail ? metrics.student_detail : null
      };
      if (exportExcel) return await writeDashboardExcel(req, res, dashboardData);

      const body = await new Promise((resolve, reject) => {

res.render("dashboard", dashboardData, (err, html) => {

          err ? reject(err) : resolve(html);

        });

      });

      render(req, res, "layout", {

        title: "Dashboard",
        active: "dashboard",
        body

      });

    } catch (err) {

      console.error("Error en Dashboard:", err);

      res.status(500).send(
        "No fue posible consultar el Dashboard."
      );

    }

  }
);
app.get("/reports/packages", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("view_package_reports"), requirePermission("view_package_amounts"), async (req, res) => {
  try {

    const filters = {
      campus_id: req.query.campus_id || "",
      period_id: req.query.period_id || "",
      year_id: req.query.year_id || ""
    };

    const params = [];

const conditions = [
  `COALESCE(s.billing_active, false) = true`,
  `COALESCE(s.status, 'ACTIVE') = 'ACTIVE'`
]

    if (req.session.user.role !== "ADMIN") {
      params.push((req.session.user.campuses || []).map(Number));
      conditions.push(`s.campus_id = ANY($${params.length}::int[])`);
    }
    if (filters.campus_id) {
      params.push(filters.campus_id);

      conditions.push(
        `s.campus_id = $${params.length}`
      );
    }

    if (filters.period_id) {
      params.push(filters.period_id);

      conditions.push(
        `s.period_id = $${params.length}`
      );
    }

    if (filters.year_id) {
      params.push(filters.year_id);

      conditions.push(
        `s.year_id = $${params.length}`
      );
    }

    const where = `
      WHERE ${conditions.join(" AND ")}
    `;


    // ==========================================
    // RESUMEN POR CAMPUS Y PAQUETE
    // ==========================================

    const detailResult = await q(
      `
      SELECT
        c.id AS campus_id,
        c.name AS campus_name,

        p.id AS package_id,
        p.name AS package_name,

        COUNT(s.id)::int AS total_students,

        SUM(
          GREATEST(
            0,
            COALESCE(p.cost, 0)
            - COALESCE(s.discount_amount, 0)
          )
        )::numeric AS total_contracted,

        SUM(
          COALESCE(pay.total_paid, 0)
        )::numeric AS total_paid,

        SUM(
          GREATEST(
            0,
            COALESCE(p.cost, 0)
            - COALESCE(s.discount_amount, 0)
            - COALESCE(pay.total_paid, 0)
          )
        )::numeric AS total_balance,

        COUNT(*) FILTER (
          WHERE
            GREATEST(
              0,
              COALESCE(p.cost, 0)
              - COALESCE(s.discount_amount, 0)
              - COALESCE(pay.total_paid, 0)
            ) <= 0
        )::int AS paid_students,

        COUNT(*) FILTER (
          WHERE
            GREATEST(
              0,
              COALESCE(p.cost, 0)
              - COALESCE(s.discount_amount, 0)
              - COALESCE(pay.total_paid, 0)
            ) > 0
        )::int AS students_with_balance

      FROM students s

      LEFT JOIN campuses c
        ON c.id = s.campus_id

      LEFT JOIN packages p
        ON p.id = s.package_id

      LEFT JOIN (
        SELECT
          student_id,
          COALESCE(SUM(amount), 0) AS total_paid
        FROM payments
        WHERE status = 'CONFIRMED'
        GROUP BY student_id
      ) pay
        ON pay.student_id = s.id

      ${where}

      GROUP BY
        c.id,
        c.name,
        p.id,
        p.name

      ORDER BY
        c.name ASC,
        p.name ASC
      `,
      params
    );


    // ==========================================
    // DETALLE DE ALUMNOS
    // ==========================================

    const studentsResult = await q(
      `
      SELECT
        s.id,
        s.full_name,
        s.phone_e164,
        s.grade,
        s."group",

        c.name AS campus_name,

        sh.name AS shift_name,

        gp.name AS period_name,

        gy.year AS grad_year,

        p.name AS package_name,

        COALESCE(p.cost, 0)::numeric AS package_cost,

        COALESCE(
          s.discount_amount,
          0
        )::numeric AS discount_amount,

        COALESCE(
          pay.total_paid,
          0
        )::numeric AS total_paid,

        GREATEST(
          0,
          COALESCE(p.cost, 0)
          - COALESCE(s.discount_amount, 0)
          - COALESCE(pay.total_paid, 0)
        )::numeric AS balance

      FROM students s

      LEFT JOIN campuses c
        ON c.id = s.campus_id

      LEFT JOIN shifts sh
        ON sh.id = s.shift_id

      LEFT JOIN graduation_periods gp
        ON gp.id = s.period_id

      LEFT JOIN graduation_years gy
        ON gy.id = s.year_id

      LEFT JOIN packages p
        ON p.id = s.package_id

      LEFT JOIN (
        SELECT
          student_id,
          COALESCE(SUM(amount), 0) AS total_paid
        FROM payments
        WHERE status = 'CONFIRMED'
        GROUP BY student_id
      ) pay
        ON pay.student_id = s.id

      ${where}

      ORDER BY
        c.name ASC,
        p.name ASC,
        s.full_name ASC
      `,
      params
    );


    // ==========================================
    // TOTALES GENERALES
    // ==========================================

    const totalsResult = await q(
      `
      SELECT
        COUNT(*)::int AS total_students,

        SUM(
          GREATEST(
            0,
            COALESCE(p.cost, 0)
            - COALESCE(s.discount_amount, 0)
          )
        )::numeric AS total_contracted,

        SUM(
          COALESCE(pay.total_paid, 0)
        )::numeric AS total_paid,

        SUM(
          GREATEST(
            0,
            COALESCE(p.cost, 0)
            - COALESCE(s.discount_amount, 0)
            - COALESCE(pay.total_paid, 0)
          )
        )::numeric AS total_balance,

        COUNT(*) FILTER (
          WHERE
            GREATEST(
              0,
              COALESCE(p.cost, 0)
              - COALESCE(s.discount_amount, 0)
              - COALESCE(pay.total_paid, 0)
            ) <= 0
        )::int AS paid_students,

        COUNT(*) FILTER (
          WHERE
            GREATEST(
              0,
              COALESCE(p.cost, 0)
              - COALESCE(s.discount_amount, 0)
              - COALESCE(pay.total_paid, 0)
            ) > 0
        )::int AS students_with_balance

      FROM students s

      LEFT JOIN packages p
        ON p.id = s.package_id

      LEFT JOIN (
        SELECT
          student_id,
          COALESCE(SUM(amount), 0) AS total_paid
        FROM payments
        WHERE status = 'CONFIRMED'
        GROUP BY student_id
      ) pay
        ON pay.student_id = s.id

      ${where}
      `,
      params
    );


    // ==========================================
    // CATÁLOGOS
    // ==========================================

    const campusesResult = await q(`
      SELECT
        id,
        name
      FROM campuses
      ORDER BY name ASC
    `);

    const periodsResult = await q(`
      SELECT
        id,
        name
      FROM graduation_periods
      ORDER BY id ASC
    `);

    const yearsResult = await q(`
      SELECT
        id,
        year
      FROM graduation_years
      ORDER BY year DESC
    `);


    // ==========================================
    // PREPARAR DETALLE PARA LA VISTA
    // ==========================================

    const studentsDetail =
      studentsResult.rows.map(student => ({
        ...student,

        package_cost:
          Number(student.package_cost || 0),

        discount_amount:
          Number(student.discount_amount || 0),

        total_paid:
          Number(student.total_paid || 0),

        balance:
          Number(student.balance || 0),

        payment_status:
          Number(student.balance || 0) <= 0
            ? "PAGADO"
            : "CON SALDO"
      }));


    const totals = {
      total_students:
        totalsResult.rows[0]?.total_students || 0,

      total_contracted:
        Number(
          totalsResult.rows[0]?.total_contracted || 0
        ),

      total_paid:
        Number(
          totalsResult.rows[0]?.total_paid || 0
        ),

      total_balance:
        Number(
          totalsResult.rows[0]?.total_balance || 0
        ),

      paid_students:
        totalsResult.rows[0]?.paid_students || 0,

      students_with_balance:
        totalsResult.rows[0]?.students_with_balance || 0
    };


    // ==========================================
    // RENDER
    // ==========================================

    const body = await new Promise(
      (resolve, reject) => {

        res.render(
          "report_packages",
          {
            rows: detailResult.rows,

            studentsDetail,

            totals,

            totalStudents:
              totals.total_students,

            campuses:
              campusesResult.rows.filter(c => req.session.user.role === "ADMIN" || (req.session.user.campuses || []).map(Number).includes(Number(c.id))),

            periods:
              periodsResult.rows,

            years:
              yearsResult.rows,

            filters
          },

          (err, html) => {

            if (err) {
              return reject(err);
            }

            resolve(html);
          }
        );

      }
    );


    render(
      req,
      res,
      "layout",
      {
        title: "Reporte de paquetes",
       active: "report_packages",
        body
      }
    );

  } catch (err) {

    console.error(
      "Error al generar reporte de paquetes:",
      err
    );

    res.status(500).send(
      "Error al generar reporte de paquetes"
    );
  }
});
// Students list
app.get("/reports/packages.xlsx", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("view_package_reports"), requirePermission("view_package_amounts"), requirePermission("export_package_reports"), async (req, res) => {
  try {

    const filters = {
      campus_id: req.query.campus_id || "",
      period_id: req.query.period_id || "",
      year_id: req.query.year_id || ""
    };

    const params = [];

    const conditions = [
      `COALESCE(s.billing_active, false) = true`
    ];

    if (req.session.user.role !== "ADMIN") {
      params.push((req.session.user.campuses || []).map(Number));
      conditions.push(`s.campus_id = ANY($${params.length}::int[])`);
    }
    if (filters.campus_id) {
      params.push(filters.campus_id);
      conditions.push(
        `s.campus_id = $${params.length}`
      );
    }

    if (filters.period_id) {
      params.push(filters.period_id);
      conditions.push(
        `s.period_id = $${params.length}`
      );
    }

    if (filters.year_id) {
      params.push(filters.year_id);
      conditions.push(
        `s.year_id = $${params.length}`
      );
    }

    const where = `
      WHERE ${conditions.join(" AND ")}
    `;

    const summaryResult = await q(
      `
      SELECT
        c.name AS campus_name,
        p.name AS package_name,
        COUNT(s.id)::int AS total_students,

        COUNT(*) FILTER (
          WHERE
            GREATEST(
              0,
              COALESCE(p.cost, 0)
              - COALESCE(s.discount_amount, 0)
              - COALESCE(pay.total_paid, 0)
            ) <= 0
        )::int AS paid_students,

        COUNT(*) FILTER (
          WHERE
            GREATEST(
              0,
              COALESCE(p.cost, 0)
              - COALESCE(s.discount_amount, 0)
              - COALESCE(pay.total_paid, 0)
            ) > 0
        )::int AS students_with_balance,

        SUM(
          COALESCE(pay.total_paid, 0)
        )::numeric AS total_paid,

        SUM(
          GREATEST(
            0,
            COALESCE(p.cost, 0)
            - COALESCE(s.discount_amount, 0)
            - COALESCE(pay.total_paid, 0)
          )
        )::numeric AS total_balance

      FROM students s

      LEFT JOIN campuses c
        ON c.id = s.campus_id

      LEFT JOIN packages p
        ON p.id = s.package_id

      LEFT JOIN (
        SELECT
          student_id,
          COALESCE(SUM(amount), 0) AS total_paid
        FROM payments
        WHERE status = 'CONFIRMED'
        GROUP BY student_id
      ) pay
        ON pay.student_id = s.id

      ${where}

      GROUP BY
        c.name,
        p.name

      ORDER BY
        c.name ASC,
        p.name ASC
      `,
      params
    );

    const detailResult = await q(
      `
      SELECT
        s.full_name,
        s.phone_e164,
        s.grade,
        s."group",

        c.name AS campus_name,
        sh.name AS shift_name,
        gp.name AS period_name,
        gy.year AS grad_year,
        p.name AS package_name,

        COALESCE(p.cost, 0)::numeric AS package_cost,
        COALESCE(s.discount_amount, 0)::numeric AS discount_amount,
        COALESCE(pay.total_paid, 0)::numeric AS total_paid,

        GREATEST(
          0,
          COALESCE(p.cost, 0)
          - COALESCE(s.discount_amount, 0)
          - COALESCE(pay.total_paid, 0)
        )::numeric AS balance

      FROM students s

      LEFT JOIN campuses c
        ON c.id = s.campus_id

      LEFT JOIN shifts sh
        ON sh.id = s.shift_id

      LEFT JOIN graduation_periods gp
        ON gp.id = s.period_id

      LEFT JOIN graduation_years gy
        ON gy.id = s.year_id

      LEFT JOIN packages p
        ON p.id = s.package_id

      LEFT JOIN (
        SELECT
          student_id,
          COALESCE(SUM(amount), 0) AS total_paid
        FROM payments
        WHERE status = 'CONFIRMED'
        GROUP BY student_id
      ) pay
        ON pay.student_id = s.id

      ${where}

      ORDER BY
        c.name ASC,
        p.name ASC,
        s.full_name ASC
      `,
      params
    );

    const workbook = new ExcelJS.Workbook();

    workbook.creator = "GIA - ITCC";
    workbook.created = new Date();

    const summarySheet =
      workbook.addWorksheet("Resumen");

    summarySheet.columns = [
      { header: "Campus", key: "campus", width: 28 },
      { header: "Paquete", key: "package", width: 24 },
      { header: "Alumnos", key: "students", width: 14 },
      { header: "Pagados", key: "paid", width: 14 },
      { header: "Con saldo", key: "balance_students", width: 14 },
      { header: "Total pagado", key: "total_paid", width: 18 },
      { header: "Saldo pendiente", key: "total_balance", width: 18 }
    ];

    summaryResult.rows.forEach(row => {
      summarySheet.addRow({
        campus: row.campus_name || "Sin campus",
        package: row.package_name || "Sin paquete",
        students: Number(row.total_students || 0),
        paid: Number(row.paid_students || 0),
        balance_students: Number(row.students_with_balance || 0),
        total_paid: Number(row.total_paid || 0),
        total_balance: Number(row.total_balance || 0)
      });
    });

    summarySheet.getRow(1).font = {
      bold: true
    };

    summarySheet.getColumn("total_paid").numFmt =
      '$#,##0.00';

    summarySheet.getColumn("total_balance").numFmt =
      '$#,##0.00';

    const detailSheet =
      workbook.addWorksheet("Detalle de alumnos");

    detailSheet.columns = [
      { header: "Alumno", key: "student", width: 35 },
      { header: "Teléfono", key: "phone", width: 18 },
      { header: "Campus", key: "campus", width: 25 },
      { header: "Turno", key: "shift", width: 18 },
      { header: "Grado", key: "grade", width: 12 },
      { header: "Grupo", key: "group", width: 12 },
      { header: "Periodo", key: "period", width: 22 },
      { header: "Año", key: "year", width: 12 },
      { header: "Paquete", key: "package", width: 22 },
      { header: "Costo", key: "cost", width: 16 },
      { header: "Descuento", key: "discount", width: 16 },
      { header: "Pagado", key: "paid", width: 16 },
      { header: "Saldo", key: "balance", width: 16 },
      { header: "Estado", key: "status", width: 16 }
    ];

    detailResult.rows.forEach(student => {

      const balance =
        Number(student.balance || 0);

      detailSheet.addRow({
        student: student.full_name || "",
        phone: student.phone_e164 || "",
        campus: student.campus_name || "",
        shift: student.shift_name || "",
        grade: student.grade || "",
        group: student.group || "",
        period: student.period_name || "",
        year: student.grad_year || "",
        package: student.package_name || "",
        cost: Number(student.package_cost || 0),
        discount: Number(student.discount_amount || 0),
        paid: Number(student.total_paid || 0),
        balance,
        status:
          balance <= 0
            ? "PAGADO"
            : "CON SALDO"
      });

    });

    detailSheet.getRow(1).font = {
      bold: true
    };

    ["cost", "discount", "paid", "balance"]
      .forEach(column => {

        detailSheet
          .getColumn(column)
          .numFmt = '$#,##0.00';

      });

    const fileName =
      `reporte_paquetes_${dayjs().format("YYYY-MM-DD_HHmm")}.xlsx`;

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );

    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${fileName}"`
    );

    await workbook.xlsx.write(res);

    res.end();

  } catch (err) {

    console.error(
      "Error al generar Excel de paquetes:",
      err
    );

    res.status(500).send(
      "Error al generar Excel del reporte"
    );
  }
});

app.get("/students", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("view_students"), requirePermission("view_payments"), async (req,res) => {

  const listUser = req.session.user;

  const listPermissions =
    listUser.permissions || {};

  if (
    listUser.role !== "ADMIN" &&
    listPermissions.view_students !== true &&
    listPermissions.create_students !== true
  ) {

    return res.status(403).send(
      "No tienes permiso para consultar alumnos."
    );

  }

  if (
    listUser.role === "CAJERO" &&
    !(listUser.campuses || []).length
  ) {

    return res.status(403).send(
      "No tienes campus asignados."
    );

  }

const filters = {
  campus_id: req.query.campus_id || "",
  shift_id: req.query.shift_id || "",
  period_id: req.query.period_id || "",
  year_id: req.query.year_id || "",
  career_id: req.query.career_id || "",
  grade: req.query.grade || "",
  group: req.query.group || "",
  package_id: req.query.package_id || "",
  status: req.query.status || "",
  refund_status: req.query.refund_status || "",
  portal_status: req.query.portal_status || "",
  opening: ["WITH","WITHOUT","ELIGIBLE"].includes(req.query.opening)?req.query.opening:"",
  q: req.query.q || ""
};
  const cats = { ...(await catalogs()), ...(await academicHistoryCatalogs(listUser)) };
  const grades = await q(`
  SELECT DISTINCT grade
  FROM students
  WHERE grade IS NOT NULL AND grade <> ''
  ORDER BY grade
`);

const groups = await q(`
  SELECT DISTINCT "group" AS group
  FROM students
  WHERE "group" IS NOT NULL AND "group" <> ''
  ORDER BY "group"
`);
  const scope = studentQueryWhere(filters, req.session.user);
  const where = scope.where || "WHERE TRUE";
  const params = scope.params;
const queryParams = [...params];
const openingCondition=openingFilter(filters.opening);

let refundCondition = "";

if (filters.refund_status === "WITH_REFUND") {

  refundCondition = `
    AND EXISTS (
      SELECT 1
      FROM graduation_refunds gr
      WHERE gr.student_id = s.id
    )
  `;

}

if (filters.refund_status === "WITHOUT_REFUND") {

  refundCondition = `
    AND NOT EXISTS (
      SELECT 1
      FROM graduation_refunds gr
      WHERE gr.student_id = s.id
    )
  `;

}

let portalCondition = "";

if (filters.portal_status === "MISSING") {

  portalCondition = `
    AND COALESCE(s.billing_active, false) = true
    AND COALESCE(s.graduation_active, true) = true
    AND NULLIF(TRIM(COALESCE(s.phone_e164, '')), '') IS NULL
  `;

}

if (filters.portal_status === "READY") {

  portalCondition = `
    AND COALESCE(s.billing_active, false) = true
    AND COALESCE(s.graduation_active, true) = true
    AND NULLIF(TRIM(COALESCE(s.phone_e164, '')), '') IS NOT NULL
  `;

}

const s = await q(
    `
    SELECT s.*,
  c.name as campus_name,
  sh.name as shift_name,
  gp.name as period_name,
  gy.year as grad_year,
  p.name as package_name,

  COALESCE(refunds.total_refunded, 0)::numeric AS total_refunded,

  CASE
    WHEN COALESCE(refunds.total_refunded, 0) > 0
    THEN true
    ELSE false
  END AS has_refund,
      (GREATEST(0, p.cost - COALESCE(s.discount_amount,0)) - COALESCE(pay.total_paid,0))::numeric as balance
    FROM students s
    LEFT JOIN campuses c ON c.id = s.campus_id
    LEFT JOIN shifts sh ON sh.id = s.shift_id
    LEFT JOIN graduation_periods gp ON gp.id = s.period_id
    LEFT JOIN graduation_years gy ON gy.id = s.year_id
    LEFT JOIN packages p ON p.id = s.package_id
    
LEFT JOIN (
  SELECT student_id, COALESCE(SUM(amount),0) as total_paid
  FROM payments WHERE status='CONFIRMED'
  GROUP BY student_id
) pay ON pay.student_id = s.id

LEFT JOIN (
  SELECT
    student_id,
    COALESCE(SUM(amount), 0) AS total_refunded
  FROM graduation_refunds
  GROUP BY student_id
) refunds
  ON refunds.student_id = s.id

${where}
${refundCondition}
${portalCondition}
${openingCondition}
ORDER BY s.created_at DESC
LIMIT 500
    `,
    params
  );
const summaryResult = await q(
  `
  SELECT
    COUNT(*)::int AS total_filtered,

    COUNT(*) FILTER (
      WHERE COALESCE(s.billing_active, false) = true
    )::int AS total_billing_active,

    COUNT(*) FILTER (
      WHERE COALESCE(s.billing_active, false) = true
        AND COALESCE(s.graduation_active, true) = true
        AND NULLIF(TRIM(COALESCE(s.phone_e164, '')), '') IS NOT NULL
    )::int AS total_portal_ready,

    COUNT(*) FILTER (
      WHERE COALESCE(s.billing_active, false) = true
        AND COALESCE(s.graduation_active, true) = true
        AND NULLIF(TRIM(COALESCE(s.phone_e164, '')), '') IS NULL
    )::int AS total_missing_portal

  FROM students s
  LEFT JOIN campuses c ON c.id = s.campus_id
  LEFT JOIN shifts sh ON sh.id = s.shift_id
  LEFT JOIN graduation_periods gp ON gp.id = s.period_id
  LEFT JOIN graduation_years gy ON gy.id = s.year_id
  LEFT JOIN packages p ON p.id = s.package_id

${where}
${refundCondition}
${portalCondition}
${openingCondition}
`,
  queryParams
);

const totalFiltered =
  summaryResult.rows[0]?.total_filtered || 0;

const totalBillingActive =
  summaryResult.rows[0]?.total_billing_active || 0;
const totalPortalReady =
  summaryResult.rows[0]?.total_portal_ready || 0;

const totalMissingPortal =
  summaryResult.rows[0]?.total_missing_portal || 0;

const packageResult = await q(
  `
  SELECT
    s.package_id,
    COUNT(*)::int AS total

  FROM students s

  LEFT JOIN campuses c ON c.id = s.campus_id
  LEFT JOIN shifts sh ON sh.id = s.shift_id
  LEFT JOIN graduation_periods gp ON gp.id = s.period_id
  LEFT JOIN graduation_years gy ON gy.id = s.year_id
  LEFT JOIN packages p ON p.id = s.package_id

${where}
${refundCondition}
${portalCondition}
${openingCondition}

AND COALESCE(s.billing_active, false) = true

  GROUP BY s.package_id
  `,
  queryParams
);

const packageSummary = cats.packages.map(pkg => {

  const found = packageResult.rows.find(
    row => Number(row.package_id) === Number(pkg.id)
  );

  return {
    id: pkg.id,
    name: pkg.name,
    total: found ? Number(found.total) : 0
  };

});
  const annotatedStudents = await annotateStudents(s.rows);
  const body = await new Promise((resolve, reject) => {
res.render("students_list", {
  ...cats,
  filters,
  students: annotatedStudents,
  grades: grades.rows,
  groups: groups.rows,
  totalFiltered,
  totalBillingActive,
  totalPortalReady,
  totalMissingPortal,
  packageSummary,
  studentStatusCsrf: listUser.role === "ADMIN" ? cashCsrf(req) : ""
}, (err, html) => err ? reject(err) : resolve(html));
  });
  render(req,res,"layout", { title:"Alumnos", active:"students", body });
});
app.get("/test-whatsapp", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {
    await sendWhatsApp({
      toE164: "+5218995010005",
      body: "Prueba de WhatsApp desde graduacion-webapp. Si te llegó este mensaje, la conexión quedó correcta."
    });

    res.send("WhatsApp enviado correctamente.");
  } catch (err) {
    console.error("Error en prueba WhatsApp:", err);
    res.status(500).send("Error enviando WhatsApp.");
  }
});

app.get("/students/export", requireAuth, requireRole("ADMIN"), async (req,res) => {
 const cats = await catalogs();
  const body = `
    <div class="card">
      <div class="card-body">
        <h3>Generar reporte de alumnos</h3>
        <p>Selecciona las columnas que quieres descargar:</p>
        <br>
        <form method="GET" action="/students/export/download">
        <div class="row mb-3">

  <div class="col-md-4">
    <label>Campus</label>
    <select class="form-control" name="campus_id">
      <option value="">Todos</option>
      ${cats.campuses.map(c => `<option value="${c.id}">${c.name}</option>`).join("")}
    </select>
  </div>

  <div class="col-md-4">
    <label>Turno</label>
    <select class="form-control" name="shift_id">
      <option value="">Todos</option>
      ${cats.shifts.map(s => `<option value="${s.id}">${s.name}</option>`).join("")}
    </select>
  </div>

  <div class="col-md-4">
    <label>Periodo</label>
    <select class="form-control" name="period_id">
      <option value="">Todos</option>
      ${cats.periods.map(p => `<option value="${p.id}">${p.name}</option>`).join("")}
    </select>
  </div>

</div>

<div class="row mb-3">

  <div class="col-md-4">
    <label>Año</label>
    <select class="form-control" name="year_id">
      <option value="">Todos</option>
      ${cats.years.map(y => `<option value="${y.id}">${y.year}</option>`).join("")}
    </select>
  </div>

  <div class="col-md-4">
    <label>Carrera</label>
    <select class="form-control" name="career_id">
      <option value="">Todas</option>
      ${cats.careers.map(c => `<option value="${c.id}">${c.name}</option>`).join("")}
    </select>
  </div>

  <div class="col-md-2">
    <label>Grado</label>
    <input class="form-control" name="grade" placeholder="Ej. 1, 2, 3">
  </div>

  <div class="col-md-2">
    <label>Grupo</label>
    <input class="form-control" name="group" placeholder="Ej. A, B, C">
  </div>

</div>

<div class="col-md-4">
<label>Año</label>
<select class="form-control">
<option>Todos</option>
${cats.years.map(y => `<option>${y.year}</option>`).join("")}
</select>
</div>

</div>

        <form method="GET" action="/students">
          <div class="form-check">
            <input class="form-check-input" type="checkbox" checked>
            <label class="form-check-label">Nombre completo</label>
          </div>
          <div class="form-check">
            <input class="form-check-input" type="checkbox">
            <label class="form-check-label">Teléfono</label>
          </div>
       
      
          </div>
          <div class="form-check">
            <input class="form-check-input" type="checkbox">
            <label class="form-check-label">Paquete</label>
          </div>

          <hr>

          <h5>Formato de descarga</h5>

          <div class="form-check">
            <input class="form-check-input" type="radio" name="format" checked>
            <label class="form-check-label">Excel</label>
          </div>
          <div class="form-check">
            <input class="form-check-input" type="radio" name="format">
            <label class="form-check-label">PDF</label>
          </div>
          <div class="form-check">
            <input class="form-check-input" type="radio" name="format">
            <label class="form-check-label">Imagen</label>
          </div>

          <br>

          <button class="btn btn-primary" type="submit">Generar archivo</button>
        </form>
      </div>
    </div>
  `;

  render(req, res, "layout", {
    title: "Exportar alumnos",
    active: "students",
    body
});
});

app.get("/students/export/download", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {
    const students = await q(`
  SELECT 
    s.full_name,
    s.phone_e164,
    c.name AS campus,
    sh.name AS turno,
    gp.name AS periodo,
    gy.year AS anio,
    ca.name AS carrera,
    s.grade,
    s."group" AS grupo,
    p.name AS paquete,
COALESCE(p.cost, 0) AS total_paquete,
COALESCE(SUM(CASE WHEN pay.status = 'CONFIRMED' THEN pay.amount ELSE 0 END), 0) AS abonado,
COALESCE(p.cost, 0) - COALESCE(SUM(CASE WHEN pay.status = 'CONFIRMED' THEN pay.amount ELSE 0 END), 0) AS saldo_pendiente
  FROM students s
  LEFT JOIN campuses c ON c.id = s.campus_id
  LEFT JOIN shifts sh ON sh.id = s.shift_id
  LEFT JOIN graduation_periods gp ON gp.id = s.period_id
  LEFT JOIN graduation_years gy ON gy.id = s.year_id
  LEFT JOIN careers ca ON ca.id = s.career_id
  LEFT JOIN packages p ON p.id = s.package_id
  LEFT JOIN payments pay ON pay.student_id = s.id
  GROUP BY
    s.id,
    s.full_name,
    s.phone_e164,
    c.name,
    sh.name,
    gp.name,
    gy.year,
    ca.name,
    s.grade,
    s."group",
    p.name,
    p.cost
  ORDER BY s.full_name ASC
`);

    let csv = "Nombre,Telefono,Campus,Turno,Periodo,Anio,Carrera,Grado,Grupo,Paquete,Abonado,Saldo pendiente\n";

students.rows.forEach((s) => {
  csv += [
    s.full_name || "",
    s.phone_e164 || "",
    s.campus || "",
    s.turno || "",
    s.periodo || "",
    s.anio || "",
    s.carrera || "",
    s.grade || "",
    s.grupo || "",
    s.paquete || "",
    s.abonado || 0,
    s.saldo_pendiente || 0
  ].join(",") + "\n";
});
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=alumnos.csv");
    return res.send(csv);

  } catch (err) {
    console.error(err);
    return res.status(500).send("Error al generar archivo");
  }
});
app.get("/students/check-duplicate", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("create_students"), async (req, res) => {
  try {
    const fullName = (req.query.full_name || "").trim();
    const phone = (req.query.phone_e164 || "").trim();

    if (!fullName && !phone) {
      return res.json({ exact: [], similar: [] });
    }

    const exactConditions = [];
    const exactParams = [];
    let i = 1;

    if (phone) {
      exactConditions.push(`phone_e164 = $${i++}`);
      exactParams.push(phone);
    }

    if (fullName) {
      exactConditions.push(`LOWER(full_name) = LOWER($${i++})`);
      exactParams.push(fullName);
    }

    let exact = { rows: [] };

    if (exactConditions.length) {
      exact = await q(
        `
        SELECT id, full_name, phone_e164
        FROM students
        WHERE (${exactConditions.join(" OR ")}) AND ($${exactParams.length + 1}::int[] IS NULL OR campus_id = ANY($${exactParams.length + 1}))
        ORDER BY created_at DESC
        LIMIT 5
        `,
        [...exactParams, req.session.user.role === "ADMIN" ? null : req.session.user.campuses || []]
      );
    }

    let similar = { rows: [] };

    if (fullName) {
      similar = await q(
        `
        SELECT id, full_name, phone_e164
        FROM students
        WHERE LOWER(full_name) LIKE LOWER($1) AND ($2::int[] IS NULL OR campus_id = ANY($2))
        ORDER BY created_at DESC
        LIMIT 5
        `,
        [`%${fullName}%`, req.session.user.role === "ADMIN" ? null : req.session.user.campuses || []]
      );
    }

    return res.json({
      exact: exact.rows,
      similar: similar.rows.filter(s => !exact.rows.some(e => e.id === s.id))
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ exact: [], similar: [], error: "Error revisando duplicados" });
  }
});
app.get("/students/check-duplicate-name", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("create_students"), async (req, res) => {
  try {
    const name = (req.query.name || "").trim().toLowerCase();

    if (name.length < 5) {
      return res.json({ matches: [] });
    }

    const words = name
      .split(/\s+/)
      .filter(Boolean);

    if (words.length < 2) {
      return res.json({ matches: [] });
    }

    const search = `%${words.join("%")}%`;

    const result = await q(
      `SELECT id, full_name, phone_e164
       FROM students
       WHERE LOWER(full_name) LIKE $1 AND ($2::int[] IS NULL OR campus_id = ANY($2))
       ORDER BY full_name ASC
       LIMIT 8`,
      [search, req.session.user.role === "ADMIN" ? null : req.session.user.campuses || []]
    );

    return res.json({ matches: result.rows });
  } catch (err) {
    console.error("Error buscando duplicados:", err);
    return res.json({ matches: [] });
  }
});
app.get("/students/new",
  requireAuth,
  requireRole("ADMIN","CAJERO"), requirePermission("assign_packages"), requirePermission("create_students"),
  async (req,res) => {
  const cats = await catalogs();
  if (req.session.user.role !== "ADMIN") cats.campuses = cats.campuses.filter(c => (req.session.user.campuses || []).map(Number).includes(Number(c.id)));
  const student = {
    campus_id: cats.campuses[0]?.id,
    shift_id: cats.shifts[0]?.id,
    period_id: cats.periods[0]?.id,
    year_id: cats.years[0]?.id,
    package_id: cats.packages[0]?.id,
    discount_amount: 0,
billing_active: false
  };
  // For cajeros: default campus to their first allowed
  if (req.session.user.role === "CAJERO" && req.session.user.campuses?.length) {
    student.campus_id = req.session.user.campuses[0];
  }
  const body = await new Promise((resolve, reject) => {
    res.render("student_form", { mode:"new", action:"/students/new", student, canSetDiscount:req.session.user.role==="ADMIN", ...cats }, (err, html) => err ? reject(err) : resolve(html));
  });
  render(req,res,"layout", { title:"Nuevo alumno", active:"students", body });
});

function randomPassword(len=10) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#";
  let out = "";
  for (let i=0;i<len;i++) out += chars[Math.floor(Math.random()*chars.length)];
  return out;
}

async function createStudentAccountAndSend(req, studentId) {
  const result=await financeTransaction(async c=>{
    const locked=(await c.query("SELECT id FROM students WHERE id=$1 FOR UPDATE",[studentId])).rows[0];
    if(!locked)throw new Error("Alumno no encontrado");
    const {student}=await getStudentTotals(studentId,c.query.bind(c));
    const parts=(student.full_name||"").toLowerCase().trim().split(/\s+/);
    const base=((parts[0]||"")+(parts[1]||"").substring(0,2)).replace(/[^a-z0-9]/g,"")||"alumno"+studentId;
    const temp=crypto.randomBytes(14).toString("base64url");
    const hash=await bcrypt.hash(temp,12);
    const existing=(await c.query("SELECT u.id,u.username FROM student_accounts sa JOIN users u ON u.id=sa.user_id AND u.role='STUDENT' WHERE sa.student_id=$1 FOR UPDATE OF u",[studentId])).rows[0];
    let username,userId;
    if(existing){
      if(req.session.user.role!=="ADMIN")throw new Error("Solo Administración General restablece cuentas existentes.");
      username=existing.username;userId=existing.id;
      await c.query("UPDATE users SET password_hash=$1,active=true,must_change_password=true,auth_version=auth_version+1 WHERE id=$2 AND role='STUDENT'",[hash,userId]);
    }else{
      for(let i=0;i<1000&&!userId;i++){
        username=base+(i?String(i):"");
        const row=(await c.query("INSERT INTO users(username,password_hash,role,must_change_password) VALUES($1,$2,'STUDENT',true) ON CONFLICT(username) DO NOTHING RETURNING id",[username,hash])).rows[0];
        if(row)userId=row.id;
      }
      if(!userId)throw new Error("No se pudo reservar cuenta del alumno.");
      await c.query("INSERT INTO student_accounts(student_id,user_id) VALUES($1,$2)",[studentId,userId]);
    }
    return {username,temp,student};
  });
  const {username,temp,student}=result;

const link = `${process.env.APP_BASE_URL}/portal/login`;

const phone = (student.phone_e164 || "").replace("+", "").trim();

const body = `Hola ${student.full_name}

Tu cuenta fue creada correctamente.

Portal:
${link}

Usuario: ${username}
Contraseña: ${temp}

Te recomendamos cambiar tu contraseña al ingresar.`;

const encodedMessage = encodeURIComponent(body);

const whatsappLink = phone
  ? `https://wa.me/${phone}?text=${encodedMessage}`
  : null;
await q(
  `INSERT INTO message_log(student_id,to_phone_e164,type,body,status) VALUES ($1,$2,$3,$4,$5)`,
  [studentId, student.phone_e164, "CREDENCIALES", "Se generó contraseña temporal individual. Por seguridad no se guarda la contraseña en la bitácora.", whatsappLink ? "PENDING_MANUAL" : "NO_PHONE"]
);

await audit(req, "SEND_CREDENTIALS", "STUDENT", studentId, { to: student.phone_e164 });
  return { whatsappLink };
}
app.get("/students/import", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const body = await new Promise((resolve, reject) => {
    res.render("import", {}, (err, html) => err ? reject(err) : resolve(html));
  });

  render(req,res,"layout", {
    title:"Importar Excel",
    active:"students",
    body
  });
});
app.post("/students/new",
  requireAuth,
  requireRole("ADMIN","CAJERO"), requirePermission("assign_packages"), requirePermission("create_students"),
  async (req,res) => {
  const b = req.body;
  if(req.session.user.role!=="ADMIN"&&(Number(b.discount_amount||0)!==0||String(b.discount_reason||"").trim())) return res.status(403).send("Solo Administración General puede autorizar descuentos.");
  const billingActive = b.billing_active === "1";
  if (billingActive && !hasPermission(req.session.user, "activate_billing")) return res.status(403).send("No autorizado para activar cobranza.");

  const duplicate = await q(
    `SELECT id, full_name
     FROM students
     WHERE LOWER(TRIM(full_name)) = LOWER(TRIM($1))
     LIMIT 1`,
    [b.full_name]
  );

  if (duplicate.rows[0]) {
    flash(req, "danger", "Ya existe un alumno registrado con ese nombre completo.");
    return res.redirect("/students/new");
  }

  if (req.session.user.role === "CAJERO") {
    const allowed = (req.session.user.campuses || []).includes(Number(b.campus_id));
    if (!allowed) {
      flash(req,"danger","No puedes registrar alumnos en ese campus.");
      return res.redirect("/students");
    }
  }

const ins = await q(
  `INSERT INTO students(
    full_name,
    phone_e164,
    campus_id,
    shift_id,
    period_id,
    year_id,
    career_id,
    grade,
    "group",
    package_id,
    discount_amount,
    discount_reason,
    status,
    billing_active
  )
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
  RETURNING id`,
  [
    b.full_name,
    b.phone_e164 && b.phone_e164.trim() ? b.phone_e164.trim() : "",
    Number(b.campus_id),
    Number(b.shift_id),
    Number(b.period_id),
    Number(b.year_id),
    b.career_id ? Number(b.career_id) : null,
    b.grade || "",
    b.group || "",
    Number(b.package_id),
    Number(b.discount_amount || 0),
    b.discount_reason || "",
"ACTIVE",
billingActive
  ]
);

  const studentId = ins.rows[0].id;

  await audit(req, "CREATE_STUDENT", "STUDENT", studentId, { full_name: b.full_name });

  const result = await createStudentAccountAndSend(req, studentId);

if (result?.whatsappLink) {
  return res.redirect(result.whatsappLink);
}
flash(req,"success","Alumno creado correctamente.");
return res.redirect(`/students/${studentId}`);
});
app.get("/students/graduation-groups/pdf", requireAuth, requireRole("ADMIN"), async (req,res) => {
  try {

    const keys = [
      "campus",
      "turno",
      "periodo",
      "anio",
      "carrera",
      "grado",
      "grupo"
    ];

    if (keys.some(key => typeof req.query[key] !== "string")) {
      return res.status(400).send(
        "Los datos del grupo no son válidos."
      );
    }

    const [
      campus,
      turno,
      periodo,
      anio,
      carrera,
      grado,
      grupo
    ] = keys.map(key => req.query[key]);

    // ==========================================
    // CONSULTAR ALUMNOS DEL GRUPO
    // ==========================================

    const r = await q(`
      SELECT
        s.full_name,
        s.phone_e164,
        s.grade,
        s."group",
        s.billing_active,

        c.name AS campus,
        sh.name AS turno,
        gp.name AS periodo,
        gy.year AS anio,
        ca.name AS carrera,
        pk.name AS paquete,

        COALESCE(
          s.contracted_package_price,
          pk.cost,
          0
        ) AS paquete_costo,

        COALESCE(
          pay.total_paid,
          0
        ) AS pagado,

        CASE
          WHEN s.billing_active IS TRUE THEN

            GREATEST(
              0,
              COALESCE(
                s.contracted_package_price,
                pk.cost,
                0
              )
              - COALESCE(s.discount_amount, 0)
              - COALESCE(pay.total_paid, 0)
            )

          ELSE 0

        END AS saldo

      FROM students s

      LEFT JOIN campuses c
        ON c.id = s.campus_id

      LEFT JOIN shifts sh
        ON sh.id = s.shift_id

      LEFT JOIN graduation_periods gp
        ON gp.id = s.period_id

      LEFT JOIN graduation_years gy
        ON gy.id = s.year_id

      LEFT JOIN careers ca
        ON ca.id = s.career_id

      LEFT JOIN packages pk
        ON pk.id = s.package_id

      LEFT JOIN (
        SELECT
          student_id,
          SUM(amount) AS total_paid

        FROM payments

        WHERE status = 'CONFIRMED'

        GROUP BY student_id

      ) pay
        ON pay.student_id = s.id

      WHERE COALESCE(s.status, 'ACTIVE') = 'ACTIVE'

        AND COALESCE(c.name, '') = $1
        AND COALESCE(sh.name, '') = $2
        AND COALESCE(gp.name, '') = $3
        AND COALESCE(gy.year::text, '') = $4
        AND COALESCE(ca.name, '') = $5
        AND COALESCE(s.grade::text, '') = $6
        AND COALESCE(s."group", '') = $7

      ORDER BY s.full_name ASC

    `, [
      campus,
      turno,
      periodo,
      anio,
      carrera,
      grado,
      grupo
    ]);

    // ==========================================
    // GENERAR PDF DE MANERA SEGURA
    // ==========================================

    const pdf = await new Promise((resolve, reject) => {

      const doc = new PDFDocument({
        margin: 30,
        size: "LETTER",
        layout: "landscape"
      });

      const chunks = [];

      doc.on("data", chunk => {
        chunks.push(chunk);
      });

      doc.once("error", reject);

      doc.once("end", () => {
        resolve(Buffer.concat(chunks));
      });

      // ========================================
      // COLUMNAS DEL REPORTE
      // ========================================

      const columns = [
        ["#", 30, 25],
        ["Alumno", 55, 190],
        ["Teléfono", 250, 90],
        ["Paquete", 345, 75],
        ["Cobranza", 425, 70],
        ["Pagado", 500, 70],
        ["Saldo", 575, 70],
        ["Estatus", 650, 100]
      ];

      let y;

      // ========================================
      // ENCABEZADO DE CADA PÁGINA
      // ========================================

      function printHeader(newPage = false) {

        if (newPage) {
          doc.addPage();
        }

        doc
          .font("Helvetica")
          .fontSize(18)
          .text("Lista de grupo", {
            align: "center"
          });

        doc.moveDown();

        doc.fontSize(10);

        doc.text(
          "Campus: " + campus +
          "     Turno: " + turno +
          "     Periodo: " + periodo +
          "     Año: " + anio
        );

        doc.text(
          "Carrera: " + carrera +
          "     Grado: " + grado +
          "     Grupo: " + grupo
        );

        doc.moveDown(1.5);

        y = doc.y;

        doc
          .fontSize(9)
          .font("Helvetica-Bold");

        columns.forEach(([label, x, width]) => {
          doc.text(label, x, y, { width });
        });

        y += 18;

        doc
          .font("Helvetica")
          .fontSize(8);

      }

      printHeader();

      // ========================================
      // GENERAR LISTADO DE ALUMNOS
      // ========================================

      r.rows.forEach((s, index) => {

        const cobranzaActiva =
          s.billing_active === true;

        const pagado = cobranzaActiva
          ? Number(s.pagado || 0)
          : 0;

        const saldo = cobranzaActiva
          ? Number(s.saldo || 0)
          : 0;

        let estatus = "Sin apertura";

        if (cobranzaActiva && saldo <= 0) {

          estatus = "Pagado";

        } else if (cobranzaActiva && pagado > 0) {

          estatus = "Abonando";

        } else if (cobranzaActiva) {

          estatus = "Sin pago";

        }

        const values = [

          String(index + 1),

          s.full_name || "",

          s.phone_e164 || "",

          s.paquete || "",

          cobranzaActiva
            ? "Activa"
            : "No activa",

          "$" + pagado.toFixed(2),

          "$" + saldo.toFixed(2),

          estatus

        ].map(String);

        // Altura automática para evitar textos encimados

        const rowHeight = Math.max(
          18,
          ...values.map((value, i) =>
            doc.heightOfString(value, {
              width: columns[i][2]
            }) + 5
          )
        );

        // Crear una nueva página cuando sea necesario

        if (y + rowHeight > doc.page.height - 30) {
          printHeader(true);
        }

        values.forEach((value, i) => {

          const [, x, width] = columns[i];

          doc.text(value, x, y, { width });

        });

        y += rowHeight;

      });

      doc.end();

    });

    // ==========================================
    // ENVIAR PDF TERMINADO
    // ==========================================

    res.setHeader(
      "Content-Type",
      "application/pdf"
    );

    res.setHeader(
      "Content-Disposition",
      'inline; filename="lista-grupo.pdf"'
    );

    return res.send(pdf);

  } catch (err) {

    console.error(
      "Error descargando lista de grupo:",
      err
    );

    if (res.headersSent) {
      return res.destroy();
    }

    return res.status(500).send(
      "No fue posible generar la lista del grupo. Intenta nuevamente."
    );

  }
});
// Historial administrativo: autorización actualizada y campus del alumno.
app.get(
  "/students/:id/payment-history.pdf",
  requireAuth,
  requireRole("ADMIN", "CAJERO"),
  requirePermission("download_payment_history"),
  requireStudentCampus,
  async (req, res) => {
    const studentId = Number(req.params.id);
    if (!Number.isSafeInteger(studentId) || studentId <= 0 || studentId > 2147483647) {
      return res.status(400).send("Alumno inválido.");
    }
    return renderPaymentHistoryPDF(req,res,studentId,staffIdentity(req.session.user));
  }
);
app.get("/students/graduation-groups", requireAuth, requireRole("ADMIN"), async (req,res) => {
 const cats = await catalogs();

const grades = await q(`
  SELECT DISTINCT grade
  FROM students
  WHERE grade IS NOT NULL AND TRIM(grade) <> ''
  ORDER BY grade
`);

const groupsList = await q(`
  SELECT DISTINCT "group"
  FROM students
  WHERE "group" IS NOT NULL AND TRIM("group") <> ''
  ORDER BY "group"
`);

const filters = {
  campus_id: req.query.campus_id || "",
  shift_id: req.query.shift_id || "",
  period_id: req.query.period_id || "",
  year_id: req.query.year_id || "",
  career_id: req.query.career_id || "",
  grade: req.query.grade || "",
  group: req.query.group || "",
  level: req.query.level || ""
};
  const where = [`COALESCE(s.status, 'ACTIVE') = 'ACTIVE'`];
const params = [];
let i = 1;

if (filters.campus_id) {
  where.push(`s.campus_id = $${i++}`);
  params.push(Number(filters.campus_id));
}

if (filters.shift_id) {
  where.push(`s.shift_id = $${i++}`);
  params.push(Number(filters.shift_id));
}

if (filters.period_id) {
  where.push(`s.period_id = $${i++}`);
  params.push(Number(filters.period_id));
}

if (filters.year_id) {
  where.push(`s.year_id = $${i++}`);
  params.push(Number(filters.year_id));
}

if (filters.career_id) {
  where.push(`s.career_id = $${i++}`);
  params.push(Number(filters.career_id));
}

if (filters.grade) {
  where.push(`s.grade = $${i++}`);
  params.push(filters.grade);
}

if (filters.group) {
  where.push(`s."group" = $${i++}`);
  params.push(filters.group);
}

if (filters.level === "bachillerato") {
  where.push(`ca.name IN ('BCU','BGMIX')`);
}

if (filters.level === "universidad") {
  where.push(`ca.name NOT IN ('BCU','BGMIX')`);
}

const whereSql = where.join(" AND ");

const summaryResult = await q(`
  SELECT
    COUNT(*)::int AS total_alumnos,
    COUNT(DISTINCT CONCAT(COALESCE(s.grade,''), '-', COALESCE(s."group",''), '-', COALESCE(ca.name,''), '-', COALESCE(sh.name,'')))::int AS total_grupos,
    SUM(CASE WHEN ca.name IN ('BCU','BGMIX') THEN 1 ELSE 0 END)::int AS bachillerato,
    SUM(CASE WHEN ca.name NOT IN ('BCU','BGMIX') THEN 1 ELSE 0 END)::int AS universidad
  FROM students s
  LEFT JOIN careers ca ON ca.id = s.career_id
  LEFT JOIN shifts sh ON sh.id = s.shift_id
  WHERE ${whereSql}
`, params);

const groupsResult = await q(`
  SELECT
    c.name AS campus,
    sh.name AS turno,
    gp.name AS periodo,
    gy.year AS anio,
    ca.name AS carrera,
    s.grade AS grado,
    s."group" AS grupo,
    COUNT(*)::int AS total
  FROM students s
  LEFT JOIN campuses c ON c.id = s.campus_id
  LEFT JOIN shifts sh ON sh.id = s.shift_id
  LEFT JOIN graduation_periods gp ON gp.id = s.period_id
  LEFT JOIN graduation_years gy ON gy.id = s.year_id
  LEFT JOIN careers ca ON ca.id = s.career_id
  WHERE ${whereSql}
  GROUP BY c.name, sh.name, gp.name, gy.year, ca.name, s.grade, s."group"
  ORDER BY c.name, sh.name, ca.name, s.grade, s."group"
`, params);

const summary = summaryResult.rows[0];
const groups = groupsResult.rows;
const body = await new Promise((resolve, reject) => {
  res.render("graduation_groups", {
    ...cats,
    filters,
    grades: grades.rows,
    groupsList: groupsList.rows,
summary,
groups
  }, (err, html) => err ? reject(err) : resolve(html));
});

render(req,res,"layout", {
  title:"Grupos a egresar",
  active:"students",
  body
});
  });
app.get("/students/:id",
  requireAuth,
  requireRole("ADMIN", "CAJERO"),
  requirePermission("view_payment_history"),
  requireStudentCampus,
  async (req,res) => {
  const studentId = Number(req.params.id);
  // Restrict cajero to campuses
  const info = await getStudentTotals(studentId);
  if (!info) return res.status(404).send("No encontrado");
  const { student, totals } = info;
  if (req.session.user.role === "CAJERO" && !(req.session.user.campuses||[]).map(Number).includes(Number(student.campus_id))) {
    return res.status(403).send("No autorizado");
  }
  const [annotatedStudent]=await annotateStudents([student]);
  const pay=await listStudentPayments(studentId);
  const payments=pay.map(r=>({...r,created_at_fmt:dayjs(r.created_at).format("DD/MM/YYYY HH:mm")}));

  const body = await new Promise((resolve, reject) => {
    res.render("student_view", { student: annotatedStudent, totals, payments, user: req.session.user }, (err, html) => err ? reject(err) : resolve(html));
  });
  render(req,res,"layout", { title:"Alumno", active:"students", body });
});
app.get("/students/:id/refund", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {

    const studentId = Number(req.params.id);

    if (!Number.isInteger(studentId) || studentId <= 0) {
      return res.status(400).send("Alumno no válido");
    }

    const studentResult = await q(
      `
      SELECT
        s.id,
        s.full_name,
        s.phone_e164,
        s.graduation_status,
        c.name AS campus_name,
        p.name AS package_name,
        COALESCE(p.cost, 0)::numeric AS package_cost,
        COALESCE(s.discount_amount, 0)::numeric AS discount_amount,
        COALESCE(pay.total_paid, 0)::numeric AS total_paid

      FROM students s

      LEFT JOIN campuses c
        ON c.id = s.campus_id

      LEFT JOIN packages p
        ON p.id = s.package_id

      LEFT JOIN (
        SELECT
          student_id,
          COALESCE(SUM(amount), 0) AS total_paid
        FROM payments
        WHERE status = 'CONFIRMED'
        GROUP BY student_id
      ) pay
        ON pay.student_id = s.id

      WHERE s.id = $1
      LIMIT 1
      `,
      [studentId]
    );

    if (studentResult.rows.length === 0) {
      return res.status(404).send("Alumno no encontrado");
    }

    const student = studentResult.rows[0];

    const refundsResult = await q(
      `
      SELECT
        COALESCE(SUM(amount), 0)::numeric AS total_refunded
      FROM graduation_refunds
      WHERE student_id = $1
      `,
      [studentId]
    );

    const totalRefunded =
      Number(refundsResult.rows[0]?.total_refunded || 0);

    const totalPaid =
      Number(student.total_paid || 0);

    const refundableAmount =
      Math.max(0, totalPaid - totalRefunded);

    const body = await new Promise((resolve, reject) => {

      res.render(
        "student_refund",
        {
          student,
          totalRefunded,
          refundableAmount
        },
        (err, html) => {
          if (err) return reject(err);
          resolve(html);
        }
      );

    });

    render(
      req,
      res,
      "layout",
      {
        title: "Generar devolución",
        active: "students",
        body
      }
    );

  } catch (err) {

    console.error(
      "Error al cargar devolución:",
      err
    );

    res.status(500).send(
      "Error al cargar devolución"
    );
  }
});
app.get("/students/:id/extra-tickets", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("create_payments"), requirePermission("create_extra_tickets"), requireStudentCampus, async (req, res) => {
  try {

    const studentId = Number(req.params.id);

    if (!Number.isInteger(studentId) || studentId <= 0) {
      return res.status(400).send("Alumno no válido");
    }

    const studentResult = await q(
      `
      SELECT
        s.id,
        s.campus_id,
        s.full_name,
        s.phone_e164,
        c.name AS campus_name,
        p.name AS package_name
      FROM students s
      LEFT JOIN campuses c
        ON c.id = s.campus_id
      LEFT JOIN packages p
        ON p.id = s.package_id
      WHERE s.id = $1
      LIMIT 1
      `,
      [studentId]
    );

    if (studentResult.rows.length === 0) {
      return res.status(404).send("Alumno no encontrado");
    }

    const student = studentResult.rows[0];

    const salesResult = await q(
      `
      SELECT
        ets.*,
        EXISTS(SELECT 1 FROM itcc_cash_extra_movements m WHERE m.sale_id=ets.id) AS cash_tracked,
        u.username AS created_by_name
      FROM extra_ticket_sales ets
      LEFT JOIN users u
        ON u.id = ets.created_by
      WHERE ets.student_id = $1
      ORDER BY ets.created_at DESC
      `,
      [studentId]
    );

    const totalsResult = await q(
      `
      SELECT
        COALESCE(SUM(quantity), 0)::int AS total_tickets,
        COALESCE(SUM(total_amount), 0)::numeric AS total_amount
      FROM extra_ticket_sales
      WHERE student_id = $1
        AND payment_status = 'PAID'
      `,
      [studentId]
    );

    const totals = {
      total_tickets:
        Number(totalsResult.rows[0]?.total_tickets || 0),

      total_amount:
        Number(totalsResult.rows[0]?.total_amount || 0)
    };

    const openCashBox = await findOpenCashBox(req.session.user.id,student.campus_id);
    const tariffQuote=await getTariffQuote(studentId);
    const body = await new Promise((resolve, reject) => {

     res.render(
  "student_extra_tickets",
  {
    student,
    sales: salesResult.rows,
    totals,
    dayjs,
    canCancel: req.session.user.role === "ADMIN",
    cashCsrf: cashCsrf(req),
    paymentRequestKey: crypto.randomUUID(),
    openCashBox, tariffQuote
  },
        (err, html) => {
          if (err) return reject(err);
          resolve(html);
        }
      );

    });

    render(
      req,
      res,
      "layout",
      {
        title: "Boletos extra",
        active: "students",
        body
      }
    );

  } catch (err) {

    console.error(
      "Error al cargar boletos extra:",
      err
    );

    res.status(500).send(
      "Error al cargar boletos extra"
    );
  }
});
// Cancelar venta solo por administración, sin borrar su registro de caja.
app.post("/students/:studentId/extra-tickets/:saleId/cancel", requireAuth, requireRole("ADMIN"), cancelCashExtraSale);
app.post("/students/:id/extra-tickets", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("create_payments"), requirePermission("create_extra_tickets"), requireStudentCampus, registerExtraSale);

app.post("/students/:id/refund", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {

    const studentId = Number(req.params.id);

    const amount =
      Number(req.body.amount || 0);

    const reason =
      String(req.body.reason || "").trim();

    const notes =
      String(req.body.notes || "").trim();

    const cancelGraduation =
      req.body.cancel_graduation === "1";


    // ==========================================
    // VALIDACIONES BÁSICAS
    // ==========================================

    if (!Number.isInteger(studentId) || studentId <= 0) {
      return res.status(400).send(
        "Alumno no válido"
      );
    }

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).send(
        "El monto de devolución no es válido"
      );
    }

    if (!reason) {
      return res.status(400).send(
        "Debes indicar el motivo de la devolución"
      );
    }


    // ==========================================
    // VERIFICAR ALUMNO
    // ==========================================

    const studentResult = await q(
      `
      SELECT
        id,
        full_name,
        graduation_status
      FROM students
      WHERE id = $1
      LIMIT 1
      `,
      [studentId]
    );

    if (studentResult.rows.length === 0) {
      return res.status(404).send(
        "Alumno no encontrado"
      );
    }


    // ==========================================
    // TOTAL PAGADO
    // ==========================================

    const paymentsResult = await q(
      `
      SELECT
        COALESCE(SUM(amount), 0)::numeric
          AS total_paid
      FROM payments
      WHERE student_id = $1
        AND status = 'CONFIRMED'
      `,
      [studentId]
    );

    const totalPaid =
      Number(
        paymentsResult.rows[0]?.total_paid || 0
      );


    // ==========================================
    // DEVOLUCIONES ANTERIORES
    // ==========================================

    const refundsResult = await q(
      `
      SELECT
        COALESCE(SUM(amount), 0)::numeric
          AS total_refunded
      FROM graduation_refunds
      WHERE student_id = $1
      `,
      [studentId]
    );

    const totalRefunded =
      Number(
        refundsResult.rows[0]?.total_refunded || 0
      );

    const refundableAmount =
      Math.max(
        0,
        totalPaid - totalRefunded
      );


    // ==========================================
    // EVITAR DEVOLVER MÁS DE LO PAGADO
    // ==========================================

    if (amount > refundableAmount) {

      return res.status(400).send(`
        No es posible realizar esta devolución.
        <br><br>
        Total pagado: $${totalPaid.toFixed(2)}
        <br>
        Ya devuelto: $${totalRefunded.toFixed(2)}
        <br>
        Disponible para devolver:
        $${refundableAmount.toFixed(2)}
      `);

    }


    // ==========================================
    // REGISTRAR DEVOLUCIÓN
    // ==========================================

    await q(
      `
      INSERT INTO graduation_refunds
      (
        student_id,
        amount,
        reason,
        notes,
        refund_date,
        created_by
      )
      VALUES
      (
        $1,
        $2,
        $3,
        $4,
        CURRENT_DATE,
        $5
      )
      `,
      [
        studentId,
        amount,
        reason,
        notes || null,
        req.session.user?.id || null
      ]
    );


    // ==========================================
    // SI CANCELA GRADUACIÓN
    // ==========================================

    if (cancelGraduation) {

      await q(
        `
        UPDATE students
        SET
          graduation_status = 'REFUNDED',
          billing_active = false
        WHERE id = $1
        `,
        [studentId]
      );

    }


    // ==========================================
    // AUDITORÍA
    // ==========================================

    await audit(
      req,
      "CREATE_REFUND",
      "student",
      studentId,
      {
        amount,
        reason,
        notes,
        cancel_graduation:
          cancelGraduation
      }
    );


    // ==========================================
    // REGRESAR A CONTROL ESCOLAR
    // ==========================================

    return res.redirect(
      `/students?refund_success=1`
    );


  } catch (err) {

    console.error(
      "Error al registrar devolución:",
      err
    );

    res.status(500).send(
      "Error al registrar la devolución"
    );
  }
});
app.post("/students/:id/toggle-billing", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("activate_billing"), requireStudentCampus, async (req, res) => {
  const studentId = Number(req.params.id);

  const student = await q(
    `SELECT billing_active FROM students WHERE id=$1`,
    [studentId]
  );

  if (!student.rows.length) {
    return res.status(404).send("Alumno no encontrado");
  }

  const current = !!student.rows[0].billing_active;
  if(req.session.user.role!=="ADMIN"){
    if(current)return res.status(403).send("Solo Administración General puede desactivar cobranza.");
    await q("UPDATE students SET billing_active=true WHERE id=$1 AND billing_active IS NOT TRUE",[studentId]);
    return res.redirect("/students");
  }

  await q(
    `UPDATE students
     SET billing_active=$1
     WHERE id=$2`,
    [!current, studentId]
  );

  res.redirect("/students");
});
app.post("/students/activate-billing-with-payments", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {

    const result = await q(`
      UPDATE students s
      SET billing_active = TRUE
      WHERE COALESCE(s.billing_active, FALSE) = FALSE
        AND EXISTS (
          SELECT 1
          FROM payments p
          WHERE p.student_id = s.id
        )
      RETURNING
        s.id,
        s.full_name
    `);

    const updatedStudents = result.rows;

    console.log(
      `Cobranza activada automáticamente para ${updatedStudents.length} alumnos con pagos registrados`
    );

    res.redirect(
      `/students?billingActivated=${updatedStudents.length}`
    );

  } catch (err) {

    console.error(
      "Error al activar cobranza de alumnos con pagos:",
      err
    );

    res.status(500).send(
      "Error al activar cobranza de alumnos con pagos registrados"
    );
  }
});
app.get("/students/:id/edit",
  requireAuth,
  requireRole("ADMIN"),
  requirePermission("edit_students"),
  async (req,res) => {
  const studentId = Number(req.params.id);
  const cats = await catalogs();
  if (req.session.user.role !== "ADMIN") cats.campuses = cats.campuses.filter(c => (req.session.user.campuses || []).map(Number).includes(Number(c.id)));
  const s = await q(`SELECT * FROM students WHERE id=$1`, [studentId]);
  const student = s.rows[0];
  if (!student) return res.status(404).send("No encontrado");
  if (req.session.user.role === "CAJERO" && !(req.session.user.campuses||[]).includes(student.campus_id)) {
    return res.status(403).send("No autorizado");
  }
  const body = await new Promise((resolve, reject) => {
    res.render("student_form", { mode:"edit", action:`/students/${studentId}/edit`, student, canSetDiscount:true, ...cats }, (err, html) => err ? reject(err) : resolve(html));
  });
  render(req,res,"layout", { title:"Editar alumno", active:"students", body });
});

app.post("/students/:id/edit",
  requireAuth,
  requireRole("ADMIN"),
  requirePermission("edit_students"),
  async (req,res) => {
  const studentId = Number(req.params.id);
  const b = req.body;
  const resend = req.body.resend_credentials;
  const existing = await q(`SELECT * FROM students WHERE id=$1`, [studentId]);

  if (!existing.rows[0]) {
    flash(req, "danger", "Alumno no encontrado.");
    return res.redirect("/students");
  }

  if (req.session.user.role === "CAJERO" && !(req.session.user.campuses||[]).includes(existing.rows[0].campus_id)) {
    return res.status(403).send("No autorizado");
  }

  if (req.session.user.role !== "ADMIN") {
    if (!(req.session.user.campuses || []).map(Number).includes(Number(b.campus_id))) return res.status(403).send("Campus no autorizado");
    const old = existing.rows[0];
    if ((Number(b.package_id) !== Number(old.package_id) || Number(b.discount_amount || 0) !== Number(old.discount_amount || 0) || String(b.discount_reason || "") !== String(old.discount_reason || "")) && !hasPermission(req.session.user,"assign_packages")) return res.status(403).send("No autorizado para modificar paquete o descuento");
  }
  await q(
    `UPDATE students
     SET full_name=$1,
         phone_e164=$2,
         campus_id=$3,
         shift_id=$4,
         period_id=$5,
         year_id=$6,
         career_id=$7,
         grade=$8,
         "group"=$9,
         package_id=$10,
         discount_amount=$11,
         discount_reason=$12
     WHERE id=$13`,
    [
      b.full_name,
      b.phone_e164,
      Number(b.campus_id),
      Number(b.shift_id),
      Number(b.period_id),
      Number(b.year_id),
      b.career_id ? Number(b.career_id) : null,
      b.grade || "",
      b.group || "",
      Number(b.package_id),
      Number(b.discount_amount || 0),
      b.discount_reason || "",
      studentId
    ]
  );

  await audit(req, "UPDATE_STUDENT", "STUDENT", studentId, {
    before: existing.rows[0],
    after: b
  });

if (resend) {
  const result = await createStudentAccountAndSend(req, studentId);

  flash(req, "success", "Alumno actualizado y tarjeta reenviada.");

  if (result?.whatsappLink) {
    return res.redirect(result.whatsappLink);
  }

  return res.redirect(`/students/${studentId}`);
}

flash(req, "success", "Alumno actualizado.");
res.redirect(`/students/${studentId}`);
});
app.post("/students/:id/graduate", requireAuth, requireRole("ADMIN"), async (req, res) => {
  const studentId = Number(req.params.id);

  await q(
    `UPDATE students
     SET status = 'GRADUATED'
     WHERE id = $1`,
    [studentId]
  );

  await audit(req, "GRADUATE_STUDENT", "STUDENT", studentId, {});

  flash(req, "success", "Alumno marcado como egresado correctamente.");
  res.redirect("/students");
});
// Revertir únicamente el egreso académico, con registro de auditoría atómico.
app.post("/students/:id/reactivate", requireAuth, requireRole("ADMIN"), async (req, res) => {
  if (req.session.user?.role !== "ADMIN") return res.status(403).send("Solo administración puede reactivar alumnos.");
  if (!req.session.cashCsrf || typeof req.body.cash_csrf !== "string" ||
      req.body.cash_csrf !== req.session.cashCsrf) {
    flash(req, "danger", "Formulario vencido. Vuelve a buscar al alumno.");
    return res.redirect("/students?status=GRADUATED");
  }
  const studentId = Number(req.params.id);
  if (!Number.isInteger(studentId) || studentId <= 0 || studentId > 2147483647) {
    return res.status(400).send("Alumno no válido");
  }
  try {
    const changed = await q(`
      WITH restored AS (
        UPDATE students SET status = 'ACTIVE'
        WHERE id = $1::int AND status = 'GRADUATED'
        RETURNING id
      )
      INSERT INTO audit_log (actor_user_id, action, entity, entity_id, details)
      SELECT $2::int, 'REACTIVATE_STUDENT', 'STUDENT', id, $3::jsonb
      FROM restored
      RETURNING entity_id
    `, [studentId, req.session.user.id, {
      previous_status: "GRADUATED", new_status: "ACTIVE", reason: "Corrección de egreso académico"
    }]);
    if (!changed.rows.length) {
      flash(req, "warning", "El alumno no existe o ya no está egresado.");
      return res.redirect("/students?status=GRADUATED");
    }
    flash(req, "success", "Alumno reactivado. No se modificaron sus pagos, cobranza ni boletos.");
    return res.redirect("/students?q=" + encodeURIComponent(String(studentId)));
  } catch (err) {
    console.error("Error reactivando alumno:", err);
    flash(req, "danger", "No se pudo reactivar al alumno. Revisa su estatus antes de reintentar.");
    return res.redirect("/students?status=GRADUATED");
  }
});
app.post("/students/graduate-filtered", requireAuth, requireRole("ADMIN"), async (req, res) => {
  const { campus_id, shift_id, period_id, year_id } = req.body;

  const conditions = [`COALESCE(status, 'ACTIVE') = 'ACTIVE'`];
  const params = [];
  let i = 1;

  if (campus_id) {
    conditions.push(`campus_id = $${i++}`);
    params.push(Number(campus_id));
  }

  if (shift_id) {
    conditions.push(`shift_id = $${i++}`);
    params.push(Number(shift_id));
  }

  if (period_id) {
    conditions.push(`period_id = $${i++}`);
    params.push(Number(period_id));
  }

  if (year_id) {
    conditions.push(`year_id = $${i++}`);
    params.push(Number(year_id));
  }

  if (!period_id || !year_id) {
    flash(req, "danger", "Debes seleccionar periodo y año para egresar alumnos.");
    return res.redirect("/students");
  }

  const where = conditions.join(" AND ");

  const result = await q(
    `UPDATE students
     SET status = 'GRADUATED'
     WHERE ${where}
     RETURNING id`,
    params
  );

  await audit(req, "GRADUATE_FILTERED_STUDENTS", "STUDENT", null, {
    total_graduated: result.rows.length,
    filters: { campus_id, shift_id, period_id, year_id }
  });

  flash(req, "success", `Se marcaron ${result.rows.length} alumnos como egresados.`);
  res.redirect("/students");
});
app.post("/students/:id/delete", requireAuth, requireRole("ADMIN"), async (req, res) => {
  const studentId = Number(req.params.id);

  const existing = await q(`SELECT * FROM students WHERE id = $1`, [studentId]);
  if (!existing.rows[0]) {
    flash(req, "danger", "Alumno no encontrado.");
    return res.redirect("/students");
  }

  const accountResult = await q(
    `SELECT user_id FROM student_accounts WHERE student_id = $1`,
    [studentId]
  );

  const userId = accountResult.rows[0]?.user_id || null;

  await q(`DELETE FROM change_requests WHERE student_id = $1`, [studentId]);
  await q(`DELETE FROM student_accounts WHERE student_id = $1`, [studentId]);

if (userId) {
  await q(
    `UPDATE audit_log
     SET actor_user_id = NULL
     WHERE actor_user_id = $1`,
    [userId]
  );

  await q(
    `DELETE FROM users
     WHERE id = $1
       AND role = 'STUDENT'`,
    [userId]
  );
}

  await q(`DELETE FROM students WHERE id = $1`, [studentId]);

  await audit(req, "DELETE_STUDENT", "STUDENT", studentId, {
    full_name: existing.rows[0].full_name,
    deleted_user_id: userId
  });

  flash(req, "success", "Alumno y usuario vinculados eliminados correctamente.");
  res.redirect("/students");
});
app.post("/students/billing-multiple", requireAuth, requireRole("ADMIN"), async (req, res) => {
  const ids = Array.isArray(req.body.student_ids)
    ? req.body.student_ids
    : req.body.student_ids
      ? [req.body.student_ids]
      : [];

  const action = req.body.billing_action;

  if (!ids.length) {
    flash(req, "danger", "Selecciona al menos un alumno.");
    return res.redirect("/students");
  }

  const active = action === "activate";

  await q(
    `UPDATE students
     SET billing_active = $1
     WHERE id = ANY($2::int[])`,
    [active, ids.map(Number)]
  );

  flash(
    req,
    "success",
    active
      ? `Cobranza activada para ${ids.length} alumno(s).`
      : `Cobranza desactivada para ${ids.length} alumno(s).`
  );

  return res.redirect("/students");
});
app.post("/students/delete-multiple", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {
    let { student_ids } = req.body;

    if (!student_ids) {
      flash(req, "warning", "No seleccionaste alumnos para eliminar.");
      return res.redirect("/students");
    }

    if (!Array.isArray(student_ids)) {
      student_ids = [student_ids];
    }

    const ids = student_ids
      .map(id => Number(id))
      .filter(id => !Number.isNaN(id));

    if (!ids.length) {
      flash(req, "warning", "No se recibieron alumnos válidos para eliminar.");
      return res.redirect("/students");
    }

    const linkedAccounts = await q(
      `SELECT student_id, user_id
       FROM student_accounts
       WHERE student_id = ANY($1)`,
      [ids]
    );

    const userIds = linkedAccounts.rows
      .map(r => Number(r.user_id))
      .filter(id => !Number.isNaN(id));

    await q(`DELETE FROM change_requests WHERE student_id = ANY($1)`, [ids]);
    await q(`DELETE FROM student_accounts WHERE student_id = ANY($1)`, [ids]);

if (userIds.length) {
  await q(
    `UPDATE audit_log
     SET actor_user_id = NULL
     WHERE actor_user_id = ANY($1)`,
    [userIds]
  );

  await q(
    `DELETE FROM users
     WHERE id = ANY($1)
       AND role = 'STUDENT'`,
    [userIds]
  );
}

    await q(`DELETE FROM students WHERE id = ANY($1)`, [ids]);

    await audit(req, "DELETE_MULTIPLE_STUDENTS", "STUDENT", null, {
      student_ids: ids,
      deleted_user_ids: userIds
    });

    flash(req, "success", `Se eliminaron ${ids.length} alumnos y sus usuarios vinculados correctamente.`);
    return res.redirect("/students");
  } catch (err) {
    console.error("Error eliminando alumnos en bloque:", err);
    flash(req, "danger", "Ocurrió un error al eliminar los alumnos seleccionados.");
    return res.redirect("/students");
  }
});
app.post("/students/:id/resend-credentials", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const studentId = Number(req.params.id);
  const reset=await createStudentAccountAndSend(req, studentId);
  if(reset.whatsappLink)return res.redirect(reset.whatsappLink);
  flash(req,"warning","Se restableció la cuenta, pero no tiene teléfono. Configura un teléfono verificado para entregar credenciales.");
  res.redirect(`/students/${studentId}`);
});

// ==========================================
// ENVIAR BOLETOS DE GRADUACION
// ==========================================
// ==========================================
// IMPRESION DE BOLETOS FISICOS
// ==========================================
registerPhysicalDeliveries(app, render);

registerPhysicalBatchPrint(

  app,

  render,

  {

    ensureDeliveryTables,

    ensureGraduationSettingsTable,

    ensureIncludedGraduationTickets

  }

);

app.post("/students/:id/print-tickets",
  requireAuth,
  requireRole("ADMIN","CAJERO"), requirePermission("view_tickets"), requirePermission("print_tickets"), requirePermission("reprint_tickets"), requireStudentCampus,
  async (req, res) => {

    try {

      res.setHeader("Cache-Control", "no-store");

      const studentId = Number(req.params.id);

      if (
        !Number.isInteger(studentId) ||
        studentId <= 0 ||
        studentId > 2147483647
      ) {

        return res.status(400).send(
          "Alumno no valido."
        );

      }

      const info = await getStudentTotals(studentId);

      if (!info) {

        return res.status(404).send(
          "Alumno no encontrado."
        );

      }

      const { student, totals } = info;

      if (
        !student.package_id ||
        student.package_cost == null ||
        student.billing_active !== true ||
        student.graduation_active !== true ||
        student.graduation_status === "REFUNDED" ||
        totals.balance == null ||
        !Number.isFinite(Number(totals.balance)) ||
        Number(totals.balance) > 0
      ) {

        return res.status(403).send(
          "El alumno no cumple los requisitos para imprimir sus boletos."
        );

      }

      const ceremony = await getGraduationSettings(

        student.campus_id,
        student.period_id,
        student.year_id

      );

      if (!ceremony) {

        return res.status(409).send(
          "Primero configura la ceremonia de graduacion desde Ajustes."
        );

      }

      // Reutilizar los cinco boletos incluidos

      await ensureIncludedGraduationTickets(studentId);

      // Consultar boletos reales y ventas pagadas

      const result = await q(`

        SELECT

          gt.id,
          gt.folio,
          gt.secure_token,
          gt.ticket_type,
          gt.status,

          (
            SELECT COALESCE(SUM(quantity), 0)

            FROM extra_ticket_sales

            WHERE student_id = $1
              AND payment_status = 'PAID'

          ) AS paid_extra_qty

        FROM graduation_tickets gt

        WHERE gt.student_id = $1

        ORDER BY

          CASE WHEN gt.ticket_type = 'INCLUDED'
            THEN 0 ELSE 1 END,

          gt.id

      `, [studentId]);

      const validTickets = result.rows.filter(

        ticket => ["AVAILABLE", "USED"]
          .includes(ticket.status)

      );

      const included = validTickets.filter(

        ticket => ticket.ticket_type === "INCLUDED"

      ).length;

      const extra = validTickets.filter(

        ticket => ticket.ticket_type === "EXTRA"

      ).length;

      const paidExtra = Number(
        result.rows[0]?.paid_extra_qty || 0
      );

      // Validar cantidades antes de imprimir

      if (included !== 5 || extra !== paidExtra) {

        return res.status(409).send(
          "Los boletos registrados no coinciden con las cantidades autorizadas. Revisa el expediente antes de imprimir."
        );

      }

      const tickets = validTickets.filter(

        ticket => ticket.status === "AVAILABLE"

      );

      if (!tickets.length) {

        return res.status(409).send(
          "No hay boletos disponibles para imprimir."
        );

      }

      const verifyBase =
        `${req.protocol}://${req.get("host")}/tickets/verify/`;

      const { buildPhysicalTicketsPDF } =
        await import("./physical_tickets.js");

      const pdf = await buildPhysicalTicketsPDF({

        student,
        ceremony,
        tickets,
        verifyBase

      });

      const reason = String(
        req.body.reason || "Impresion solicitada"
      ).trim().slice(0, 200);

      // Registrar la generacion del PDF

      await audit(

        req,
        "GENERATE_PHYSICAL_TICKETS_PDF",
        "STUDENT",
        studentId,

        {
          reason,
          quantity: tickets.length,

          ticket_ids: tickets.map(t => t.id),

          folios: tickets.map(t => t.folio),

          included: tickets.filter(
            t => t.ticket_type === "INCLUDED"
          ).length,

          extra: tickets.filter(
            t => t.ticket_type === "EXTRA"
          ).length

        }

      );

      res.attachment(
        `boletos-fisicos-alumno-${studentId}.pdf`
      );

      return res.type("application/pdf").send(pdf);

    } catch (err) {

      console.error(
        "Error imprimiendo boletos fisicos:", err
      );

      if (
        err.message === "PHYSICAL_TICKET_TEXT_TOO_LONG"
      ) {

        return res.status(409).send(
          "La informacion de la ceremonia es demasiado extensa para cinco boletos por hoja. Revisa la direccion o las indicaciones en Ajustes."
        );

      }

      return res.status(500).send(
        "No fue posible generar los boletos fisicos."
      );

    }

  }
);

// ==========================================
// ENVIO DIGITAL DE BOLETOS
// ==========================================

app.post("/students/:id/send-tickets", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("view_tickets"), requirePermission("send_digital_tickets"), requireStudentCampus, async (req, res) => {
  try {

    const studentId = Number(req.params.id);

    const info = await getStudentTotals(studentId);

    if (!info) {
      return res.status(404).send("Alumno no encontrado.");
    }

    const { student, totals } = info;

    const balance = Number(totals.balance);

    if (
      student.billing_active !== true ||
      student.graduation_active === false ||
      student.graduation_status === "REFUNDED" ||
      totals.balance == null ||
      !Number.isFinite(balance) ||
      balance > 0
    ) {
      flash(req, "danger", "El alumno no cumple los requisitos para recibir sus boletos.");
      return res.redirect(`/students/${studentId}`);
    }

    const phone = String(student.phone_e164 || "")
      .replace(/\D/g, "");

    if (!/^\d{8,15}$/.test(phone)) {
      flash(req, "danger", "El alumno no tiene un teléfono válido registrado.");
      return res.redirect(`/students/${studentId}`);
    }

   await ensureIncludedGraduationTickets(studentId);

const downloadLink =
  await createGraduationDownloadLink(studentId);

const accountResult = await q(`
  SELECT u.username
  FROM student_accounts sa
  JOIN users u ON u.id = sa.user_id
  WHERE sa.student_id = $1
    AND u.role = 'STUDENT'
    AND u.active = true
  LIMIT 1
`, [studentId]);

const username = accountResult.rows[0]?.username;

const portalAccess = username
  ? `Usuario: ${username}
Contraseña: utiliza tu contraseña actual.`
  : "Si todavía no tienes acceso al portal, comunícate con Control Escolar.";

const message = `¡Felicidades, ${student.full_name}! 🎓

Has liquidado tu paquete de graduación.

🎟️ DESCARGA TUS BOLETOS DE GRADUACIÓN

${downloadLink}

Desde esta liga podrás descargar tus boletos incluidos y los boletos adicionales que hayas adquirido.

La liga tiene una vigencia de 14 días.

📲 PORTAL ESTUDIANTIL

https://portalitcc.com/estudiantes

${portalAccess}

Recuerda que cada boleto cuenta con un código QR único y solamente podrá utilizarse una vez.

Universidad y Preparatoria ITCC
#YoSoyITCC`;

    const whatsappLink =
      `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;

    await audit(req, "PREPARE_GRADUATION_TICKETS_MESSAGE", "STUDENT", studentId, {});

    return res.redirect(whatsappLink);

  } catch (err) {
    console.error("Error al preparar envío de boletos:", err);
    res.status(500).send("Error al preparar envío de boletos.");
  }
});
// Excel import placeholder
    
app.get("/students/import", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const body = await new Promise((resolve, reject) => {
    res.render("import", {}, (err, html) => err ? reject(err) : resolve(html));
  });
  render(req,res,"layout", {
    title:"Importar Excel", 
    active:"students", 
    body });
});
app.post("/students/import", requireAuth, requireRole("ADMIN"), uploadExcel.single("excel"), async (req,res) => {
  try {
    if (!req.file) {
      flash(req, "danger", "Debes seleccionar un archivo Excel.");
      return res.redirect("/students/import");
    }

    const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
    const sheetName = workbook.SheetNames[0];
    const rows = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: "" });

    let created = 0;
    let duplicated = 0;
    let errors = 0;

    for (const row of rows) {
      const fullName = String(row.nombre_completo || "").trim();
      const phone = String(row.telefono || "").trim();
      const campusName = String(row.campus || "").trim();
      const shiftName = String(row.turno || "").trim();
      const periodName = String(row.periodo || "").trim();
      const yearValue = String(row.anio || "").trim();
      const careerName = String(row.carrera || "").trim();
      const grade = String(row.grado || "").trim();
      const group = String(row.grupo || "").trim();
      const packageName = String(row.paquete || "").trim();

      if (!fullName || !campusName || !shiftName || !periodName || !yearValue || !packageName) {
        errors++;
        continue;
      }

      const existing = await q(
        `SELECT id FROM students WHERE LOWER(full_name) = LOWER($1) LIMIT 1`,
        [fullName]
      );

      if (existing.rows[0]) {
        duplicated++;
        continue;
      }

      const campus = await q(`SELECT id FROM campuses WHERE LOWER(name) = LOWER($1) LIMIT 1`, [campusName]);
      const shift = await q(`SELECT id FROM shifts WHERE LOWER(name) = LOWER($1) LIMIT 1`, [shiftName]);
      const period = await q(`SELECT id FROM graduation_periods WHERE LOWER(name) = LOWER($1) LIMIT 1`, [periodName]);
      const year = await q(`SELECT id FROM graduation_years WHERE year::text = $1 LIMIT 1`, [yearValue]);
      const pack = await q(`SELECT id FROM packages WHERE LOWER(name) = LOWER($1) LIMIT 1`, [packageName]);

      if (!campus.rows[0] || !shift.rows[0] || !period.rows[0] || !year.rows[0] || !pack.rows[0]) {
        errors++;
        continue;
      }

      let careerId = null;

      if (careerName && careerName.toLowerCase() !== "sin carrera") {
        const career = await q(`SELECT id FROM careers WHERE LOWER(name) = LOWER($1) LIMIT 1`, [careerName]);
        careerId = career.rows[0]?.id || null;
      }

      const ins = await q(
        `INSERT INTO students(
          full_name,
          phone_e164,
          campus_id,
          shift_id,
          period_id,
          year_id,
          career_id,
          grade,
          "group",
          package_id,
          discount_amount,
          discount_reason,
          status
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        RETURNING id`,
        [
          fullName,
          phone,
          campus.rows[0].id,
          shift.rows[0].id,
          period.rows[0].id,
          year.rows[0].id,
          careerId,
          grade,
          group,
          pack.rows[0].id,
          0,
          "",
          "ACTIVE"
        ]
      );

      await audit(req, "IMPORT_STUDENT", "STUDENT", ins.rows[0].id, { full_name: fullName });
      created++;
    }

    flash(req, "success", `Importación terminada. Registrados: ${created}. Repetidos: ${duplicated}. Errores: ${errors}.`);
    return res.redirect("/students/import");

  } catch (err) {
    console.error("Error importando alumnos:", err);
    flash(req, "danger", "Ocurrió un error al importar el Excel.");
    return res.redirect("/students/import");
  }
});
// Finance collect
async function cashboxIsOpen() {
  const r = await q(`SELECT is_open FROM cashbox_state WHERE id=1`);
  return !!r.rows[0]?.is_open;
}

app.get("/finance/collect",
  requireAuth,
  requireRole("ADMIN", "CAJERO"),
  async (req,res) => {

  const user = req.session.user;

  if (
    !hasPermission(user, "view_finances") &&
    !hasPermission(user, "view_payments") &&
    !hasPermission(user, "create_payments") &&
    !hasPermission(user, "view_payment_history") &&
    !hasPermission(user, "download_payment_history")
  ) {
    return res.status(403).send("No autorizado");
  }
let results = [];
let student = null;
let totals = null;

const qtext = req.query.q || "";
const studentId = req.query.student_id ? Number(req.query.student_id) : null;

if (qtext) {
    // quick search
    const r = await q(
      `
      SELECT s.id, s.full_name, s.phone_e164, s.campus_id,
        c.name as campus_name, sh.name as shift_name, gp.name as period_name, gy.year as grad_year
      FROM students s
      LEFT JOIN campuses c ON c.id=s.campus_id
      LEFT JOIN shifts sh ON sh.id=s.shift_id
      LEFT JOIN graduation_periods gp ON gp.id=s.period_id
      LEFT JOIN graduation_years gy ON gy.id=s.year_id
      WHERE (LOWER(s.full_name) LIKE $1 OR s.phone_e164 LIKE $2)
        AND ($3::int[] IS NULL OR s.campus_id = ANY($3::int[]))
      ORDER BY s.full_name
      LIMIT 20
      `,
      [`%${qtext.toLowerCase()}%`, `%${qtext}%`, user.role === "ADMIN" ? null : (user.campuses || []).map(Number)]
    );
    results = r.rows.filter(r => req.session.user.role==="ADMIN" || (req.session.user.campuses||[]).map(Number).includes(Number(r.campus_id)));
  }

  if (studentId) {
    const info = await getStudentTotals(studentId);
    if (!info) return res.status(404).send("No encontrado");
    student = info.student;
    totals = info.totals;
    if (req.session.user.role === "CAJERO" && !(req.session.user.campuses||[]).map(Number).includes(Number(student.campus_id))) {
      return res.status(403).send("No autorizado");
    }
  }

  const openCashBox = student && hasPermission(user,"create_payments")
    ? await findOpenCashBox(user.id,student.campus_id) : null;
  const body = await new Promise((resolve, reject) => {
 res.render("collect", {
  q: qtext,
  results,
  student,
  totals,
  canCreatePayment: hasPermission(
    req.session.user,
    "create_payments"
  ),
  cashCsrf: cashCsrf(req),
  paymentRequestKey: crypto.randomUUID(),
  canCreateExtra: hasPermission(user,"create_payments") && hasPermission(user,"create_extra_tickets"),
  canViewHistory: hasPermission(user,"view_payment_history"),
  canDownloadHistory: hasPermission(user,"download_payment_history"),
  openCashBox
}, (err, html) => err ? reject(err) : resolve(html));
  });
  render(req,res,"layout", { title:"Registrar abono", active:"payments", body });
});

app.post("/finance/collect", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("create_payments"), registerPayment);

// Serve generated PDFs (for mediaUrl). In production, host publicly.
app.get("/pdf/:name", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const fileName = req.params.name;
  if (fileName !== path.basename(fileName) || !/\.pdf$/i.test(fileName)) return res.status(400).send("Archivo invalido");
  const fp = path.join(process.cwd(), "generated_pdfs", fileName);
  return res.sendFile(fp);
});

// Payments list
app.get("/audit", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const r = await q(`
    SELECT 
      a.*,
      u.username AS actor_username
    FROM audit_log a
    LEFT JOIN users u ON u.id = a.actor_user_id
    ORDER BY a.created_at DESC
    LIMIT 200
  `);

  const rows = r.rows.map(x => ({
    ...x,
    created_at_fmt: dayjs(x.created_at).format("DD/MM/YYYY HH:mm")
  }));

  const body = await new Promise((resolve, reject) => {
    res.render("audit", { rows }, (err, html) => err ? reject(err) : resolve(html));
  });

  render(req,res,"layout", { title:"Auditoría", active:"audit", body });
});
// Cancel payment (ADMIN direct; cajeros use requests)
app.post("/payments/:id/cancel",
  requireAuth,
  requireRole("ADMIN"),
  requirePermission("cancel_payments"),
  async (req,res) => {

  const user = req.session.user;
  const paymentId = Number(req.params.id);

  if (!Number.isSafeInteger(paymentId) || paymentId <= 0) {
    return res.status(400).send("Pago invalido");
  }

  const p = await q(`
    SELECT
      p.*,
      s.campus_id
    FROM payments p
    INNER JOIN students s
      ON s.id = p.student_id
    WHERE p.id = $1
  `, [paymentId]);

  const payment = p.rows[0];

  if (!payment) {
    return res.status(404).send(
      "Pago no encontrado"
    );
  }

  if (
    user.role !== "ADMIN" &&
    !(user.campuses || [])
      .map(Number)
      .includes(Number(payment.campus_id))
  ) {
    return res.status(403).send(
      "Campus no autorizado"
    );
  }

  if (payment.status !== "CONFIRMED") {
    return res.status(409).send(
      "Este pago no se encuentra confirmado"
    );
  }

  const studentId = payment.student_id;

  const reason =
    String(req.body.reason || "").trim() ||
    "Cancelado por usuario autorizado";

  const updated = await financeTransaction(async c=>{await c.query("SELECT id FROM students WHERE id=$1 FOR UPDATE",[studentId]);return c.query(`
    UPDATE payments
    SET
      status = 'CANCELED',
      canceled_by = $1,
      canceled_at = NOW(),
      cancel_reason = $2
    WHERE id = $3
      AND status = 'CONFIRMED'
    RETURNING id
  `, [
    user.id,
    reason,
    paymentId
  ]);});

  if (!updated.rows.length) {
    return res.status(409).send(
      "El pago ya fue modificado"
    );
  }

  await audit(
    req,
    "CANCEL_PAYMENT",
    "PAYMENT",
    paymentId,
    {
      student_id: studentId,
      campus_id: payment.campus_id,
      amount: payment.amount,
      reason: reason
    }
  );

  flash(
    req,
    "success",
    "Pago cancelado correctamente."
  );

  return res.redirect(
    `/students/${studentId}`
  );

});

// Arrears
app.get("/arrears",
  requireAuth,
  requireRole("ADMIN", "CAJERO"),
  requirePermission("view_arrears"),
  async (req,res) => {
 const filters = {
  campus_id: req.query.campus_id || "",
  shift_id: req.query.shift_id || "",
  period_id: req.query.period_id || "",
  year_id: req.query.year_id || "",
  estado: req.query.estado || ""
};

const cats = await catalogs();

const user = req.session.user;

if (user.role !== "ADMIN") {

  const allowedCampuses =
    (user.campuses || []).map(Number);

  cats.campuses = cats.campuses.filter(
    campus => allowedCampuses.includes(
      Number(campus.id)
    )
  );

}

const metrics = await computeMetrics(
  filters,
  req.session.user
);
const { where, params } = studentQueryWhere(filters, req.session.user);

let estadoCondition = "";

if (filters.estado === "adeudo") {
  estadoCondition = `
    AND (GREATEST(0, p.cost - COALESCE(s.discount_amount,0)) - COALESCE(pay.total_paid,0)) > 0
  `;
}

if (filters.estado === "pagado") {
  estadoCondition = `
    AND (GREATEST(0, p.cost - COALESCE(s.discount_amount,0)) - COALESCE(pay.total_paid,0)) = 0
  `;
}

let finalWhere = `${where}
  AND COALESCE(s.billing_active, false) = true
  AND COALESCE(s.graduation_active, true) = true
  AND COALESCE(s.graduation_status, 'ACTIVE') <> 'REFUNDED'
  AND p.id IS NOT NULL
`;

if (estadoCondition) {
  if (where && where.trim()) {
finalWhere = `${finalWhere} ${estadoCondition}`;
  } else {
    finalWhere = `WHERE ${estadoCondition.replace(/^AND\s+/i, "")}`;
  }
}

const r = await q(
  `
 SELECT s.id, s.full_name, s.phone_e164,
  s.grade,
  s."group" as group_name,
  p.name as package_name,
    c.name as campus_name, sh.name as shift_name, gp.name as period_name, gy.year as grad_year,
    (GREATEST(0, p.cost - COALESCE(s.discount_amount,0)) - COALESCE(pay.total_paid,0))::numeric as balance
  FROM students s
  LEFT JOIN campuses c ON c.id=s.campus_id
  LEFT JOIN shifts sh ON sh.id=s.shift_id
  LEFT JOIN graduation_periods gp ON gp.id=s.period_id
  LEFT JOIN graduation_years gy ON gy.id=s.year_id
  LEFT JOIN packages p ON p.id=s.package_id
  LEFT JOIN (
    SELECT student_id, COALESCE(SUM(amount),0) as total_paid
    FROM payments WHERE status='CONFIRMED'
    GROUP BY student_id
  ) pay ON pay.student_id=s.id
  ${finalWhere}
  ORDER BY balance DESC
  LIMIT 500
  `,
  params
);

  const body = await new Promise((resolve, reject) => {
    res.render("arrears", { ...cats, filters, rows: r.rows, metrics, user: req.session.user }, (err, html) => err ? reject(err) : resolve(html));
  });
  render(req,res,"layout", { title:"Adeudos", active:"arrears", body });
});

app.post("/arrears/send",
  requireAuth,
  requireRole("ADMIN"),
  requirePermission("send_bulk_collection"),
  async (req,res) => {
  // For MVP, use same filters as query string if posted with apply_filters=1
  const filters = {
    campus_id: req.query.campus_id || req.body.campus_id || "",
    shift_id: req.query.shift_id || req.body.shift_id || "",
    period_id: req.query.period_id || req.body.period_id || "",
    year_id: req.query.year_id || req.body.year_id || ""
  };
  const { where, params } = studentQueryWhere(filters, req.session.user);

  const r = await q(
    `
    SELECT s.id, s.full_name, s.phone_e164,
      p.name as package_name, p.cost, COALESCE(s.discount_amount,0) as discount_amount,
      COALESCE(pay.total_paid,0) as total_paid,
      (GREATEST(0, p.cost - COALESCE(s.discount_amount,0)) - COALESCE(pay.total_paid,0))::numeric as balance
    FROM students s
    LEFT JOIN packages p ON p.id=s.package_id
    LEFT JOIN (
      SELECT student_id, COALESCE(SUM(amount),0) as total_paid
      FROM payments WHERE status='CONFIRMED'
      GROUP BY student_id
    ) pay ON pay.student_id=s.id
${where}

AND COALESCE(s.billing_active, false) = true

AND COALESCE(s.graduation_active, true) = true

AND COALESCE(s.graduation_status, 'ACTIVE') <> 'REFUNDED'

AND p.id IS NOT NULL

AND (GREATEST(0, COALESCE(s.contracted_package_price, p.cost, 0) - COALESCE(s.discount_amount,0)) - COALESCE(pay.total_paid,0)) > 0

LIMIT 500
    `,
    params
  );

  const tpl = await getTemplate("ADEUDO");
  const instructions = "Por favor realiza tu pago/abono con administración.";
  let sent = 0;

  for (const s of r.rows) {
    const total_due = Math.max(0, Number(s.cost) - Number(s.discount_amount || 0));
    const body = applyVars(tpl.body, {
      "{NOMBRE}": s.full_name,
      "${SALDO}": Number(s.balance).toFixed(2),
      "${TOTAL}": total_due.toFixed(2),
      "${ABONADO}": Number(s.total_paid).toFixed(2),
      "{PAQUETE}": s.package_name,
      "{INSTRUCCIONES_PAGO}": instructions
    });
    await q(
      `INSERT INTO message_log(student_id,to_phone_e164,type,body,status) VALUES ($1,$2,$3,$4,$5)`,
      [s.id, s.phone_e164, "ADEUDO", body, "MANUAL"]
    );
    sent++;
  }

  await audit(req, "SEND_ARREARS", "BATCH", null, { sent, filters });
  flash(req,"success",`Cobranza enviada a ${sent} alumnos (o simulado).`);
  res.redirect("/arrears");
});

// Requests
app.get("/requests", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("view_requests"), async (req,res) => {
  const user = req.session.user;
  let where = "";
  let params = [];
  if (user.role !== "ADMIN") {
    where = "WHERE r.requested_by=$1 AND r.campus_id = ANY($2::int[])";
    params = [user.id, user.campuses || []];
  }
  const r = await q(
    `
    SELECT r.*,
      u.username as requested_by_username,
      d.username as decided_by_username,
      s.full_name as student_name,
      c.name as campus_name
    FROM change_requests r
    LEFT JOIN users u ON u.id=r.requested_by
    LEFT JOIN users d ON d.id=r.decided_by
    LEFT JOIN students s ON s.id=r.student_id
    LEFT JOIN campuses c ON c.id=r.campus_id
    ${where}
    ORDER BY r.created_at DESC
    LIMIT 200
    `,
    params
  );
  const requests = r.rows.map(x => ({ ...x, created_at_fmt: dayjs(x.created_at).format("DD/MM/YYYY HH:mm") }));
  const body = await new Promise((resolve, reject) => {
    res.render("requests_list", { requests, user }, (err, html) => err ? reject(err) : resolve(html));
  });
render(req,res,"layout", { title:"Solicitudes", active:"requests", body });
});

app.get("/requests/new", requireAuth, requireRole("CAJERO"), requirePermission("view_requests"), requirePermission("create_requests"), async (req,res) => {
  // list students in cajero campuses
  const ids = req.session.user.campuses || [];
  const s = await q(
    `SELECT s.id, s.full_name, c.name as campus_name FROM students s LEFT JOIN campuses c ON c.id=s.campus_id
     WHERE s.campus_id = ANY($1) ORDER BY s.full_name LIMIT 500`,
    [ids]
  );
  const pref = {
    type: req.query.type || "",
    student_id: req.query.student_id || "",
    payload: req.query.payment_id ? JSON.stringify({ payment_id: Number(req.query.payment_id) }, null, 2) : "{}"
  };
  const body = await new Promise((resolve, reject) => {
    res.render("request_new", { students: s.rows, pref }, (err, html) => err ? reject(err) : resolve(html));
  });
  render(req,res,"layout", { title:"Nueva solicitud", active:"requests", body });
});

app.post("/requests/new", requireAuth, requireRole("CAJERO"), requirePermission("view_requests"), requirePermission("create_requests"), async (req,res) => {
  const { student_id, request_type, payload, reason } = req.body;
  let payloadObj = {};
  try { payloadObj = JSON.parse(payload || "{}"); } catch { return res.status(400).send("Solicitud inválida."); }
  if(!String(reason||"").trim()||String(reason).length>1000)return res.status(400).send("Indica un motivo (máximo 1000 caracteres).");

  if(!["CANCEL_PAYMENT","CORRECT_PAYMENT","CHANGE_PACKAGE","APPLY_DISCOUNT"].includes(request_type))return res.status(400).send("Tipo de solicitud inválido.");
  const studentId = Number(student_id);
  const info = await getStudentTotals(studentId);
  if (!info) return res.status(404).send("No encontrado");
  if (!(req.session.user.campuses||[]).includes(info.student.campus_id)) return res.status(403).send("No autorizado");

  if(request_type==="CANCEL_PAYMENT"){
    const p=await q("SELECT id FROM payments WHERE id=$1 AND student_id=$2 AND status='CONFIRMED'",[Number(payloadObj.payment_id)||0,studentId]);
    if(!p.rows.length)return res.status(400).send("El folio no corresponde a un pago válido de este alumno.");
    payloadObj={payment_id:Number(payloadObj.payment_id)};
  }
  const ins = await q(
    `INSERT INTO change_requests(requested_by,campus_id,student_id,request_type,payload,reason)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [req.session.user.id, info.student.campus_id, studentId, request_type, payloadObj, reason]
  );
  const requestId = ins.rows[0].id;
  await audit(req, "CREATE_REQUEST", "REQUEST", requestId, { request_type });

  // notify admin (WhatsApp + in-app via notifications screen)
  const adminPhone = process.env.ADMIN_WHATSAPP_E164;
  if (adminPhone) {
    const campusName = info.student.campus_name || "";
    const link = `${process.env.APP_BASE_URL || ""}/requests/${requestId}`;
    const tpl = await getTemplate("SOLICITUD_ADMIN");
    const body = applyVars(tpl.body, {
      "{CAJERO}": req.session.user.username,
      "{CAMPUS}": campusName,
      "{NOMBRE}": info.student.full_name,
      "{ACCION}": request_type,
      "{MOTIVO}": reason,
      "{LINK}": link
    });
    await sendWhatsApp({ toE164: adminPhone, body });
  }

  flash(req,"success","Solicitud enviada. Se notificó al administrador (si está configurado).");
  res.redirect(`/requests/${requestId}`);
});

app.get("/requests/:id", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("view_requests"), async (req,res) => {
  const id = Number(req.params.id);
  const r = await q(
    `
    SELECT r.*,
      u.username as requested_by_username,
      d.username as decided_by_username,
      s.full_name as student_name,
      c.name as campus_name
    FROM change_requests r
    LEFT JOIN users u ON u.id=r.requested_by
    LEFT JOIN users d ON d.id=r.decided_by
    LEFT JOIN students s ON s.id=r.student_id
    LEFT JOIN campuses c ON c.id=r.campus_id
    WHERE r.id=$1`,
    [id]
  );
  const row = r.rows[0];
  if (!row) return res.status(404).send("No encontrado");
  // Authorization: admin or owner cajero
  if (req.session.user.role !== "ADMIN" && (Number(row.requested_by) !== Number(req.session.user.id) || !(req.session.user.campuses || []).map(Number).includes(Number(row.campus_id)))) return res.status(403).send("No autorizado");

  row.decided_at_fmt = row.decided_at ? dayjs(row.decided_at).format("DD/MM/YYYY HH:mm") : "";
  const body = await new Promise((resolve, reject) => {
    res.render("request_view", { r: row, user: req.session.user }, (err, html) => err ? reject(err) : resolve(html));
  });
  render(req,res,"layout", { title:`Solicitud #${id}`, active:"requests", body });
});

app.post("/requests/:id/decide", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const id=Number(req.params.id),decision=req.body.decision,note=String(req.body.decision_note||"").trim();
  if(!Number.isSafeInteger(id)||id<=0||!["APPROVE","REJECT"].includes(decision)||note.length>1000)return res.status(400).send("Decisión inválida.");
  try{
    const outcome=await financeTransaction(async c=>{
      const r=(await c.query("SELECT * FROM change_requests WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if(!r||r.status!=="PENDING")return {message:"Solicitud no disponible o ya decidida.",type:"warning"};
      const user=req.session.user;
      if(decision==="APPROVE"&&r.request_type==="CANCEL_PAYMENT"){
        await c.query("SELECT id FROM students WHERE id=$1 FOR UPDATE",[r.student_id]);
        const p=(await c.query("UPDATE payments SET status='CANCELED',canceled_by=$1,canceled_at=NOW(),cancel_reason=$2 WHERE id=$3 AND student_id=$4 AND status='CONFIRMED' RETURNING id,amount",[user.id,"Aprobado por Administración General. Solicitud #"+id,Number(r.payload.payment_id),r.student_id])).rows[0];
        if(!p)throw new Error("El pago no está vigente. No se modificó la solicitud.");
        await c.query("INSERT INTO audit_log(actor_user_id,action,entity,entity_id,details) VALUES($1,$2,$3,$4,$5)",[user.id,"APPROVE_CANCEL_PAYMENT","PAYMENT",p.id,{request_id:id,amount:p.amount}]);
        await c.query("INSERT INTO message_log(student_id,to_phone_e164,type,body,status) SELECT id,phone_e164,'CORRECCION',$2,'MANUAL' FROM students WHERE id=$1",[r.student_id,"Administración General autorizó la cancelación del pago PG-"+String(p.id).padStart(8,"0")+". Consulta el saldo vigente en el portal."]);
      }else if(decision==="APPROVE"&&!["CORRECT_PAYMENT","CHANGE_PACKAGE","APPLY_DISCOUNT"].includes(r.request_type))throw new Error("Tipo de solicitud no reconocido.");
      const manual=decision==="APPROVE"&&r.request_type!=="CANCEL_PAYMENT";
      if(manual&&!note)throw new Error("Indica cómo autorizaste o aplicaste el ajuste. Estos cambios se realizan manualmente desde Administración General.");
      await c.query("UPDATE change_requests SET status=$1,decided_by=$2,decided_at=NOW(),decision_note=$3 WHERE id=$4",[decision==="APPROVE"?"APPROVED":"REJECTED",user.id,note+(manual?" [Autorización administrativa; ajuste manual]":""),id]);
      await c.query("INSERT INTO audit_log(actor_user_id,action,entity,entity_id,details) VALUES($1,$2,$3,$4,$5)",[user.id,decision+"_REQUEST","REQUEST",id,{manual,decision_note:note}]);
      return {type:"success",message:decision==="REJECT"?"Solicitud rechazada.":manual?"Autorización registrada. El ajuste se realiza por separado desde Administración General.":"Solicitud aprobada y pago cancelado."};
    });
    flash(req,outcome.type,outcome.message);
  }catch(e){console.error("ITCC solicitud:",e.message);flash(req,"danger","No se aplicó la solicitud. Revisa el estado del pago y la decisión.");}
  res.redirect("/requests/"+id);
});

// Audit
app.get("/audit", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const r = await q(`
    SELECT 
      a.*,
      u.username AS actor_username
    FROM audit_log a
    LEFT JOIN users u ON u.id = a.actor_user_id
    ORDER BY a.created_at DESC
    LIMIT 200
  `);

  const rows = r.rows.map(x => ({
    ...x,
    created_at_fmt: dayjs(x.created_at).format("DD/MM/YYYY HH:mm")
  }));

  const body = await new Promise((resolve, reject) => {
    res.render("audit", { rows }, (err, html) => err ? reject(err) : resolve(html));
  });

  render(req,res,"layout", { title:"Auditoría", active:"audit", body });
});

// Notifications
app.get("/notifications", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const pending = await q(
    `SELECT r.id, r.request_type, r.created_at,
      u.username as requested_by_username,
      s.full_name as student_name,
      c.name as campus_name
     FROM change_requests r
     LEFT JOIN users u ON u.id=r.requested_by
     LEFT JOIN students s ON s.id=r.student_id
     LEFT JOIN campuses c ON c.id=r.campus_id
     WHERE r.status='PENDING'
     ORDER BY r.created_at DESC
     LIMIT 20`
  );
  const recent = await q(
    `SELECT a.*, u.username as actor_username
     FROM audit_log a
     LEFT JOIN users u ON u.id=a.actor_user_id
     ORDER BY a.created_at DESC
     LIMIT 20`
  );
  const p = pending.rows.map(x => ({ ...x, created_at_fmt: dayjs(x.created_at).format("DD/MM/YYYY HH:mm") }));
  const r = recent.rows.map(x => ({ ...x, created_at_fmt: dayjs(x.created_at).format("DD/MM/YYYY HH:mm") }));
  const body = await new Promise((resolve, reject) => {
    res.render("notifications", { pending: p, recent: r }, (err, html) => err ? reject(err) : resolve(html));
  });
  render(req,res,"layout", { title:"Notificaciones", active:"dashboard", body:'<a class="btn btn-primary mb-3" href="/finance/control">Ver alertas financieras y aclaraciones</a>'+body });
});
// ==========================================
// CONFIGURACION DE PUBLICACION DE BOLETOS
// ==========================================

async function ensureTicketPublicationSettings() {

  await q(`
    CREATE TABLE IF NOT EXISTS ticket_publication_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      portal_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await q(`
    INSERT INTO ticket_publication_settings (
      id,
      portal_enabled
    )
    VALUES (1, FALSE)
    ON CONFLICT (id) DO NOTHING
  `);

}

async function getTicketPublicationSettings() {

  await ensureTicketPublicationSettings();

  const result = await q(`
    SELECT portal_enabled, updated_at
    FROM ticket_publication_settings
    WHERE id = 1
  `);

  return result.rows[0];

}
// ==========================================
// AJUSTES GENERALES DEL SISTEMA
// ==========================================

app.get("/settings", requireAuth, requireRole("ADMIN"), async (req, res) => {

  const ticketPublication =
    await getTicketPublicationSettings();

  const body = await new Promise((resolve, reject) => {

    res.render("settings", {
      ticketPublication
    }, (err, html) => err ? reject(err) : resolve(html));

  });

  render(req, res, "layout", {
    title: "Ajustes",
    active: "settings",
    body
  });

});

// ==========================================
// ACTIVAR O DESACTIVAR BOLETOS DIGITALES
// ==========================================

app.post(
  "/settings/ticket-publication",
  requireAuth,
  requireRole("ADMIN"),
  async (req, res) => {

    await ensureTicketPublicationSettings();

    const enabled =
      req.body.portal_enabled === "true";

    await q(`
      UPDATE ticket_publication_settings
      SET portal_enabled = $1,
          updated_at = NOW()
      WHERE id = 1
    `, [enabled]);

    return res.redirect("/settings");

  }
);
// ==========================================
// AJUSTES - PAQUETES DE GRADUACION
// ==========================================

// ==========================================
// CONFIGURACION DE CEREMONIAS DE GRADUACION
// ==========================================

async function ensureGraduationSettingsTable() {
  await q(`
    CREATE TABLE IF NOT EXISTS graduation_event_settings (
      campus_id INTEGER NOT NULL REFERENCES campuses(id),
      period_id INTEGER NOT NULL REFERENCES graduation_periods(id),
      year_id INTEGER NOT NULL REFERENCES graduation_years(id),
      event_name VARCHAR(100) NOT NULL,
      generation_label VARCHAR(40) NOT NULL,
      event_date DATE NOT NULL,
      event_time TIME NOT NULL,
      venue VARCHAR(120) NOT NULL,
      address_line VARCHAR(300) NOT NULL,
      map_url TEXT,
      photo_url TEXT,
      student_name_mode VARCHAR(10) DEFAULT 'NONE',
      show_phone BOOLEAN DEFAULT false,
      recommendation TEXT,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (campus_id, period_id, year_id)
    )
  `);
}

async function getGraduationSettings(campusId, periodId, yearId) {
  if (!campusId || !periodId || !yearId) return null;

  await ensureGraduationSettingsTable();

  const result = await q(`
    SELECT *,
      TO_CHAR(event_date, 'YYYY-MM-DD') AS event_date,
      LEFT(event_time::text, 5) AS event_time
    FROM graduation_event_settings
    WHERE campus_id = $1
      AND period_id = $2
      AND year_id = $3
  `, [campusId, periodId, yearId]);

  return result.rows[0] || null;
}

function graduationSelectionId(value) {
  const id = Number(value);
  return Number.isInteger(id) &&
    id > 0 && id <= 2147483647 ? id : null;
}

const graduationPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1,
    fields: 20
  },
  fileFilter: (req, file, cb) => {
    const allowed = [
      "image/jpeg",
      "image/png",
      "image/webp"
    ];

    if (!allowed.includes(file.mimetype)) {
      return cb(new Error("Formato de imagen no permitido."));
    }

    cb(null, true);
  }
}).single("venue_photo");

// ==========================================
// MOSTRAR FORMULARIO DE CONFIGURACION
// ==========================================

app.get("/settings/graduation",
  requireAuth,
  requireRole("ADMIN"),
  async (req, res) => {
    try {

      await ensureGraduationSettingsTable();

      const [campuses, periods, years] = await Promise.all([
        q("SELECT id, name FROM campuses ORDER BY name"),
        q("SELECT id, name FROM graduation_periods ORDER BY id"),
        q("SELECT id, year FROM graduation_years ORDER BY year DESC")
      ]);

      const selection = {
        campus_id: graduationSelectionId(req.query.campus_id),
        period_id: graduationSelectionId(req.query.period_id),
        year_id: graduationSelectionId(req.query.year_id)
      };

      let config = null;

      const selectedCampus = campuses.rows.find(
        c => Number(c.id) === selection.campus_id
      );

      const selectedPeriod = periods.rows.find(
        p => Number(p.id) === selection.period_id
      );

      const selectedYear = years.rows.find(
        y => Number(y.id) === selection.year_id
      );

      if (selectedCampus && selectedPeriod && selectedYear) {

        config = await getGraduationSettings(
          selection.campus_id,
          selection.period_id,
          selection.year_id
        );

        if (!config) {
          config = {
            event_name: `Graduación ITCC ${selectedYear.year}`,
            generation_label: String(selectedYear.year),
            event_date: "",
            event_time: "",
            venue: "",
            address_line: "",
            map_url: "",
            photo_url: "",
            student_name_mode: "NONE",
            show_phone: false,
            recommendation:
              "Presenta tu boleto digital o impreso al ingresar."
          };
        }
      }
const savedCeremonies = await q(`
  SELECT
    g.*,
    c.name AS campus_name,
    p.name AS period_name,
    y.year AS graduation_year,
    TO_CHAR(g.event_date, 'DD/MM/YYYY') AS event_date_text,
    TO_CHAR(g.event_date + g.event_time, 'HH12:MI AM') AS event_time_text
  FROM graduation_event_settings g
  JOIN campuses c ON c.id = g.campus_id
  JOIN graduation_periods p ON p.id = g.period_id
  JOIN graduation_years y ON y.id = g.year_id
  ORDER BY g.event_date DESC, c.name ASC
`);

const body = await new Promise((resolve, reject) => {
  res.render("settings_graduation", {
    campuses: campuses.rows,
    periods: periods.rows,
    years: years.rows,
    selection,
    config,
    savedCeremonies: savedCeremonies.rows
  }, (err, html) => err ? reject(err) : resolve(html));
});

      render(req, res, "layout", {
        title: "Configuración de graduaciones",
        active: "settings",
        body
      });

    } catch (err) {
      console.error("Error en configuración de graduación:", err);
      res.status(500).send("Error al cargar la configuración.");
    }
  }
);

// ==========================================
// GUARDAR CONFIGURACION DE GRADUACION
// ==========================================

app.post("/settings/graduation",
  requireAuth,
  requireRole("ADMIN"),

  (req, res, next) => {
    graduationPhotoUpload(req, res, err => {
      if (err) {
        flash(req, "danger",
          "Selecciona una imagen JPG, PNG o WEBP de máximo 5 MB.");
        return res.redirect("/settings/graduation");
      }
      next();
    });
  },

  async (req, res) => {
    try {

      await ensureGraduationSettingsTable();

      const b = req.body;

      const campusId = graduationSelectionId(b.campus_id);
      const periodId = graduationSelectionId(b.period_id);
      const yearId = graduationSelectionId(b.year_id);

      if (!campusId || !periodId || !yearId) {
        return res.status(400).send("Ceremonia no válida.");
      }

      const selectionCheck = await q(`
        SELECT 1
        FROM campuses c
        CROSS JOIN graduation_periods p
        CROSS JOIN graduation_years y
        WHERE c.id = $1
          AND p.id = $2
          AND y.id = $3
      `, [campusId, periodId, yearId]);

      if (!selectionCheck.rows[0]) {
        return res.status(400).send("Ceremonia no encontrada.");
      }

      const eventName = String(b.event_name || "").trim();
      const generation = String(b.generation_label || "").trim();
      const eventDate = String(b.event_date || "");
      const eventTime = String(b.event_time || "");
      const venue = String(b.venue || "").trim();
      const address = String(b.address_line || "").trim();
      const mapUrl = String(b.map_url || "").trim();
      const recommendation = String(b.recommendation || "").trim();

      const nameMode = ["NONE", "FIRST", "FULL"]
        .includes(b.student_name_mode)
        ? b.student_name_mode
        : "NONE";

      const showPhone = b.show_phone === "1";

    const errors = [];

if (!eventName || eventName.length > 100) {
  errors.push("Revisa el nombre de la ceremonia.");
}

if (!generation || generation.length > 40) {
  errors.push("Revisa la generación.");
}

if (!venue || venue.length > 120) {
  errors.push("Revisa el nombre del recinto.");
}

if (address.length > 300) {
  errors.push("La dirección supera los 300 caracteres.");
}

if (!address && !mapUrl) {
  errors.push("Agrega una dirección o una liga de Google Maps.");
}

if (recommendation.length > 500) {
  errors.push("Las indicaciones superan los 500 caracteres.");
}

if (mapUrl.length > 1000) {
  errors.push("La liga de ubicación es demasiado larga.");
}

if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) {
  errors.push("Revisa la fecha de graduación.");
}

if (!/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,6})?)?$/.test(eventTime)) {
  errors.push("Revisa el horario de graduación.");
}

if (errors.length > 0) {
  return res.status(400).type("text/plain").send(
    "No se guardó la configuración.\n\n" +
    errors.join("\n") +
    "\n\nRegresa al formulario y corrige los campos indicados."
  );
}

      if (mapUrl) {
        try {
          const url = new URL(mapUrl);
          if (url.protocol !== "https:") throw new Error();
        } catch {
          return res.status(400).send("La liga de ubicación no es válida.");
        }
      }

      let photoUrl = null;
      let changePhoto = b.remove_photo === "1";

      if (req.file) {

        const uploaded = await new Promise((resolve, reject) => {
          const stream = cloudinary.uploader.upload_stream({
            folder: "graduaciones/recintos",
            resource_type: "image",
            allowed_formats: ["jpg", "jpeg", "png", "webp"]
          }, (err, result) => {
            if (err) return reject(err);
            resolve(result);
          });

          stream.end(req.file.buffer);
        });

        photoUrl = uploaded.secure_url;
        changePhoto = true;
      }

      await q(`
        INSERT INTO graduation_event_settings (
          campus_id,
          period_id,
          year_id,
          event_name,
          generation_label,
          event_date,
          event_time,
          venue,
          address_line,
          map_url,
          photo_url,
          student_name_mode,
          show_phone,
          recommendation
        )
        VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12, $13, $14
        )
        ON CONFLICT (campus_id, period_id, year_id)
        DO UPDATE SET
          event_name = EXCLUDED.event_name,
          generation_label = EXCLUDED.generation_label,
          event_date = EXCLUDED.event_date,
          event_time = EXCLUDED.event_time,
          venue = EXCLUDED.venue,
          address_line = EXCLUDED.address_line,
          map_url = EXCLUDED.map_url,
          photo_url = CASE
            WHEN $15::boolean THEN EXCLUDED.photo_url
            ELSE graduation_event_settings.photo_url
          END,
          student_name_mode = EXCLUDED.student_name_mode,
          show_phone = EXCLUDED.show_phone,
          recommendation = EXCLUDED.recommendation,
          updated_at = NOW()
      `, [
        campusId,
        periodId,
        yearId,
        eventName,
        generation,
        eventDate,
        eventTime,
        venue,
        address,
        mapUrl || null,
        photoUrl,
        nameMode,
        showPhone,
        recommendation,
        changePhoto
      ]);

      flash(req, "success",
        "Configuración de graduación guardada correctamente.");

      return res.redirect(
        `/settings/graduation?campus_id=${campusId}&period_id=${periodId}&year_id=${yearId}`
      );

    } catch (err) {
      console.error("Error guardando graduación:", err);
      res.status(500).send("No fue posible guardar la configuración.");
    }
  }
);

// ==========================================
// PAQUETES DE GRADUACION
// ==========================================

// ==========================================
// ADMINISTRACION DE PAQUETES DE GRADUACION
// ==========================================

app.get("/settings/packages", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {

    const result = await q(`
      SELECT
        p.id,
        p.name,
        p.cost,
        p.active,
        COUNT(s.id)::int AS total_students
      FROM packages p
      LEFT JOIN students s ON s.package_id = p.id
      GROUP BY p.id, p.name, p.cost, p.active
      ORDER BY p.id ASC
    `);

    const escapeHtml = value => String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");

    const rows = result.rows.map(p => `
      <tr>

        <td>
          <strong>${escapeHtml(p.name)}</strong>
        </td>

        <td>
          $${Number(p.cost).toFixed(2)}
        </td>

        <td>
          ${p.active ? "Activo" : "Inactivo"}
        </td>

        <td>${p.total_students}</td>

        <td>

          <details>
            <summary class="btn btn-sm btn-primary">
              Editar
            </summary>

            <form method="post"
              action="/settings/packages/${p.id}/price"
              class="mt-3">

              <label class="form-label">
                Nuevo precio
              </label>

              <input type="number"
                name="cost"
                class="form-control mb-3"
                min="0.01"
                max="99999999.99"
                step="0.01"
                value="${Number(p.cost).toFixed(2)}"
                required>

              ${p.total_students > 0 ? `
                <div class="alert alert-warning small">
                  Este paquete tiene alumnos registrados.
                  El nuevo precio modificara sus saldos.
                </div>

                <label class="form-check-label mb-3">
                  <input type="checkbox"
                    name="apply_existing"
                    value="1">
                  Aplicar el precio a los alumnos registrados.
                </label>
              ` : ""}

              <button type="submit"
                class="btn btn-success btn-sm">
                Guardar precio
              </button>

            </form>

          </details>

        </td>

      </tr>
    `).join("");

    const body = `
      <h3>Paquetes de graduacion</h3>

<p class="text-muted">
  Administra los paquetes y precios de graduación.
</p>

<a href="/settings"
  class="btn btn-outline-secondary mb-3">
  Regresar
</a>

<details class="card mb-3">

  <summary class="btn btn-success">
    + Nuevo paquete
  </summary>

  <div class="card-body">

    <form method="post"
      action="/settings/packages/new">

      <h5>Registrar nuevo paquete</h5>

      <div class="row g-3">

        <div class="col-md-6">

          <label class="form-label">
            Nombre del paquete
          </label>

          <input type="text"
            name="name"
            class="form-control"
            placeholder="Ejemplo: Paquete 3"
            maxlength="100"
            required>

        </div>

        <div class="col-md-6">

          <label class="form-label">
            Precio del paquete
          </label>

          <input type="number"
            name="cost"
            class="form-control"
            placeholder="0.00"
            min="0.01"
            max="99999999.99"
            step="0.01"
            required>

        </div>

      </div>

      <div class="form-check mt-3">

        <input type="checkbox"
          class="form-check-input"
          name="active"
          id="new_package_active"
          value="1"
          checked>

        <label class="form-check-label"
          for="new_package_active">
          Paquete activo
        </label>

      </div>

      <button type="submit"
        class="btn btn-success mt-3">
        Guardar nuevo paquete
      </button>

    </form>

  </div>

</details>

      <div class="card">
        <div class="card-body">

          <div class="table-responsive">

            <table class="table table-bordered align-middle">

              <thead class="table-light">
                <tr>
                  <th>Paquete</th>
                  <th>Precio</th>
                  <th>Estado</th>
                  <th>Alumnos</th>
                  <th>Acciones</th>
                </tr>
              </thead>

              <tbody>
                ${rows || '<tr><td colspan="5">No hay paquetes registrados.</td></tr>'}
              </tbody>

            </table>

          </div>

        </div>
      </div>
    `;

    render(req, res, "layout", {
      title: "Paquetes de graduacion",
      active: "settings",
      body
    });

  } catch (err) {
    console.error("Error consultando paquetes:", err);
    res.status(500).send("Error al consultar paquetes.");
  }
});

// ==========================================
// GUARDAR NUEVO PRECIO DEL PAQUETE
// ==========================================

app.post("/settings/packages/:id/price",
  requireAuth,
  requireRole("ADMIN"),
  async (req, res) => {

    const packageId = Number(req.params.id);
    const cost = String(req.body.cost || "").trim();

    if (
      !Number.isInteger(packageId) ||
      packageId <= 0 ||
      !/^\d{1,8}(\.\d{1,2})?$/.test(cost) ||
      Number(cost) <= 0
    ) {
      flash(req, "danger", "Ingresa un precio valido.");
      return res.redirect("/settings/packages");
    }

    let client;

    try {

      const { pool } = await import("./db.js");
      client = await pool.connect();

      await client.query("BEGIN");

      await client.query(
        "SET LOCAL lock_timeout = '5s'"
      );

      await client.query(
        "LOCK TABLE students IN SHARE ROW EXCLUSIVE MODE"
      );

      const packageResult = await client.query(`
        SELECT id, name, cost
        FROM packages
        WHERE id = $1
        FOR UPDATE
      `, [packageId]);

      const currentPackage = packageResult.rows[0];

      if (!currentPackage) {
        throw new Error("Paquete no encontrado.");
      }

      if (Number(currentPackage.cost) === Number(cost)) {
        await client.query("ROLLBACK");

        flash(req, "info", "El precio no ha cambiado.");

        return res.redirect("/settings/packages");
      }

      const assigned = await client.query(`
        SELECT COUNT(*)::int AS total
        FROM students
        WHERE package_id = $1
      `, [packageId]);

      const totalStudents = assigned.rows[0].total;

      if (
        totalStudents > 0 &&
        req.body.apply_existing !== "1"
      ) {

        await client.query("ROLLBACK");

        flash(req, "warning",
          "Debes confirmar la actualizacion del precio de los alumnos registrados.");

        return res.redirect("/settings/packages");
      }

      await client.query(`
        UPDATE packages
        SET cost = $1
        WHERE id = $2
      `, [cost, packageId]);

      await client.query(`
        UPDATE students
        SET contracted_package_price = $1
        WHERE package_id = $2
      `, [cost, packageId]);

      await client.query(`
        INSERT INTO audit_log (
          actor_user_id,
          action,
          entity,
          entity_id,
          details
        )
        VALUES ($1, $2, $3, $4, $5)
      `, [
        req.session.user.id,
        "UPDATE_PACKAGE_PRICE",
        "PACKAGE",
        packageId,
        {
          previous_cost: currentPackage.cost,
          new_cost: cost,
          students_updated: totalStudents
        }
      ]);

      await client.query("COMMIT");

      flash(req, "success",
        "Precio del paquete actualizado correctamente.");

      return res.redirect("/settings/packages");

    } catch (err) {

      if (client) {
        await client.query("ROLLBACK").catch(() => {});
      }

      console.error("Error actualizando precio:", err);

      flash(req, "danger",
        "No fue posible actualizar el precio.");

      return res.redirect("/settings/packages");

    } finally {

      if (client) client.release();

    }
  }
);

// ==========================================
// CREAR NUEVO PAQUETE DE GRADUACION
// ==========================================

app.post("/settings/packages/new",
  requireAuth,
  requireRole("ADMIN"),
  async (req, res) => {

    const name = String(req.body.name || "").trim();
    const cost = String(req.body.cost || "").trim();
    const active = req.body.active === "1";

    if (
      !name ||
      name.length > 100 ||
      !/^\d{1,8}(\.\d{1,2})?$/.test(cost) ||
      Number(cost) <= 0
    ) {

      flash(req, "danger",
        "Ingresa un nombre y un precio válido.");

      return res.redirect("/settings/packages");

    }

    let client;

    try {

      const { pool } = await import("./db.js");

      client = await pool.connect();

      await client.query("BEGIN");

      const result = await client.query(`
        INSERT INTO packages (
          name,
          cost,
          active
        )
        SELECT $1::text, $2::numeric, $3::boolean
        WHERE NOT EXISTS (
          SELECT 1
          FROM packages
          WHERE LOWER(name) = LOWER($1)
        )
        ON CONFLICT (name) DO NOTHING
        RETURNING id, name, cost
      `, [
        name,
        cost,
        active
      ]);

      if (!result.rows[0]) {

        await client.query("ROLLBACK");

        flash(req, "warning",
          "Ya existe un paquete con ese nombre.");

        return res.redirect("/settings/packages");

      }

      const newPackage = result.rows[0];

      await client.query(`
        INSERT INTO audit_log (
          actor_user_id,
          action,
          entity,
          entity_id,
          details
        )
        VALUES ($1, $2, $3, $4, $5)
      `, [
        req.session.user.id,
        "CREATE_PACKAGE",
        "PACKAGE",
        newPackage.id,
        {
          name,
          cost,
          active
        }
      ]);

      await client.query("COMMIT");

      flash(req, "success",
        "Nuevo paquete registrado correctamente.");

      return res.redirect("/settings/packages");

    } catch (err) {

      if (client) {
        await client.query("ROLLBACK").catch(() => {});
      }

      console.error("Error creando paquete:", err);

      flash(req, "danger",
        "No fue posible registrar el paquete.");

      return res.redirect("/settings/packages");

    } finally {

      if (client) client.release();

    }

  }
);

// ==========================================
// MANTENIMIENTO POR PERIODO Y ANIO
// ==========================================

app.get("/settings/maintenance",
  requireAuth,
  requireRole("ADMIN"),
  async (req, res) => {

    try {

      const [periods, years] = await Promise.all([
        q("SELECT id, name FROM graduation_periods ORDER BY id"),
        q("SELECT id, year FROM graduation_years ORDER BY year DESC")
      ]);

      const periodId = String(req.query.period_id || "");
      const yearId = String(req.query.year_id || "");

      const escapeHtml = value => String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");

      const period = periods.rows.find(
        p => String(p.id) === periodId
      );

      const year = years.rows.find(
        y => String(y.id) === yearId
      );

      const periodOptions = periods.rows.map(p => `
        <option value="${p.id}"
          ${String(p.id) === periodId ? "selected" : ""}>
          ${escapeHtml(p.name)}
        </option>
      `).join("");

      const yearOptions = years.rows.map(y => `
        <option value="${y.id}"
          ${String(y.id) === yearId ? "selected" : ""}>
          ${y.year}
        </option>
      `).join("");

      let summary = "";

      if (period && year) {

        const result = await q(`
          WITH selected_students AS (
            SELECT id
            FROM students
            WHERE period_id = $1
              AND year_id = $2
          ),
          selected_tickets AS (
            SELECT id
            FROM graduation_tickets
            WHERE student_id IN (
              SELECT id FROM selected_students
            )
          )

          SELECT

          (SELECT COUNT(*)
            FROM selected_students) AS students,

          (SELECT COUNT(*)
            FROM student_accounts
            WHERE student_id IN (
              SELECT id FROM selected_students
            )) AS accounts,

          (SELECT COUNT(*)
            FROM users
            WHERE role = 'STUDENT'
              AND id IN (
                SELECT user_id
                FROM student_accounts
                WHERE student_id IN (
                  SELECT id FROM selected_students
                )
              )) AS users,

          (SELECT COUNT(*)
            FROM payments
            WHERE student_id IN (
              SELECT id FROM selected_students
            )) AS payments,

          (SELECT COUNT(*)
            FROM expenses
            WHERE period_id = $1
              AND year_id = $2) AS expenses,

          (SELECT COUNT(*)
            FROM graduation_refunds
            WHERE student_id IN (
              SELECT id FROM selected_students
            )) AS refunds,

          (SELECT COUNT(*)
            FROM extra_ticket_sales
            WHERE student_id IN (
              SELECT id FROM selected_students
            )) AS extras,

          (SELECT COUNT(*)
            FROM selected_tickets) AS tickets,

          (SELECT COUNT(*)
            FROM graduation_ticket_logs
            WHERE ticket_id IN (
              SELECT id FROM selected_tickets
            )) AS ticket_logs,

          (SELECT COUNT(*)
            FROM change_requests
            WHERE student_id IN (
              SELECT id FROM selected_students
            )) AS requests,

          (SELECT COUNT(*)
            FROM message_log
            WHERE student_id IN (
              SELECT id FROM selected_students
            )) AS messages,

          (SELECT COUNT(*)
            FROM graduation_download_links
            WHERE student_id IN (
              SELECT id FROM selected_students
            )) AS links

        `, [periodId, yearId]);

        const d = result.rows[0];

        const items = [

          ["students", "Alumnos registrados",
            Number(d.students)],

          ["users", "Usuarios y cuentas de alumnos",
            Number(d.users) + Number(d.accounts)],

          ["payments", "Pagos y abonos",
            Number(d.payments)],

          ["expenses", "Gastos y egresos",
            Number(d.expenses)],

          ["refunds", "Devoluciones",
            Number(d.refunds)],

          ["extras", "Ventas de boletos adicionales",
            Number(d.extras)],

          ["tickets", "Boletos y registros de escaneo",
            Number(d.tickets) + Number(d.ticket_logs)],

          ["requests", "Solicitudes administrativas",
            Number(d.requests)],

          ["messages", "Historial de mensajes",
            Number(d.messages)],

          ["links", "Ligas privadas de descarga",
            Number(d.links)]

        ];

        const allowed = items.map(i => i[0]);

        const received = Array.isArray(req.query.items)
          ? req.query.items
          : req.query.items
            ? [req.query.items]
            : [];

        const selected = new Set(
          received.filter(i => allowed.includes(i))
        );

        if (req.query.select_all === "1") {
          allowed.forEach(i => selected.add(i));
        }

        if (req.query.clear === "1") {
          selected.clear();
        }

        if (selected.has("students")) {

          allowed
            .filter(i => i !== "expenses")
            .forEach(i => selected.add(i));

        }

        if (selected.has("tickets") ||
            selected.has("extras")) {

          selected.add("tickets");
          selected.add("extras");
          selected.add("links");

        }
const selectedTotal = items
  .filter(i => selected.has(i[0]))
  .reduce((sum, i) => sum + i[2], 0);

let maintenanceActions = "";

req.session.maintenancePlan = null;

if (selectedTotal > 0) {

  const token = crypto.randomBytes(32).toString("hex");

  req.session.maintenancePlan = {
    token,
    periodId,
    yearId,
    keys: [...selected],
    expected: Object.fromEntries(
      items
        .filter(i => selected.has(i[0]))
        .map(i => [i[0], i[2]])
    ),
    expires: Date.now() + 30 * 60 * 1000,
    backupHash: null
  };

  maintenanceActions = `

    <hr>

    <h5>Respaldo y eliminación definitiva</h5>

    <form method="post"
      action="/settings/maintenance/execute">

      <input type="hidden"
        name="token"
        value="${token}">

      <button type="submit"
        name="action"
        value="backup"
        formnovalidate
        class="btn btn-outline-primary mb-3">
        Descargar respaldo
      </button>

      <div class="alert alert-danger">
        La eliminación es irreversible desde el portal.
        Verifica el periodo y descarga el respaldo antes
        de continuar.
      </div>

      <div class="form-check mb-3">

        <input type="checkbox"
          name="backup_confirmed"
          value="1"
          id="backup_confirmed"
          class="form-check-input"
          required>

        <label for="backup_confirmed">
          Confirmo que descargué y guardé el respaldo.
        </label>

      </div>

      <label>Contraseña de administrador</label>

      <input type="password"
        name="password"
        class="form-control mb-3"
        autocomplete="current-password"
        required>

      <label>Escribe ELIMINAR para confirmar</label>

      <input type="text"
        name="confirmation"
        class="form-control mb-3"
        autocomplete="off"
        required>

      <button type="submit"
        name="action"
        value="delete"
        class="btn btn-danger">
        Eliminar registros seleccionados
      </button>

    </form>

  `;

}

        summary = `

          <div class="card mt-3">
            <div class="card-body">

              <h5>Seleccionar información</h5>

              <p>
                ${escapeHtml(period.name)}
                / ${year.year}
              </p>

              <form method="get"
                action="/settings/maintenance">

                <input type="hidden"
                  name="period_id"
                  value="${period.id}">

                <input type="hidden"
                  name="year_id"
                  value="${year.id}">

                <button type="submit"
                  name="select_all"
                  value="1"
                  class="btn btn-primary mb-3">

                  Seleccionar todo

                </button>

                <button type="submit"
                  name="clear"
                  value="1"
                  class="btn btn-outline-secondary mb-3">

                  Quitar selección

                </button>

                <table class="table table-bordered align-middle">

                  <thead class="table-light">
                    <tr>
                      <th>Seleccionar</th>
                      <th>Información</th>
                      <th>Registros</th>
                    </tr>
                  </thead>

                  <tbody>

                    ${items.map(i => `

                      <tr>

                        <td>

                          <input type="checkbox"
                            class="form-check-input"
                            name="items"
                            value="${i[0]}"
                            id="maintenance_${i[0]}"
                            ${selected.has(i[0])
                              ? "checked" : ""}>

                        </td>

                        <td>

                          <label for="maintenance_${i[0]}">
                            ${i[1]}
                          </label>

                        </td>

                        <td>${i[2]}</td>

                      </tr>

                    `).join("")}

                  </tbody>

                </table>

                <div class="small text-muted mb-3">
                  Usuarios de alumnos: ${Number(d.users)}.
                  Cuentas vinculadas: ${Number(d.accounts)}.
                  Boletos: ${Number(d.tickets)}.
                  Registros de escaneo: ${Number(d.ticket_logs)}.
                </div>

                <button type="submit"
                  class="btn btn-outline-primary mb-3">

                  Revisar selección

                </button>

                <div class="alert alert-info">

                  Apartados seleccionados:
                  <strong>${selected.size}</strong>

                  <br>

                  Registros seleccionados:
                  <strong>${selectedTotal}</strong>

                </div>

                <div class="alert alert-warning">

                  Si seleccionas alumnos, también se
                  incluirán sus registros vinculados.

                  Los gastos se seleccionan por separado.

                  Los boletos, sus ventas adicionales,
                  escaneos y ligas se revisan en conjunto.

                  <br><br>
Revisa cuidadosamente los registros seleccionados
antes de continuar.

</div>

</form>

${maintenanceActions}

            </div>
          </div>
        `;

      }

      const body = `

        <h3>Mantenimiento del sistema</h3>

        <p class="text-muted">
          Limpieza de registros por periodo y año.
        </p>

        <a href="/settings"
          class="btn btn-outline-secondary mb-3">
          Regresar
        </a>

        <div class="card">
          <div class="card-body">

            <form method="get"
              action="/settings/maintenance">

              <div class="row g-3">

                <div class="col-md-6">

                  <label>Periodo</label>

                  <select name="period_id"
                    class="form-select" required>

                    <option value="">
                      Seleccionar periodo
                    </option>

                    ${periodOptions}

                  </select>

                </div>

                <div class="col-md-6">

                  <label>Año</label>

                  <select name="year_id"
                    class="form-select" required>

                    <option value="">
                      Seleccionar año
                    </option>

                    ${yearOptions}

                  </select>

                </div>

              </div>

              <button type="submit"
                class="btn btn-primary mt-3">

                Consultar registros

              </button>

            </form>

          </div>
        </div>

        ${summary}

      `;

      render(req, res, "layout", {
        title: "Mantenimiento del sistema",
        active: "settings",
        body
      });

    } catch (err) {

      console.error(
        "Error en mantenimiento:", err
      );

      res.status(500).send(
        "No fue posible consultar los registros."
      );

    }

  }
);
// ==========================================
// EJECUTAR MANTENIMIENTO DEL SISTEMA
// ==========================================

app.post("/settings/maintenance/execute",
  requireAuth,
  requireRole("ADMIN"),
  async (req, res) => {

    const plan = req.session.maintenancePlan;
    const action = req.body.action;

    if (
      !plan ||
      plan.token !== req.body.token ||
      Date.now() > plan.expires ||
      !["backup", "delete"].includes(action)
    ) {
      return res.status(400).send(
        "Seleccion expirada. Regresa a mantenimiento."
      );
    }

    const keys = new Set(plan.keys);

    if (action === "delete") {

      if (
        !plan.backupHash ||
        req.body.backup_confirmed !== "1" ||
        req.body.confirmation !== "ELIMINAR"
      ) {
        return res.status(400).send(
          "Descarga el respaldo y confirma la eliminacion."
        );
      }

    }

    let client;

    try {

      const { pool } = await import("./db.js");
      client = await pool.connect();

      await client.query("BEGIN");

      await client.query(
        "SET LOCAL lock_timeout = '5s'"
      );

      await client.query(`
        LOCK TABLE
          students,
          student_accounts,
          users,
          user_campuses,
          payments,
          expenses,
          graduation_refunds,
          extra_ticket_sales,
          graduation_tickets,
          graduation_ticket_logs,
          change_requests,
          message_log,
          graduation_download_links,
          audit_log
        IN SHARE ROW EXCLUSIVE MODE
      `);

      const admin = await client.query(`
        SELECT password_hash
        FROM users
        WHERE id = $1
          AND role = 'ADMIN'
          AND active = true
      `, [req.session.user.id]);

      if (!admin.rows[0]) {
        throw new Error("Administrador no autorizado.");
      }

      if (action === "delete") {

        const validPassword = await bcrypt.compare(
          String(req.body.password || ""),
          admin.rows[0].password_hash
        );

        if (!validPassword) {
          throw new Error("Contrasena incorrecta.");
        }

      }

      const scope = await client.query(`
        SELECT id
        FROM students
        WHERE period_id = $1
          AND year_id = $2
        ORDER BY id
      `, [plan.periodId, plan.yearId]);

      const studentIds = scope.rows.map(r => r.id);

      const accounts = await client.query(`
        SELECT u.id
        FROM users u
        JOIN student_accounts sa
          ON sa.user_id = u.id
        WHERE sa.student_id = ANY($1::int[])
          AND u.role = 'STUDENT'
        ORDER BY u.id
      `, [studentIds]);

      const userIds = accounts.rows.map(r => r.id);

      const tickets = await client.query(`
        SELECT id
        FROM graduation_tickets
        WHERE student_id = ANY($1::int[])
        ORDER BY id
      `, [studentIds]);

      const ticketIds = tickets.rows.map(r => r.id);

      const steps = [];

      const add = (table, condition, params, order, group) => {
        steps.push({
          table,
          condition,
          params,
          order,
          group
        });
      };

      if (keys.has("requests")) {
        add("change_requests",
          "student_id = ANY($1::int[])",
          [studentIds], "id", "requests");
      }

      if (keys.has("messages")) {
        add("message_log",
          "student_id = ANY($1::int[])",
          [studentIds], "id", "messages");
      }

      if (keys.has("links")) {
        add("graduation_download_links",
          "student_id = ANY($1::int[])",
          [studentIds], "token_hash", "links");
      }

      if (keys.has("tickets")) {

        add("graduation_ticket_logs",
          "ticket_id = ANY($1::int[])",
          [ticketIds], "id", "tickets");

        add("graduation_tickets",
          "student_id = ANY($1::int[])",
          [studentIds], "id", "tickets");

      }

      if (keys.has("extras")) {
        add("extra_ticket_sales",
          "student_id = ANY($1::int[])",
          [studentIds], "id", "extras");
      }

      if (keys.has("refunds")) {
        add("graduation_refunds",
          "student_id = ANY($1::int[])",
          [studentIds], "id", "refunds");
      }

      if (keys.has("payments")) {
        add("payments",
          "student_id = ANY($1::int[])",
          [studentIds], "id", "payments");
      }

      if (keys.has("users")) {

        add("student_accounts",
          "student_id = ANY($1::int[])",
          [studentIds], "student_id", "users");

        add("user_campuses",
          "user_id = ANY($1::int[])",
          [userIds], "user_id, campus_id", null);

        add("users",
          "id = ANY($1::int[]) AND role = 'STUDENT'",
          [userIds], "id", "users");

      }

      if (keys.has("expenses")) {
        add("expenses",
          "period_id = $1 AND year_id = $2",
          [plan.periodId, plan.yearId],
          "id", "expenses");
      }

      if (keys.has("students")) {
        add("students",
          "id = ANY($1::int[])",
          [studentIds], "id", "students");
      }

      const records = {};
      const counts = {};

      for (const step of steps) {

        const result = await client.query(
          `SELECT *
           FROM ${step.table}
           WHERE ${step.condition}
           ORDER BY ${step.order}`,
          step.params
        );

        records[step.table] = result.rows;

        if (step.group) {
          counts[step.group] =
            (counts[step.group] || 0) + result.rowCount;
        }

      }

      for (const key of plan.keys) {

        if ((counts[key] || 0) !== plan.expected[key]) {
          throw new Error(
            "Los registros cambiaron. Revisa nuevamente la seleccion."
          );
        }

      }

      if (keys.has("users")) {

        const auditLinks = await client.query(`
          SELECT id, actor_user_id
          FROM audit_log
          WHERE actor_user_id = ANY($1::int[])
          ORDER BY id
        `, [userIds]);

        records.audit_actor_links = auditLinks.rows;

      }

      const snapshot = {
        period_id: plan.periodId,
        year_id: plan.yearId,
        selection: plan.keys,
        student_ids: studentIds,
        records
      };

      const backupHash = crypto
        .createHash("sha256")
        .update(JSON.stringify(snapshot))
        .digest("hex");

      if (action === "backup") {

        await client.query("COMMIT");

        plan.backupHash = backupHash;

        await new Promise((resolve, reject) => {
          req.session.save(err =>
            err ? reject(err) : resolve()
          );
        });

        res.setHeader("Cache-Control", "no-store");

        res.attachment(
          `respaldo-periodo-${plan.periodId}-anio-${plan.yearId}.json`
        );

        return res.type("application/json").send(
          JSON.stringify(snapshot, null, 2)
        );

      }

      if (plan.backupHash !== backupHash) {
        throw new Error(
          "La informacion cambio desde el respaldo. Descarga uno nuevo."
        );
      }

      if (keys.has("payments") && !keys.has("students")) {

        const dependencies = await client.query(`
          SELECT
            EXISTS(
              SELECT 1 FROM graduation_tickets
              WHERE student_id = ANY($1::int[])
            ) AS tickets,
            EXISTS(
              SELECT 1 FROM extra_ticket_sales
              WHERE student_id = ANY($1::int[])
            ) AS extras,
            EXISTS(
              SELECT 1 FROM graduation_refunds
              WHERE student_id = ANY($1::int[])
            ) AS refunds,
            EXISTS(
              SELECT 1 FROM change_requests
              WHERE student_id = ANY($1::int[])
            ) AS requests
        `, [studentIds]);

        const dep = dependencies.rows[0];

        if (
          (dep.tickets && !keys.has("tickets")) ||
          (dep.extras && !keys.has("extras")) ||
          (dep.refunds && !keys.has("refunds")) ||
          (dep.requests && !keys.has("requests"))
        ) {
          throw new Error(
            "Para borrar pagos incluye sus boletos, extras, devoluciones y solicitudes existentes."
          );
        }

      }

      if (keys.has("users")) {

        await client.query(`
          UPDATE audit_log
          SET actor_user_id = NULL
          WHERE actor_user_id = ANY($1::int[])
        `, [userIds]);

      }

      const deleted = {};

      for (const step of steps) {

        const result = await client.query(
          `DELETE FROM ${step.table}
           WHERE ${step.condition}`,
          step.params
        );

        deleted[step.table] = result.rowCount;

      }

      await client.query(`
        INSERT INTO audit_log (
          actor_user_id,
          action,
          entity,
          details
        )
        VALUES ($1, $2, $3, $4)
      `, [
        req.session.user.id,
        "MAINTENANCE_DELETE",
        "PERIOD",
        {
          period_id: plan.periodId,
          year_id: plan.yearId,
          deleted
        }
      ]);

      await client.query("COMMIT");

      req.session.maintenancePlan = null;

      flash(req, "success",
        "Limpieza de registros realizada correctamente.");

      return res.redirect("/settings/maintenance");

    } catch (err) {

      if (client) {
        await client.query("ROLLBACK").catch(() => {});
      }

      console.error("Error en mantenimiento:", err);

      return res.status(400).type("text/plain").send(
        "No se completo el mantenimiento. " +
        "Regresa y revisa la seleccion. " +
        "Si existe un error de base de datos, consulta Render."
      );

    } finally {

      if (client) client.release();

    }

  }
);

// Careers settings
app.get("/settings/careers", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const r = await q(`SELECT * FROM careers ORDER BY active DESC, name ASC`);

  const body = await new Promise((resolve, reject) => {
    res.render("settings_careers", {
      careers: r.rows
    }, (err, html) => err ? reject(err) : resolve(html));
  });

  render(req,res,"layout", { title:"Ajustes - Carreras", active:"settings", body });
});

app.post("/settings/careers/new", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const { name } = req.body;

  if (!name || !name.trim()) {
    flash(req,"danger","Debes escribir el nombre de la carrera.");
    return res.redirect("/settings/careers");
  }

  await q(
    `INSERT INTO careers(name, active) VALUES ($1, true)
     ON CONFLICT (name) DO NOTHING`,
    [name.trim()]
  );

  await audit(req, "CREATE_CAREER", "CAREER", null, { name: name.trim() });
  flash(req,"success","Carrera agregada correctamente.");
  res.redirect("/settings/careers");
});
// Campuses settings
app.get("/settings/campuses", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const r = await q(`SELECT * FROM campuses ORDER BY active DESC, name ASC`);

  const body = await new Promise((resolve, reject) => {
    res.render("settings_campuses", {
      campuses: r.rows
    }, (err, html) => err ? reject(err) : resolve(html));
  });

  render(req,res,"layout", { title:"Ajustes - Campus", active:"settings", body });
});

app.post("/settings/campuses/new", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const { name } = req.body;

  if (!name || !name.trim()) {
    flash(req,"danger","Debes escribir el nombre del campus.");
    return res.redirect("/settings/campuses");
  }

  await q(
    `INSERT INTO campuses(name, active) VALUES ($1, true)
     ON CONFLICT (name) DO NOTHING`,
    [name.trim()]
  );

  await audit(req, "CREATE_CAMPUS", "CAMPUS", null, { name: name.trim() });
  flash(req,"success","Campus agregado correctamente.");
  res.redirect("/settings/campuses");
});

app.post("/settings/campuses/:id/toggle", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const id = Number(req.params.id);

  await q(
    `UPDATE campuses
     SET active = NOT active
     WHERE id = $1`,
    [id]
  );

  await audit(req, "TOGGLE_CAMPUS", "CAMPUS", id, {});
  flash(req,"success","Estatus de campus actualizado.");
  res.redirect("/settings/campuses");
});
app.post("/settings/careers/:id/toggle", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const id = Number(req.params.id);

  await q(
    `UPDATE careers
     SET active = NOT active
     WHERE id = $1`,
    [id]
  );

  await audit(req, "TOGGLE_CAREER", "CAREER", id, {});
  flash(req,"success","Estatus de carrera actualizado.");
  res.redirect("/settings/careers");
});
// Shifts settings
app.get("/settings/shifts", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const r = await q(`SELECT * FROM shifts ORDER BY active DESC, name ASC`);

  const body = await new Promise((resolve, reject) => {
    res.render("settings_shifts", {
      shifts: r.rows
    }, (err, html) => err ? reject(err) : resolve(html));
  });

  render(req,res,"layout", { title:"Ajustes - Turnos", active:"settings", body });
});

app.post("/settings/shifts/new", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const { name } = req.body;

  if (!name || !name.trim()) {
    flash(req,"danger","Debes escribir el nombre del turno.");
    return res.redirect("/settings/shifts");
  }

  await q(
    `INSERT INTO shifts(name, active) VALUES ($1, true)
     ON CONFLICT (name) DO NOTHING`,
    [name.trim()]
  );

  await audit(req, "CREATE_SHIFT", "SHIFT", null, { name: name.trim() });
  flash(req,"success","Turno agregado correctamente.");
  res.redirect("/settings/shifts");
});

app.post("/settings/shifts/:id/toggle", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const id = Number(req.params.id);

  await q(
    `UPDATE shifts
     SET active = NOT active
     WHERE id = $1`,
    [id]
  );

  await audit(req, "TOGGLE_SHIFT", "SHIFT", id, {});
  flash(req,"success","Estatus de turno actualizado.");
  res.redirect("/settings/shifts");
});
// Periods settings
app.get("/settings/periods", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const r = await q(`SELECT * FROM graduation_periods ORDER BY active DESC, id ASC`);

  const body = await new Promise((resolve, reject) => {
    res.render("settings_periods", {
      periods: r.rows
    }, (err, html) => err ? reject(err) : resolve(html));
  });

  render(req,res,"layout", { title:"Ajustes - Periodos", active:"settings", body });
});

app.post("/settings/periods/new", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const { name } = req.body;

  if (!name || !name.trim()) {
    flash(req,"danger","Debes escribir el nombre del periodo.");
    return res.redirect("/settings/periods");
  }

  await q(
    `INSERT INTO graduation_periods(name, active) VALUES ($1, true)
     ON CONFLICT (name) DO NOTHING`,
    [name.trim()]
  );

  await audit(req, "CREATE_PERIOD", "PERIOD", null, { name: name.trim() });
  flash(req,"success","Periodo agregado correctamente.");
  res.redirect("/settings/periods");
});
function escapePermissionHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
app.get("/settings/expense-contacts", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("view_providers"), async (req, res) => {
const contacts = await q(`SELECT * FROM expense_contacts ORDER BY id DESC`);

  const rows = contacts.rows.map(c => `
  <tr>
    <td>${c.id}</td>
    <td>${escapePermissionHtml(c.full_name)}</td>
    <td>${escapePermissionHtml(c.phone || "")}</td>
    <td>${escapePermissionHtml(c.notes || "")}</td>
    <td>
      ${hasPermission(req.session.user,"edit_providers") ? `<a class="btn btn-sm btn-outline-primary" href="/settings/expense-contacts/${c.id}/edit">Editar</a>` : ""}
    </td>
  </tr>
`).join("");
  
  const body = `
    <h3>Proveedores</h3>

    ${hasPermission(req.session.user,"create_providers") ? `<a class="btn btn-primary mb-3" href="/expenses/contacts/new">Nuevo proveedor</a>` : ""}

    <table class="table">
      <thead>
      <tr>
    <th>ID</th>
    <th>Nombre</th>
    <th>Teléfono</th>
    <th>Notas</th>
    <th>Acciones</th>
  </tr>
</thead>
      <tbody>
        ${rows}
      </tbody>
    </table>
  `;

  render(req, res, "layout", {
    title: "Proveedores",
    active: "expense_contacts",
    body
  });
});
app.get("/settings/expense-contacts/:id/edit", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("view_providers"), requirePermission("edit_providers"), async (req, res) => {
  const { id } = req.params;
  
  const result = await q(
  `SELECT * FROM expense_contacts WHERE id = $1`,
  [id]
  );

  if (!result.rows.length) {
    return res.status(404).send("Proveedor no encontrado");
  }

  const c = result.rows[0];

  const body = `
    <div class="d-flex justify-content-between align-items-center mb-3">
      <h3 class="mb-0">Editar proveedor</h3>
      <a class="btn btn-outline-secondary" href="/settings/expense-contacts">Volver</a>
    </div>

    <div class="card">
      <div class="card-body">
        <form method="POST" action="/settings/expense-contacts/${c.id}/edit">
          <div class="row g-3">
            <div class="col-md-6">
              <label class="form-label">Nombre completo</label>
              <input class="form-control" name="full_name" value="${escapePermissionHtml(c.full_name || "")}" required>
            </div>

            <div class="col-md-6">
              <label class="form-label">Teléfono</label>
              <input class="form-control" name="phone" value="${escapePermissionHtml(c.phone || "")}">
            </div>

            <div class="col-md-6">
              <label class="form-label">Tipo</label>
              <select class="form-select" name="contact_type">
                <option value="PROVEEDOR" ${c.contact_type === "PROVEEDOR" ? "selected" : ""}>Proveedor</option>
                <option value="APOYO" ${c.contact_type === "APOYO" ? "selected" : ""}>Apoyo</option>
                <option value="COLABORADOR" ${c.contact_type === "COLABORADOR" ? "selected" : ""}>Colaborador</option>
                <option value="OTRO" ${c.contact_type === "OTRO" ? "selected" : ""}>Otro</option>
              </select>
            </div>

            <div class="col-12">
              <label class="form-label">Observaciones</label>
              <textarea class="form-control" name="notes" rows="3">${escapePermissionHtml(c.notes || "")}</textarea>
            </div>
          </div>

          <div class="mt-3 d-flex gap-2">
            <button class="btn btn-primary" type="submit">Guardar cambios</button>
            <a class="btn btn-outline-secondary" href="/settings/expense-contacts">Cancelar</a>
          </div>
        </form>
      </div>
    </div>
  `;

  render(req, res, "layout", {
    title: "Editar proveedor",
    active: "expense_contacts",
    body
  });
});

app.post("/settings/expense-contacts/:id/edit", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("view_providers"), requirePermission("edit_providers"), async (req, res) => {
  const { id } = req.params;
  const { full_name, phone, contact_type, notes } = req.body;

  await q(
    `UPDATE expense_contacts
     SET full_name = $1,
         phone = $2,
         contact_type = $3,
         notes = $4
     WHERE id = $5`,
    [full_name, phone || "", contact_type || "PROVEEDOR", notes || "", id]
  );

  res.redirect("/settings/expense-contacts");
});
app.post("/settings/periods/:id/toggle", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const id = Number(req.params.id);

  await q(
    `UPDATE graduation_periods
     SET active = NOT active
     WHERE id = $1`,
    [id]

  );
  await audit(req, "TOGGLE_PERIOD", "PERIOD", id, {});
  flash(req,"success","Estatus de periodo actualizado.");
  res.redirect("/settings/periods");
}); 

// Users settings
// ==========================================
// FILTROS Y ADMINISTRACION DE USUARIOS
// ==========================================

async function getFilteredSettingsUsers(dbQuery, input) {

  const filters = {
    search: String(input.search || "").trim().slice(0, 100),
    period_id: String(input.period_id || ""),
    year_id: String(input.year_id || ""),
    role: String(input.role || ""),
    scope: String(input.scope || "")
  };

  const conditions = [];
  const params = [];

  const add = (condition, value) => {
    params.push(value);
    conditions.push(
      condition.replace(/\?/g, "$" + params.length)
    );
  };

  if (filters.search) {

    add(`
      (
        POSITION(LOWER(?) IN LOWER(
          COALESCE(u.username, '') || ' ' ||
          COALESCE(u.staff_full_name, '') || ' ' ||
          COALESCE(s.full_name, '') || ' ' ||
          u.id::text
        )) > 0
      )
    `, filters.search);

  }

  if (filters.period_id) {

    if (!/^\d+$/.test(filters.period_id)) {
      throw new Error("Periodo invalido.");
    }

    add("s.period_id = ?", filters.period_id);

  }

  if (filters.year_id) {

    if (!/^\d+$/.test(filters.year_id)) {
      throw new Error("Anio invalido.");
    }

    add("s.year_id = ?", filters.year_id);

  }

  if (filters.role) {

    if (!["ADMIN", "CAJERO", "STUDENT", "PROVEEDOR"]
      .includes(filters.role)) {
      throw new Error("Rol invalido.");
    }

    add("u.role = ?", filters.role);

  }

  if (filters.scope === "linked") {
    conditions.push("s.id IS NOT NULL");
  }

  if (filters.scope === "orphan") {

    conditions.push("u.role = 'STUDENT'");
    conditions.push("sa.user_id IS NULL");

  }

  if (filters.scope === "global") {

    conditions.push("u.role <> 'STUDENT'");
    conditions.push("sa.user_id IS NULL");

  }

  const where = conditions.length
    ? "WHERE " + conditions.join(" AND ")
    : "";

  const result = await dbQuery(`
    SELECT
      u.id,
      u.username,
      u.role,
      u.active,
      u.created_at,
      u.staff_full_name,
      u.staff_title,
      u.must_change_password,
      s.id AS student_id,
      s.full_name AS student_name,
      gp.name AS period_name,
      gy.year AS year_name

    FROM users u

    LEFT JOIN student_accounts sa
      ON sa.user_id = u.id

    LEFT JOIN students s
      ON s.id = sa.student_id

    LEFT JOIN graduation_periods gp
      ON gp.id = s.period_id

    LEFT JOIN graduation_years gy
      ON gy.id = s.year_id

    ${where}

    ORDER BY u.active DESC, u.id ASC
  `, params);

  return {
    filters,
    users: result.rows
  };

}

function canDeleteSettingsUser(user, filters, adminId) {

  if (
    user.role === "ADMIN" ||
    Number(user.id) === Number(adminId)
  ) {
    return false;
  }

  return ["STUDENT", "CAJERO", "PROVEEDOR"]
    .includes(user.role);

}

// ==========================================
// MOSTRAR USUARIOS
// ==========================================

app.get("/settings/users",
  requireAuth,
  requireRole("ADMIN"),
  async (req, res) => {

    try {

      const data = await getFilteredSettingsUsers(
        q, req.query
      );

      const [periods, years] = await Promise.all([

        q(`
          SELECT id, name
          FROM graduation_periods
          ORDER BY id
        `),

        q(`
          SELECT id, year
          FROM graduation_years
          ORDER BY year DESC
        `)

      ]);

      const adminId = req.session.user.id;

      const users = data.users.map(user => ({
        ...user,
        can_delete: canDeleteSettingsUser(
          user, data.filters, adminId
        )
      }));

      const deleteToken =
        crypto.randomBytes(32).toString("hex");

      req.session.usersDeleteToken = deleteToken;

      const body = await new Promise((resolve, reject) => {

        res.render("settings_users", {

          users,
          filters: data.filters,
          periods: periods.rows,
          years: years.rows,
          deleteToken,
          staffCsrf: staffFormToken(req),
          staffTitles: STAFF_TITLES

        }, (err, html) => {

          err ? reject(err) : resolve(html);

        });

      });

      res.setHeader("Cache-Control", "no-store");

      render(req, res, "layout", {

        title: "Ajustes - Usuarios",
        active: "settings",
        body

      });

    } catch (err) {

      console.error("Error consultando usuarios:", err);

      res.status(500).send(
        "No fue posible consultar los usuarios."
      );

    }

  }
);

// ==========================================
// ELIMINAR USUARIOS SELECCIONADOS
// ==========================================

app.post("/settings/users/delete-selected",
  requireAuth,
  requireRole("ADMIN"),
  async (req, res) => {

    if (
      !req.session.usersDeleteToken ||
      req.body.token !== req.session.usersDeleteToken ||
      req.body.confirmation !== "ELIMINAR"
    ) {

      flash(req, "danger",
        "Debes confirmar la eliminacion.");

      return res.redirect("/settings/users");

    }

    const received = Array.isArray(req.body.user_ids)
      ? req.body.user_ids
      : req.body.user_ids
        ? [req.body.user_ids]
        : [];

    const ids = [...new Set(
      received.map(Number)
    )];

    if (
      !ids.length ||
      ids.some(id => !Number.isInteger(id) || id <= 0)
    ) {

      flash(req, "warning",
        "Selecciona los usuarios que deseas eliminar.");

      return res.redirect("/settings/users");

    }

    let client;

    try {

      const { pool } = await import("./db.js");

      client = await pool.connect();

      await client.query("BEGIN");

      await client.query(
        "SET LOCAL lock_timeout = '5s'"
      );

      await client.query(`
        LOCK TABLE students, student_accounts, users
        IN SHARE ROW EXCLUSIVE MODE
      `);

      const adminId = req.session.user.id;

      const admin = await client.query(`
        SELECT password_hash
        FROM users
        WHERE id = $1
          AND role = 'ADMIN'
          AND active = true
      `, [adminId]);

      const validPassword =
        admin.rows[0] &&
        await bcrypt.compare(
          String(req.body.password || ""),
          admin.rows[0].password_hash
        );

      if (!validPassword) {
        throw new Error("Contrasena incorrecta.");
      }

      const data = await getFilteredSettingsUsers(
        client.query.bind(client),
        req.body
      );

      const targets = data.users.filter(
        user => ids.includes(Number(user.id))
      );

      if (
        targets.length !== ids.length ||
        targets.some(user =>
          !canDeleteSettingsUser(
            user, data.filters, adminId
          )
        )
      ) {

        throw new Error(
          "La seleccion contiene usuarios protegidos o fuera del filtro."
        );

      }

      if (
        targets.length > 1 &&
        targets.some(user => user.student_id) &&
        (!data.filters.period_id ||
          !data.filters.year_id)
      ) {

        throw new Error(
          "Para eliminar alumnos en bloque selecciona periodo y anio."
        );

      }

      await client.query(`
        UPDATE audit_log
        SET actor_user_id = NULL
        WHERE actor_user_id = ANY($1::int[])
      `, [ids]);

      const deleted = await client.query(`
        DELETE FROM users
        WHERE id = ANY($1::int[])
          AND role <> 'ADMIN'
          AND id <> $2
        RETURNING id
      `, [ids, adminId]);

      if (deleted.rowCount !== ids.length) {
        throw new Error(
          "La seleccion cambio. Intenta nuevamente."
        );
      }

      await client.query(`
        INSERT INTO audit_log (
          actor_user_id,
          action,
          entity,
          details
        )
        VALUES ($1, $2, $3, $4)
      `, [
        adminId,
        "DELETE_SELECTED_USERS",
        "USER",
        {
          filters: data.filters,
          deleted_users: targets.map(user => ({
            id: user.id,
            username: user.username,
            role: user.role
          }))
        }
      ]);

      await client.query("COMMIT");

      req.session.usersDeleteToken = null;

      flash(req, "success",
        `Se eliminaron ${deleted.rowCount} usuarios correctamente.`);

      const url = new URLSearchParams(
        data.filters
      ).toString();

      return res.redirect(
        "/settings/users?" + url
      );

    } catch (err) {

      if (client) {
        await client.query("ROLLBACK").catch(() => {});
      }

      console.error("Error eliminando usuarios:", err);

      flash(req, "danger",
        err.code === "23503"
          ? "Un usuario tiene movimientos vinculados. Desactivalo en lugar de eliminarlo."
          : "No se eliminaron los usuarios. Revisa la seleccion y la contrasena."
      );

      return res.redirect("/settings/users");

    } finally {

      if (client) client.release();

    }

  }
);
app.post("/settings/users/new", requireAuth, requireRole("ADMIN"), checkStaffForm, async (req,res) => {
  try {
    const { username, password, role } = req.body;
    if (typeof username !== "string" || !username.trim() || username.trim().length>100 || !["ADMIN","CAJERO","STUDENT","PROVEEDOR"].includes(role) || (isStaffRole(role)?!validNewPassword(password):typeof password!=="string"||!password.trim()||Buffer.byteLength(password,"utf8")>72)) {
      flash(req,"danger","Verifica el usuario, rol y contraseña temporal (personal: mínimo 12 caracteres).");
      return res.redirect("/settings/users");
    }
    const profile=staffProfile(req.body,role);
    if(!profile){flash(req,"danger","Captura el nombre completo y un título válido del responsable.");return res.redirect("/settings/users");}
    const hash = await bcrypt.hash(password,12);
    const result=await q(
      `INSERT INTO users(username,password_hash,role,active,staff_full_name,staff_title,must_change_password)
       VALUES($1,$2,$3,true,$4,$5,$6) ON CONFLICT(username) DO NOTHING RETURNING id`,
      [username.trim(),hash,role,profile.name,profile.title,isStaffRole(role)]
    );
    if(!result.rows.length){flash(req,"danger","Ese usuario ya existe.");return res.redirect("/settings/users");}
    await audit(req,"CREATE_USER","USER",result.rows[0].id,{username:username.trim(),role,staff_full_name:profile.name,staff_title:profile.title,temporary_password:isStaffRole(role)});
    flash(req,"success","Usuario agregado. Asigna campus y permisos; el personal deberá cambiar su contraseña temporal.");
    res.redirect("/settings/users");
  } catch(err){console.error("Error registrando usuario:",err.message);flash(req,"danger","No fue posible agregar el usuario.");res.redirect("/settings/users");}
});

app.post("/settings/users/:id/toggle", requireAuth, requireRole("ADMIN"), checkStaffForm, async (req,res) => {
  const id = Number(req.params.id);
  if(id===Number(req.session.user.id)) return res.status(403).send("No puedes desactivar tu propia cuenta.");

  await q(
    `UPDATE users
     SET active = NOT active, auth_version=auth_version+1
     WHERE id = $1 AND role<>'ADMIN'`,
    [id]
  );

  await audit(req, "TOGGLE_USER", "USER", id, {});
  flash(req,"success","Estatus de usuario actualizado.");
  res.redirect("/settings/users");
});
app.get("/settings/users/:id/edit", requireAuth, requireRole("ADMIN"), async (req,res) => {
  const id = Number(req.params.id);

  const r = await q(
    `SELECT id, username, role, active, permissions, staff_full_name, staff_title, must_change_password
     FROM users
     WHERE id = $1`,
    [id]
  );

  const userEdit = r.rows[0];
  const campusResult = await q(`SELECT id, name, active FROM campuses ORDER BY name ASC`);

const assignedCampusResult = await q(
  `SELECT campus_id FROM user_campuses WHERE user_id = $1`,
  [id]
);
  
const assignedCampusIds = assignedCampusResult.rows.map(x => x.campus_id);
  if (!userEdit) {
    flash(req,"danger","Usuario no encontrado.");
    return res.redirect("/settings/users");
  }

  const body = await new Promise((resolve, reject) => {
res.render("settings_users_edit", {
  userEdit,
  campuses: campusResult.rows,
  assignedCampusIds,
  permissionGroups: PERMISSION_GROUPS,
  staffCsrf: staffFormToken(req),
  staffTitles: STAFF_TITLES
}, (err, html) => err ? reject(err) : resolve(html));
  });

  render(req,res,"layout", { title:"Editar usuario", active:"settings", body });
});

app.post("/settings/users/:id/edit", requireAuth, requireRole("ADMIN"), checkStaffForm, async (req,res) => {
  const id=Number(req.params.id);
  const {username,password,role,active,campus_ids}=req.body;
  const back=`/settings/users/${id}/edit`;
  if(!Number.isSafeInteger(id)||id<=0||typeof username!=="string"||!username.trim()||username.trim().length>100||!["ADMIN","CAJERO","STUDENT","PROVEEDOR"].includes(role)||!["true","false"].includes(active)) {
    flash(req,"danger","Verifica la información del usuario.");return res.redirect(back);
  }
  if(id===Number(req.session.user.id)&&(role!=="ADMIN"||active!=="true")){
    flash(req,"danger","No puedes desactivar ni cambiar el rol de tu propia cuenta administrativa.");return res.redirect(back);
  }
  const profile=staffProfile(req.body,role);
  if(!profile){flash(req,"danger","Captura el nombre completo y un título válido del responsable.");return res.redirect(back);}
  const reset=typeof password==="string" && password.length>0;
  if(reset&&(isStaffRole(role)?!validNewPassword(password):!password.trim()||Buffer.byteLength(password,"utf8")>72)){
    flash(req,"danger","La contraseña temporal del personal debe tener al menos 12 caracteres y máximo 72 bytes.");return res.redirect(back);
  }
  const permissions=parsePermissions(req.body);
  const selectedCampusIds=[...new Set((Array.isArray(campus_ids)?campus_ids:campus_ids?[campus_ids]:[]).map(Number))];
  if(selectedCampusIds.some(n=>!Number.isSafeInteger(n)||n<=0||n>2147483647)){flash(req,"danger","Campus inválido.");return res.redirect(back);}
  const c=await pool.connect();
  try{
    const hash=reset?await bcrypt.hash(password,12):null;
    await c.query("BEGIN");
    const old=(await c.query("SELECT id,role,username,staff_full_name,staff_title FROM users WHERE id=$1 FOR UPDATE",[id])).rows[0];
    if(!old){await c.query("ROLLBACK");flash(req,"danger","Usuario no encontrado.");return res.redirect("/settings/users");}
    if(old.role!==role && (old.role==="STUDENT"||role==="STUDENT")) {
      await c.query("ROLLBACK");flash(req,"danger","No conviertas cuentas de estudiantes en cuentas de personal; crea una cuenta independiente.");return res.redirect(back);
    }
    await c.query(`UPDATE users SET username=$1,role=$2,active=$3,permissions=$4,staff_full_name=$5,staff_title=$6,
       password_hash=COALESCE($7,password_hash),
       must_change_password=CASE WHEN $8 THEN ($9 OR $2='STUDENT') WHEN role<>$2 AND $9 THEN TRUE ELSE must_change_password END,
       auth_version=auth_version+CASE WHEN $8 OR role<>$2 OR username<>$1 THEN 1 ELSE 0 END WHERE id=$10`,
       [username.trim(),role,active==="true",permissions,profile.name,profile.title,hash,reset,isStaffRole(role),id]);
    await c.query("DELETE FROM user_campuses WHERE user_id=$1",[id]);
    for(const cid of selectedCampusIds) await c.query("INSERT INTO user_campuses(user_id,campus_id) VALUES($1,$2)",[id,cid]);
    await c.query("INSERT INTO audit_log(actor_user_id,action,entity,entity_id,details) VALUES($1,'UPDATE_USER','USER',$2,$3)",[req.session.user.id,id,{
      username:username.trim(),role,active:active==="true",permissions,campus_ids:selectedCampusIds,
      previous_identity:{username:old.username,staff_full_name:old.staff_full_name,staff_title:old.staff_title},
      staff_full_name:profile.name,staff_title:profile.title,temporary_password_reset:reset
    }]);
    await c.query("COMMIT");
    if(reset && id===Number(req.session.user.id)){return req.session.destroy(()=>res.redirect("/login"));}
    flash(req,"success",reset&&isStaffRole(role)?"Usuario actualizado. Deberá cambiar su nueva contraseña temporal al entrar.":"Usuario actualizado correctamente.");
    return res.redirect("/settings/users");
  }catch(err){await c.query("ROLLBACK").catch(()=>{});console.error("Error actualizando usuario:",err.message);flash(req,"danger","No fue posible guardar los cambios. Verifica que el usuario no esté repetido.");return res.redirect(back);}
  finally{c.release();}
});

// Reports placeholder
app.get("/reports", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("view_reports"), async (req,res) => {

  const body = "<h3>Reportes</h3><p class='text-muted'>En este MVP, usa Dashboard/Adeudos para métricas por filtros. Próximo paso: reportes detallados + exportación.</p>";
  render(req,res,"layout", { title:"Reportes", active:"reports", body });
});
app.get("/expenses",
  requireAuth,
  requireRole("ADMIN", "CAJERO"),
  requirePermission("view_expenses"),
  async (req, res) => {

  const user = req.session.user;

  const canViewExpenses =
    user?.role === "ADMIN" ||
    user?.permissions?.view_expenses === true;

  if (!canViewExpenses) {
    return res
      .status(403)
      .send("No tienes permiso para consultar gastos.");
  }

const canManageExpenses =
  user?.role === "ADMIN";

const canCreateExpenses =
  hasPermission(user, "create_expenses");

const canExportExpenses =
  hasPermission(user, "export_expenses");

  const expenses = await q(`
    SELECT
      e.id,
      e.expense_date,
      e.concept,
      e.amount,
      e.notes,
      c.full_name AS contact_name,
      p.name AS period_name,
      y.year AS year_name
    FROM expenses e
    LEFT JOIN expense_contacts c ON c.id = e.contact_id
    LEFT JOIN graduation_periods p ON p.id = e.period_id
    LEFT JOIN graduation_years y ON y.id = e.year_id
    ORDER BY e.id DESC
  `);

 const rows = expenses.rows.map(g => `
  <tr>
    <td>${g.id}</td>
    <td>${g.expense_date ? dayjs(g.expense_date).format("DD/MM/YYYY") : ""}</td>
    <td><a href="/expenses/${g.id}">${escapePermissionHtml(g.contact_name || "")}</a></td>
  <td><a href="/expenses/${g.id}">${escapePermissionHtml(g.concept || "")}</a></td>
    <td>${escapePermissionHtml(g.period_name || "")}</td>
    <td>${escapePermissionHtml(g.year_name || "")}</td>
    <td>$${g.amount || 0}</td>
    <td>${escapePermissionHtml(g.notes || "")}</td>
   <td>
  ${
    canManageExpenses
      ? `
        <form
          method="POST"
          action="/expenses/${g.id}/delete"
          onsubmit="return confirm('¿Eliminar este gasto?')"
        >
          <button
            class="btn btn-sm btn-outline-danger"
            type="submit"
          >
            Eliminar
          </button>
        </form>
      `
      : `
        <span class="text-muted">
          Solo consulta
        </span>
      `
  }
</td>
  </tr>
`).join("");
 const tableRows = rows || '<tr><td colspan="9" class="text-center text-muted">No hay gastos registrados</td></tr>';

  const body = `
    <div class="d-flex justify-content-between align-items-center mb-3">
      <h3 class="mb-0">Gastos</h3>
     <div class="d-flex gap-2">

   ${
    canExportExpenses
      ? `
        <a
          class="btn btn-outline-secondary"
          href="/expenses/export"
        >
          Extraer reporte
        </a>
      `
      : ""
  }

  ${
    canCreateExpenses
      ? `
        <a
          class="btn btn-primary"
          href="/expenses/new"
        >
          Nuevo gasto
        </a>
      `
      : ""
  }

</div>
    </div>

    <div class="card">
      <div class="card-body">
        <div class="table-responsive">
          <table class="table table-bordered table-sm align-middle">
            <thead>
              <tr>
                <th>ID</th>
                <th>Fecha</th>
                <th>Proveedor / Persona</th>
                <th>Concepto</th>
                <th>Periodo</th>
                <th>Año</th>
                <th>Monto</th>
                <th>Observaciones</th>
              </tr>
            </thead>
           <tbody>
  ${tableRows}
</tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  render(req, res, "layout", {
    title: "Gastos",
    active: "expenses",
    body
  });
});

app.get("/expenses/new",
  requireAuth,
  requireRole("ADMIN", "CAJERO"),
  requirePermission("view_expenses"),
  requirePermission("create_expenses"),
  async (req, res) => {
const contacts = await q(`SELECT id, full_name FROM expense_contacts ORDER BY full_name ASC`);
  const periods = await q(`SELECT id, name FROM graduation_periods WHERE active = true ORDER BY id ASC`);
  const years = await q(`SELECT id, year FROM graduation_years WHERE active = true ORDER BY id ASC`);

  const contactOptions = contacts.rows.map(c => `<option value="${c.id}">${escapePermissionHtml(c.full_name)}</option>`).join("");
  const periodOptions = periods.rows.map(p => `<option value="${p.id}">${escapePermissionHtml(p.name)}</option>`).join("");
  const yearOptions = years.rows.map(y => `<option value="${y.id}">${y.year}</option>`).join("");

  const body = `
    <div class="d-flex justify-content-between align-items-center mb-3">
      <h3 class="mb-0">Nuevo gasto</h3>
      <a class="btn btn-outline-secondary" href="/expenses">Volver</a>
    </div>

    <div class="card">
      <div class="card-body">
        <form method="POST" action="/expenses/new" enctype="multipart/form-data">
          <div class="row g-3">
            <div class="col-12">
              <label class="form-label">Comprobante</label>
              <input type="file" name="comprobante" class="form-control" accept="image/*,.pdf">
            </div>

            <div class="col-md-4">
              <label class="form-label">Fecha</label>
              <input type="date" class="form-control" name="expense_date" required>
            </div>

            <div class="col-md-4">
              <label class="form-label">Periodo</label>
              <select class="form-select" name="period_id" required>
                <option value="">Selecciona</option>
                ${periodOptions}
              </select>
            </div>

            <div class="col-md-4">
              <label class="form-label">Año</label>
              <select class="form-select" name="year_id" required>
                <option value="">Selecciona</option>
                ${yearOptions}
              </select>
            </div>

            <div class="col-md-6">
              <label class="form-label">Proveedor / Persona</label>
              <select class="form-select" name="contact_id" required>
                <option value="">Selecciona</option>
                ${contactOptions}
              </select>
            </div>

            <div class="col-md-6">
              <label class="form-label">Monto</label>
              <input type="number" step="0.01" class="form-control" name="amount" required>
            </div>

            <div class="col-12">
              <label class="form-label">Concepto</label>
              <input class="form-control" name="concept" required>
            </div>

            <div class="col-12">
              <label class="form-label">Observaciones</label>
              <textarea class="form-control" name="notes" rows="3"></textarea>
            </div>
          </div>

          <div class="mt-3 d-flex gap-2">
            <button class="btn btn-primary" type="submit">Guardar gasto</button>
            <a class="btn btn-outline-secondary" href="/expenses">Cancelar</a>
          </div>
        </form>
      </div>
    </div>
  `;

  render(req, res, "layout", {
    title: "Nuevo gasto",
    active: "expenses",
    body
  });
});

app.get("/expenses/export",
  requireAuth,
  requireRole("ADMIN", "CAJERO"),
  requirePermission("view_expenses"),
  requirePermission("export_expenses"),
  async (req, res) => {

  const user = req.session.user;

  const canViewExpenses =
    user?.role === "ADMIN" ||
    user?.permissions?.view_expenses === true;

  if (!canViewExpenses) {
    return res
      .status(403)
      .send("No tienes permiso para consultar gastos.");
  }

  const contacts = await q(`SELECT id, full_name FROM expense_contacts ORDER BY full_name ASC`);
  const periods = await q(`SELECT id, name FROM graduation_periods WHERE active = true ORDER BY id ASC`);
  const years = await q(`SELECT id, year FROM graduation_years ORDER BY id ASC`);

  const contactOptions = contacts.rows.map(c => `<option value="${c.id}">${escapePermissionHtml(c.full_name)}</option>`).join("");
  const periodOptions = periods.rows.map(p => `<option value="${p.id}">${escapePermissionHtml(p.name)}</option>`).join("");
  const yearOptions = years.rows.map(y => `<option value="${y.id}">${y.year}</option>`).join("");

  const body = `
    <div class="d-flex justify-content-between align-items-center mb-3">
      <h3 class="mb-0">Extraer reporte de gastos</h3>
      <a class="btn btn-outline-secondary" href="/expenses">Volver</a>
    </div>

    <div class="card">
      <div class="card-body">
        <form method="GET" action="/expenses/export/download">
          <div class="row g-3">
            <div class="col-md-4">
              <label class="form-label">Proveedor / Persona</label>
              <select class="form-select" name="contact_id">
                <option value="">Todos</option>
                ${contactOptions}
              </select>
            </div>

            <div class="col-md-4">
              <label class="form-label">Periodo</label>
              <select class="form-select" name="period_id">
                <option value="">Todos</option>
                ${periodOptions}
              </select>
            </div>

            <div class="col-md-4">
              <label class="form-label">Año</label>
              <select class="form-select" name="year_id">
                <option value="">Todos</option>
                ${yearOptions}
              </select>
            </div>

            <div class="col-md-6">
              <label class="form-label">Fecha inicial</label>
              <input type="date" class="form-control" name="date_from">
            </div>

            <div class="col-md-6">
              <label class="form-label">Fecha final</label>
              <input type="date" class="form-control" name="date_to">
            </div>
          </div>

          <div class="mt-3 d-flex gap-2">
            <button class="btn btn-primary" type="submit">Descargar CSV</button>
            <a class="btn btn-outline-secondary" href="/expenses">Cancelar</a>
          </div>
        </form>
      </div>
    </div>
  `;

  render(req, res, "layout", {
    title: "Extraer reporte de gastos",
    active: "expenses",
    body
  });
});

app.get("/expenses/:id",
  requireAuth,
  requireRole("ADMIN", "CAJERO"),
  requirePermission("view_expenses"),
  async (req, res) => {
  const id = Number(req.params.id);

  if (!id || Number.isNaN(id)) {
    return res.redirect("/expenses"); // evita crash
  }

  const result = await q(
    `SELECT
      e.*,
      c.full_name AS contact_name,
      p.name AS period_name,
      y.year AS year_name
     FROM expenses e
     LEFT JOIN expense_contacts c ON c.id = e.contact_id
     LEFT JOIN graduation_periods p ON p.id = e.period_id
     LEFT JOIN graduation_years y ON y.id = e.year_id
     WHERE e.id = $1`,
    [id]
  );

  if (!result.rows.length) {
    return res.status(404).send("Gasto no encontrado");
  }

  const g = result.rows[0];

  const evidenceHtml = g.evidence_path
    ? `
      <div class="mt-3">
        <label class="form-label fw-bold">Comprobante</label>
        <div class="border rounded p-3">
          <p>
  <a href="${g.evidence_path}" target="_blank" class="btn btn-outline-primary btn-sm">
    Abrir comprobante
  </a>
</p>

<img src="${g.evidence_path}" alt="Comprobante" class="img-fluid rounded border">
        </div>
      </div>
    `
    : `
      <div class="mt-3">
        <label class="form-label fw-bold">Comprobante</label>
        <p class="text-muted">Este gasto no tiene archivo adjunto.</p>
      </div>
    `;

  const body = `
    <div class="d-flex justify-content-between align-items-center mb-3">
      <h3 class="mb-0">Detalle de gasto</h3>
      <a class="btn btn-outline-secondary" href="/expenses">Volver</a>
    </div>

    <div class="card">
      <div class="card-body">
        <div class="row g-3">
          <div class="col-md-3">
            <label class="form-label fw-bold">ID</label>
            <div>${g.id}</div>
          </div>

          <div class="col-md-3">
            <label class="form-label fw-bold">Fecha</label>
            <div>${g.expense_date ? dayjs(g.expense_date).format("DD/MM/YYYY") : ""}</div>
          </div>

          <div class="col-md-3">
            <label class="form-label fw-bold">Periodo</label>
            <div>${escapePermissionHtml(g.period_name || "")}</div>
          </div>

          <div class="col-md-3">
            <label class="form-label fw-bold">Año</label>
            <div>${escapePermissionHtml(g.year_name || "")}</div>
          </div>

          <div class="col-md-6">
            <label class="form-label fw-bold">Proveedor / Persona</label>
            <div>${escapePermissionHtml(g.contact_name || "")}</div>
          </div>

          <div class="col-md-6">
            <label class="form-label fw-bold">Monto</label>
            <div>$${g.amount || 0}</div>
          </div>

          <div class="col-12">
            <label class="form-label fw-bold">Concepto</label>
            <div>${escapePermissionHtml(g.concept || "")}</div>
          </div>

          <div class="col-12">
            <label class="form-label fw-bold">Observaciones</label>
            <div>${escapePermissionHtml(g.notes || "")}</div>
          </div>
        </div>

        ${evidenceHtml}
      </div>
    </div>
  `;

  render(req, res, "layout", {
    title: "Detalle de gasto",
    active: "expenses",
    body
  });
});
app.post("/expenses/new",
  requireAuth,
  requireRole("ADMIN", "CAJERO"),
  requirePermission("view_expenses"),
  requirePermission("create_expenses"),
  upload.single("comprobante"),
  async (req, res) => {
  const { expense_date, period_id, year_id, contact_id, concept, amount, notes } = req.body;
 const evidence_path = req.file ? req.file.path : null;

  await q(
    `INSERT INTO expenses (
      expense_date,
      period_id,
      year_id,
      contact_id,
      concept,
      amount,
      notes,
      evidence_path,
      created_by
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      expense_date,
      period_id,
      year_id,
      contact_id,
      concept,
      amount,
      notes || "",
      evidence_path,
      req.session.user.id
    ]
  );

  res.redirect("/expenses");
});
app.post("/expenses/:id/delete",
  requireAuth,
  requireRole("ADMIN"),
  async (req, res) => {
  const id = Number(req.params.id);

  await q(`DELETE 
FROM expenses WHERE id = $1`, [id]);

  flash(req, "success", "Gasto eliminado correctamente.");
  res.redirect("/expenses");
});

app.get("/expenses/export/download",
  requireAuth,
  requireRole("ADMIN", "CAJERO"),
  requirePermission("view_expenses"),
  requirePermission("export_expenses"),
  async (req, res) => {

  const user = req.session.user;

  const canViewExpenses =
    user?.role === "ADMIN" ||
    user?.permissions?.view_expenses === true;

  if (!canViewExpenses) {
    return res
      .status(403)
      .send("No tienes permiso para consultar gastos.");
  }

  const { contact_id, period_id, year_id, date_from, date_to } = req.query;

  const conditions = [];
  const params = [];
  let i = 1;

  if (contact_id) {
    conditions.push(`e.contact_id = $${i++}`);
    params.push(Number(contact_id));
  }

  if (period_id) {
    conditions.push(`e.period_id = $${i++}`);
    params.push(Number(period_id));
  }

  if (year_id) {
    conditions.push(`e.year_id = $${i++}`);
    params.push(Number(year_id));
  }

  if (date_from) {
    conditions.push(`e.expense_date >= $${i++}`);
    params.push(date_from);
  }

  if (date_to) {
    conditions.push(`e.expense_date <= $${i++}`);
    params.push(date_to);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const result = await q(
    `SELECT
      e.id,
      e.expense_date,
      c.full_name AS contact_name,
      p.name AS period_name,
      y.year AS year_name,
      e.concept,
      e.amount,
      e.notes
     FROM expenses e
     LEFT JOIN expense_contacts c ON c.id = e.contact_id
     LEFT JOIN graduation_periods p ON p.id = e.period_id
     LEFT JOIN graduation_years y ON y.id = e.year_id
     ${where}
     ORDER BY e.id DESC`,
    params
  );

  let csv = "ID,Fecha,Proveedor o Persona,Periodo,Año,Concepto,Monto,Observaciones\n";

  result.rows.forEach(g => {
    csv += [
      g.id ?? "",
      g.expense_date ? dayjs(g.expense_date).format("DD/MM/YYYY") : "",
      `"${(g.contact_name || "").replace(/"/g, '""')}"`,
      `"${(g.period_name || "").replace(/"/g, '""')}"`,
      g.year_name ?? "",
      `"${(g.concept || "").replace(/"/g, '""')}"`,
      g.amount ?? 0,
      `"${(g.notes || "").replace(/"/g, '""')}"`
    ].join(",") + "\n";
  });

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", "attachment; filename=reporte_gastos.csv");
  return res.send(csv);
});
app.get("/setup-expenses", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {
    await q(`
      CREATE TABLE IF NOT EXISTS expense_contacts (
        id SERIAL PRIMARY KEY,
        full_name VARCHAR(150) NOT NULL,
        phone VARCHAR(30),
        contact_type VARCHAR(50) DEFAULT 'PROVEEDOR',
        notes TEXT,
        active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS expenses (
        id SERIAL PRIMARY KEY,
        expense_date DATE NOT NULL,
        period_id INTEGER REFERENCES graduation_periods(id),
        year_id INTEGER REFERENCES graduation_years(id),
        contact_id INTEGER REFERENCES expense_contacts(id),
        concept TEXT NOT NULL,
        amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        notes TEXT,
        evidence_path TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    res.send("Tablas de gastos creadas correctamente");
  } catch (err) {
    console.error(err);
    res.status(500).send("Error al crear tablas de gastos");
  }
});
app.get("/setup-extra-ticket-sales", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {

    await q(`
      CREATE TABLE IF NOT EXISTS extra_ticket_sales (
        id SERIAL PRIMARY KEY,

        student_id INTEGER NOT NULL REFERENCES students(id),

        quantity INTEGER NOT NULL DEFAULT 1,

        unit_price NUMERIC(12,2) NOT NULL DEFAULT 200,

        total_amount NUMERIC(12,2) NOT NULL DEFAULT 0,

        payment_status VARCHAR(30) NOT NULL DEFAULT 'PAID',

        notes TEXT,

        created_by INTEGER REFERENCES users(id),

        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    res.send(`
      Tabla de ventas de boletos extra creada correctamente
    `);

  } catch (err) {

    console.error(
      "Error al crear tabla de boletos extra:",
      err
    );

    res.status(500).send(
      "Error al crear tabla de boletos extra"
    );
  }
});
app.get("/setup-refunds", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {

    await q(`
      CREATE TABLE IF NOT EXISTS graduation_refunds (
        id SERIAL PRIMARY KEY,

        student_id INTEGER NOT NULL REFERENCES students(id),

        amount NUMERIC(12,2) NOT NULL DEFAULT 0,

        reason TEXT NOT NULL,

        notes TEXT,

        refund_date DATE NOT NULL DEFAULT CURRENT_DATE,

        created_by INTEGER REFERENCES users(id),

        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    await q(`
      ALTER TABLE students
      ADD COLUMN IF NOT EXISTS graduation_status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE';
    `);

    res.send(`
      Tabla de devoluciones creada correctamente
      <br>
      Campo graduation_status agregado correctamente
    `);

  } catch (err) {

    console.error(
      "Error al crear estructura de devoluciones:",
      err
    );

    res.status(500).send(
      "Error al crear estructura de devoluciones"
    );
  }
});
app.get("/setup-tickets", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {

    await q(`
      CREATE TABLE IF NOT EXISTS graduation_tickets (
        id SERIAL PRIMARY KEY,

        student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,

        folio VARCHAR(100) NOT NULL UNIQUE,
        secure_token VARCHAR(180) NOT NULL UNIQUE,

        ticket_type VARCHAR(30) NOT NULL DEFAULT 'INCLUDED',
        status VARCHAR(30) NOT NULL DEFAULT 'AVAILABLE',

        used_at TIMESTAMP,
        used_by INTEGER REFERENCES users(id),

        notes TEXT,

        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);

    await q(`
      CREATE INDEX IF NOT EXISTS idx_graduation_tickets_student_id
      ON graduation_tickets(student_id);
    `);

    await q(`
      CREATE INDEX IF NOT EXISTS idx_graduation_tickets_status
      ON graduation_tickets(status);
    `);

await q(`
  CREATE TABLE IF NOT EXISTS graduation_ticket_logs (
    id SERIAL PRIMARY KEY,

    ticket_id INTEGER REFERENCES graduation_tickets(id) ON DELETE CASCADE,

    action VARCHAR(50) NOT NULL,

    previous_status VARCHAR(30),
    new_status VARCHAR(30),

    scanned_token VARCHAR(180),

    performed_by INTEGER REFERENCES users(id),

    ip_address VARCHAR(100),
    user_agent TEXT,

    created_at TIMESTAMP DEFAULT NOW()
  );
`);

await q(`
  ALTER TABLE students
  ADD COLUMN IF NOT EXISTS graduation_active BOOLEAN NOT NULL DEFAULT true;
`);

await q(`
  UPDATE students
  SET graduation_active = true
  WHERE graduation_active IS NULL;
`);

res.send("Tablas de boletos creadas correctamente");

  } catch (err) {
    console.error(err);
    res.status(500).send("Error al crear tablas de boletos");
  }
});
app.get("/setup-ticket-operators", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {

    await q(`
      CREATE TABLE IF NOT EXISTS ticket_operators (
        id SERIAL PRIMARY KEY,

        full_name VARCHAR(150) NOT NULL,

        pin_hash TEXT NOT NULL,

        active BOOLEAN NOT NULL DEFAULT TRUE,

        failed_attempts INTEGER NOT NULL DEFAULT 0,

        locked_until TIMESTAMP,

        created_by INTEGER REFERENCES users(id),

        created_at TIMESTAMP DEFAULT NOW(),

        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);

    await q(`
      CREATE INDEX IF NOT EXISTS idx_ticket_operators_active
      ON ticket_operators(active);
    `);
await q(`
  ALTER TABLE graduation_tickets
  ADD COLUMN IF NOT EXISTS used_by_operator
  INTEGER REFERENCES ticket_operators(id);
`);

await q(`
  ALTER TABLE graduation_ticket_logs
  ADD COLUMN IF NOT EXISTS performed_by_operator
  INTEGER REFERENCES ticket_operators(id);
`);
    res.send("Tabla de operadores de acceso creada correctamente");

  } catch (err) {

    console.error(
      "Error al crear tabla de operadores:",
      err
    );

    res.status(500).send(
      "Error al crear tabla de operadores"
    );
  }
});
app.get("/admin/ticket-operators", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {

    const operatorsResult = await q(`
      SELECT
        id,
        full_name,
        active,
        failed_attempts,
        locked_until,
        created_at,
        updated_at
      FROM ticket_operators
      ORDER BY full_name ASC
    `);

    const operators = operatorsResult.rows.map(operator => ({
      ...operator,

      created_at_fmt: operator.created_at
        ? dayjs(operator.created_at).format("DD/MM/YYYY HH:mm")
        : "",

      updated_at_fmt: operator.updated_at
        ? dayjs(operator.updated_at).format("DD/MM/YYYY HH:mm")
        : "",

      locked_until_fmt: operator.locked_until
        ? dayjs(operator.locked_until).format("DD/MM/YYYY HH:mm")
        : ""
    }));

res.render("ticket_operators_admin", {
  operators,
  queryCreated: req.query.created || ""
});
  } catch (err) {

    console.error(
      "Error al cargar operadores de acceso:",
      err
    );

    res.status(500).send(
      "Error al cargar operadores de acceso"
    );
  }
});
app.post("/admin/ticket-operators/create", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {

    const fullName = String(
      req.body.full_name || ""
    ).trim();

    const pin = String(
      req.body.pin || ""
    ).trim();

    // Validar nombre
    if (!fullName) {
      return res.status(400).send(
        "El nombre del operador es obligatorio"
      );
    }

    // El PIN debe tener exactamente 4 números
    if (!/^[0-9]{4}$/.test(pin)) {
      return res.status(400).send(
        "El PIN debe contener exactamente 4 números"
      );
    }

    // Revisar operadores activos
    const operatorsResult = await q(`
      SELECT
        id,
        full_name,
        pin_hash
      FROM ticket_operators
      WHERE active = TRUE
    `);

    // Evitar que dos operadores tengan el mismo PIN
    for (const operator of operatorsResult.rows) {

      const samePin = await bcrypt.compare(
        pin,
        operator.pin_hash
      );

      if (samePin) {
        return res.status(400).send(
          "Ese PIN ya pertenece a otro operador. Utiliza uno diferente."
        );
      }
    }

    // Proteger PIN
    const pinHash = await bcrypt.hash(
      pin,
      10
    );

    // Crear operador
    await q(
      `
      INSERT INTO ticket_operators (
        full_name,
        pin_hash,
        active,
        failed_attempts,
        created_at,
        updated_at
      )
      VALUES (
        $1,
        $2,
        TRUE,
        0,
        NOW(),
        NOW()
      )
      `,
      [
        fullName,
        pinHash
      ]
    );

    // Regresar al panel
    res.redirect(
      "/admin/ticket-operators?created=1"
    );

  } catch (err) {

    console.error(
      "Error al crear operador de acceso:",
      err
    );

    res.status(500).send(
      "Error al crear operador de acceso"
    );
  }
});
app.post("/admin/ticket-operators/:id/toggle", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {

    const operatorId = Number(req.params.id);

    if (!Number.isInteger(operatorId) || operatorId <= 0) {
      return res.status(400).send(
        "Operador no válido"
      );
    }

    const operatorResult = await q(
      `
      SELECT
        id,
        full_name,
        active
      FROM ticket_operators
      WHERE id = $1
      LIMIT 1
      `,
      [operatorId]
    );

    if (operatorResult.rows.length === 0) {
      return res.status(404).send(
        "Operador no encontrado"
      );
    }

    const operator = operatorResult.rows[0];

    const newStatus = !operator.active;

    await q(
      `
      UPDATE ticket_operators
      SET
        active = $1,
        failed_attempts = 0,
        locked_until = NULL,
        updated_at = NOW()
      WHERE id = $2
      `,
      [
        newStatus,
        operatorId
      ]
    );

    res.redirect(
      "/admin/ticket-operators"
    );

  } catch (err) {

    console.error(
      "Error al cambiar estado del operador:",
      err
    );

    res.status(500).send(
      "Error al cambiar estado del operador"
    );
  }
});
app.post("/admin/ticket-operators/:id/change-pin", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {

    const operatorId = Number(req.params.id);
    const newPin = String(req.body.pin || "").trim();

    if (!Number.isInteger(operatorId) || operatorId <= 0) {
      return res.status(400).send("Operador no válido");
    }

    if (!/^[0-9]{4}$/.test(newPin)) {
      return res.status(400).send(
        "El PIN debe contener exactamente 4 números"
      );
    }

    const operatorResult = await q(
      `
      SELECT
        id,
        full_name
      FROM ticket_operators
      WHERE id = $1
      LIMIT 1
      `,
      [operatorId]
    );

    if (operatorResult.rows.length === 0) {
      return res.status(404).send(
        "Operador no encontrado"
      );
    }

    // Evitar PIN duplicado entre operadores activos
    const activeOperators = await q(
      `
      SELECT
        id,
        pin_hash
      FROM ticket_operators
      WHERE active = TRUE
        AND id <> $1
      `,
      [operatorId]
    );

    for (const operator of activeOperators.rows) {

      const samePin = await bcrypt.compare(
        newPin,
        operator.pin_hash
      );

      if (samePin) {
        return res.status(400).send(
          "Ese PIN ya pertenece a otro operador activo"
        );
      }
    }

    const newPinHash = await bcrypt.hash(
      newPin,
      10
    );

    await q(
      `
      UPDATE ticket_operators
      SET
        pin_hash = $1,
        failed_attempts = 0,
        locked_until = NULL,
        updated_at = NOW()
      WHERE id = $2
      `,
      [
        newPinHash,
        operatorId
      ]
    );

    res.redirect(
      "/admin/ticket-operators?pinChanged=1"
    );

  } catch (err) {

    console.error(
      "Error al cambiar PIN del operador:",
      err
    );

    res.status(500).send(
      "Error al cambiar PIN del operador"
    );
  }
});
app.get("/setup-first-ticket-operator", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {

    const fullName = "Operador Acceso 1";

    // PIN temporal para pruebas
    const pin = "4821";

    const existingOperator = await q(
      `
      SELECT id
      FROM ticket_operators
      WHERE full_name = $1
      LIMIT 1
      `,
      [fullName]
    );

    if (existingOperator.rows.length > 0) {
      return res.send(`
        <h2>Operador ya existente</h2>
        <p>${fullName} ya está registrado.</p>
      `);
    }

    const pinHash = await bcrypt.hash(pin, 10);

    await q(
      `
      INSERT INTO ticket_operators (
        full_name,
        pin_hash,
        active
      )
      VALUES ($1, $2, TRUE)
      `,
      [
        fullName,
        pinHash
      ]
    );

    res.send(`
      <h2>Operador creado correctamente</h2>

      <p>
        <strong>Nombre:</strong>
        ${fullName}
      </p>

      <p>
        <strong>PIN temporal:</strong>
        ${pin}
      </p>

      <p>
        El PIN fue almacenado de forma protegida.
      </p>
    `);

  } catch (err) {

    console.error(
      "Error al crear operador de acceso:",
      err
    );

    res.status(500).send(
      "Error al crear operador de acceso"
    );
  }
});
app.get("/tickets/access-login", (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">
      <meta
        name="viewport"
        content="width=device-width, initial-scale=1, viewport-fit=cover"
      >

      <title>Acceso por PIN | ITCC</title>

      <style>
        *{
          box-sizing:border-box;
        }

        body{
          margin:0;
          min-height:100vh;
          padding:24px;

          display:flex;
          align-items:center;
          justify-content:center;

          font-family:Arial,Helvetica,sans-serif;

          background:#17003E;
          color:#ffffff;
        }

        .login-card{
          width:100%;
          max-width:420px;

          padding:28px;

          text-align:center;

          background:rgba(255,255,255,.08);
          border:1px solid rgba(255,255,255,.12);
          border-radius:24px;
        }

        .badge{
          display:inline-block;

          padding:8px 12px;

          color:#17003E;
          background:#FFC400;

          border-radius:999px;

          font-size:12px;
          font-weight:800;
        }

        h1{
          margin:20px 0 8px;

          font-size:30px;
        }

        p{
          margin:0 0 24px;

          color:rgba(255,255,255,.70);

          font-size:14px;
          line-height:1.5;
        }

        input{
          width:100%;

          padding:18px;

          text-align:center;

          color:#ffffff;
          background:rgba(255,255,255,.08);

          border:1px solid rgba(255,255,255,.16);
          border-radius:16px;

          font-size:28px;
          font-weight:800;
          letter-spacing:12px;

          outline:none;
        }

        input::placeholder{
          color:rgba(255,255,255,.35);
        }

        button{
          width:100%;

          margin-top:16px;
          padding:17px;

          border:0;
          border-radius:16px;

          background:#FFC400;
          color:#17003E;

          font-size:17px;
          font-weight:800;

          cursor:pointer;
        }
      </style>
    </head>

    <body>

      <main class="login-card">

        <span class="badge">
          CONTROL DE ACCESO
        </span>

        <h1>
          Ingresa tu PIN
        </h1>

        <p>
          Acceso exclusivo para personal autorizado de boletos.
        </p>

        <form
          method="POST"
          action="/tickets/access-login"
        >

          <input
            name="pin"
            type="password"
            inputmode="numeric"
            maxlength="4"
            pattern="[0-9]{4}"
            placeholder="••••"
            autocomplete="off"
            required
          >

          <button type="submit">
            INGRESAR
          </button>

        </form>

      </main>

    </body>
    </html>
  `);
});
app.post("/tickets/access-login", async (req, res) => {
  try {
    const pin = String(req.body.pin || "").trim();

    if (!/^[0-9]{4}$/.test(pin)) {
      return res.status(400).send("PIN no válido");
    }

    const operatorsResult = await q(
      `
      SELECT
        id,
        full_name,
        pin_hash,
        active,
        failed_attempts,
        locked_until
      FROM ticket_operators
      WHERE active = TRUE
      `
    );

    let matchedOperator = null;

    for (const operator of operatorsResult.rows) {

      if (
        operator.locked_until &&
        dayjs(operator.locked_until).isAfter(dayjs())
      ) {
        continue;
      }

      const matches = await bcrypt.compare(
        pin,
        operator.pin_hash
      );

      if (matches) {
        matchedOperator = operator;
        break;
      }
    }

    if (!matchedOperator) {
      return res.status(401).send(`
        <h2>PIN incorrecto</h2>
        <p>El PIN ingresado no corresponde a un operador autorizado.</p>
        <p>
          <a href="/tickets/access-login">
            Intentar nuevamente
          </a>
        </p>
      `);
    }

    req.session.ticketOperator = {
      id: matchedOperator.id,
      full_name: matchedOperator.full_name,
      last_activity: Date.now()
    };

    await q(
      `
      UPDATE ticket_operators
      SET
        failed_attempts = 0,
        locked_until = NULL,
        updated_at = NOW()
      WHERE id = $1
      `,
      [matchedOperator.id]
    );

    res.redirect("/tickets/access-control");

  } catch (err) {

    console.error(
      "Error en login de operador:",
      err
    );

    res.status(500).send(
      "Error al iniciar sesión de operador"
    );
  }
});
app.get("/setup-demo-tickets", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {
    const studentId = 766;

    // Queremos 15 boletos incluidos en total:
    // 5 originales + 10 nuevos de prueba
    const includedTickets = 15;

    const studentResult = await q(
      `
      SELECT id, full_name
      FROM students
      WHERE id = $1
      LIMIT 1
      `,
      [studentId]
    );

    if (studentResult.rows.length === 0) {
      return res.status(404).send("Alumno de prueba no encontrado");
    }

    const existingResult = await q(
      `
      SELECT COUNT(*)::int AS total
      FROM graduation_tickets
      WHERE student_id = $1
        AND ticket_type = 'INCLUDED'
      `,
      [studentId]
    );

    const existingTickets = Number(
      existingResult.rows[0]?.total || 0
    );

    const currentYear = new Date().getFullYear();

    const missingTickets =
      Math.max(0, includedTickets - existingTickets);

    for (
      let index = 1;
      index <= missingTickets;
      index += 1
    ) {
      const ticketNumber =
        existingTickets + index;

      const folio =
        `ITCC-${currentYear}-${studentId}-${String(
          ticketNumber
        ).padStart(3, "0")}`;

      const secureToken =
        crypto.randomUUID();

      await q(
        `
        INSERT INTO graduation_tickets (
          student_id,
          folio,
          secure_token,
          ticket_type,
          status
        )
        VALUES ($1, $2, $3, 'INCLUDED', 'AVAILABLE')
        ON CONFLICT (folio) DO NOTHING
        `,
        [
          studentId,
          folio,
          secureToken
        ]
      );
    }

    const finalResult = await q(
      `
      SELECT
        folio,
        status,
        ticket_type,
        secure_token
      FROM graduation_tickets
      WHERE student_id = $1
      ORDER BY id ASC
      `,
      [studentId]
    );

    const folios = finalResult.rows
      .map(ticket => `
        <strong>${ticket.folio}</strong><br>
        Estado: ${ticket.status}<br>
        Token: ${ticket.secure_token}<br><br>
      `)
      .join("");

    res.send(`
      <h2>Boletos de prueba listos</h2>

      <p>
        Alumno:
        ${studentResult.rows[0].full_name}
      </p>

      <p>
        Total de boletos:
        ${finalResult.rows.length}
      </p>

      <p>
        Nuevos boletos creados:
        ${missingTickets}
      </p>

      <hr>

      ${folios}
    `);

  } catch (err) {

    console.error(
      "Error al generar boletos de prueba:",
      err
    );

    res
      .status(500)
      .send(
        "Error al generar boletos de prueba"
      );
  }
});
app.get("/setup-student-status", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {
    await q(`
      ALTER TABLE students
      ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
    `);

    await q(`
      UPDATE students
      SET status = 'ACTIVE'
      WHERE status IS NULL OR status = ''
    `);

    res.send("Columna status agregada correctamente en students");
  } catch (err) {
    console.error("Error agregando status a students:", err);
    res.status(500).send("Error al agregar columna status en students");
  }
});
app.get("/setup-student-billing", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {
    await q(`
      ALTER TABLE students
      ADD COLUMN IF NOT EXISTS billing_active BOOLEAN NOT NULL DEFAULT false
    `);

    await q(`
      UPDATE students
      SET billing_active = false
      WHERE billing_active IS NULL
    `);

    res.send("Columna billing_active agregada correctamente en students");
  } catch (err) {
    console.error("Error agregando billing_active a students:", err);
    res.status(500).send("Error al agregar columna billing_active en students");
  }
});
// ==========================================
// PROTECCION DE PRECIOS HISTORICOS
// ==========================================

app.get("/setup-package-prices", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {

    await q(`
      ALTER TABLE students
      ADD COLUMN IF NOT EXISTS contracted_package_price NUMERIC(12,2);

      UPDATE students s
      SET contracted_package_price = p.cost
      FROM packages p
      WHERE s.package_id = p.id
        AND s.contracted_package_price IS NULL;

      CREATE OR REPLACE FUNCTION preserve_student_package_price()
      RETURNS TRIGGER AS $$
      BEGIN

        IF TG_OP = 'UPDATE' THEN

          IF NEW.package_id IS NOT DISTINCT FROM OLD.package_id
            AND NEW.contracted_package_price IS NOT NULL THEN
            RETURN NEW;
          END IF;

        END IF;

        SELECT p.cost
        INTO NEW.contracted_package_price
        FROM packages p
        WHERE p.id = NEW.package_id
        FOR SHARE;

        RETURN NEW;

      END;
      $$ LANGUAGE plpgsql;

      DROP TRIGGER IF EXISTS preserve_package_price
      ON students;

      CREATE TRIGGER preserve_package_price
      BEFORE INSERT OR UPDATE OF package_id
      ON students
      FOR EACH ROW
      EXECUTE FUNCTION preserve_student_package_price();
    `);

    const result = await q(`
      SELECT
        p.name,
        p.cost,
        COUNT(s.id)::int AS students,
        COUNT(s.id) FILTER (
          WHERE s.contracted_package_price
            IS DISTINCT FROM p.cost
        )::int AS different_prices
      FROM packages p
      LEFT JOIN students s ON s.package_id = p.id
      GROUP BY p.id, p.name, p.cost
      ORDER BY p.id
    `);

    const report = result.rows.map(p =>
      p.name +
      " | Precio actual: $" + p.cost +
      " | Alumnos: " + p.students +
      " | Precios diferentes: " + p.different_prices
    ).join("\n");

    res.type("text/plain").send(
      "Protección de precios preparada correctamente.\n\n" +
      report
    );

  } catch (err) {
    console.error("Error preparando precios históricos:", err);
    res.status(500).send("Error al preparar precios históricos.");
  }
});
// ==========================================
// GENERACION PERMANENTE DE FOLIOS DE HISTORIAL
// ==========================================

async function assignMissingPaymentHistoryFolios(
  query,
  studentId = null
) {
  return query(`
    UPDATE students s

    SET payment_history_folio =
      'HP-' ||

      COALESCE(
        (
          SELECT gy.year::text
          FROM graduation_years gy
          WHERE gy.id = s.year_id
        ),
        EXTRACT(YEAR FROM NOW())::int::text
      )

      || '-' ||

      LPAD(
        s.id::text,
        GREATEST(6, LENGTH(s.id::text)),
        '0'
      ),

      payment_history_folio_created_at =
        COALESCE(
          s.payment_history_folio_created_at,
          NOW()
        )

    WHERE s.billing_active IS TRUE

      AND NULLIF(
        BTRIM(s.payment_history_folio),
        ''
      ) IS NULL

      AND (
        $1::int IS NULL
        OR s.id = $1
      )

    RETURNING
      s.id,
      s.payment_history_folio

  `, [studentId]);
}

// ==========================================
// CONFIGURACION AUTOMATICA EN POSTGRESQL
// ==========================================

async function preparePaymentHistoryFolios() {

  const client = await pool.connect();

  try {

    await client.query("BEGIN");

    await client.query(
      "SET LOCAL lock_timeout = '5s'"
    );

    await client.query(
      "SET LOCAL statement_timeout = '30s'"
    );

    await client.query(`

      ALTER TABLE students

        ADD COLUMN IF NOT EXISTS
          payment_history_folio TEXT,

        ADD COLUMN IF NOT EXISTS
          payment_history_folio_created_at TIMESTAMP,

        ADD COLUMN IF NOT EXISTS
          payment_history_status TEXT
          NOT NULL DEFAULT 'ACTIVE';

      CREATE OR REPLACE FUNCTION
        itcc_assign_payment_history_folio()

      RETURNS TRIGGER AS $folio$

      DECLARE

        folio_year TEXT;

      BEGIN

        IF NEW.billing_active IS TRUE

          AND NULLIF(
            BTRIM(NEW.payment_history_folio),
            ''
          ) IS NULL

        THEN

          SELECT gy.year::text
          INTO folio_year
          FROM graduation_years gy
          WHERE gy.id = NEW.year_id;

          NEW.payment_history_folio :=

            'HP-' ||

            COALESCE(
              folio_year,
              EXTRACT(YEAR FROM NOW())::int::text
            )

            || '-' ||

            LPAD(
              NEW.id::text,
              GREATEST(
                6,
                LENGTH(NEW.id::text)
              ),
              '0'
            );

          NEW.payment_history_folio_created_at :=

            COALESCE(
              NEW.payment_history_folio_created_at,
              NOW()
            );

        END IF;

        RETURN NEW;

      END;

      $folio$ LANGUAGE plpgsql;

      DROP TRIGGER IF EXISTS
        itcc_payment_history_folio_on_billing

      ON students;

      CREATE TRIGGER
        itcc_payment_history_folio_on_billing

      BEFORE INSERT OR UPDATE OF
        billing_active,
        payment_history_folio

      ON students

      FOR EACH ROW

      EXECUTE FUNCTION
        itcc_assign_payment_history_folio();

      CREATE UNIQUE INDEX IF NOT EXISTS
        students_payment_history_folio_unique

      ON students(payment_history_folio)

      WHERE NULLIF(
        BTRIM(payment_history_folio),
        ''
      ) IS NOT NULL;

    `);

    const result =
      await assignMissingPaymentHistoryFolios(
        client.query.bind(client)
      );

    await client.query("COMMIT");

    return result.rowCount;

  } catch (err) {

    await client.query("ROLLBACK")
      .catch(rollbackErr => {

        console.error(
          "Error revirtiendo configuracion de folios:",
          rollbackErr
        );

      });

    throw err;

  } finally {

    client.release();

  }

}

// ==========================================
// RUTA ADMINISTRATIVA DE RECUPERACION
// ==========================================

app.get(
  "/setup-payment-history-folios",

  requireAuth,

  requireRole("ADMIN"),

  async (req, res) => {

    try {

      const created =
        await preparePaymentHistoryFolios();

      return res.send(

        "Folios automaticos configurados. " +
        "Folios faltantes completados: " +
        created

      );

    } catch (error) {

      console.error(
        "Error creando folios permanentes:",
        error
      );

      return res.status(500).send(
        "No fue posible preparar los folios permanentes."
      );

    }

  }

);
app.get("/setup-provider-role",
  requireAuth,
  requireRole("ADMIN"),
  async (req, res) => {
    try {
      await q(`
        ALTER TABLE users
        DROP CONSTRAINT IF EXISTS users_role_check
      `);

      await q(`
        ALTER TABLE users
        ADD CONSTRAINT users_role_check
        CHECK (
          role IN ('ADMIN','CAJERO','STUDENT','PROVEEDOR')
        )
      `);

      return res.send(
        "Rol PROVEEDOR habilitado correctamente."
      );
    } catch (error) {
      console.error("Error habilitando rol PROVEEDOR:", error);

      return res
        .status(500)
        .send(
          "No fue posible habilitar el rol PROVEEDOR: " +
          error.message
        );
    }
  }
);
app.get("/setup-create-provider", requireAuth, requireRole("ADMIN"), (req,res) => {
  res.status(410).send("Crea cuentas de proveedores desde Ajustes > Usuarios, con contraseña temporal individual.");
});
app.get("/expenses/contacts/new", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("view_providers"), requirePermission("create_providers"), async (req, res) => {
  const body = `
    <div class="d-flex justify-content-between align-items-center mb-3">
      <h3 class="mb-0">Nuevo proveedor</h3>
      <a class="btn btn-outline-secondary" href="/settings/expense-contacts">Volver</a>
    </div>

    <div class="card">
      <div class="card-body">
        <form method="POST" action="/expenses/contacts/new">
          <div class="row g-3">
            <div class="col-md-6">
              <label class="form-label">Nombre completo</label>
              <input class="form-control" name="full_name" required>
            </div>

            <div class="col-md-6">
              <label class="form-label">Teléfono</label>
              <input class="form-control" name="phone">
            </div>

            <div class="col-md-6">
              <label class="form-label">Tipo</label>
              <select class="form-select" name="contact_type">
                <option value="PROVEEDOR">Proveedor</option>
                <option value="APOYO">Apoyo</option>
                <option value="COLABORADOR">Colaborador</option>
                <option value="OTRO">Otro</option>
              </select>
            </div>

            <div class="col-12">
              <label class="form-label">Observaciones</label>
              <textarea class="form-control" name="notes" rows="3"></textarea>
            </div>
          </div>

          <div class="mt-3 d-flex gap-2">
            <button class="btn btn-primary" type="submit">Guardar proveedor</button>
            <a class="btn btn-outline-secondary" href="/settings/expense-contacts">Cancelar</a>
          </div>
        </form>
      </div>
    </div>
  `;

  render(req, res, "layout", {
    title: "Nuevo proveedor",
    active: "expenses",
    body
  });
});

app.post("/expenses/contacts/new", requireAuth, requireRole("ADMIN","CAJERO"), requirePermission("view_providers"), requirePermission("create_providers"), async (req, res) => {
  const { full_name, phone, contact_type, notes } = req.body;

  await q(
    `INSERT INTO expense_contacts (full_name, phone, contact_type, notes)
     VALUES ($1, $2, $3, $4)`,
    [full_name, phone || "", contact_type || "PROVEEDOR", notes || ""]
  );

  res.redirect("/settings/expense-contacts");
});
// Cashbox endpoints (admin)
app.post("/cashbox/close", requireAuth, requireRole("ADMIN"), async (req,res) => {
  await q(`UPDATE cashbox_state SET is_open=false, updated_by=$1, updated_at=NOW() WHERE id=1`, [req.session.user.id]);
  await audit(req, "CLOSE_CASHBOX", "CASHBOX", 1, {});
  flash(req,"success","Ingresos cerrados.");
  res.redirect("/");
});
app.post("/cashbox/open", requireAuth, requireRole("ADMIN"), async (req,res) => {
  await q(`UPDATE cashbox_state SET is_open=true, updated_by=$1, updated_at=NOW() WHERE id=1`, [req.session.user.id]);
  await audit(req, "OPEN_CASHBOX", "CASHBOX", 1, {});
  flash(req,"success","Ingresos reabiertos.");
  res.redirect("/");
});
// =========================
// Portal del estudiante
// =========================

app.get("/portal/login", (req,res) => {
  res.render("portal_login", { error: null });
});
app.get("/estudiantes", (req,res) => {
  res.render("portal_login", { error: null });
});
app.get(
  "/admin/backfill-extra-tickets",
  requireAuth,
  requireRole("ADMIN"),
  async (req, res) => {
    try {

      // ==========================================
      // VENTAS PAGADAS DE BOLETOS EXTRA
      // ==========================================

      const salesResult = await q(`
        SELECT
          student_id,
          COALESCE(SUM(quantity), 0)::int AS paid_extra_tickets
        FROM extra_ticket_sales
        WHERE payment_status = 'PAID'
        GROUP BY student_id
        ORDER BY student_id ASC
      `);

      let totalCreated = 0;
      const details = [];


      // ==========================================
      // REVISAR ALUMNO POR ALUMNO
      // ==========================================

      for (const sale of salesResult.rows) {

        const studentId =
          Number(sale.student_id);

        const paidExtraTickets =
          Number(sale.paid_extra_tickets || 0);


        // Cuántos EXTRA ya tiene realmente

        const existingResult = await q(
          `
          SELECT COUNT(*)::int AS total
          FROM graduation_tickets
          WHERE student_id = $1
            AND ticket_type = 'EXTRA'
          `,
          [studentId]
        );

        const existingExtraTickets =
          Number(existingResult.rows[0]?.total || 0);

        const missingTickets =
          Math.max(
            0,
            paidExtraTickets - existingExtraTickets
          );


        // ==========================================
        // SI YA LOS TIENE, NO CREAR NADA
        // ==========================================

        if (missingTickets <= 0) {

          details.push({
            studentId,
            paid: paidExtraTickets,
            existing: existingExtraTickets,
            created: 0
          });

          continue;
        }


        // ==========================================
        // OBTENER ÚLTIMO NÚMERO DE FOLIO
        // ==========================================

        const lastNumberResult = await q(
          `
          SELECT
            COALESCE(
              MAX(
                CASE
                  WHEN folio ~ '[0-9]{3}$'
                  THEN RIGHT(folio, 3)::int
                  ELSE 0
                END
              ),
              0
            )::int AS last_number
          FROM graduation_tickets
          WHERE student_id = $1
          `,
          [studentId]
        );

        let lastNumber =
          Number(
            lastNumberResult.rows[0]?.last_number || 0
          );

        const currentYear =
          new Date().getFullYear();


        // ==========================================
        // CREAR SOLO LOS QUE FALTAN
        // ==========================================

        for (
          let index = 1;
          index <= missingTickets;
          index += 1
        ) {

          lastNumber += 1;

          const folio =
            `ITCC-${currentYear}-${studentId}-${String(lastNumber).padStart(3, "0")}`;

          const secureToken =
            crypto.randomUUID();

          await q(
            `
            INSERT INTO graduation_tickets (
              student_id,
              folio,
              secure_token,
              ticket_type,
              status
            )
            VALUES (
              $1,
              $2,
              $3,
              'EXTRA',
              'AVAILABLE'
            )
            `,
            [
              studentId,
              folio,
              secureToken
            ]
          );

          totalCreated += 1;
        }


        details.push({
          studentId,
          paid: paidExtraTickets,
          existing: existingExtraTickets,
          created: missingTickets
        });
      }


      // ==========================================
      // RESULTADO
      // ==========================================

      const rowsHtml = details
        .map(item => `
          <tr>
            <td>${item.studentId}</td>
            <td>${item.paid}</td>
            <td>${item.existing}</td>
            <td>${item.created}</td>
          </tr>
        `)
        .join("");

      res.send(`
        <!doctype html>
        <html lang="es">
        <head>
          <meta charset="utf-8">

          <meta
            name="viewport"
            content="width=device-width, initial-scale=1"
          >

          <title>Corrección boletos extra</title>

          <style>
            body{
              font-family:Arial,sans-serif;
              padding:30px;
              background:#f6f6f8;
            }

            .card{
              max-width:800px;
              margin:auto;
              padding:25px;
              background:#fff;
              border-radius:18px;
              box-shadow:0 4px 20px rgba(0,0,0,.08);
            }

            table{
              width:100%;
              border-collapse:collapse;
              margin-top:20px;
            }

            th,td{
              padding:10px;
              border-bottom:1px solid #ddd;
              text-align:left;
            }

            .ok{
              color:#198754;
              font-weight:700;
            }
          </style>
        </head>

        <body>

          <div class="card">

            <h2>
              Corrección de boletos extra
            </h2>

            <p class="ok">
              Boletos EXTRA creados: ${totalCreated}
            </p>

            <table>

              <thead>
                <tr>
                  <th>Alumno ID</th>
                  <th>Pagados</th>
                  <th>Ya existentes</th>
                  <th>Creados ahora</th>
                </tr>
              </thead>

              <tbody>
                ${rowsHtml}
              </tbody>

            </table>

          </div>

        </body>
        </html>
      `);

    } catch (err) {

      console.error(
        "Error corrigiendo boletos extra:",
        err
      );

      res.status(500).send(
        "Error al corregir boletos extra"
      );
    }
  }
);
app.post("/portal/login", async (req,res) => {
  const { username, password } = req.body;

  const r = await q(
    `SELECT * FROM users WHERE username=$1 AND active=true AND role='STUDENT'`,
    [username]
  );

  const u = r.rows[0];
  if (!u) return res.render("portal_login", { error: "Usuario o contraseña inválidos" });

  const ok = await bcrypt.compare(password, u.password_hash);
  if (!ok) return res.render("portal_login", { error: "Usuario o contraseña inválidos" });

  const sa = await q(
    `SELECT * FROM student_accounts WHERE user_id=$1`,
    [u.id]
  );

  const link = sa.rows[0];
  if (!link) return res.render("portal_login", { error: "Esta cuenta no está vinculada a un alumno" });

  req.session.studentUser = {
    id: u.id,
    username: u.username,
    student_id: link.student_id,
    auth_version:Number(u.auth_version||0)
  };

  res.redirect("/portal");
});

async function requireStudentPortal(req, res, next) {

  const user = req.session.studentUser;

  if (!user) {
    return res.redirect("/portal/login");
  }

  try {

    const result = await q(`
      SELECT u.id,u.auth_version,u.must_change_password
      FROM users u
      JOIN student_accounts sa
        ON sa.user_id = u.id
      WHERE u.id = $1
        AND sa.student_id = $2
        AND u.active = true
        AND u.role = 'STUDENT'
    `, [user.id, user.student_id]);

    if (!result.rows[0]||Number(result.rows[0].auth_version||0)!==Number(user.auth_version||0)) {

      req.session.studentUser = null;

      return res.redirect("/portal/login");

    }

    const route=req.path.replace(/\/+$/,"")||"/";
    if(result.rows[0].must_change_password===true&&route!=="/portal/password"&&route!=="/portal/logout"){
      if(req.method==="GET"||req.method==="HEAD")return res.redirect("/portal/password");
      return res.status(409).send("Cambia tu contraseña temporal desde el portal antes de continuar.");
    }
    next();

  } catch (err) {

    return res.status(500).send(
      "No fue posible validar el acceso."
    );

  }

}
function requireStudentPortalOrAdmin(req, res, next) {

  if (req.session.user?.role === "ADMIN" && Number(req.query.student_id)>0) {
    return requireAuth(req,res,next);
  }

  return requireStudentPortal(req, res, next);
}

app.get("/portal/logout", requireStudentPortal, (req,res) => {
  req.session.studentUser = null;
  res.redirect("/portal/login");
});

app.get("/portal", requireStudentPortal, async (req,res) => {
  const studentId = req.session.studentUser.student_id;

  const info = await getStudentTotals(studentId);
  if (!info) return res.status(404).send("Alumno no encontrado");

  const pay = await q(
    `SELECT id, amount, method, status, note, created_at
     FROM payments
     WHERE student_id=$1
     ORDER BY created_at DESC`,
    [studentId]
  );

  const payments = pay.rows.map(p => ({
    ...p,
    created_at_fmt: dayjs(p.created_at).format("DD/MM/YYYY HH:mm")
  }));

res.render("portal_dashboard", {
  student: info.student,
  totals: info.totals,
  payments,
  canDownloadPaymentHistory: info.student.billing_active === true,
  developmentMode: canUseDevelopmentModules(studentId)
});
});
app.get("/portal/payments", requireStudentPortal, async (req, res) => {
  const studentId = req.session.studentUser.student_id;

  const info = await getStudentTotals(studentId);
  if (!info) return res.status(404).send("Alumno no encontrado");

  const pay=await listStudentPayments(studentId);
  const payments=pay.map(p=>({...p,created_at_fmt:dayjs(p.created_at).format("DD/MM/YYYY HH:mm")}));

  res.render("portal_payments", {
    student: info.student,
    totals: info.totals,
    payments,
    canDownloadPaymentHistory: info.student.billing_active === true
  });
});
app.get("/portal/tickets", requireStudentPortal, async (req, res) => {
  const studentId = req.session.studentUser.student_id;
  const info = await getStudentTotals(studentId);

  if (!info) {
    return res.status(404).send("Alumno no encontrado");
  }
    // CONTROL DE PUBLICACION EN PORTAL ESTUDIANTIL

  const publication =
    await getTicketPublicationSettings();

  if (!publication.portal_enabled) {

    return res.render("portal_tickets", {
      student: info.student,
      totals: info.totals,
      tickets: [],
      publicationEnabled: false,
      developmentMode: canUseDevelopmentModules(studentId)
    });

  }
// ==========================================
// BLOQUEAR BOLETOS SI EXISTE SALDO PENDIENTE
// ==========================================

const hasPendingBalance =
  Number(info.totals.balance || 0) > 0;

if (hasPendingBalance) {
  return res.render("portal_tickets", {
    student: info.student,
    totals: info.totals,
    tickets: [],
    developmentMode: canUseDevelopmentModules(studentId)
  });
}
  // ==========================================
// GENERAR 5 BOLETOS INCLUIDOS AL LIQUIDAR
// ==========================================

await ensureIncludedGraduationTickets(studentId);
  const ticketResult = await q(
    `
    SELECT
      id,
      folio,
      secure_token,
      ticket_type,
      status,
      used_at,
      created_at
FROM graduation_tickets
WHERE student_id = $1
  AND status <> 'CANCELLED'
ORDER BY id ASC
    `,
    [studentId]
  );

const tickets = await Promise.all(
  ticketResult.rows.map(async (ticket) => {

    const verifyUrl =
      `${req.protocol}://${req.get("host")}/tickets/verify/${ticket.secure_token}`;

    const qrDataUrl = await QRCode.toDataURL(verifyUrl, {
      width: 320,
      margin: 2
    });

    return {
      ...ticket,
      verify_url: verifyUrl,
      qr_data_url: qrDataUrl
    };

  })
);

  res.render("portal_tickets", {
    student: info.student,
    totals: info.totals,
    tickets,
    developmentMode: canUseDevelopmentModules(studentId)
  });

});

// ==========================================
// DESCARGAR BOLETO DE GRADUACIÓN EN PDF
// ==========================================

// ==========================================
// LIGAS PRIVADAS DE BOLETOS
// ==========================================
async function ensureIncludedGraduationTickets(studentId) {

  const currentYear = new Date().getFullYear();

  await q(`
    WITH stats AS (
      SELECT
        COUNT(*) FILTER (
          WHERE ticket_type = 'INCLUDED'
            AND itcc_test_voided_at IS NULL
        )::int AS included_count,

        COALESCE(
          MAX(
            CASE
              WHEN folio ~ '-[0-9]+$'
              THEN substring(folio from '-([0-9]+)$')::bigint
              ELSE 0
            END
          ), 0
        )::bigint AS last_number

      FROM graduation_tickets
      WHERE student_id = $1
    )

    INSERT INTO graduation_tickets (
      student_id,
      folio,
      secure_token,
      ticket_type,
      status
    )

    SELECT
      $1,
      CONCAT(
        'ITCC-', $2::int, '-', $1::int, '-',
        LPAD((last_number + n)::text, GREATEST(3, LENGTH((last_number + n)::text)), '0')
      ),
      gen_random_uuid()::text,
      'INCLUDED',
      'AVAILABLE'

    FROM stats
    CROSS JOIN LATERAL generate_series(
      1, GREATEST(0, 5 - included_count)
    ) AS seq(n)

    ON CONFLICT (folio) DO NOTHING

  `, [studentId, currentYear]);

  const result = await q(`
    SELECT COUNT(*)::int AS total
    FROM graduation_tickets
    WHERE student_id = $1
      AND ticket_type = 'INCLUDED'
      AND itcc_test_voided_at IS NULL
  `, [studentId]);

  if (Number(result.rows[0]?.total || 0) < 5) {
    throw new Error("No se completó la generación de boletos.");
  }

}
async function createGraduationDownloadLink(studentId) {
  await q(`
    CREATE TABLE IF NOT EXISTS graduation_download_links (
      token_hash TEXT PRIMARY KEY,
      student_id INTEGER NOT NULL
        REFERENCES students(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  const token = crypto.randomBytes(32).toString("hex");

  const tokenHash = crypto
    .createHash("sha256")
    .update(token)
    .digest("hex");

  await q(`
    INSERT INTO graduation_download_links
      (token_hash, student_id, expires_at)
    VALUES ($1, $2, NOW() + INTERVAL '14 days')
  `, [tokenHash, studentId]);

  return `https://portalitcc.com/boletos/${token}`;
}

async function getPrivateTicketStudent(token) {

  if (!/^[a-f0-9]{64}$/.test(String(token || ""))) {
    return null;
  }

  const tokenHash = crypto
    .createHash("sha256")
    .update(token)
    .digest("hex");

  const result = await q(`
    SELECT s.id
    FROM graduation_download_links l
    JOIN students s ON s.id = l.student_id
    WHERE l.token_hash = $1
      AND l.expires_at > NOW()
      AND s.billing_active = true
      AND s.graduation_active = true
      AND s.package_id IS NOT NULL
      AND COALESCE(s.graduation_status, 'ACTIVE') <> 'REFUNDED'
  `, [tokenHash]);

  const studentId = result.rows[0]?.id;

  if (!studentId) return null;

  const info = await getStudentTotals(studentId);
  const balance = Number(info?.totals?.balance);

  if (
    info?.totals?.balance == null ||
    !Number.isFinite(balance) ||
    balance > 0
  ) {
    return null;
  }

  return studentId;
}

// ==========================================
// PAGINA PRIVADA DE DESCARGA
// ==========================================

app.get("/boletos/:token", async (req, res) => {
  try {

    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");

    const studentId =
      await getPrivateTicketStudent(req.params.token);

    if (!studentId) {
      return res.status(403).send(
        "La liga ha vencido o los boletos no están disponibles."
      );
    }

    const result = await q(`
SELECT id, folio, ticket_type
FROM graduation_tickets
WHERE student_id = $1
  AND status = 'AVAILABLE'
ORDER BY
  CASE WHEN ticket_type = 'INCLUDED' THEN 0 ELSE 1 END,
  id ASC
    `, [studentId]);

    const buttons = result.rows.map((ticket) => `
      <a style="
        display:block;
        padding:15px;
        margin:12px 0;
        background:${ticket.ticket_type === "EXTRA" ? "#967000" : "#482080"};
        color:white;
        text-decoration:none;
        border-radius:8px;
        text-align:center;
      " href="/boletos/${req.params.token}/${ticket.id}">

        ${ticket.ticket_type === "EXTRA"
          ? "Descargar boleto extra"
          : "Descargar boleto incluido"}

        <br>

        <small>
          Folio: ${String(ticket.folio).replace(/[^a-zA-Z0-9_-]/g, "")}
        </small>

      </a>
    `).join("");

    const includedCount = result.rows.filter(
      ticket => ticket.ticket_type === "INCLUDED"
    ).length;

 const extraCount = result.rows.filter(
  ticket => ticket.ticket_type === "EXTRA"
).length;

const studentInfo = await getStudentTotals(studentId);

const ceremony = await getGraduationSettings(
  studentInfo.student.campus_id,
  studentInfo.student.period_id,
  studentInfo.student.year_id
);

const escapeHtml = value => String(value ?? "")
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&#39;");

function safeHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

let ceremonyCard = "";

if (ceremony) {

  const dateText = new Intl.DateTimeFormat("es-MX", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC"
  }).format(new Date(`${ceremony.event_date}T12:00:00Z`));

  const [hours, minutes] =
    ceremony.event_time.split(":").map(Number);

  const timeText =
    `${hours % 12 || 12}:${String(minutes).padStart(2, "0")} ${hours >= 12 ? "P.M." : "A.M."}`;

  const photoUrl = safeHttpsUrl(ceremony.photo_url);
  const mapUrl = safeHttpsUrl(ceremony.map_url);

  ceremonyCard = `
    <div style="
      background:white;
      border-radius:12px;
      overflow:hidden;
      margin-bottom:20px;
      border:1px solid #e5dcef;
    ">

      ${photoUrl ? `
        <img
          src="${escapeHtml(photoUrl)}"
          alt="Recinto de graduacion"
          referrerpolicy="no-referrer"
          style="
            width:100%;
            max-height:260px;
            object-fit:cover;
          ">
      ` : ""}

      <div style="padding:20px;">

        <h2 style="color:#482080;">
          ${escapeHtml(ceremony.event_name)}
        </h2>

        <p>Generacion:
          <b>${escapeHtml(ceremony.generation_label)}</b>
        </p>

        <p>Campus:
          <b>${escapeHtml(studentInfo.student.campus_name)}</b>
        </p>

        <p>Fecha: <b>${escapeHtml(dateText)}</b></p>

        <p>Horario: <b>${escapeHtml(timeText)}</b></p>

        <p>Sede:
          <b>${escapeHtml(ceremony.venue)}</b>
        </p>

        <p style="white-space:pre-line;">
          ${escapeHtml(ceremony.address_line)}
        </p>

        ${mapUrl ? `
          <a href="${escapeHtml(mapUrl)}"
            target="_blank"
            rel="noopener noreferrer"
            style="
              display:block;
              background:#FFCC00;
              color:#24004D;
              padding:14px;
              text-align:center;
              text-decoration:none;
              font-weight:bold;
              border-radius:8px;
            ">
            Como llegar al evento
          </a>
        ` : ""}

        ${ceremony.recommendation ? `
          <p style="
            background:#f5f2fa;
            padding:12px;
            border-radius:8px;
            white-space:pre-line;
          ">
            ${escapeHtml(ceremony.recommendation)}
          </p>
        ` : ""}

      </div>

    </div>
  `;
}

    res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta name="referrer" content="no-referrer">
        <title>Boletos de graduación | ITCC</title>
      </head>

      <body style="
        font-family:Arial,sans-serif;
        background:#f5f3f8;
        max-width:500px;
        margin:40px auto;
        padding:20px;
      ">

        <h1 style="color:#482080;">ITCC</h1>

        <p>Universidad y Preparatoria</p>

      <h2>Tus boletos de graduación</h2>

${ceremonyCard}

        <div style="
          background:white;
          padding:20px;
          border-radius:10px;
          margin-bottom:20px;
        ">

          <p>Boletos incluidos disponibles: <b>${includedCount}</b></p>

          <p>Boletos extras disponibles: <b>${extraCount}</b></p>

          <p>Total disponible: <b>${result.rows.length}</b></p>

        </div>

        ${buttons || "<p>No hay boletos disponibles.</p>"}

        <p>Cada código QR es válido para un solo acceso.</p>

        <p>Universidad y Preparatoria ITCC</p>

        <p>#YoSoyITCC</p>

      </body>
      </html>
    `);

  } catch (err) {

    console.error("Error consultando boletos privados:", err);

    res.status(500).send(
      "No fue posible consultar tus boletos."
    );

  }
});

// ==========================================
// DESCARGA DE BOLETOS
// ==========================================

app.get([
    "/portal/tickets/:ticketId/download",
    "/boletos/:token/:ticketId"
  ],

  (req, res, next) => {
    if (req.params.token) return next();
    return requireStudentPortal(req, res, next);
  },

  async (req, res) => {
    try {

      // CONTROL EXCLUSIVO DEL PORTAL ESTUDIANTIL

      if (!req.params.token) {

        const publication =
          await getTicketPublicationSettings();

        if (!publication.portal_enabled) {

          return res.redirect("/portal/tickets");

        }

      }

      if (req.params.token) {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("X-Robots-Tag", "noindex, nofollow");
      }

      const studentId = req.params.token
        ? await getPrivateTicketStudent(req.params.token)
        : req.session.studentUser.student_id;

      if (!studentId) {
        return res.status(403).send(
          "Descarga no autorizada o liga vencida."
        );
      }

// ==========================================
// BLOQUEAR DESCARGA SI EXISTE ADEUDO
// ==========================================

const paymentInfo =
  await getStudentTotals(studentId);

if (!paymentInfo) {
  return res
    .status(404)
    .send("Alumno no encontrado");
}

const hasPendingBalance =
  Number(paymentInfo.totals.balance || 0) > 0;

if (hasPendingBalance) {
  return res.redirect("/portal/tickets");
}


const ticketId =
  Number(req.params.ticketId);

      if (!Number.isInteger(ticketId) || ticketId <= 0) {
        return res
          .status(400)
          .send("Boleto no válido");
      }


      // ==========================================
      // OBTENER INFORMACIÓN DEL BOLETO
      // ==========================================

      const ticketResult = await q(
        `
        SELECT
          gt.id,
          gt.folio,
          gt.secure_token,
          gt.ticket_type,
          gt.status,
          gt.used_at,
          gt.created_at,

          s.full_name AS student_name,
          s.phone_e164,

          c.name AS campus_name,

          p.name AS package_name

        FROM graduation_tickets gt

        LEFT JOIN students s
          ON s.id = gt.student_id

        LEFT JOIN campuses c
          ON c.id = s.campus_id

        LEFT JOIN packages p
          ON p.id = s.package_id

        WHERE gt.id = $1
          AND gt.student_id = $2

        LIMIT 1
        `,
        [
          ticketId,
          studentId
        ]
      );


      if (ticketResult.rows.length === 0) {
        return res
          .status(404)
          .send("Boleto no encontrado");
      }


    const ticket =
  ticketResult.rows[0];

if (
  req.params.token &&
  ticket.status !== "AVAILABLE"
) {
  return res.status(403).send(
    "Este boleto ya no está disponible."
  );
}


      // ==========================================
      // INFORMACIÓN DEL EVENTO
      // ==========================================

   const ceremonyConfig = await getGraduationSettings(
  paymentInfo.student.campus_id,
  paymentInfo.student.period_id,
  paymentInfo.student.year_id
);

if (!ceremonyConfig) {
  return res.status(409).type("text/plain").send(
    "Todavía no se ha configurado la ceremonia de graduación correspondiente a este alumno."
  );
}

const formattedDate = new Intl.DateTimeFormat("es-MX", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC"
}).format(
  new Date(`${ceremonyConfig.event_date}T12:00:00Z`)
);

const [hours, minutes] =
  ceremonyConfig.event_time.split(":").map(Number);

const formattedTime =
  `${hours % 12 || 12}:${String(minutes).padStart(2, "0")} ${hours >= 12 ? "P.M." : "A.M."}`;

const eventInfo = {
  event_name: ceremonyConfig.event_name,
  generation_label: ceremonyConfig.generation_label,
  campus_label: ticket.campus_name || "Campus ITCC",
  event_date_text: formattedDate,
  event_time_text: formattedTime,
  venue: ceremonyConfig.venue,
  address_line: ceremonyConfig.address_line || "",
  map_url: ceremonyConfig.map_url || "",
  photo_url: ceremonyConfig.photo_url || "",
  student_name_mode: ceremonyConfig.student_name_mode,
  show_phone: ceremonyConfig.show_phone,
  recommendation: ceremonyConfig.recommendation || ""
};


      // ==========================================
      // GENERAR QR REAL
      // ==========================================

      const verifyUrl =
        `${req.protocol}://${req.get("host")}/tickets/verify/${ticket.secure_token}`;

      const qrDataUrl =
        await QRCode.toDataURL(
          verifyUrl,
          {
            width: 500,
            margin: 1
          }
        );

      const qrImageBuffer =
        Buffer.from(
          qrDataUrl.replace(
            /^data:image\/png;base64,/,
            ""
          ),
          "base64"
        );


      // ==========================================
      // NOMBRE DEL ARCHIVO
      // ==========================================

      const safeFileName =
        `boleto-${ticket.folio}`
          .replace(
            /[^a-zA-Z0-9-_]/g,
            "-"
          );

      res.setHeader(
        "Content-Type",
        "application/pdf"
      );

      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${safeFileName}.pdf"`
      );


      // ==========================================
      // CREAR PDF
      // ==========================================

      const doc =
        new PDFDocument({
        size: [543, 1000],
          margin: 0
        });

      doc.pipe(res);


      // ==========================================
      // PLANTILLA GRÁFICA
      // ==========================================

      const ticketTemplatePath =
        path.join(
          __dirname,
          "public",
          "images",
          "boleto-graduacion-base.jpg"
        );

    doc.image(
  ticketTemplatePath,
  0,
  0,
  {
    width: 543,
    height: 724
  }
);

// ==========================================
// GENERACION EDITABLE DESDE AJUSTES
// ==========================================

const generationText = "GENERACIÓN " +
  String(eventInfo.generation_label || "")
    .replace(/^generaci[oó]n\s*/i, "")
    .trim()
    .toUpperCase();

doc.save();

doc.roundedRect(43, 217, 298, 24, 3)
  .fill("#10064F");

doc.fillColor("#FFCC00")
  .font("Helvetica");

let generationFontSize = 15;

doc.fontSize(generationFontSize);

while (
  doc.widthOfString(generationText, {
    characterSpacing: 1
  }) > 282 &&
  generationFontSize > 8
) {
  generationFontSize--;
  doc.fontSize(generationFontSize);
}

doc.text(generationText, 50, 222, {
  width: 282,
  height: 18,
  characterSpacing: 1,
  ellipsis: true
});

doc.restore();


      // ==========================================
      // INCLUIDO / EXTRA
      // ==========================================

      doc
        .fillColor("#17003E")
        .font("Helvetica-Bold")
        .fontSize(13)
        .text(
          ticket.ticket_type === "EXTRA"
            ? "EXTRA"
            : "INCLUIDO",
          373,
          78,
          {
            width: 126,
            align: "center"
          }
        );


     // ==========================================
// CEREMONIA
// ==========================================

doc
  .fillColor("#17003E")
  .font("Helvetica")
  .fontSize(9)
  .text(
    eventInfo.event_name,
    88,
    389,
    {
      width: 175,
      align: "left"
    }
  );


// ==========================================
// CAMPUS
// ==========================================

doc
  .fillColor("#17003E")
  .font("Helvetica")
  .fontSize(9)
  .text(
    eventInfo.campus_label,
    88,
    455,
    {
      width: 175,
      align: "left"
    }
  );


// ==========================================
// FECHA
// ==========================================

doc
  .fillColor("#17003E")
  .font("Helvetica")
  .fontSize(9)
  .text(
    eventInfo.event_date_text,
    88,
    520,
    {
      width: 175,
      align: "left"
    }
  );


// ==========================================
// HORA
// ==========================================

doc
  .fillColor("#17003E")
  .font("Helvetica-Bold")
  .fontSize(10)
  .text(
    eventInfo.event_time_text,
    88,
    585,
    {
      width: 175,
      align: "left"
    }
  );


// ==========================================
// SEDE
// ==========================================

doc
  .fillColor("#17003E")
  .font("Helvetica")
  .fontSize(8)
  .text(
    eventInfo.venue,
    88,
    650,
    {
      width: 175,
      align: "left"
    }
  );


// ==========================================
// DIRECCION Y DATOS ADICIONALES
// ==========================================

doc
  .fillColor("#17003E")
  .font("Helvetica")
  .fontSize(7)
  .text("Ver informacion inferior", 88, 708, {
    width: 175,
    height: 12
  });

doc.rect(0, 724, 543, 276)
  .fill("#F5F2FA");

doc.rect(25, 738, 493, 242)
  .fill("#FFFFFF");

doc
  .fillColor("#482080")
  .font("Helvetica-Bold")
  .fontSize(15)
  .text("Informacion adicional", 40, 752);

let detailY = 778;

function writeTicketDetail(label, value, maxHeight) {

  if (!value) return;

  doc
    .fillColor("#17003E")
    .font("Helvetica-Bold")
    .fontSize(10)
    .text(label, 40, detailY, {
      width: 463
    });

  detailY += 13;

  const cleanValue = String(value).trim();

  doc.font("Helvetica").fontSize(9);

  const textHeight = Math.min(
    doc.heightOfString(cleanValue, {
      width: 463
    }),
    maxHeight
  );

  doc.text(cleanValue, 40, detailY, {
    width: 463,
    height: maxHeight,
    ellipsis: true
  });

  detailY += textHeight + 6;
}

if (eventInfo.student_name_mode === "FULL") {
  writeTicketDetail(
    "Nombre del alumno",
    ticket.student_name,
    24
  );
}

if (eventInfo.student_name_mode === "FIRST") {
  writeTicketDetail(
    "Nombre del alumno",
    String(ticket.student_name || "").trim().split(/\s+/)[0],
    14
  );
}

if (eventInfo.show_phone) {
  writeTicketDetail(
    "Telefono",
    ticket.phone_e164,
    14
  );
}

writeTicketDetail(
  "Direccion del recinto",
  eventInfo.address_line,
  38
);

writeTicketDetail(
  "Indicaciones para invitados",
  eventInfo.recommendation,
  55
);

if (eventInfo.map_url) {
  doc
    .fillColor("#482080")
    .font("Helvetica-Bold")
    .fontSize(10)
    .text("Consultar ubicacion en Google Maps", 40, detailY, {
      link: eventInfo.map_url,
      underline: true,
      width: 463
    });
}


// ==========================================
// CÓDIGO QR REAL
// ==========================================

doc.image(
  qrImageBuffer,
  337,
  410,
  {
    width: 145,
    height: 145
  }
);


// ==========================================
// FOLIO REAL
// ==========================================

doc
  .fillColor("#17003E")
  .font("Helvetica-Bold")
  .fontSize(9)
  .text(
    ticket.folio || "",
    320,
    635,
    {
      width: 180,
      align: "center"
    }
  );
      // ==========================================
      // FINALIZAR PDF
      // ==========================================

      doc.end();

    } catch (err) {

      console.error(
        "Error al descargar boleto:",
        err
      );

      res
        .status(500)
        .send(
          "Error al descargar boleto"
        );
    }
  }
);
app.get("/tickets/verify/:token", requireTicketOperator, async (req, res) => {
  try {
    const token = String(req.params.token || "").trim();

    if (!token) {
      return res.status(400).send("Código QR no válido");
    }

    const result = await q(
      `
      SELECT
        gt.id,
        gt.folio,
        gt.secure_token,
        gt.ticket_type,
        gt.status,
        gt.used_at,
        gt.created_at,
        s.full_name AS student_name,
        s.phone_e164,
        c.name AS campus_name,
        p.name AS package_name
      FROM graduation_tickets gt
      LEFT JOIN students s ON s.id = gt.student_id
      LEFT JOIN campuses c ON c.id = s.campus_id
      LEFT JOIN packages p ON p.id = s.package_id
      WHERE gt.secure_token = $1
      LIMIT 1
      `,
      [token]
    );

    // ============================================
    // CÓDIGO / QR NO VÁLIDO
    // ============================================

    if (result.rows.length === 0) {
      return res.status(404).send(`
        <!DOCTYPE html>
        <html lang="es">
        <head>
          <meta charset="UTF-8">

          <meta
            name="viewport"
            content="width=device-width, initial-scale=1, viewport-fit=cover"
          >

          <title>Boleto no válido</title>

          <style>
            *{
              box-sizing:border-box;
            }

            body{
              margin:0;
              min-height:100vh;
              padding:24px;

              display:flex;
              align-items:center;
              justify-content:center;

              font-family:Arial,Helvetica,sans-serif;

              background:#17003E;
              color:#ffffff;
            }

            .result-card{
              width:100%;
              max-width:520px;
              padding:28px;

              text-align:center;

              background:rgba(255,255,255,.08);
              border:1px solid rgba(255,255,255,.12);
              border-radius:24px;
            }

            .result-icon{
              width:82px;
              height:82px;

              margin:0 auto 20px;

              display:flex;
              align-items:center;
              justify-content:center;

              border-radius:50%;

              background:#FF6B6B;
              color:#4A0C0C;

              font-size:42px;
              font-weight:800;
            }

            h1{
              margin:0;
              font-size:30px;
              line-height:1.1;
            }

            .message{
              margin:14px auto 0;
              max-width:390px;

              color:rgba(255,255,255,.72);

              font-size:14px;
              line-height:1.5;
            }

            .warning{
              margin-top:22px;
              padding:15px;

              color:#ffffff;
              background:rgba(255,107,107,.12);

              border:1px solid rgba(255,107,107,.25);
              border-radius:15px;

              font-size:13px;
              line-height:1.45;
            }

            .next-button{
              width:100%;

              margin-top:28px;
              padding:18px 20px;

              display:block;

              color:#17003E;
              background:#FFC400;

              border-radius:17px;

              text-decoration:none;

              font-size:17px;
              font-weight:800;
            }

            .panel-button{
              width:100%;

              margin-top:12px;
              padding:15px 20px;

              display:block;

              color:#ffffff;
              background:rgba(255,255,255,.07);

              border:1px solid rgba(255,255,255,.11);
              border-radius:17px;

              text-decoration:none;

              font-size:14px;
              font-weight:700;
            }
          </style>
        </head>

        <body>

          <main class="result-card">

            <div class="result-icon">
              ✕
            </div>

            <h1>
              BOLETO NO VÁLIDO
            </h1>

            <div class="message">
              El código presentado no corresponde a ningún boleto registrado en el sistema.
            </div>

            <div class="warning">
              ⚠️ No permitas el ingreso con este código.
            </div>

            <a
              class="next-button"
              href="/tickets/scan"
            >
              📷 ESCANEAR SIGUIENTE BOLETO
            </a>

            <a
              class="panel-button"
              href="/tickets/access-control"
            >
              Volver al Control de acceso
            </a>

          </main>

        </body>
        </html>
      `);
    }

    const ticket = result.rows[0];

    // ============================================
    // BOLETO YA UTILIZADO
    // ============================================

    if (ticket.status === "USED") {
      return res.send(`
        <!DOCTYPE html>
        <html lang="es">
        <head>
          <meta charset="UTF-8">

          <meta
            name="viewport"
            content="width=device-width, initial-scale=1, viewport-fit=cover"
          >

          <title>Ingreso ya registrado</title>

          <style>
            *{
              box-sizing:border-box;
            }

            body{
              margin:0;
              min-height:100vh;
              padding:24px;

              display:flex;
              align-items:center;
              justify-content:center;

              font-family:Arial,Helvetica,sans-serif;

              background:#17003E;
              color:#ffffff;
            }

            .result-card{
              width:100%;
              max-width:520px;
              padding:28px;

              text-align:center;

              background:rgba(255,255,255,.08);
              border:1px solid rgba(255,255,255,.12);
              border-radius:24px;
            }

            .result-icon{
              width:82px;
              height:82px;

              margin:0 auto 20px;

              display:flex;
              align-items:center;
              justify-content:center;

              border-radius:50%;

              background:#FF6B6B;
              color:#4A0C0C;

              font-size:42px;
              font-weight:800;
            }

            h1{
              margin:0;
              font-size:30px;
              line-height:1.1;
            }

            .message{
              margin-top:12px;

              color:rgba(255,255,255,.72);

              font-size:14px;
              line-height:1.45;
            }

            .data{
              margin-top:22px;
              text-align:left;
            }

            .data-row{
              margin-top:11px;

              color:rgba(255,255,255,.76);

              font-size:15px;
              line-height:1.4;
            }

            .data-row strong{
              color:#ffffff;
            }

            .next-button{
              width:100%;

              margin-top:28px;
              padding:18px 20px;

              display:block;

              color:#17003E;
              background:#FFC400;

              border-radius:17px;

              text-decoration:none;

              font-size:17px;
              font-weight:800;
            }

            .panel-button{
              width:100%;

              margin-top:12px;
              padding:15px 20px;

              display:block;

              color:#ffffff;
              background:rgba(255,255,255,.07);

              border:1px solid rgba(255,255,255,.11);
              border-radius:17px;

              text-decoration:none;

              font-size:14px;
              font-weight:700;
            }
          </style>
        </head>

        <body>

          <main class="result-card">

            <div class="result-icon">
              ✕
            </div>

            <h1>
              INGRESO YA REGISTRADO
            </h1>

            <div class="message">
              Este boleto ya fue utilizado anteriormente y no puede acreditarse nuevamente.
            </div>

            <div class="data">

              <div class="data-row">
                <strong>Folio:</strong>
                ${ticket.folio}
              </div>

              <div class="data-row">
                <strong>Alumno:</strong>
                ${ticket.student_name || ""}
              </div>

              <div class="data-row">
                <strong>Campus:</strong>
                ${ticket.campus_name || ""}
              </div>

              <div class="data-row">
                <strong>Registrado:</strong>
                ${
                  ticket.used_at
                    ? dayjs(ticket.used_at).format("DD/MM/YYYY HH:mm")
                    : "Fecha no disponible"
                }
              </div>

            </div>

            <a
              class="next-button"
              href="/tickets/scan"
            >
              📷 ESCANEAR SIGUIENTE BOLETO
            </a>

            <a
              class="panel-button"
              href="/tickets/access-control"
            >
              Volver al Control de acceso
            </a>

          </main>

        </body>
        </html>
      `);
    }

    // ============================================
    // BOLETO CANCELADO
    // ============================================

    if (ticket.status === "CANCELED") {
      return res.send(`
        <!DOCTYPE html>
        <html lang="es">
        <head>
          <meta charset="UTF-8">

          <meta
            name="viewport"
            content="width=device-width, initial-scale=1, viewport-fit=cover"
          >

          <title>Boleto cancelado</title>

          <style>
            *{
              box-sizing:border-box;
            }

            body{
              margin:0;
              min-height:100vh;
              padding:24px;

              display:flex;
              align-items:center;
              justify-content:center;

              font-family:Arial,Helvetica,sans-serif;

              background:#17003E;
              color:#ffffff;
            }

            .result-card{
              width:100%;
              max-width:520px;
              padding:28px;

              text-align:center;

              background:rgba(255,255,255,.08);
              border:1px solid rgba(255,255,255,.12);
              border-radius:24px;
            }

            .result-icon{
              width:82px;
              height:82px;

              margin:0 auto 20px;

              display:flex;
              align-items:center;
              justify-content:center;

              border-radius:50%;

              background:#FF6B6B;
              color:#4A0C0C;

              font-size:42px;
              font-weight:800;
            }

            h1{
              margin:0;
              font-size:30px;
            }

            .message{
              margin-top:14px;

              color:rgba(255,255,255,.72);

              font-size:14px;
              line-height:1.5;
            }

            .data{
              margin-top:22px;
              text-align:left;
            }

            .data-row{
              margin-top:11px;
              color:rgba(255,255,255,.76);
            }

            .data-row strong{
              color:#ffffff;
            }

            .next-button{
              width:100%;

              margin-top:28px;
              padding:18px 20px;

              display:block;

              color:#17003E;
              background:#FFC400;

              border-radius:17px;

              text-decoration:none;

              font-size:17px;
              font-weight:800;
            }
          </style>
        </head>

        <body>

          <main class="result-card">

            <div class="result-icon">
              ✕
            </div>

            <h1>
              BOLETO CANCELADO
            </h1>

            <div class="message">
              Este boleto fue cancelado y no puede utilizarse para ingresar.
            </div>

            <div class="data">

              <div class="data-row">
                <strong>Folio:</strong>
                ${ticket.folio}
              </div>

              <div class="data-row">
                <strong>Alumno:</strong>
                ${ticket.student_name || ""}
              </div>

            </div>

            <a
              class="next-button"
              href="/tickets/scan"
            >
              📷 ESCANEAR SIGUIENTE BOLETO
            </a>

          </main>

        </body>
        </html>
      `);
    }

    // ============================================
    // OTRO ESTADO NO DISPONIBLE
    // ============================================

    if (ticket.status !== "AVAILABLE") {
      return res.send(`
        <!DOCTYPE html>
        <html lang="es">
        <head>
          <meta charset="UTF-8">

          <meta
            name="viewport"
            content="width=device-width, initial-scale=1, viewport-fit=cover"
          >

          <title>Boleto no disponible</title>

          <style>
            *{
              box-sizing:border-box;
            }

            body{
              margin:0;
              min-height:100vh;
              padding:24px;

              display:flex;
              align-items:center;
              justify-content:center;

              font-family:Arial,Helvetica,sans-serif;

              background:#17003E;
              color:#ffffff;
            }

            .result-card{
              width:100%;
              max-width:520px;
              padding:28px;

              text-align:center;

              background:rgba(255,255,255,.08);
              border:1px solid rgba(255,255,255,.12);
              border-radius:24px;
            }

            .result-icon{
              width:82px;
              height:82px;

              margin:0 auto 20px;

              display:flex;
              align-items:center;
              justify-content:center;

              border-radius:50%;

              background:#FFC400;
              color:#17003E;

              font-size:42px;
              font-weight:800;
            }

            h1{
              margin:0;
              font-size:30px;
            }

            .message{
              margin-top:14px;

              color:rgba(255,255,255,.72);

              font-size:14px;
              line-height:1.5;
            }

            .next-button{
              width:100%;

              margin-top:28px;
              padding:18px 20px;

              display:block;

              color:#17003E;
              background:#FFC400;

              border-radius:17px;

              text-decoration:none;

              font-size:17px;
              font-weight:800;
            }
          </style>
        </head>

        <body>

          <main class="result-card">

            <div class="result-icon">
              !
            </div>

            <h1>
              BOLETO NO DISPONIBLE
            </h1>

            <div class="message">
              Estado actual: ${ticket.status}
            </div>

            <a
              class="next-button"
              href="/tickets/scan"
            >
              📷 ESCANEAR SIGUIENTE BOLETO
            </a>

          </main>

        </body>
        </html>
      `);
    }

    // ============================================
    // BOLETO VÁLIDO / DISPONIBLE
    // ============================================

    return res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="UTF-8">

        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, viewport-fit=cover"
        >

        <title>Verificación de boleto</title>

        <style>
          *{
            box-sizing:border-box;
          }

          body{
            margin:0;
            min-height:100vh;
            padding:24px;

            display:flex;
            align-items:center;
            justify-content:center;

            font-family:Arial,Helvetica,sans-serif;

            background:#17003E;
            color:#ffffff;
          }

          .verify-card{
            width:100%;
            max-width:520px;
            padding:28px;

            background:rgba(255,255,255,.08);
            border:1px solid rgba(255,255,255,.12);
            border-radius:24px;
          }

          .valid-badge{
            display:inline-block;

            padding:8px 12px;

            color:#07381F;
            background:#50E391;

            border-radius:999px;

            font-size:13px;
            font-weight:800;
          }

          h1{
            margin:20px 0 22px;
            font-size:30px;
          }

          .ticket-row{
            margin-top:13px;

            color:rgba(255,255,255,.78);

            font-size:16px;
            line-height:1.4;
          }

          .ticket-row strong{
            color:#ffffff;
          }

          .accredit-form{
            margin-top:28px;
          }

          .accredit-button{
            width:100%;
            padding:17px 20px;

            border:0;
            border-radius:16px;

            background:#FFC400;
            color:#17003E;

            font-size:17px;
            font-weight:800;

            cursor:pointer;
          }

          .warning{
            margin-top:15px;

            color:rgba(255,255,255,.62);

            text-align:center;

            font-size:12px;
            line-height:1.4;
          }

          .scan-button{
            width:100%;

            margin-top:12px;
            padding:15px 20px;

            display:block;

            color:#ffffff;
            background:rgba(255,255,255,.07);

            border:1px solid rgba(255,255,255,.11);
            border-radius:16px;

            text-align:center;
            text-decoration:none;

            font-size:14px;
            font-weight:700;
          }
        </style>
      </head>

      <body>

        <main class="verify-card">

          <span class="valid-badge">
            ✓ BOLETO VÁLIDO
          </span>

          <h1>
            Verificación de acceso
          </h1>

          <div class="ticket-row">
            <strong>Folio:</strong>
            ${ticket.folio}
          </div>

          <div class="ticket-row">
            <strong>Alumno:</strong>
            ${ticket.student_name || ""}
          </div>

          <div class="ticket-row">
            <strong>Campus:</strong>
            ${ticket.campus_name || ""}
          </div>

          <div class="ticket-row">
            <strong>Paquete:</strong>
            ${ticket.package_name || ""}
          </div>

          <div class="ticket-row">
            <strong>Tipo:</strong>
            ${
              ticket.ticket_type === "EXTRA"
                ? "Boleto extra"
                : "Boleto incluido"
            }
          </div>

          <div class="ticket-row">
            <strong>Estado:</strong>
            Disponible
          </div>

          <form
            class="accredit-form"
            method="POST"
            action="/tickets/accredit/${encodeURIComponent(token)}"
          >

            <button
              class="accredit-button"
              type="submit"
            >
              ACREDITAR INGRESO
            </button>

          </form>

          <a
            class="scan-button"
            href="/tickets/scan"
          >
            Volver al escáner
          </a>

          <div class="warning">
            Una vez acreditado, este boleto no podrá volver a utilizarse.
          </div>

        </main>

      </body>
      </html>
    `);

  } catch (err) {
    console.error("Error al verificar boleto:", err);
    res.status(500).send("Error al verificar boleto");
  }
});
app.get("/tickets/access-control", requireTicketOperator, async (req, res) => {
  try {

    // Total de boletos registrados
    const totalResult = await q(`
      SELECT COUNT(*)::int AS total
      FROM graduation_tickets
    `);

    // Boletos todavía disponibles
    const availableResult = await q(`
      SELECT COUNT(*)::int AS total
      FROM graduation_tickets
      WHERE status = 'AVAILABLE'
    `);

    // Boletos ya acreditados
    const usedResult = await q(`
      SELECT COUNT(*)::int AS total
      FROM graduation_tickets
      WHERE status = 'USED'
    `);

    // Últimos accesos registrados
    const recentResult = await q(`
      SELECT
        gt.folio,
        gt.ticket_type,
        gt.used_at,
        s.full_name AS student_name
      FROM graduation_tickets gt
      LEFT JOIN students s
        ON s.id = gt.student_id
      WHERE gt.status = 'USED'
      ORDER BY gt.used_at DESC NULLS LAST
      LIMIT 10
    `);

    const stats = {
      total: totalResult.rows[0]?.total || 0,
      available: availableResult.rows[0]?.total || 0,
      used: usedResult.rows[0]?.total || 0
    };

    const recentAccess = recentResult.rows.map(row => ({
      ...row,
      used_at_fmt: row.used_at
        ? dayjs(row.used_at).format("DD/MM/YYYY HH:mm")
        : "-"
    }));

    res.render("ticket_access_control", {
      stats,
      recentAccess
    });

  } catch (err) {

    console.error(
      "Error al cargar control de acceso:",
      err
    );

    res.status(500).send(
      "Error al cargar el control de acceso"
    );

  }
});
app.get("/tickets/scan", requireTicketOperator, async (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">

      <meta
        name="viewport"
        content="width=device-width, initial-scale=1, viewport-fit=cover"
      >

      <title>Escáner de boletos ITCC</title>

      <style>
        *{
          box-sizing:border-box;
        }

        body{
          margin:0;
          min-height:100vh;
          padding:
            max(24px, env(safe-area-inset-top))
            20px
            max(30px, env(safe-area-inset-bottom));

          font-family:Arial,Helvetica,sans-serif;

          background:#17003E;
          color:#ffffff;
        }

        .scan-app{
          width:100%;
          max-width:560px;
          margin:0 auto;
        }

        .scan-badge{
          display:inline-block;

          padding:8px 13px;

          color:#17003E;
          background:#FFC400;

          border-radius:999px;

          font-size:12px;
          font-weight:800;
        }

        h1{
          margin:20px 0 8px;

          font-size:32px;
          line-height:1.1;
        }

        .intro{
          margin:0;

          color:rgba(255,255,255,.70);

          font-size:14px;
          line-height:1.5;
        }

        .camera-card,
        .manual-card{
          margin-top:24px;
          padding:20px;

          background:rgba(255,255,255,.08);

          border:1px solid rgba(255,255,255,.12);
          border-radius:24px;
        }

        .camera-card h2,
        .manual-card h2{
          margin:0 0 14px;

          font-size:20px;
        }

        #reader{
          width:100%;

          overflow:hidden;

          background:#ffffff;

          border-radius:18px;
        }

        #reader video{
          border-radius:18px;
        }

        .camera-button{
          width:100%;

          margin-top:16px;
          padding:16px;

          border:0;
          border-radius:16px;

          background:#FFC400;
          color:#17003E;

          font-size:16px;
          font-weight:800;

          cursor:pointer;
        }

        .camera-button.stop{
          color:#ffffff;
          background:#8E2A2A;
        }

        .camera-status{
          margin-top:14px;

          color:rgba(255,255,255,.68);

          text-align:center;
          font-size:13px;
          line-height:1.4;
        }

        .divider{
          margin:26px 0 0;

          display:flex;
          align-items:center;
          gap:12px;

          color:rgba(255,255,255,.45);

          font-size:12px;
          font-weight:700;
        }

        .divider::before,
        .divider::after{
          content:"";

          height:1px;
          flex:1;

          background:rgba(255,255,255,.15);
        }

        label{
          display:block;

          margin-bottom:8px;

          font-size:14px;
          font-weight:700;
        }

        input{
          width:100%;

          padding:16px;

          color:#ffffff;
          background:rgba(255,255,255,.08);

          border:1px solid rgba(255,255,255,.16);
          border-radius:15px;

          font-size:16px;
          outline:none;
        }

        input::placeholder{
          color:rgba(255,255,255,.42);
        }

        .verify-button{
          width:100%;

          margin-top:14px;
          padding:17px 20px;

          border:0;
          border-radius:16px;

          background:#ffffff;
          color:#17003E;

          font-size:16px;
          font-weight:800;

          cursor:pointer;
        }

        .security-note{
          margin-top:22px;
          padding:14px 16px;

          color:rgba(255,255,255,.65);

          background:rgba(255,255,255,.04);

          border:1px solid rgba(255,255,255,.08);
          border-radius:16px;

          font-size:12px;
          line-height:1.45;
        }

        @media(max-width:480px){

          h1{
            font-size:28px;
          }

          .camera-card,
          .manual-card{
            padding:17px;
          }

        }
      </style>

      <script
        src="https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js">
      </script>

    </head>

    <body>

      <main class="scan-app">

        <span class="scan-badge">
          CONTROL DE ACCESO
        </span>

        <h1>
          Escáner de boletos
        </h1>

        <p class="intro">
          Escanea el código QR presentado por el invitado.
        </p>

        <section class="camera-card">

          <h2>
            📷 Escanear código QR
          </h2>

          <div id="reader"></div>

          <button
            id="cameraButton"
            class="camera-button"
            type="button"
          >
            INICIAR CÁMARA
          </button>

          <div
            id="cameraStatus"
            class="camera-status"
          >
            La cámara está desactivada.
          </div>

        </section>

        <div class="divider">
          O VERIFICAR MANUALMENTE
        </div>

        <section class="manual-card">

          <h2>
            Ingresar folio
          </h2>

          <form
            method="GET"
            action="/tickets/scan/verify"
          >

            <label for="code">
              Folio o token
            </label>

            <input
              id="code"
              name="code"
              type="text"
              placeholder="Ej. ITCC-2026-766-003"
              autocomplete="off"
              required
            >

            <button
              class="verify-button"
              type="submit"
            >
              VERIFICAR BOLETO
            </button>

          </form>

        </section>

        <div class="security-note">
          Cada boleto puede acreditarse una sola vez. Si un QR ya fue utilizado,
          el sistema mostrará automáticamente la fecha y hora del primer ingreso.
        </div>

      </main>

      <script>

        let scanner = null;
        let cameraActive = false;
        let processingCode = false;

        const cameraButton =
          document.getElementById("cameraButton");

        const cameraStatus =
          document.getElementById("cameraStatus");


        function extractTicketCode(decodedText){

          const value = String(decodedText || "").trim();

          try{

            const url = new URL(value);

            const marker = "/tickets/verify/";

            if(url.pathname.includes(marker)){

              const token =
                url.pathname.split(marker)[1];

              return decodeURIComponent(token || "");

            }

          }catch(error){

            // Si no es una URL, puede ser folio o token directo.

          }

          return value;

        }


        async function handleQrSuccess(
          decodedText,
          decodedResult
        ){

          if(processingCode){
            return;
          }

          processingCode = true;

          const code =
            extractTicketCode(decodedText);

          if(!code){

            processingCode = false;
            return;

          }

          cameraStatus.textContent =
            "Código detectado. Verificando boleto...";

          try{

            if(scanner && cameraActive){

              await scanner.stop();

              cameraActive = false;

            }

          }catch(error){

            console.log(
              "No fue necesario detener la cámara.",
              error
            );

          }

          window.location.href =
            "/tickets/scan/verify?code=" +
            encodeURIComponent(code);

        }


        async function startCamera(){

          if(cameraActive){
            return;
          }

          cameraStatus.textContent =
            "Solicitando acceso a la cámara...";

          scanner =
            new Html5Qrcode("reader");

          try{

            await scanner.start(
              {
                facingMode:"environment"
              },
              {
                fps:10,
                qrbox:{
                  width:250,
                  height:250
                }
              },
              handleQrSuccess,
              function(errorMessage){
                // Los intentos normales de lectura no se muestran.
              }
            );

            cameraActive = true;

            cameraButton.textContent =
              "DETENER CÁMARA";

            cameraButton.classList.add("stop");

            cameraStatus.textContent =
              "Cámara activa. Coloca el QR dentro del recuadro.";

          }catch(error){

            console.error(
              "Error al iniciar cámara:",
              error
            );

            cameraStatus.textContent =
              "No fue posible abrir la cámara. Revisa los permisos del navegador.";

          }

        }


        async function stopCamera(){

          if(!scanner || !cameraActive){
            return;
          }

          try{

            await scanner.stop();

            cameraActive = false;

            cameraButton.textContent =
              "INICIAR CÁMARA";

            cameraButton.classList.remove("stop");

            cameraStatus.textContent =
              "La cámara está desactivada.";

          }catch(error){

            console.error(
              "Error al detener cámara:",
              error
            );

          }

        }


        cameraButton.addEventListener(
          "click",
          async function(){

            if(cameraActive){

              await stopCamera();

            }else{

              processingCode = false;

              await startCamera();

            }

          }
        );

      </script>

    </body>
    </html>
  `);
});
app.get("/tickets/scan/verify", requireTicketOperator, async (req, res) => {
  try {
    const code = String(req.query.code || "").trim();

    if (!code) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html lang="es">
        <head>
          <meta charset="UTF-8">
          <meta
            name="viewport"
            content="width=device-width, initial-scale=1, viewport-fit=cover"
          >

          <title>Boleto no válido</title>

          <style>
            *{
              box-sizing:border-box;
            }

            body{
              margin:0;
              min-height:100vh;
              padding:24px;

              display:flex;
              align-items:center;
              justify-content:center;

              font-family:Arial,Helvetica,sans-serif;

              background:#17003E;
              color:#ffffff;
            }

            .result-card{
              width:100%;
              max-width:520px;
              padding:28px;

              text-align:center;

              background:rgba(255,255,255,.08);
              border:1px solid rgba(255,255,255,.12);
              border-radius:24px;
            }

            .result-icon{
              width:82px;
              height:82px;

              margin:0 auto 20px;

              display:flex;
              align-items:center;
              justify-content:center;

              border-radius:50%;

              background:#FF6B6B;
              color:#4A0C0C;

              font-size:42px;
              font-weight:800;
            }

            h1{
              margin:0;
              font-size:30px;
              line-height:1.1;
            }

            .message{
              margin:14px auto 0;
              max-width:390px;

              color:rgba(255,255,255,.72);

              font-size:14px;
              line-height:1.5;
            }

            .warning{
              margin-top:22px;
              padding:15px;

              color:#ffffff;
              background:rgba(255,107,107,.12);

              border:1px solid rgba(255,107,107,.25);
              border-radius:15px;

              font-size:13px;
              line-height:1.45;
            }

            .next-button{
              width:100%;

              margin-top:28px;
              padding:18px 20px;

              display:block;

              color:#17003E;
              background:#FFC400;

              border-radius:17px;

              text-decoration:none;

              font-size:17px;
              font-weight:800;
            }

            .panel-button{
              width:100%;

              margin-top:12px;
              padding:15px 20px;

              display:block;

              color:#ffffff;
              background:rgba(255,255,255,.07);

              border:1px solid rgba(255,255,255,.11);
              border-radius:17px;

              text-decoration:none;

              font-size:14px;
              font-weight:700;
            }
          </style>
        </head>

        <body>

          <main class="result-card">

            <div class="result-icon">
              ✕
            </div>

            <h1>
              BOLETO NO VÁLIDO
            </h1>

            <div class="message">
              No se recibió un código o folio válido.
            </div>

            <div class="warning">
              ⚠️ No permitas el ingreso con este código.
            </div>

            <a
              class="next-button"
              href="/tickets/scan"
            >
              📷 ESCANEAR SIGUIENTE BOLETO
            </a>

            <a
              class="panel-button"
              href="/tickets/access-control"
            >
              Volver al Control de acceso
            </a>

          </main>

        </body>
        </html>
      `);
    }

    const result = await q(
      `
      SELECT
        gt.id,
        gt.folio,
        gt.secure_token,
        gt.ticket_type,
        gt.status,
        gt.used_at,
        s.full_name AS student_name,
        c.name AS campus_name,
        p.name AS package_name
      FROM graduation_tickets gt
      LEFT JOIN students s
        ON s.id = gt.student_id
      LEFT JOIN campuses c
        ON c.id = s.campus_id
      LEFT JOIN packages p
        ON p.id = s.package_id
      WHERE gt.secure_token = $1
         OR gt.folio = $1
      LIMIT 1
      `,
      [code]
    );

    if (result.rows.length === 0) {
      return res.status(404).send(`
        <!DOCTYPE html>
        <html lang="es">
        <head>
          <meta charset="UTF-8">

          <meta
            name="viewport"
            content="width=device-width, initial-scale=1, viewport-fit=cover"
          >

          <title>Boleto no válido</title>

          <style>
            *{
              box-sizing:border-box;
            }

            body{
              margin:0;
              min-height:100vh;
              padding:24px;

              display:flex;
              align-items:center;
              justify-content:center;

              font-family:Arial,Helvetica,sans-serif;

              background:#17003E;
              color:#ffffff;
            }

            .result-card{
              width:100%;
              max-width:520px;
              padding:28px;

              text-align:center;

              background:rgba(255,255,255,.08);
              border:1px solid rgba(255,255,255,.12);
              border-radius:24px;
            }

            .result-icon{
              width:82px;
              height:82px;

              margin:0 auto 20px;

              display:flex;
              align-items:center;
              justify-content:center;

              border-radius:50%;

              background:#FF6B6B;
              color:#4A0C0C;

              font-size:42px;
              font-weight:800;
            }

            h1{
              margin:0;
              font-size:30px;
              line-height:1.1;
            }

            .message{
              margin:14px auto 0;
              max-width:390px;

              color:rgba(255,255,255,.72);

              font-size:14px;
              line-height:1.5;
            }

            .warning{
              margin-top:22px;
              padding:15px;

              color:#ffffff;
              background:rgba(255,107,107,.12);

              border:1px solid rgba(255,107,107,.25);
              border-radius:15px;

              font-size:13px;
              line-height:1.45;
            }

            .next-button{
              width:100%;

              margin-top:28px;
              padding:18px 20px;

              display:block;

              color:#17003E;
              background:#FFC400;

              border-radius:17px;

              text-decoration:none;

              font-size:17px;
              font-weight:800;
            }

            .panel-button{
              width:100%;

              margin-top:12px;
              padding:15px 20px;

              display:block;

              color:#ffffff;
              background:rgba(255,255,255,.07);

              border:1px solid rgba(255,255,255,.11);
              border-radius:17px;

              text-decoration:none;

              font-size:14px;
              font-weight:700;
            }
          </style>
        </head>

        <body>

          <main class="result-card">

            <div class="result-icon">
              ✕
            </div>

            <h1>
              BOLETO NO VÁLIDO
            </h1>

            <div class="message">
              El código presentado no corresponde a ningún boleto registrado en el sistema.
            </div>

            <div class="warning">
              ⚠️ No permitas el ingreso con este código.
            </div>

            <a
              class="next-button"
              href="/tickets/scan"
            >
              📷 ESCANEAR SIGUIENTE BOLETO
            </a>

            <a
              class="panel-button"
              href="/tickets/access-control"
            >
              Volver al Control de acceso
            </a>

          </main>

        </body>
        </html>
      `);
    }

    const ticket = result.rows[0];

    return res.redirect(
      `/tickets/verify/${encodeURIComponent(ticket.secure_token)}`
    );

  } catch (err) {
    console.error(
      "Error al verificar desde escáner:",
      err
    );

    res.status(500).send(
      "Error al verificar boleto"
    );
  }
});
app.post("/tickets/accredit/:token", requireTicketOperator, async (req, res) => {
  try {
    const token = String(req.params.token || "").trim();

    if (!token) {
      return res.status(400).send("Token no válido");
    }

    const operatorId = Number(
      req.session.ticketOperator?.id || 0
    );

    if (!operatorId) {
      return res.status(401).send(
        "Operador de acceso no válido"
      );
    }

    const result = await q(
      `
      UPDATE graduation_tickets
      SET
        status = 'USED',
        used_at = NOW(),
        used_by_operator = $2,
        updated_at = NOW()
      WHERE secure_token = $1
        AND status = 'AVAILABLE'
      RETURNING id, folio, student_id, status, used_at
      `,
      [token, operatorId]
    );

    if (result.rows.length === 0) {
      const check = await q(
        `
        SELECT folio, status, used_at
        FROM graduation_tickets
        WHERE secure_token = $1
        LIMIT 1
        `,
        [token]
      );

      if (check.rows.length === 0) {
        return res.status(404).send("Código QR no válido");
      }

      const ticket = check.rows[0];

      if (ticket.status === "USED") {
        return res.send(`
          <h2>❌ BOLETO YA UTILIZADO</h2>
          <p><strong>Folio:</strong> ${ticket.folio}</p>
          <p><strong>Utilizado:</strong> ${
            ticket.used_at
              ? dayjs(ticket.used_at).format("DD/MM/YYYY HH:mm")
              : "Fecha no disponible"
          }</p>
        `);
      }

      return res.send(`
        <h2>⚠️ BOLETO NO DISPONIBLE</h2>
        <p><strong>Folio:</strong> ${ticket.folio}</p>
        <p><strong>Estado:</strong> ${ticket.status}</p>
      `);
    }

    const ticket = result.rows[0];

    await q(
      `
      INSERT INTO graduation_ticket_logs (
        ticket_id,
        action,
        previous_status,
        new_status,
        scanned_token,
        performed_by_operator,
        ip_address,
        user_agent
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `,
      [
        ticket.id,
        "ACCREDIT",
        "AVAILABLE",
        "USED",
        token,
        operatorId,
        req.ip || null,
        req.get("user-agent") || null
      ]
    );

    res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="UTF-8">

        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, viewport-fit=cover"
        >

        <title>Ingreso acreditado</title>

        <style>
          *{
            box-sizing:border-box;
          }

          body{
            margin:0;
            min-height:100vh;
            padding:24px;

            display:flex;
            align-items:center;
            justify-content:center;

            font-family:Arial,Helvetica,sans-serif;

            background:#17003E;
            color:#ffffff;
          }

          .result-card{
            width:100%;
            max-width:520px;

            padding:28px;

            text-align:center;

            background:rgba(255,255,255,.08);
            border:1px solid rgba(255,255,255,.12);
            border-radius:24px;
          }

          .result-icon{
            width:82px;
            height:82px;

            margin:0 auto 20px;

            display:flex;
            align-items:center;
            justify-content:center;

            border-radius:50%;

            background:#2CCB71;
            color:#07381F;

            font-size:44px;
            font-weight:800;
          }

          h1{
            margin:0;

            font-size:30px;
            line-height:1.1;
          }

          .folio{
            margin-top:20px;

            color:rgba(255,255,255,.80);

            font-size:16px;
          }

          .folio strong{
            color:#ffffff;
          }

          .date{
            margin-top:10px;

            color:rgba(255,255,255,.68);

            font-size:14px;
          }

          .next-button{
            width:100%;

            margin-top:28px;
            padding:18px 20px;

            display:block;

            color:#17003E;
            background:#FFC400;

            border-radius:17px;

            text-decoration:none;

            font-size:17px;
            font-weight:800;
          }

          .panel-button{
            width:100%;

            margin-top:12px;
            padding:15px 20px;

            display:block;

            color:#ffffff;
            background:rgba(255,255,255,.07);

            border:1px solid rgba(255,255,255,.11);
            border-radius:17px;

            text-decoration:none;

            font-size:14px;
            font-weight:700;
          }
        </style>
      </head>

      <body>

        <main class="result-card">

          <div class="result-icon">
            ✓
          </div>

          <h1>
            INGRESO ACREDITADO
          </h1>

          <div class="folio">
            <strong>Folio:</strong>
            ${ticket.folio}
          </div>

          <div class="date">
            ${dayjs(ticket.used_at).format("DD/MM/YYYY HH:mm")}
          </div>

          <a
            class="next-button"
            href="/tickets/scan"
          >
            📷 ESCANEAR SIGUIENTE BOLETO
          </a>

          <a
            class="panel-button"
            href="/tickets/access-control"
          >
            Volver al Control de acceso
          </a>

        </main>

      </body>
      </html>
    `);

  } catch (err) {
    console.error("Error al acreditar boleto:", err);
    res.status(500).send("Error al acreditar boleto");
  }
});
// PDF del historial de pagos del alumno
app.get("/portal/payment-history.pdf", requireStudentPortalOrAdmin, async (req, res) => {
  const isAdmin =
    req.session.user &&
    req.session.user.role === "ADMIN";

const portalStudentId = Number(
  req.session &&
  req.session.studentUser &&
  req.session.studentUser.student_id
);

const requestedStudentId = Number(req.query.student_id);

/*
  Si el administrador envía un alumno válido, usa ese ID.
  Si no hay un ID enviado, utiliza automáticamente el alumno
  que inició sesión en el portal.
*/
const studentId =
  isAdmin &&
  Number.isInteger(requestedStudentId) &&
  requestedStudentId > 0
    ? requestedStudentId
    : portalStudentId;

if (!Number.isInteger(studentId) || studentId <= 0) {
  return res
    .status(400)
    .send("El alumno seleccionado no es válido.");
}

  const actor = isAdmin && Number.isInteger(requestedStudentId) && requestedStudentId>0
    ? staffIdentity(req.session.user)
    : {id:null,username:null,name:"Portal estudiantil (emisión automática)",department:"Sistema de Graduación ITCC"};
  return renderPaymentHistoryPDF(req,res,studentId,actor);
});

async function renderPaymentHistoryPDF(req,res,studentId,actor) {
  try {
  res.setHeader("Cache-Control", "private, no-store");
  if (!actor.name) return res.status(409).send("Solicita a Administración General que registre tu nombre completo en Ajustes > Usuarios antes de emitir el historial.");
  const serial=(await q("SELECT nextval('itcc_history_issue_seq')::text AS n")).rows[0].n;
  const code="HE-"+String(serial).padStart(6,"0");
  const generatedAt=new Date();
  const client=await pool.connect();
  let info, pay;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout='30s'");
    const query=(statement,params)=>client.query(statement,params);
    info=await getStudentTotals(studentId,query);
    if(info)pay=await listStudentPayments(studentId,query,true);
    await client.query("COMMIT");
  } catch(err){await client.query("ROLLBACK").catch(()=>{});throw err;}
  finally{client.release();}
  if (!info) return res.status(404).send("Alumno no encontrado");
  const {student,totals}=info;
  if(actor.id && req.session.user?.role === "CAJERO" && !(req.session.user.campuses||[]).map(Number).includes(Number(student.campus_id))) return res.status(403).send("Campus no autorizado.");
  if(student.billing_active !== true) return res.status(403).send("El historial de pagos no está disponible porque la cobranza no está activa.");
  const payments=pay;
  
const folio = student.payment_history_folio;

if (!folio) {
  return res
    .status(500)
    .send("El alumno no tiene un folio asignado.");
}
const verification=await makeVerification({code,kind:"HE",originId:student.id,studentId:student.id,campusName:student.campus_name,generatedAt});
const doc = new PDFDocument({

  size: "LETTER",

  layout: "portrait",

  margin: 0

});

  const chunks=[];
  const pdfResult=new Promise((resolve,reject)=>{doc.on("data",chunk=>chunks.push(chunk));doc.once("end",()=>resolve(Buffer.concat(chunks)));doc.once("error",reject);});
  pdfResult.catch(()=>{});
  const PURPLE = "#4400B2";
  const DARK_PURPLE = "#2A006F";
  const YELLOW = "#FFC400";
  const GREEN = "#148A2A";
  const RED = "#D71920";
  const LIGHT_PURPLE = "#F5F1FC";
  const GRAY = "#555555";
  const BORDER = "#D7CCE9";

  const money = value =>
    `$${Number(value || 0).toLocaleString("es-MX", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    })}`;

  const totalDue = Number(totals.total_due || 0);
  const totalPaid = Number(totals.total_paid || 0);
  const balance = Number(totals.balance || 0);
  const discount = Number(student.discount_amount || 0);

  // Fondo general
  doc.rect(0, 0, 612, 792).fill("#FFFFFF");

  // Encabezado morado
  doc
    .save()
    .moveTo(0, 0)
    .lineTo(355, 0)
    .lineTo(305, 118)
    .lineTo(0, 118)
    .closePath()
    .fill(DARK_PURPLE)
    .restore();

  // Franja amarilla decorativa
  doc
    .save()
    .moveTo(320, 0)
    .lineTo(338, 0)
    .lineTo(290, 118)
    .lineTo(278, 118)
    .closePath()
    .fill(YELLOW)
    .restore();

// Logotipo oficial ITCC
const paymentHistoryLogoPath =
  process.cwd() + "/src/public/images/logo-itcc.png";

doc.image(paymentHistoryLogoPath, 30, 13, {
  fit: [250, 93],
  align: "center",
  valign: "center"
});

  // Datos superiores
  doc
    .font("Helvetica-Bold")
    .fontSize(9)
    .fillColor(PURPLE)
    .text("FOLIO:", 395, 22);

  doc
    .fontSize(11)
    .text(folio, 395, 35);

  doc
    .fontSize(9)
    .text("FECHA DE EMISIÓN:", 395, 58);

  doc
    .font("Helvetica")
    .fontSize(9)
    .fillColor("#222222")
    .text(new Intl.DateTimeFormat("es-MX",{dateStyle:"long",timeZone:"America/Matamoros"}).format(generatedAt),395,72,{width:190});

  doc
    .font("Helvetica-Bold")
    .fillColor(PURPLE)
    .text("FECHA DE GENERACIÓN:", 395, 91);

  doc
    .font("Helvetica")
    .fillColor("#222222")
    .text(new Intl.DateTimeFormat("es-MX",{dateStyle:"short",timeStyle:"medium",timeZone:"America/Matamoros"}).format(generatedAt),395,104,{width:190});

  // Título
  doc
    .font("Helvetica-Bold")
    .fontSize(27)
    .fillColor(PURPLE)
    .text("HISTORIAL DE PAGOS", 40, 135, {
      width: 532,
      align: "center"
    });

  doc
    .font("Helvetica")
    .fontSize(8.5)
    .fillColor(GRAY)
    .text(
      "Este documento refleja el historial de pagos y el estado actual del paquete contratado.",
      40,
      168,
      {
        width: 532,
        align: "center"
      }
    );

  // Función para dibujar encabezado de sección
  const sectionLabel = (text, x, y, width) => {
    doc
      .roundedRect(x, y, width, 20, 6)
      .fill(PURPLE);

    doc
      .font("Helvetica-Bold")
      .fontSize(9)
      .fillColor("#FFFFFF")
      .text(text, x, y + 6, {
        width,
        align: "center"
      });
  };

  // Recuadro datos alumno
  doc
    .roundedRect(30, 200, 270, 292, 9)
    .lineWidth(1)
    .strokeColor(PURPLE)
    .stroke();

  sectionLabel("DATOS DEL ALUMNO", 72, 191, 185);

  const studentRows = [
    ["NOMBRE COMPLETO:", student.full_name || ""],
    ["TELÉFONO (WHATSAPP):", student.phone_e164 || "No registrado"],
    ["CAMPUS:", student.campus_name || ""],
    ["TURNO:", student.shift_name || ""],
    ["PERIODO:", student.period_name || ""],
    ["AÑO:", student.grad_year || ""],
    ["CARRERA:", student.career_name || "Sin carrera registrada"],
    ["GRADO:", student.grade || ""],
    ["GRUPO:", student.group || ""],
    ["PAQUETE:", student.package_name || ""],
    ["ESTADO DE COBRANZA:", "Cobranza activa"]
  ];

  let infoY = 222;

  studentRows.forEach((row, index) => {
    doc
      .font("Helvetica-Bold")
      .fontSize(7.6)
      .fillColor(PURPLE)
      .text(row[0], 48, infoY, {
        width: 110
      });

    doc
      .font("Helvetica")
      .fontSize(7.6)
      .fillColor(
        index === studentRows.length - 1 ? GREEN : "#222222"
      )
      .text(row[1], 160, infoY, {
        width: 122
      });

    if (index < studentRows.length - 1) {
      doc
        .moveTo(47, infoY + 17)
        .lineTo(284, infoY + 17)
        .lineWidth(0.4)
        .strokeColor(BORDER)
        .stroke();
    }

    infoY += 24;
  });

  // Recuadro resumen
  doc
    .roundedRect(312, 200, 270, 292, 9)
    .lineWidth(1)
    .strokeColor(PURPLE)
    .stroke();

  sectionLabel("RESUMEN DEL PAQUETE", 357, 191, 180);

  const summaryRows = [
    ["PAQUETE:", student.package_name || ""],
    ["TOTAL DEL PAQUETE:", money(totalDue)],
    ["DESCUENTO:", money(discount)],
    ["TOTAL PAGADO:", money(totalPaid)],
    ["SALDO PENDIENTE:", money(balance)]
  ];

  let summaryY = 232;

  summaryRows.forEach((row, index) => {
    doc
      .font("Helvetica-Bold")
      .fontSize(8)
      .fillColor(PURPLE)
      .text(row[0], 335, summaryY, {
        width: 120
      });

    let valueColor = "#222222";

    if (index === 2 && discount > 0) valueColor = GREEN;
    if (index === 4 && balance > 0) valueColor = RED;
    if (index === 4 && balance <= 0) valueColor = GREEN;

    doc
      .font(index === 0 ? "Helvetica" : "Helvetica-Bold")
      .fontSize(index === 0 ? 7.5 : 10)
      .fillColor(valueColor)
      .text(row[1], 450, summaryY, {
        width: 110,
        align: "right"
      });

    if (index < summaryRows.length - 1) {
      doc
        .moveTo(333, summaryY + 29)
        .lineTo(560, summaryY + 29)
        .lineWidth(0.4)
        .strokeColor(BORDER)
        .stroke();
    }

    summaryY += index === 0 ? 55 : 49;
  });

  // Pagos realizados
  doc
    .font("Helvetica-Bold")
    .fontSize(14)
    .fillColor(PURPLE)
    .text("PAGOS REALIZADOS", 48, 513);

  doc
    .moveTo(195, 523)
    .lineTo(285, 523)
    .lineWidth(2)
    .strokeColor(YELLOW)
    .stroke();

  // Cada fila identifica la cuenta que recibió ese abono, no la cuenta que emite el historial.
  const columns=[
    {title:"FECHA / FOLIO",width:104},
    {title:"MONTO",width:70},
    {title:"MÉTODO",width:75},
    {title:"RECIBIÓ Y REGISTRÓ",width:235},
    {title:"ESTADO",width:68}
  ];
  const tableLeft=30,tableWidth=552;
  const drawPaymentHeader=y=>{
    doc.roundedRect(tableLeft,y,tableWidth,22,4).fill(PURPLE);
    let cx=tableLeft;
    for(const c of columns){
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor("#FFFFFF").text(c.title,cx+3,y+7,{width:c.width-6,align:"center"});
      cx+=c.width;
    }
    return y+22;
  };
  const rowData=p=>{
    const receiver=p.responsible;
    const dt=new Intl.DateTimeFormat("es-MX",{day:"2-digit",month:"2-digit",year:"numeric",hour:"2-digit",minute:"2-digit",hour12:false,timeZone:"America/Matamoros"}).format(new Date(p.created_at));
    return [dt+"\nPG-"+String(p.id).padStart(8,"0"),money(p.amount),p.method||"Sin especificar",
      [receiver.name,receiver.department,receiver.campus,receiver.note].filter(Boolean).join("\n"),"Pagado"];
  };
  const rowHeight=vals=>Math.max(34,...vals.map((v,i)=>{
    doc.font(i===3?"Helvetica-Bold":"Helvetica").fontSize(i===3?7.6:7.4);
    return doc.heightOfString(v,{width:columns[i].width-8,align:i===3?"left":"center"})+10;
  }));
  const drawPayment=(vals,y,index)=>{
    const h=rowHeight(vals);
    doc.rect(tableLeft,y,tableWidth,h).fill(index%2===0?"#FFFFFF":LIGHT_PURPLE);
    let cx=tableLeft;
    for(let i=0;i<columns.length;i++){
      doc.font(i===3?"Helvetica-Bold":"Helvetica").fontSize(i===3?7.6:7.4).fillColor(i===4?GREEN:"#222222")
        .text(vals[i],cx+4,y+5,{width:columns[i].width-8,align:i===3?"left":"center"});
      cx+=columns[i].width;
    }
    return y+h;
  };
  const emissionFooter=()=>{
    doc.image(verification.qr,34,664,{width:62});
    doc.font("Helvetica-Bold").fontSize(8.5).fillColor(PURPLE)
      .text("HISTORIAL EMITIDO POR: "+actor.name,104,668,{width:468,align:"center",height:22,ellipsis:true});
    doc.font("Helvetica").fontSize(7.5).fillColor("#222222")
      .text(actor.department+" | "+(student.campus_name||"Campus ITCC"),104,690,{width:468,align:"center",height:18,ellipsis:true});
    doc.font("Helvetica-Bold").fontSize(8).fillColor(PURPLE)
      .text("Código de emisión: "+code+" · Escanea el QR para verificar",104,710,{width:468,align:"center"});
    doc.rect(0,730,612,32).fill(DARK_PURPLE);
    doc.font("Helvetica").fontSize(7).fillColor("#FFFFFF")
      .text("ITCC Universidad y Preparatoria",40,742,{width:180,lineBreak:false});
    doc.text("www.itcc.edu.mx",230,742,{width:150,align:"center",lineBreak:false});
    doc.font("Helvetica-Bold").fillColor(YELLOW).text("#yosoyitcc",420,742,{width:150,align:"right",lineBreak:false});
  };
  let y=drawPaymentHeader(542),index=0;
  // La primera página tiene el resumen; si una fila es extensa va completa a la siguiente.
  while(index<payments.length){
    const vals=rowData(payments[index]),h=rowHeight(vals);
    if(y+h>612)break;
    y=drawPayment(vals,y,index++);
  }
  if(index===0){
    doc.rect(tableLeft,y,tableWidth,24).fill(LIGHT_PURPLE);
    doc.font("Helvetica").fontSize(8).fillColor(GRAY).text(payments.length?"Consulta el detalle de abonos y responsables en la página siguiente.":"No existen pagos confirmados registrados.",42,y+8,{width:520,align:"center"});
    y+=24;
  }
  doc.rect(tableLeft,y,tableWidth,24).fill("#EEE6FA");
  doc.font("Helvetica-Bold").fontSize(9).fillColor(PURPLE)
    .text("TOTAL ABONADO AL PAQUETE: "+money(totalPaid),42,y+7,{width:520,align:"center"});
  const note=index<payments.length?"El desglose continúa en las páginas siguientes.":"El responsable de cada abono es independiente de quien emite el historial.";
  doc.font("Helvetica").fontSize(7.5).fillColor(PURPLE).text(note,40,y+30,{width:532,align:"center"});
  doc.font("Helvetica").fontSize(7).fillColor(GRAY)
    .text("Los boletos adicionales se comprueban por separado. Para aclaraciones, acude a Egresos ITCC.",40,y+41,{width:532,align:"center"});
  emissionFooter();
  while(index<payments.length){
    doc.addPage({size:"LETTER",layout:"portrait",margin:0});
    doc.font("Helvetica-Bold").fontSize(17).fillColor(PURPLE).text("HISTORIAL DE PAGOS — CONTINUACIÓN",36,36,{width:540,align:"center"});
    doc.font("Helvetica").fontSize(9).fillColor(GRAY).text(student.full_name||"",36,60,{width:540,align:"center",height:18,ellipsis:true});
    doc.font("Helvetica").fontSize(8).fillColor(PURPLE).text(folio+" | Código: "+code,36,82,{width:540,align:"center"});
    y=drawPaymentHeader(104);
    while(index<payments.length){
      const vals=rowData(payments[index]),h=rowHeight(vals);
      if(h>520)throw new Error("Un movimiento contiene datos demasiado extensos para el historial.");
      if(y+h>650)break;
      y=drawPayment(vals,y,index++);
    }
    emissionFooter();
  }
  doc.end();
  const bytes=await pdfResult;
  await financeTransaction(async c=>{const query=c.query.bind(c);await registerHistoryIssue({code,folio,student,totals,actor,generatedAt},bytes,query);await archiveVerification(query,verification,bytes);});
  res.setHeader("Content-Type","application/pdf");
  res.setHeader("X-Content-Type-Options","nosniff");
  res.setHeader("Content-Disposition",`attachment; filename="historial-pagos-${folio}-${code}.pdf"`);
  return res.send(bytes);
  } catch(err) {
    console.error("Error emitiendo historial de pagos:",err.message);
    if(!res.headersSent) return res.status(500).send("No fue posible emitir y registrar el historial. Intenta nuevamente.");
  }
}
app.get("/cobranza/preview",
  requireAuth,
  requireRole("ADMIN", "CAJERO"),
  requirePermission("view_arrears"),
  requirePermission("send_bulk_collection"),
  async (req, res) => {
  try {
    const filters = {
      campus_id: req.query.campus_id || "",
      shift_id: req.query.shift_id || "",
      period_id: req.query.period_id || "",
      year_id: req.query.year_id || "",
      estado: req.query.estado || ""
    };

    const { where, params } = studentQueryWhere(filters, req.session.user);

 const conditions = [

  "COALESCE(s.billing_active, false) = true",

  "COALESCE(s.graduation_active, true) = true",

  "COALESCE(s.graduation_status, 'ACTIVE') <> 'REFUNDED'",

  "p.id IS NOT NULL",

  `(GREATEST(
    0,
    COALESCE(s.contracted_package_price, p.cost, 0)
      - COALESCE(s.discount_amount, 0)
  ) - COALESCE(pay.total_paid, 0)) > 0`

];

if (filters.estado === "pagado") {
  conditions.push("FALSE");
}
    if (where) {
      conditions.push(where.replace(/^WHERE\s+/i, ""));
    }

    const finalWhere = `WHERE ${conditions.join(" AND ")}`;

const result = await q(
  `
  SELECT 
    s.id,
    s.full_name AS nombre,
    s.phone_e164 AS telefono,
  GREATEST(
  0,
  COALESCE(s.contracted_package_price, p.cost, 0)
  - COALESCE(s.discount_amount, 0)
) AS total_paquete,
    COALESCE(pay.total_paid, 0) AS abonado,
 (
  GREATEST(
    0,
    COALESCE(s.contracted_package_price, p.cost, 0)
    - COALESCE(s.discount_amount, 0)
  ) - COALESCE(pay.total_paid, 0)
)::numeric AS saldo_pendiente,
    last_pay.ultimo_pago,
    last_msg.ultima_cobranza_enviada,
    last_msg.fecha_ultima_cobranza
  FROM students s
  LEFT JOIN packages p ON p.id = s.package_id
  LEFT JOIN (
    SELECT student_id, COALESCE(SUM(amount), 0) AS total_paid
    FROM payments
    WHERE status = 'CONFIRMED'
    GROUP BY student_id
  ) pay ON pay.student_id = s.id
  LEFT JOIN (
    SELECT student_id, MAX(created_at) AS ultimo_pago
    FROM payments
    WHERE status = 'CONFIRMED'
    GROUP BY student_id
  ) last_pay ON last_pay.student_id = s.id
  LEFT JOIN (
    SELECT 
      student_id,
      'Sí' AS ultima_cobranza_enviada,
      MAX(created_at) AS fecha_ultima_cobranza
    FROM message_log
    WHERE type = 'ADEUDO'
    GROUP BY student_id
  ) last_msg ON last_msg.student_id = s.id
  ${finalWhere}
  ORDER BY saldo_pendiente DESC
  `,
  params
);

    const alumnos = result.rows.map((a) => {
      const hoy = new Date();
      const ultimoPago = a.ultimo_pago ? new Date(a.ultimo_pago) : null;

      let diasSinAbono = 999;

      if (ultimoPago) {
        const diff = hoy - ultimoPago;
        diasSinAbono = Math.floor(diff / (1000 * 60 * 60 * 24));
      }

      let nivel = "Suave";

      if (diasSinAbono >= 13) {
        nivel = "Urgente";
      } else if (diasSinAbono >= 7) {
        nivel = "Medio";
      }

      const mensaje = `Hola ${a.nombre} 👋

Te recordamos que actualmente presentas un saldo pendiente de $${Number(a.saldo_pendiente || 0).toFixed(2)} en tu pago de graduación.

Total del paquete: $${Number(a.total_paquete || 0).toFixed(2)}
Abonado: $${Number(a.abonado || 0).toFixed(2)}
Saldo pendiente: $${Number(a.saldo_pendiente || 0).toFixed(2)}

Han pasado ${diasSinAbono} días desde tu último abono.

Te pedimos realizar tu pago a la brevedad para evitar contratiempos en tu proceso de graduación.`;

      return {
        nombre: a.nombre,
        telefono: a.telefono,
        total_paquete: a.total_paquete,
        abonado: a.abonado,
        saldo_pendiente: a.saldo_pendiente,
        dias_sin_abonar: diasSinAbono,
        nivel_cobranza: nivel,
        mensaje_cobranza: mensaje
      };
    });

    res.render("cobranza_preview", { alumnos });
  } catch (error) {
    console.error(error);
    res.send("Error al cargar cobranza: " + error.message);
  }
});
app.get("/provider/verify",
  requireAuth,
  requireRole("PROVEEDOR"),
  (req, res) => {

    res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="UTF-8">
        <title>Verificador de Folios</title>

        <style>

        body{
          font-family:Arial;
          background:#f5f5f5;
          display:flex;
          justify-content:center;
          align-items:center;
          height:100vh;
        }

        .card{
          width:500px;
          background:white;
          padding:40px;
          border-radius:12px;
          box-shadow:0 5px 20px rgba(0,0,0,.15);
        }

        h2{
          color:#4400B2;
          text-align:center;
        }

        input{
          width:100%;
          padding:12px;
          font-size:18px;
          margin-top:20px;
          margin-bottom:20px;
        }

        button{
          width:100%;
          padding:14px;
          border:none;
          background:#4400B2;
          color:white;
          font-size:18px;
          border-radius:8px;
          cursor:pointer;
        }

        </style>

      </head>

      <body>

        <div class="card">

          <h2>VERIFICADOR DE FOLIOS ITCC</h2>

          <form action="/provider/verify" method="POST">

            <input
              name="folio"
              placeholder="HP-2026-000001"
              required>

            <button>
              Verificar folio
            </button>

          </form>
          <p style="text-align:center"><a href="/account/password">Cambiar contraseña</a> · <a href="/logout">Cerrar sesión</a></p>

        </div>

      </body>

      </html>
    `);

  }
);
app.post(
  "/provider/verify",
  requireAuth,
  requireRole("PROVEEDOR"),
  async (req, res) => {
    try {
      const folio = String(req.body.folio || "")
        .trim()
        .toUpperCase();

      if (!folio) {
        return res.status(400).send("Debes ingresar un folio.");
      }

      const result = await q(
        `
        SELECT
          s.id,
          s.full_name,
          s.payment_history_folio,
          s.payment_history_status,
          s.billing_active,
          s.discount_amount,

          c.name AS campus_name,
          sh.name AS shift_name,
          gp.name AS period_name,
          gy.year AS grad_year,
          ca.name AS career_name,
          pk.name AS package_name,
          pk.cost AS package_cost,

          COALESCE(pay.total_paid, 0)::numeric AS total_paid,

          GREATEST(
            0,
            COALESCE(pk.cost, 0)
            - COALESCE(s.discount_amount, 0)
            - COALESCE(pay.total_paid, 0)
          )::numeric AS balance

        FROM students s

        LEFT JOIN campuses c
          ON c.id = s.campus_id

        LEFT JOIN shifts sh
          ON sh.id = s.shift_id

        LEFT JOIN graduation_periods gp
          ON gp.id = s.period_id

        LEFT JOIN graduation_years gy
          ON gy.id = s.year_id

        LEFT JOIN careers ca
          ON ca.id = s.career_id

        LEFT JOIN packages pk
          ON pk.id = s.package_id

        LEFT JOIN (
          SELECT
            student_id,
            SUM(amount) AS total_paid
          FROM payments
          WHERE status = 'CONFIRMED'
          GROUP BY student_id
        ) pay
          ON pay.student_id = s.id

        WHERE UPPER(s.payment_history_folio) = $1
        LIMIT 1
        `,
        [folio]
      );

      const student = result.rows[0];

      if (!student) {
        return res.send(`
          <!DOCTYPE html>
          <html lang="es">
          <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <title>Folio no encontrado</title>

            <style>
              body {
                margin: 0;
                font-family: Arial, Helvetica, sans-serif;
                background: #f3f3f3;
                min-height: 100vh;
                display: flex;
                justify-content: center;
                align-items: center;
              }

              .card {
                width: min(520px, 88%);
                background: #ffffff;
                padding: 38px;
                border-radius: 16px;
                box-shadow: 0 8px 30px rgba(0,0,0,.15);
                text-align: center;
              }

              .status {
                font-size: 22px;
                font-weight: bold;
                color: #d71920;
                margin-bottom: 15px;
              }

              .folio {
                background: #f5f1fc;
                padding: 14px;
                border-radius: 8px;
                color: #4400b2;
                font-weight: bold;
                margin: 20px 0;
              }

              a {
                display: inline-block;
                background: #4400b2;
                color: #ffffff;
                padding: 12px 22px;
                border-radius: 8px;
                text-decoration: none;
              }
            </style>
          </head>

          <body>
            <div class="card">
              <div class="status">❌ FOLIO NO ENCONTRADO</div>

              <p>
                El documento no pudo validarse. Revisa que el folio esté escrito correctamente.
              </p>

              <div class="folio">${folio}</div>

              <a href="/provider/verify">
                Consultar otro folio
              </a>
            </div>
          </body>
          </html>
        `);
      }

      const documentValid =
        student.payment_history_status === "ACTIVE" &&
        student.billing_active === true;

      const totalPaid = Number(student.total_paid || 0);
      const balance = Number(student.balance || 0);

      const money = value =>
        Number(value || 0).toLocaleString("es-MX", {
          style: "currency",
          currency: "MXN"
        });

      return res.send(`
        <!DOCTYPE html>
        <html lang="es">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>Resultado de verificación</title>

          <style>
            body {
              margin: 0;
              font-family: Arial, Helvetica, sans-serif;
              background: #f3f3f3;
              min-height: 100vh;
              display: flex;
              justify-content: center;
              align-items: center;
            }

            .card {
              width: min(650px, 90%);
              background: #ffffff;
              padding: 35px;
              border-radius: 16px;
              box-shadow: 0 8px 30px rgba(0,0,0,.15);
            }

            h1 {
              color: #4400b2;
              text-align: center;
              margin-top: 0;
            }

            .status {
              padding: 16px;
              border-radius: 10px;
              margin: 20px 0;
              text-align: center;
              font-size: 21px;
              font-weight: bold;
              color: #ffffff;
              background: ${documentValid ? "#148a2a" : "#d71920"};
            }

            .row {
              display: grid;
              grid-template-columns: 190px 1fr;
              gap: 12px;
              padding: 11px 0;
              border-bottom: 1px solid #e3e3e3;
            }

            .label {
              color: #4400b2;
              font-weight: bold;
            }

            .balance {
              color: ${balance > 0 ? "#d71920" : "#148a2a"};
              font-weight: bold;
            }

            .button {
              display: block;
              margin-top: 25px;
              background: #4400b2;
              color: #ffffff;
              padding: 13px;
              border-radius: 8px;
              text-align: center;
              text-decoration: none;
            }

            @media (max-width: 600px) {
              .row {
                grid-template-columns: 1fr;
                gap: 4px;
              }
            }
          </style>
        </head>

        <body>
          <div class="card">
            <h1>VERIFICACIÓN ITCC</h1>

            <div class="status">
              ${
                documentValid
                  ? "✓ DOCUMENTO AUTÉNTICO"
                  : "✕ DOCUMENTO NO VÁLIDO"
              }
            </div>

            <div class="row">
              <div class="label">Folio:</div>
              <div>${student.payment_history_folio}</div>
            </div>

            <div class="row">
              <div class="label">Alumno:</div>
              <div>${student.full_name}</div>
            </div>

            <div class="row">
              <div class="label">Campus:</div>
              <div>${student.campus_name || ""}</div>
            </div>

            <div class="row">
              <div class="label">Turno:</div>
              <div>${student.shift_name || ""}</div>
            </div>

            <div class="row">
              <div class="label">Periodo:</div>
              <div>
                ${student.period_name || ""}
                ${student.grad_year ? " / " + student.grad_year : ""}
              </div>
            </div>

            <div class="row">
              <div class="label">Carrera:</div>
              <div>${student.career_name || ""}</div>
            </div>

            <div class="row">
              <div class="label">Paquete:</div>
              <div>${student.package_name || ""}</div>
            </div>

            <div class="row">
              <div class="label">Total pagado:</div>
              <div>${money(totalPaid)}</div>
            </div>

            <div class="row">
              <div class="label">Saldo pendiente:</div>
              <div class="balance">${money(balance)}</div>
            </div>

            <div class="row">
              <div class="label">Cobranza:</div>
              <div>
                ${student.billing_active ? "Activa" : "No activa"}
              </div>
            </div>

            <div class="row">
              <div class="label">Estado del folio:</div>
              <div>${student.payment_history_status || "ACTIVE"}</div>
            </div>

            <a class="button" href="/provider/verify">
              Verificar otro folio
            </a>
          </div>
        </body>
        </html>
      `);
    } catch (error) {
      console.error("Error verificando folio:", error);

      return res
        .status(500)
        .send("No fue posible verificar el folio: " + error.message);
    }
  }
);
// Constancia de liquidación exclusivamente del paquete; no acredita extras.
async function issueSettlement(req,res,studentId,actor){
  if(!actor.name)return res.status(409).send("Registra el nombre completo del emisor.");
  try{
    const output=await financeTransaction(async c=>{
      await c.query("SELECT id FROM students WHERE id=$1 FOR UPDATE",[studentId]);
      const query=c.query.bind(c),info=await getStudentTotals(studentId,query);
      if(!info)return null;
      const {student,totals}=info;
      if(actor.id&&req.session.user.role==="CAJERO"&&!req.session.user.campuses.map(Number).includes(Number(student.campus_id)))return null;
      if(student.billing_active!==true||student.graduation_active===false||student.graduation_status==="REFUNDED"||!student.package_id||totals.balance>0)return null;
      const code="LQ-"+String((await query("SELECT nextval('itcc_settlement_issue_seq')::text AS n")).rows[0].n).padStart(6,"0");
      const generatedAt=new Date(),verification=await makeVerification({code,kind:"LQ",originId:student.id,studentId:student.id,campusName:student.campus_name,status:"LIQUIDADO",generatedAt});
      const doc=new PDFDocument({size:"LETTER",margin:42}),chunks=[];
      const pdf=new Promise((ok,no)=>{doc.on("data",v=>chunks.push(v));doc.once("end",()=>ok(Buffer.concat(chunks)));doc.once("error",no);});pdf.catch(()=>{});
      const mx=n=>Number(n).toLocaleString("es-MX",{style:"currency",currency:"MXN"});
      doc.font("Helvetica-Bold").fontSize(20).fillColor("#35106B").text("Universidad y Preparatoria ITCC");
      doc.fontSize(16).text("CONSTANCIA DE LIQUIDACIÓN DEL PAQUETE").moveDown(.5);
      doc.fontSize(11).font("Helvetica").fillColor("#17003E").text("Folio: "+code+" · "+new Intl.DateTimeFormat("es-MX",{dateStyle:"long",timeStyle:"short",timeZone:"America/Matamoros"}).format(generatedAt)).moveDown();
      for(const [label,value] of [["Alumno",student.full_name],["Campus",student.campus_name],["Periodo",(student.period_name||"")+" / "+(student.grad_year||"")],["Paquete",student.package_name],["Total del paquete",mx(totals.total_due)],["Total abonado",mx(totals.total_paid)],["Saldo",totals.balance<0?"A favor "+mx(-totals.balance):mx(totals.balance)]])doc.text(label+": "+String(value||"—"));
      doc.moveDown().font("Helvetica-Bold").fontSize(15).fillColor("#16803b").text("PAQUETE LIQUIDADO AL EMITIR").moveDown();
      doc.font("Helvetica").fontSize(10).fillColor("#17003E").text("No incluye boletos extra. El estado de este documento debe verificarse en el portal.");
      doc.moveDown().font("Helvetica-Bold").text("Emitido por: "+actor.name).font("Helvetica").text(actor.department+" · "+(student.campus_name||"ITCC"));
      doc.moveDown();doc.image(verification.qr,{width:82});doc.text("Escanea el QR para verificar el folio en portalitcc.com.");
      doc.end();const bytes=await pdf;
      await archiveVerification(query,verification,bytes,true);
      if(actor.id)await query("INSERT INTO audit_log(actor_user_id,action,entity,entity_id,details) VALUES($1,'ISSUE_SETTLEMENT','STUDENT',$2,$3)",[actor.id,student.id,{code,total_due:totals.total_due,total_paid:totals.total_paid}]);
      return {code,bytes};
    });
    if(!output)return res.status(409).send("La constancia no está disponible para este expediente.");
    res.set("Cache-Control","private, no-store").set("X-Content-Type-Options","nosniff").type("application/pdf").attachment("constancia-"+output.code+".pdf").send(output.bytes);
  }catch(e){console.error("ITCC liquidación:",e.message);if(!res.headersSent)res.status(500).send("No se pudo emitir la constancia.");}
}
app.get("/students/:id/settlement.pdf",requireAuth,requireRole("ADMIN","CAJERO"),requirePermission("download_settlement"),requireStudentCampus,(req,res)=>issueSettlement(req,res,Number(req.params.id),staffIdentity(req.session.user)));
app.get("/portal/settlement.pdf",requireStudentPortal,(req,res)=>issueSettlement(req,res,Number(req.session.studentUser.student_id),{id:null,name:"Portal estudiantil (emisión automática)",department:"Sistema de Graduación ITCC"}));
// Módulo de comprobantes y cortes de caja (independiente del historial y boletos).
registerCashControl(app, render, requireStudentPortal);
registerFinanceCenter(app,render,requireStudentPortal,{cashRows:getCenterCashRows,getReceipt,getExtraReceipt,getTotals:getStudentTotals});

const port = process.env.PORT || 3000;

// ==========================================
// PREPARAR AUTOMATICAMENTE LOS FOLIOS
// ==========================================

try {

  const created =
    await preparePaymentHistoryFolios();

  console.log(
    "Folios de historial automaticos preparados. Faltantes completados:",
    created
  );

} catch (err) {

  console.error(
    "No se pudo preparar la asignacion automatica de folios de historial:",
    err
  );

}

// ==========================================
// INICIAR SERVIDOR
// ==========================================

// Identidad y contraseñas deben quedar disponibles antes de aceptar solicitudes.
await prepareStaffAccounts();
console.log("ITCC identidad institucional y trazabilidad preparadas.");
await prepareFinanceCenter();
console.log("ITCC v3.0: tarifas, apertura, alertas, aclaraciones y QR preparados.");
try {
  await prepareCashControl();
} catch (err) {
  console.error("Error preparando control de caja. Registro de abonos suspendido hasta corregir:", err);
}

app.listen(
  port,
  () => console.log(
    `Server running on http://localhost:${port}`
  )
);
