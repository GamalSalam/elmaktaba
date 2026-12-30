-- =====================================================================
-- 0004_policies.sql
-- الصلاحيات + Row Level Security + سياسات Storage
-- القاعدة: لا يصل anon إلى أي جدول أساسي؛ authenticated لا يكتب في
-- الجداول الحساسة إلا عبر RPC؛ RLS مفعّل على كل الجداول.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) سحب كل الصلاحيات الافتراضية أولاً
-- ---------------------------------------------------------------------
revoke all on all tables    in schema public from public;
revoke all on all tables    in schema public from anon;
revoke all on all tables    in schema public from authenticated;

revoke all on all sequences in schema public from public;
revoke all on all sequences in schema public from anon;
revoke all on all sequences in schema public from authenticated;

revoke all on all functions in schema public from public;
revoke all on all functions in schema public from anon;
revoke all on all functions in schema public from authenticated;

revoke all on all functions in schema private from public;
revoke all on all functions in schema private from anon;
revoke all on all functions in schema private from authenticated;

revoke create on schema public from public;
revoke create on schema public from anon;
revoke create on schema public from authenticated;

-- ---------------------------------------------------------------------
-- 2) الصلاحيات الأساسية
-- ---------------------------------------------------------------------
grant usage on schema public to anon, authenticated;
grant usage on schema private to authenticated;

-- الدالة المساعدة المستخدمة داخل سياسات RLS (تُنفَّذ بصلاحيات مالكها).
grant execute on function private.is_admin() to authenticated;

-- القراءة العامة: من العروض فقط (بدون أي أعمدة مخزون داخلية).
grant select on
  public.products_public,
  public.categories_public,
  public.payment_methods_public,
  public.settings_public
to anon, authenticated;

-- قراءة الجداول للمدير (RLS يقيّد الصفوف على is_admin()).
grant select on
  public.admin_users,
  public.settings,
  public.categories,
  public.products,
  public.customers,
  public.payment_methods,
  public.orders,
  public.order_items,
  public.inventory_transactions,
  public.sales,
  public.installment_contracts,
  public.payments,
  public.audit_logs
to authenticated;

-- كتابة مباشرة (عبر RLS) للجداول غير المالية فقط.
grant insert, update, delete on
  public.categories,
  public.payment_methods,
  public.settings
to authenticated;

-- العميل: يسمح للمدير بتصحيح الاسم/العنوان/رقم الواتساب فقط.
grant update (name, address, whatsapp_number) on public.customers to authenticated;

-- ملاحظة: لا توجد أي صلاحيات INSERT/UPDATE/DELETE لـ anon أو authenticated
-- على: products, orders, order_items, inventory_transactions, sales,
-- installment_contracts, payments, audit_logs, admin_users.
-- كل الكتابة عليها تتم عبر دوال SECURITY DEFINER في 0003.

-- ---------------------------------------------------------------------
-- 3) تفعيل RLS على جميع الجداول
-- ---------------------------------------------------------------------
alter table public.admin_users              enable row level security;
alter table public.settings                 enable row level security;
alter table public.categories               enable row level security;
alter table public.products                 enable row level security;
alter table public.customers                enable row level security;
alter table public.payment_methods          enable row level security;
alter table public.orders                   enable row level security;
alter table public.order_items              enable row level security;
alter table public.inventory_transactions   enable row level security;
alter table public.sales                    enable row level security;
alter table public.installment_contracts    enable row level security;
alter table public.payments                 enable row level security;
alter table public.audit_logs               enable row level security;

-- ---------------------------------------------------------------------
-- 4) سياسات RLS (للمدير فقط؛ لا توجد سياسات لـ anon على الجداول)
-- ---------------------------------------------------------------------

-- admin_users: كل مستخدم مصادق يرى صفّه فقط (وظيفة is_admin تتجاوز RLS كمالك).
create policy admin_users_select_own
  on public.admin_users
  for select
  to authenticated
  using (user_id = (select auth.uid()));

-- settings / categories / payment_methods: إدارة كاملة للمدير.
create policy settings_admin_all
  on public.settings
  for all
  to authenticated
  using (private.is_admin())
  with check (private.is_admin());

