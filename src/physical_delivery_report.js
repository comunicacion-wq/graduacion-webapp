import ExcelJS from "exceljs";
import { q } from "./db.js";
import { requireAuth, requireRole, requirePermission } from "./security.js";

function formatDate(value) {

  return new Intl.DateTimeFormat("es-MX", {
    timeZone: "America/Matamoros",
    dateStyle: "short",
    timeStyle: "medium"
  }).format(new Date(value));

}

async function getReport(req, ensureDeliveryTables) {

  await ensureDeliveryTables();
  const allowedCampuses = req.session.user.role === "ADMIN" ? null : req.session.user.campuses || [];

  const keys = [
    "campus", "period", "year",
    "career", "group", "status", "q"
  ];

  const filters = Object.fromEntries(
    keys.map(key => [
      key,
      typeof req.query[key] === "string"
        ? req.query[key].trim().slice(0, 160)
        : ""
    ])
  );

  const groupSQL = `
    CONCAT_WS(' ',
      NULLIF(CONCAT(s.grade, s."group"), ''),
      sh.name
    )
  `;

  // ALUMNOS AUTORIZADOS PARA RECIBIR BOLETOS

  const studentsResult = await q(`

    WITH extras AS (

      SELECT student_id, SUM(quantity) AS quantity
      FROM extra_ticket_sales
      WHERE payment_status = 'PAID'
      GROUP BY student_id

    ),

    payments_total AS (

      SELECT student_id, SUM(amount) AS paid
      FROM payments
      WHERE status = 'CONFIRMED'
      GROUP BY student_id

    ),

    tickets AS (

      SELECT

        gt.student_id,

        COUNT(*)::int AS generated,

        COUNT(*) FILTER (
          WHERE d.id IS NOT NULL
        )::int AS delivered

      FROM graduation_tickets gt

      LEFT JOIN physical_ticket_delivery_items i
        ON i.ticket_id = gt.id
        AND i.folio = gt.folio

      LEFT JOIN physical_ticket_deliveries d
        ON d.id = i.delivery_id
        AND d.student_id = gt.student_id

      WHERE gt.status IN ('AVAILABLE', 'USED')

        AND gt.ticket_type IN ('INCLUDED', 'EXTRA')

      GROUP BY gt.student_id

    ),

    prints AS (

      SELECT entity_id AS student_id,
        COUNT(*)::int AS quantity

      FROM audit_log

      WHERE action = 'GENERATE_PHYSICAL_TICKETS_PDF'

        AND entity = 'STUDENT'

      GROUP BY entity_id

    )

    SELECT

      s.id AS student_id,
      s.full_name AS student_name,
      c.name AS campus_name,
      gp.name AS period_name,
      gy.year::text AS grad_year,
      ca.name AS career_name,

      ${groupSQL} AS group_name,

      COALESCE(extras.quantity, 0) AS extra_qty,

      COALESCE(tickets.generated, 0) AS generated,

      COALESCE(tickets.delivered, 0) AS delivered,

      COALESCE(prints.quantity, 0) AS print_count

    FROM students s

    JOIN packages p ON p.id = s.package_id

    LEFT JOIN campuses c ON c.id = s.campus_id

    LEFT JOIN careers ca ON ca.id = s.career_id

    LEFT JOIN shifts sh ON sh.id = s.shift_id

    LEFT JOIN graduation_periods gp
      ON gp.id = s.period_id

    LEFT JOIN graduation_years gy
      ON gy.id = s.year_id

    LEFT JOIN extras ON extras.student_id = s.id

    LEFT JOIN payments_total
      ON payments_total.student_id = s.id

    LEFT JOIN tickets ON tickets.student_id = s.id

    LEFT JOIN prints ON prints.student_id = s.id

    WHERE s.billing_active = true
      AND ($1::int[] IS NULL OR s.campus_id = ANY($1))

      AND s.graduation_active = true

      AND COALESCE(s.graduation_status, 'ACTIVE')
        <> 'REFUNDED'

      AND COALESCE(
        s.contracted_package_price, p.cost
      ) IS NOT NULL

      AND GREATEST(
        0,
        COALESCE(s.contracted_package_price, p.cost)
          - COALESCE(s.discount_amount, 0)
      ) <= COALESCE(payments_total.paid, 0)

    ORDER BY s.full_name

  `, [allowedCampuses]);

  // HISTORIAL DE ENTREGAS Y EVIDENCIAS

  const deliveryResult = await q(`

    SELECT

      d.id,
      d.student_id,
      d.student_name,
      d.campus_name,
      d.period_name,
      d.grad_year,
      d.recipient_name,
      d.delivered_by_name,
      d.delivered_at,
      d.notes,

      ca.name AS career_name,

      ${groupSQL} AS group_name,

      s.id IS NOT NULL AS student_exists,

      items.quantity,

      items.folios

    FROM physical_ticket_deliveries d

    JOIN (

      SELECT delivery_id,

        COUNT(*)::int AS quantity,

        STRING_AGG(folio, ', '
          ORDER BY ticket_id) AS folios

      FROM physical_ticket_delivery_items

      GROUP BY delivery_id

    ) items ON items.delivery_id = d.id

    LEFT JOIN students s ON s.id = d.student_id

    LEFT JOIN careers ca ON ca.id = s.career_id

    LEFT JOIN shifts sh ON sh.id = s.shift_id

    WHERE ($1::int[] IS NULL OR s.campus_id = ANY($1))
    ORDER BY d.delivered_at DESC

  `, [allowedCampuses]);

  // HISTORIAL DE IMPRESIONES

  const printResult = await q(`

    SELECT

      al.entity_id AS student_id,

      COALESCE(
        s.full_name,
        'Alumno ID ' || al.entity_id::text
      ) AS student_name,

      c.name AS campus_name,
      gp.name AS period_name,
      gy.year::text AS grad_year,
      ca.name AS career_name,

      ${groupSQL} AS group_name,

      u.username AS responsible,

      al.created_at AT TIME ZONE
        current_setting('TimeZone') AS created_at,

      al.details->>'reason' AS reason,

      al.details->>'quantity' AS quantity,

      al.details->'folios' AS folios

    FROM audit_log al

    LEFT JOIN students s ON s.id = al.entity_id

    LEFT JOIN campuses c ON c.id = s.campus_id

    LEFT JOIN careers ca ON ca.id = s.career_id

    LEFT JOIN shifts sh ON sh.id = s.shift_id

    LEFT JOIN graduation_periods gp
      ON gp.id = s.period_id

    LEFT JOIN graduation_years gy
      ON gy.id = s.year_id

    LEFT JOIN users u ON u.id = al.actor_user_id

    WHERE al.action = 'GENERATE_PHYSICAL_TICKETS_PDF'

      AND al.entity = 'STUDENT'
      AND ($1::int[] IS NULL OR s.campus_id = ANY($1))

    ORDER BY al.created_at DESC

  `, [allowedCampuses]);

  const students = studentsResult.rows.map(row => {

    const total = 5 + Number(row.extra_qty);

    const delivered = Number(row.delivered);

    return {

      ...row,

      total,

      delivered,

      pending: Math.max(0, total - delivered),

      status: delivered >= total
        ? "COMPLETA"
        : delivered > 0
          ? "PARCIAL"
          : "PENDIENTE"

    };

  });

  const deliveries = deliveryResult.rows.map(row => ({

    ...row,

    date_fmt: formatDate(row.delivered_at)

  }));

  const prints = printResult.rows.map(row => ({

    ...row,

    date_fmt: formatDate(row.created_at),

    folios: Array.isArray(row.folios)
      ? row.folios.join(", ")
      : ""

  }));

  const allRows = [
    ...students, ...deliveries, ...prints
  ];

  const fields = {

    campus: "campus_name",

    period: "period_name",

    year: "grad_year",

    career: "career_name",

    group: "group_name"

  };

  const options = {};

  for (const [key, field] of Object.entries(fields)) {

    options[key] = [...new Set(

      allRows.map(row => String(row[field] || ""))

        .filter(Boolean)

    )].sort((a, b) =>

      a.localeCompare(b, "es-MX", { numeric: true })

    );

  }

  function matches(row) {

    for (const [key, field] of Object.entries(fields)) {

      if (
        filters[key] &&
        String(row[field] || "") !== filters[key]
      ) return false;

    }

    if (filters.q) {

      const search = filters.q.toLowerCase();

      if (

        !String(row.student_name || "")
          .toLowerCase().includes(search) &&

        String(row.student_id) !== search

      ) return false;

    }

    return true;

  }

  const current = students.filter(matches);

  const summary = {

    authorized: current.length,

    complete: current.filter(
      row => row.status === "COMPLETA"
    ).length,

    partial: current.filter(
      row => row.status === "PARCIAL"
    ).length,

    pending: current.filter(
      row => row.status === "PENDIENTE"
    ).length,

    tickets: current.reduce(
      (sum, row) => sum + row.total, 0
    ),

    delivered: current.reduce(
      (sum, row) => sum + row.delivered, 0
    )

  };

  return {

    filters,

    options,

    summary,

    students: current.filter(row =>

      !filters.status ||
      row.status === filters.status

    ),

    deliveries: deliveries.filter(matches),

    prints: prints.filter(matches),

    query: new URLSearchParams(filters).toString()

  };

}

