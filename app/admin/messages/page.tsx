'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, CircleX, MessageSquare, Search, Send, X } from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { fetchAllPages } from '@/lib/supabase/fetch-all';
import {
  countSmsParts,
  isWithinSmsPartLimit,
  pickFeedbackInviteBody,
} from '@/lib/sms';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';

type MessageKind = 'broadcast' | 'single' | 'feedback_invite';
type Audience = 'all' | 'never_messaged' | 'latest_import';

type Patient = {
  id: string;
  name: string;
  phone: string;
  last_imported_at?: string | null;
  source_filename?: string | null;
};

type SmsMessage = {
  id: string;
  kind: MessageKind;
  body: string;
  recipient_count: number;
  sent_count: number;
  failed_count: number;
  status: 'pending' | 'sent' | 'partial' | 'failed' | 'scheduled';
  created_at: string;
  scheduled_at?: string | null;
  audience?: Audience | null;
  sms_recipients?: { phone: string }[] | null;
};

const HISTORY_PAGE_SIZE = 10;

type SmsRecipient = {
  id: string;
  phone: string;
  status: 'queued' | 'sent' | 'failed';
  error: string | null;
  cost: string | null;
};

type SendResult = {
  error?: string;
  messageId?: string;
  recipientCount?: number;
  sentCount?: number;
  failedCount?: number;
  status?: string;
  failures?: { phone: string; error: string }[];
};

type RecipientFilter = 'all' | 'failed' | 'sent';

async function invokeErrorMessage(error: unknown, fallback: string) {
  const invokeError = error as { message?: string; context?: Response };
  let message = invokeError.message || fallback;
  try {
    if (invokeError.context) {
      const payload = (await invokeError.context.json()) as { error?: string };
      if (payload.error) message = payload.error;
    }
  } catch {
    // Keep the function client's message when the response is not JSON.
  }
  return message;
}

function kindLabel(kind: MessageKind) {
  if (kind === 'feedback_invite') return 'Feedback invite';
  return kind[0].toUpperCase() + kind.slice(1);
}

function statusLabel(status: SmsMessage['status']) {
  if (status === 'scheduled') return 'Scheduled';
  if (status === 'partial') return 'Partial';
  return status[0].toUpperCase() + status.slice(1);
}

function phonesLabel(recipients?: { phone: string }[] | null) {
  if (!recipients?.length) return '—';
  if (recipients.length === 1) return recipients[0].phone;
  if (recipients.length === 2) return `${recipients[0].phone}, ${recipients[1].phone}`;
  return `${recipients[0].phone} (+${recipients.length - 1} more)`;
}

function localDateTimeMin() {
  const now = new Date();
  now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
  return now.toISOString().slice(0, 16);
}

const MESSAGE_SELECT =
  'id, kind, body, recipient_count, sent_count, failed_count, status, created_at, scheduled_at, audience, sms_recipients(phone)';

