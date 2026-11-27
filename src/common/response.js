/** Standard envelope: { success, data, error, requestId } (SRS §7.3). */
export function ok(res, data, status = 200) {
  return res.status(status).json({ success: true, data, error: null, requestId: res.locals.requestId });
}

export function fail(res, status, code, message, details) {
  return res.status(status).json({
    success: false,
    data: null,
    error: { code, message, ...(details ? { details } : {}) },
    requestId: res.locals.requestId,
  });
}
