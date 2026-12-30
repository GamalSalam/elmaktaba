-- =====================================================================
-- 0005_seed.sql
-- تهيئة حقيقية فقط (بدون بيانات وهمية):
--   * صف الإعدادات الوحيد.
--   * طرق الدفع الأساسية (يمكن للمدير تعديلها/تعطيلها/إضافة غيرها).
-- لا توجد منتجات أو عملاء أو طلبات تجريبية.
-- =====================================================================

insert into public.settings (
  id, store_name, store_whatsapp, store_address, currency,
  reservation_hold_hours, low_stock_threshold, whatsapp_templates
)
values (
  1, 'المكتبة', '', null, 'EGP',
  24, 5, '{}'::jsonb
)
on conflict (id) do nothing;

insert into public.payment_methods (name, instructions, sort_order)
values
  ('نقداً', '', 1),
  ('Vodafone Cash', '', 2),
  ('InstaPay', '', 3),
  ('تحويل بنكي', '', 4)
on conflict do nothing;
