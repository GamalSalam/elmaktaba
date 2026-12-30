-- =====================================================================
-- 0002_views.sql
-- عروض القراءة العامة (anon) — لا تكشف أي أعمدة كميات أو بيانات داخلية.
-- ملاحظة: العروض مملوكة لـ postgres (تتجاوز RLS عمداً) وتحتوي شرط
-- is_active داخلها. لا يُمنح anon أي صلاحية على الجداول الأساسية.
-- =====================================================================

create or replace view public.settings_public
with (security_barrier = true)
as
select
  s.store_name,
  s.store_whatsapp,
  s.store_address,
  s.currency,
  s.store_logo_path
from public.settings s
where s.id = 1;

create or replace view public.categories_public
with (security_barrier = true)
as
select
  c.id,
  c.name,
  c.sort_order
from public.categories c
where c.is_active = true;

create or replace view public.payment_methods_public
with (security_barrier = true)
as
select
  pm.id,
  pm.name,
  pm.instructions,
  pm.sort_order
from public.payment_methods pm
where pm.is_active = true;

-- المنتجات العامة: بدون stock_quantity / reserved_quantity / sold_quantity.
-- availability: in_stock | low_stock | out_of_stock
create or replace view public.products_public
with (security_barrier = true)
as
select
  p.id,
  p.sku,
  p.name,
  p.description,
  p.category_id,
  c.name as category_name,
  p.image_path,
  p.sale_price,
  p.is_featured,
  case
    when (p.stock_quantity - p.reserved_quantity) <= 0 then 'out_of_stock'
    when (p.stock_quantity - p.reserved_quantity) <= coalesce(
      (select s.low_stock_threshold from public.settings s where s.id = 1), 5
    ) then 'low_stock'
    else 'in_stock'
  end as availability,
  p.created_at
from public.products p
left join public.categories c
  on c.id = p.category_id
 and c.is_active = true
where p.is_active = true
  and (p.category_id is null or c.id is not null);
