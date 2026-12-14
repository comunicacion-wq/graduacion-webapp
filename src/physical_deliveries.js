import multer from "multer";
import crypto from "crypto";
import { q, pool } from "./db.js";
import { requireAuth, requireRole, requirePermission, requireStudentCampus } from "./security.js";
import { registerPhysicalDeliveryReport } from "./physical_delivery_report.js";

let schemaPromise;
export function ensureDeliveryTables() {

  if (!schemaPromise) {

    schemaPromise = q(`

      CREATE TABLE IF NOT EXISTS physical_ticket_deliveries (

        id SERIAL PRIMARY KEY,

        student_id INTEGER NOT NULL,

        student_name TEXT NOT NULL,

        campus_name TEXT,

        period_name TEXT,

        grad_year TEXT,

        recipient_name TEXT NOT NULL,

        delivered_by INTEGER NOT NULL,

        delivered_by_name TEXT NOT NULL,

        delivered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

        evidence BYTEA NOT NULL,

        evidence_mime TEXT NOT NULL,

        notes TEXT

      );

      CREATE TABLE IF NOT EXISTS physical_ticket_delivery_items (

        delivery_id INTEGER NOT NULL

          REFERENCES physical_ticket_deliveries(id)

          ON DELETE CASCADE,

        ticket_id INTEGER NOT NULL UNIQUE,

        folio TEXT NOT NULL,

        ticket_type TEXT NOT NULL,

        PRIMARY KEY (delivery_id, ticket_id)

      );

      CREATE INDEX IF NOT EXISTS

        idx_physical_deliveries_student

      ON physical_ticket_deliveries(student_id);

    `).catch(err => {

      schemaPromise = null;

      throw err;

    });

  }

  return schemaPromise;

}

const upload = multer({

  storage: multer.memoryStorage(),

  limits: {

    fileSize: 5 * 1024 * 1024,

    files: 1,

    fields: 205

  }

});

function validId(value) {

  const id = Number(value);

  return Number.isInteger(id) &&
    id > 0 &&
    id <= 2147483647

    ? id : null;

}

