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

/** تعليمات الدفع / الموافقة على الطلب بعد الاعتماد والحجز */
export function buildPaymentInstructionsMessage({
  storeName,
  orderNumber,
  customerName,
  amountText,
  paymentMethodName,
  instructions,
  expiresText,
}) {
  const name = storeName || 'المكتبة';
  const greeting = customerName ? `مرحباً ${customerName}،` : 'مرحباً،';
  const lines = [];
  lines.push(greeting);
  lines.push(`تمت الموافقة على طلبك رقم ${orderNumber || '—'} من ${name}.`);
  if (amountText) lines.push(`المبلغ المطلوب: ${amountText}`);
  if (paymentMethodName) lines.push(`طريقة الدفع: ${paymentMethodName}`);
  const extra = String(instructions || '').trim();
  if (extra) {
    lines.push('تعليمات الدفع:');
    lines.push(extra);
  } else {
    lines.push('يرجى تحويل المبلغ المطلوب ثم إرسال صورة أو إشعار التحويل عبر واتساب.');
  }
  if (expiresText) lines.push(`آخر موعد لتأكيد الدفع: ${expiresText}`);
  lines.push('بعد إرسال إثبات الدفع سنؤكد الاستلام ونبدأ تجهيز طلبك.');
  return lines.join('\n');
}

/** تأكيد استلام الدفع للعميل */
export function buildPaymentReceivedMessage({
  storeName,
  orderNumber,
  customerName,
  amountText,
  paymentMethodName,
  receiptNumber,
}) {
  const name = storeName || 'المكتبة';
  const greeting = customerName ? `مرحباً ${customerName}،` : 'مرحباً،';
  const lines = [];
  lines.push(greeting);
  lines.push(`تم استلام وتأكيد دفعتك${amountText ? ` بمبلغ ${amountText}` : ''} لصالح طلبك رقم ${orderNumber || '—'} من ${name}.`);
  if (paymentMethodName) lines.push(`طريقة الدفع: ${paymentMethodName}`);
  if (receiptNumber) lines.push(`رقم الإيصال: ${receiptNumber}`);
  lines.push('شكراً لك، وسنوافيك بحالة تجهيز الطلب.');
  return lines.join('\n');
}

/** إشعار جاهزية الطلب للاستلام */
export function buildOrderReadyMessage({
  storeName,
  orderNumber,
  customerName,
  storeAddress,
}) {
  const name = storeName || 'المكتبة';
  const greeting = customerName ? `مرحباً ${customerName}،` : 'مرحباً،';
  const lines = [];
  lines.push(greeting);
  lines.push(`طلبك رقم ${orderNumber || '—'} من ${name} أصبح جاهزاً للاستلام.`);
  if (storeAddress) lines.push(`العنوان: ${storeAddress}`);
  lines.push('يرجى التواصل معنا لتحديد موعد الاستلام. نتشرف بخدمتك.');
  return lines.join('\n');
}

/** إشعار رفض أو إلغاء الطلب (مع السبب إن وُجد) */
export function buildOrderCancelledMessage({
  storeName,
  orderNumber,
  customerName,
  rejected = false,
  reason,
}) {
  const name = storeName || 'المكتبة';
  const greeting = customerName ? `مرحباً ${customerName}،` : 'مرحباً،';
  const lines = [];
  lines.push(greeting);
  lines.push(`نعتذر من ${name}؛ ${rejected ? 'تعذّر قبول طلبك' : 'تم إلغاء طلبك'} رقم ${orderNumber || '—'}.`);
  const why = String(reason || '').trim();
  if (why) lines.push(`السبب: ${why}`);
  lines.push('نعتذر عن أي إزعاج، ويسعدنا مساعدتك في أي طلب آخر.');
  return lines.join('\n');
}

/** تذكير العميل بقسط مستحق على عقد تقسيط */
export function buildInstallmentReminderMessage({
  storeName,
  customerName,
  contractNumber,
  orderNumber,
  totalText,
  paidText,
  remainingText,
  dueDateText,
}) {
  const name = storeName || 'المكتبة';
  const greeting = customerName ? `مرحباً ${customerName}،` : 'مرحباً،';
  const lines = [];
  lines.push(greeting);
  lines.push(`تذكير ودّي من ${name} بخصوص عقد التقسيط رقم ${contractNumber || '—'}${orderNumber ? ` (طلب ${orderNumber})` : ''}:`);
  if (totalText) lines.push(`إجمالي العقد: ${totalText}`);
  if (paidText) lines.push(`المدفوع: ${paidText}`);
  if (remainingText) lines.push(`المتبقي: ${remainingText}`);
  if (dueDateText) lines.push(`تاريخ الاستحقاق: ${dueDateText}`);
  lines.push('يرجى التواصل معنا لتسوية المستحق. شكراً لك.');
  return lines.join('\n');
}

/** رابط جاهز لمراسلة المكتب (أو null إذا لم يُضبط رقم المكتب بعد) */
export function storeWhatsAppLink(storePhone, message) {
  return waLink(storePhone, message);
}
