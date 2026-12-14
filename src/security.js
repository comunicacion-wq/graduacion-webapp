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
      SELECT id, username, role, permissions
      FROM users
      WHERE id = $1
        AND active = true
    `, [req.session.user.id]);

    const user = result.rows[0];

    if (
      !user ||
      user.role !== req.session.user.role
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
      permissions: user.permissions || {},
      campuses: campusResult.rows.map(
        row => Number(row.campus_id)
      )
    };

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
