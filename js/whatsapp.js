// =====================================================================
// js/whatsapp.js — روابط WhatsApp Click-to-Chat وقوالب الرسائل
// ملاحظة: لا نرسل أي رسالة تلقائياً؛ الرابط يُفتح فقط عند ضغط المستخدم.
// =====================================================================

/**
 * تطبيع رقم الواتساب (نفس منطق private.normalize_whatsapp في قاعدة البيانات):
 * - يحذف كل ما ليس رقماً.
 * - 01xxxxxxxxx (11 رقماً) → 201xxxxxxxxx
 * - 1xxxxxxxxx (10 أرقام) → 201xxxxxxxxx
 * - يقبل 8..15 رقماً فقط.
 * @returns {string|null}
 */
export function normalizeWhatsApp(raw) {
  let v = String(raw ?? '').replace(/[^0-9]/g, '');
  if (!v) return null;
  if (v.startsWith('00')) v = v.slice(2);
  if (v.length === 11 && v.startsWith('0')) {
    v = `2${v}`;
  } else if (v.length === 10 && v.startsWith('1')) {
    v = `20${v}`;
  }
  return /^[0-9]{8,15}$/.test(v) ? v : null;
}

/** بناء رابط wa.me مع النص (يعيد null إن كان الرقم غير صالح) */
export function waLink(phone, message = '') {
  const digits = normalizeWhatsApp(phone);
  if (!digits) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

/** رسالة التواصل العام مع المكتب */
export function buildStoreContactMessage(storeName) {
  const name = storeName || 'المكتبة';
  return `مرحباً ${name}،\nأريد الاستفسار عن المنتجات المتاحة.`;
}

/** رسالة إرسال تفاصيل الطلب الجديد من العميل إلى المكتب عبر واتساب */
export function buildOrderMessage({
  storeName,
  orderNumber,
  customerName,
  customerWhatsapp,
  items = [],
  totalText,
  paymentMethodName,
}) {
  const name = storeName || 'المكتبة';
  const lines = [];
  lines.push(`مرحباً ${name}،`);
  lines.push('أرسلت طلباً جديداً من الموقع:');
  lines.push(`رقم الطلب: ${orderNumber || '—'}`);
  if (customerName) lines.push(`الاسم: ${customerName}`);
  if (customerWhatsapp) lines.push(`رقم واتساب العميل: ${customerWhatsapp}`);
  if (items.length) {
    lines.push('المنتجات:');
    for (const it of items) {
      lines.push(`• ${it.name} × ${it.quantity}`);
    }
  }
  if (totalText) lines.push(`إجمالي الطلب: ${totalText}`);
  if (paymentMethodName) lines.push(`طريقة الدفع: ${paymentMethodName}`);
  lines.push('أرجو تأكيد توافر المنتجات وإرسال تعليمات الدفع.');
  return lines.join('\n');
}

/**
 * رسالة تواصل من المكتب مع العميل بخصوص طلبه (تُفتح عبر wa.me عند ضغط المدير
 * من صفحة تفاصيل الطلب — لا تُرسل تلقائياً).
 */
export function buildCustomerOrderMessage({
  storeName,
  orderNumber,
  customerName,
}) {
  const name = storeName || 'المكتبة';
  const greeting = customerName ? `مرحباً ${customerName}،` : 'مرحباً،';
  return `${greeting}\nمعك ${name} بخصوص طلبك رقم ${orderNumber || '—'}.\nنود تأكيد تفاصيل الطلب معك.`;
}

/** رابط جاهز لمراسلة المكتب (أو null إذا لم يُضبط رقم المكتب بعد) */
export function storeWhatsAppLink(storePhone, message) {
  return waLink(storePhone, message);
}
