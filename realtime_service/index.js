import "dotenv/config";
import { createServer } from "http";
import express from "express";
import { Server } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";

import healthRoute from "./routes/health.route.js";
import { pubClient, subClient, eventSub, bullClient } from "./lib/redis.js";
import { registerRealtimeSocket } from "./socket/realtimeSocket.js";

const PORT = process.env.PORT || 3004;

const app = express();
app.use(express.json());
app.use("/", healthRoute);

const httpServer = createServer(app);

const io = new Server(httpServer, {
  // Path must align with the Nginx /realtime/ location rewrite
  path: "/socket.io",
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
});

const connectIfNeeded = (client) =>
  client.status === "wait" ? client.connect() : Promise.resolve();

const bootstrap = async () => {
  try {
    // 1. Connect Valkey clients (bullClient may already be connecting via BullMQ Queue)
    await Promise.all([
      connectIfNeeded(pubClient),
      connectIfNeeded(subClient),
      connectIfNeeded(eventSub),
      connectIfNeeded(bullClient),
    ]);
    console.log("[realtime] Valkey connected");

    // 2. Attach Socket.IO Redis adapter for multi-instance fan-out
    //    When io.to(roomId).emit() is called, the adapter publishes to Valkey
    //    so all other realtime_service replicas also broadcast to their clients.
    io.adapter(createAdapter(pubClient, subClient));
    console.log("[realtime] Socket.IO Redis adapter attached");

    // 3. Subscribe to room lifecycle events published by room_service.
    //    room_service publishes here when the host calls closeRoom.
    //    realtime_service reacts by broadcasting "room_closed" to all sockets
    //    in that room and removing them from the Socket.IO room.
    eventSub.on("message", (channel, message) => {
      if (channel !== "realtime:room:events") return;
      try {
        const parsed = JSON.parse(message);
        if (!parsed) return;
        const { event, roomId } = parsed;

        if (event === "room_closed") {
          console.log(`[realtime] room_closed received for roomId=${roomId}`);
          // Use io.local because every replica already received this Valkey Pub/Sub event;
          // emitting locally avoids N x N duplicate broadcasts across the Redis adapter.
          io.local.to(roomId).emit("room_closed", {
            roomId,
            message: "Watch party has been closed by the host",
          });
          io.local.in(roomId).socketsLeave(roomId);
          // Clean up cached playback anchor for the closed room
          pubClient.del(`room:playback:${roomId}`).catch((err) => {
            console.error("[realtime] Failed to delete room playback anchor:", err.message);
          });
        } else if (event === "room_video_changed") {
          const { youtube_video_id, youtube_title } = parsed;
          console.log(
            `[realtime] room_video_changed received for roomId=${roomId}, youtube_video_id=${youtube_video_id}`
          );
          // Clear stale playback anchor from the previous video before notifying room members
          pubClient.del(`room:playback:${roomId}`).catch((err) => {
            console.error("[realtime] Failed to reset room playback anchor:", err.message);
          });
          io.local.to(roomId).emit("room_video_changed", {
            roomId,
            youtube_video_id,
            youtube_title: youtube_title || "",
          });
        }
      } catch (err) {
        console.error("[realtime] Failed to handle realtime:room:events message:", err.message);
      }
    });
    await eventSub.subscribe("realtime:room:events");
    console.log("[realtime] Subscribed to realtime:room:events");

    // 4. Register all Socket.IO event handlers
    registerRealtimeSocket(io);

    // 5. Start HTTP server
    httpServer.listen(PORT, () => {
      console.log(`[realtime] realtime_service started on port ${PORT}`);
    });
  } catch (error) {
    console.error("[realtime] bootstrap failed:", error.message);
    process.exit(1);
  }
};

bootstrap();

// Graceful shutdown — close Valkey connections before exiting
const shutdown = async () => {
  console.log("[realtime] Shutting down gracefully...");
  await Promise.all([
    pubClient.quit(),
    subClient.quit(),
    eventSub.quit(),
    bullClient.quit(),
  ]);
  httpServer.close(() => {
    console.log("[realtime] HTTP server closed");
    process.exit(0);
  });
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
