import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { fileURLToPath } from "url";

const logoPath = fileURLToPath(
  new URL("./public/images/logo-itcc.png", import.meta.url)
);

const COLORS = {
  purple: "#17003E",
  blue: "#29058C",
  violet: "#4215BC",
  yellow: "#FFC400",
  lavender: "#F0EBFA",
  white: "#FFFFFF",
  text: "#23163B",
  border: "#D8CCE6"
};

function cleanText(value) {
  return String(value ?? "")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[\uFE0F\u200D]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();
}

function fitText(
  doc, value, x, y, width, height,
  maxSize = 10, minSize = 6, align = "left"
) {
  const text = cleanText(value);

  for (let size = maxSize; size >= minSize; size -= 0.5) {
    doc.fontSize(size);

    if (doc.heightOfString(text, {
      width,
      lineGap: 0
    }) <= height) {
      doc.text(text, x, y, {
        width,
        height,
        align,
        lineGap: 0
      });

      return;
    }
  }

  throw new Error("PHYSICAL_TICKET_TEXT_TOO_LONG");
}

// MARCA DE AGUA INSTITUCIONAL

function drawWatermark(doc, x, y, width, height) {
  doc.save();

  doc.rect(x, y, width, height).clip();

  doc.fillColor(COLORS.purple)
    .fillOpacity(0.045)
    .font("Helvetica-Bold")
    .fontSize(11);

  doc.rotate(-24, {
    origin: [x + width / 2, y + height / 2]
  });

  for (let row = -5; row <= 9; row++) {
    for (let col = -3; col <= 9; col++) {
      doc.text(
        "ITCC • ACCESO OFICIAL",
        x + col * 145,
        y + row * 27,
        { lineBreak: false }
      );
    }
  }

  doc.restore();
}

// PATRON DE SEGURIDAD

function drawSecurityPattern(doc, x, y, width, height) {
  doc.save();

  doc.rect(x, y, width, height).clip();

  doc.strokeColor(COLORS.violet)
    .strokeOpacity(0.075)
    .lineWidth(0.35);

  for (let i = -height; i < width + height; i += 6) {
    doc.moveTo(x + i, y)
      .lineTo(x + i + height, y + height)
      .stroke();
  }

  doc.restore();
}

// PANEL MORADO ASIMETRICO

function drawPurplePanel(doc, x, y, height) {
  doc.save();

  doc.moveTo(x, y)
    .lineTo(x + 166, y)
    .lineTo(x + 146, y + height / 2)
    .lineTo(x + 161, y + height)
    .lineTo(x, y + height)
    .closePath()
    .clip();

  const gradient = doc.linearGradient(
    x, y, x + 166, y + height
  );

  gradient.stop(0, COLORS.purple)
    .stop(0.55, COLORS.blue)
    .stop(1, COLORS.violet);

  doc.rect(x, y, 170, height)
    .fill(gradient);

  // CIRCUITOS TECNOLOGICOS

  doc.strokeColor("#B5A4FF")
    .strokeOpacity(0.18)
    .lineWidth(0.6);

  for (let i = 0; i < 8; i++) {
    const cy = y + 8 + i * 18;

    doc.moveTo(x + 90, cy)
      .lineTo(x + 120, cy)
      .lineTo(x + 132, cy + 12)
      .lineTo(x + 166, cy + 12)
      .stroke();

    doc.circle(x + 120, cy, 2)
      .stroke();
  }

  doc.restore();

  // LINEA AMARILLA ASIMETRICA

  doc.save();

  doc.strokeColor(COLORS.yellow)
    .lineWidth(2)
    .moveTo(x + 166, y)
    .lineTo(x + 146, y + height / 2)
    .lineTo(x + 161, y + height)
    .stroke();

  doc.restore();
}

// RECUADROS DE INFORMACION

function drawInfoBox(
  doc, label, value, x, y, width, height
) {
  doc.roundedRect(x, y, width, height, 4)
    .fill(COLORS.lavender);

  doc.font("Helvetica-Bold")
    .fontSize(6.5)
    .fillColor(COLORS.blue)
    .text(label, x + 7, y + 4, {
      lineBreak: false
    });

  doc.font("Helvetica-Bold")
    .fillColor(COLORS.purple);

  fitText(
    doc,
    value,
    x + 7,
    y + 13,
    width - 14,
    height - 15,
    10,
    6
  );
}

