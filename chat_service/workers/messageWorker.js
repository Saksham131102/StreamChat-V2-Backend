import { Worker } from "bullmq";
import mongoose from "mongoose";
import { bullClient } from "../lib/redis.js";
import Message from "../model/message.model.js";

export const startMessageWorker = () => {
  const worker = new Worker(
    "message-write",
    async (job) => {
      if (job.name === "react-message") {
        const { messageId, roomId, emoji, userId, username, action } = job.data;
        if (!mongoose.Types.ObjectId.isValid(messageId)) return;

        const objectId = new mongoose.Types.ObjectId(messageId);
        let result;

        if (action === "remove") {
          result = await Message.updateOne(
            { _id: objectId, roomId },
            { $pull: { reactions: { userId, emoji } } }
          );
        } else {
          // WhatsApp-style: 1 reaction per user per message (atomic & idempotent)
          result = await Message.updateOne(
            { _id: objectId, roomId },
            [
              {
                $set: {
                  reactions: {
                    $concatArrays: [
                      {
                        $filter: {
                          input: { $ifNull: ["$reactions", []] },
                          as: "r",
                          cond: { $ne: ["$$r.userId", userId] },
                        },
                      },
                      [{ emoji, userId, username }],
                    ],
                  },
                },
              },
            ],
            { updatePipeline: true }
          );
        }

        // Write-behind race guard: if reaction ran before write-message inserted the doc,
        // throw so BullMQ retries with exponential backoff once the message exists.
        if (result.matchedCount === 0) {
          throw new Error(`Message ${messageId} not yet persisted for reaction (${action})`);
        }

        console.log(`[Worker] Reaction (${action} ${emoji}) persisted on message ${messageId}`);
        return;
      }

      const { _id, roomId, userId, username, message, timestamp } = job.data;

      try {
        await Message.create({
          _id: new mongoose.Types.ObjectId(_id),
          roomId,
          userId,
          username,
          message,
          reactions: [],
          timestamp: new Date(timestamp),
        });
      } catch (err) {
        // Idempotent retry safety: ignore duplicate key if already inserted
        if (err?.code !== 11000) throw err;
      }

      console.log(`[Worker] Message ${_id} written to DB`);
    },
    {
      connection: bullClient,
      concurrency: 10, // handle up to 10 DB writes in parallel
    }
  );

  worker.on("completed", (job) => {
    console.log(`[Worker] Job ${job.id} completed`);
  });

  worker.on("failed", (job, err) => {
    console.error(`[Worker] Job ${job?.id} failed:`, err.message);
  });

  worker.on("error", (err) => {
    console.error("[Worker] Worker error:", err.message);
  });

  console.log("[Worker] messageWorker started");
  return worker;
};
