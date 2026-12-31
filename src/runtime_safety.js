// ITCC 3.6: Express 4 does not forward rejected promise handlers on its own.
export function guardAsyncRoutes(app) {
  const wrap = handler => {
    if (Array.isArray(handler)) return handler.map(wrap);
    if (typeof handler !== "function" || handler.length === 4) return handler;
    return function guarded(req, res, next) {
      try {
        const value = handler.call(this, req, res, next);
        if (value && typeof value.then === "function") Promise.resolve(value).catch(next);
      } catch (error) {
        next(error);
      }
    };
  };
  for (const method of ["get", "post", "put", "patch", "delete", "options", "head", "all"]) {
    const original = app[method];
    if (typeof original !== "function") continue;
    app[method] = function guardedRegistration(path, ...handlers) {
      if (!handlers.length) return original.call(this, path); // app.get("setting")
      return original.call(this, path, ...handlers.map(wrap));
    };
  }
  return app;
}

export function reportServerError(error, req) {
  // Avoid exposing request bodies, URL tokens, database details or student data.
  console.error("ITCC operación fallida", {
    method: req?.method,
    route: typeof req?.route?.path === "string" ? req.route.path : "middleware",
    code: error?.code || error?.name || "ERROR",
    constraint: error?.constraint,
    stack: typeof error?.stack === "string" ? error.stack.split("\n").slice(1, 5).join("\n") : undefined
  });
}

export function respondServerError(error, req, res, next) {
  reportServerError(error, req);
  if (res.headersSent) return next(error);
  const status = Number(error?.status || error?.statusCode);
  const code = status >= 400 && status < 500 && Number.isInteger(status) ? status : 500;
  const message = code >= 500 ?
    "No fue posible confirmar esta operación. Verifica su estado antes de volver a intentarla." :
    "No se pudo procesar la solicitud. Revisa los datos o vuelve a abrir el formulario.";
  res.set("Cache-Control", "no-store");
  return res.status(code).type("text/plain").send(message);
}
