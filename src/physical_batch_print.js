import crypto from "crypto";
import { q, pool } from "./db.js";
import { requireAuth, requireRole, requirePermission, hasPermission } from "./security.js";
import { buildPhysicalTicketsBatchPDF } from "./physical_tickets.js";

function validId(value) {
  const id = Number(value);

  return Number.isInteger(id) &&
    id > 0 && id <= 2147483647
    ? id : null;
}

function readFilters(source) {
  return {
    campus: validId(source.campus),
    period: validId(source.period),
    year: validId(source.year),
    career: validId(source.career),
    group: typeof source.group === "string"
      ? source.group.trim().slice(0, 160)
      : ""
  };
}

function readIds(value) {
  const raw = [].concat(value || []);
  const ids = raw.map(validId);

  if (ids.includes(null)) {
    throw new Error("Seleccion de alumnos no valida.");
  }

  return [...new Set(ids)];
}

async function loadCandidates(db, filters, ids = null, allowedCampuses = null) {

  const result = await db.query(`

    SELECT
      s.id,
      s.full_name,
      s.grade,
      s."group",
      s.phone_e164,
      c.name AS campus_name,
      ca.name AS career_name,
      sh.name AS shift_name,
      gp.name AS period_name,
      gy.year AS grad_year,

      CONCAT_WS(' ',
        NULLIF(CONCAT(s.grade, s."group"), ''),
        sh.name
      ) AS group_name,

      COALESCE((
        SELECT SUM(quantity)
        FROM extra_ticket_sales
        WHERE student_id = s.id
          AND payment_status = 'PAID'
      ), 0) AS paid_extra,

      CASE WHEN g.campus_id IS NOT NULL THEN
        jsonb_build_object(
          'event_name', g.event_name,
          'generation_label', g.generation_label,
          'event_date', TO_CHAR(g.event_date, 'YYYY-MM-DD'),
          'event_time', LEFT(g.event_time::text, 5),
          'venue', g.venue,
          'address_line', g.address_line,
          'show_phone', g.show_phone,
          'recommendation', g.recommendation
        )
      ELSE NULL END AS ceremony

    FROM students s

    JOIN packages p ON p.id = s.package_id

    LEFT JOIN campuses c ON c.id = s.campus_id
    LEFT JOIN careers ca ON ca.id = s.career_id
    LEFT JOIN shifts sh ON sh.id = s.shift_id
    LEFT JOIN graduation_periods gp
      ON gp.id = s.period_id
    LEFT JOIN graduation_years gy
      ON gy.id = s.year_id

    LEFT JOIN graduation_event_settings g
      ON g.campus_id = s.campus_id
      AND g.period_id = s.period_id
      AND g.year_id = s.year_id

    WHERE s.period_id = $1
      AND s.year_id = $2

      AND ($3::int IS NULL OR s.campus_id = $3)
      AND ($4::int IS NULL OR s.career_id = $4)
      AND ($5::int[] IS NULL OR s.id = ANY($5))
      AND ($6::int[] IS NULL OR s.campus_id = ANY($6))

      AND s.billing_active = true
      AND s.graduation_active = true
      AND s.graduation_status IS DISTINCT FROM 'REFUNDED'

      AND COALESCE(
        s.contracted_package_price, p.cost
      ) IS NOT NULL

      AND GREATEST(
        0,
        COALESCE(s.contracted_package_price, p.cost)
        - COALESCE(s.discount_amount, 0)
      ) <= COALESCE((
        SELECT SUM(amount)
        FROM payments
        WHERE student_id = s.id
          AND status = 'CONFIRMED'
      ), 0)

    ORDER BY c.name, s.full_name, s.id

  `, [
    filters.period,
    filters.year,
    filters.campus,
    filters.career, ids, allowedCampuses
  ]);

  if (!result.rows.length) return [];

  const studentIds = result.rows.map(s => s.id);

  // CONSULTAR FOLIOS E HISTORIAL DE IMPRESION

  const ticketResult = await db.query(`

    SELECT
      gt.id,
      gt.student_id,
      gt.folio,
      gt.secure_token,
      gt.ticket_type,
      gt.status,

      d.id IS NOT NULL AS delivered,

      EXISTS (
        SELECT 1
        FROM audit_log al
        WHERE al.entity_id = gt.student_id
          AND al.entity = 'STUDENT'
          AND al.action = 'GENERATE_PHYSICAL_TICKETS_PDF'
          AND al.details->'ticket_ids'
            @> jsonb_build_array(gt.id)
      ) AS printed

    FROM graduation_tickets gt

    LEFT JOIN physical_ticket_delivery_items i
      ON i.ticket_id = gt.id
      AND i.folio = gt.folio

    LEFT JOIN physical_ticket_deliveries d
      ON d.id = i.delivery_id
      AND d.student_id = gt.student_id

    WHERE gt.student_id = ANY($1::int[])

    ORDER BY
      gt.student_id,
      CASE WHEN gt.ticket_type = 'INCLUDED'
        THEN 0 ELSE 1 END,
      gt.id

  `, [studentIds]);

  const ticketMap = new Map();

  for (const ticket of ticketResult.rows) {
    if (!ticketMap.has(ticket.student_id)) {
      ticketMap.set(ticket.student_id, []);
    }

    ticketMap.get(ticket.student_id).push(ticket);
  }

  return result.rows.map(student => {

    const tickets = ticketMap.get(student.id) || [];

    const valid = tickets.filter(t =>
      ["AVAILABLE", "USED"].includes(t.status)
    );

    const included = valid.filter(t =>
      t.ticket_type === "INCLUDED"
    ).length;

    const extra = valid.filter(t =>
      t.ticket_type === "EXTRA"
    ).length;

    const existingIncluded = tickets.filter(t =>
      t.ticket_type === "INCLUDED"
    ).length;

    const missing = Math.max(0, 5 - existingIncluded);

    const available = valid.filter(t =>
      t.status === "AVAILABLE"
    );

    const fresh = available.filter(t =>
      !t.printed && !t.delivered
    );

    const previous = available.filter(t =>
      t.printed || t.delivered
    );

    const ready = Boolean(
      student.ceremony &&
      student.full_name &&
      included + missing === 5 &&
      extra === Number(student.paid_extra)
    );

    return {
      ...student,
      ready,
      missing,
      total: 5 + Number(student.paid_extra),

      printed: valid.filter(t =>
        t.printed || t.delivered
      ).length,

      delivered: valid.filter(t =>
        t.delivered
      ).length,

      new_count: fresh.length + missing,
      previous_count: previous.length,
      available_count: available.length + missing,
      tickets: available
    };

  });
}