// GENERADOR DE BOLETOS POR ALUMNO

async function appendStudentTickets(
  doc,
  { student, ceremony, tickets, verifyBase }
) {
  if (!tickets.length) return;

  const studentName = cleanText(student.full_name);

  if (!studentName || !student.id) {
    throw new Error("PHYSICAL_TICKET_STUDENT_REQUIRED");
  }

  const date = new Intl.DateTimeFormat("es-MX", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC"
  }).format(
    new Date(`${ceremony.event_date}T12:00:00Z`)
  ).toUpperCase();

  const [hour, minute] =
    ceremony.event_time.split(":").map(Number);

  const time =
    `${hour % 12 || 12}:` +
    `${String(minute).padStart(2, "0")} ` +
    `${hour >= 12 ? "P.M." : "A.M."}`;

  const generation = cleanText(
    ceremony.generation_label
  ).replace(/^generaci[oó]n\s*/i, "");

  const groupName = [
    cleanText(student.grade) +
    cleanText(student.group),
    cleanText(student.shift_name)
  ].filter(Boolean).join(" ");

  const studentDetails = [
    cleanText(student.campus_name),
    cleanText(student.career_name),
    groupName,
    `ID: ${student.id}`
  ].filter(Boolean).join(" | ");

  for (let index = 0; index < tickets.length; index++) {

    const ticket = tickets[index];

    if (index % 5 === 0) {
      doc.addPage();
    }

    const qrImage = await QRCode.toBuffer(
      verifyBase + ticket.secure_token,
      {
        width: 600,
        margin: 4,
        errorCorrectionLevel: "M"
      }
    );

    const x = 24;
    const y = 22 + (index % 5) * 151;
    const width = 564;
    const height = 143;

    // FONDO GENERAL

    doc.roundedRect(x, y, width, height, 5)
      .fillAndStroke(
        COLORS.white,
        COLORS.border
      );

    drawSecurityPattern(
      doc, x, y, width, height
    );

    drawWatermark(
      doc, x, y, width, height
    );

    drawPurplePanel(
      doc, x, y, height
    );

    // LOGOTIPO OFICIAL ITCC

    doc.image(
      logoPath,
      x + 12,
      y + 10,
      {
        fit: [124, 43],
        align: "center",
        valign: "center"
      }
    );

    // TITULO PRINCIPAL

    doc.fillColor(COLORS.white)
      .font("Helvetica-Bold")
      .fontSize(10)
      .text(
        "BOLETO DE",
        x + 12,
        y + 59,
        { lineBreak: false }
      );

    doc.fontSize(15)
      .text(
        "GRADUACIÓN",
        x + 12,
        y + 72,
        { lineBreak: false }
      );

    doc.fillColor(COLORS.yellow)
      .font("Helvetica-Bold");

    fitText(
      doc,
      "GENERACIÓN " + generation,
      x + 12,
      y + 93,
      126,
      17,
      10,
      7
    );

    // TIPO DE BOLETO

    const isExtra = ticket.ticket_type === "EXTRA";

    doc.roundedRect(
      x + 12,
      y + 115,
      124,
      19,
      5
    ).fill(
      isExtra ? COLORS.white : COLORS.yellow
    );

    doc.fillColor(COLORS.purple)
      .font("Helvetica-Bold")
      .fontSize(9)
      .text(
        isExtra ? "ADICIONAL" : "INCLUIDO",
        x + 12,
        y + 120,
        {
          width: 124,
          align: "center"
        }
      );

    // INFORMACION CENTRAL

    const cx = x + 174;
    const cw = 263;

    doc.fillColor(COLORS.blue)
      .font("Helvetica-Bold");

    fitText(
      doc,
      cleanText(ceremony.event_name),
      cx,
      y + 8,
      cw,
      12,
      10,
      7
    );

    doc.fillColor(COLORS.purple)
      .font("Helvetica-Bold");

    fitText(
      doc,
      studentName,
      cx,
      y + 22,
      cw,
      23,
      12,
      7
    );

    doc.fillColor(COLORS.text)
      .font("Helvetica");

    fitText(
      doc,
      studentDetails,
      cx,
      y + 46,
      cw,
      19,
      8,
      6
    );

    doc.strokeColor(COLORS.yellow)
      .lineWidth(1.2)
      .moveTo(cx, y + 67)
      .lineTo(cx + cw, y + 67)
      .stroke();

    // FECHA Y HORA

    drawInfoBox(
      doc,
      "FECHA",
      date,
      cx,
      y + 73,
      145,
      29
    );

    drawInfoBox(
      doc,
      "HORA",
      time,
      cx + 151,
      y + 73,
      112,
      29
    );

    // SEDE

    doc.fillColor(COLORS.blue)
      .font("Helvetica-Bold")
      .fontSize(6.5)
      .text(
        "SEDE DE LA CEREMONIA",
        cx,
        y + 107,
        { lineBreak: false }
      );

    doc.fillColor(COLORS.purple)
      .font("Helvetica-Bold");

    fitText(
      doc,
      cleanText(ceremony.venue),
      cx,
      y + 116,
      cw,
      12,
      10,
      6
    );

    // AVISO DE SEGURIDAD

    doc.fillColor(COLORS.text)
      .font("Helvetica");

    fitText(
      doc,
      "Boleto intransferible y de un solo uso.",
      cx,
      y + 132,
      cw,
      9,
      7,
      6
    );

    // SEPARADOR DEL CODIGO QR

    doc.save();

    doc.strokeColor("#B6A2D8")
      .lineWidth(0.6)
      .dash(2, { space: 3 })
      .moveTo(x + 445, y + 6)
      .lineTo(x + 445, y + height - 6)
      .stroke();

    doc.restore();

    // PANEL DE ACREDITACION

    const qx = x + 451;

    doc.roundedRect(
      qx,
      y + 5,
      107,
      133,
      6
    ).fill(COLORS.lavender);

    doc.fillColor(COLORS.blue)
      .font("Helvetica-Bold")
      .fontSize(7)
      .text(
        "ACCESO / CÓDIGO QR",
        qx,
        y + 10,
        {
          width: 107,
          align: "center"
        }
      );

    // FONDO BLANCO DEL QR

    doc.roundedRect(
      qx + 7,
      y + 22,
      93,
      93,
      4
    ).fill(COLORS.white);

    doc.image(
      qrImage,
      qx + 9,
      y + 24,
      {
        width: 89,
        height: 89
      }
    );

    // FOLIO ORIGINAL

    doc.fillColor(COLORS.blue)
      .font("Helvetica-Bold")
      .fontSize(6.5)
      .text(
        "FOLIO INDIVIDUAL",
        qx,
        y + 118,
        {
          width: 107,
          align: "center"
        }
      );

    doc.fillColor(COLORS.purple)
      .font("Helvetica-Bold");

    fitText(
      doc,
      ticket.folio,
      qx + 3,
      y + 127,
      101,
      10,
      7.5,
      6,
      "center"
    );

    // LINEA DE RECORTE

    if (
      index % 5 !== 4 &&
      index < tickets.length - 1
    ) {
      doc.save();

      doc.strokeColor("#AAAAAA")
        .lineWidth(0.5)
        .dash(3, { space: 3 })
        .moveTo(x, y + height + 4)
        .lineTo(x + width, y + height + 4)
        .stroke();

      doc.restore();
    }
  }
}

