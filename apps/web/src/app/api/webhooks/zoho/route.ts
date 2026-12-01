import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { trialRequests, requireDb } from "@saas/db";

export async function POST(req: NextRequest) {
  try {
    let leadId: string | null = null;
    let leadStatus: string | null = null;
    let email: string | null = null;

    const ct = req.headers.get("content-type") ?? "";

    if (ct.includes("application/json")) {
      const body = await req.json();
      const data = body?.data?.[0] || body;
      leadId = data?.Lead_Id || data?.id || null;
      leadStatus = data?.Lead_Status || data?.Status || null;
      email = data?.Email || null;
    } else {
      const text = await req.text();
      const params = new URLSearchParams(text);
      leadId = params.get("Lead_Id") || params.get("id") || null;
      leadStatus = params.get("Lead_Status") || params.get("Status") || null;
      email = params.get("Email") || null;
    }

    if (!leadStatus) {
      console.log("zoho-webhook: no leadStatus, skipping");
      return NextResponse.json({ received: true });
    }

    if (leadStatus !== "Pre-Qualified") {
      console.log("zoho-webhook: leadStatus is", leadStatus, "- not Pre-Qualified, skipping");
      return NextResponse.json({ received: true });
    }

    /**
     * **The lead's email address does not go in the log.** This handler used
     * to print it here and again below, and Vercel's logs are retained,
     * searchable and readable by anyone with project access — which is a wider
     * audience than the people who may see a prospect's contact details. The
     * Zoho lead id identifies the same record and is not personal data, so it
     * is what gets logged; `hasEmail` is enough to debug the lookup below,
     * which matches on email first and falls back to the lead id.
     */
    console.log(
      "zoho-webhook: received Pre-Qualified, leadId:",
      leadId ?? "(none)",
      "hasEmail:",
      Boolean(email),
    );

    const db = requireDb();

    const request = await db.query.trialRequests.findFirst({
      where: email
        ? eq(trialRequests.email, email)
        : leadId
          ? eq(trialRequests.zohoLeadId, leadId)
          : undefined,
    });

    console.log("zoho-webhook: found request?", !!request, "status:", request?.status);

    if (!request || request.status !== "pending") {
      console.log("zoho-webhook: request not found or not pending, skipping");
      return NextResponse.json({ received: true });
    }

    const trialLink = `${process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000"}/signup?trial=${request.id}`;
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    /**
     * **The trial link is a credential, so it never reaches the log.**
     * `/signup?trial=<request.id>` is the whole of the authorisation: anyone
     * holding that URL can claim the trial as this lead. Printing it put a
     * working bearer token into a log store, where it outlives the email and
     * is readable by more people than the inbox it was sent to.
     *
     * The request id alone is enough to trace a delivery, and it is already
     * the thing the row is keyed on.
     */
    console.log("zoho-webhook: sending trial email for request", request.id);

    const { sendTrialApprovedEmail } = await import("@/lib/resend");
    await sendTrialApprovedEmail({
      firstName: request.firstName,
      email: request.email,
      trialLink,
    });

    console.log("zoho-webhook: email sent, updating DB...");

    await db
      .update(trialRequests)
      .set({
        status: "approved",
        trialLink,
        trialExpiresAt: expiresAt,
        updatedAt: new Date(),
      })
      .where(eq(trialRequests.id, request.id));

    console.log("zoho-webhook: done");
    return NextResponse.json({ received: true });
  } catch (err) {
    console.error("Zoho webhook error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
