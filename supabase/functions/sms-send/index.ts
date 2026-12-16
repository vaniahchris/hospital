import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

type Kind = "broadcast" | "single" | "feedback_invite";

type Audience = "all" | "never_messaged" | "latest_import";

type Body = {
  action?: "send" | "schedule" | "cancel" | "send_now" | "status" | "balance";
  kind?: Kind;
  body?: string;
  patientId?: string;
  audience?: Audience;
  scheduledAt?: string;
  messageId?: string;
};

function atHost(username: string) {
  return username === "sandbox"
    ? "https://api.sandbox.africastalking.com"
    : "https://api.africastalking.com";
}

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

type Recipient = { id: string; phone: string };

async function resolveScheduledRecipients(
  admin: ReturnType<typeof createClient>,
  message: { kind: string; audience?: string | null; patient_id?: string | null }
): Promise<{ recipients: Recipient[]; error?: string }> {
  if (message.kind === "single") {
    if (!message.patient_id) return { recipients: [], error: "This scheduled message is missing a patient." };
    const { data: patient, error } = await admin
      .from("patients")
      .select("id, phone, do_not_message")
      .eq("id", message.patient_id)
      .maybeSingle();
    if (error || !patient) return { recipients: [], error: "Patient not found." };
    if (patient.do_not_message) return { recipients: [], error: "This patient is marked do not message." };
    return { recipients: [{ id: patient.id, phone: patient.phone }] };
  }

  const recipients: Array<Recipient & { last_imported_at?: string | null }> = [];
  for (let from = 0;; from += PAGE_SIZE) {
    const { data, error } = await admin
      .from("patients")
      .select("id, phone, do_not_message, last_imported_at")
      .eq("do_not_message", false)
      .order("id")
      .range(from, from + PAGE_SIZE - 1);
    if (error) return { recipients: [], error: error.message };
    recipients.push(...(data ?? []));
    if (!data || data.length < PAGE_SIZE) break;
  }

  const audience: Audience =
    message.audience === "never_messaged"
      ? "never_messaged"
      : message.audience === "latest_import"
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
      if (error) return { recipients: [], error: error.message };
      for (const row of data ?? []) {
        if (row.patient_id) priorIds.add(String(row.patient_id));
        if (row.phone) priorPhones.add(String(row.phone));
      }
      if (!data || data.length < PAGE_SIZE) break;
    }
    return {
      recipients: recipients.filter(
        (patient) => !priorIds.has(patient.id) && !priorPhones.has(patient.phone)
      ),
    };
  }

  if (audience === "latest_import") {
    let latestImportAt: string | null = null;
    for (const patient of recipients) {
      const stamp = patient.last_imported_at;
      if (!stamp) continue;
      if (!latestImportAt || stamp > latestImportAt) latestImportAt = stamp;
    }
    if (!latestImportAt) return { recipients: [], error: "No patients from the latest import." };
    return {
      recipients: recipients.filter((patient) => patient.last_imported_at === latestImportAt),
    };
  }

  return { recipients };
}

