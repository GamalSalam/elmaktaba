-- =====================================================================
-- 0001_schema.sql
-- نظام إدارة ومبيعات المكتبة — الجداول والقيود والفهارس والتسلسلات
-- يُنفَّذ مرة واحدة في Supabase SQL Editor (أو psql) بترتيب الملفات.
-- ملاحظات:
--   * جميع القيم المالية NUMERIC(14,2) وليست FLOAT.
--   * جميع التواريخ TIMESTAMPTZ عدا تواريخ بداية/استحقاق العقد (DATE).
--   * لا توجد بيانات وهمية: الجداول تُنشأ فارغة عدا الإعدادات.
-- =====================================================================

-- Schema داخلي للدوال غير المكشوفة عبر الـ API.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 1) دوال مساعدة عامة (Triggers)
-- ---------------------------------------------------------------------

-- تحديث updated_at تلقائياً.
create or replace function private.set_updated_at()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------
-- 2) الجداول
-- ---------------------------------------------------------------------

-- المديرون المصرح لهم (يُدرج المدير الأول يدوياً من SQL Editor).
create table public.admin_users (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  full_name  text,
  created_at timestamptz not null default now()
);

-- إعدادات المتجر (صف واحد فقط id = 1).
create table public.settings (
  id                     smallint primary key default 1 check (id = 1),
  store_name             text not null default 'المكتبة' check (char_length(btrim(store_name)) between 1 and 150),
  store_whatsapp         text not null default '',
  store_address          text,
  currency               text not null default 'EGP',
  store_logo_path        text,
  reservation_hold_hours integer not null default 24 check (reservation_hold_hours between 1 and 720),
  low_stock_threshold    integer not null default 5 check (low_stock_threshold >= 0),
  whatsapp_templates     jsonb not null default '{}'::jsonb check (jsonb_typeof(whatsapp_templates) = 'object'),
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);

-- التصنيفات.
create table public.categories (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(btrim(name)) between 1 and 100),
  sort_order integer not null default 0,
  is_active  boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index categories_name_unique_ci on public.categories (lower(btrim(name)));

-- المنتجات.
--   stock_quantity    = الرصيد الفعلي بالمخزن (يشمل المحجوز)
--   reserved_quantity = محجوز لطلبات تم اعتمادها ولم تُبع/تُلغَ
--   sold_quantity     = إجمالي المباع تاريخياً
--   المتاح            = stock_quantity - reserved_quantity (محسوب دائماً)
create table public.products (
  id                uuid primary key default gen_random_uuid(),
  sku               text not null check (char_length(btrim(sku)) between 1 and 64),
  name              text not null check (char_length(btrim(name)) between 1 and 200),
  description       text,
  category_id       uuid references public.categories(id) on delete set null,
  image_path        text,
  sale_price        numeric(14,2) not null check (sale_price >= 0),
  stock_quantity    integer not null default 0 check (stock_quantity >= 0),
  reserved_quantity integer not null default 0 check (reserved_quantity >= 0),
  sold_quantity     integer not null default 0 check (sold_quantity >= 0),
  is_active         boolean not null default true,
  is_featured       boolean not null default false,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint products_reserved_le_stock check (reserved_quantity <= stock_quantity)
);
create unique index products_sku_unique_ci on public.products (upper(btrim(sku)));
create index products_category_idx on public.products (category_id);
create index products_active_featured_idx on public.products (is_active, is_featured);

-- العملاء (بدون حساب تسجيل دخول؛ يُطابقون برقم الواتساب).
create table public.customers (
  id               uuid primary key default gen_random_uuid(),
  name             text not null check (char_length(btrim(name)) between 1 and 150),
  whatsapp_number  text not null check (whatsapp_number ~ '^[0-9]{8,15}$'),
  address          text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint customers_whatsapp_unique unique (whatsapp_number)
);

