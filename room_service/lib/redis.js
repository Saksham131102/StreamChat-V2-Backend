import Redis from "ioredis";

const REDIS_HOST = process.env.REDIS_HOST || "valkey";
const REDIS_PORT = parseInt(process.env.REDIS_PORT || "6379", 10);
const REDIS_PASSWORD = process.env.REDIS_PASSWORD;

// Single publish-only client — room_service only ever publishes to Valkey,
// never subscribes. Used in closeRoom to notify realtime_service and chat_service.
export const redisPub = new Redis({
  host: REDIS_HOST,
  port: REDIS_PORT,
  password: REDIS_PASSWORD,
  maxRetriesPerRequest: null,
  lazyConnect: true,
});

redisPub.on("error", (err) => console.error("[room] Redis redisPub error:", err));
