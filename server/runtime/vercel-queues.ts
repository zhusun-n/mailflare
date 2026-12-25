/**
 * Vercel Queues, the default queue backend on Vercel. Every message goes to one topic, which vercel.json
 * delivers to `/api/queues`. This is the only module that imports the SDK, and only the Vercel env imports it.
 */
import { handleCallback, send } from "@vercel/queue";
import { assertQueueable, queueProducer, type QueueName, type VercelQueueMessage, type VercelQueues } from "./vercel-queue";

/** Must match the trigger in vercel.json. */
export const VERCEL_QUEUE_TOPIC = "mailflare";

const DAY_SECONDS = 24 * 60 * 60;
const MAX_SECONDS = 7 * DAY_SECONDS;

export function openVercelQueue(name: QueueName) {
	return queueProducer(async (body, delaySeconds = 0) => {
		assertQueueable(body);
		const delay = Math.min(Math.ceil(delaySeconds), MAX_SECONDS);
		const message: VercelQueueMessage = { queue: name, body };
		// Retention counts from the send, and its default is one day: a long delay must not use all of it up.
		await send(VERCEL_QUEUE_TOPIC, message, delay > 0 ? { delaySeconds: delay, retentionSeconds: Math.min(delay + DAY_SECONDS, MAX_SECONDS) } : {});
	});
}

/** Mail delivery uses the queue; maintenance uses Vercel's daily cron. */
export function openVercelQueues(): VercelQueues {
	return { handleCallback };
}
