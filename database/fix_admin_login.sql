-- =====================================================================
-- fix_admin_login.sql — فحص وإصلاح دخول المدير (آمن + قابل لإعادة التشغيل)
-- ---------------------------------------------------------------------
-- متى تستخدمه؟ عندما تظهر «هذا الحساب ليس حساب مدير معتمداً» في login.html
-- أو عندما تُعاد كتابتك من admin.html إلى login.html رغم أن كلمة المرور صحيحة.
--
-- الفكرة: الدخول يمرّ على 3 بوابات:
--   (1) مستخدم في Authentication + كلمة مرور صحيحة + بريد مؤكد.
--   (2) صف بنفس user_id في public.admin_users           ← هذا الملف يصلحها.
--   (3) دالة public.whoami() منفذة وممنوحة (0003 + 0004 + reload schema).
-- هذا الملف يُشخّص البوابات الثلاث (الخطوة 1 للقراءة فقط)، ثم يصلح (2)
-- بالبريد الإلكتروني مباشرةً — بدون نسخ/لصق معرّف يدوي قد يخطئ (وهو سبب
-- شائع للمشكلة). لا يحذف أي مستخدم ولا أي بيانات، وتشغيله مرات متعددة آمن.
--
-- طريقة الاستخدام:
--   * افتح Supabase ← SQL Editor ← تبويباً جديداً فارغاً، والصق هذا الملف كاملاً.
--   * غيّر قيمة v_admin_email في الخطوة 2 فقط إن أردت حساباً غير الافتراضي.
--   * اضغط Run، ثم نفّذ استعلامات «التحقق بعد الإصلاح» في نهاية الملف
--     (أو أعد تشغيل الملف كاملاً: الخطوة 1 ستُظهر النتيجة الصحيحة).
--   * ثم جرّب الدخول من login.html (يفضّل داخل نافذة خاصة/Incognito أول مرة).
--
-- ⚠️ إن كنت تستخدم owner@gmail.com كمدير بدل الافتراضي أدناه، غيّر البريد
--    في الخطوة 2 إليه وشغّل الملف. لإضافة أكثر من مدير كرّر الخطوة 2 لكل بريد.
-- =====================================================================


-- =====================================================================
-- الخطوة 1) تشخيص للقراءة فقط — شغّلها أولاً واقرأ النتائج في تبويب Results
-- =====================================================================

-- 1-أ) مستخدمو Authentication: هل البريد مؤكد؟ وكم هوية (Provider) له؟
--      identities_count = 0  ← الحساب أُنشئ بطريقة ناقصة (يظهر عمود Providers
--      فارغاً «-» في اللوحة). إن استمر «كلمة المرور غير صحيحة» رغم صحتها،
--      احذف هذا المستخدم وأعد إنشاءه من Authentication ← Users ← Add user
--      مع تفعيل Auto Confirm User، ثم شغّل هذا الملف من جديد (يُضاف بالبريد).
select
  u.id,
  u.email,
  (u.email_confirmed_at is not null) as email_confirmed,
  u.created_at,
  u.last_sign_in_at,
  count(i.id) as identities_count,
  u.raw_app_meta_data ->> 'providers' as providers
from auth.users u
left join auth.identities i on i.user_id = u.id
group by u.id, u.email, u.email_confirmed_at, u.created_at, u.last_sign_in_at, u.raw_app_meta_data
order by u.created_at;

-- 1-ب) مَن المضافون حالياً كمديرين؟ (قارن UID هنا بـ UID حسابك في 1-أ حرفياً)
select
  a.user_id,
  a.full_name,
  u.email,
  (u.id is not null) as auth_user_exists
from public.admin_users a
left join auth.users u on u.id = a.user_id
order by a.created_at;

-- 1-ج) مستخدمون في Auth وليسوا مديرين (هذه قائمة «الممنوعين من الدخول» حالياً).
--      إن ظهر بريدك هنا فهو سبب المشكلة، والخطوة 2 ستصلحه.
select u.id, u.email
from auth.users u
where not exists (select 1 from public.admin_users a where a.user_id = u.id)
order by u.created_at;