async function deliverToRecipients(options: {
  admin: ReturnType<typeof createClient>;
  messageId: string;
  recipients: Recipient[];
  messageBody: string;
  atUsername: string;
  atApiKey: string;
  atSender: string;
}) {
  const host = atHost(options.atUsername);
  let sentCount = 0;
  let failedCount = 0;
  const failures: { phone: string; error: string }[] = [];
  const recipientRows: Record<string, unknown>[] = [];

  for (let i = 0; i < options.recipients.length; i += BATCH) {
    const batch = options.recipients.slice(i, i + BATCH);
    const form = new URLSearchParams();
    form.set("username", options.atUsername);
    form.set("to", batch.map((r) => r.phone).join(","));
    form.set("message", options.messageBody);
    if (options.atSender) form.set("from", options.atSender);

    const atRes = await fetch(`${host}/version1/messaging`, {
      method: "POST",
      headers: {
        apiKey: options.atApiKey,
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
          message_id: options.messageId,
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
          message_id: options.messageId,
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
          message_id: options.messageId,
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

  const status = failedCount === 0 ? "sent" : sentCount === 0 ? "failed" : "partial";
  const { error: recipientsError } = await options.admin.from("sms_recipients").insert(recipientRows);
  const { error: messageError } = await options.admin
    .from("sms_messages")
    .update({
      sent_count: sentCount,
      failed_count: failedCount,
      recipient_count: options.recipients.length,
      status,
    })
    .eq("id", options.messageId);

  if (recipientsError || messageError) {
    const details = [
      recipientsError && `recipient results: ${recipientsError.message}`,
      messageError && `message status: ${messageError.message}`,
    ]
      .filter(Boolean)
      .join("; ");
    return {
      error: `Africa's Talking send completed, but database persistence failed: ${details}`,
      messageId: options.messageId,
      recipientCount: options.recipients.length,
      sentCount,
      failedCount,
      status,
      failures: failures.slice(0, 20),
    };
  }

  return {
    ok: true,
    messageId: options.messageId,
    recipientCount: options.recipients.length,
    sentCount,
    failedCount,
    status,
    failures: failures.slice(0, 20),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Missing authorization" }, 401);

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const atUsername = Deno.env.get("AT_USERNAME") ?? "";
    const atApiKey = Deno.env.get("AT_API_KEY") ?? "";
    const atSender = Deno.env.get("AT_SENDER_ID") ?? "";

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data: userData, error: userError } = await userClient.auth.getUser();
    if (userError || !userData.user) return json({ error: "Not authenticated." }, 401);

    const payload = (await req.json()) as Body;
    if (payload.action === "status") {
      return json({ sandbox: atUsername === "sandbox" });
    }

    if (payload.action === "balance") {
      if (!atUsername || !atApiKey) {
        return json({ error: "SMS is not configured. Set AT_USERNAME and AT_API_KEY secrets." }, 500);
      }
      // Application Data API — same balance shown on the Africa's Talking dashboard.
      // GET /version1/user?username=… → { UserData: { balance: "UGX …" } }
      const atRes = await fetch(
        `${atHost(atUsername)}/version1/user?username=${encodeURIComponent(atUsername)}`,
        {
          method: "GET",
          headers: {
            apiKey: atApiKey,
            Accept: "application/json",
          },
        }
      );
      const atJson = await atRes.json().catch(() => null);
      if (!atRes.ok) {
        const err =
          atJson?.message ??
          atJson?.errorMessage ??
          `Africa's Talking balance error (${atRes.status})`;
        return json({ error: String(err) }, 502);
      }
      const balance = atJson?.UserData?.balance;
      if (balance == null || balance === "") {
        return json({ error: "Africa's Talking did not return an account balance." }, 502);
      }
      return json({
        ok: true,
        balance: String(balance),
        sandbox: atUsername === "sandbox",
      });
    }

    if (payload.action === "schedule") {
      if (!payload.kind || !["broadcast", "single", "feedback_invite"].includes(payload.kind)) {
        return json({ error: "Scheduled messages only support broadcast, single, and feedback_invite kinds." }, 400);
      }
      if (!payload.scheduledAt) return json({ error: "scheduledAt is required for scheduling." }, 400);
      const scheduledAt = new Date(payload.scheduledAt);
      if (isNaN(scheduledAt.getTime()) || scheduledAt <= new Date()) {
        return json({ error: "scheduledAt must be a future date/time." }, 400);
      }

      // Validate message body
      const messageBody = (payload.body ?? "").trim();
      if (!messageBody) return json({ error: "Message body is required." }, 400);
      if (countParts(messageBody) > MAX_PARTS) {
        return json({ error: "Message exceeds the 3-SMS-part limit." }, 400);
      }

      const admin = createClient(supabaseUrl, serviceRoleKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

      let recipients: { id: string; phone: string }[] = [];
      let patientId: string | null = null;

      if (payload.kind === "single") {
        if (!payload.patientId) {
          return json({ error: "patientId is required for single scheduled messages." }, 400);
        }
        const { data: patient, error: patientError } = await admin
          .from("patients")
          .select("id, phone, do_not_message")
          .eq("id", payload.patientId)
          .maybeSingle();
        if (patientError || !patient) return json({ error: "Patient not found." }, 400);
        if (patient.do_not_message) return json({ error: "This patient is marked do not message." }, 400);
        recipients = [{ id: patient.id, phone: patient.phone }];
        patientId = patient.id;
      } else {
        // Resolve recipients to get count (but don't send yet)
        type Patient = {
          id: string;
          phone: string;
          do_not_message: boolean;
          last_imported_at?: string | null;
        };
        recipients = [];

        for (let from = 0;; from += PAGE_SIZE) {
          const { data, error } = await admin
            .from("patients")
            .select("id, phone, do_not_message, last_imported_at")
            .eq("do_not_message", false)
            .order("id")
            .range(from, from + PAGE_SIZE - 1);
          if (error) return json({ error: error.message }, 400);
          recipients.push(...(data ?? []));
          if (!data || data.length < PAGE_SIZE) break;
        }

        const audience: Audience =
          payload.audience === "never_messaged"
            ? "never_messaged"
            : payload.audience === "latest_import"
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
            if (error) return json({ error: error.message }, 400);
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
            return json({ error: "No patients from the latest import." }, 400);
          }
          recipients = recipients.filter(
            (patient) => patient.last_imported_at === latestImportAt
          );
        }

        if (!recipients.length) {
          return json(
            {
              error:
                payload.audience === "never_messaged"
                  ? "No never-messaged patients are eligible."
                  : payload.audience === "latest_import"
                    ? "No patients from the latest import."
                    : "No recipients to message.",
            },
            400
          );
        }
      }

      // Create message with scheduled status
      const { data: msg, error: msgError } = await admin
        .from("sms_messages")
        .insert({
          kind: payload.kind,
          body: messageBody,
          recipient_count: recipients.length,
          status: "scheduled",
          created_by: userData.user.id,
          scheduled_at: payload.scheduledAt,
          audience: payload.kind === "single" ? undefined : payload.audience,
          patient_id: patientId,
        })
        .select("id")
        .single();
      if (msgError || !msg) return json({ error: msgError?.message ?? "Could not create scheduled message." }, 400);

      return json({
        ok: true,
        messageId: msg.id,
        recipientCount: recipients.length,
        scheduledAt: payload.scheduledAt,
        status: "scheduled",
      });
    }

    if (payload.action === "cancel") {
      if (!payload.messageId) return json({ error: "messageId is required for cancellation." }, 400);

      const admin = createClient(supabaseUrl, serviceRoleKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

      // Check if message exists and is scheduled
      const { data: msg, error: msgError } = await admin
        .from("sms_messages")
        .select("id, status")
        .eq("id", payload.messageId)
        .maybeSingle();
      if (msgError || !msg) return json({ error: "Message not found." }, 404);
      if (msg.status !== "scheduled") {
        return json({ error: "Only scheduled messages can be cancelled." }, 400);
      }

      // Delete the scheduled message
      const { error: deleteError } = await admin
        .from("sms_messages")
        .delete()
        .eq("id", payload.messageId);
      if (deleteError) return json({ error: deleteError.message }, 500);

      return json({ ok: true, message: "Scheduled message cancelled." });
    }

    if (payload.action === "send_now") {
      if (!payload.messageId) return json({ error: "messageId is required to send now." }, 400);
      if (!atUsername || !atApiKey) {
        return json({ error: "SMS is not configured. Set AT_USERNAME and AT_API_KEY secrets." }, 500);
      }

      const admin = createClient(supabaseUrl, serviceRoleKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

      const { data: claimed, error: claimError } = await admin
        .from("sms_messages")
        .update({ status: "pending" })
        .eq("id", payload.messageId)
        .eq("status", "scheduled")
        .select("id, kind, body, audience, patient_id")
        .maybeSingle();
      if (claimError) return json({ error: claimError.message }, 500);
      if (!claimed) {
        const { data: existing } = await admin
          .from("sms_messages")
          .select("id, status")
          .eq("id", payload.messageId)
          .maybeSingle();
        if (!existing) return json({ error: "Message not found." }, 404);
        return json({ error: "Only scheduled messages can be sent now." }, 400);
      }

      const resolved = await resolveScheduledRecipients(admin, claimed);
      if (resolved.error || !resolved.recipients.length) {
        await admin
          .from("sms_messages")
          .update({ status: "failed", failed_count: 1 })
          .eq("id", claimed.id);
        return json({ error: resolved.error ?? "No recipients to message." }, 400);
      }

      const result = await deliverToRecipients({
        admin,
        messageId: claimed.id,
        recipients: resolved.recipients,
        messageBody: claimed.body,
        atUsername,
        atApiKey,
        atSender,
      });
      if (result.error) return json(result, 500);
      return json(result);
    }

    if (payload.action !== "send") return json({ error: "Unknown action." }, 400);

    if (!atUsername || !atApiKey) {
      return json({ error: "SMS is not configured. Set AT_USERNAME and AT_API_KEY secrets." }, 500);
    }

    const kind = payload.kind;
    const messageBody = (payload.body ?? "").trim();
    if (!kind || !["broadcast", "single", "feedback_invite"].includes(kind)) {
      return json({ error: "Invalid kind." }, 400);
    }
    if (!messageBody) return json({ error: "Message body is required." }, 400);
    if (countParts(messageBody) > MAX_PARTS) {
      return json({ error: "Message exceeds the 3-SMS-part limit." }, 400);
    }

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    type Patient = {
      id: string;
      phone: string;
      do_not_message: boolean;
      last_imported_at?: string | null;
    };
    let recipients: Patient[] = [];

    if (kind === "single") {
      if (!payload.patientId) return json({ error: "patientId is required for single send." }, 400);
      const { data, error } = await admin
        .from("patients")
        .select("id, phone, do_not_message, last_imported_at")
        .eq("id", payload.patientId)
        .maybeSingle();
      if (error || !data) return json({ error: "Patient not found." }, 400);
      if (data.do_not_message) return json({ error: "This patient is marked do not message." }, 400);
      recipients = [data];
    } else {
      for (let from = 0;; from += PAGE_SIZE) {
        const { data, error } = await admin
          .from("patients")
          .select("id, phone, do_not_message, last_imported_at")
          .eq("do_not_message", false)
          .order("id")
          .range(from, from + PAGE_SIZE - 1);
        if (error) return json({ error: error.message }, 400);
        recipients.push(...(data ?? []));
        if (!data || data.length < PAGE_SIZE) break;
      }

      const audience: Audience =
        payload.audience === "never_messaged"
          ? "never_messaged"
          : payload.audience === "latest_import"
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
          if (error) return json({ error: error.message }, 400);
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
          return json({ error: "No patients from the latest import." }, 400);
        }
        recipients = recipients.filter(
          (patient) => patient.last_imported_at === latestImportAt
        );
      }
    }

    if (!recipients.length) {
      return json(
        {
          error:
            payload.audience === "never_messaged"
              ? "No never-messaged patients are eligible."
              : payload.audience === "latest_import"
                ? "No patients from the latest import."
                : "No recipients to message.",
        },
        400
      );
    }

    const { data: msg, error: msgError } = await admin
      .from("sms_messages")
      .insert({
        kind,
        body: messageBody,
        recipient_count: recipients.length,
        status: "pending",
        created_by: userData.user.id,
            audience: kind === "single" ? null : payload.audience,
      })
      .select("id")
      .single();
    if (msgError || !msg) return json({ error: msgError?.message ?? "Could not create message." }, 400);

    const result = await deliverToRecipients({
      admin,
      messageId: msg.id,
      recipients,
      messageBody,
      atUsername,
      atApiKey,
      atSender,
    });
    if (result.error) return json(result, 500);
    return json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected error";
    return json({ error: message }, 500);
  }
});
