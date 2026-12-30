# قاعدة بيانات نظام المكتبة (Supabase PostgreSQL)

## ترتيب التنفيذ

نفّذ الملفات **بهذا الترتيب** في Supabase SQL Editor (أو عبر `psql`):

| # | الملف | المحتوى |
|---|---|---|
| 1 | `migrations/0001_schema.sql` | الجداول (13) + القيود + الفهارس + التسلسلات + Triggers |
| 2 | `migrations/0002_views.sql` | العروض العامة الأربعة (`*_public`) |
| 3 | `migrations/0003_functions.sql` | الدوال الداخلية + كل RPCs |
| 4 | `migrations/0004_policies.sql` | الصلاحيات + RLS + سياسات Storage |
| 5 | `migrations/0005_seed.sql` | الإعدادات الافتراضية + طرق الدفع (بدون بيانات وهمية) |
| اختياري | `optional_cron.sql` | تفعيل `pg_cron` لتحرير الحجوزات المنتهية كل 15 دقيقة |

> بعد الترحيل نفّذ: `notify pgrst, 'reload schema';`

إذا ظهر خطأ `already exists` أو أي خطأ أثناء الترحيل في مشروع جديد: نفّذ `reset_phase1.sql` (يحذف كائنات المرحلة الأولى فقط) ثم أعد الترحيل من `0001`.

## الاختبارات

`tests/phase1_tests.sql` — اختبارات دخان تعمل داخل معاملة واحدة وتنتهي بـ `ROLLBACK` (لا تترك أي بيانات). تتطلب وجود مدير في `public.admin_users`. النتيجة المتوقعة: صف واحد في تبويب Results نصه «نجحت جميع اختبارات المرحلة الأولى — وتم التراجع عن البيانات.» (SQL Editor لا يعرض `NOTICE`؛ عدم ظهور أي خطأ يعني النجاح).

## ملخص الدوال المكشوفة (RPC)

| الدالة | الصلاحية | الوظيفة |
|---|---|---|
| `create_order` | anon + authenticated | إنشاء طلب جديد (بدون خصم/حجز مخزون) مع Idempotency |
| `whoami` | authenticated | معلومات الجلسة وصلاحية المدير |
| `start_order_review` | المدير | `new → reviewing` |
| `approve_order` | المدير | قرار لكل بند (كمية/سعر) + حجز المخزون + تحديد `approved_amount` ومدة الحجز |
| `reject_order` | المدير | رفض قبل الاعتماد (`new`/`reviewing`) |
| `cancel_order` | المدير | إلغاء قبل البيع + تحرير الحجز (يُرفض إن وُجد صافي مدفوعات > 0) |
| `mark_payment_submitted` | المدير | `awaiting_payment → payment_submitted` + `pending_review` |
| `confirm_payment` | المدير | دفعة مباشرة كاملة = `approved_amount` → `payment_confirmed` + `paid` |
| `confirm_sale_cash` | المدير | تأكيد البيع المباشر (يتطلب `paid`) + خصم المخزون + سجل بيع |
| `confirm_sale_installment` | المدير | تأكيد البيع بالتقسيط: خصم + سجل بيع + عقد + مقدم في معاملة واحدة |
| `record_installment_payment` | المدير | دفعة قسط مرنة (موجبة ≤ المتبقي) |
| `reverse_payment` | المدير | قيد عكسي سالب مرتبط بالدفعة الأصلية (مرة واحدة فقط) |
| `update_fulfillment_status` | المدير | `sale_confirmed → preparing → ready → delivered` |
| `adjust_inventory` | المدير | تسوية مخزون مع `expected_stock` وIdempotency وسجل حركة |
| `create_product` / `update_product` | المدير | إدارة المنتجات (الرصيد الافتتاحي يُسجَّل حركة `opening`) |
| `import_products` | المدير | استيراد/تحديث ذرّي حسب SKU (فروق المخزون تُسجَّل تسويات) |
| `expire_reservations` | المدير | تحرير الحجوزات المنتهية (الطلبات `awaiting_payment` + `unpaid` فقط) |

الدوال الداخلية في schema `private` (غير مكشوفة عبر API): `is_admin`, `assert_admin`, `normalize_whatsapp`, `log_audit`, `release_order_reservations`, `finalize_sale`, `expire_reservations_internal`, `set_updated_at`, `audit_table_change`.

## قواعد ثابتة في التصميم

- **لا خصم ولا حجز للمخزون عند إنشاء الطلب**؛ الحجز عند `approve_order` فقط.
- **الحجز** يزيد `reserved_quantity` فقط، و**البيع** (`confirm_sale_*`) يخصم `stock_quantity` و`reserved_quantity` معاً ويزيد `sold_quantity` — ضمن نفس المعاملة وبقفل `FOR UPDATE` على المنتجات مرتبة بالمعرّف.
- **لا مخزون سالب** ولا `reserved > stock` (قيود CHECK + فحوصات في الدوال).
- **السجل المالي `payments` للإدخال فقط**: لا تعديل ولا حذف؛ التصحيح بقيد عكسي سالب (`reversal`) مرتبط بـ `reversal_of` الفريد.
- **Idempotency** عبر `idempotency_key` في: `orders`, `payments`, `installment_contracts`, `inventory_transactions`.
- **كل الدوال الحساسة** `SECURITY DEFINER` مع `search_path = ''`، والصلاحيات تُسحب كلها في `0004` ثم تُمنح بأقل قدر ممكن.
- **RLS مفعّل على كل الجداول** (بدون `FORCE` حتى تتجاوز دوال المالك RLS بأمان)؛ `anon` لا يصل إلا للعروض الأربعة + `create_order`.
