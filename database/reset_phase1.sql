-- =====================================================================
-- reset_phase1.sql — إعادة ضبط كائنات المرحلة الأولى (لمشروع جديد فقط!)
-- ---------------------------------------------------------------------
-- ⚠️ تحذير: هذا الملف يحذف كل جداول وعروض ودوال المرحلة الأولى وبياناتها.
--    استخدمه فقط إذا كنت بدأت للتو ولم تُدخل أي بيانات حقيقية (عملاء/منتجات).
--
-- متى تستخدمه؟
--   إذا ظهر خطأ مثل: relation "admin_users" already exists
--   أو أي خطأ أثناء تنفيذ ملفات 0001–0005، ثم أردت البدء من جديد بشكل نظيف.
--
-- الطريقة:
--   1) الصق هذا الملف كاملاً في Supabase SQL Editor واضغط Run.
--      المتوقع: Success. No rows returned
--   2) ثم نفّذ ملفات الترحيل بالترتيب: 0001 ← 0002 ← 0003 ← 0004 ← 0005
--      (كل ملف في تبويب New query جديد، والصق الملف كاملاً ثم Run).
-- =====================================================================

-- 1) سياسات Storage التي أنشأها 0004 (نُبقي الـ bucket نفسه؛ 0004 يحدّثه تلقائياً)
drop policy if exists product_images_admin_select on storage.objects;
drop policy if exists product_images_admin_insert on storage.objects;
drop policy if exists product_images_admin_update on storage.objects;
drop policy if exists product_images_admin_delete on storage.objects;

-- 2) العروض العامة
drop view if exists public.products_public cascade;
drop view if exists public.categories_public cascade;
drop view if exists public.payment_methods_public cascade;
drop view if exists public.settings_public cascade;

-- 3) الدوال العامة (المكشوفة عبر RPC) — نحذف دوالنا فقط بأسمائها
do $$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = any (array[
        'whoami', 'create_order', 'start_order_review', 'approve_order', 'reject_order',
        'cancel_order', 'mark_payment_submitted', 'confirm_payment', 'confirm_sale_cash',
        'confirm_sale_installment', 'record_installment_payment', 'reverse_payment',
        'update_fulfillment_status', 'adjust_inventory', 'create_product', 'update_product',
        'import_products', 'expire_reservations'
      ])
  loop
    execute format('drop function if exists %s cascade', r.sig);
  end loop;
end;
$$;

-- 4) الجداول (cascade يحذف الفهارس والـ triggers المرتبطة بها)
drop table if exists public.audit_logs cascade;
drop table if exists public.payments cascade;
drop table if exists public.installment_contracts cascade;
drop table if exists public.sales cascade;
drop table if exists public.inventory_transactions cascade;
drop table if exists public.order_items cascade;
drop table if exists public.orders cascade;
drop table if exists public.payment_methods cascade;
drop table if exists public.customers cascade;
drop table if exists public.products cascade;
drop table if exists public.categories cascade;
drop table if exists public.settings cascade;
drop table if exists public.admin_users cascade;

-- 5) التسلسلات
drop sequence if exists public.order_number_seq;
drop sequence if exists public.contract_number_seq;
drop sequence if exists public.sale_number_seq;
drop sequence if exists public.receipt_number_seq;

-- 6) الـ schema الداخلي وكل دواله
drop schema if exists private cascade;

-- تأكيد التحديث لذاكرة PostgREST
notify pgrst, 'reload schema';
