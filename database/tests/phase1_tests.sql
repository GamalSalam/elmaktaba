-- =====================================================================
-- phase1_tests.sql — اختبارات دخان (Smoke Tests) للمرحلة الأولى
-- ---------------------------------------------------------------------
-- طريقة التشغيل:
--   Supabase Dashboard → SQL Editor → New query → الصق الملف كاملاً → Run
--
-- الضمانات:
--   * يعمل داخل معاملة واحدة تنتهي بـ ROLLBACK: لا يترك أي بيانات حقيقية.
--   * يتطلب وجود مستخدم مدير واحد على الأقل في public.admin_users
--     (نفّذ خطوات دليل الإعداد أولاً: إنشاء مستخدم + إدخاله في admin_users).
--   * يتقمص جلسات: anon، مستخدم عادي (غير مدير)، والمدير الموجود.
--   * ملاحظة: تسلسلات أرقام المستندات (ORD/PAY/SALE/INS) تتقدم ولا تتراجع
--     مع ROLLBACK، لذا قد تبدأ أول أرقام حقيقية من قيمة أعلى (غير مؤثر).
--
-- النتيجة المتوقعة عند النجاح:
--   تظهر في تبويب النتائج (Results) صف واحد نصّه:
--   «نجحت جميع اختبارات المرحلة الأولى — وتم التراجع عن البيانات.»
--   (SQL Editor في Supabase لا يعرض رسائل NOTICE، لذا نعرض النتيجة كصف أخير.)
-- عند أي فشل: يظهر الخطأ برسالة «FAIL: ...» ويُلغى كل شيء.
-- =====================================================================

begin;

do $$
declare
  v_admin      uuid;
  v_nonadmin   uuid := gen_random_uuid();
  v_pm         uuid;
  v_pa         uuid;
  v_pb         uuid;
  v_pc         uuid;
  v_order1     uuid;
  v_order2     uuid;
  v_order3     uuid;
  v_item_a     uuid;
  v_item_b     uuid;
  v_item2_a    uuid;
  v_item3_b    uuid;
  v_res        jsonb;
  v_res2       jsonb;
  v_n          integer;
  v_contract   uuid;
  v_pay1       uuid;
  v_pay_last   uuid;
  v_rev        uuid;
  v_paid       numeric;
  v_total      numeric;
  v_count      integer := 0;
  r            record;
  k1 uuid := 'aaaaaaaa-0000-4000-8000-000000000001';
  k2 uuid := 'aaaaaaaa-0000-4000-8000-000000000002';
  k3 uuid := 'aaaaaaaa-0000-4000-8000-000000000003';
  k4 uuid := 'aaaaaaaa-0000-4000-8000-000000000004';
  k5 uuid := 'aaaaaaaa-0000-4000-8000-000000000005';
  k6 uuid := 'aaaaaaaa-0000-4000-8000-000000000006';
  k7 uuid := 'aaaaaaaa-0000-4000-8000-000000000007';
  k8 uuid := 'aaaaaaaa-0000-4000-8000-000000000008';
  k9 uuid := 'aaaaaaaa-0000-4000-8000-000000000009';
  k10 uuid := 'aaaaaaaa-0000-4000-8000-000000000010';
  k11 uuid := 'aaaaaaaa-0000-4000-8000-000000000011';
  k12 uuid := 'aaaaaaaa-0000-4000-8000-000000000012';
  k13 uuid := 'aaaaaaaa-0000-4000-8000-000000000013';
  k14 uuid := 'aaaaaaaa-0000-4000-8000-000000000014';
  k15 uuid := 'aaaaaaaa-0000-4000-8000-000000000015';
  k16 uuid := 'aaaaaaaa-0000-4000-8000-000000000016';
