-- Enable pg_cron extension (run once)
create extension if not exists pg_cron;

-- Schedule the scheduled-sms-send function to run every minute
-- This requires the CRON_SECRET to be set in Supabase Edge Function secrets
-- Replace <project-ref> with your actual Supabase project reference before running.
select cron.schedule(
  'send-scheduled-sms',
  '* * * * *', -- every minute
  $$
  select net.http_post(
    url := 'https://<project-ref>.supabase.co/functions/v1/scheduled-sms-send',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || current_setting('app.settings.cron_secret', true),
      'Content-Type', 'application/json'
    ),
    body := '{}'::jsonb
  ) as request_id;
  $$
);

-- To unschedule: select cron.unschedule('send-scheduled-sms');
-- To view scheduled jobs: select * from cron.job;
-- To view job run details: select * from cron.job_run_details order by start_time desc limit 10;