export function registerPhysicalDeliveryReport(
  app, render, ensureDeliveryTables
) {

  app.get("/reports/ticket-deliveries",

    requireAuth,

    requireRole("ADMIN","CAJERO"), requirePermission("view_tickets"), requirePermission("view_ticket_delivery_reports"),

    async (req, res) => {

      try {

        res.setHeader("Cache-Control", "no-store");

        const report = await getReport(
          req, ensureDeliveryTables
        );

        const body = await new Promise((resolve, reject) => {

          res.render(
            "physical_delivery_report",
            report,
            (err, html) =>
              err ? reject(err) : resolve(html)
          );

        });

        render(req, res, "layout", {

          title: "Reporte de entrega de boletos",

          active: "ticket_deliveries",

          body

        });

      } catch (err) {

        console.error(err);

        res.status(500).send(
          "No fue posible consultar el reporte."
        );

      }

    }

  );

  // EXPORTACION A EXCEL

  app.get("/reports/ticket-deliveries.xlsx",

    requireAuth,

    requireRole("ADMIN","CAJERO"), requirePermission("view_tickets"), requirePermission("view_ticket_delivery_reports"), requirePermission("export_ticket_delivery_reports"),

    async (req, res) => {

      try {

        const report = await getReport(
          req, ensureDeliveryTables
        );

        const book = new ExcelJS.Workbook();

        function sheet(name, headers, rows) {

          const ws = book.addWorksheet(name);

          ws.columns = headers.map(header => ({
            header,
            width: 25
          }));

          ws.addRows(rows);

          ws.getRow(1).font = {

            bold: true,

            color: { argb: "FFFFFFFF" }

          };

          ws.getRow(1).fill = {

            type: "pattern",

            pattern: "solid",

            fgColor: { argb: "FF35106B" }

          };

          ws.views = [{
            state: "frozen", ySplit: 1
          }];

          ws.autoFilter = {

            from: { row: 1, column: 1 },

            to: {
              row: 1,
              column: headers.length
            }

          };

          return ws;

        }

        sheet("Alumnos", [

          "ID", "Alumno", "Campus", "Carrera",

          "Grupo", "Periodo", "Año",

          "Incluidos", "Extras", "Total",

          "Generados", "Entregados", "Pendientes",

          "Estado", "PDFs generados"

        ], report.students.map(r => [

          r.student_id, r.student_name,

          r.campus_name, r.career_name,

          r.group_name, r.period_name, r.grad_year,

          5, Number(r.extra_qty), r.total,

          Number(r.generated), r.delivered,

          r.pending, r.status,

          Number(r.print_count)

        ]));

        sheet("Entregas", [

          "Alumno", "Campus", "Carrera", "Grupo",

          "Periodo", "Año", "Fecha y hora",

          "Recibió", "Responsable", "Cantidad",

          "Folios", "Observaciones", "Evidencia"

        ], report.deliveries.map(r => [

          r.student_name, r.campus_name,

          r.career_name, r.group_name,

          r.period_name, r.grad_year,

          r.date_fmt, r.recipient_name,

          r.delivered_by_name, r.quantity,

          r.folios, r.notes,

          {

            text: "Consultar fotografía",

            hyperlink:

              `https://portalitcc.com/students/${r.student_id}/physical-deliveries/${r.id}/photo`

          }

        ]));

        sheet("Impresiones", [

          "Alumno", "Campus", "Carrera", "Grupo",

          "Periodo", "Año", "Fecha y hora",

          "Responsable", "Motivo", "Cantidad",

          "Folios"

        ], report.prints.map(r => [

          r.student_name, r.campus_name,

          r.career_name, r.group_name,

          r.period_name, r.grad_year,

          r.date_fmt, r.responsible,

          r.reason, Number(r.quantity || 0),

          r.folios

        ]));

        const buffer = await book.xlsx.writeBuffer();

        res.setHeader("Cache-Control", "no-store");

        res.attachment("reporte-entrega-boletos.xlsx");

        res.type(
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        ).send(Buffer.from(buffer));

      } catch (err) {

        console.error(err);

        res.status(500).send(
          "No fue posible exportar el reporte."
        );

      }

    }

  );

}