-- 1-د) أساسيات الدالة: هل whoami موجودة وممنوحة للـ authenticated؟ وهل صف settings موجود؟
select
  exists (
    select 1 from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'whoami'
  ) as whoami_exists,
  has_function_privilege('authenticated', 'public.whoami()', 'execute') as whoami_granted_to_authenticated,
  exists (select 1 from public.settings s where s.id = 1) as settings_row_exists,
  (select count(*) from public.payment_methods) as payment_methods_count;

-- ملاحظة مهمة: لا تختبر whoami() هنا في SQL Editor كدليل نجاح/فشل؛
-- auth.uid() تكون NULL في SQL Editor فيرجع is_admin = false دائماً تقريباً.
-- الاختبار الحقيقي يكون من المتصفح: setup-check.html أو login.html.


-- =====================================================================
-- الخطوة 2) الإصلاح — إضافة/تأكيد المدير بالبريد مباشرةً
-- غيّر البريد بين علامتي التنصيص فقط عند الحاجة (الافتراضي = بريد لقطة الشاشة).
-- =====================================================================

do $$
declare
  v_admin_email text := 'gamal.salama86@gmail.com';  -- ← غيّر هذا السطر فقط
  v_user_id     uuid;
  v_full_name   text := 'المدير';
begin
  select u.id into v_user_id
  from auth.users u
  where lower(btrim(u.email)) = lower(btrim(v_admin_email))
  limit 1;

  if v_user_id is null then
    raise exception 'لم يتم العثور على أي مستخدم في Authentication بهذا البريد (%). أنشئه أولاً من Authentication ← Users ← Add user (مع تفعيل Auto Confirm User) ثم أعد تشغيل هذا الملف.', v_admin_email;
  end if;

  if not exists (select 1 from auth.users u where u.id = v_user_id and u.email_confirmed_at is not null) then
    raise exception 'المستخدم % موجود لكن بريده غير مؤكد. أكّده من Authentication ← Users (أو احذفه وأعد إنشاءه مع Auto Confirm User) ثم أعد تشغيل هذا الملف.', v_admin_email;
  end if;

  insert into public.admin_users as a (user_id, full_name)
  values (v_user_id, v_full_name)
  on conflict (user_id) do update
    set full_name = coalesce(a.full_name, excluded.full_name);

  raise notice 'تمت إضافة/تأكيد المدير % (UID: %)', v_admin_email, v_user_id;
end;
$$;

-- شبكة أمان إضافية: امنح تنفيذ whoami للـ authenticated إن لم تكن ممنوحة
-- (يحدث إن نُفّذ 0003 دون 0004 كاملاً). لا يفعل شيئاً إن كانت ممنوحة أصلاً.
do $$
begin
  if exists (
    select 1 from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'whoami'
  ) then
    execute 'grant execute on function public.whoami() to authenticated';
  end if;
end;
$$;

-- إعادة تحميل كاش مخطط PostgREST حتى يرى الموقع فوراً أي تغييرات أخيرة.
notify pgrst, 'reload schema';


-- =====================================================================
-- التحقق بعد الإصلاح — شغّل هذا القسم وحده في تبويب جديد للتأكيد
-- المتوقع: صف واحد فيه بريد المدير و email_confirmed = true،
--          والقائمة في 1-ج (إن أعدت تشغيلها) لا تحتوي بريد المدير بعدها.
-- =====================================================================

select
  a.user_id,
  a.full_name,
  u.email,
  (u.email_confirmed_at is not null) as email_confirmed
from public.admin_users a
join auth.users u on u.id = a.user_id
order by a.created_at;

select
  (select count(*) from auth.users) as auth_users_count,
  (select count(*) from public.admin_users) as admin_users_count,
  exists (
    select 1 from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'whoami'
  ) as whoami_exists,
  has_function_privilege('authenticated', 'public.whoami()', 'execute') as whoami_granted;

-- الخطوة الأخيرة لا تُنفَّذ من هنا: افتح setup-check.html في المتصفح وسجّل
-- الدخول — يجب أن تظهر كل الفحوصات خضراء، ومنها «وجود صف لهذا الحساب في
-- public.admin_users» و«whoami → is_admin = true». ثم جرّب login.html.
