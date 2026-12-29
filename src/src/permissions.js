// ==========================================
// CATALOGO GENERAL DE PERMISOS ITCC
// ==========================================

export const PERMISSION_GROUPS = [

  {
    title: "Dashboard",
    permissions: {
      view_dashboard: "Consultar dashboard",
      view_financial_indicators: "Consultar indicadores financieros",
      view_graduation_statistics: "Consultar estadisticas de graduacion"
    }
  },

  {
    title: "Control escolar",
    permissions: {
      view_students: "Consultar alumnos",
      create_students: "Registrar alumnos",
      edit_students: "Editar alumnos existentes (solo Administración)",
      import_students: "Importar alumnos desde Excel",
      assign_packages: "Asignar paquete inicial (cambiar: solo Administración)",
      activate_billing: "Activar cobranza (desactivar: solo Administración)",
      deactivate_students: "Dar de baja alumnos (solo Administración)",
      manage_refunds: "Gestionar devoluciones (solo Administración)"
    }
  },

  {
    title: "Finanzas",
    permissions: {
      view_finances: "Consultar finanzas",
      view_payments: "Consultar pagos",
      create_payments: "Registrar pagos",
      cancel_payments: "Cancelar pagos (solo Administración)",
      download_receipts: "Descargar recibos de pago",
      view_payment_history: "Consultar historial de pagos",
      download_payment_history: "Descargar historial de pagos",
      download_settlement: "Descargar comprobantes de liquidacion",
      create_extra_tickets: "Registrar venta de boletos extra",
      cancel_extra_tickets: "Cancelar venta de boletos extra (solo Administración)"
    }
  },

  {
    title: "Adeudos y cobranza",
    permissions: {
      view_arrears: "Consultar adeudos",
      send_collection: "Enviar cobranza individual",
      send_bulk_collection: "Enviar cobranza masiva",
      export_arrears: "Exportar reporte de adeudos"
    }
  },

  {
    title: "Gastos",
    permissions: {
      view_expenses: "Consultar gastos",
      create_expenses: "Registrar gastos",
      edit_expenses: "Editar gastos",
      cancel_expenses: "Cancelar gastos",
      export_expenses: "Exportar gastos"
    }
  },

  {
    title: "Proveedores",
    permissions: {
      view_providers: "Consultar proveedores",
      create_providers: "Registrar proveedores",
      edit_providers: "Editar proveedores",
      deactivate_providers: "Desactivar proveedores"
    }
  },

  {
    title: "Reportes",
    permissions: {
      view_reports: "Consultar reportes generales",
      view_financial_reports: "Consultar reportes financieros",
      export_reports_pdf: "Descargar reportes PDF",
      export_reports_excel: "Descargar reportes Excel"
    }
  },

  {
    title: "Reporte de paquetes",
    permissions: {
      view_package_reports: "Consultar reporte de paquetes",
      view_package_amounts: "Consultar importes de paquetes",
      export_package_reports: "Exportar reporte de paquetes",
      export_photo_reports: "Exportar reporte para fotoestudio"
    }
  },

  {
    title: "Entrega de boletos",
    permissions: {
      view_tickets: "Consultar boletos",
      print_tickets: "Imprimir boletos individuales",
      print_bulk_tickets: "Imprimir boletos masivamente",
      reprint_tickets: "Autorizar reimpresiones",
      deliver_tickets: "Registrar entrega de boletos",
      edit_ticket_deliveries: "Corregir entregas de boletos",
      send_digital_tickets: "Enviar ligas digitales por WhatsApp",
      view_ticket_delivery_reports: "Consultar reporte de entregas",
      export_ticket_delivery_reports: "Exportar reporte de entregas"
    }
  },

  {
    title: "Control de acceso",
    permissions: {
      view_access_control: "Consultar panel de acreditacion",
      scan_tickets: "Escanear y acreditar boletos",
      manage_ticket_operators: "Administrar operadores de acceso"
    }
  },

  {
    title: "Solicitudes",
    permissions: {
      view_requests: "Consultar solicitudes",
      create_requests: "Crear solicitudes",
      approve_requests: "Autorizar solicitudes",
      reject_requests: "Rechazar solicitudes"
    }
  },

  {
    title: "Auditoria",
    permissions: {
      view_audit: "Consultar auditoria",
      export_audit: "Exportar registros de auditoria"
    }
  },

  {
    title: "Ajustes",
    permissions: {
      view_settings: "Consultar ajustes",
      manage_catalogs: "Modificar catalogos",
      manage_graduation_settings: "Configurar ceremonias de graduacion",
      manage_package_prices: "Configurar precios de paquetes",
      manage_ticket_publication: "Activar o desactivar boletos digitales",
      manage_whatsapp_templates: "Editar mensajes de WhatsApp",
      manage_users: "Administrar usuarios",
      manage_permissions: "Asignar permisos a usuarios",
      manage_maintenance: "Ejecutar mantenimiento del sistema"
    }
  }

];

// ==========================================
// LISTADO GENERAL DE CLAVES
// ==========================================

export const PERMISSION_KEYS =
  PERMISSION_GROUPS.flatMap(
    group => Object.keys(group.permissions)
  );

// ==========================================
// PROCESAR PERMISOS DEL FORMULARIO
// ==========================================

export function parsePermissions(body = {}) {

  const permissions = {};

  for (const key of PERMISSION_KEYS) {

    permissions[key] =
      body[key] === "on" ||
      body[key] === "true" ||
      body[key] === "1" ||
      body[key] === true;

  }

  return permissions;

}