// GENERADOR MASIVO

export async function buildPhysicalTicketsBatchPDF({
  entries,
  verifyBase
}) {
  if (!entries.some(entry => entry.tickets.length)) {
    throw new Error("NO_PHYSICAL_TICKETS");
  }

  return new Promise((resolve, reject) => {

    const doc = new PDFDocument({
      size: "LETTER",
      margin: 0,
      autoFirstPage: false
    });

    const chunks = [];

    doc.on("data", chunk => chunks.push(chunk));
    doc.on("error", reject);

    doc.on("end", () => {
      resolve(Buffer.concat(chunks));
    });

    async function generate() {
      for (const entry of entries) {
        await appendStudentTickets(doc, {
          student: entry.student,
          ceremony: entry.ceremony,
          tickets: entry.tickets,
          verifyBase
        });
      }

      doc.end();
    }

    generate().catch(err => {
      reject(err);
      doc.destroy();
    });
  });
}

// CONSERVAR LA IMPRESION INDIVIDUAL

export async function buildPhysicalTicketsPDF({
  student,
  ceremony,
  tickets,
  verifyBase
}) {
  return buildPhysicalTicketsBatchPDF({
    entries: [
      {
        student,
        ceremony,
        tickets
      }
    ],
    verifyBase
  });
}
