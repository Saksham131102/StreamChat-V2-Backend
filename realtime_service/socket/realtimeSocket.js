import { Queue } from "bullmq";
import { ObjectId } from "bson";
import { bullClient } from "../lib/redis.js";

// This queue is shared with chat_service — realtime_service ENQUEUES,
// chat_service's messageWorker.js DEQUEUES and writes to MongoDB.
const messageWriteQueue = new Queue("message-write", {
  connection: bullClient,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: "exponential",
      delay: 1000,
    },
    removeOnComplete: 100, // keep last 100 completed jobs for inspection
    removeOnFail: 200,
  },
});

/**
 * Register all Socket.IO event handlers on the server instance.
 * @param {import("socket.io").Server} io
 */
export const registerRealtimeSocket = (io) => {
  io.on("connection", (socket) => {
    const userId   = socket.handshake.auth?.userId;
    const username = socket.handshake.auth?.username;

    console.log(`[Socket] Connected: socketId=${socket.id}, userId=${userId}`);

    // ── join_room ──────────────────────────────────────────────────────────────
    socket.on("join_room", ({ roomId }) => {
      if (!roomId) return;
      socket.join(roomId);
      console.log(`[Socket] userId=${userId} joined room=${roomId}`);
      // Notify other participants in the room
      socket.to(roomId).emit("user_joined", { userId, username });
    });

    // ── send_message ───────────────────────────────────────────────────────────
    socket.on("send_message", async ({ roomId, message }) => {
      if (!roomId || !message?.trim()) return;
      if (!userId || !username) {
        socket.emit("error", { message: "Unauthorized" });
        return;
      }

      // Generate a stable ObjectId — stays consistent between broadcast and DB write
      const messageObj = {
        _id: new ObjectId().toString(),
        roomId,
        userId,
        username,
        message: message.trim(),
        timestamp: new Date().toISOString(),
      };

      // 1. Instantly broadcast to everyone in the room (<2ms, no DB wait)
      io.to(roomId).emit("new_message", messageObj);

      // 2. Enqueue for async MongoDB write in chat_service worker
      try {
        await messageWriteQueue.add("write-message", messageObj, {
          jobId: messageObj._id, // idempotency: same message never written twice
        });
      } catch (err) {
        console.error("[Socket] Failed to enqueue message:", err.message);
        // Broadcast already happened — don't surface this to the client
      }
    });

    // ── media_sync ─────────────────────────────────────────────────────────────
    // Pure in-memory fan-out: play/pause/seek events never need a DB write
    socket.on("media_sync", (payload) => {
      if (!payload?.roomId) return;
      // Broadcast to all other participants in the room (not back to sender)
      socket.to(payload.roomId).emit("media_sync", {
        ...payload,
        senderId: userId,
      });
    });

    // ── request_media_sync ─────────────────────────────────────────────────────
    socket.on("request_media_sync", ({ roomId }) => {
      if (!roomId) return;
      // Ask host / existing participants to send their current playback state
      socket.to(roomId).emit("request_media_sync", {
        requesterSocketId: socket.id,
        requesterUserId: userId,
      });
    });

    // ── leave_room ─────────────────────────────────────────────────────────────
    socket.on("leave_room", ({ roomId }) => {
      if (!roomId) return;
      socket.leave(roomId);
      console.log(`[Socket] userId=${userId} left room=${roomId}`);
      // Notify other participants in the room
      socket.to(roomId).emit("user_left", { userId, username });
    });

    // ── disconnecting ──────────────────────────────────────────────────────────
    // Fires before rooms are left — still has access to socket.rooms
    socket.on("disconnecting", () => {
      for (const roomId of socket.rooms) {
        if (roomId !== socket.id) {
          socket.to(roomId).emit("user_left", { userId, username });
        }
      }
    });

    // ── disconnect ─────────────────────────────────────────────────────────────
    socket.on("disconnect", (reason) => {
      console.log(`[Socket] Disconnected: socketId=${socket.id}, reason=${reason}`);
    });
  });
};
