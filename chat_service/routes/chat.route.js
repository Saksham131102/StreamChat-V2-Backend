import express from "express";
import healthRoute from "./health.route.js";
import { fetchAllMessagesController } from "../controller/chat.controller.js";

const router = express.Router();

router.use("/healthz", healthRoute);

router.get("/", (req, res) => {
  res.status(200).json({
    status: "ok",
    message: "chat_service is live"
  });
});

// Fetch paginated messages for a room — used by the frontend on room join
router.get("/:roomId", fetchAllMessagesController);

// DELETE /:roomId has been removed — room_service now publishes to
// "realtime:chat:delete" Valkey channel instead of calling this HTTP endpoint.
// chat_service subscribes to that channel in index.js and deletes messages internally.

export default router;