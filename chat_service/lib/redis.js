import Redis from "ioredis";

const REDIS_HOST = process.env.REDIS_HOST || "valkey";
const REDIS_PORT = parseInt(process.env.REDIS_PORT || "6379", 10);
const REDIS_PASSWORD = process.env.REDIS_PASSWORD;

const redisOptions = {
  host: REDIS_HOST,
  port: REDIS_PORT,
  password: REDIS_PASSWORD,
  maxRetriesPerRequest: null, // required by BullMQ
  lazyConnect: true,
};

// Dedicated client for the BullMQ worker that reads from the "message-write" queue.
// realtime_service enqueues jobs here; this worker dequeues and writes to MongoDB.
export const bullClient = new Redis(redisOptions);

bullClient.on("error", (err) => console.error("Redis bullClient error:", err));