-- طرق الدفع (قابلة للإدارة من اللوحة).
create table public.payment_methods (
  id           uuid primary key default gen_random_uuid(),
  name         text not null check (char_length(btrim(name)) between 1 and 80),
  instructions text,
  sort_order   integer not null default 0,
  is_active    boolean not null default true,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create unique index payment_methods_name_unique_ci on public.payment_methods (lower(btrim(name)));

-- الطلبات.
--   payment_status: unpaid | pending_review | paid | partial (للتقسيط)
create table public.orders (
  id                     uuid primary key default gen_random_uuid(),
  order_number           text not null unique,
  idempotency_key        uuid not null unique,
  customer_id            uuid not null references public.customers(id) on delete restrict,
  order_status           text not null default 'new'
                         check (order_status in (
                           'new','reviewing','awaiting_payment','payment_submitted',
                           'payment_confirmed','sale_confirmed','preparing','ready',
                           'delivered','rejected','cancelled'
                         )),
  payment_status         text not null default 'unpaid'
                         check (payment_status in ('unpaid','pending_review','paid','partial')),
  payment_method_id      uuid references public.payment_methods(id) on delete set null,
  payment_method_name    text not null,
  total_amount           numeric(14,2) not null default 0 check (total_amount >= 0),
  approved_amount        numeric(14,2) check (approved_amount is null or approved_amount >= 0),
  notes                  text,
  reservation_expires_at timestamptz,
  approved_at            timestamptz,
  sale_confirmed_at      timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create index orders_status_idx on public.orders (order_status);
create index orders_created_at_idx on public.orders (created_at desc);
create index orders_customer_idx on public.orders (customer_id);

-- بنود الطلب (مع Snapshots للاسم والكود والسعر وقت الطلب).
create table public.order_items (
  id                   uuid primary key default gen_random_uuid(),
  order_id             uuid not null references public.orders(id) on delete cascade,
  product_id           uuid not null references public.products(id) on delete restrict,
  product_name_snapshot text not null,
  sku_snapshot          text not null,
  unit_price_snapshot   numeric(14,2) not null check (unit_price_snapshot >= 0),
  quantity_requested    integer not null check (quantity_requested > 0),
  quantity_approved     integer not null default 0 check (quantity_approved >= 0),
  quantity_reserved     integer not null default 0 check (quantity_reserved >= 0),
  line_total            numeric(14,2) not null default 0 check (line_total >= 0),
  item_status           text not null default 'pending'
                        check (item_status in ('pending','reserved','rejected','released','sold')),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint order_items_order_product_unique unique (order_id, product_id),
  constraint order_items_approved_le_requested check (quantity_approved <= quantity_requested),
  constraint order_items_reserved_le_approved check (quantity_reserved <= quantity_approved)
);
create index order_items_order_idx on public.order_items (order_id);
create index order_items_product_idx on public.order_items (product_id);

-- سجل حركات المخزون (إدخال فقط، غير قابل للتعديل).
create table public.inventory_transactions (
  id               uuid primary key default gen_random_uuid(),
  product_id       uuid not null references public.products(id) on delete restrict,
  transaction_type text not null check (transaction_type in (
                     'opening','adjustment_in','adjustment_out',
                     'reserve','release','release_expired','sale'
                   )),
  quantity         integer not null check (quantity > 0),
  stock_after      integer not null check (stock_after >= 0),
  reserved_after   integer not null check (reserved_after >= 0 and reserved_after <= stock_after),
  order_id         uuid references public.orders(id) on delete set null,
  idempotency_key  uuid unique,
  notes            text,
  created_by       uuid,
  created_at       timestamptz not null default now()
);
create index inventory_transactions_product_idx on public.inventory_transactions (product_id, created_at desc);
create index inventory_transactions_order_idx on public.inventory_transactions (order_id);
-- ضمانة إضافية: لا يمكن خصم بيع لنفس المنتج في نفس الطلب مرتين.
create unique index inventory_transactions_one_sale_per_order_product
  on public.inventory_transactions (order_id, product_id)
  where (transaction_type = 'sale');

-- سجل البيع الثابت (سطر واحد لكل طلب مؤكد).
create table public.sales (
  id           uuid primary key default gen_random_uuid(),
  sale_number  text not null unique,
  order_id     uuid not null unique references public.orders(id) on delete restrict,
  sale_type    text not null check (sale_type in ('direct','installment')),
  total_amount numeric(14,2) not null check (total_amount > 0),
  sold_at      timestamptz not null default now(),
  sold_by      uuid,
  created_at   timestamptz not null default now()
);
create index sales_sold_at_idx on public.sales (sold_at);

-- عقود التقسيط (عقد واحد لكل طلب، يُنشأ مع تأكيد البيع).
create table public.installment_contracts (
  id              uuid primary key default gen_random_uuid(),
  contract_number text not null unique,
  order_id        uuid not null unique references public.orders(id) on delete restrict,
  customer_id     uuid not null references public.customers(id) on delete restrict,
  total_amount    numeric(14,2) not null check (total_amount > 0),
  down_payment    numeric(14,2) not null default 0 check (down_payment >= 0),
  financed_amount numeric(14,2) not null check (financed_amount >= 0),
  start_date      date not null default current_date,
  due_date        date,
  contract_status text not null default 'active' check (contract_status in ('active','completed','cancelled')),
  notes           text,
  idempotency_key uuid not null unique,
  created_by      uuid,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint installment_contracts_financed_check check (financed_amount = total_amount - down_payment),
  constraint installment_contracts_down_le_total check (down_payment <= total_amount),
  constraint installment_contracts_due_after_start check (due_date is null or due_date >= start_date)
);
create index installment_contracts_customer_idx on public.installment_contracts (customer_id);
create index installment_contracts_status_idx on public.installment_contracts (contract_status);

-- السجل المالي الموحد (إدخال فقط، لا تعديل ولا حذف).
--   entry_type = reversal هو الوحيد الذي يكون مبلغه سالباً.
create table public.payments (
  id                  uuid primary key default gen_random_uuid(),
  receipt_number      text not null unique,
  order_id            uuid not null references public.orders(id) on delete restrict,
  contract_id         uuid references public.installment_contracts(id) on delete restrict,
  amount              numeric(14,2) not null check (amount <> 0),
  entry_type          text not null check (entry_type in ('order_payment','down_payment','installment_payment','reversal')),
  payment_method_id   uuid references public.payment_methods(id) on delete set null,
  payment_method_name text,
  payment_date        timestamptz not null default now(),
  notes               text,
  idempotency_key     uuid not null unique,
  reversal_of         uuid unique references public.payments(id) on delete restrict,
  created_by          uuid,
  created_at          timestamptz not null default now(),
  constraint payments_sign_check check (
    (entry_type = 'reversal' and amount < 0) or (entry_type <> 'reversal' and amount > 0)
  ),
  constraint payments_reversal_ref_check check ((entry_type = 'reversal') = (reversal_of is not null)),
  constraint payments_contract_required_check check (
    (entry_type in ('down_payment','installment_payment') and contract_id is not null)
    or (entry_type = 'order_payment' and contract_id is null)
    or (entry_type = 'reversal')
  )
);
create index payments_order_idx on public.payments (order_id);
create index payments_contract_idx on public.payments (contract_id);
create index payments_payment_date_idx on public.payments (payment_date);

-- سجل العمليات الإدارية (إدخال فقط).
create table public.audit_logs (
  id             uuid primary key default gen_random_uuid(),
  admin_user_id  uuid,
  action         text not null,
  entity_type    text not null,
  entity_id      uuid,
  details        jsonb not null default '{}'::jsonb,
  created_at     timestamptz not null default now()
);
create index audit_logs_created_at_idx on public.audit_logs (created_at desc);
create index audit_logs_entity_idx on public.audit_logs (entity_type, entity_id);

-- ---------------------------------------------------------------------
-- 3) التسلسلات لأرقام المستندات
-- ---------------------------------------------------------------------
create sequence public.order_number_seq    start with 1;
create sequence public.contract_number_seq start with 1;
create sequence public.sale_number_seq     start with 1;
create sequence public.receipt_number_seq  start with 1;

-- ---------------------------------------------------------------------
-- 4) Triggers: updated_at + Audit للتغييرات المباشرة
-- ---------------------------------------------------------------------
create trigger settings_set_updated_at        before update on public.settings        for each row execute function private.set_updated_at();
create trigger categories_set_updated_at      before update on public.categories      for each row execute function private.set_updated_at();
create trigger products_set_updated_at        before update on public.products        for each row execute function private.set_updated_at();
create trigger customers_set_updated_at       before update on public.customers       for each row execute function private.set_updated_at();
create trigger payment_methods_set_updated_at before update on public.payment_methods for each row execute function private.set_updated_at();
create trigger orders_set_updated_at          before update on public.orders          for each row execute function private.set_updated_at();
create trigger order_items_set_updated_at     before update on public.order_items     for each row execute function private.set_updated_at();
create trigger installment_contracts_set_updated_at before update on public.installment_contracts for each row execute function private.set_updated_at();

