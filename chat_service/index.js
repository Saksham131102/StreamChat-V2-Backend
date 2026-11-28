import express from "express";
import dotenv from "dotenv";
import Redis from "ioredis";

import chatRoute from "./routes/chat.route.js";
import { connectMongoDB } from "./lib/mongodb.js";
import { startMessageWorker } from "./workers/messageWorker.js";
import { deleteRoomMessages } from "./controller/chat.controller.js";

dotenv.config();

const PORT = process.env.PORT || 3001;

// Pure REST + BullMQ worker + Valkey subscriber. No Socket.IO. No Redis adapter.
const app = express();
app.use(express.json());
app.use("/", chatRoute);

// Separate ioredis client for subscribing to room lifecycle events.
// chat_service needs to know when a room is closed so it can delete its messages.
const chatEventSub = new Redis({
  host: process.env.REDIS_HOST || "valkey",
  port: parseInt(process.env.REDIS_PORT || "6379", 10),
  password: process.env.REDIS_PASSWORD,
  maxRetriesPerRequest: null,
  lazyConnect: true,
});
chatEventSub.on("error", (err) => console.error("[chat] chatEventSub error:", err));

const bootstrap = async () => {
  try {
    // 1. Connect to MongoDB
    await connectMongoDB();

    // 2. Connect Valkey subscriber
    await chatEventSub.connect();

    // 3. Subscribe to room deletion events published by room_service.
    //    When a host closes a room, room_service publishes here.
    //    chat_service reacts by deleting the room's messages from MongoDB.
    chatEventSub.on("message", (channel, message) => {
      if (channel !== "realtime:chat:delete") return;
      try {
        const parsed = JSON.parse(message);
        if (parsed?.roomId) {
          console.log(`[chat] Received realtime:chat:delete for roomId=${parsed.roomId}`);
          deleteRoomMessages(parsed.roomId);
        }
      } catch (err) {
        console.error("[chat] Failed to handle realtime:chat:delete:", err.message);
      }
    });
    await chatEventSub.subscribe("realtime:chat:delete");
    console.log("[chat] Subscribed to realtime:chat:delete");

    // 4. Start BullMQ worker — drains the "message-write" queue that
    //    realtime_service enqueues into, and persists messages to MongoDB.
    startMessageWorker();

    // 5. Start HTTP server
    app.listen(PORT, () => {
      console.log(`chat_service started: ${PORT}`);
    });
  } catch (error) {
    console.error("chat_service bootstrap failed:", error.message);
    process.exit(1);
  }
};

bootstrap();