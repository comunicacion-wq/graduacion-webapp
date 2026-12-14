import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { fileURLToPath } from "url";

const logoPath = fileURLToPath(
  new URL("./public/images/logo-itcc.png", import.meta.url)
);

function cleanText(value) {

  return String(value ?? "")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[\uFE0F\u200D]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();

}

function fitText(doc, value, x, y, width, height,
  maxSize = 10, minSize = 8, align = "left") {

  const text = String(value || "");

  let size = maxSize;

  while (size >= minSize) {

    doc.fontSize(size);

    if (
      doc.heightOfString(text, {
        width,
        lineGap: 1
      }) <= height
    ) {

      doc.text(text, x, y, {
        width,
        height,
        align,
        lineGap: 1
      });

      return;

    }

    size -= 0.5;

  }

  throw new Error("PHYSICAL_TICKET_TEXT_TOO_LONG");

}

export async function buildPhysicalTicketsPDF({
  student,
  ceremony,
  tickets,
  verifyBase
}) {

  const date = new Intl.DateTimeFormat("es-MX", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC"
  }).format(
    new Date(`${ceremony.event_date}T12:00:00Z`)
  );

  const [hour, minute] =
    ceremony.event_time.split(":").map(Number);

  const time =
    `${hour % 12 || 12}:` +
    `${String(minute).padStart(2, "0")} ` +
    `${hour >= 12 ? "P.M." : "A.M."}`;

  const generation = cleanText(
    ceremony.generation_label
  ).replace(/^generaci[oó]n\s*/i, "");

  const qrImages = await Promise.all(

    tickets.map(ticket =>

      QRCode.toBuffer(
        verifyBase + ticket.secure_token,
        {
          width: 600,
          margin: 4,
          errorCorrectionLevel: "M"
        }
      )

    )

  );

  const information = [

    cleanText(student.campus_name),

    `Fecha: ${date} | Hora: ${time}`,

    `Sede: ${cleanText(ceremony.venue)}`

  ];

  if (ceremony.address_line) {

    information.push(
      "Dirección: " +
      cleanText(ceremony.address_line)
    );

  }

  if (ceremony.student_name_mode === "FULL") {

    information.push(
      "Alumno: " + cleanText(student.full_name)
    );

  }

  if (ceremony.student_name_mode === "FIRST") {

    information.push(
      "Alumno: " +
      cleanText(student.full_name).split(/\s+/)[0]
    );

  }

  if (ceremony.show_phone && student.phone_e164) {

    information.push(
      "Teléfono: " + cleanText(student.phone_e164)
    );

  }

  if (ceremony.recommendation) {

    information.push(
      cleanText(ceremony.recommendation)
    );

  }

  information.push(
    "Boleto intransferible y de un solo uso."
  );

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

    try {

      tickets.forEach((ticket, index) => {

        if (index % 5 === 0) {
          doc.addPage();
        }

        const x = 24;
        const y = 22 + (index % 5) * 151;

        const width = 564;
        const height = 143;

        // Fondo del boleto

        doc.rect(x, y, width, height)
          .fillAndStroke("#FFFFFF", "#D8CCE6");

        // Seccion institucional

        doc.rect(x, y, 112, height)
          .fill("#35106B");

        doc.image(logoPath, x + 9, y + 10, {

          fit: [94, 40],
          align: "center",
          valign: "center"

        });

        doc.fillColor("#FFFFFF")
          .font("Helvetica-Bold");

        fitText(
          doc,
          "BOLETO DE\nGRADUACIÓN",
          x + 6, y + 56,
          100, 29, 11, 9, "center"
        );

        doc.fillColor("#FFC400");

        fitText(
          doc,
          "GENERACIÓN " + generation,
          x + 6, y + 86,
          100, 27, 10, 8, "center"
        );

        // Tipo de boleto

        doc.roundedRect(
          x + 12, y + 117, 88, 18, 5
        ).fill("#FFC400");

        doc.fillColor("#35106B")
          .font("Helvetica-Bold")
          .fontSize(9)
          .text(
            ticket.ticket_type === "EXTRA"
              ? "ADICIONAL"
              : "INCLUIDO",
            x + 12,
            y + 122,
            {
              width: 88,
              align: "center"
            }
          );

        // Informacion de la ceremonia

        doc.fillColor("#35106B")
          .font("Helvetica-Bold");

        fitText(
          doc,
          cleanText(ceremony.event_name),
          x + 124, y + 8,
          320, 25, 12, 9
        );

        doc.fillColor("#23163B")
          .font("Helvetica");

        fitText(
          doc,
          information.join("\n"),
          x + 124, y + 36,
          320, 99, 10, 8
        );

        // QR individual

        doc.image(
          qrImages[index],
          x + 461,
          y + 7,
          {
            width: 94,
            height: 94
          }
        );

        doc.fillColor("#35106B")
          .font("Helvetica-Bold")
          .fontSize(8)
          .text(
            "FOLIO INDIVIDUAL",
            x + 453,
            y + 103,
            {
              width: 110,
              align: "center"
            }
          );

        fitText(
          doc,
          ticket.folio,
          x + 453, y + 116,
          110, 20, 8, 7.5, "center"
        );

        // Guia de corte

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

      });

      doc.end();

    } catch (err) {

      reject(err);
      doc.destroy();

    }

  });

}