export default function Messages() {
  const [kind, setKind] = useState<MessageKind>('broadcast');
  const [audience, setAudience] = useState<Audience>('all');
  const [body, setBody] = useState('');
  const [patientId, setPatientId] = useState('');
  const [patientQuery, setPatientQuery] = useState('');
  const [scheduledAt, setScheduledAt] = useState('');
  const [patients, setPatients] = useState<Patient[]>([]);
  const [messagedPatientIds, setMessagedPatientIds] = useState<Set<string>>(new Set());
  const [messagedPhones, setMessagedPhones] = useState<Set<string>>(new Set());
  const [messages, setMessages] = useState<SmsMessage[]>([]);
  const [recipients, setRecipients] = useState<SmsRecipient[]>([]);
  const [selectedMessage, setSelectedMessage] = useState<SmsMessage | null>(null);
  const [sandbox, setSandbox] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [recipientLoading, setRecipientLoading] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [sendNowTarget, setSendNowTarget] = useState<SmsMessage | null>(null);
  const [loadError, setLoadError] = useState('');
  const [statusError, setStatusError] = useState('');
  const [sendError, setSendError] = useState('');
  const [success, setSuccess] = useState('');
  const [historyPage, setHistoryPage] = useState(0);
  const [recipientFilter, setRecipientFilter] = useState<RecipientFilter>('all');
  const recipientRequestRef = useRef(0);

  const parts = useMemo(() => countSmsParts(body), [body]);
  const latestImportAt = useMemo(() => {
    let latest: string | null = null;
    for (const patient of patients) {
      const stamp = patient.last_imported_at;
      if (!stamp) continue;
      if (!latest || stamp > latest) latest = stamp;
    }
    return latest;
  }, [patients]);
  const latestImportFilename = useMemo(() => {
    if (!latestImportAt) return null;
    const match = patients.find((patient) => patient.last_imported_at === latestImportAt);
    return match?.source_filename ?? null;
  }, [patients, latestImportAt]);
  const eligiblePatients = useMemo(() => {
    if (audience === 'never_messaged') {
      return patients.filter(
        (patient) => !messagedPatientIds.has(patient.id) && !messagedPhones.has(patient.phone)
      );
    }
    if (audience === 'latest_import') {
      if (!latestImportAt) return [];
      return patients.filter((patient) => patient.last_imported_at === latestImportAt);
    }
    return patients;
  }, [patients, audience, messagedPatientIds, messagedPhones, latestImportAt]);
  const eligibleCount = eligiblePatients.length;
  const selectedPatient = useMemo(
    () => patients.find((patient) => patient.id === patientId) ?? null,
    [patients, patientId]
  );
  const patientMatches = useMemo(() => {
    const query = patientQuery.trim().toLowerCase();
    const digits = patientQuery.replace(/\D/g, '');
    if (!query) return [];
    return patients
      .filter((patient) => {
        const nameHit = patient.name.toLowerCase().includes(query);
        const phoneHit =
          patient.phone.toLowerCase().includes(query) ||
          (digits.length >= 3 && patient.phone.replace(/\D/g, '').includes(digits));
        return nameHit || phoneHit;
      })
      .slice(0, 40);
  }, [patients, patientQuery]);
  const needsConfirmation = kind !== 'single';
    const isScheduled = !!scheduledAt;
  const canSend =
    !!body.trim() &&
    isWithinSmsPartLimit(body) &&
    !sending &&
    (kind === 'single' ? !!patientId : eligibleCount > 0);
  const sendBlockedReason = !body.trim()
    ? 'Enter a message before sending.'
    : !isWithinSmsPartLimit(body)
      ? 'Shorten the message to 3 SMS parts or fewer.'
      : kind === 'single' && !patientId
        ? 'Select a patient.'
        : kind !== 'single' && eligibleCount <= 0
          ? audience === 'never_messaged'
            ? 'No never-messaged patients are eligible right now.'
            : audience === 'latest_import'
              ? 'No patients from the latest import.'
              : 'No eligible patients to message.'
          : '';
  const filteredRecipients = useMemo(() => {
    if (recipientFilter === 'all') return recipients;
    return recipients.filter((recipient) => recipient.status === recipientFilter);
  }, [recipients, recipientFilter]);
  const failedRecipientCount = useMemo(
    () => recipients.filter((recipient) => recipient.status === 'failed').length,
    [recipients]
  );
  const smsStats = useMemo(() => {
    let sent = 0;
    let failed = 0;
    for (const message of messages) {
      sent += message.sent_count ?? 0;
      failed += message.failed_count ?? 0;
    }
    return {
      campaigns: messages.length,
      sent,
      failed,
      attempted: sent + failed,
    };
  }, [messages]);

  const historyPageCount = Math.max(1, Math.ceil(messages.length / HISTORY_PAGE_SIZE));
  const pagedMessages = useMemo(() => {
    const start = historyPage * HISTORY_PAGE_SIZE;
    return messages.slice(start, start + HISTORY_PAGE_SIZE);
  }, [messages, historyPage]);

  async function loadHistory() {
    const { data, error } = await createClient()
      .from('sms_messages')
      .select(MESSAGE_SELECT)
      .order('created_at', { ascending: false });
    if (error) throw error;
    setMessages((data as SmsMessage[]) ?? []);
    setHistoryPage(0);
  }

  useEffect(() => {
    let active = true;

    async function load() {
      const supabase = createClient();
      const [statusResult, patientsResult, messagesResult, historyResult] = await Promise.all([
        supabase.functions.invoke<{ sandbox?: boolean; error?: string }>('sms-send', {
          body: { action: 'status' },
        }),
        fetchAllPages<Patient>((from, to) =>
          supabase
            .from('patients')
            .select('id, name, phone, last_imported_at, source_filename')
            .eq('do_not_message', false)
            .order('id')
            .range(from, to)
        ),
        supabase
          .from('sms_messages')
          .select(MESSAGE_SELECT)
          .order('created_at', { ascending: false }),
        fetchAllPages<{ patient_id: string | null; phone: string | null }>((from, to) =>
          supabase
            .from('sms_recipients')
            .select('patient_id, phone')
            .eq('status', 'sent')
            .order('id')
            .range(from, to)
        ),
      ]);

      if (!active) return;

      if (statusResult.error) {
        setStatusError(
          await invokeErrorMessage(statusResult.error, 'Could not check SMS configuration.')
        );
      } else if (statusResult.data?.error) {
        setStatusError(statusResult.data.error);
      } else {
        setSandbox(!!statusResult.data?.sandbox);
      }

      const errors = [
        patientsResult.error,
        messagesResult.error?.message,
        historyResult.error,
      ].filter(Boolean);
      setLoadError(errors.join(' '));
      if (!patientsResult.error) setPatients(patientsResult.data);
      if (!messagesResult.error) {
        setMessages((messagesResult.data as SmsMessage[]) ?? []);
        setHistoryPage(0);
      }
      if (!historyResult.error) {
        const ids = new Set<string>();
        const phones = new Set<string>();
        for (const row of historyResult.data) {
          if (row.patient_id) ids.add(String(row.patient_id));
          if (row.phone) phones.add(String(row.phone));
        }
        setMessagedPatientIds(ids);
        setMessagedPhones(phones);
      }
      setLoading(false);
    }

    load();
    return () => {
      active = false;
    };
  }, []);

  function changeKind(next: string) {
    const nextKind = next as MessageKind;
    setKind(nextKind);
    setSendError('');
    setSuccess('');
    if (nextKind !== 'single') {
      setPatientId('');
      setPatientQuery('');
    }
    if (nextKind === 'feedback_invite') setBody(pickFeedbackInviteBody());
  }

  function selectPatient(patient: Patient) {
    setPatientId(patient.id);
    setPatientQuery('');
    setSendError('');
  }

  function clearSelectedPatient() {
    setPatientId('');
    setPatientQuery('');
  }

  async function sendMessage() {
    if (!canSend) return;
    setSending(true);
    setSendError('');
    setSuccess('');

      const payload: any = {
        action: 'send',
        kind,
        body: body.trim(),
        patientId: kind === 'single' ? patientId : undefined,
        audience: kind === 'single' ? undefined : audience,
      };

      if (isScheduled) {
        payload.action = 'schedule';
        payload.scheduledAt = new Date(scheduledAt).toISOString();
      }

    const { data, error } = await createClient().functions.invoke<SendResult>('sms-send', {
        body: payload,
    });

    setSending(false);
    if (error) {
      setSendError(await invokeErrorMessage(error, 'Could not send SMS.'));
      return;
    }
    if (data?.error) {
      setSendError(data.error);
      return;
    }

      if (isScheduled) {
        setSuccess(`Message scheduled for ${new Date(scheduledAt).toLocaleString()}.`);
      } else {
        const failed = data?.failedCount ?? 0;
        const failurePreview = (data?.failures ?? [])
          .slice(0, 3)
          .map((item) => `${item.phone}: ${item.error}`)
          .join(' · ');
        setSuccess(
          failed > 0
            ? `Send complete: ${data?.sentCount ?? 0} sent, ${failed} failed out of ${data?.recipientCount ?? 0}.${
                failurePreview ? ` First failures — ${failurePreview}` : ''
              } Click the latest history row to inspect failed numbers.`
            : `Send complete: ${data?.sentCount ?? 0} sent, ${failed} failed out of ${data?.recipientCount ?? 0}.`
        );
      }
    try {
      await loadHistory();
      const supabase = createClient();
      const history = await fetchAllPages<{ patient_id: string | null; phone: string | null }>(
        (from, to) =>
          supabase
            .from('sms_recipients')
            .select('patient_id, phone')
            .eq('status', 'sent')
            .order('id')
            .range(from, to)
      );
      if (history.error) throw new Error(history.error);
      const ids = new Set<string>();
      const phones = new Set<string>();
      for (const row of history.data) {
        if (row.patient_id) ids.add(String(row.patient_id));
        if (row.phone) phones.add(String(row.phone));
      }
      setMessagedPatientIds(ids);
      setMessagedPhones(phones);

      const { data: latest } = await supabase
        .from('sms_messages')
        .select(MESSAGE_SELECT)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
            if (latest && !isScheduled) {
              const latestFailed = (latest as SmsMessage).failed_count ?? 0;
              await selectMessage(latest as SmsMessage, latestFailed > 0 ? 'failed' : 'all');
      }
    } catch (historyError) {
      setLoadError(historyError instanceof Error ? historyError.message : 'Could not refresh history.');
    }
  }

  async function cancelScheduledMessage(messageId: string) {
    setSending(true);
    setSendError('');
    setSuccess('');

    const { data, error } = await createClient().functions.invoke<SendResult>('sms-send', {
      body: {
        action: 'cancel',
        messageId,
      },
    });

    setSending(false);
    if (error) {
      setSendError(await invokeErrorMessage(error, 'Could not cancel scheduled message.'));
      return;
    }
    if (data?.error) {
      setSendError(data.error);
      return;
    }

    setSuccess('Scheduled message cancelled.');
    await loadHistory();
  }

  async function sendScheduledNow(message: SmsMessage) {
    setSending(true);
    setSendError('');
    setSuccess('');
    setSendNowTarget(null);

    const { data, error } = await createClient().functions.invoke<SendResult>('sms-send', {
      body: {
        action: 'send_now',
        messageId: message.id,
      },
    });

    setSending(false);
    if (error) {
      setSendError(await invokeErrorMessage(error, 'Could not send the scheduled message.'));
      return;
    }
    if (data?.error) {
      setSendError(data.error);
      await loadHistory();
      return;
    }

    const failed = data?.failedCount ?? 0;
    setSuccess(
      `Send complete: ${data?.sentCount ?? 0} sent, ${failed} failed out of ${data?.recipientCount ?? 0}.`
    );
    await loadHistory();
  }

  async function selectMessage(message: SmsMessage, filter: RecipientFilter = 'all') {
    const requestId = ++recipientRequestRef.current;
    setSelectedMessage(message);
    setRecipientFilter(filter);
    setRecipients([]);
    setRecipientLoading(true);
    setLoadError('');
    const supabase = createClient();
    const { data, error } = await fetchAllPages<SmsRecipient>((from, to) =>
      supabase
        .from('sms_recipients')
        .select('id, phone, status, error, cost')
        .eq('message_id', message.id)
        .order('id')
        .range(from, to)
    );
    if (requestId !== recipientRequestRef.current) return;
    setRecipientLoading(false);
    if (error) {
      setLoadError(error);
      return;
    }
    const rows = [...data];
    // Failed first so carrier rejects are easy to spot.
    rows.sort((a, b) => Number(b.status === 'failed') - Number(a.status === 'failed'));
    setRecipients(rows);
  }

  return (
    <>
      <main className="mx-auto max-w-[1400px] space-y-8 p-4 md:px-10 md:py-8">
        <div className="space-y-1">
          <h2 className="text-xl font-semibold">Messages</h2>
          <p className="text-sm text-muted-foreground">
            Send patient SMS and review delivery results.
          </p>
        </div>

        <section className="space-y-2">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {[
              {
                icon: MessageSquare,
                label: 'Campaigns',
                value: String(smsStats.campaigns),
                sub: 'Send batches',
              },
              {
                icon: CheckCircle2,
                label: 'Successful',
                value: String(smsStats.sent),
                sub: 'Accepted or delivered',
              },
              {
                icon: CircleX,
                label: 'Failed',
                value: String(smsStats.failed),
                sub: 'Could not be delivered',
              },
              {
                icon: Send,
                label: 'Recipients',
                value: String(smsStats.attempted),
                sub: 'Total send attempts',
              },
            ].map((stat) => {
              const Icon = stat.icon;
              return (
                <Card
                  key={stat.label}
                  size="sm"
                  className="transition-[transform,box-shadow,border-color,background-color] duration-200 ease-[var(--ease-out)] will-change-transform hover:-translate-y-0.5 hover:border-primary/25 hover:bg-accent/40 hover:shadow-sm active:scale-[0.97] active:shadow-none"
                >
                  <CardContent className="space-y-2">
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Icon className="size-3.5 shrink-0" />
                      {stat.label}
                    </p>
                    {loading ? (
                      <Skeleton className="h-7 w-14" />
                    ) : (
                      <p className="text-2xl font-semibold tabular-nums tracking-tight">{stat.value}</p>
                    )}
                    <p className="text-[11px] text-muted-foreground">{stat.sub}</p>
                  </CardContent>
                </Card>
              );
            })}
          </div>
          <p className="text-xs text-muted-foreground">
            Failed updates when a message is refused up front or when Africa&apos;s Talking later
            reports that delivery did not reach the phone.
          </p>
        </section>

        {sandbox ? (
          <Alert className="border-amber-300 bg-amber-50 text-amber-950">
            <AlertTitle>Test mode (Africa&apos;s Talking sandbox)</AlertTitle>
            <AlertDescription>
              Messages are sent to the sandbox simulator, not to real phones.
            </AlertDescription>
          </Alert>
        ) : null}
        {statusError ? (
          <Alert variant="destructive">
            <AlertTitle>SMS status unavailable</AlertTitle>
            <AlertDescription>{statusError}</AlertDescription>
          </Alert>
        ) : null}
        {loadError ? (
          <Alert variant="destructive">
            <AlertDescription>{loadError}</AlertDescription>
          </Alert>
        ) : null}

        <Card className="max-w-2xl border">
          <CardHeader className="space-y-1 pb-3">
            <CardTitle className="text-base font-semibold">Compose message</CardTitle>
            <CardDescription>
              Do-not-message patients are skipped. Use latest import for everyone from the last
              Excel upload, including returning patients.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Tabs value={kind} onValueChange={(value) => changeKind(value ?? 'broadcast')}>
              <TabsList className="grid h-auto w-full grid-cols-3 sm:w-fit">
                <TabsTrigger value="broadcast">Broadcast</TabsTrigger>
                <TabsTrigger value="single">Single</TabsTrigger>
                <TabsTrigger value="feedback_invite">Feedback invite</TabsTrigger>
              </TabsList>
            </Tabs>

            {kind === 'single' ? (
              <div className="grid gap-2 sm:max-w-md">
                <Label htmlFor="message-patient-search">Patient</Label>
                {selectedPatient ? (
                  <div className="flex items-center gap-2 rounded-lg border border-input bg-background px-2.5 py-1.5">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{selectedPatient.name}</p>
                      <p className="truncate text-xs text-muted-foreground">{selectedPatient.phone}</p>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label="Clear selected patient"
                      onClick={clearSelectedPatient}
                    >
                      <X className="size-4" />
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <div className="relative">
                      <Search
                        aria-hidden
                        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                      />
                      <Input
                        id="message-patient-search"
                        value={patientQuery}
                        onChange={(event) => setPatientQuery(event.target.value)}
                        placeholder="Search by name or phone"
                        className="pl-8"
                        autoComplete="off"
                      />
                      {patientQuery.trim() ? (
                        <div className="absolute top-full z-20 mt-1 max-h-56 w-full overflow-auto rounded-lg border bg-popover shadow-sm">
                          {patientMatches.length ? (
                            <ul className="py-1">
                              {patientMatches.map((patient) => (
                                <li key={patient.id}>
                                  <button
                                    type="button"
                                    className="flex w-full flex-col items-start gap-0.5 px-3 py-2 text-left transition-colors duration-150 ease-[var(--ease-out)] hover:bg-accent active:scale-[0.99]"
                                    onClick={() => selectPatient(patient)}
                                  >
                                    <span className="text-sm font-medium">{patient.name}</span>
                                    <span className="text-xs text-muted-foreground">
                                      {patient.phone}
                                    </span>
                                  </button>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <p className="px-3 py-3 text-sm text-muted-foreground">
                              No patients match “{patientQuery.trim()}”.
                            </p>
                          )}
                        </div>
                      ) : null}
                    </div>
                    {!patientQuery.trim() ? (
                      <p className="text-xs text-muted-foreground">
                        Type a name or number to find a patient.
                      </p>
                    ) : null}
                  </div>
                )}
              </div>
            ) : (
              <div className="grid gap-3 sm:max-w-md">
                <div className="grid gap-2">
                  <Label htmlFor="message-audience">Audience</Label>
                  <Select
                    value={audience}
                    onValueChange={(value) => setAudience((value as Audience) ?? 'all')}
                  >
                    <SelectTrigger id="message-audience" className="w-full">
                      <SelectValue placeholder="Choose audience" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All eligible patients</SelectItem>
                      <SelectItem value="never_messaged">Never messaged</SelectItem>
                      <SelectItem value="latest_import">Latest import</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <p className="text-sm text-muted-foreground">
                  {loading
                    ? 'Loading eligible recipients…'
                    : audience === 'never_messaged'
                      ? `${eligibleCount} never-messaged patient${eligibleCount === 1 ? '' : 's'}`
                      : audience === 'latest_import'
                        ? `${eligibleCount} from latest import${
                            latestImportFilename ? ` (${latestImportFilename})` : ''
                          }`
                        : `${eligibleCount} eligible patient${eligibleCount === 1 ? '' : 's'}`}
                </p>
              </div>
            )}

            <div className="grid gap-2">
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="message-body">Message</Label>
                <span
                  className={`text-xs font-medium ${parts.parts > 3 ? 'text-destructive' : 'text-muted-foreground'}`}
                >
                  {parts.parts}/3 parts · {parts.encoding.toUpperCase()}
                </span>
              </div>
              <textarea
                id="message-body"
                value={body}
                onChange={(event) => setBody(event.target.value)}
                rows={3}
                placeholder="Write your message"
                className="min-h-24 w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
              />
              {parts.parts > 3 ? (
                <p className="text-xs text-destructive">Shorten this message to 3 SMS parts or fewer.</p>
              ) : null}
            </div>

                          <div className="grid gap-2">
                            <Label htmlFor="message-scheduled-at">Schedule for later</Label>
                            <Input
                              id="message-scheduled-at"
                              type="datetime-local"
                              value={scheduledAt}
                              onChange={(event) => setScheduledAt(event.target.value)}
                              className="w-full sm:max-w-md"
                              min={localDateTimeMin()}
                            />
                            {scheduledAt && (
                              <p className="text-xs text-muted-foreground">
                                Scheduled for {new Date(scheduledAt).toLocaleString()}
                              </p>
                            )}
                          </div>

            {sendError ? (
              <Alert variant="destructive">
                <AlertDescription>{sendError}</AlertDescription>
              </Alert>
            ) : null}
            {success ? (
              <Alert>
                <AlertDescription>{success}</AlertDescription>
              </Alert>
            ) : null}
            {!canSend && !sending && sendBlockedReason ? (
              <p className="text-sm text-muted-foreground">{sendBlockedReason}</p>
            ) : null}

            <Button
              disabled={!canSend}
              onClick={() => (needsConfirmation ? setConfirmOpen(true) : sendMessage())}
            >
              <Send data-icon="inline-start" />
              {sending
                ? 'Sending…'
                            : isScheduled
                              ? kind === 'single'
                                ? 'Schedule message'
                                : `Schedule for ${eligibleCount || 0}`
                              : kind === 'single'
                                ? 'Send message'
                                : `Send to ${eligibleCount || 0}`}
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Message history</CardTitle>
            <CardDescription>Choose a message to inspect recipient delivery results.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Phone</TableHead>
                  <TableHead>Message</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Sent / Failed / Total</TableHead>
                                <TableHead>Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {pagedMessages.map((message) => {
                  const isScheduled = message.status === 'scheduled';
                  const phoneText =
                    isScheduled && !message.sms_recipients?.length
                      ? `${message.recipient_count} waiting`
                      : phonesLabel(message.sms_recipients);
                  return (
                    <TableRow
                      key={message.id}
                      tabIndex={0}
                      role="button"
                      aria-label={`Inspect ${kindLabel(message.kind)} sent ${new Date(message.created_at).toLocaleString()}`}
                      className="cursor-pointer"
                      data-state={selectedMessage?.id === message.id ? 'selected' : undefined}
                      onClick={() => selectMessage(message)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          selectMessage(message);
                        }
                      }}
                    >
                      <TableCell className="whitespace-normal">
                        <div className="flex min-w-[11rem] flex-col gap-0.5">
                          <span>{new Date(message.created_at).toLocaleString()}</span>
                          {isScheduled && message.scheduled_at ? (
                            <span className="text-xs text-muted-foreground">
                              Sends {new Date(message.scheduled_at).toLocaleString()}
                            </span>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell>{kindLabel(message.kind)}</TableCell>
                      <TableCell className="max-w-[12rem] truncate" title={phoneText}>
                        {phoneText}
                      </TableCell>
                      <TableCell className="max-w-sm truncate" title={message.body}>
                        {message.body}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            message.status === 'failed' || message.failed_count > 0
                              ? 'destructive'
                              : message.status === 'scheduled'
                                ? 'outline'
                                : 'secondary'
                          }
                        >
                          {statusLabel(message.status)}
                          {message.failed_count > 0 ? ` · ${message.failed_count} failed` : ''}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {message.sent_count} / {message.failed_count} / {message.recipient_count}
                      </TableCell>
                      <TableCell>
                        {isScheduled ? (
                          <div className="flex items-center justify-end gap-1">
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={sending}
                              onClick={(event) => {
                                event.stopPropagation();
                                setSendNowTarget(message);
                              }}
                            >
                              Send now
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={sending}
                              onClick={(event) => {
                                event.stopPropagation();
                                cancelScheduledMessage(message.id);
                              }}
                              className="text-destructive hover:text-destructive"
                            >
                              Cancel
                            </Button>
                          </div>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            {!loading && !messages.length ? (
              <p className="py-8 text-center text-sm text-muted-foreground">No messages sent yet.</p>
            ) : null}
            {messages.length ? (
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-sm text-muted-foreground">
                  Page {historyPage + 1} of {historyPageCount} · showing{' '}
                  {historyPage * HISTORY_PAGE_SIZE + 1}–
                  {Math.min((historyPage + 1) * HISTORY_PAGE_SIZE, messages.length)} of{' '}
                  {messages.length}
                </p>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={historyPage === 0}
                    onClick={() => setHistoryPage((page) => Math.max(0, page - 1))}
                  >
                    Previous
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={historyPage >= historyPageCount - 1}
                    onClick={() =>
                      setHistoryPage((page) => Math.min(historyPageCount - 1, page + 1))
                    }
                  >
                    Next
                  </Button>
                </div>
              </div>
            ) : null}
          </CardContent>
        </Card>

        {selectedMessage ? (
          <Card>
            <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <CardTitle>Recipients</CardTitle>
                <CardDescription>
                  Results for {kindLabel(selectedMessage.kind).toLowerCase()} sent{' '}
                  {new Date(selectedMessage.created_at).toLocaleString()}.
                  {failedRecipientCount
                    ? ` ${failedRecipientCount} could not be delivered.`
                    : ''}{' '}
                  Status here updates when Africa&apos;s Talking confirms delivery or reports a
                  failure.
                </CardDescription>
              </div>
              <Select
                value={recipientFilter}
                onValueChange={(value) => setRecipientFilter((value as RecipientFilter) ?? 'all')}
              >
                <SelectTrigger className="w-full sm:w-44" aria-label="Filter recipients by status">
                  <SelectValue placeholder="Filter status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All recipients</SelectItem>
                  <SelectItem value="failed">Failed only</SelectItem>
                  <SelectItem value="sent">Sent only</SelectItem>
                </SelectContent>
              </Select>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Phone</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Cost</TableHead>
                    <TableHead>Error</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredRecipients.map((recipient) => (
                    <TableRow key={recipient.id}>
                      <TableCell className="font-medium">{recipient.phone}</TableCell>
                      <TableCell>
                        <Badge variant={recipient.status === 'failed' ? 'destructive' : 'secondary'}>
                          {recipient.status}
                        </Badge>
                      </TableCell>
                      <TableCell>{recipient.cost ?? '—'}</TableCell>
                      <TableCell className="max-w-md whitespace-normal">
                        {recipient.error ?? '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {!recipientLoading && !filteredRecipients.length ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  {recipients.length
                    ? `No ${recipientFilter} recipients for this message.`
                    : 'No recipient records found.'}
                </p>
              ) : null}
              {recipientLoading ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  Loading recipients…
                </p>
              ) : null}
            </CardContent>
          </Card>
        ) : null}
      </main>

      <AlertDialog open={!!sendNowTarget} onOpenChange={(open) => !open && setSendNowTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Send this message now to {sendNowTarget?.recipient_count ?? 0} patients?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This skips the scheduled time and sends immediately. Patients marked do not message
              are still skipped.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={sending}>Keep scheduled</AlertDialogCancel>
            <AlertDialogAction
              disabled={sending || !sendNowTarget}
              onClick={(event) => {
                event.preventDefault();
                if (sendNowTarget) void sendScheduledNow(sendNowTarget);
              }}
            >
              {sending ? 'Sending…' : 'Send now'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Send to {eligibleCount} patients?</AlertDialogTitle>
            <AlertDialogDescription>
              {audience === 'never_messaged'
                ? `This ${kindLabel(kind).toLowerCase()} will go only to patients who have never received a successful SMS.`
                : audience === 'latest_import'
                  ? `This ${kindLabel(kind).toLowerCase()} will go to everyone from the latest patient import${
                      latestImportFilename ? ` (${latestImportFilename})` : ''
                    }, including returning patients.`
                  : `This ${kindLabel(kind).toLowerCase()} will be sent to every eligible patient.`}{' '}
              Patients marked do not message are excluded.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={sending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={sending}
              onClick={(event) => {
                event.preventDefault();
                setConfirmOpen(false);
                sendMessage();
              }}
            >
              {sending ? 'Sending…' : `Send to ${eligibleCount}`}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
