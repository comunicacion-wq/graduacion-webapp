import { q } from "./db.js";

// ==========================================
// VALIDAR SESION Y ACTUALIZAR AUTORIZACIONES
// ==========================================

export async function requireAuth(req, res, next) {

  if (!req.session.user) {

    return res.redirect(
      "/login?next=" +
      encodeURIComponent(req.originalUrl)
    );

  }

  try {

    const result = await q(`
      SELECT id, username, role, permissions, staff_full_name, staff_title, must_change_password, auth_version
      FROM users
      WHERE id = $1
        AND active = true
    `, [req.session.user.id]);

    const user = result.rows[0];

    if (
      !user ||
      user.role !== req.session.user.role ||
      Number(user.auth_version) !== Number(req.session.user.auth_version || 0)
    ) {

      req.session.user = null;

      return res.redirect("/login");

    }

    const campusResult = await q(`
      SELECT campus_id
      FROM user_campuses
      WHERE user_id = $1
    `, [user.id]);

    req.session.user = {
      ...req.session.user,
      id: user.id,
      username: user.username,
      role: user.role,
      permissions: user.role==="CAJERO"?{...user.permissions,edit_students:false,cancel_payments:false,cancel_extra_tickets:false,deactivate_students:false}:user.permissions || {},
      staff_full_name: user.staff_full_name,
      staff_title: user.staff_title,
      must_change_password: user.must_change_password === true,
      auth_version: Number(user.auth_version),
      campuses: campusResult.rows.map(
        row => Number(row.campus_id)
      )
    };

    res.locals.user = req.session.user;

    // El cambio de contraseña y la salida no necesitan caja abierta.
    const accountRoute = req.path.replace(/\/+$/, "") || "/";
    const passwordRoute = accountRoute === "/account/password" && ["GET","HEAD","POST"].includes(req.method);
    const logoutRoute = accountRoute === "/logout" && ["GET","HEAD"].includes(req.method);
    if (passwordRoute || logoutRoute) return next();
    if (user.must_change_password === true && ["ADMIN","CAJERO","PROVEEDOR"].includes(user.role)) {
      if (["GET","HEAD"].includes(req.method)) return res.redirect("/account/password");
      return res.status(409).send("Cambia tu contraseña temporal antes de operar.");
    }

    // Una cuenta de cobranza necesita una caja abierta expresamente.
    // Excepciones: abrir caja, consultar sus cortes/comprobantes y cerrar sesión.
    const financeCashier = user.role === "CAJERO" && user.permissions?.create_payments === true;
    if (financeCashier) {
      const route = req.path.replace(/\/+$/, "") || "/";
      const readOnly = req.method === "GET" || req.method === "HEAD";
      const exempt = (readOnly && (
        route === "/finance/promotions" || route === "/logout" || route === "/cash/open" || route === "/cash" ||
        /^\/cash\/\d+(?:\/pdf|\/evidence\/\d+)?$/.test(route) ||
        /^\/finance\/(?:extra-)?receipts\/\d+(?:\.pdf)?$/.test(route)
      )) || (req.method === "POST" && (route === "/cash/open" || /^\/finance\/receipt-share\/(?:PG|BE)\/\d+$/.test(route)));
      if (!exempt) {
        const box = await q(
          "SELECT id FROM itcc_cash_boxes WHERE owner_user_id=$1 AND campus_id=ANY($2::int[]) AND closed_at IS NULL AND manual_opened_at IS NOT NULL LIMIT 1",
          [user.id, req.session.user.campuses]
        );
        if (!box.rows.length) {
          if (readOnly) return res.redirect("/cash/open");
          return res.status(409).send("Abre caja antes de realizar esta operación. Vuelve a iniciar desde Mi caja.");
        }
      }
    }
    return next();

  } catch (err) {

    console.error("Error al validar sesion:", err);

    return res.status(500).send(
      "No fue posible verificar la sesion."
    );

  }

}

// ==========================================
// VALIDAR ROLES
// ==========================================

export function requireRole(...roles) {

  return (req, res, next) => {

    const u = req.session.user;

    if (!u) {
      return res.redirect("/login");
    }

    if (!roles.includes(u.role)) {

      return res.status(403).send(
        "No autorizado"
      );

    }

    return next();

  };

}

// ==========================================
// CONSULTAR PERMISO INDIVIDUAL
// ==========================================

export function hasPermission(user, permission) {

  if (!user) return false;

  if (user.role === "ADMIN") return true;
  if(user.role==="CAJERO"&&["edit_students","cancel_payments","cancel_extra_tickets","deactivate_students"].includes(permission))return false;

  return user.permissions?.[permission] === true;

}

// ==========================================
// EXIGIR PERMISO INDIVIDUAL
// ==========================================

export function requirePermission(permission) {

  return (req, res, next) => {

    const user = req.session.user;

    if (!user) {
      return res.redirect("/login");
    }

    if (!hasPermission(user, permission)) {

      return res.status(403).send(
        "No tienes autorizacion para realizar esta accion."
      );

    }

    return next();

  };

}

// ==========================================
// VALIDAR CAMPUS AUTORIZADO
// ==========================================

export async function restrictCampus(req, res, next) {

  const u = req.session.user;

  if (!u) {
    return res.redirect("/login");
  }

  if (u.role === "ADMIN") return next();

  const campusId = Number(
    req.query?.campus_id ||
    req.body?.campus_id ||
    req.params?.campus_id ||
    0
  );

  if (!campusId) return next();

  const allowed = (u.campuses || [])
    .map(Number)
    .includes(campusId);

  if (!allowed) {

    return res.status(403).send(
      "Campus no autorizado"
    );

  }

  return next();

}

// Scope by the student stored in the database, not a user-supplied campus.
export async function requireStudentCampus(req, res, next) {
  const user = req.session.user;
  if (!user) return res.status(401).send("Sesion requerida");
  if (user.role === "ADMIN") return next();
  if (user.role !== "CAJERO") return res.status(403).send("No autorizado");
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) return res.status(400).send("Alumno invalido");
  try {
    const result = await q("SELECT id FROM students WHERE id=$1 AND campus_id = ANY($2::int[])", [id, (user.campuses || []).map(Number)]);
    if (!result.rows.length) return res.status(403).send("Alumno o campus no autorizado");
    return next();
  } catch (error) {
    console.error("Error verificando campus", error);
    return res.status(500).send("No fue posible verificar el campus");
  }
}
