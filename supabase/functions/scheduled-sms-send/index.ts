import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

type Kind = "broadcast" | "single" | "feedback_invite";

type Audience = "all" | "never_messaged" | "latest_import";

type Patient = {
  id: string;
  phone: string;
  do_not_message: boolean;
  last_imported_at?: string | null;
};

const MAX_PARTS = 3;
const BATCH = 500;
const PAGE_SIZE = 1000;

function json(payload: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function countParts(text: string): number {
  const gsm =
    /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà\r\n]*$/
      .test(text);
  if (gsm) {
    const length = [...text].length;
    return length <= 160 ? 1 : Math.ceil(length / 153);
  }
  return text.length <= 70 ? 1 : Math.ceil(text.length / 67);
}

/** Normalize phone forms so AT response numbers match our stored E.164 values. */
function phoneLookupKey(raw: string): string {
  const digits = String(raw).replace(/\D/g, "");
  if (digits.startsWith("256") && digits.length >= 12) return digits.slice(0, 12);
  if (digits.startsWith("0") && digits.length === 10) return `256${digits.slice(1)}`;
  if (digits.length === 9 && digits.startsWith("7")) return `256${digits}`;
  return digits;
}

function atHost(username: string) {
  return username === "sandbox"
    ? "https://api.sandbox.africastalking.com"
    : "https://api.africastalking.com";
}

