/**
 * Security headers for an API that only ever answers with data: a browser may
 * not load, frame or sniff any of it. `Cross-Origin-Resource-Policy` does not
 * affect the frontend, which reads the API through CORS.
 *
 * Mount it before the routes, so streams have the headers when they flush.
 */
const API_POLICY = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/** Routes whose answers describe one account and must not be stored. */
const ACCOUNT_ROUTE = /^\/api\/(accounts\/?$|(account|payments|stream\/account|registry\/builders)\/[^/])/i;

/** @type {import("express").RequestHandler} */
export function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Content-Security-Policy", API_POLICY);
  if (ACCOUNT_ROUTE.test(req.path)) res.setHeader("Cache-Control", "no-store");
  next();
}