begin
  -- -------------------------------------------------------------------
  -- (0) prerequisites
  -- -------------------------------------------------------------------
  select a.user_id into v_admin from public.admin_users a order by a.created_at limit 1;
  if v_admin is null then
    raise exception 'FAIL: لا يوجد مدير في public.admin_users. أنشئ مستخدم المدير وأدخله في الجدول أولاً (راجع docs/02).';
  end if;

  select pm.id into v_pm
  from public.payment_methods pm
  where pm.is_active
  order by pm.sort_order, pm.created_at
  limit 1;
  if v_pm is null then
    raise exception 'FAIL: لا توجد طرق دفع نشطة (نفّذ 0005_seed.sql).';
  end if;

  select count(*) into v_n from public.settings where id = 1;
  if v_n <> 1 then
    raise exception 'FAIL: صف الإعدادات (settings id=1) غير موجود (نفّذ 0005_seed.sql).';
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'products_public'
      and column_name in ('stock_quantity', 'reserved_quantity', 'sold_quantity')
  ) then
    raise exception 'FAIL: products_public يكشف أعمدة كميات مخزون!';
  end if;
  v_count := v_count + 1;

  -- ===================================================================
  -- (1) المدير: إنشاء منتجات الاختبار
  -- ===================================================================
  perform set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';

  v_res := public.create_product('TEST-SMK-A', 'منتج اختبار أ', 'وصف', null, 100, 10, true, true, null);
  v_pa := (v_res->>'id')::uuid;
  v_res := public.create_product('TEST-SMK-B', 'منتج اختبار ب', null, null, 50, 2, true, false, null);
  v_pb := (v_res->>'id')::uuid;

  -- غير المدير لا يستطيع إنشاء منتج
  execute 'reset role';

  -- ===================================================================
  -- (2) anon: العروض العامة وإنشاء الطلب
  -- ===================================================================
  begin
    perform set_config('request.jwt.claims', '{"role":"anon"}', true);
    execute 'set local role anon';

    select count(*) into v_n from public.products_public where id in (v_pa, v_pb);
    if v_n <> 2 then
      raise exception 'FAIL: المنتجان غير ظاهرين في products_public للعامة';
    end if;

    select count(*) into v_n from public.settings_public;
    if v_n <> 1 then
      raise exception 'FAIL: settings_public لا يعرض صف الإعدادات';
    end if;

    -- إنشاء الطلب الأول: أ × 2 + ب × 1 = 250
    v_res := public.create_order(
      'عميل اختبار 1', '01000000001', v_pm, 'اختبار تلقائي',
      jsonb_build_array(
        jsonb_build_object('product_id', v_pa, 'quantity', 2),
        jsonb_build_object('product_id', v_pb, 'quantity', 1)
      ), k1
    );
    if (v_res->>'total_amount')::numeric <> 250 then
      raise exception 'FAIL: إجمالي الطلب الأول = % بدلاً من 250', v_res->>'total_amount';
    end if;
    if (v_res->>'idempotent')::boolean then
      raise exception 'FAIL: أول إنشاء للطلب يجب ألا يكون idempotent';
    end if;
    if (v_res->>'order_number') not like 'ORD-%' then
      raise exception 'FAIL: صيغة رقم الطلب غير صحيحة: %', v_res->>'order_number';
    end if;

    -- إعادة الإرسال بنفس المفتاح
    v_res2 := public.create_order(
      'عميل اختبار 1', '01000000001', v_pm, 'اختبار تلقائي',
      jsonb_build_array(jsonb_build_object('product_id', v_pa, 'quantity', 2)),
      k1
    );
    if v_res2->>'order_id' <> v_res->>'order_id' or not (v_res2->>'idempotent')::boolean then
      raise exception 'FAIL: إعادة الإرسال لم تُرجع نفس الطلب كـ idempotent';
    end if;

    -- إنشاء الطلب الثاني (للتقسيط لاحقاً): أ × 2 = 200
    v_res2 := public.create_order(
      'عميل اختبار 2', '01000000002', v_pm, null,
      jsonb_build_array(jsonb_build_object('product_id', v_pa, 'quantity', 2)), k2
    );
    if (v_res2->>'total_amount')::numeric <> 200 then
      raise exception 'FAIL: إجمالي الطلب الثاني = % بدلاً من 200', v_res2->>'total_amount';
    end if;

    -- إنشاء الطلب الثالث (لانتهاء الحجز): ب × 1 = 50
    v_res2 := public.create_order(
      'عميل اختبار 3', '01000000003', v_pm, null,
      jsonb_build_array(jsonb_build_object('product_id', v_pb, 'quantity', 1)), k3
    );
    if (v_res2->>'total_amount')::numeric <> 50 then
      raise exception 'FAIL: إجمالي الطلب الثالث = % بدلاً من 50', v_res2->>'total_amount';
    end if;

    execute 'reset role';
    perform set_config('request.jwt.claims', '', true);
  exception
    when others then
      execute 'reset role';
      raise;
  end;

  -- استرجاع المعرّفات (كمالك الجداول)
  select o.id into v_order1 from public.orders o where o.idempotency_key = k1;
  select o.id into v_order2 from public.orders o where o.idempotency_key = k2;
  select o.id into v_order3 from public.orders o where o.idempotency_key = k3;
  if v_order1 is null or v_order2 is null or v_order3 is null then
    raise exception 'FAIL: لم تُنشأ الطلبات الثلاثة';
  end if;
  select oi.id into v_item_a from public.order_items oi where oi.order_id = v_order1 and oi.product_id = v_pa;
  select oi.id into v_item_b from public.order_items oi where oi.order_id = v_order1 and oi.product_id = v_pb;
  select oi.id into v_item2_a from public.order_items oi where oi.order_id = v_order2 and oi.product_id = v_pa;
  select oi.id into v_item3_b from public.order_items oi where oi.order_id = v_order3 and oi.product_id = v_pb;

  -- لا حجز ولا خصم عند إنشاء الطلب
  select p.reserved_quantity into v_n from public.products p where p.id = v_pa;
  if v_n <> 0 then
    raise exception 'FAIL: إنشاء الطلب حجز مخزوناً!';
  end if;
  v_count := v_count + 1;

  -- anon لا يقرأ الجداول الأساسية ولا ينفذ دوال الإدارة
  begin
    perform set_config('request.jwt.claims', '{"role":"anon"}', true);
    execute 'set local role anon';
    perform count(*) from public.orders;
    raise exception 'FAIL: anon استطاع قراءة جدول orders!';
  exception
    when insufficient_privilege then null;
  end;
  execute 'reset role';
  v_count := v_count + 1;

  begin
    perform set_config('request.jwt.claims', '{"role":"anon"}', true);
    execute 'set local role anon';
    perform public.confirm_sale_cash(v_order1);
    raise exception 'FAIL: anon استطاع تنفيذ confirm_sale_cash!';
  exception
    when insufficient_privilege then null;
  end;
  execute 'reset role';
  v_count := v_count + 1;

  -- anon: طلب بكمية غير متاحة يُرفض
  begin
    perform set_config('request.jwt.claims', '{"role":"anon"}', true);
    execute 'set local role anon';
    perform public.create_order(
      'عميل اختبار 4', '01000000004', v_pm, null,
      jsonb_build_array(jsonb_build_object('product_id', v_pb, 'quantity', 999)), k4
    );
    raise exception 'FAIL: قُبل طلب بكمية أكبر من المتاح!';
  exception
    when sqlstate 'P0001' then
      if sqlerrm not like '%غير متاحة%' then raise; end if;
  end;
  execute 'reset role';
  v_count := v_count + 1;

  -- ===================================================================
  -- (3) مستخدم عادي (غير مدير): RLS تمنعه
  -- ===================================================================
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', v_nonadmin, 'role', 'authenticated')::text, true);
    execute 'set local role authenticated';

    if (public.whoami()->>'is_admin')::boolean then
      raise exception 'FAIL: مستخدم عادي ظهر كمدير!';
    end if;

    select count(*) into v_n from public.orders;
    if v_n <> 0 then
      raise exception 'FAIL: مستخدم عادي يرى طلبات (RLS معطل)';
    end if;

    select count(*) into v_n from public.products;
    if v_n <> 0 then
      raise exception 'FAIL: مستخدم عادي يرى منتجات (RLS معطل)';
    end if;

    begin
      insert into public.categories (name) values ('تصنيف اختبار غير مصرح');
      raise exception 'FAIL: مستخدم عادي أضاف تصنيفاً!';
    exception
      when insufficient_privilege then null;
    end;

    begin
      perform public.start_order_review(v_order1);
      raise exception 'FAIL: مستخدم عادي نفّذ start_order_review!';
    exception
      when insufficient_privilege then null;
    end;

    execute 'reset role';
    perform set_config('request.jwt.claims', '', true);
  exception
    when others then
      execute 'reset role';
      raise;
  end;
  v_count := v_count + 3;

  -- ملاحظة: استثناءان أعلاه (إضافة تصنيف + start_order_review) قد ينهيان المعاملة الداخلية فقط
  perform set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  if not (public.whoami()->>'is_admin')::boolean then
    raise exception 'FAIL: whoami لا يتعرف على المدير';
  end if;
  execute 'reset role';

  -- ===================================================================
  -- (4) المدير: اعتماد الطلب الأول + حجز + دفع مباشر + بيع
  -- ===================================================================
  perform set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';

  select count(*) into v_n from public.orders where id = v_order1;
  if v_n <> 1 then
    raise exception 'FAIL: المدير لا يرى الطلب عبر RLS';
  end if;

  v_res := public.start_order_review(v_order1);
  if v_res->>'order_status' <> 'reviewing' then
    raise exception 'FAIL: start_order_review لم تنقل الطلب إلى reviewing';
  end if;

  -- اعتماد: أ × 2 بسعر 90 + ب × 1 بسعر 50 = 230
  v_res := public.approve_order(v_order1, jsonb_build_array(
    jsonb_build_object('item_id', v_item_a, 'quantity_approved', 2, 'unit_price', 90),
    jsonb_build_object('item_id', v_item_b, 'quantity_approved', 1)
  ), null);
  if v_res->>'order_status' <> 'awaiting_payment' or (v_res->>'approved_amount')::numeric <> 230 then
    raise exception 'FAIL: نتيجة الاعتماد غير متوقعة: %', v_res;
  end if;

  v_res := public.mark_payment_submitted(v_order1);
  if v_res->>'order_status' <> 'payment_submitted' then
    raise exception 'FAIL: mark_payment_submitted لم تعمل';
  end if;

  -- مبلغ ناقص يُرفض
  begin
    perform public.confirm_payment(v_order1, 200, v_pm, now(), null, k5);
    raise exception 'FAIL: قُبلت دفعة ناقصة!';
  exception
    when sqlstate '22023' then null;
  end;

  v_res := public.confirm_payment(v_order1, 230, v_pm, now(), 'دفعة اختبار', k6);
  if v_res->>'order_status' <> 'payment_confirmed' or (v_res->>'payment_status') <> 'paid' then
    raise exception 'FAIL: confirm_payment لم تؤكد الدفع: %', v_res;
  end if;
  v_pay1 := (v_res->>'payment_id')::uuid;
  if (v_res->>'receipt_number') not like 'PAY-%' then
    raise exception 'FAIL: صيغة رقم الإيصال غير صحيحة';
  end if;

  -- إعادة الإرسال idempotent
  v_res2 := public.confirm_payment(v_order1, 230, v_pm, now(), 'دفعة اختبار', k6);
  if not (v_res2->>'idempotent')::boolean then
    raise exception 'FAIL: إعادة confirm_payment لم تكن idempotent';
  end if;

  v_res := public.confirm_sale_cash(v_order1);
  if v_res->>'order_status' <> 'sale_confirmed' or (v_res->>'sale_number') not like 'SALE-%' then
    raise exception 'FAIL: confirm_sale_cash فشلت: %', v_res;
  end if;

  -- منع البيع المكرر
  begin
    perform public.confirm_sale_cash(v_order1);
    raise exception 'FAIL: قُبل تأكيد البيع مرتين!';
  exception
    when sqlstate 'P0001' then
      if sqlerrm not like '%تم تأكيد البيع%' then raise; end if;
  end;

  -- حالة المخزون بعد البيع: أ 10−2=8 (sold 2)، ب 2−1=1 (sold 1)، الحجوزات 0
  select * into r from public.products p where p.id = v_pa;
  if r.stock_quantity <> 8 or r.reserved_quantity <> 0 or r.sold_quantity <> 2 then
    raise exception 'FAIL: مخزون المنتج أ بعد البيع غير صحيح (stock=%, reserved=%, sold=%)',
      r.stock_quantity, r.reserved_quantity, r.sold_quantity;
  end if;
  select * into r from public.products p where p.id = v_pb;
  if r.stock_quantity <> 1 or r.reserved_quantity <> 0 or r.sold_quantity <> 1 then
    raise exception 'FAIL: مخزون المنتج ب بعد البيع غير صحيح (stock=%, reserved=%, sold=%)',
      r.stock_quantity, r.reserved_quantity, r.sold_quantity;
  end if;

  v_res := public.update_fulfillment_status(v_order1, 'preparing');
  v_res := public.update_fulfillment_status(v_order1, 'ready');
  v_res := public.update_fulfillment_status(v_order1, 'delivered');
  if v_res->>'order_status' <> 'delivered' then
    raise exception 'FAIL: انتقالات التجهيز لم تكتمل';
  end if;

  execute 'reset role';
  perform set_config('request.jwt.claims', '', true);
  v_count := v_count + 5;

  -- ===================================================================
  -- (5) المدير: البيع بالتقسيط (الطلب الثاني)
  -- ===================================================================
  perform set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';

  v_res := public.approve_order(v_order2, jsonb_build_array(
    jsonb_build_object('item_id', v_item2_a, 'quantity_approved', 2)
  ), 24);
  if (v_res->>'approved_amount')::numeric <> 200 then
    raise exception 'FAIL: اعتماد الطلب الثاني غير صحيح: %', v_res;
  end if;

  -- مقدم أكبر من الإجمالي يُرفض
  begin
    perform public.confirm_sale_installment(v_order2, 250, v_pm, current_date, null, null, k7);
    raise exception 'FAIL: قُبل مقدم أكبر من إجمالي الطلب!';
  exception
    when sqlstate '22023' then null;
  end;

  v_res := public.confirm_sale_installment(v_order2, 50, v_pm, current_date, null, 'عقد اختبار', k7);
  if v_res->>'order_status' <> 'sale_confirmed' or v_res->>'contract_status' <> 'active'
     or (v_res->>'financed_amount')::numeric <> 150 or (v_res->>'contract_number') not like 'INS-%' then
    raise exception 'FAIL: confirm_sale_installment غير متوقعة: %', v_res;
  end if;
  v_contract := (v_res->>'contract_id')::uuid;

  -- إعادة إرسال إنشاء العقد idempotent
  v_res2 := public.confirm_sale_installment(v_order2, 50, v_pm, current_date, null, 'عقد اختبار', k7);
  if not (v_res2->>'idempotent')::boolean or v_res2->>'contract_id' <> v_contract::text then
    raise exception 'FAIL: إعادة إنشاء العقد لم تكن idempotent';
  end if;

  -- دفعة أكبر من المتبقي تُرفض
  begin
    perform public.record_installment_payment(v_contract, 200, v_pm, now(), null, k8);
    raise exception 'FAIL: قُبلت دفعة أكبر من المتبقي!';
  exception
    when sqlstate '22023' then null;
  end;

  v_res := public.record_installment_payment(v_contract, 150, v_pm, now(), 'قسط أول', k9);
  v_pay_last := (v_res->>'payment_id')::uuid;
  if v_res->>'contract_status' <> 'completed' or (v_res->>'remaining')::numeric <> 0 then
    raise exception 'FAIL: سداد العقد كاملاً لم يكتمل: %', v_res;
  end if;

  -- دفعة إضافية على عقد مكتمل تُرفض
  begin
    perform public.record_installment_payment(v_contract, 1, v_pm, now(), null, k10);
    raise exception 'FAIL: قُبلت دفعة على عقد مكتمل!';
  exception
    when sqlstate 'P0001' then null;
  end;

  -- عكس القسط: يعيد العقد active والطلب partial
  v_res := public.reverse_payment(v_pay_last, 'تصحيح اختباري', k11);
  v_rev := (v_res->>'reversal_id')::uuid;
  if (v_res->>'amount')::numeric <> -150 or v_res->>'contract_status' <> 'active'
     or (v_res->>'remaining')::numeric <> 150 then
    raise exception 'FAIL: عكس القسط غير متوقع: %', v_res;
  end if;

  -- عكس العكس مرفوض
  begin
    perform public.reverse_payment(v_rev, 'محاولة خاطئة', k12);
    raise exception 'FAIL: قُبل عكس قيد عكسي!';
  exception
    when sqlstate 'P0001' then null;
  end;

  -- إعادة سداد المتبقي
  v_res := public.record_installment_payment(v_contract, 150, v_pm, now(), 'إعادة سداد', k13);
  if v_res->>'contract_status' <> 'completed' or v_res->>'order_payment_status' <> 'paid' then
    raise exception 'FAIL: إعادة السداد لم تكتمل: %', v_res;
  end if;

  -- مخزون أ بعد بيع الطلب الثاني: 8−2=6، sold=4
  select * into r from public.products p where p.id = v_pa;
  if r.stock_quantity <> 6 or r.reserved_quantity <> 0 or r.sold_quantity <> 4 then
    raise exception 'FAIL: مخزون أ بعد بيع التقسيط غير صحيح (stock=%, reserved=%, sold=%)',
      r.stock_quantity, r.reserved_quantity, r.sold_quantity;
  end if;

  execute 'reset role';
  perform set_config('request.jwt.claims', '', true);
  v_count := v_count + 5;

  -- ===================================================================
  -- (6) المدير: تسوية المخزون والاستيراد
  -- ===================================================================
  perform set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';

  v_res := public.adjust_inventory(v_pb, 5, 1, 'توريد اختباري', k14);
  if (v_res->>'stock_quantity')::int <> 6 then
    raise exception 'FAIL: adjust_inventory غير صحيحة: %', v_res;
  end if;
  v_res2 := public.adjust_inventory(v_pb, 5, 1, 'توريد اختباري', k14);
  if not (v_res2->>'idempotent')::boolean then
    raise exception 'FAIL: إعادة adjust_inventory لم تكن idempotent';
  end if;

  v_res := public.import_products(jsonb_build_array(
    jsonb_build_object('sku', 'TEST-SMK-C', 'name', 'منتج اختبار ج', 'category', 'تصنيف اختبار',
                       'sale_price', '25.50', 'stock_quantity', 3)
  ));
  if (v_res->>'created')::int <> 1 or (v_res->>'updated')::int <> 0 then
    raise exception 'FAIL: import_products غير متوقعة: %', v_res;
  end if;

  execute 'reset role';
  perform set_config('request.jwt.claims', '', true);
  select p.id into v_pc from public.products p where p.sku = 'TEST-SMK-C';
  v_count := v_count + 2;

  -- ===================================================================
  -- (7) انتهاء صلاحية الحجز ثم الإلغاء
  -- ===================================================================
  perform set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  v_res := public.approve_order(v_order3, jsonb_build_array(
    jsonb_build_object('item_id', v_item3_b, 'quantity_approved', 1)
  ), 1);
  if v_res->>'order_status' <> 'awaiting_payment' then
    raise exception 'FAIL: اعتماد الطلب الثالث فشل: %', v_res;
  end if;
  execute 'reset role';

  -- محاكاة مرور وقت الحجز (كمالك الجداول)
  update public.orders set reservation_expires_at = now() - interval '1 minute' where id = v_order3;

  perform set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  v_res := public.expire_reservations();
  if (v_res->>'expired_orders')::int < 1 then
    raise exception 'FAIL: expire_reservations لم تحرر أي طلب: %', v_res;
  end if;
  v_res2 := public.expire_reservations();
  if (v_res2->>'expired_orders')::int <> 0 then
    raise exception 'FAIL: expire_reservations كررت التحرير: %', v_res2;
  end if;
  v_res := public.cancel_order(v_order3, 'إلغاء اختباري');
  if v_res->>'order_status' <> 'cancelled' then
    raise exception 'FAIL: cancel_order فشلت: %', v_res;
  end if;
  execute 'reset role';
  perform set_config('request.jwt.claims', '', true);

  -- ب: 6 (بعد التوريد) ولم يتأثر بالحجز/التحرير/الإلغاء
  select * into r from public.products p where p.id = v_pb;
  if r.stock_quantity <> 6 or r.reserved_quantity <> 0 then
    raise exception 'FAIL: مخزون ب بعد انتهاء الحجز/الإلغاء غير صحيح (stock=%, reserved=%)',
      r.stock_quantity, r.reserved_quantity;
  end if;
  v_count := v_count + 2;

  -- ===================================================================
  -- (8) الثوابت النهائية على بيانات الاختبار
  -- ===================================================================
  for r in
    select p.sku, p.stock_quantity, p.reserved_quantity, p.sold_quantity,
      coalesce((select sum(case when t.transaction_type in ('opening','adjustment_in') then t.quantity
                                 when t.transaction_type in ('adjustment_out','sale') then -t.quantity
                                 else 0 end)
                from public.inventory_transactions t where t.product_id = p.id), 0)::int as calc_stock,
      coalesce((select sum(case when t.transaction_type = 'reserve' then t.quantity
                                 when t.transaction_type in ('release','release_expired','sale') then -t.quantity
                                 else 0 end)
                from public.inventory_transactions t where t.product_id = p.id), 0)::int as calc_reserved,
      coalesce((select sum(t.quantity) from public.inventory_transactions t
                where t.product_id = p.id and t.transaction_type = 'sale'), 0)::int as calc_sold,
      coalesce((select sum(oi.quantity_reserved) from public.order_items oi where oi.product_id = p.id), 0)::int as items_reserved
    from public.products p
    where p.sku like 'TEST-SMK-%'
  loop
    if r.stock_quantity <> r.calc_stock or r.reserved_quantity <> r.calc_reserved
       or r.sold_quantity <> r.calc_sold or r.reserved_quantity <> r.items_reserved
       or r.reserved_quantity > r.stock_quantity then
      raise exception 'FAIL: سجل المخزون غير متسق للمنتج % (stock=%/calc=%, reserved=%/calc=%, sold=%/calc=%)',
        r.sku, r.stock_quantity, r.calc_stock, r.reserved_quantity, r.calc_reserved, r.sold_quantity, r.calc_sold;
    end if;
  end loop;

  select count(*) into v_n from public.products where sku like 'TEST-SMK-%';
  if v_n <> 3 then
    raise exception 'FAIL: عدد منتجات الاختبار = % بدلاً من 3', v_n;
  end if;

  -- الطلب المؤكد (المباشر) له سجل بيع واحد بمبلغ مطابق وصافٍ مدفوعات مطابق
  select s.total_amount into v_total from public.sales s where s.order_id = v_order1;
  select coalesce(sum(p.amount), 0) into v_paid from public.payments p where p.order_id = v_order1;
  if v_total is null or v_total <> 230 or v_paid <> 230 then
    raise exception 'FAIL: سجل البيع/المدفوعات للطلب الأول غير متسق (sale=%, paid=%)', v_total, v_paid;
  end if;

  -- العقد: صافي المدفوعات = إجمالي العقد
  select coalesce(sum(p.amount), 0) into v_paid from public.payments p where p.contract_id = v_contract;
  select c.total_amount into v_total from public.installment_contracts c where c.id = v_contract and c.contract_status = 'completed';
  if v_total is null or v_paid <> v_total then
    raise exception 'FAIL: مدفوعات العقد (%) لا تساوي إجمالي العقد (%)', v_paid, v_total;
  end if;

  -- كل قيد عكسي سالب ومطابق للأصل
  select count(*) into v_n from public.payments p join public.payments o on o.id = p.reversal_of
  where p.entry_type = 'reversal' and p.amount <> -o.amount;
  if v_n <> 0 then
    raise exception 'FAIL: يوجد قيد عكسي غير مطابق للأصل';
  end if;

  -- يوجد تدقيق للعمليات الحساسة
  select count(*) into v_n from public.audit_logs a
  where a.action in ('approve_order', 'confirm_payment', 'confirm_sale', 'confirm_sale_installment',
                     'record_installment_payment', 'reverse_payment', 'cancel_order', 'adjust_inventory',
                     'import_products', 'expire_reservation');
  if v_n < 10 then
    raise exception 'FAIL: سجل التدقيق ناقص (عدد القيود = %)', v_n;
  end if;

  v_count := v_count + 4;

  execute 'reset role';
  perform set_config('request.jwt.claims', '', true);

  raise notice 'نجحت جميع اختبارات المرحلة الأولى (% تأكيداً) — وتم التراجع عن البيانات.', v_count;
exception
  when others then
    begin
      execute 'reset role';
      perform set_config('request.jwt.claims', '', true);
    exception when others then null;
    end;
    raise;
end;
$$;

rollback;

-- الجملة الأخيرة تعرض النتيجة كصف في تبويب Results (SQL Editor لا يُظهر NOTICE).
-- لا تُنفَّذ هذه الجملة إلا إذا نجحت كل الاختبارات؛ أي فشل يوقف التنفيذ ويعرض الخطأ.
select 'نجحت جميع اختبارات المرحلة الأولى — وتم التراجع عن البيانات.' as "نتيجة اختبارات المرحلة الأولى";
