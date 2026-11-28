import express from "express";

const router = express.Router();

/**
 * GET /healthz
 * Docker + Nginx healthcheck endpoint. Returns 200 as soon as the process is up.
 * No auth required (bypassed in nginx.conf).
 */
router.get("/healthz", (_req, res) => {
  res.status(200).json({ status: "ok", service: "realtime_service" });
});

export default router;