function messageStatus(sent: number, failed: number, total: number) {
  if (failed === 0) return "sent";
  if (sent === 0) return "failed";
  return "partial";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const authHeader = req.headers.get("Authorization");
    const cronSecret = Deno.env.get("CRON_SECRET") ?? "";
    if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
      return json({ error: "Unauthorized" }, 401);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const atUsername = Deno.env.get("AT_USERNAME") ?? "";
    const atApiKey = Deno.env.get("AT_API_KEY") ?? "";
    const atSender = Deno.env.get("AT_SENDER_ID") ?? "";

    if (!atUsername || !atApiKey) {
      return json({ error: "SMS is not configured. Set AT_USERNAME and AT_API_KEY secrets." }, 500);
    }

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    // Find messages that are scheduled and due to be sent
    const now = new Date().toISOString();
    const { data: scheduledMessages, error: fetchError } = await admin
      .from("sms_messages")
      .select("*")
      .eq("status", "scheduled")
      .lte("scheduled_at", now)
      .order("scheduled_at", { ascending: true })
      .limit(10);

    if (fetchError) {
      return json({ error: fetchError.message }, 500);
    }

    if (!scheduledMessages || scheduledMessages.length === 0) {
      return json({ ok: true, processed: 0 });
    }

    let totalProcessed = 0;

    for (const message of scheduledMessages) {
      // Claim the row so overlapping runs cannot send it twice.
      const { data: claimed, error: updateError } = await admin
        .from("sms_messages")
        .update({ status: "pending" })
        .eq("id", message.id)
        .eq("status", "scheduled")
        .select("id")
        .maybeSingle();

      if (updateError) {
        console.error("Failed to update message status", updateError.message, { id: message.id });
        continue;
      }
      if (!claimed) continue;

      // Resolve recipients based on message kind and audience
      let recipients: Patient[] = [];

      if (message.kind === "single") {
        const patientId = (message as any).patient_id;
        if (!patientId) {
          console.warn("Scheduled single message missing patient_id", { id: message.id });
          await admin
            .from("sms_messages")
            .update({ status: "failed", failed_count: 1 })
            .eq("id", message.id);
          continue;
        }
        const { data: patient, error: patientError } = await admin
          .from("patients")
          .select("id, phone, do_not_message")
          .eq("id", patientId)
          .maybeSingle();
        if (patientError || !patient) {
          console.warn("Patient not found for scheduled single message", { id: message.id, patientId });
          await admin
            .from("sms_messages")
            .update({ status: "failed", failed_count: 1 })
            .eq("id", message.id);
          continue;
        }
        if (patient.do_not_message) {
          console.warn("Patient is do-not-message for scheduled single message", { id: message.id, patientId });
          await admin
            .from("sms_messages")
            .update({ status: "failed", failed_count: 1 })
            .eq("id", message.id);
          continue;
        }
        recipients = [{ id: patient.id, phone: patient.phone }];
      } else {

      // For broadcast and feedback_invite, resolve recipients
      for (let from = 0;; from += PAGE_SIZE) {
        const { data, error } = await admin
          .from("patients")
          .select("id, phone, do_not_message, last_imported_at")
          .eq("do_not_message", false)
          .order("id")
          .range(from, from + PAGE_SIZE - 1);
        if (error) {
          console.error("Failed to fetch patients", error.message);
          break;
        }
        recipients.push(...(data ?? []));
        if (!data || data.length < PAGE_SIZE) break;
      }

      if (message.kind !== "single") {
        const audience: Audience =
          (message as any).audience === "never_messaged"
            ? "never_messaged"
            : (message as any).audience === "latest_import"
              ? "latest_import"
              : "all";

        if (audience === "never_messaged") {
        const priorIds = new Set<string>();
        const priorPhones = new Set<string>();
        for (let from = 0;; from += PAGE_SIZE) {
          const { data, error } = await admin
            .from("sms_recipients")
            .select("patient_id, phone")
            .eq("status", "sent")
            .order("id")
            .range(from, from + PAGE_SIZE - 1);
          if (error) {
            console.error("Failed to fetch prior recipients", error.message);
            break;
          }
          for (const row of data ?? []) {
            if (row.patient_id) priorIds.add(String(row.patient_id));
            if (row.phone) priorPhones.add(String(row.phone));
          }
          if (!data || data.length < PAGE_SIZE) break;
        }
        recipients = recipients.filter(
          (patient) => !priorIds.has(patient.id) && !priorPhones.has(patient.phone)
        );
      } else if (audience === "latest_import") {
        let latestImportAt: string | null = null;
        for (const patient of recipients) {
          const stamp = patient.last_imported_at;
          if (!stamp) continue;
          if (!latestImportAt || stamp > latestImportAt) latestImportAt = stamp;
        }
        if (!latestImportAt) {
          await admin
            .from("sms_messages")
            .update({ status: "failed", failed_count: 1 })
            .eq("id", message.id);
          continue;
        }
        recipients = recipients.filter(
          (patient) => patient.last_imported_at === latestImportAt
        );
        }
      }
      }

      if (!recipients.length) {
        await admin
          .from("sms_messages")
          .update({ status: "failed", failed_count: 1 })
          .eq("id", message.id);
        continue;
      }

      // Update recipient count
      await admin
        .from("sms_messages")
        .update({ recipient_count: recipients.length })
        .eq("id", message.id);

      const host = atHost(atUsername);

      let sentCount = 0;
      let failedCount = 0;
      const failures: { phone: string; error: string }[] = [];
      const recipientRows: Record<string, unknown>[] = [];

      for (let i = 0; i < recipients.length; i += BATCH) {
        const batch = recipients.slice(i, i + BATCH);
        const form = new URLSearchParams();
        form.set("username", atUsername);
        form.set("to", batch.map((r) => r.phone).join(","));
        form.set("message", message.body);
        if (atSender) form.set("from", atSender);

        const atRes = await fetch(`${host}/version1/messaging`, {
          method: "POST",
          headers: {
            apiKey: atApiKey,
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
        });

        const atJson = await atRes.json().catch(() => null);
        if (!atRes.ok) {
          const err =
            atJson?.SMSMessageData?.Message ??
            atJson?.message ??
            `Africa's Talking error (${atRes.status})`;
          for (const r of batch) {
            failedCount++;
            failures.push({ phone: r.phone, error: String(err) });
            recipientRows.push({
              message_id: message.id,
              patient_id: r.id,
              phone: r.phone,
              status: "failed",
              error: String(err),
            });
          }
          continue;
        }

        const recipientsOut = atJson?.SMSMessageData?.Recipients ?? [];
        const byPhone = new Map<
          string,
          { statusCode: number; status: string; messageId?: string; cost?: string; number?: string }
        >();
        for (const item of recipientsOut) {
          if (!item?.number) continue;
          byPhone.set(phoneLookupKey(String(item.number)), item);
        }

        for (const r of batch) {
          const hit = byPhone.get(phoneLookupKey(r.phone));
          const ok = hit && [100, 101, 102].includes(Number(hit.statusCode));
          if (ok) {
            sentCount++;
            recipientRows.push({
              message_id: message.id,
              patient_id: r.id,
              phone: r.phone,
              status: "sent",
              provider_message_id: hit?.messageId ?? null,
              cost: hit?.cost ?? null,
            });
          } else {
            failedCount++;
            const err = hit
              ? `${hit.status || "Rejected"} (code ${hit.statusCode ?? "—"})`
              : "No Africa's Talking response for this number";
            failures.push({ phone: r.phone, error: String(err) });
            recipientRows.push({
              message_id: message.id,
              patient_id: r.id,
              phone: r.phone,
              status: "failed",
              error: String(err),
              provider_message_id: hit?.messageId ?? null,
              cost: hit?.cost ?? null,
            });
          }
        }
      }

      const status = messageStatus(sentCount, failedCount, recipients.length);

      const { error: recipientsError } = await admin
        .from("sms_recipients")
        .insert(recipientRows);
      const { error: messageError } = await admin
        .from("sms_messages")
        .update({ sent_count: sentCount, failed_count: failedCount, status })
        .eq("id", message.id);

      if (recipientsError || messageError) {
        const details = [
          recipientsError && `recipient results: ${recipientsError.message}`,
          messageError && `message status: ${messageError.message}`,
        ].filter(Boolean).join("; ");
        console.error("Database persistence failed", details, { id: message.id });
      }

      totalProcessed++;
    }

    return json({ ok: true, processed: totalProcessed });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected error";
    console.error("scheduled-sms-send error", message);
    return json({ error: message }, 500);
  }
});