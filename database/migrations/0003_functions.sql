-- =====================================================================
-- 0003_functions.sql
-- الدوال المساعدة والدوال الذرّية (RPC) — الجزء الأول
-- كل الدوال الحساسة SECURITY DEFINER مع search_path = ''.
-- الصلاحيات (GRANT/REVOKE) تُضبط في 0004_policies.sql.
-- =====================================================================

-- ---------------------------------------------------------------------
-- أ) دوال داخلية (schema private — غير مكشوفة عبر PostgREST)
-- ---------------------------------------------------------------------

create or replace function private.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.admin_users a where a.user_id = auth.uid()
  );
$$;

create or replace function private.assert_admin()
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null
     or not exists (select 1 from public.admin_users a where a.user_id = v_uid) then
    raise exception 'غير مصرح: هذه العملية متاحة للمدير فقط' using errcode = '42501';
  end if;
  return v_uid;
end;
$$;

-- تطبيع رقم الواتساب: أرقام فقط مع كود الدولة (مصر افتراضياً).
create or replace function private.normalize_whatsapp(p_number text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v text := regexp_replace(coalesce(p_number, ''), '[^0-9]', '', 'g');
begin
  if v = '' then
    return null;
  end if;
  if left(v, 2) = '00' then
    v := substr(v, 3);
  end if;
  -- رقم محلي مصري 01xxxxxxxxx (11 رقماً) ← 201xxxxxxxxx
  if char_length(v) = 11 and left(v, 1) = '0' then
    v := '2' || v;
  -- 10 أرقام تبدأ بـ 1 (بدون الصفر البادئ) ← 20...
  elsif char_length(v) = 10 and left(v, 1) = '1' then
    v := '20' || v;
  end if;
  if v !~ '^[0-9]{8,15}$' then
    return null;
  end if;
  return v;
end;
$$;

create or replace function private.log_audit(
  p_action text,
  p_entity_type text,
  p_entity_id uuid,
  p_details jsonb default '{}'::jsonb
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.audit_logs (admin_user_id, action, entity_type, entity_id, details)
  values (auth.uid(), p_action, p_entity_type, p_entity_id, coalesce(p_details, '{}'::jsonb));
$$;

-- تحرير كل الكميات المحجوزة لطلب معيّن وتسجيل حركات مخزون.
-- يعيد إجمالي الكمية المحرَّرة. يفترض أن صف الطلب مقفول مسبقاً من المستدعي.
create or replace function private.release_order_reservations(
  p_order_id uuid,
  p_transaction_type text,
  p_note text,
  p_actor uuid,
  p_mark_item_status text default 'released'
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item          public.order_items%rowtype;
  v_product       public.products%rowtype;
  v_new_reserved  integer;
  v_released      integer := 0;
begin
  if p_transaction_type not in ('release', 'release_expired') then
    raise exception 'نوع حركة تحرير الحجز غير صالح' using errcode = '22023';
  end if;
  if p_mark_item_status not in ('released', 'rejected', 'pending') then
    raise exception 'حالة بند غير صالحة' using errcode = '22023';
  end if;

  for v_item in
    select * from public.order_items oi
    where oi.order_id = p_order_id
      and oi.quantity_reserved > 0
    order by oi.product_id
    for update
  loop
    select * into v_product
    from public.products p
    where p.id = v_item.product_id
    for update;

    if not found then
      raise exception 'المنتج المرتبط بالطلب غير موجود' using errcode = 'P0001';
    end if;

    v_new_reserved := v_product.reserved_quantity - v_item.quantity_reserved;
    if v_new_reserved < 0 then
      raise exception 'بيانات حجز المخزون غير متسقة للمنتج "%"', v_item.product_name_snapshot
        using errcode = 'P0001';
    end if;

    update public.products
       set reserved_quantity = v_new_reserved
     where id = v_product.id;

    insert into public.inventory_transactions (
      product_id, transaction_type, quantity, stock_after, reserved_after,
      order_id, notes, created_by
    )
    values (
      v_product.id, p_transaction_type, v_item.quantity_reserved,
      v_product.stock_quantity, v_new_reserved, p_order_id, p_note, p_actor
    );

    update public.order_items
       set quantity_reserved = 0,
           item_status = p_mark_item_status
     where id = v_item.id;

    v_released := v_released + v_item.quantity_reserved;
  end loop;

  return v_released;
end;
$$;

-- ---------------------------------------------------------------------
-- ب) دوال عامة / مشتركة
-- ---------------------------------------------------------------------

-- معلومات الجلسة الحالية (تستخدمها صفحة الدخول للتحقق من صلاحية المدير).
create or replace function public.whoami()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'user_id', auth.uid(),
    'is_admin', exists (select 1 from public.admin_users a where a.user_id = auth.uid()),
    'full_name', (select a.full_name from public.admin_users a where a.user_id = auth.uid())
  );
$$;

-- إنشاء طلب جديد (المتجر — متاح للعام):
--   * لا يخصم ولا يحجز أي مخزون.
--   * يقرأ الأسعار من قاعدة البيانات ويتجاهل أي سعر من المتصفح.
--   * محمي بـ idempotency_key لمنع تكرار الطلب.
create or replace function public.create_order(
  p_customer_name text,
  p_whatsapp text,
  p_payment_method_id uuid,
  p_notes text,
  p_items jsonb,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing      public.orders%rowtype;
  v_customer_id   uuid;
  v_order_id      uuid;
  v_order_number  text;
  v_created_at    timestamptz;
  v_pm_id         uuid;
  v_pm_name       text;
  v_name          text := btrim(coalesce(p_customer_name, ''));
  v_whatsapp      text;
  v_notes         text := nullif(btrim(coalesce(p_notes, '')), '');
  v_item          jsonb;
  v_product       public.products%rowtype;
  v_qty           integer;
  v_line_total    numeric(14,2);
  v_total         numeric(14,2) := 0;
  v_lines         jsonb := '[]'::jsonb;
  v_line          jsonb;
  v_count         integer := 0;
  v_distinct      integer := 0;
begin
  if p_idempotency_key is null then
    raise exception 'معرّف منع التكرار (idempotency_key) مطلوب' using errcode = '22023';
  end if;

  -- إعادة إرسال نفس الطلب: نُعيد النتيجة المحفوظة دون إنشاء طلب جديد.
  select * into v_existing
  from public.orders o
  where o.idempotency_key = p_idempotency_key;
  if found then
    return jsonb_build_object(
      'order_id', v_existing.id,
      'order_number', v_existing.order_number,
      'total_amount', v_existing.total_amount,
      'payment_method_name', v_existing.payment_method_name,
      'created_at', v_existing.created_at,
      'idempotent', true
    );
  end if;

  if char_length(v_name) < 2 or char_length(v_name) > 150 then
    raise exception 'اسم العميل يجب أن يكون بين حرفين و150 حرفاً' using errcode = '22023';
  end if;

  v_whatsapp := private.normalize_whatsapp(p_whatsapp);
  if v_whatsapp is null then
    raise exception 'رقم واتساب غير صالح' using errcode = '22023';
  end if;

  if v_notes is not null and char_length(v_notes) > 1000 then
    raise exception 'الملاحظات طويلة جداً (الحد 1000 حرف)' using errcode = '22023';
  end if;

  select pm.id, pm.name into v_pm_id, v_pm_name
  from public.payment_methods pm
  where pm.id = p_payment_method_id
    and pm.is_active = true;
  if not found then
    raise exception 'طريقة الدفع غير متاحة' using errcode = '22023';
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'بيانات السلة غير صالحة' using errcode = '22023';
  end if;

  select count(*), count(distinct coalesce(x.item->>'product_id', ''))
    into v_count, v_distinct
  from jsonb_array_elements(p_items) as x(item);

  if v_count = 0 then
    raise exception 'السلة فارغة' using errcode = '22023';
  end if;
  if v_count > 100 then
    raise exception 'عدد أنواع المنتجات في الطلب كبير جداً' using errcode = '22023';
  end if;
  if v_count <> v_distinct then
    raise exception 'يوجد منتج مكرر في الطلب' using errcode = '22023';
  end if;

  for v_item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(v_item) <> 'object'
       or (v_item->>'product_id') is null
       or (v_item->>'product_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'معرّف منتج غير صالح' using errcode = '22023';
    end if;
    if (v_item->>'quantity') is null or (v_item->>'quantity') !~ '^[0-9]+$' then
      raise exception 'كمية غير صالحة' using errcode = '22023';
    end if;

    v_qty := (v_item->>'quantity')::integer;
    if v_qty < 1 or v_qty > 10000 then
      raise exception 'الكمية يجب أن تكون بين 1 و10000' using errcode = '22023';
    end if;

    select * into v_product from public.products p where p.id = (v_item->>'product_id')::uuid;
    if not found or not v_product.is_active then
      raise exception 'أحد المنتجات في السلة لم يعد متاحاً' using errcode = 'P0001';
    end if;

    if (v_product.stock_quantity - v_product.reserved_quantity) < v_qty then
      raise exception 'الكمية المطلوبة من المنتج "%" غير متاحة', v_product.name using errcode = 'P0001';
    end if;

    v_line_total := round(v_product.sale_price * v_qty, 2);
    v_total := v_total + v_line_total;
    v_lines := v_lines || jsonb_build_object(
      'product_id', v_product.id,
      'name', v_product.name,
      'sku', v_product.sku,
      'price', v_product.sale_price,
      'qty', v_qty,
      'line_total', v_line_total
    );
  end loop;

  if v_total > 999999999999.99 then
    raise exception 'إجمالي الطلب كبير جداً' using errcode = '22023';
  end if;

  -- إنشاء/إيجاد العميل برقم الواتساب (لا نعدّل بيانات عميل موجود من الواجهة العامة).
  select c.id into v_customer_id
  from public.customers c
  where c.whatsapp_number = v_whatsapp;

  if v_customer_id is null then
    insert into public.customers (name, whatsapp_number)
    values (v_name, v_whatsapp)
    on conflict (whatsapp_number) do nothing
    returning id into v_customer_id;

    -- حالة سباق: أُنشئ العميل للتو في طلب متزامن بنفس الرقم.
    if v_customer_id is null then
      select c.id into v_customer_id
      from public.customers c
      where c.whatsapp_number = v_whatsapp;
    end if;
  end if;

  insert into public.orders (
    order_number, idempotency_key, customer_id, payment_method_id,
    payment_method_name, total_amount, notes
  )
  values (
    'ORD-' || lpad(nextval('public.order_number_seq')::text, 6, '0'),
    p_idempotency_key, v_customer_id, v_pm_id,
    v_pm_name, v_total, v_notes
  )
  on conflict (idempotency_key) do nothing
  returning id, order_number, created_at
  into v_order_id, v_order_number, v_created_at;

  -- حالة سباق نادرة: طلب آخر بنفس المفتاح أُنشئ للتو.
  if v_order_id is null then
    select * into v_existing from public.orders o where o.idempotency_key = p_idempotency_key;
    return jsonb_build_object(
      'order_id', v_existing.id,
      'order_number', v_existing.order_number,
      'total_amount', v_existing.total_amount,
      'payment_method_name', v_existing.payment_method_name,
      'created_at', v_existing.created_at,
      'idempotent', true
    );
  end if;

  for v_line in select value from jsonb_array_elements(v_lines) loop
    insert into public.order_items (
      order_id, product_id, product_name_snapshot, sku_snapshot,
      unit_price_snapshot, quantity_requested, line_total
    )
    values (
      v_order_id,
      (v_line->>'product_id')::uuid,
      v_line->>'name',
      v_line->>'sku',
      (v_line->>'price')::numeric,
      (v_line->>'qty')::integer,
      (v_line->>'line_total')::numeric
    );
  end loop;

  return jsonb_build_object(
    'order_id', v_order_id,
    'order_number', v_order_number,
    'total_amount', v_total,
    'payment_method_name', v_pm_name,
    'created_at', v_created_at,
    'idempotent', false
  );
end;
$$;

-- بدء مراجعة الطلب (new → reviewing).
create or replace function public.start_order_review(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid   uuid;
  v_order public.orders%rowtype;
begin
  v_uid := private.assert_admin();

  select * into v_order from public.orders o where o.id = p_order_id for update;
  if not found then
    raise exception 'الطلب غير موجود' using errcode = 'P0002';
  end if;

  if v_order.order_status = 'reviewing' then
    return jsonb_build_object('order_id', p_order_id, 'order_status', 'reviewing', 'changed', false);
  end if;

  if v_order.order_status <> 'new' then
    raise exception 'لا يمكن بدء المراجعة في حالة الطلب الحالية' using errcode = 'P0001';
  end if;

  update public.orders set order_status = 'reviewing' where id = p_order_id;
  perform private.log_audit('start_review', 'order', p_order_id,
    jsonb_build_object('from', 'new', 'to', 'reviewing'));

  return jsonb_build_object('order_id', p_order_id, 'order_status', 'reviewing', 'changed', true);
end;
$$;

-- اعتماد الطلب: قبول/رفض البنود، تعديل الكميات والأسعار، ثم حجز الكميات.
-- يقبل الطلب من الحالات: new / reviewing / awaiting_payment (بعد انتهاء حجز سابق).
create or replace function public.approve_order(
  p_order_id uuid,
  p_items jsonb,
  p_hold_hours integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid            uuid;
  v_order          public.orders%rowtype;
  v_item           public.order_items%rowtype;
  v_product        public.products%rowtype;
  v_decision       jsonb;
  v_line           jsonb;
  v_count_expected integer;
  v_count_payload  integer;
  v_approved       integer;
  v_price          numeric(14,2);
  v_line_total     numeric(14,2);
  v_total          numeric(14,2) := 0;
  v_hours          integer;
  v_expires_at     timestamptz;
  v_new_reserved   integer;
  v_decisions      jsonb := '[]'::jsonb;
  v_approved_items integer := 0;
begin
  v_uid := private.assert_admin();

  select * into v_order from public.orders o where o.id = p_order_id for update;
  if not found then
    raise exception 'الطلب غير موجود' using errcode = 'P0002';
  end if;

  if v_order.order_status not in ('new', 'reviewing', 'awaiting_payment') then
    raise exception 'لا يمكن اعتماد الطلب في حالته الحالية' using errcode = 'P0001';
  end if;

  -- إن كانت صلاحية الحجز السابق قد انتهت (ولم يعالجها الـ cron بعد) نحرّره ثم نعيد الاعتماد.
  if v_order.order_status = 'awaiting_payment'
     and v_order.payment_status = 'unpaid'
     and v_order.reservation_expires_at is not null
     and v_order.reservation_expires_at < now() then
    perform private.release_order_reservations(
      p_order_id, 'release_expired', 'انتهاء صلاحية الحجز قبل إعادة الاعتماد', v_uid, 'released'
    );
    update public.orders set reservation_expires_at = null where id = p_order_id;
  end if;

  if exists (
    select 1 from public.order_items oi
    where oi.order_id = p_order_id and oi.quantity_reserved > 0
  ) then
    raise exception 'يوجد حجز حالي على الطلب؛ لا يمكن إعادة الاعتماد قبل تحريره' using errcode = 'P0001';
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'بيانات البنود غير صالحة' using errcode = '22023';
  end if;

  select count(*) into v_count_expected from public.order_items oi where oi.order_id = p_order_id;
  select count(*) into v_count_payload from jsonb_array_elements(p_items) as e(value);

  if v_count_payload <> v_count_expected or v_count_payload = 0 then
    raise exception 'يجب إرسال قرار (كمية معتمدة) لكل بند في الطلب مرة واحدة' using errcode = '22023';
  end if;

  if (select count(distinct coalesce(e.value->>'item_id', ''))
      from jsonb_array_elements(p_items) as e(value)) <> v_count_payload then
    raise exception 'يوجد بند مكرر أو بدون معرّف في بيانات الاعتماد' using errcode = '22023';
  end if;

  v_hours := coalesce(
    p_hold_hours,
    (select s.reservation_hold_hours from public.settings s where s.id = 1),
    24
  );
  if v_hours < 1 or v_hours > 720 then
    raise exception 'مدة الحجز يجب أن تكون بين 1 و720 ساعة' using errcode = '22023';
  end if;

  -- المرور على البنود مرتبة بمعرّف المنتج (ترتيب ثابت للأقفال يمنع الجمود).
  for v_item in
    select * from public.order_items oi
    where oi.order_id = p_order_id
    order by oi.product_id
    for update
  loop
    select e.value into v_decision
    from jsonb_array_elements(p_items) as e(value)
    where e.value->>'item_id' = v_item.id::text
    limit 1;

    if v_decision is null then
      raise exception 'يجب إرسال قرار لكل بند في الطلب' using errcode = '22023';
    end if;

    if (v_decision->>'quantity_approved') is null
       or (v_decision->>'quantity_approved') !~ '^[0-9]+$' then
      raise exception 'الكمية المعتمدة غير صالحة للمنتج "%"', v_item.product_name_snapshot
        using errcode = '22023';
    end if;
    v_approved := (v_decision->>'quantity_approved')::integer;

    if v_approved > v_item.quantity_requested then
      raise exception 'الكمية المعتمدة للمنتج "%" أكبر من المطلوبة (%)',
        v_item.product_name_snapshot, v_item.quantity_requested using errcode = '22023';
    end if;

    -- السعر: افتراضياً السعر وقت الطلب، ويمكن للمدير تعديله صراحةً.
    if v_decision ? 'unit_price' and nullif(v_decision->>'unit_price', '') is not null then
      if (v_decision->>'unit_price') !~ '^[0-9]+(\.[0-9]{1,2})?$' then
        raise exception 'سعر غير صالح للمنتج "%"', v_item.product_name_snapshot using errcode = '22023';
      end if;
      v_price := round((v_decision->>'unit_price')::numeric, 2);
    else
      v_price := v_item.unit_price_snapshot;
    end if;

    if v_price < 0 or v_price > 999999999999.99 then
      raise exception 'سعر غير صالح للمنتج "%"', v_item.product_name_snapshot using errcode = '22023';
    end if;

    if v_approved = 0 then
      update public.order_items
         set quantity_approved = 0,
             quantity_reserved = 0,
             unit_price_snapshot = v_price,
             line_total = 0,
             item_status = 'rejected'
       where id = v_item.id;

      v_decisions := v_decisions || jsonb_build_object(
        'item_id', v_item.id, 'quantity_approved', 0, 'status', 'rejected'
      );
    else
      select * into v_product from public.products p where p.id = v_item.product_id for update;
      if not found or not v_product.is_active then
        raise exception 'المنتج "%" غير نشط حالياً؛ ارفضه أو أعد تنشيطه أولاً',
          v_item.product_name_snapshot using errcode = 'P0001';
      end if;

      if (v_product.stock_quantity - v_product.reserved_quantity) < v_approved then
        raise exception 'الكمية المتاحة من "%" هي % فقط (المطلوب اعتماده %)',
          v_item.product_name_snapshot,
          (v_product.stock_quantity - v_product.reserved_quantity),
          v_approved
          using errcode = 'P0001';
      end if;

      v_new_reserved := v_product.reserved_quantity + v_approved;
      update public.products set reserved_quantity = v_new_reserved where id = v_product.id;

      insert into public.inventory_transactions (
        product_id, transaction_type, quantity, stock_after, reserved_after,
        order_id, notes, created_by
      )
      values (
        v_product.id, 'reserve', v_approved,
        v_product.stock_quantity, v_new_reserved,
        p_order_id, 'حجز عند اعتماد الطلب', v_uid
      );

      v_line_total := round(v_price * v_approved, 2);
      v_total := v_total + v_line_total;

      update public.order_items
         set quantity_approved = v_approved,
             quantity_reserved = v_approved,
             unit_price_snapshot = v_price,
             line_total = v_line_total,
             item_status = 'reserved'
       where id = v_item.id;

      v_approved_items := v_approved_items + 1;
      v_decisions := v_decisions || jsonb_build_object(
        'item_id', v_item.id,
        'product_id', v_item.product_id,
        'quantity_approved', v_approved,
        'unit_price', v_price,
        'status', 'reserved'
      );
    end if;
  end loop;

  if v_approved_items = 0 or v_total <= 0 then
    raise exception 'يجب اعتماد بند واحد على الأقل بكمية وسعر أكبر من صفر' using errcode = 'P0001';
  end if;

  if v_total > 999999999999.99 then
    raise exception 'إجمالي الطلب المعتمد كبير جداً' using errcode = '22023';
  end if;

  v_expires_at := now() + make_interval(hours => v_hours);

  update public.orders
     set order_status = 'awaiting_payment',
         payment_status = 'unpaid',
         approved_amount = v_total,
         approved_at = now(),
         reservation_expires_at = v_expires_at
   where id = p_order_id;

  perform private.log_audit('approve_order', 'order', p_order_id,
    jsonb_build_object(
      'approved_amount', v_total,
      'hold_hours', v_hours,
      'reservation_expires_at', v_expires_at,
      'items', v_decisions
    ));

  return jsonb_build_object(
    'order_id', p_order_id,
    'order_number', v_order.order_number,
    'order_status', 'awaiting_payment',
    'approved_amount', v_total,
    'reservation_expires_at', v_expires_at,
    'approved_items', v_approved_items
  );
end;
$$;

-- رفض الطلب أثناء المراجعة (قبل الاعتماد/الحجز فقط).
create or replace function public.reject_order(
  p_order_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid    uuid;
  v_order  public.orders%rowtype;
  v_reason text;
begin
  v_uid := private.assert_admin();

  select * into v_order from public.orders o where o.id = p_order_id for update;
  if not found then
    raise exception 'الطلب غير موجود' using errcode = 'P0002';
  end if;

  if v_order.order_status = 'rejected' then
    return jsonb_build_object('order_id', p_order_id, 'order_status', 'rejected', 'changed', false);
  end if;

  if v_order.order_status not in ('new', 'reviewing') then
    raise exception 'يمكن رفض الطلب فقط قبل اعتماده؛ استخدم الإلغاء للطلبات المعتمدة' using errcode = 'P0001';
  end if;

  if exists (
    select 1 from public.order_items oi where oi.order_id = p_order_id and oi.quantity_reserved > 0
  ) then
    raise exception 'يوجد حجز على الطلب؛ يجب تحريره أولاً' using errcode = 'P0001';
  end if;

  v_reason := coalesce(nullif(btrim(coalesce(p_reason, '')), ''), 'بدون سبب محدد');
  if char_length(v_reason) > 500 then
    raise exception 'سبب الرفض طويل جداً (الحد 500 حرف)' using errcode = '22023';
  end if;

  update public.order_items
     set item_status = 'rejected',
         quantity_reserved = 0
   where order_id = p_order_id
     and item_status = 'pending';

  update public.orders
     set order_status = 'rejected',
         reservation_expires_at = null
   where id = p_order_id;

  perform private.log_audit('reject_order', 'order', p_order_id,
    jsonb_build_object('reason', v_reason));

  return jsonb_build_object('order_id', p_order_id, 'order_status', 'rejected', 'changed', true);
end;
$$;

-- إلغاء الطلب قبل تأكيد البيع: يحرّر الحجز ويعيد الكميات المتاحة.
create or replace function public.cancel_order(
  p_order_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid      uuid;
  v_order    public.orders%rowtype;
  v_net      numeric(14,2);
  v_reason   text;
  v_released integer;
begin
  v_uid := private.assert_admin();

  select * into v_order from public.orders o where o.id = p_order_id for update;
  if not found then
    raise exception 'الطلب غير موجود' using errcode = 'P0002';
  end if;

  if v_order.order_status = 'cancelled' then
    return jsonb_build_object('order_id', p_order_id, 'order_status', 'cancelled', 'changed', false);
  end if;

  if v_order.order_status in ('sale_confirmed', 'preparing', 'ready', 'delivered') then
    raise exception 'لا يمكن إلغاء طلب تم تأكيد بيعه' using errcode = 'P0001';
  end if;

  if v_order.order_status = 'rejected' then
    raise exception 'الطلب مرفوض بالفعل' using errcode = 'P0001';
  end if;

  if exists (select 1 from public.installment_contracts c where c.order_id = p_order_id) then
    raise exception 'يوجد عقد تقسيط مرتبط بالطلب؛ لا يمكن إلغاؤه من هنا' using errcode = 'P0001';
  end if;

  v_reason := coalesce(nullif(btrim(coalesce(p_reason, '')), ''), 'بدون سبب محدد');
  if char_length(v_reason) > 500 then
    raise exception 'سبب الإلغاء طويل جداً (الحد 500 حرف)' using errcode = '22023';
  end if;

  select coalesce(sum(p.amount), 0) into v_net
  from public.payments p
  where p.order_id = p_order_id;

  if v_net > 0 then
    raise exception 'يوجد مبلغ محصل على الطلب (%)؛ اعكس الدفعات أولاً قبل الإلغاء', v_net
      using errcode = 'P0001';
  end if;

  v_released := private.release_order_reservations(
    p_order_id, 'release', 'إلغاء الطلب: ' || v_reason, v_uid, 'released'
  );

  update public.order_items
     set item_status = 'released'
   where order_id = p_order_id
     and item_status = 'pending';

  update public.orders
     set order_status = 'cancelled',
         payment_status = 'unpaid',
         reservation_expires_at = null
   where id = p_order_id;

  perform private.log_audit('cancel_order', 'order', p_order_id,
    jsonb_build_object('reason', v_reason, 'released_quantity', v_released));

  return jsonb_build_object(
    'order_id', p_order_id,
    'order_status', 'cancelled',
    'released_quantity', v_released,
    'changed', true
  );
end;
$$;

-- تسجيل وصول إثبات الدفع من العميل (لا يُعد تأكيداً للدفع).
create or replace function public.mark_payment_submitted(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid   uuid;
  v_order public.orders%rowtype;
begin
  v_uid := private.assert_admin();

  select * into v_order from public.orders o where o.id = p_order_id for update;
  if not found then
    raise exception 'الطلب غير موجود' using errcode = 'P0002';
  end if;

  if v_order.order_status = 'payment_submitted' then
    return jsonb_build_object(
      'order_id', p_order_id, 'order_status', 'payment_submitted',
      'payment_status', 'pending_review', 'changed', false
    );
  end if;

  if v_order.order_status <> 'awaiting_payment' then
    raise exception 'لا يمكن تسجيل إثبات الدفع في حالة الطلب الحالية' using errcode = 'P0001';
  end if;

  if v_order.payment_status <> 'unpaid' then
    raise exception 'حالة الدفع الحالية لا تسمح بتسجيل الإثبات' using errcode = 'P0001';
  end if;

  if v_order.reservation_expires_at is null or v_order.reservation_expires_at < now() then
    raise exception 'انتهت صلاحية حجز الطلب؛ أعد اعتماده أولاً' using errcode = 'P0001';
  end if;

  update public.orders
     set order_status = 'payment_submitted',
         payment_status = 'pending_review'
   where id = p_order_id;

  perform private.log_audit('mark_payment_submitted', 'order', p_order_id, '{}'::jsonb);

  return jsonb_build_object(
    'order_id', p_order_id, 'order_status', 'payment_submitted',
    'payment_status', 'pending_review', 'changed', true
  );
end;
$$;

-- تأكيد الدفع المباشر: يسجّل دفعة كاملة = approved_amount ويغيّر حالة الطلب.
create or replace function public.confirm_payment(
  p_order_id uuid,
  p_amount numeric,
  p_payment_method_id uuid,
  p_payment_date timestamptz,
  p_notes text,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid        uuid;
  v_order      public.orders%rowtype;
  v_existing   public.payments%rowtype;
  v_pm_name    text;
  v_amount     numeric(14,2);
  v_date       timestamptz;
  v_notes      text;
  v_payment_id uuid;
  v_receipt    text;
begin
  v_uid := private.assert_admin();

  if p_idempotency_key is null then
    raise exception 'مفتاح منع التكرار مطلوب' using errcode = '22023';
  end if;

  select * into v_existing from public.payments p where p.idempotency_key = p_idempotency_key;
  if found then
    if v_existing.entry_type = 'order_payment' and v_existing.order_id = p_order_id then
      return jsonb_build_object(
        'payment_id', v_existing.id,
        'receipt_number', v_existing.receipt_number,
        'amount', v_existing.amount,
        'order_status', 'payment_confirmed',
        'payment_status', 'paid',
        'idempotent', true
      );
    end if;
    raise exception 'مفتاح منع التكرار مستخدم لعملية أخرى' using errcode = '23505';
  end if;

  select * into v_order from public.orders o where o.id = p_order_id for update;
  if not found then
    raise exception 'الطلب غير موجود' using errcode = 'P0002';
  end if;

  if v_order.sale_confirmed_at is not null then
    raise exception 'تم تأكيد بيع الطلب مسبقاً' using errcode = 'P0001';
  end if;

  if v_order.payment_status = 'paid' then
    raise exception 'تم تأكيد الدفع لهذا الطلب مسبقاً' using errcode = 'P0001';
  end if;

  if v_order.order_status not in ('awaiting_payment', 'payment_submitted') then
    raise exception 'لا يمكن تأكيد الدفع في حالة الطلب الحالية' using errcode = 'P0001';
  end if;

  -- إعادة فحص المفتاح بعد قفل الطلب: يعالج إعادة الإرسال المتزامنة لنفس الطلب.
  select * into v_existing from public.payments p where p.idempotency_key = p_idempotency_key;
  if found then
    if v_existing.entry_type = 'order_payment' and v_existing.order_id = p_order_id then
      return jsonb_build_object(
        'payment_id', v_existing.id,
        'receipt_number', v_existing.receipt_number,
        'amount', v_existing.amount,
        'order_status', 'payment_confirmed',
        'payment_status', 'paid',
        'idempotent', true
      );
    end if;
    raise exception 'مفتاح منع التكرار مستخدم لعملية أخرى' using errcode = '23505';
  end if;

  if v_order.approved_amount is null or v_order.approved_amount <= 0 then
    raise exception 'يجب اعتماد الطلب أولاً' using errcode = 'P0001';
  end if;

  if v_order.reservation_expires_at is null or v_order.reservation_expires_at < now() then
    raise exception 'انتهت صلاحية حجز الطلب؛ أعد اعتماده أولاً' using errcode = 'P0001';
  end if;

  if exists (select 1 from public.installment_contracts c where c.order_id = p_order_id) then
    raise exception 'يوجد عقد تقسيط مرتبط بالطلب' using errcode = 'P0001';
  end if;

  v_amount := round(coalesce(p_amount, 0), 2);
  if v_amount <= 0 or v_amount <> v_order.approved_amount then
    raise exception 'المبلغ المدفوع يجب أن يساوي إجمالي الطلب المعتمد (%)', v_order.approved_amount
      using errcode = '22023';
  end if;

  select pm.name into v_pm_name
  from public.payment_methods pm
  where pm.id = p_payment_method_id and pm.is_active = true;
  if not found then
    raise exception 'طريقة الدفع غير متاحة' using errcode = '22023';
  end if;

  v_date := coalesce(p_payment_date, now());
  if v_date > now() + interval '1 minute' then
    raise exception 'لا يمكن تسجيل دفعة بتاريخ مستقبلي' using errcode = '22023';
  end if;

  v_notes := nullif(btrim(coalesce(p_notes, '')), '');
  if v_notes is not null and char_length(v_notes) > 1000 then
    raise exception 'الملاحظات طويلة جداً (الحد 1000 حرف)' using errcode = '22023';
  end if;

  if (select coalesce(sum(p.amount), 0) from public.payments p where p.order_id = p_order_id) <> 0 then
    raise exception 'يوجد رصيد مسجل بالفعل على الطلب؛ راجع الدفعات' using errcode = 'P0001';
  end if;

  v_receipt := 'PAY-' || lpad(nextval('public.receipt_number_seq')::text, 6, '0');

  insert into public.payments (
    receipt_number, order_id, amount, entry_type,
    payment_method_id, payment_method_name, payment_date,
    notes, idempotency_key, created_by
  )
  values (
    v_receipt, p_order_id, v_amount, 'order_payment',
    p_payment_method_id, v_pm_name, v_date,
    v_notes, p_idempotency_key, v_uid
  )
  returning id into v_payment_id;

  update public.orders
     set payment_status = 'paid',
         order_status = 'payment_confirmed'
   where id = p_order_id;

  perform private.log_audit('confirm_payment', 'order', p_order_id,
    jsonb_build_object(
      'payment_id', v_payment_id,
      'receipt_number', v_receipt,
      'amount', v_amount,
      'payment_method', v_pm_name
    ));

  return jsonb_build_object(
    'payment_id', v_payment_id,
    'receipt_number', v_receipt,
    'amount', v_amount,
    'order_status', 'payment_confirmed',
    'payment_status', 'paid',
    'idempotent', false
  );
end;
$$;

-- دالة داخلية: تنفيذ البيع الفعلي (خصم المخزون + سجل البيع).
-- يفترض أن المستدعي تحقق من الصلاحيات والحالة وقفل صف الطلب.
create or replace function private.finalize_sale(
  p_order_id uuid,
  p_sale_type text,
  p_actor uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order       public.orders%rowtype;
  v_item        public.order_items%rowtype;
  v_product     public.products%rowtype;
  v_new_stock   integer;
  v_new_reserved integer;
  v_new_sold    integer;
  v_total       numeric(14,2);
  v_items_total numeric(14,2);
  v_sale_id     uuid;
  v_sale_number text;
begin
  if p_sale_type not in ('direct', 'installment') then
    raise exception 'نوع البيع غير صالح' using errcode = '22023';
  end if;

  select * into v_order from public.orders o where o.id = p_order_id;
  if not found then
    raise exception 'الطلب غير موجود' using errcode = 'P0002';
  end if;

  if v_order.sale_confirmed_at is not null
     or exists (select 1 from public.sales s where s.order_id = p_order_id) then
    raise exception 'تم تأكيد البيع مسبقاً لهذا الطلب' using errcode = 'P0001';
  end if;

  if not exists (
    select 1 from public.order_items oi
    where oi.order_id = p_order_id and oi.quantity_approved > 0
  ) then
    raise exception 'لا توجد بنود معتمدة في الطلب' using errcode = 'P0001';
  end if;

  -- يجب أن تكون كل البنود المعتمدة محجوزة بالكامل، ولا توجد كميات محجوزة بلا اعتماد.
  if exists (
    select 1 from public.order_items oi
    where oi.order_id = p_order_id
      and (
        (oi.quantity_approved > 0 and (oi.item_status <> 'reserved' or oi.quantity_reserved <> oi.quantity_approved))
        or (oi.quantity_approved = 0 and oi.quantity_reserved > 0)
      )
  ) then
    raise exception 'حالة حجز البنود غير مكتملة أو غير متسقة؛ أعد اعتماد الطلب' using errcode = 'P0001';
  end if;

  -- خصم المخزون: محجوز ← مباع، مرتباً بمعرّف المنتج.
  for v_item in
    select * from public.order_items oi
    where oi.order_id = p_order_id
      and oi.quantity_reserved > 0
    order by oi.product_id
    for update
  loop
    select * into v_product
    from public.products p
    where p.id = v_item.product_id
    for update;

    if not found then
      raise exception 'المنتج المرتبط بالطلب غير موجود' using errcode = 'P0001';
    end if;

    if v_product.reserved_quantity < v_item.quantity_reserved then
      raise exception 'بيانات حجز المخزون غير متسقة للمنتج "%"', v_item.product_name_snapshot
        using errcode = 'P0001';
    end if;

    v_new_stock := v_product.stock_quantity - v_item.quantity_reserved;
    v_new_reserved := v_product.reserved_quantity - v_item.quantity_reserved;
    v_new_sold := v_product.sold_quantity + v_item.quantity_reserved;

    if v_new_stock < 0 or v_new_reserved < 0 then
      raise exception 'المخزون غير كافٍ للمنتج "%"', v_item.product_name_snapshot
        using errcode = 'P0001';
    end if;

    update public.products
       set stock_quantity = v_new_stock,
           reserved_quantity = v_new_reserved,
           sold_quantity = v_new_sold
     where id = v_product.id;

    insert into public.inventory_transactions (
      product_id, transaction_type, quantity, stock_after, reserved_after,
      order_id, notes, created_by
    )
    values (
      v_product.id, 'sale', v_item.quantity_reserved,
      v_new_stock, v_new_reserved, p_order_id, 'خصم عند تأكيد البيع', p_actor
    );

    update public.order_items
       set quantity_reserved = 0,
           item_status = 'sold'
     where id = v_item.id;
  end loop;

  select coalesce(sum(oi.line_total), 0) into v_items_total
  from public.order_items oi
  where oi.order_id = p_order_id
    and oi.quantity_approved > 0;

  v_total := round(v_items_total, 2);
  if v_total <= 0 or v_order.approved_amount is distinct from v_total then
    raise exception 'إجمالي البنود لا يطابق إجمالي الطلب المعتمد' using errcode = 'P0001';
  end if;

  v_sale_number := 'SALE-' || lpad(nextval('public.sale_number_seq')::text, 6, '0');

  insert into public.sales (sale_number, order_id, sale_type, total_amount, sold_by)
  values (v_sale_number, p_order_id, p_sale_type, v_total, p_actor)
  returning id into v_sale_id;

  return jsonb_build_object(
    'sale_id', v_sale_id,
    'sale_number', v_sale_number,
    'total_amount', v_total
  );
end;
$$;

-- تأكيد البيع المباشر (بعد تأكيد الدفع الكامل).
create or replace function public.confirm_sale_cash(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid   uuid;
  v_order public.orders%rowtype;
  v_net   numeric(14,2);
  v_sale  jsonb;
begin
  v_uid := private.assert_admin();

  select * into v_order from public.orders o where o.id = p_order_id for update;
  if not found then
    raise exception 'الطلب غير موجود' using errcode = 'P0002';
  end if;

  if v_order.order_status in ('sale_confirmed', 'preparing', 'ready', 'delivered')
     or v_order.sale_confirmed_at is not null then
    raise exception 'تم تأكيد البيع مسبقاً لهذا الطلب' using errcode = 'P0001';
  end if;

  if v_order.order_status <> 'payment_confirmed' or v_order.payment_status <> 'paid' then
    raise exception 'يجب تأكيد استلام الدفعة الكاملة قبل تأكيد البيع' using errcode = 'P0001';
  end if;

  select coalesce(sum(p.amount), 0) into v_net
  from public.payments p
  where p.order_id = p_order_id;

  if v_net is distinct from v_order.approved_amount then
    raise exception 'المبلغ المحصل لا يطابق إجمالي الطلب المعتمد' using errcode = 'P0001';
  end if;

  v_sale := private.finalize_sale(p_order_id, 'direct', v_uid);

  update public.orders
     set order_status = 'sale_confirmed',
         sale_confirmed_at = now(),
         reservation_expires_at = null
   where id = p_order_id;

  perform private.log_audit('confirm_sale', 'order', p_order_id,
    jsonb_build_object(
      'sale_type', 'direct',
      'sale_number', v_sale->>'sale_number',
      'total_amount', (v_sale->>'total_amount')::numeric
    ));

  return jsonb_build_object(
    'order_id', p_order_id,
    'order_status', 'sale_confirmed',
    'payment_status', 'paid',
    'sale_id', v_sale->>'sale_id',
    'sale_number', v_sale->>'sale_number',
    'total_amount', (v_sale->>'total_amount')::numeric
  );
end;
$$;

-- تأكيد البيع بالتقسيط: خصم المخزون + سجل البيع + العقد + المقدم في معاملة واحدة.
create or replace function public.confirm_sale_installment(
  p_order_id uuid,
  p_down_payment numeric,
  p_payment_method_id uuid,
  p_start_date date,
  p_due_date date,
  p_notes text,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid             uuid;
  v_order           public.orders%rowtype;
  v_q               public.installment_contracts%rowtype;
  v_down            numeric(14,2);
  v_total           numeric(14,2);
  v_financed        numeric(14,2);
  v_pm_name         text;
  v_start           date;
  v_notes           text;
  v_sale            jsonb;
  v_sale_number     text;
  v_contract_id     uuid;
  v_contract_number text;
  v_contract_status text;
  v_payment_status  text;
  v_net             numeric(14,2);
  v_total_paid      numeric(14,2);
begin
  v_uid := private.assert_admin();

  if p_idempotency_key is null then
    raise exception 'مفتاح منع التكرار مطلوب' using errcode = '22023';
  end if;

  select * into v_order from public.orders o where o.id = p_order_id for update;
  if not found then
    raise exception 'الطلب غير موجود' using errcode = 'P0002';
  end if;

  -- إعادة إرسال لنفس عملية البيع بالتقسيط (بعد قفل الطلب لضمان الرؤية بعد اكتمال الطلب المتزامن).
  select * into v_q from public.installment_contracts c where c.idempotency_key = p_idempotency_key;
  if found then
    if v_q.order_id <> p_order_id then
      raise exception 'مفتاح منع التكرار مستخدم لطلب آخر' using errcode = '23505';
    end if;
    select coalesce(sum(p.amount), 0) into v_total_paid
    from public.payments p where p.contract_id = v_q.id;
    return jsonb_build_object(
      'order_id', p_order_id,
      'order_status', 'sale_confirmed',
      'contract_id', v_q.id,
      'contract_number', v_q.contract_number,
      'total_amount', v_q.total_amount,
      'down_payment', v_q.down_payment,
      'financed_amount', v_q.financed_amount,
      'total_paid', v_total_paid,
      'remaining', v_q.total_amount - v_total_paid,
      'contract_status', v_q.contract_status,
      'payment_status', (select o.payment_status from public.orders o where o.id = p_order_id),
      'sale_number', (select s.sale_number from public.sales s where s.order_id = p_order_id),
      'idempotent', true
    );
  end if;

  if v_order.order_status in ('sale_confirmed', 'preparing', 'ready', 'delivered')
     or v_order.sale_confirmed_at is not null then
    raise exception 'تم تأكيد البيع مسبقاً لهذا الطلب' using errcode = 'P0001';
  end if;

  if v_order.order_status not in ('awaiting_payment', 'payment_submitted') then
    raise exception 'لا يمكن تأكيد البيع بالتقسيط في حالة الطلب الحالية' using errcode = 'P0001';
  end if;

  if v_order.approved_amount is null or v_order.approved_amount <= 0 then
    raise exception 'يجب اعتماد الطلب أولاً' using errcode = 'P0001';
  end if;

  if v_order.reservation_expires_at is null or v_order.reservation_expires_at < now() then
    raise exception 'انتهت صلاحية حجز الطلب؛ أعد اعتماده أولاً' using errcode = 'P0001';
  end if;

  if exists (select 1 from public.installment_contracts c where c.order_id = p_order_id) then
    raise exception 'يوجد عقد تقسيط لهذا الطلب بالفعل' using errcode = 'P0001';
  end if;

  -- لا يجوز الجمع بين دفعة مباشرة وعقد تقسيط لنفس الطلب.
  if v_order.payment_status = 'paid' then
    raise exception 'الطلب مسدد بالكامل؛ لا يمكن إنشاء عقد تقسيط له' using errcode = 'P0001';
  end if;
  select coalesce(sum(p.amount), 0) into v_net from public.payments p where p.order_id = p_order_id;
  if v_net <> 0 then
    raise exception 'يوجد مبلغ محصل على الطلب؛ اعكسه أولاً قبل البيع بالتقسيط' using errcode = 'P0001';
  end if;

  v_total := v_order.approved_amount;
  if p_down_payment is null then
    raise exception 'مبلغ المقدم مطلوب (يمكن أن يكون صفراً)' using errcode = '22023';
  end if;
  v_down := round(p_down_payment, 2);
  if v_down < 0 then
    raise exception 'المقدم لا يمكن أن يكون سالباً' using errcode = '22023';
  end if;
  if v_down > v_total then
    raise exception 'المقدم (%) أكبر من إجمالي الطلب (%)', v_down, v_total using errcode = '22023';
  end if;
  v_financed := v_total - v_down;

  if v_down > 0 then
    select pm.name into v_pm_name
    from public.payment_methods pm
    where pm.id = p_payment_method_id and pm.is_active = true;
    if not found then
      raise exception 'طريقة دفع المقدم غير متاحة' using errcode = '22023';
    end if;
  else
    v_pm_name := null;
  end if;

  v_start := coalesce(p_start_date, current_date);
  if p_due_date is not null and p_due_date < v_start then
    raise exception 'تاريخ الاستحقاق لا يمكن أن يسبق تاريخ بداية العقد' using errcode = '22023';
  end if;

  v_notes := nullif(btrim(coalesce(p_notes, '')), '');
  if v_notes is not null and char_length(v_notes) > 1000 then
    raise exception 'الملاحظات طويلة جداً (الحد 1000 حرف)' using errcode = '22023';
  end if;

  v_sale := private.finalize_sale(p_order_id, 'installment', v_uid);
  v_sale_number := v_sale->>'sale_number';

  v_contract_number := 'INS-' || lpad(nextval('public.contract_number_seq')::text, 6, '0');
  v_contract_status := case when v_financed = 0 then 'completed' else 'active' end;

  insert into public.installment_contracts (
    contract_number, order_id, customer_id, total_amount, down_payment, financed_amount,
    start_date, due_date, contract_status, notes, idempotency_key, created_by
  )
  values (
    v_contract_number, p_order_id, v_order.customer_id, v_total, v_down, v_financed,
    v_start, p_due_date, v_contract_status, v_notes, p_idempotency_key, v_uid
  )
  returning id into v_contract_id;

  if v_down > 0 then
    insert into public.payments (
      receipt_number, order_id, contract_id, amount, entry_type,
      payment_method_id, payment_method_name, payment_date,
      notes, idempotency_key, created_by
    )
    values (
      'PAY-' || lpad(nextval('public.receipt_number_seq')::text, 6, '0'),
      p_order_id, v_contract_id, v_down, 'down_payment',
      p_payment_method_id, v_pm_name, now(),
      'مقدم عقد ' || v_contract_number, p_idempotency_key, v_uid
    );
  end if;

  v_payment_status := case when v_financed = 0 then 'paid' else 'partial' end;

  update public.orders
     set order_status = 'sale_confirmed',
         sale_confirmed_at = now(),
         reservation_expires_at = null,
         payment_status = v_payment_status
   where id = p_order_id;

  perform private.log_audit('confirm_sale_installment', 'order', p_order_id,
    jsonb_build_object(
      'contract_id', v_contract_id,
      'contract_number', v_contract_number,
      'sale_number', v_sale_number,
      'total_amount', v_total,
      'down_payment', v_down,
      'financed_amount', v_financed,
      'contract_status', v_contract_status
    ));

  return jsonb_build_object(
    'order_id', p_order_id,
    'order_status', 'sale_confirmed',
    'contract_id', v_contract_id,
    'contract_number', v_contract_number,
    'sale_number', v_sale_number,
    'total_amount', v_total,
    'down_payment', v_down,
    'financed_amount', v_financed,
    'total_paid', v_down,
    'remaining', v_financed,
    'contract_status', v_contract_status,
    'payment_status', v_payment_status,
    'idempotent', false
  );
end;
$$;

-- تسجيل دفعة قسط مرنة (أي مبلغ موجب ≤ الرصيد المتبقي).
create or replace function public.record_installment_payment(
  p_contract_id uuid,
  p_amount numeric,
  p_payment_method_id uuid,
  p_payment_date timestamptz,
  p_notes text,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid              uuid;
  v_existing         public.payments%rowtype;
  v_contract         public.installment_contracts%rowtype;
  v_order            public.orders%rowtype;
  v_amount           numeric(14,2);
  v_paid             numeric(14,2);
  v_remaining        numeric(14,2);
  v_new_remaining    numeric(14,2);
  v_pm_name          text;
  v_date             timestamptz;
  v_notes            text;
  v_payment_id       uuid;
  v_receipt          text;
  v_new_status       text;
  v_order_pay_status text;
begin
  v_uid := private.assert_admin();

  if p_idempotency_key is null then
    raise exception 'مفتاح منع التكرار مطلوب' using errcode = '22023';
  end if;

  -- إعادة إرسال لنفس الدفعة: نجاح بدون تكرار.
  select * into v_existing from public.payments p where p.idempotency_key = p_idempotency_key;
  if found then
    if v_existing.entry_type = 'installment_payment'
       and v_existing.contract_id = p_contract_id
       and v_existing.amount = round(coalesce(p_amount, 0), 2) then
      select * into v_contract from public.installment_contracts c where c.id = p_contract_id;
      select coalesce(sum(p.amount), 0) into v_paid from public.payments p where p.contract_id = p_contract_id;
      return jsonb_build_object(
        'payment_id', v_existing.id,
        'receipt_number', v_existing.receipt_number,
        'amount', v_existing.amount,
        'total_paid', v_paid,
        'remaining', v_contract.total_amount - v_paid,
        'contract_status', v_contract.contract_status,
        'order_payment_status', (select o.payment_status from public.orders o where o.id = v_contract.order_id),
        'idempotent', true
      );
    end if;
    raise exception 'مفتاح منع التكرار مستخدم لعملية أخرى' using errcode = '23505';
  end if;

  if p_amount is null then
    raise exception 'المبلغ مطلوب' using errcode = '22023';
  end if;
  v_amount := round(p_amount, 2);
  if v_amount <= 0 then
    raise exception 'المبلغ يجب أن يكون أكبر من صفر' using errcode = '22023';
  end if;

  select * into v_contract from public.installment_contracts c where c.id = p_contract_id for update;
  if not found then
    raise exception 'العقد غير موجود' using errcode = 'P0002';
  end if;

  -- إعادة فحص المفتاح بعد قفل العقد: يعالج إعادة الإرسال المتزامنة.
  select * into v_existing from public.payments p where p.idempotency_key = p_idempotency_key;
  if found then
    if v_existing.entry_type = 'installment_payment'
       and v_existing.contract_id = p_contract_id
       and v_existing.amount = v_amount then
      select coalesce(sum(p.amount), 0) into v_paid from public.payments p where p.contract_id = p_contract_id;
      return jsonb_build_object(
        'payment_id', v_existing.id,
        'receipt_number', v_existing.receipt_number,
        'amount', v_existing.amount,
        'total_paid', v_paid,
        'remaining', v_contract.total_amount - v_paid,
        'contract_status', v_contract.contract_status,
        'order_payment_status', (select o.payment_status from public.orders o where o.id = v_contract.order_id),
        'idempotent', true
      );
    end if;
    raise exception 'مفتاح منع التكرار مستخدم لعملية أخرى' using errcode = '23505';
  end if;

  if v_contract.contract_status = 'completed' then
    raise exception 'العقد مسدد بالكامل' using errcode = 'P0001';
  end if;
  if v_contract.contract_status <> 'active' then
    raise exception 'حالة العقد لا تسمح بتسجيل دفعات' using errcode = 'P0001';
  end if;

  select * into v_order from public.orders o where o.id = v_contract.order_id for update;

  select pm.name into v_pm_name
  from public.payment_methods pm
  where pm.id = p_payment_method_id and pm.is_active = true;
  if not found then
    raise exception 'طريقة الدفع غير متاحة' using errcode = '22023';
  end if;

  v_date := coalesce(p_payment_date, now());
  if v_date > now() + interval '1 minute' then
    raise exception 'لا يمكن تسجيل دفعة بتاريخ مستقبلي' using errcode = '22023';
  end if;

  v_notes := nullif(btrim(coalesce(p_notes, '')), '');
  if v_notes is not null and char_length(v_notes) > 1000 then
    raise exception 'الملاحظات طويلة جداً (الحد 1000 حرف)' using errcode = '22023';
  end if;

  select coalesce(sum(p.amount), 0) into v_paid
  from public.payments p
  where p.contract_id = v_contract.id;

  v_remaining := v_contract.total_amount - v_paid;
  if v_remaining <= 0 then
    raise exception 'العقد مسدد بالكامل' using errcode = 'P0001';
  end if;
  if v_amount > v_remaining then
    raise exception 'المبلغ المطلوب (%) أكبر من الرصيد المتبقي (%)', v_amount, v_remaining
      using errcode = '22023';
  end if;

  v_receipt := 'PAY-' || lpad(nextval('public.receipt_number_seq')::text, 6, '0');

  insert into public.payments (
    receipt_number, order_id, contract_id, amount, entry_type,
    payment_method_id, payment_method_name, payment_date,
    notes, idempotency_key, created_by
  )
  values (
    v_receipt, v_order.id, v_contract.id, v_amount, 'installment_payment',
    p_payment_method_id, v_pm_name, v_date,
    v_notes, p_idempotency_key, v_uid
  )
  returning id into v_payment_id;

  v_new_remaining := v_remaining - v_amount;
  if v_new_remaining = 0 then
    v_new_status := 'completed';
    v_order_pay_status := 'paid';
  else
    v_new_status := 'active';
    v_order_pay_status := 'partial';
  end if;

  update public.installment_contracts set contract_status = v_new_status where id = v_contract.id;
  update public.orders set payment_status = v_order_pay_status where id = v_order.id;

  perform private.log_audit('record_installment_payment', 'installment_contract', v_contract.id,
    jsonb_build_object(
      'payment_id', v_payment_id,
      'receipt_number', v_receipt,
      'amount', v_amount,
      'remaining', v_new_remaining,
      'contract_status', v_new_status,
      'payment_method', v_pm_name
    ));

  return jsonb_build_object(
    'payment_id', v_payment_id,
    'receipt_number', v_receipt,
    'amount', v_amount,
    'total_paid', v_paid + v_amount,
    'remaining', v_new_remaining,
    'contract_status', v_new_status,
    'order_payment_status', v_order_pay_status,
    'idempotent', false
  );
end;
$$;

-- قيد عكسي لتصحيح خطأ إدخال (لا يُعدَّل ولا يُحذف أي سجل دفعة أصلي).
create or replace function public.reverse_payment(
  p_payment_id uuid,
  p_reason text,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid              uuid;
  v_existing         public.payments%rowtype;
  v_original         public.payments%rowtype;
  v_order            public.orders%rowtype;
  v_contract         public.installment_contracts%rowtype;
  v_reason           text;
  v_reversal_id      uuid;
  v_receipt          text;
  v_paid             numeric(14,2);
  v_remaining        numeric(14,2);
  v_contract_status  text;
  v_order_pay_status text;
  v_order_status     text;
begin
  v_uid := private.assert_admin();

  if p_idempotency_key is null then
    raise exception 'مفتاح منع التكرار مطلوب' using errcode = '22023';
  end if;

  v_reason := btrim(coalesce(p_reason, ''));
  if char_length(v_reason) < 2 then
    raise exception 'سبب العكس مطلوب (حرفان على الأقل)' using errcode = '22023';
  end if;
  if char_length(v_reason) > 500 then
    raise exception 'سبب العكس طويل جداً (الحد 500 حرف)' using errcode = '22023';
  end if;

  select * into v_existing from public.payments p where p.idempotency_key = p_idempotency_key;
  if found then
    if v_existing.entry_type = 'reversal' and v_existing.reversal_of = p_payment_id then
      return jsonb_build_object(
        'reversal_id', v_existing.id,
        'receipt_number', v_existing.receipt_number,
        'amount', v_existing.amount,
        'idempotent', true
      );
    end if;
    raise exception 'مفتاح منع التكرار مستخدم لعملية أخرى' using errcode = '23505';
  end if;

  select * into v_original from public.payments p where p.id = p_payment_id for update;
  if not found then
    raise exception 'الدفعة غير موجودة' using errcode = 'P0002';
  end if;

  if v_original.entry_type = 'reversal' then
    raise exception 'لا يمكن عكس قيد عكسي' using errcode = 'P0001';
  end if;

  if exists (select 1 from public.payments p where p.reversal_of = v_original.id) then
    raise exception 'تم عكس هذه الدفعة مسبقاً' using errcode = 'P0001';
  end if;

  -- (1) عكس دفعة مباشرة للطلب: مسموح فقط قبل تأكيد البيع.
  if v_original.entry_type = 'order_payment' then
    select * into v_order from public.orders o where o.id = v_original.order_id for update;
    if not found then
      raise exception 'الطلب غير موجود' using errcode = 'P0002';
    end if;

    if v_order.sale_confirmed_at is not null
       or v_order.order_status in ('sale_confirmed', 'preparing', 'ready', 'delivered') then
      raise exception 'لا يمكن عكس دفعة مباشرة بعد تأكيد البيع' using errcode = 'P0001';
    end if;

    v_receipt := 'PAY-' || lpad(nextval('public.receipt_number_seq')::text, 6, '0');

    insert into public.payments (
      receipt_number, order_id, contract_id, amount, entry_type,
      payment_method_id, payment_method_name, payment_date,
      notes, idempotency_key, reversal_of, created_by
    )
    values (
      v_receipt, v_original.order_id, null, -v_original.amount, 'reversal',
      v_original.payment_method_id, v_original.payment_method_name, now(),
      'عكس الدفعة ' || v_original.receipt_number || ': ' || v_reason,
      p_idempotency_key, v_original.id, v_uid
    )
    returning id into v_reversal_id;

    update public.orders
       set payment_status = 'unpaid',
           order_status = case when order_status = 'payment_confirmed' then 'awaiting_payment' else order_status end,
           reservation_expires_at = now() + make_interval(
             hours => coalesce((select s.reservation_hold_hours from public.settings s where s.id = 1), 24)
           )
     where id = v_original.order_id;

    select o.order_status into v_order_status from public.orders o where o.id = v_original.order_id;

    perform private.log_audit('reverse_payment', 'order', v_original.order_id,
      jsonb_build_object(
        'original_payment_id', v_original.id,
        'reversal_id', v_reversal_id,
        'amount', -v_original.amount,
        'reason', v_reason
      ));

    return jsonb_build_object(
      'reversal_id', v_reversal_id,
      'receipt_number', v_receipt,
      'amount', -v_original.amount,
      'order_id', v_original.order_id,
      'order_status', v_order_status,
      'order_payment_status', 'unpaid',
      'idempotent', false
    );
  end if;

  -- (2) عكس دفعة عقد تقسيط (مقدم أو قسط).
  if v_original.contract_id is null then
    raise exception 'الدفعة غير مرتبطة بعقد أو طلب صالح' using errcode = 'P0001';
  end if;

  select * into v_contract from public.installment_contracts c where c.id = v_original.contract_id for update;
  if not found then
    raise exception 'العقد غير موجود' using errcode = 'P0002';
  end if;

  select * into v_order from public.orders o where o.id = v_contract.order_id for update;

  v_receipt := 'PAY-' || lpad(nextval('public.receipt_number_seq')::text, 6, '0');

  insert into public.payments (
    receipt_number, order_id, contract_id, amount, entry_type,
    payment_method_id, payment_method_name, payment_date,
    notes, idempotency_key, reversal_of, created_by
  )
  values (
    v_receipt, v_contract.order_id, v_contract.id, -v_original.amount, 'reversal',
    v_original.payment_method_id, v_original.payment_method_name, now(),
    'عكس الدفعة ' || v_original.receipt_number || ': ' || v_reason,
    p_idempotency_key, v_original.id, v_uid
  )
  returning id into v_reversal_id;

  select coalesce(sum(p.amount), 0) into v_paid
  from public.payments p
  where p.contract_id = v_contract.id;

  v_remaining := v_contract.total_amount - v_paid;
  if v_remaining > 0 then
    v_contract_status := 'active';
    v_order_pay_status := 'partial';
  else
    v_contract_status := 'completed';
    v_order_pay_status := 'paid';
  end if;

  update public.installment_contracts set contract_status = v_contract_status where id = v_contract.id;
  update public.orders set payment_status = v_order_pay_status where id = v_contract.order_id;

  perform private.log_audit('reverse_payment', 'installment_contract', v_contract.id,
    jsonb_build_object(
      'original_payment_id', v_original.id,
      'reversal_id', v_reversal_id,
      'amount', -v_original.amount,
      'reason', v_reason,
      'remaining', v_remaining,
      'contract_status', v_contract_status
    ));

  return jsonb_build_object(
    'reversal_id', v_reversal_id,
    'receipt_number', v_receipt,
    'amount', -v_original.amount,
    'contract_id', v_contract.id,
    'total_paid', v_paid,
    'remaining', v_remaining,
    'contract_status', v_contract_status,
    'order_payment_status', v_order_pay_status,
    'idempotent', false
  );
end;
$$;

-- انتقالات التجهيز بعد تأكيد البيع: sale_confirmed → preparing → ready → delivered.
create or replace function public.update_fulfillment_status(
  p_order_id uuid,
  p_new_status text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid   uuid;
  v_order public.orders%rowtype;
begin
  v_uid := private.assert_admin();

  if p_new_status is null or p_new_status not in ('preparing', 'ready', 'delivered') then
    raise exception 'حالة التجهيز غير صالحة' using errcode = '22023';
  end if;

  select * into v_order from public.orders o where o.id = p_order_id for update;
  if not found then
    raise exception 'الطلب غير موجود' using errcode = 'P0002';
  end if;

  if v_order.order_status = p_new_status then
    return jsonb_build_object(
      'order_id', p_order_id, 'order_status', p_new_status,
      'previous_status', v_order.order_status, 'changed', false
    );
  end if;

  if not (
    (v_order.order_status = 'sale_confirmed' and p_new_status = 'preparing')
    or (v_order.order_status = 'preparing' and p_new_status = 'ready')
    or (v_order.order_status = 'ready' and p_new_status = 'delivered')
  ) then
    raise exception 'انتقال غير مسموح من "%" إلى "%"', v_order.order_status, p_new_status
      using errcode = 'P0001';
  end if;

  update public.orders set order_status = p_new_status where id = p_order_id;

  perform private.log_audit('update_fulfillment_status', 'order', p_order_id,
    jsonb_build_object('from', v_order.order_status, 'to', p_new_status));

  return jsonb_build_object(
    'order_id', p_order_id,
    'order_status', p_new_status,
    'previous_status', v_order.order_status,
    'changed', true
  );
end;
$$;

-- تسوية المخزون (توريد/صرف/جرد) مع سجل حركة وidempotency.
-- p_quantity_delta موجب = إضافة، سالب = خصم. p_expected_stock = الرصيد الحالي كما يراه المدير.
create or replace function public.adjust_inventory(
  p_product_id uuid,
  p_quantity_delta integer,
  p_expected_stock integer,
  p_reason text,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid        uuid;
  v_existing   public.inventory_transactions%rowtype;
  v_product    public.products%rowtype;
  v_reason     text;
  v_new_stock  integer;
  v_type       text;
  v_tx_id      uuid;
begin
  v_uid := private.assert_admin();

  if p_idempotency_key is null then
    raise exception 'مفتاح منع التكرار مطلوب' using errcode = '22023';
  end if;
  if p_quantity_delta is null or p_quantity_delta = 0 then
    raise exception 'التغيير في المخزون يجب أن يكون رقماً غير صفري' using errcode = '22023';
  end if;
  if p_quantity_delta < -10000000 or p_quantity_delta > 10000000 then
    raise exception 'التغيير في المخزون كبير جداً' using errcode = '22023';
  end if;
  if p_expected_stock is null or p_expected_stock < 0 then
    raise exception 'الرصيد المتوقع غير صالح' using errcode = '22023';
  end if;

  v_reason := btrim(coalesce(p_reason, ''));
  if char_length(v_reason) < 2 or char_length(v_reason) > 500 then
    raise exception 'سبب التسوية مطلوب (من 2 إلى 500 حرف)' using errcode = '22023';
  end if;

  -- القفل أولاً ثم فحص المفتاح: يمنع سباق إعادة الإرسال المتزامنة.
  select * into v_product from public.products p where p.id = p_product_id for update;
  if not found then
    raise exception 'المنتج غير موجود' using errcode = 'P0002';
  end if;

  select * into v_existing
  from public.inventory_transactions t
  where t.idempotency_key = p_idempotency_key;
  if found then
    if v_existing.product_id = p_product_id
       and v_existing.quantity = abs(p_quantity_delta)
       and (
         (v_existing.transaction_type = 'adjustment_in' and p_quantity_delta > 0)
         or (v_existing.transaction_type = 'adjustment_out' and p_quantity_delta < 0)
       ) then
      return jsonb_build_object(
        'transaction_id', v_existing.id,
        'product_id', v_existing.product_id,
        'stock_quantity', v_existing.stock_after,
        'reserved_quantity', v_existing.reserved_after,
        'available_quantity', v_existing.stock_after - v_existing.reserved_after,
        'idempotent', true
      );
    end if;
    raise exception 'مفتاح منع التكرار مستخدم لعملية أخرى' using errcode = '23505';
  end if;

  if v_product.stock_quantity <> p_expected_stock then
    raise exception 'تغير رصيد المخزون (المتوقع %، الحالي %)؛ أعد تحميل الصفحة',
      p_expected_stock, v_product.stock_quantity using errcode = '40001';
  end if;

  v_new_stock := p_expected_stock + p_quantity_delta;
  if v_new_stock < 0 then
    raise exception 'لا يمكن أن يصبح المخزون سالباً' using errcode = 'P0001';
  end if;
  if v_new_stock > 100000000 then
    raise exception 'رصيد المخزون كبير جداً' using errcode = '22023';
  end if;
  if v_new_stock < v_product.reserved_quantity then
    raise exception 'لا يمكن تقليل المخزون إلى % لأنه أقل من الكمية المحجوزة (%)',
      v_new_stock, v_product.reserved_quantity using errcode = 'P0001';
  end if;

  v_type := case when p_quantity_delta > 0 then 'adjustment_in' else 'adjustment_out' end;

  update public.products set stock_quantity = v_new_stock where id = p_product_id;

  insert into public.inventory_transactions (
    product_id, transaction_type, quantity, stock_after, reserved_after,
    notes, idempotency_key, created_by
  )
  values (
    p_product_id, v_type, abs(p_quantity_delta), v_new_stock, v_product.reserved_quantity,
    v_reason, p_idempotency_key, v_uid
  )
  returning id into v_tx_id;

  perform private.log_audit('adjust_inventory', 'product', p_product_id,
    jsonb_build_object(
      'transaction_id', v_tx_id,
      'type', v_type,
      'quantity', abs(p_quantity_delta),
      'stock_before', p_expected_stock,
      'stock_after', v_new_stock,
      'reserved', v_product.reserved_quantity,
      'reason', v_reason
    ));

  return jsonb_build_object(
    'transaction_id', v_tx_id,
    'product_id', p_product_id,
    'stock_quantity', v_new_stock,
    'reserved_quantity', v_product.reserved_quantity,
    'available_quantity', v_new_stock - v_product.reserved_quantity,
    'idempotent', false
  );
end;
$$;

-- إنشاء منتج جديد + تسجيل الرصيد الافتتاحي كحركة مخزون.
create or replace function public.create_product(
  p_sku text,
  p_name text,
  p_description text,
  p_category_id uuid,
  p_sale_price numeric,
  p_stock_quantity integer,
  p_is_active boolean,
  p_is_featured boolean,
  p_image_path text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid   uuid;
  v_sku   text := btrim(coalesce(p_sku, ''));
  v_name  text := btrim(coalesce(p_name, ''));
  v_desc  text := nullif(btrim(coalesce(p_description, '')), '');
  v_image text := nullif(btrim(coalesce(p_image_path, '')), '');
  v_price numeric(14,2);
  v_id    uuid;
begin
  v_uid := private.assert_admin();

  if char_length(v_sku) < 1 or char_length(v_sku) > 64 then
    raise exception 'كود المنتج (SKU) مطلوب (حتى 64 حرفاً)' using errcode = '22023';
  end if;
  if char_length(v_name) < 1 or char_length(v_name) > 200 then
    raise exception 'اسم المنتج مطلوب (حتى 200 حرف)' using errcode = '22023';
  end if;
  if v_desc is not null and char_length(v_desc) > 2000 then
    raise exception 'وصف المنتج طويل جداً (الحد 2000 حرف)' using errcode = '22023';
  end if;
  if v_image is not null and char_length(v_image) > 500 then
    raise exception 'مسار الصورة طويل جداً' using errcode = '22023';
  end if;
  if p_sale_price is null then
    raise exception 'سعر البيع مطلوب' using errcode = '22023';
  end if;

  v_price := round(p_sale_price, 2);
  if v_price < 0 or v_price > 999999999999.99 then
    raise exception 'سعر البيع غير صالح' using errcode = '22023';
  end if;
  if p_stock_quantity is null or p_stock_quantity < 0 or p_stock_quantity > 100000000 then
    raise exception 'كمية المخزون غير صالحة' using errcode = '22023';
  end if;
  if p_is_active is null or p_is_featured is null then
    raise exception 'حالة المنتج غير صالحة' using errcode = '22023';
  end if;
  if p_category_id is not null
     and not exists (select 1 from public.categories c where c.id = p_category_id) then
    raise exception 'التصنيف غير موجود' using errcode = '22023';
  end if;
  if exists (select 1 from public.products p where upper(btrim(p.sku)) = upper(v_sku)) then
    raise exception 'كود المنتج "%" مستخدم بالفعل', v_sku using errcode = '23505';
  end if;

  insert into public.products (
    sku, name, description, category_id, image_path, sale_price,
    stock_quantity, is_active, is_featured
  )
  values (
    v_sku, v_name, v_desc, p_category_id, v_image, v_price,
    p_stock_quantity, p_is_active, p_is_featured
  )
  returning id into v_id;

  if p_stock_quantity > 0 then
    insert into public.inventory_transactions (
      product_id, transaction_type, quantity, stock_after, reserved_after, notes, created_by
    )
    values (v_id, 'opening', p_stock_quantity, p_stock_quantity, 0, 'رصيد افتتاحي عند إنشاء المنتج', v_uid);
  end if;

  perform private.log_audit('create_product', 'product', v_id,
    jsonb_build_object(
      'sku', v_sku, 'name', v_name, 'sale_price', v_price,
      'stock_quantity', p_stock_quantity, 'is_active', p_is_active,
      'is_featured', p_is_featured, 'category_id', p_category_id
    ));

  return jsonb_build_object(
    'id', v_id, 'sku', v_sku, 'name', v_name, 'description', v_desc,
    'category_id', p_category_id, 'image_path', v_image, 'sale_price', v_price,
    'stock_quantity', p_stock_quantity, 'reserved_quantity', 0, 'sold_quantity', 0,
    'is_active', p_is_active, 'is_featured', p_is_featured
  );
end;
$$;

-- تعديل بيانات منتج (بدون تعديل المخزون — المخزون له دالة adjust_inventory).
create or replace function public.update_product(
  p_product_id uuid,
  p_sku text,
  p_name text,
  p_description text,
  p_category_id uuid,
  p_sale_price numeric,
  p_is_active boolean,
  p_is_featured boolean,
  p_image_path text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid     uuid;
  v_product public.products%rowtype;
  v_sku     text := btrim(coalesce(p_sku, ''));
  v_name    text := btrim(coalesce(p_name, ''));
  v_desc    text := nullif(btrim(coalesce(p_description, '')), '');
  v_image   text := nullif(btrim(coalesce(p_image_path, '')), '');
  v_price   numeric(14,2);
begin
  v_uid := private.assert_admin();

  select * into v_product from public.products p where p.id = p_product_id for update;
  if not found then
    raise exception 'المنتج غير موجود' using errcode = 'P0002';
  end if;

  if char_length(v_sku) < 1 or char_length(v_sku) > 64 then
    raise exception 'كود المنتج (SKU) مطلوب (حتى 64 حرفاً)' using errcode = '22023';
  end if;
  if char_length(v_name) < 1 or char_length(v_name) > 200 then
    raise exception 'اسم المنتج مطلوب (حتى 200 حرف)' using errcode = '22023';
  end if;
  if v_desc is not null and char_length(v_desc) > 2000 then
    raise exception 'وصف المنتج طويل جداً (الحد 2000 حرف)' using errcode = '22023';
  end if;
  if v_image is not null and char_length(v_image) > 500 then
    raise exception 'مسار الصورة طويل جداً' using errcode = '22023';
  end if;
  if p_sale_price is null then
    raise exception 'سعر البيع مطلوب' using errcode = '22023';
  end if;

  v_price := round(p_sale_price, 2);
  if v_price < 0 or v_price > 999999999999.99 then
    raise exception 'سعر البيع غير صالح' using errcode = '22023';
  end if;
  if p_is_active is null or p_is_featured is null then
    raise exception 'حالة المنتج غير صالحة' using errcode = '22023';
  end if;
  if p_category_id is not null
     and not exists (select 1 from public.categories c where c.id = p_category_id) then
    raise exception 'التصنيف غير موجود' using errcode = '22023';
  end if;
  if exists (
    select 1 from public.products p
    where upper(btrim(p.sku)) = upper(v_sku) and p.id <> p_product_id
  ) then
    raise exception 'كود المنتج "%" مستخدم لمنتج آخر', v_sku using errcode = '23505';
  end if;

  update public.products
     set sku = v_sku,
         name = v_name,
         description = v_desc,
         category_id = p_category_id,
         image_path = v_image,
         sale_price = v_price,
         is_active = p_is_active,
         is_featured = p_is_featured
   where id = p_product_id;

  perform private.log_audit('update_product', 'product', p_product_id,
    jsonb_build_object(
      'before', jsonb_build_object(
        'sku', v_product.sku, 'name', v_product.name, 'description', v_product.description,
        'category_id', v_product.category_id, 'image_path', v_product.image_path,
        'sale_price', v_product.sale_price, 'is_active', v_product.is_active,
        'is_featured', v_product.is_featured
      ),
      'after', jsonb_build_object(
        'sku', v_sku, 'name', v_name, 'description', v_desc,
        'category_id', p_category_id, 'image_path', v_image,
        'sale_price', v_price, 'is_active', p_is_active, 'is_featured', p_is_featured
      )
    ));

  return jsonb_build_object(
    'id', p_product_id, 'sku', v_sku, 'name', v_name, 'description', v_desc,
    'category_id', p_category_id, 'image_path', v_image, 'sale_price', v_price,
    'stock_quantity', v_product.stock_quantity, 'reserved_quantity', v_product.reserved_quantity,
    'sold_quantity', v_product.sold_quantity, 'is_active', p_is_active, 'is_featured', p_is_featured
  );
end;
$$;

-- استيراد منتجات من CSV (إنشاء أو تحديث حسب SKU) بشكل ذرّي بالكامل.
-- كل صف: { sku, name, description?, category?, sale_price, stock_quantity?, is_active?, is_featured? }
--   * منتج جديد: stock_quantity = رصيد افتتاحي (أو 0).
--   * منتج موجود: اختلاف stock_quantity يُسجَّل كحركة تسوية، ويُرفض إن قلّ عن المحجوز.
create or replace function public.import_products(p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid          uuid;
  v_row          jsonb;
  v_idx          integer := 0;
  v_created      integer := 0;
  v_updated      integer := 0;
  v_sku          text;
  v_name         text;
  v_desc         text;
  v_cat_name     text;
  v_cat_id       uuid;
  v_price        numeric(14,2);
  v_stock        integer;
  v_has_stock    boolean;
  v_active       boolean;
  v_featured     boolean;
  v_existing     public.products%rowtype;
  v_new_stock    integer;
  v_new_id       uuid;
  v_delta        integer;
begin
  v_uid := private.assert_admin();

  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'بيانات الاستيراد غير صالحة' using errcode = '22023';
  end if;
  if jsonb_array_length(p_rows) > 5000 then
    raise exception 'عدد الصفوف أكبر من 5000؛ قسّم الملف إلى دفعات' using errcode = '22023';
  end if;
  if jsonb_array_length(p_rows) = 0 then
    return jsonb_build_object('created', 0, 'updated', 0, 'total', 0);
  end if;

  for v_row in select value from jsonb_array_elements(p_rows) loop
    v_idx := v_idx + 1;

    begin
      if jsonb_typeof(v_row) <> 'object' then
        raise exception 'الصف ليس كائن بيانات صالح';
      end if;

      v_sku := btrim(coalesce(v_row->>'sku', ''));
      if char_length(v_sku) < 1 or char_length(v_sku) > 64 then
        raise exception 'كود المنتج (SKU) مطلوب (حتى 64 حرفاً)';
      end if;

      v_name := btrim(coalesce(v_row->>'name', ''));
      if char_length(v_name) < 1 or char_length(v_name) > 200 then
        raise exception 'اسم المنتج مطلوب (حتى 200 حرف)';
      end if;

      if v_row ? 'description' then
        v_desc := nullif(btrim(coalesce(v_row->>'description', '')), '');
      else
        v_desc := null;
      end if;
      if v_desc is not null and char_length(v_desc) > 2000 then
        raise exception 'وصف المنتج طويل جداً';
      end if;

      if (v_row->>'sale_price') is null
         or (v_row->>'sale_price') !~ '^[0-9]+(\.[0-9]{1,2})?$' then
        raise exception 'سعر البيع غير صالح';
      end if;
      v_price := round((v_row->>'sale_price')::numeric, 2);
      if v_price < 0 or v_price > 999999999999.99 then
        raise exception 'سعر البيع غير صالح';
      end if;

      v_has_stock := false;
      v_stock := null;
      if v_row ? 'stock_quantity' and nullif(v_row->>'stock_quantity', '') is not null then
        if (v_row->>'stock_quantity') !~ '^[0-9]+$' then
          raise exception 'كمية المخزون غير صالحة';
        end if;
        v_stock := (v_row->>'stock_quantity')::integer;
        if v_stock < 0 or v_stock > 100000000 then
          raise exception 'كمية المخزون غير صالحة';
        end if;
        v_has_stock := true;
      end if;

      v_active := null;
      v_featured := null;
      if v_row ? 'is_active' and v_row->'is_active' <> 'null'::jsonb then
        if jsonb_typeof(v_row->'is_active') <> 'boolean' then
          raise exception 'قيمة is_active يجب أن تكون true أو false';
        end if;
        v_active := (v_row->>'is_active')::boolean;
      end if;
      if v_row ? 'is_featured' and v_row->'is_featured' <> 'null'::jsonb then
        if jsonb_typeof(v_row->'is_featured') <> 'boolean' then
          raise exception 'قيمة is_featured يجب أن تكون true أو false';
        end if;
        v_featured := (v_row->>'is_featured')::boolean;
      end if;

      v_cat_id := null;
      v_cat_name := btrim(coalesce(v_row->>'category', ''));
      if v_cat_name <> '' then
        if char_length(v_cat_name) > 100 then
          raise exception 'اسم التصنيف طويل جداً';
        end if;
        select c.id into v_cat_id
        from public.categories c
        where lower(btrim(c.name)) = lower(v_cat_name);
        if v_cat_id is null then
          insert into public.categories (name) values (v_cat_name) returning id into v_cat_id;
        end if;
      end if;

      select * into v_existing
      from public.products p
      where upper(btrim(p.sku)) = upper(v_sku)
      for update;

      if found then
        -- تحديث منتج موجود.
        v_new_stock := v_existing.stock_quantity;
        if v_has_stock then
          v_new_stock := v_stock;
          if v_new_stock < v_existing.reserved_quantity then
            raise exception 'لا يمكن تقليل المخزون إلى % لأنه أقل من الكمية المحجوزة (%)',
              v_new_stock, v_existing.reserved_quantity;
          end if;
        end if;

        update public.products p
           set name = v_name,
               description = case when v_row ? 'description' then v_desc else p.description end,
               category_id = case when v_cat_name <> '' then v_cat_id else p.category_id end,
               sale_price = v_price,
               stock_quantity = v_new_stock,
               is_active = coalesce(v_active, p.is_active),
               is_featured = coalesce(v_featured, p.is_featured)
         where p.id = v_existing.id;

        if v_has_stock and v_new_stock <> v_existing.stock_quantity then
          v_delta := v_new_stock - v_existing.stock_quantity;
          insert into public.inventory_transactions (
            product_id, transaction_type, quantity, stock_after, reserved_after, notes, created_by
          )
          values (
            v_existing.id,
            case when v_delta > 0 then 'adjustment_in' else 'adjustment_out' end,
            abs(v_delta), v_new_stock, v_existing.reserved_quantity,
            'استيراد CSV', v_uid
          );
        end if;

        v_updated := v_updated + 1;
      else
        -- إنشاء منتج جديد.
        v_new_stock := case when v_has_stock then v_stock else 0 end;
        insert into public.products (
          sku, name, description, category_id, sale_price,
          stock_quantity, is_active, is_featured
        )
        values (
          v_sku, v_name, v_desc, v_cat_id, v_price,
          v_new_stock, coalesce(v_active, true), coalesce(v_featured, false)
        )
        returning id into v_new_id;

        if v_new_stock > 0 then
          insert into public.inventory_transactions (
            product_id, transaction_type, quantity, stock_after, reserved_after, notes, created_by
          )
          values (v_new_id, 'opening', v_new_stock, v_new_stock, 0, 'رصيد افتتاحي عند الاستيراد', v_uid);
        end if;

        v_created := v_created + 1;
      end if;
    exception
      when others then
        raise exception 'خطأ في الصف رقم %: %', v_idx, sqlerrm using errcode = 'P0001';
    end;
  end loop;

  perform private.log_audit('import_products', 'product', null,
    jsonb_build_object('created', v_created, 'updated', v_updated));

  return jsonb_build_object('created', v_created, 'updated', v_updated, 'total', v_created + v_updated);
end;
$$;

-- ---------------------------------------------------------------------
-- ج) انتهاء صلاحية الحجوزات
-- ---------------------------------------------------------------------

-- التنفيذ الداخلي (يُستدعى من pg_cron أو من الغلاف الإداري).
create or replace function private.expire_reservations_internal()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order_id uuid;
  v_expires  timestamptz;
  v_released integer;
  v_count    integer := 0;
begin
  for v_order_id, v_expires in
    select o.id, o.reservation_expires_at
    from public.orders o
    where o.order_status = 'awaiting_payment'
      and o.payment_status = 'unpaid'
      and o.reservation_expires_at is not null
      and o.reservation_expires_at < now()
      and exists (
        select 1 from public.order_items oi
        where oi.order_id = o.id and oi.quantity_reserved > 0
      )
    order by o.id
    for update skip locked
  loop
    v_released := private.release_order_reservations(
      v_order_id, 'release_expired', 'انتهاء صلاحية الحجز', null, 'released'
    );

    update public.orders
       set order_status = 'reviewing',
           reservation_expires_at = null
     where id = v_order_id;

    insert into public.audit_logs (admin_user_id, action, entity_type, entity_id, details)
    values (
      null, 'expire_reservation', 'order', v_order_id,
      jsonb_build_object('released_quantity', v_released, 'expired_at', v_expires)
    );

    v_count := v_count + 1;
  end loop;

  return v_count;
end;
$$;

-- الغلاف الإداري: يُستدعى من لوحة التحكم عند فتحها/الضغط على زر.
create or replace function public.expire_reservations()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  perform private.assert_admin();
  v_count := private.expire_reservations_internal();
  return jsonb_build_object('expired_orders', v_count);
end;
$$;



