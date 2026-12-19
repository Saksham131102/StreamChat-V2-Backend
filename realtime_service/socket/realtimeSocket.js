import { Queue } from "bullmq";
import { ObjectId } from "bson";
import { bullClient, pubClient } from "../lib/redis.js";

const ROOM_PLAYBACK_TTL_SEC = 24 * 60 * 60; // 24 hours
const MAX_HOST_ONE_WAY_COMP_MS = 500;       // clamp uplink backdate against spoofing/outliers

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
        reactions: [],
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

    // ── react_message (WhatsApp-style: 1 reaction per user per message) ───────
    socket.on("react_message", async ({ roomId, messageId, emoji, action } = {}) => {
      if (!roomId || !messageId || typeof emoji !== "string") return;
      if (!userId || !username) {
        socket.emit("error", { message: "Unauthorized" });
        return;
      }
      if (!socket.rooms.has(roomId)) return;
      if (!ObjectId.isValid(messageId)) return;

      const trimmedEmoji = emoji.trim();
      if (!trimmedEmoji || trimmedEmoji.length > 16) return;
      const normalizedAction = action === "remove" ? "remove" : "add";

      const reactionEvent = {
        roomId,
        messageId,
        emoji: trimmedEmoji,
        userId,
        username,
        action: normalizedAction,
      };

      // 1. Instantly broadcast to everyone in the room (<2ms, no DB wait)
      io.to(roomId).emit("message_reaction", reactionEvent);

      // 2. Enqueue for async MongoDB persistence in chat_service worker
      try {
        await messageWriteQueue.add("react-message", reactionEvent);
      } catch (err) {
        console.error("[Socket] Failed to enqueue message reaction:", err.message);
      }
    });

    // ── clock:ping / clock:pong (Cristian's algorithm clock sync) ──────────────
    // Pure in-memory sub-millisecond reply (zero DB / Valkey calls) so every client
    // can lock a monotonic offset to the authoritative server clock.
    socket.on("clock:ping", (payload = {}) => {
      const { clientTs, lastRttMs } = payload;
      if (typeof clientTs !== "number" || !Number.isFinite(clientTs)) return;

      if (typeof lastRttMs === "number" && Number.isFinite(lastRttMs) && lastRttMs > 0) {
        socket.data.rttMs = Math.min(2000, lastRttMs);
      }

      socket.emit("clock:pong", {
        clientTs,
        serverTs: Date.now(),
      });
    });

    // ── media_sync ─────────────────────────────────────────────────────────────
    // Stamp an authoritative server anchor timestamp (backdated by the host's
    // measured one-way uplink delay when playing) so viewers project exact live
    // playback position instead of seeking to a stale currentTime.
    socket.on("media_sync", (payload) => {
      if (!payload?.roomId || typeof payload.currentTime !== "number" || !Number.isFinite(payload.currentTime)) {
        return;
      }

      const now = Date.now();
      const paused =
        payload.type === "pause"
          ? true
          : payload.type === "play"
            ? false
            : Boolean(payload.paused);
      const playbackRate =
        typeof payload.playbackRate === "number" && Number.isFinite(payload.playbackRate) && payload.playbackRate > 0
          ? payload.playbackRate
          : 1;

      const measuredHostRtt =
        typeof payload.hostRttMs === "number" && Number.isFinite(payload.hostRttMs) && payload.hostRttMs > 0
          ? payload.hostRttMs
          : typeof socket.data.rttMs === "number"
            ? socket.data.rttMs
            : 0;
      const hostOneWayMs = Math.min(MAX_HOST_ONE_WAY_COMP_MS, Math.max(0, measuredHostRtt / 2));
      const anchorServerTs = paused ? now : now - Math.round(hostOneWayMs);

      const syncedPayload = {
        ...payload,
        currentTime: Math.max(0, payload.currentTime),
        anchorTime: Math.max(0, payload.currentTime),
        anchorServerTs,
        serverTs: now,
        paused,
        playbackRate,
        senderId: userId,
      };

      // Broadcast to all other participants in the room (not back to sender)
      socket.to(payload.roomId).emit("media_sync", syncedPayload);

      // Cache latest playback anchor in Valkey so late joiners sync in 1 hop
      // across any realtime_service replica (non-blocking).
      pubClient
        .set(
          `room:playback:${payload.roomId}`,
          JSON.stringify(syncedPayload),
          "EX",
          ROOM_PLAYBACK_TTL_SEC
        )
        .catch((err) => {
          console.error("[Socket] Failed to cache room playback anchor:", err.message);
        });
    });

    // ── request_media_sync ─────────────────────────────────────────────────────
    socket.on("request_media_sync", async ({ roomId } = {}) => {
      if (!roomId) return;

      // Fast path: serve cached authoritative anchor directly from Valkey
      try {
        const cached = await pubClient.get(`room:playback:${roomId}`);
        if (cached) {
          const anchor = JSON.parse(cached);
          socket.emit("media_sync", {
            ...anchor,
            type: "sync",
          });
          return;
        }
      } catch (err) {
        console.error("[Socket] Failed to read cached playback anchor:", err.message);
      }

      // Fallback: ask host / existing participants if no anchor cached yet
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
