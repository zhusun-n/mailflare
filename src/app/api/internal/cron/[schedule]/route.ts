import { timingSafeEqualText } from "@/lib/api-keys";
import { getEnv } from "@/lib/cloudflare";
import { isVercelRuntime } from "@/lib/runtime";
import { vercelMailDailyJobs, runScheduledJob } from "@/lib/scheduled/jobs";

export const dynamic = "force-dynamic";
/** Seconds; the ceiling of a Vercel Pro function. */
export const maxDuration = 300;

/** Daily maintenance, with the previous frequent endpoint kept as an authenticated no-op. */
export async function GET(request: Request, { params }: { params: Promise<{ schedule: string }> }) {
	if (!isVercelRuntime()) return new Response("Not found", { status: 404 });
	const { schedule } = await params;
	if (schedule !== "frequent" && schedule !== "daily") return new Response("Not found", { status: 404 });
	const secret = process.env.CRON_SECRET?.trim();
	if (!secret || !timingSafeEqualText(request.headers.get("authorization") ?? "", `Bearer ${secret}`)) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	// Older queue deliveries still call this production URL. Stop their chain without touching the database.
	if (schedule === "frequent") return new Response(null, { status: 204 });
	const jobs = vercelMailDailyJobs(getEnv(), new Date());
	const results = await Promise.all(jobs.map(runScheduledJob));
	const failed = jobs.filter((_job, index) => !results[index]).map((job) => job.name);
	return Response.json({ ran: jobs.length, failed }, { status: failed.length ? 500 : 200 });
}