function imageType(buffer) {

  if (!buffer || buffer.length < 16) return null;

  if (
    buffer[0] === 255 &&
    buffer[1] === 216 &&
    buffer[2] === 255
  ) {

    return "image/jpeg";

  }

  if (
    buffer.subarray(0, 8).toString("hex")
      === "89504e470d0a1a0a"
  ) {

    return "image/png";

  }

  if (
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {

    return "image/webp";

  }

  return null;

}

async function loadStudent(db, id, lock = false) {

  const result = await db.query(`

    SELECT

      s.id,

      s.full_name,

      s.package_id,

      s.billing_active,

      s.graduation_active,

      s.graduation_status,

      c.name AS campus_name,

      gp.name AS period_name,

      gy.year AS grad_year,

      COALESCE(
        s.contracted_package_price, p.cost
      ) AS package_cost,

      GREATEST(
        0,
        COALESCE(
          s.contracted_package_price, p.cost, 0
        ) - COALESCE(s.discount_amount, 0)
      ) - COALESCE(

        (
          SELECT SUM(amount)

          FROM payments

          WHERE student_id = s.id

            AND status = 'CONFIRMED'
        ), 0

      ) AS balance,

      COALESCE(

        (
          SELECT SUM(quantity)

          FROM extra_ticket_sales

          WHERE student_id = s.id

            AND payment_status = 'PAID'

        ), 0

      ) AS paid_extra

    FROM students s

    LEFT JOIN campuses c ON c.id = s.campus_id

    LEFT JOIN graduation_periods gp

      ON gp.id = s.period_id

    LEFT JOIN graduation_years gy

      ON gy.id = s.year_id

    LEFT JOIN packages p ON p.id = s.package_id

    WHERE s.id = $1

    ${lock ? "FOR UPDATE OF s" : ""}

  `, [id]);

  return result.rows[0];

}

function eligible(student) {

  return Boolean(

    student &&

    student.package_id &&

    student.package_cost != null &&

    student.billing_active === true &&

    student.graduation_active === true &&

    student.graduation_status !== "REFUNDED" &&

    student.balance != null &&

    Number.isFinite(Number(student.balance)) &&

    Number(student.balance) <= 0

  );

}

async function loadTickets(db, id, lock = false) {

  const result = await db.query(`

    SELECT

      gt.id,

      gt.folio,

      gt.ticket_type,

      gt.status,

      item.delivery_id,

      EXISTS (

        SELECT 1

        FROM audit_log al

        WHERE al.entity_id = gt.student_id

          AND al.entity = 'STUDENT'

          AND al.action =
            'GENERATE_PHYSICAL_TICKETS_PDF'

          AND al.details->'ticket_ids'

            @> jsonb_build_array(gt.id)

      ) AS printed

    FROM graduation_tickets gt

    LEFT JOIN physical_ticket_delivery_items item

      ON item.ticket_id = gt.id

    WHERE gt.student_id = $1

    ORDER BY

      CASE WHEN gt.ticket_type = 'INCLUDED'
        THEN 0 ELSE 1 END,

      gt.id

    ${lock ? "FOR UPDATE OF gt" : ""}

  `, [id]);

  return result.rows;

}

function validQuantities(student, tickets) {

  const valid = tickets.filter(t =>

    ["AVAILABLE", "USED"].includes(t.status)

  );

  const included = valid.filter(t =>

    t.ticket_type === "INCLUDED"

  ).length;

  const extras = valid.filter(t =>

    t.ticket_type === "EXTRA"

  ).length;

  return included === 5 &&

    extras === Number(student.paid_extra);

}

function localDate(value) {

  return new Intl.DateTimeFormat("es-MX", {

    timeZone: "America/Matamoros",

    dateStyle: "short",

    timeStyle: "medium"

  }).format(new Date(value));

}
export function registerPhysicalDeliveries(app, render) {

  registerPhysicalDeliveryReport(
    app,
    render,
    ensureDeliveryTables
  );

  // CONSULTAR EXPEDIENTE E HISTORIAL

  app.get("/students/:id/physical-deliveries",

    requireAuth,

    requireRole("ADMIN","CAJERO"), requirePermission("view_tickets"), requireStudentCampus,

    async (req, res) => {

      try {

        res.setHeader("Cache-Control", "no-store");

        await ensureDeliveryTables();

        const id = validId(req.params.id);

        if (!id) {

          return res.status(400).send("Alumno no válido.");

        }

        const db = { query: q };

        const student = await loadStudent(db, id);

        if (!student) {

          return res.status(404).send("Alumno no encontrado.");

        }

        const tickets = await loadTickets(db, id);

        const result = await q(`

          SELECT

            d.id,

            d.recipient_name,

            d.delivered_at,

            d.delivered_by_name,

            d.notes,

            COUNT(i.ticket_id)::int AS quantity,

            STRING_AGG(

              i.folio, ', ' ORDER BY i.ticket_id

            ) AS folios

          FROM physical_ticket_deliveries d

          JOIN physical_ticket_delivery_items i

            ON i.delivery_id = d.id

          WHERE d.student_id = $1

          GROUP BY d.id

          ORDER BY d.delivered_at DESC

        `, [id]);

        const history = result.rows.map(row => ({

          ...row,

          date_fmt: localDate(row.delivered_at)

        }));

        const active = tickets.filter(t =>

          ["AVAILABLE", "USED"].includes(t.status)

        );

        const total = 5 + Number(student.paid_extra);

        const delivered = active.filter(t =>

          t.delivery_id

        ).length;

        const available = active.filter(t =>

          t.status === "AVAILABLE" &&

          t.printed &&

          !t.delivery_id

        );

        if (!req.session.physicalDeliveryCsrf) {

          req.session.physicalDeliveryCsrf =

            crypto.randomBytes(32).toString("hex");

        }

        const body = await new Promise((resolve, reject) => {

          res.render("physical_deliveries", {

            student,

            history,

            available,

            total,

            delivered,

            pending: Math.max(0, total - delivered),

            ready: eligible(student) &&

              validQuantities(student, tickets),

            csrf: req.session.physicalDeliveryCsrf

          }, (err, html) =>

            err ? reject(err) : resolve(html)

          );

        });

        render(req, res, "layout", {

          title: "Entrega de boletos",

          active: "students",

          body

        });

      } catch (err) {

        console.error("Error consultando entregas:", err);

        res.status(500).send(

          "No fue posible consultar las entregas."

        );

      }

    }

  );

  // REGISTRAR ENTREGA CON EVIDENCIA

  app.post("/students/:id/physical-deliveries",

    requireAuth,

    requireRole("ADMIN","CAJERO"), requirePermission("view_tickets"), requireStudentCampus, requirePermission("deliver_tickets"),

    (req, res, next) => {

      upload.single("evidence")(req, res, err => {

        if (err) {

          return res.status(400).send(

            "Fotografía no válida o superior a 5 MB."

          );

        }

        next();

      });

    },

    async (req, res) => {

      let client;

      try {

        const id = validId(req.params.id);

        if (!id) {

          return res.status(400).send("Alumno no válido.");

        }

        if (

          !req.session.physicalDeliveryCsrf ||

          req.body.csrf !== req.session.physicalDeliveryCsrf

        ) {

          return res.status(403).send(

            "Sesión no válida. Regresa al expediente."

          );

        }

        const mime = imageType(req.file?.buffer);

        if (!mime) {

          return res.status(400).send(

            "La fotografía es obligatoria. Usa JPG, PNG o WebP."

          );

        }

        const recipient = String(

          req.body.recipient || ""

        ).trim();

        const notes = String(

          req.body.notes || ""

        ).trim();

        const rawIds = [].concat(

          req.body.ticket_ids || []

        );

        const ids = [...new Set(rawIds.map(validId))];

        if (

          !recipient ||

          recipient.length > 160 ||

          notes.length > 300 ||

          !ids.length ||

          ids.length > 200 ||

          ids.includes(null) ||

          req.body.confirmed !== "1"

        ) {

          return res.status(400).send(

            "Completa los datos y confirma la entrega."

          );

        }

        await ensureDeliveryTables();

        client = await pool.connect();

        await client.query("BEGIN");

        const student = await loadStudent(

          client, id, true

        );

        const tickets = await loadTickets(

          client, id, true

        );

        if (

          !eligible(student) ||

          !validQuantities(student, tickets)

        ) {

          throw Object.assign(

            new Error("Alumno no autorizado para recibir boletos."),

            { status: 409 }

          );

        }

        const selected = tickets.filter(t =>

          ids.includes(t.id) &&

          t.status === "AVAILABLE" &&

          t.printed &&

          !t.delivery_id

        );

        if (selected.length !== ids.length) {

          throw Object.assign(

            new Error(

              "Algún boleto ya fue entregado, no está disponible o no ha sido impreso."

            ),

            { status: 409 }

          );

        }

        const user = req.session.user;

        const delivery = await client.query(`

          INSERT INTO physical_ticket_deliveries (

            student_id,

            student_name,

            campus_name,

            period_name,

            grad_year,

            recipient_name,

            delivered_by,

            delivered_by_name,

            evidence,

            evidence_mime,

            notes

          )

          VALUES (

            $1,$2,$3,$4,$5,$6,

            $7,$8,$9,$10,$11

          )

          RETURNING id

        `, [

          id,

          student.full_name,

          student.campus_name,

          student.period_name,

          String(student.grad_year || ""),

          recipient,

          user.id,

          user.username,

          req.file.buffer,

          mime,

          notes

        ]);

        const deliveryId = delivery.rows[0].id;

        for (const ticket of selected) {

          await client.query(`

            INSERT INTO physical_ticket_delivery_items (

              delivery_id,

              ticket_id,

              folio,

              ticket_type

            )

            VALUES ($1,$2,$3,$4)

          `, [

            deliveryId,

            ticket.id,

            ticket.folio,

            ticket.ticket_type

          ]);

        }

        await client.query(`

          INSERT INTO audit_log (

            actor_user_id,

            action,

            entity,

            entity_id,

            details

          )

          VALUES (

            $1,

            'REGISTER_PHYSICAL_TICKET_DELIVERY',

            'STUDENT',

            $2,

            $3

          )

        `, [

          user.id,

          id,

          {

            delivery_id: deliveryId,

            quantity: selected.length,

            folios: selected.map(t => t.folio)

          }

        ]);

        await client.query("COMMIT");

        return res.redirect(

          `/students/${id}/physical-deliveries`

        );

      } catch (err) {

        if (client) {

          await client.query("ROLLBACK").catch(() => {});

        }

        console.error("Error registrando entrega:", err);

        return res.status(err.status || 500).send(

          err.status

            ? err.message

            : "No fue posible registrar la entrega."

        );

      } finally {

        if (client) client.release();

      }

    }

  );

  // CONSULTAR EVIDENCIA PRIVADA

  app.get("/students/:id/physical-deliveries/:deliveryId/photo",

    requireAuth,

    requireRole("ADMIN","CAJERO"), requirePermission("view_tickets"), requireStudentCampus,

    async (req, res) => {

      try {

        const id = validId(req.params.id);

        const deliveryId = validId(req.params.deliveryId);

        if (!id || !deliveryId) {

          return res.status(404).send("No encontrado.");

        }

        await ensureDeliveryTables();

        const result = await q(`

          SELECT evidence, evidence_mime

          FROM physical_ticket_deliveries

          WHERE id = $1 AND student_id = $2

        `, [deliveryId, id]);

        const photo = result.rows[0];

        if (!photo || !imageType(photo.evidence)) {

          return res.status(404).send(

            "Evidencia no disponible."

          );

        }

        res.setHeader(

          "Cache-Control", "private, no-store"

        );

        res.setHeader(

          "X-Content-Type-Options", "nosniff"

        );

        res.setHeader(

          "Content-Security-Policy",

          "default-src 'none'; sandbox"

        );

        return res.type(

          imageType(photo.evidence)

        ).send(photo.evidence);

      } catch (err) {

        console.error(err);

        return res.status(500).send(

          "Error al consultar la fotografía."

        );

      }

    }

  );

}
