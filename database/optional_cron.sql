-- =====================================================================
-- optional_cron.sql  (اختياري — يُنفَّذ بعد الـ Migrations)
-- جدولة تحرير الحجوزات المنتهية تلقائياً كل 15 دقيقة عبر pg_cron.
-- ملاحظة: إن لم تفعّلها، يمكن تحرير الحجوزات المنتهية بفتح لوحة التحكم
-- (تستدعي expire_reservations) أو عند إعادة اعتماد الطلب نفسه.
-- =====================================================================

create extension if not exists pg_cron;

-- إزالة الجدولة القديمة إن وُجدت بنفس الاسم (لإعادة التنفيذ بأمان).
do $$
begin
  if exists (select 1 from cron.job where jobname = 'expire-reservations') then
    perform cron.unschedule('expire-reservations');
  end if;
end;
$$;

select cron.schedule(
  'expire-reservations',
  '*/15 * * * *',
  $$select private.expire_reservations_internal();$$
);

-- للتحقق من الجدولة:
-- select jobid, jobname, schedule, command, active from cron.job;