create policy categories_admin_all
  on public.categories
  for all
  to authenticated
  using (private.is_admin())
  with check (private.is_admin());

create policy payment_methods_admin_all
  on public.payment_methods
  for all
  to authenticated
  using (private.is_admin())
  with check (private.is_admin());

-- products: قراءة فقط عبر RLS؛ الكتابة عبر RPC.
create policy products_admin_select
  on public.products
  for select
  to authenticated
  using (private.is_admin());

-- customers: قراءة + تعديل بيانات الاتصال فقط.
create policy customers_admin_select
  on public.customers
  for select
  to authenticated
  using (private.is_admin());

create policy customers_admin_update
  on public.customers
  for update
  to authenticated
  using (private.is_admin())
  with check (private.is_admin());

-- الجداول الحساسة: قراءة فقط للمدير.
create policy orders_admin_select
  on public.orders
  for select
  to authenticated
  using (private.is_admin());

create policy order_items_admin_select
  on public.order_items
  for select
  to authenticated
  using (private.is_admin());

create policy inventory_transactions_admin_select
  on public.inventory_transactions
  for select
  to authenticated
  using (private.is_admin());

create policy sales_admin_select
  on public.sales
  for select
  to authenticated
  using (private.is_admin());

create policy installment_contracts_admin_select
  on public.installment_contracts
  for select
  to authenticated
  using (private.is_admin());

create policy payments_admin_select
  on public.payments
  for select
  to authenticated
  using (private.is_admin());

create policy audit_logs_admin_select
  on public.audit_logs
  for select
  to authenticated
  using (private.is_admin());

-- ---------------------------------------------------------------------
-- 5) صلاحيات تنفيذ الدوال (RPC) المكشوفة عبر PostgREST
-- ---------------------------------------------------------------------
grant execute on function public.create_order(text, text, uuid, text, jsonb, uuid) to anon, authenticated;

grant execute on function public.whoami() to authenticated;
grant execute on function public.start_order_review(uuid) to authenticated;
grant execute on function public.approve_order(uuid, jsonb, integer) to authenticated;
grant execute on function public.reject_order(uuid, text) to authenticated;
grant execute on function public.cancel_order(uuid, text) to authenticated;
grant execute on function public.mark_payment_submitted(uuid) to authenticated;
grant execute on function public.confirm_payment(uuid, numeric, uuid, timestamptz, text, uuid) to authenticated;
grant execute on function public.confirm_sale_cash(uuid) to authenticated;
grant execute on function public.confirm_sale_installment(uuid, numeric, uuid, date, date, text, uuid) to authenticated;
grant execute on function public.record_installment_payment(uuid, numeric, uuid, timestamptz, text, uuid) to authenticated;
grant execute on function public.reverse_payment(uuid, text, uuid) to authenticated;
grant execute on function public.update_fulfillment_status(uuid, text) to authenticated;
grant execute on function public.adjust_inventory(uuid, integer, integer, text, uuid) to authenticated;
grant execute on function public.create_product(text, text, text, uuid, numeric, integer, boolean, boolean, text) to authenticated;
grant execute on function public.update_product(uuid, text, text, text, uuid, numeric, boolean, boolean, text) to authenticated;
grant execute on function public.import_products(jsonb) to authenticated;
grant execute on function public.expire_reservations() to authenticated;

-- ---------------------------------------------------------------------
-- 6) Storage: صور المنتجات
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'product-images',
  'product-images',
  true,
  2097152, -- 2MB
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- القراءة العامة تتم عبر الرابط العام للـ bucket (public).
-- الإدارة (عرض/رفع/تعديل/حذف) للمدير فقط.
drop policy if exists product_images_admin_select on storage.objects;
drop policy if exists product_images_admin_insert on storage.objects;
drop policy if exists product_images_admin_update on storage.objects;
drop policy if exists product_images_admin_delete on storage.objects;

create policy product_images_admin_select
  on storage.objects
  for select
  to authenticated
  using (bucket_id = 'product-images' and private.is_admin());

create policy product_images_admin_insert
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'product-images' and private.is_admin());

create policy product_images_admin_update
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'product-images' and private.is_admin())
  with check (bucket_id = 'product-images' and private.is_admin());

create policy product_images_admin_delete
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'product-images' and private.is_admin());
