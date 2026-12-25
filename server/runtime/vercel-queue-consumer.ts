import { processAgentDraftJob } from "@/lib/agent/jobs/utils";
import { createBatchBudget } from "@/lib/deliverability/ingest";
import { processInboundMessage } from "@/lib/email/inbound";
import { processOutboundQueue, type OutboundQueueMessage } from "@/lib/email/send";
import { processWebhookRetry, type WebhookRetryMessage } from "@/lib/email/webhooks";
import { processImportJob } from "@/lib/import/jobs";
import { processPluginJob } from "@/lib/plugins/host";
import { isImportJobMessage, isInboundQueueMessage, isPluginJobMessage, isWebhookRetryMessage, settleFailedInboundMessage } from "../../worker-utils";
import { isQueueName, publishToQStash, queueDestination, QUEUE_MAX_RETRIES, type QStashConfig, type QueueName, type VercelQueueMessage } from "./vercel-queue";

/** Routes a message by its shape, exactly as the `queue` handler in worker.ts does. */
async function dispatch(env: CloudflareEnv, body: unknown, attempt: number): Promise<void> {
	const kind = typeof body === "object" && body !== null ? (body as { kind?: unknown }).kind : undefined;
	if (isInboundQueueMessage(body)) await processInboundMessage(env, body, { reportBudget: createBatchBudget() });
	else if (kind === "agent.draft" && typeof (body as { jobId?: unknown }).jobId === "string") await processAgentDraftJob(env, (body as { jobId: string }).jobId);
	else if (isWebhookRetryMessage(body)) await processWebhookRetry(env, body as WebhookRetryMessage);
	else if (isImportJobMessage(body)) await processImportJob(env, { ...body, attempt });
	else if (isPluginJobMessage(body)) await processPluginJob(env, body);
	else if (kind === "email.scheduled") await processOutboundQueue(env, body as OutboundQueueMessage);
	else throw new Error("Unknown queue message type");
}

function logFailure(name: QueueName, body: unknown, attempt: number, error: unknown): void {
	console.error("Queue processing failed", { queue: name, attempts: attempt, rawR2Key: isInboundQueueMessage(body) ? body.rawR2Key : undefined, error });
}

/** The same delay the Worker would use. */
function retryDelaySeconds(body: unknown, error: unknown): number {
	let delaySeconds = 10;
	if (isInboundQueueMessage(body)) settleFailedInboundMessage({ retry: (options) => { delaySeconds = options.delaySeconds; } }, error);
	return delaySeconds;
}

export type QueueOutcome = "done" | "retried" | "dropped";

/**
 * Processes one QStash delivery. A failure re-publishes the message, until the queue's retry limit. Throws only
 * when that re-publish fails, so QStash redelivers the original.
 */
export async function consumeQueueMessage(env: CloudflareEnv, config: QStashConfig, name: QueueName, body: unknown, attempt: number): Promise<QueueOutcome> {
	try {
		await dispatch(env, body, attempt);
		return "done";
	} catch (error) {
		logFailure(name, body, attempt, error);
		if (attempt > QUEUE_MAX_RETRIES[name]) return "dropped";
		await publishToQStash(config, queueDestination(env.APP_URL!, name), { body, attempt: attempt + 1 }, retryDelaySeconds(body, error));
		return "retried";
	}
}

/** Thrown to leave a Vercel Queues message unacknowledged for this many seconds. */
export class QueueRetry extends Error {
	constructor(readonly afterSeconds: number) {
		super(`Retry in ${afterSeconds} seconds`);
		this.name = "QueueRetry";
	}
}

/** Processes one Vercel Queues delivery. Returning acknowledges it; `QueueRetry` brings it back. */
export async function consumeVercelQueueMessage(env: CloudflareEnv, message: VercelQueueMessage, deliveryCount: number): Promise<void> {
	// A previously queued maintenance tick must be acknowledged without waking the database.
	if (message?.queue === "tick") return;
	if (!message || !isQueueName(message.queue)) {
		console.error("Unknown queue message dropped");
		return;
	}
	const { queue, body } = message;
	// A function that crashes or times out never reaches the catch below, so the limit is checked here too.
	if (deliveryCount > QUEUE_MAX_RETRIES[queue] + 1) return;
	try {
		await dispatch(env, body, deliveryCount);
	} catch (error) {
		logFailure(queue, body, deliveryCount, error);
		if (deliveryCount > QUEUE_MAX_RETRIES[queue]) return;
		throw new QueueRetry(retryDelaySeconds(body, error));
	}
}

/** The SDK's retry hook. Anything else that threw (the SDK itself) gets a minute, up to the largest limit. */
export function vercelQueueRetry(error: unknown, metadata: { deliveryCount: number }): { afterSeconds: number } | { acknowledge: true } {
	if (error instanceof QueueRetry) return { afterSeconds: error.afterSeconds };
	return metadata.deliveryCount > QUEUE_MAX_RETRIES.inbound ? { acknowledge: true } : { afterSeconds: 60 };
}