export function registerPhysicalBatchPrint(
  app,
  render,
  helpers
) {

  const {
    ensureDeliveryTables,
    ensureGraduationSettingsTable,
    ensureIncludedGraduationTickets
  } = helpers;

  // MOSTRAR LISTADO DE IMPRESION MASIVA

  app.get("/reports/batch-print",
    requireAuth,
    requireRole("ADMIN","CAJERO"), requirePermission("view_tickets"), requirePermission("print_bulk_tickets"),
    async (req, res) => {

      try {

        res.setHeader("Cache-Control", "no-store");

        await ensureDeliveryTables();
        await ensureGraduationSettingsTable();

        const filters = readFilters(req.query);

        const [campuses, periods, years, careers] =
          await Promise.all([
            q("SELECT id, name FROM campuses ORDER BY name"),
            q("SELECT id, name FROM graduation_periods ORDER BY id"),
            q("SELECT id, year FROM graduation_years ORDER BY year DESC"),
            q("SELECT id, name FROM careers ORDER BY name")
          ]);

        const candidates = filters.period && filters.year
          ? await loadCandidates({ query: q }, filters, null, req.session.user.role === "ADMIN" ? null : req.session.user.campuses || [])
          : [];

        const groups = [...new Set(
          candidates.map(s => s.group_name).filter(Boolean)
        )].sort();

        const students = candidates
          .filter(s =>
            !filters.group || s.group_name === filters.group
          )
          .map(({ tickets, ceremony, ...student }) => student);

        if (!req.session.batchPrintCsrf) {
          req.session.batchPrintCsrf =
            crypto.randomBytes(32).toString("hex");
        }

        const body = await new Promise((resolve, reject) => {
          res.render("physical_batch_print", {
            students,
            filters,
            campuses: campuses.rows.filter(c => req.session.user.role === "ADMIN" || (req.session.user.campuses || []).map(Number).includes(Number(c.id))),
            periods: periods.rows,
            years: years.rows,
            careers: careers.rows,
            groups,
            csrf: req.session.batchPrintCsrf
          }, (err, html) => err ? reject(err) : resolve(html));
        });

        render(req, res, "layout", {
          title: "Impresion masiva de boletos",
          active: "ticket_deliveries",
          body
        });

      } catch (err) {

        console.error("Error consultando impresion masiva:", err);

        res.status(500).send(
          "No fue posible consultar los alumnos."
        );

      }

    }
  );

  // GENERAR PDF MASIVO

  app.post("/reports/batch-print",
    requireAuth,
    requireRole("ADMIN","CAJERO"), requirePermission("view_tickets"), requirePermission("print_bulk_tickets"),
    async (req, res) => {

      let client;

      try {

        res.setHeader("Cache-Control", "no-store");

        if (
          !req.session.batchPrintCsrf ||
          req.body.csrf !== req.session.batchPrintCsrf
        ) {
          return res.status(403).send("Sesion no valida.");
        }

        const filters = readFilters(req.body);

        const ids = readIds(req.body.student_ids);

        const reprintIds = readIds(req.body.reprint_ids);
        if (reprintIds.length && !hasPermission(req.session.user,"reprint_tickets")) return res.status(403).send("Reimpresion no autorizada");

        const reason = String(
          req.body.reason || ""
        ).trim().slice(0, 200);

        if (
          !filters.period ||
          !filters.year ||
          !ids.length ||
          ids.length > 100 ||
          reprintIds.some(id => !ids.includes(id))
        ) {
          return res.status(400).send(
            "Selecciona el periodo, el año y entre 1 y 100 alumnos."
          );
        }

        if (reprintIds.length && !reason) {
          return res.status(400).send(
            "Indica el motivo de la reimpresion."
          );
        }

        await ensureDeliveryTables();
        await ensureGraduationSettingsTable();

        client = await pool.connect();

        await client.query("BEGIN");

        // EVITAR DOS IMPRESIONES MASIVAS SIMULTANEAS

        const lock = await client.query(`
          SELECT pg_try_advisory_xact_lock(
            28417, 1
          ) AS locked
        `);

        if (!lock.rows[0].locked) {
          throw new Error(
            "Existe otra impresion masiva en proceso."
          );
        }

        let students = await loadCandidates(
          client, filters, ids, req.session.user.role === "ADMIN" ? null : req.session.user.campuses || []
        );

        function validateStudents(rows) {
          if (
            rows.length !== ids.length ||
            rows.some(s =>
              !s.ready ||
              (filters.group &&
                s.group_name !== filters.group)
            )
          ) {
            throw new Error(
              "Algun alumno ya no cumple los requisitos o no tiene ceremonia configurada."
            );
          }
        }

        validateStudents(students);

        // REUTILIZAR O COMPLETAR BOLETOS INCLUIDOS

        for (const student of students) {
          if (student.missing > 0) {
            await ensureIncludedGraduationTickets(student.id);
          }
        }

        // VOLVER A CONSULTAR ANTES DE IMPRIMIR

        students = await loadCandidates(
          client, filters, ids, req.session.user.role === "ADMIN" ? null : req.session.user.campuses || []
        );

        validateStudents(students);

        const entries = students.map(student => {

          const reprint = reprintIds.includes(student.id);

          const tickets = student.tickets.filter(t =>
            t.status === "AVAILABLE" &&
            (
              reprint ||
              (!t.printed && !t.delivered)
            )
          );

          if (student.missing || !tickets.length) {

            throw new Error(
              student.full_name +
              ": ya no tiene boletos nuevos disponibles. Actualiza el listado."
            );

          }

          return {
            student,
            ceremony: student.ceremony,
            tickets,
            reprint
          };

        });

        const total = entries.reduce(
          (sum, entry) => sum + entry.tickets.length,
          0
        );

        if (total > 600) {
          throw new Error(
            "El maximo es de 600 boletos por archivo. Divide la seleccion."
          );
        }

        const verifyBase =
          `${req.protocol}://${req.get("host")}/tickets/verify/`;

        const pdf = await buildPhysicalTicketsBatchPDF({
          entries,
          verifyBase
        });

        const batchId = crypto.randomUUID();

        // REGISTRAR CADA ALUMNO EN LA AUDITORIA

        for (const entry of entries) {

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
              'GENERATE_PHYSICAL_TICKETS_PDF',
              'STUDENT',
              $2,
              $3
            )

          `, [
            req.session.user.id,
            entry.student.id,
            {
              batch_id: batchId,

              print_mode: entry.reprint
                ? "BATCH_REPRINT"
                : "BATCH_NEW",

              reason: entry.reprint
                ? reason
                : "Impresion masiva de boletos nuevos",

              quantity: entry.tickets.length,

              pages: Math.ceil(entry.tickets.length / 5),

              ticket_ids: entry.tickets.map(t => t.id),

              folios: entry.tickets.map(t => t.folio),

              included: entry.tickets.filter(t =>
                t.ticket_type === "INCLUDED"
              ).length,

              extra: entry.tickets.filter(t =>
                t.ticket_type === "EXTRA"
              ).length
            }
          ]);

        }

        await client.query("COMMIT");

        res.attachment(
          "boletos-impresion-masiva-" + batchId + ".pdf"
        );

        return res.type("application/pdf").send(pdf);

      } catch (err) {

        if (client) {
          await client.query("ROLLBACK").catch(() => {});
        }

        console.error("Error generando impresion masiva:", err);

        if (err.message === "PHYSICAL_TICKET_TEXT_TOO_LONG") {
          return res.status(409).send(
            "La informacion de algun boleto es demasiado extensa."
          );
        }

        return res.status(409).send(
          "No se genero la impresion masiva. " +
          err.message
        );

      } finally {

        if (client) client.release();

      }

    }
  );

}
