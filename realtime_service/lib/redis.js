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

// Two separate clients required by @socket.io/redis-adapter (pub + sub)
// These enable multi-instance fan-out so all realtime_service replicas
// broadcast to every connected socket, even across containers.
export const pubClient = new Redis(redisOptions);
export const subClient = pubClient.duplicate();

// Dedicated client for publishing Valkey Pub/Sub events to domain services
// (e.g. realtime:room:events subscription handled in index.js bootstrap)
export const eventSub = new Redis(redisOptions);

// Dedicated client for BullMQ — realtime_service ENQUEUES, chat_service worker DEQUEUES
export const bullClient = new Redis(redisOptions);

pubClient.on("error", (err) => console.error("[realtime] Redis pubClient error:", err));
subClient.on("error", (err) => console.error("[realtime] Redis subClient error:", err));
eventSub.on("error", (err) => console.error("[realtime] Redis eventSub error:", err));
bullClient.on("error", (err) => console.error("[realtime] Redis bullClient error:", err));
