import { Queue } from "bullmq";

const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";

export const queueConnection = { url: redisUrl };

export const driveQueue = new Queue("drive-jobs", {
  connection: queueConnection,
});

export const quickMatchQueue = new Queue("quick-match", {
  connection: queueConnection,
});