-- Audit تلقائي للجداول التي تُدار مباشرة عبر RLS (categories / payment_methods / settings / customers).
create or replace function private.audit_table_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_entity_id uuid;
  v_action    text;
  v_details   jsonb;
  v_actor     uuid := auth.uid();
begin
  if tg_op = 'INSERT' then
    v_action := 'insert';
    v_entity_id := case when tg_table_name = 'settings' then null else new.id end;
    v_details := jsonb_build_object('table', tg_table_name, 'new', to_jsonb(new));
  elsif tg_op = 'UPDATE' then
    v_action := 'update';
    v_entity_id := case when tg_table_name = 'settings' then null else new.id end;
    v_details := jsonb_build_object('table', tg_table_name, 'old', to_jsonb(old), 'new', to_jsonb(new));
  else
    v_action := 'delete';
    v_entity_id := case when tg_table_name = 'settings' then null else old.id end;
    v_details := jsonb_build_object('table', tg_table_name, 'old', to_jsonb(old));
  end if;

  insert into public.audit_logs (admin_user_id, action, entity_type, entity_id, details)
  values (v_actor, v_action, tg_table_name, v_entity_id, v_details);

  return coalesce(new, old);
end;
$$;

create trigger categories_audit      after insert or update or delete on public.categories      for each row execute function private.audit_table_change();
create trigger payment_methods_audit after insert or update or delete on public.payment_methods for each row execute function private.audit_table_change();
create trigger settings_audit        after insert or update or delete on public.settings        for each row execute function private.audit_table_change();
create trigger customers_audit       after insert or update or delete on public.customers       for each row execute function private.audit_table_change();
