// =====================================================================
// js/orders.js — الطلبات: القائمة، التفاصيل، المراجعة، الاعتماد/الرفض/الإلغاء
//                + تأكيد الدفع، البيع المباشر، البيع بالتقسيط، عكس الدفعات
// ---------------------------------------------------------------------
// * كل تغيير على الطلب يتم عبر RPC فقط:
//   start_order_review / approve_order / reject_order / cancel_order /
//   mark_payment_submitted / confirm_payment / confirm_sale_cash /
//   confirm_sale_installment / reverse_payment.
// * متابعة العميل عبر واتساب: رابط wa.me يُفتح عند الضغط فقط.
// =====================================================================

import { supabase, errorMessage } from './supabase.js';
import {
  esc, formatMoney, formatDateTime, formatDate, toast, debounce, uuid,
  toLocalDateInput, toLocalDateTimeInput,
} from './utils.js';
import {
  waLink, buildCustomerOrderMessage, buildPaymentInstructionsMessage,
  buildPaymentReceivedMessage, buildOrderCancelledMessage,
} from './whatsapp.js';
import {
  ORDER_STATUS, PAYMENT_STATUS, PAYMENT_ENTRY_TYPES, SALE_TYPES, ITEM_STATUS,
  contractBadge, statusBadge, orderNeedsAttention,
  openModal, closeModal, isModalOpen, isConfirmOpen, setBtnBusy, stateBox, confirmDialog,
} from './admin-ui.js';

const PAGE_SIZE = 20;

const STATUS_CHIPS = [
  { key: 'all', label: 'الكل' },
  { key: 'attention', label: 'قيد المتابعة', statuses: ['new', 'reviewing', 'awaiting_payment', 'payment_submitted'] },
  { key: 'new', label: 'جديدة', statuses: ['new'] },
  { key: 'reviewing', label: 'قيد المراجعة', statuses: ['reviewing'] },
  { key: 'awaiting_payment', label: 'بانتظار الدفع', statuses: ['awaiting_payment'] },
  { key: 'payment', label: 'إثبات/تأكيد دفع', statuses: ['payment_submitted', 'payment_confirmed'] },
  { key: 'done', label: 'مكتملة', statuses: ['sale_confirmed', 'preparing', 'ready', 'delivered'] },
  { key: 'closed', label: 'مرفوضة/ملغاة', statuses: ['rejected', 'cancelled'] },
];

const SOLD_STATUSES = ['sale_confirmed', 'preparing', 'ready', 'delivered'];

const state = {
  orders: [],
  customersById: new Map(),
  total: 0,
  page: 0,
  status: 'all',
  search: '',
  loading: false,
  counts: {},
  detail: null,
  detailOrderId: null,
  detailToken: 0,
  // آخر سبب رفض/إلغاء سجّله المدير لهذا الطلب (لعرض زر إبلاغ العميل عبر واتساب)
  lastNotice: null,
};

let els = {};
let ctxRef = null;
let bindingsDone = false;
let detailBound = false;
let searchDebounced = null;

function getChip(key) {
  return STATUS_CHIPS.find((c) => c.key === key) || STATUS_CHIPS[0];
}

function sanitizeSearch(raw) {
  return String(raw || '').replace(/[%,()*\\"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

/* ============================ جلب البيانات ============================ */

async function searchCustomerIds(safeTerm) {
  if (!safeTerm) return [];
  const { data, error } = await supabase
    .from('customers')
    .select('id')
    .or(`name.ilike.%${safeTerm}%,whatsapp_number.ilike.%${safeTerm}%`)
    .limit(300);
  if (error) throw error;
  return (data || []).map((r) => r.id);
}

/** يبني استعلام الطلبات مع عوامل التصفية (الحالة + البحث) */
async function buildOrdersQuery(select, { count = false, head = false, chipKey = null, range = null } = {}) {
  const safe = sanitizeSearch(state.search);
  const customerIds = safe ? await searchCustomerIds(safe) : [];
  const options = count ? { count: 'exact', head } : undefined;
  let q = supabase.from('orders').select(select, options);
  const chip = getChip(chipKey || state.status);
  if (chip.statuses) q = q.in('order_status', chip.statuses);
  if (safe) {
    const ors = [`order_number.ilike.%${safe}%`];
    if (customerIds.length) ors.push(`customer_id.in.(${customerIds.join(',')})`);
    q = q.or(ors.join(','));
  }
  if (!head && range) {
    q = q.order('created_at', { ascending: false }).range(range.from, range.to);
  }
  return q;
}

async function loadCounts() {
  try {
    const entries = await Promise.all(STATUS_CHIPS.map(async (chip) => {
      const q = await buildOrdersQuery('id', { count: true, head: true, chipKey: chip.key });
      const { count, error } = await q;
      if (error) return [chip.key, null];
      return [chip.key, count ?? 0];
    }));
    state.counts = Object.fromEntries(entries);
  } catch {
    state.counts = {};
  }
  renderChips();
}

function renderChips() {
  if (!els.chips) return;
  els.chips.innerHTML = STATUS_CHIPS.map((chip) => {
    const n = state.counts[chip.key];
    const active = state.status === chip.key;
    return `<button class="chip${active ? ' active' : ''}" type="button" data-chip="${chip.key}" aria-pressed="${active}">
      ${esc(chip.label)}${n === null || n === undefined ? '' : ` <span class="chip-count">${n}</span>`}
    </button>`;
  }).join('');
}

async function loadOrders() {
  state.loading = true;
  renderList();
  let result;
  try {
    const from = state.page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;
    const q = await buildOrdersQuery(
      'id,order_number,customer_id,order_status,payment_status,payment_method_name,total_amount,approved_amount,reservation_expires_at,approved_at,created_at,updated_at,notes',
      { count: true, range: { from, to } },
    );
    result = await q;
  } catch (err) {
    state.loading = false;
    els.list.innerHTML = stateBox({
      title: 'تعذّر تحميل الطلبات',
      text: errorMessage(err, 'حدث خطأ أثناء جلب الطلبات.'),
      error: true,
      actionHtml: '<button class="btn btn-primary" type="button" data-orders-action="retry">إعادة المحاولة</button>',
    });
    return;
  }
  state.loading = false;
  if (result.error) {
    els.list.innerHTML = stateBox({
      title: 'تعذّر تحميل الطلبات',
      text: errorMessage(result.error),
      error: true,
      actionHtml: '<button class="btn btn-primary" type="button" data-orders-action="retry">إعادة المحاولة</button>',
    });
    return;
  }
  const rows = result.data || [];
  const total = result.count ?? rows.length;
  state.total = total;

  // إن أصبحت الصفحة الحالية خارج النطاق بعد تغيّر البيانات نعود للصفحة الأخيرة المتاحة
  if (!rows.length && state.page > 0 && total > 0) {
    state.page = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);
    await loadOrders();
    return;
  }

  // جلب بيانات العملاء المرتبطة بالصفحة الحالية
  const ids = [...new Set(rows.map((o) => o.customer_id).filter(Boolean))];
  const map = new Map();
  if (ids.length) {
    const { data: custs, error: cErr } = await supabase
      .from('customers')
      .select('id,name,whatsapp_number,address')
      .in('id', ids);
    if (cErr) {
      els.list.innerHTML = stateBox({ title: 'تعذّر تحميل بيانات العملاء', text: errorMessage(cErr), error: true });
      return;
    }
    for (const c of custs || []) map.set(c.id, c);
  }
  state.orders = rows;
  state.customersById = map;
  renderList();
  renderPager();
}

function renderList() {
  if (!els.list) return;
  els.count.textContent = state.loading ? '' : `${state.total} طلب`;
  if (state.loading) {
    els.list.innerHTML = stateBox({ title: 'جارٍ تحميل الطلبات…', spinner: true });
    els.pager.innerHTML = '';
    return;
  }
  if (!state.orders.length) {
    const hasSearch = Boolean(sanitizeSearch(state.search));
    const chip = getChip(state.status);
    els.list.innerHTML = stateBox({
      title: hasSearch ? 'لا توجد طلبات مطابقة' : 'لا توجد طلبات في هذه القائمة',
      text: hasSearch
        ? 'جرّب رقم طلب مختلفاً أو اسم عميل أو رقم واتساب.'
        : (state.status === 'all' ? 'ستظهر الطلبات هنا بمجرد إرسال العملاء طلباتهم من المتجر.' : `لا توجد طلبات ضمن «${chip.label}».`),
    });
    return;
  }
  els.list.innerHTML = `
    <div class="table-wrap">
      <table class="admin-table orders-table responsive-cards">
        <thead>
          <tr>
            <th scope="col">الطلب</th>
            <th scope="col">العميل</th>
            <th scope="col">الحالة</th>
            <th scope="col">الإجمالي</th>
            <th scope="col">طريقة الدفع</th>
            <th scope="col">إجراء</th>
          </tr>
        </thead>
        <tbody>
          ${state.orders.map((o) => {
            const c = state.customersById.get(o.customer_id);
            const attention = orderNeedsAttention(o);
            return `
            <tr data-order-id="${esc(o.id)}" class="${attention ? 'row-attention' : ''}">
              <td data-label="الطلب">
                <div class="order-cell">
                  <strong dir="ltr">${esc(o.order_number)}</strong>
                  <span class="order-date">${esc(formatDateTime(o.created_at))}</span>
                </div>
              </td>
              <td data-label="العميل">
                <div class="order-cell">
                  <strong>${esc(c?.name || '—')}</strong>
                  <span class="order-wa" dir="ltr">${esc(c?.whatsapp_number || '')}</span>
                </div>
              </td>
              <td data-label="الحالة">
                <div class="badges-inline">
                  ${statusBadge(ORDER_STATUS, o.order_status)}
                  <span class="payment-note">${esc(PAYMENT_STATUS[o.payment_status] || o.payment_status || '')}</span>
                </div>
              </td>
              <td data-label="الإجمالي" class="cell-price">
                <strong>${esc(formatMoney(o.total_amount, ctxRef.getCurrency()))}</strong>
                ${o.approved_amount !== null && o.approved_amount !== undefined
                  ? `<small class="approved-note">المعتمد: ${esc(formatMoney(o.approved_amount, ctxRef.getCurrency()))}</small>`
                  : ''}
              </td>
              <td data-label="طريقة الدفع">${esc(o.payment_method_name || '—')}</td>
              <td data-label="إجراء">
                <button class="btn btn-primary btn-sm" type="button" data-orders-action="open" data-id="${esc(o.id)}">عرض التفاصيل</button>
              </td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>`;
}

function renderPager() {
  if (!els.pager) return;
  if (!state.total) { els.pager.innerHTML = ''; return; }
  const from = state.page * PAGE_SIZE + 1;
  const to = Math.min(state.total, (state.page + 1) * PAGE_SIZE);
  els.pager.innerHTML = `
    <span class="pager-info">عرض ${from}–${to} من ${state.total} طلب</span>
    <div class="row-actions">
      <button class="btn btn-ghost btn-sm" type="button" data-orders-action="prev-page" ${state.page === 0 ? 'disabled' : ''}>السابق</button>
      <button class="btn btn-ghost btn-sm" type="button" data-orders-action="next-page" ${to >= state.total ? 'disabled' : ''}>التالي</button>
    </div>`;
}

async function refreshAll() {
  await Promise.all([loadCounts(), loadOrders()]);
}

/* ============================ تفاصيل الطلب ============================ */

function modalEl() { return document.getElementById('order-modal'); }
function modalBody() { return document.getElementById('order-modal-body'); }

function showOrderAlert(msg) {
  const a = modalBody()?.querySelector('#order-alert');
  if (!a) { if (msg) toast(msg, 'error'); return; }
  a.textContent = msg || '';
  a.hidden = !msg;
  if (msg) a.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function defaultQty(item) {
  if (item.item_status === 'rejected') return 0;
  if (Number(item.quantity_approved) > 0) return Number(item.quantity_approved);
  if (item.item_status === 'reserved' || item.item_status === 'sold') return Number(item.quantity_approved);
  return Number(item.quantity_requested);
}

async function openOrder(orderId) {
  state.detailOrderId = orderId;
  state.detail = null;
  const modal = modalEl();
  if (!modal) return;
  document.getElementById('order-modal-title').textContent = 'تفاصيل الطلب';
  modalBody().innerHTML = stateBox({ title: 'جارٍ تحميل تفاصيل الطلب…', spinner: true });
  openModal(modal);
  await loadOrderDetail(orderId);
}

async function loadOrderDetail(orderId) {
  const token = ++state.detailToken;
  try {
    const { data: order, error: oErr } = await supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .maybeSingle();
    if (token !== state.detailToken) return;
    if (oErr) throw oErr;
    if (!order) {
      modalBody().innerHTML = stateBox({ title: 'الطلب غير موجود', text: 'ربما تم حذفه أو أن الرابط غير صحيح.', error: true });
      return;
    }
    const [itemsRes, custRes, payRes, saleRes, contractRes, pmRes] = await Promise.all([
      supabase.from('order_items').select('*').eq('order_id', orderId).order('product_name_snapshot', { ascending: true }),
      supabase.from('customers').select('id,name,whatsapp_number,address').eq('id', order.customer_id).maybeSingle(),
      supabase.from('payments').select('*').eq('order_id', orderId).order('created_at', { ascending: true }),
      supabase.from('sales').select('*').eq('order_id', orderId).maybeSingle(),
      supabase.from('installment_contracts').select('*').eq('order_id', orderId).maybeSingle(),
      supabase.from('payment_methods').select('id,name,instructions,is_active,sort_order').order('sort_order', { ascending: true }),
    ]);
    if (token !== state.detailToken) return;
    if (itemsRes.error) throw itemsRes.error;
    if (custRes.error) throw custRes.error;
    if (payRes.error) throw payRes.error;
    if (saleRes.error) throw saleRes.error;
    if (contractRes.error) throw contractRes.error;
    if (pmRes.error) throw pmRes.error;
    const items = itemsRes.data || [];
    const productIds = [...new Set(items.map((i) => i.product_id))];
    let products = [];
    if (productIds.length) {
      const { data: prods, error: pErr } = await supabase
        .from('products')
        .select('id,name,sku,stock_quantity,reserved_quantity,is_active')
        .in('id', productIds);
      if (token !== state.detailToken) return;
      if (pErr) throw pErr;
      products = prods || [];
    }
    const productsById = new Map(products.map((p) => [p.id, p]));
    const draft = {};
    for (const it of items) {
      draft[it.id] = {
        qty: String(defaultQty(it)),
        price: Number(it.unit_price_snapshot).toFixed(2),
      };
    }
    state.detail = {
      order,
      items,
      customer: custRes.data || null,
      productsById,
      draft,
      payments: payRes.data || [],
      sale: saleRes.data || null,
      contract: contractRes.data || null,
      methods: pmRes.data || [],
      busy: false,
      idem: { payment: uuid(), installment: uuid(), reversal: {} },
    };
    document.getElementById('order-modal-title').textContent = `تفاصيل الطلب ${order.order_number}`;
    renderDetail();
  } catch (err) {
    if (token !== state.detailToken) return;
    modalBody().innerHTML = stateBox({
      title: 'تعذّر تحميل تفاصيل الطلب',
      text: errorMessage(err),
      error: true,
      actionHtml: '<button class="btn btn-primary" type="button" data-order-action="retry-detail">إعادة المحاولة</button>',
    });
  }
}

// تحديث شارات العدّاد في الخلفية بعد تغيّر حالة الطلب
async function loadCountsIfChanged() {
  await loadCounts();
  await loadOrders();
  ctxRef?.refreshOrdersBadge?.();
}

async function refreshDetail() {
  if (!state.detailOrderId) return;
  await loadOrderDetail(state.detailOrderId);
}

/* ----------------------------- أدوات الدفع ----------------------------- */

function methodsInfo(d) {
  const all = d.methods || [];
  const active = all.filter((m) => m.is_active);
  const requested = all.find((m) => m.id === d.order.payment_method_id)
    || all.find((m) => m.name === d.order.payment_method_name)
    || null;
  const preferred = requested && requested.is_active ? requested : null;
  return { active, requested, preferred, defaultMethodId: preferred?.id || active[0]?.id || '' };
}

function methodOptionsHtml(methods, selectedId, { emptyLabel = null } = {}) {
  const opts = [];
  if (emptyLabel !== null) opts.push(`<option value="">${esc(emptyLabel)}</option>`);
  for (const m of methods) {
    opts.push(`<option value="${esc(m.id)}"${m.id === selectedId ? ' selected' : ''}>${esc(m.name)}</option>`);
  }
  if (!methods.length && emptyLabel === null) opts.push('<option value="">— لا توجد طرق دفع نشطة —</option>');
  return opts.join('');
}

function paymentInstructionsHtml(d) {
  const { order, customer } = d;
  const currency = ctxRef.getCurrency();
  const { requested } = methodsInfo(d);
  const href = waLink(
    customer?.whatsapp_number,
    buildPaymentInstructionsMessage({
      storeName: ctxRef.getSettings()?.store_name,
      orderNumber: order.order_number,
      customerName: customer?.name,
      amountText: formatMoney(order.approved_amount, currency),
      paymentMethodName: requested?.name || order.payment_method_name,
      instructions: requested?.instructions || '',
      expiresText: order.reservation_expires_at ? formatDateTime(order.reservation_expires_at) : '',
    }),
  );
  return href
    ? `<a class="btn btn-wa btn-sm" href="${esc(href)}" target="_blank" rel="noopener noreferrer">
         <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 2a8 8 0 1 1-4.1 14.9l-.4-.2-2.7.7.7-2.6-.2-.4A8 8 0 0 1 12 4zm-3.2 4.1c-.2 0-.5.1-.7.4-.3.3-.9.9-.9 2.1s.9 2.4 1 2.6c.1.2 1.8 2.9 4.5 3.9 2.2.9 2.7.7 3.2.7.5-.1 1.6-.7 1.8-1.3.2-.6.2-1.2.2-1.3-.1-.1-.3-.2-.6-.3l-1.9-.9c-.3-.1-.5-.1-.7.1l-.9 1.1c-.2.2-.3.2-.6.1-.3-.2-1.3-.5-2.4-1.5-.9-.8-1.5-1.8-1.7-2.1-.2-.3 0-.5.1-.6l.5-.6c.1-.2.2-.3.3-.5.1-.2 0-.4 0-.5l-.8-1.9c-.2-.5-.4-.5-.6-.5h-.7z"/></svg>
         إرسال تعليمات الدفع عبر واتساب
       </a>`
    : '<span class="wa-unavailable">رقم واتساب العميل غير صالح لإرسال تعليمات الدفع</span>';
}

function confirmPaymentFormHtml(d) {
  const { order } = d;
  const currency = ctxRef.getCurrency();
  const { active, requested, defaultMethodId } = methodsInfo(d);
  const approved = Number(order.approved_amount || 0);
  const expiryMs = order.reservation_expires_at ? new Date(order.reservation_expires_at).getTime() : null;
  const expired = expiryMs !== null && expiryMs < Date.now();
  const nowInput = toLocalDateTimeInput();
  return `
    <form class="order-action-form" data-order-form="confirm-payment" novalidate>
      <h4 class="action-form-title">تأكيد استلام الدفع</h4>
      ${expired ? '<p class="inline-alert" role="alert">انتهت صلاحية حجز الطلب؛ أعد اعتماده أولاً قبل تأكيد الدفع.</p>' : ''}
      <div class="form-grid">
        <div class="field">
          <label for="pay-amount">المبلغ المستلم *</label>
          <input id="pay-amount" type="text" dir="ltr" inputmode="decimal" value="${esc(approved.toFixed(2))}" readonly aria-readonly="true">
          <small class="field-hint">يجب أن يساوي المبلغ المعتمد ${esc(formatMoney(approved, currency))}</small>
        </div>
        <div class="field">
          <label for="pay-method">طريقة الدفع *</label>
          <select id="pay-method" ${active.length ? '' : 'disabled'}>${methodOptionsHtml(active, defaultMethodId)}</select>
          <small class="field-hint">${requested
            ? `طريقة الدفع التي اختارها العميل: ${esc(requested.name)}${requested.is_active ? '' : ' (غير نشطة حالياً)'}`
            : 'اختر طريقة الدفع التي استلمت بها المبلغ.'}</small>
        </div>
        <div class="field">
          <label for="pay-date">تاريخ ووقت استلام الدفعة *</label>
          <input id="pay-date" type="datetime-local" value="${esc(nowInput)}" max="${esc(nowInput)}">
        </div>
        <div class="field">
          <label for="pay-notes">ملاحظات (اختياري)</label>
          <input id="pay-notes" type="text" maxlength="1000" placeholder="مثال: رقم عملية التحويل">
        </div>
      </div>
      <div class="order-action-row">
        <button class="btn btn-primary" type="submit" data-order-submit="confirm-payment" ${active.length ? '' : 'disabled'}>تأكيد استلام الدفع</button>
      </div>
      ${active.length ? '' : '<p class="action-hint">لا توجد طرق دفع نشطة. أضف طريقة دفع من تبويب الإعدادات أولاً.</p>'}
      <p class="action-hint">سيُسجَّل إيصال دفع بالمبلغ الكامل وتصبح حالة الطلب «تم تأكيد الدفع». لا يمكن تعديل الدفعات لاحقاً؛ للتصحيح استخدم «عكس الدفعة» قبل تأكيد البيع.</p>
    </form>`;
}

function installmentFormHtml(d) {
  const { order } = d;
  const currency = ctxRef.getCurrency();
  const { active, defaultMethodId } = methodsInfo(d);
  const total = Number(order.approved_amount || 0);
  const today = toLocalDateInput();
  return `
    <form class="order-action-form" data-order-form="sale-installment" novalidate>
      <h4 class="action-form-title">بيع بالتقسيط (عقد تقسيط مرن)</h4>
      <div class="form-grid">
        <div class="field">
          <label for="inst-down">المقدم المدفوع الآن</label>
          <input id="inst-down" type="number" min="0" step="0.01" dir="ltr" value="0.00" placeholder="0.00">
          <small class="field-hint">من 0 إلى ${esc(formatMoney(total, currency))} — يمكن أن يكون صفراً</small>
        </div>
        <div class="field">
          <label for="inst-method">طريقة دفع المقدم</label>
          <select id="inst-method">${methodOptionsHtml(active, defaultMethodId, { emptyLabel: '— بدون مقدم —' })}</select>
          <small class="field-hint">مطلوبة فقط إذا كان المقدم أكبر من صفر</small>
        </div>
        <div class="field">
          <label for="inst-start">تاريخ بداية العقد *</label>
          <input id="inst-start" type="date" value="${esc(today)}">
        </div>
        <div class="field">
          <label for="inst-due">تاريخ الاستحقاق (اختياري)</label>
          <input id="inst-due" type="date" min="${esc(today)}">
          <small class="field-hint">عند تجاوزه مع وجود رصيد متبقٍ يظهر العقد كـ«متأخر»</small>
        </div>
        <div class="field field-full">
          <label for="inst-notes">ملاحظات العقد (اختياري)</label>
          <input id="inst-notes" type="text" maxlength="1000" placeholder="مثال: يسدد العميل شهرياً حسب قدرته">
        </div>
      </div>
      <div class="order-action-row">
        <button class="btn btn-primary" type="submit" data-order-submit="sale-installment">تأكيد البيع بالتقسيط</button>
      </div>
      <p class="action-hint">سيتم في خطوة واحدة: خصم الكميات من المخزون نهائياً، إنشاء عقد تقسيط برقم خاص، تسجيل المقدم (إن وُجد) كدفعة، وتحويل الطلب إلى «تم تأكيد البيع». لا يمكن التراجع عن البيع بالتقسيط لاحقاً.</p>
    </form>`;
}

function canReversePayment(d, p) {
  if (!p || !['order_payment', 'down_payment', 'installment_payment'].includes(p.entry_type)) return false;
  if ((d.payments || []).some((x) => x.reversal_of === p.id)) return false;
  if (p.entry_type === 'order_payment') {
    return !SOLD_STATUSES.includes(d.order.order_status) && !d.order.sale_confirmed_at;
  }
  return true;
}

function paymentsSectionHtml(d) {
  const payments = d.payments || [];
  if (!payments.length) return '';
  const currency = ctxRef.getCurrency();
  const net = payments.reduce((sum, p) => sum + Number(p.amount || 0), 0);
  return `
    <section class="detail-card" id="order-payments-card">
      <div class="detail-card-head">
        <h3>سجل الدفعات (${payments.length})</h3>
        <span class="payment-note">صافي المحصّل على الطلب: <strong>${esc(formatMoney(net, currency))}</strong></span>
      </div>
      <div class="table-wrap">
        <table class="admin-table payments-table responsive-cards">
          <thead>
            <tr>
              <th scope="col">الإيصال</th>
              <th scope="col">النوع</th>
              <th scope="col">المبلغ</th>
              <th scope="col">طريقة الدفع</th>
              <th scope="col">التاريخ</th>
              <th scope="col">ملاحظات</th>
              <th scope="col">إجراء</th>
            </tr>
          </thead>
          <tbody>
            ${payments.map((p) => {
              const neg = Number(p.amount) < 0;
              return `
              <tr data-payment-id="${esc(p.id)}">
                <td data-label="الإيصال"><strong dir="ltr">${esc(p.receipt_number || '—')}</strong></td>
                <td data-label="النوع">${esc(PAYMENT_ENTRY_TYPES[p.entry_type] || p.entry_type || '—')}${p.reversal_of ? ' <span class="payment-note">(قيد عكسي)</span>' : ''}</td>
                <td data-label="المبلغ" class="cell-price"><strong class="${neg ? 'tx-out' : ''}">${esc(formatMoney(p.amount, currency))}</strong></td>
                <td data-label="طريقة الدفع">${esc(p.payment_method_name || '—')}</td>
                <td data-label="التاريخ" class="cell-nowrap">${esc(formatDateTime(p.payment_date))}</td>
                <td data-label="ملاحظات" class="cell-notes">${p.notes ? esc(p.notes) : '—'}</td>
                <td data-label="إجراء">${canReversePayment(d, p)
                  ? `<button class="btn btn-ghost btn-xs btn-danger-ghost" type="button" data-order-action="reverse-payment" data-payment-id="${esc(p.id)}">عكس الدفعة</button>`
                  : '—'}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
    </section>`;
}

function contractSectionHtml(d) {
  const c = d.contract;
  if (!c) return '';
  const currency = ctxRef.getCurrency();
  const paid = (d.payments || [])
    .filter((p) => p.contract_id === c.id)
    .reduce((sum, p) => sum + Number(p.amount || 0), 0);
  const remaining = Number(c.total_amount) - paid;
  return `
    <section class="detail-card" id="order-contract-card">
      <div class="detail-card-head">
        <h3>عقد التقسيط <span dir="ltr">${esc(c.contract_number)}</span></h3>
        ${contractBadge(c, remaining)}
      </div>
      <dl class="detail-list detail-list-2col">
        <div><dt>إجمالي العقد</dt><dd>${esc(formatMoney(c.total_amount, currency))}</dd></div>
        <div><dt>المقدم</dt><dd>${esc(formatMoney(c.down_payment, currency))}</dd></div>
        <div><dt>المموّل</dt><dd>${esc(formatMoney(c.financed_amount, currency))}</dd></div>
        <div><dt>المدفوع / المتبقي</dt><dd>${esc(formatMoney(paid, currency))} / <strong>${esc(formatMoney(remaining, currency))}</strong></dd></div>
        <div><dt>تاريخ البداية</dt><dd>${esc(formatDate(c.start_date))}</dd></div>
        <div><dt>تاريخ الاستحقاق</dt><dd>${c.due_date ? esc(formatDate(c.due_date)) : '—'}</dd></div>
        ${c.notes ? `<div><dt>ملاحظات العقد</dt><dd>${esc(c.notes)}</dd></div>` : ''}
      </dl>
      <div class="order-action-row order-action-row-top">
        <button class="btn btn-ghost btn-sm" type="button" data-order-action="open-contract">فتح عقد التقسيط وإدارة الدفعات</button>
      </div>
    </section>`;
}

function saleSectionHtml(d) {
  const sale = d.sale;
  if (!sale) return '';
  const currency = ctxRef.getCurrency();
  return `
    <section class="detail-card" id="order-sale-card">
      <div class="detail-card-head">
        <h3>سجل البيع</h3>
        <span class="badge-status st-ok">${esc(SALE_TYPES[sale.sale_type] || sale.sale_type || 'بيع')}</span>
      </div>
      <dl class="detail-list detail-list-2col">
        <div><dt>رقم البيع</dt><dd dir="ltr">${esc(sale.sale_number)}</dd></div>
        <div><dt>تاريخ البيع</dt><dd>${esc(formatDateTime(sale.sold_at))}</dd></div>
        <div><dt>إجمالي البيع</dt><dd>${esc(formatMoney(sale.total_amount, currency))}</dd></div>
      </dl>
    </section>`;
}

function reviewActionsHtml(d, { status, canStartReview, canReject, canCancel }) {
  const holdDefault = Number(ctxRef.getSettings()?.reservation_hold_hours ?? 24);
  return `
    <div class="order-actions-card">
      ${canStartReview ? `
      <div class="order-action-row">
        <button class="btn btn-ghost" type="button" data-order-action="start-review">بدء المراجعة</button>
        <span class="action-hint-inline">تسجيل أن الطلب تحت المراجعة (اختياري — يمكن الاعتماد مباشرة).</span>
      </div>` : ''}
      <div class="order-action-row">
        <div class="hold-field">
          <label for="order-hold-hours">مدة الحجز (ساعات)</label>
          <input id="order-hold-hours" type="number" min="1" max="720" step="1" value="${holdDefault}">
        </div>
        <button class="btn btn-primary" type="button" data-order-action="approve">
          ${status === 'awaiting_payment' ? 'إعادة الاعتماد والحجز' : 'اعتماد الطلب وحجز الكميات'}
        </button>
      </div>
      <p class="action-hint">عدّل الكمية المعتمدة (0 = رفض البند) وسعر الوحدة إن لزم، ثم اضغط «اعتماد الطلب». سيؤدي الاعتماد إلى حجز الكميات من المخزون لمدة الحجز المحددة.</p>
      <div class="order-action-row">
        ${canReject ? '<button class="btn btn-ghost btn-danger-ghost" type="button" data-order-action="reject">رفض الطلب بالكامل</button>' : ''}
        ${canCancel ? '<button class="btn btn-ghost btn-danger-ghost" type="button" data-order-action="cancel">إلغاء الطلب وتحرير الحجز</button>' : ''}
      </div>
    </div>`;
}

function buildActionsHtml(d) {
  const { order } = d;
  const status = order.order_status;
  const hasReserved = d.items.some((i) => Number(i.quantity_reserved || 0) > 0);
  const canEdit = ['new', 'reviewing', 'awaiting_payment'].includes(status) && !hasReserved;
  const canStartReview = status === 'new';
  const canReject = ['new', 'reviewing'].includes(status);
  const canCancel = ['awaiting_payment', 'payment_submitted', 'payment_confirmed'].includes(status);
  const expiryMs = order.reservation_expires_at ? new Date(order.reservation_expires_at).getTime() : null;
  const expired = expiryMs !== null && expiryMs < Date.now();
  const currency = ctxRef.getCurrency();

  if (canEdit) return reviewActionsHtml(d, { status, canStartReview, canReject, canCancel });

  if (status === 'awaiting_payment' && hasReserved) {
    return `
      <div class="order-actions-card" id="order-payment-card">
        <div class="order-action-row order-action-row-between">
          <div>
            <h4 class="action-form-title">الدفع والبيع</h4>
            <p class="action-hint">
              الطلب معتمد والكميات محجوزة${order.reservation_expires_at ? ` حتى ${esc(formatDateTime(order.reservation_expires_at))}` : ''}${expired ? ' (انتهت صلاحية الحجز — اضغط «تحديث» لتحريره)' : ''}.
              المبلغ المطلوب: <strong>${esc(formatMoney(order.approved_amount, currency))}</strong>.
            </p>
          </div>
          ${paymentInstructionsHtml(d)}
        </div>
        <div class="order-action-row">
          <button class="btn btn-ghost" type="button" data-order-action="mark-submitted">تسجيل وصول إثبات الدفع</button>
          <span class="action-hint-inline">سجّله عند إرسال العميل صورة/إشعار التحويل عبر واتساب (لا يؤكد استلام المال).</span>
        </div>
        ${confirmPaymentFormHtml(d)}
        ${installmentFormHtml(d)}
        <div class="order-action-row order-action-row-top">
          <button class="btn btn-ghost btn-danger-ghost" type="button" data-order-action="cancel">إلغاء الطلب وتحرير الحجز</button>
        </div>
      </div>`;
  }

  if (status === 'payment_submitted') {
    return `
      <div class="order-actions-card" id="order-payment-card">
        <div class="order-action-row order-action-row-between">
          <div>
            <h4 class="action-form-title">الدفع والبيع</h4>
            <p class="action-hint">
              تم تسجيل وصول إثبات الدفع من العميل والطلب الآن بانتظار تأكيد استلام المبلغ. المبلغ المطلوب:
              <strong>${esc(formatMoney(order.approved_amount, currency))}</strong>.
            </p>
          </div>
          ${paymentInstructionsHtml(d)}
        </div>
        ${confirmPaymentFormHtml(d)}
        ${installmentFormHtml(d)}
        <div class="order-action-row order-action-row-top">
          <button class="btn btn-ghost btn-danger-ghost" type="button" data-order-action="cancel">إلغاء الطلب وتحرير الحجز</button>
        </div>
      </div>`;
  }

  if (status === 'payment_confirmed') {
    const activePay = (d.payments || []).find((p) => p.entry_type === 'order_payment' && Number(p.amount) > 0);
    const reversed = activePay && (d.payments || []).some((x) => x.reversal_of === activePay.id);
    const receivedHref = activePay && !reversed
      ? waLink(d.customer?.whatsapp_number, buildPaymentReceivedMessage({
        storeName: ctxRef.getSettings()?.store_name,
        orderNumber: order.order_number,
        customerName: d.customer?.name,
        amountText: formatMoney(activePay.amount, currency),
        paymentMethodName: activePay.payment_method_name,
        receiptNumber: activePay.receipt_number,
      }))
      : null;
    return `
      <div class="order-actions-card" id="order-sale-actions">
        <h4 class="action-form-title">تأكيد البيع المباشر</h4>
        ${activePay && !reversed ? `
        <p class="action-hint">
          تم تأكيد استلام الدفعة الكاملة: إيصال <strong dir="ltr">${esc(activePay.receipt_number)}</strong> بمبلغ
          <strong>${esc(formatMoney(activePay.amount, currency))}</strong> عبر ${esc(activePay.payment_method_name || '—')}
          بتاريخ ${esc(formatDateTime(activePay.payment_date))}.
        </p>
        <div class="order-action-row">
          ${receivedHref
            ? `<a class="btn btn-wa btn-sm" href="${esc(receivedHref)}" target="_blank" rel="noopener noreferrer">
                 <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 2a8 8 0 1 1-4.1 14.9l-.4-.2-2.7.7.7-2.6-.2-.4A8 8 0 0 1 12 4zm-3.2 4.1c-.2 0-.5.1-.7.4-.3.3-.9.9-.9 2.1s.9 2.4 1 2.6c.1.2 1.8 2.9 4.5 3.9 2.2.9 2.7.7 3.2.7.5-.1 1.6-.7 1.8-1.3.2-.6.2-1.2.2-1.3-.1-.1-.3-.2-.6-.3l-1.9-.9c-.3-.1-.5-.1-.7.1l-.9 1.1c-.2.2-.3.2-.6.1-.3-.2-1.3-.5-2.4-1.5-.9-.8-1.5-1.8-1.7-2.1-.2-.3 0-.5.1-.6l.5-.6c.1-.2.2-.3.3-.5.1-.2 0-.4 0-.5l-.8-1.9c-.2-.5-.4-.5-.6-.5h-.7z"/></svg>
                 إرسال تأكيد استلام الدفع عبر واتساب
               </a>`
            : '<span class="wa-unavailable">رقم واتساب العميل غير صالح لإرسال تأكيد الدفع</span>'}
          <span class="action-hint-inline">يفتح واتساب برسالة جاهزة تتضمن رقم الإيصال؛ لا يُرسل شيء تلقائياً.</span>
        </div>` : ''}
        <div class="order-action-row">
          <button class="btn btn-primary" type="button" data-order-action="confirm-sale">تأكيد البيع</button>
          <span class="action-hint-inline">سيتم خصم الكميات المحجوزة من المخزون نهائياً وإنشاء سجل بيع.</span>
        </div>
        <p class="action-hint">عند اكتشاف خطأ في الدفعة قبل البيع يمكنك عكسها من سجل الدفعات أدناه؛ سيعود الطلب إلى «بانتظار الدفع» و«غير مدفوع» مع تمديد صلاحية الحجز. بعد تأكيد البيع لا يمكن عكس الدفعة المباشرة.</p>
        <div class="order-action-row order-action-row-top">
          <button class="btn btn-ghost btn-danger-ghost" type="button" data-order-action="cancel">إلغاء الطلب وتحرير الحجز</button>
        </div>
      </div>`;
  }

  if (SOLD_STATUSES.includes(status)) {
    return `
      <div class="order-actions-card">
        <h4 class="action-form-title">التجهيز والتسليم</h4>
        <p class="action-hint">
          ${order.order_status === 'delivered'
            ? 'تم تسليم الطلب للعميل وإغلاق دورة البيع.'
            : 'تم تأكيد بيع الطلب. تابع انتقالات التجهيز (بدء التجهيز ← جاهز للاستلام ← تم التسليم) واطبع قائمة التجهيز من تبويب «التجهيز».'}
          ${d.contract ? ' هذا الطلب مرتبط بعقد تقسيط؛ يمكنك متابعة الأقساط من بطاقة العقد أعلاه أو من تبويب «التقسيط».' : ''}
        </p>
        <div class="order-action-row">
          <button class="btn btn-ghost" type="button" data-order-action="go-fulfillment">فتح تبويب التجهيز</button>
        </div>
      </div>`;
  }

  if (status === 'rejected' || status === 'cancelled') {
    const notice = state.lastNotice && state.lastNotice.orderId === order.id ? state.lastNotice : null;
    const cancelledHref = notice
      ? waLink(d.customer?.whatsapp_number, buildOrderCancelledMessage({
        storeName: ctxRef.getSettings()?.store_name,
        orderNumber: order.order_number,
        customerName: d.customer?.name,
        rejected: status === 'rejected',
        reason: notice.reason,
      }))
      : null;
    return `
      <div class="order-actions-card">
        <p class="action-hint">هذا الطلب ${status === 'rejected' ? 'مرفوض' : 'ملغي'} ولا توجد إجراءات متاحة عليه.</p>
        ${notice ? `<div class="order-action-row">
          ${cancelledHref
            ? `<a class="btn btn-wa btn-sm" href="${esc(cancelledHref)}" target="_blank" rel="noopener noreferrer">
                 <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 2a8 8 0 1 1-4.1 14.9l-.4-.2-2.7.7.7-2.6-.2-.4A8 8 0 0 1 12 4zm-3.2 4.1c-.2 0-.5.1-.7.4-.3.3-.9.9-.9 2.1s.9 2.4 1 2.6c.1.2 1.8 2.9 4.5 3.9 2.2.9 2.7.7 3.2.7.5-.1 1.6-.7 1.8-1.3.2-.6.2-1.2.2-1.3-.1-.1-.3-.2-.6-.3l-1.9-.9c-.3-.1-.5-.1-.7.1l-.9 1.1c-.2.2-.3.2-.6.1-.3-.2-1.3-.5-2.4-1.5-.9-.8-1.5-1.8-1.7-2.1-.2-.3 0-.5.1-.6l.5-.6c.1-.2.2-.3.3-.5.1-.2 0-.4 0-.5l-.8-1.9c-.2-.5-.4-.5-.6-.5h-.7z"/></svg>
                 إبلاغ العميل عبر واتساب
               </a>`
            : '<span class="wa-unavailable">رقم واتساب العميل غير صالح لإرسال الإشعار</span>'}
          <span class="action-hint-inline">يفتح واتساب برسالة جاهزة تتضمن السبب؛ لا يُرسل شيء تلقائياً.</span>
        </div>` : ''}
      </div>`;
  }
  return '';
}

function detailHtml(d) {
  const { order, items, customer, productsById } = d;
  const currency = ctxRef.getCurrency();
  const status = order.order_status;
  const hasReserved = items.some((i) => Number(i.quantity_reserved || 0) > 0);
  const canEdit = ['new', 'reviewing', 'awaiting_payment'].includes(status) && !hasReserved;
  const expiryMs = order.reservation_expires_at ? new Date(order.reservation_expires_at).getTime() : null;
  const expired = expiryMs !== null && expiryMs < Date.now();

  const waHref = waLink(
    customer?.whatsapp_number,
    buildCustomerOrderMessage({
      storeName: ctxRef.getSettings()?.store_name,
      orderNumber: order.order_number,
      customerName: customer?.name,
    }),
  );

  const itemsHtml = canEdit ? editableItemsHtml(d) : readOnlyItemsHtml(d);

  const computedApproved = items.reduce((sum, it) => sum + Number(it.line_total || 0), 0);
  const shownApproved = order.approved_amount !== null && order.approved_amount !== undefined
    ? Number(order.approved_amount)
    : computedApproved;

  return `
    <div id="order-alert" class="inline-alert" role="alert" hidden></div>

    <div class="order-detail-head">
      <div class="order-detail-title">
        <span class="order-number-lg" dir="ltr">${esc(order.order_number)}</span>
        <div class="badges-inline">
          ${statusBadge(ORDER_STATUS, status)}
          <span class="badge-status st-muted">الدفع: ${esc(PAYMENT_STATUS[order.payment_status] || order.payment_status || '—')}</span>
          ${orderNeedsAttention(order) ? '<span class="badge-status st-warn">يحتاج متابعة</span>' : ''}
        </div>
      </div>
      <div class="order-detail-actions">
        ${waHref
          ? `<a class="btn btn-wa btn-sm" href="${esc(waHref)}" target="_blank" rel="noopener noreferrer">
               <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 2a8 8 0 1 1-4.1 14.9l-.4-.2-2.7.7.7-2.6-.2-.4A8 8 0 0 1 12 4zm-3.2 4.1c-.2 0-.5.1-.7.4-.3.3-.9.9-.9 2.1s.9 2.4 1 2.6c.1.2 1.8 2.9 4.5 3.9 2.2.9 2.7.7 3.2.7.5-.1 1.6-.7 1.8-1.3.2-.6.2-1.2.2-1.3-.1-.1-.3-.2-.6-.3l-1.9-.9c-.3-.1-.5-.1-.7.1l-.9 1.1c-.2.2-.3.2-.6.1-.3-.2-1.3-.5-2.4-1.5-.9-.8-1.5-1.8-1.7-2.1-.2-.3 0-.5.1-.6l.5-.6c.1-.2.2-.3.3-.5.1-.2 0-.4 0-.5l-.8-1.9c-.2-.5-.4-.5-.6-.5h-.7z"/></svg>
               متابعة العميل عبر واتساب
             </a>`
          : '<span class="wa-unavailable">رقم واتساب العميل غير صالح للمراسلة</span>'}
      </div>
    </div>

    <div class="detail-grid">
      <section class="detail-card">
        <h3>بيانات العميل</h3>
        <dl class="detail-list">
          <div><dt>الاسم</dt><dd>${esc(customer?.name || '—')}</dd></div>
          <div><dt>واتساب</dt><dd dir="ltr" class="dd-ltr">${esc(customer?.whatsapp_number || '—')}</dd></div>
          <div><dt>العنوان</dt><dd>${customer?.address ? esc(customer.address) : '—'}</dd></div>
        </dl>
      </section>
      <section class="detail-card">
        <h3>بيانات الطلب</h3>
        <dl class="detail-list detail-list-2col">
          <div><dt>تاريخ الطلب</dt><dd>${esc(formatDateTime(order.created_at))}</dd></div>
          <div><dt>آخر تحديث</dt><dd>${esc(formatDateTime(order.updated_at))}</dd></div>
          <div><dt>طريقة الدفع</dt><dd>${esc(order.payment_method_name || '—')}</dd></div>
          <div><dt>إجمالي الطلب</dt><dd>${esc(formatMoney(order.total_amount, currency))}</dd></div>
          <div><dt>المبلغ المعتمد</dt><dd>${order.approved_amount !== null && order.approved_amount !== undefined ? esc(formatMoney(order.approved_amount, currency)) : '—'}</dd></div>
          <div><dt>تاريخ الاعتماد</dt><dd>${order.approved_at ? esc(formatDateTime(order.approved_at)) : '—'}</dd></div>
          <div><dt>انتهاء صلاحية الحجز</dt><dd>${order.reservation_expires_at
            ? `${esc(formatDateTime(order.reservation_expires_at))}${expired ? ' <span class="badge-status st-fail">منتهٍ</span>' : ''}`
            : '—'}</dd></div>
          <div><dt>ملاحظات العميل</dt><dd>${order.notes ? esc(order.notes) : '—'}</dd></div>
        </dl>
      </section>
    </div>

    <section class="detail-card">
      <div class="detail-card-head">
        <h3>بنود الطلب (${items.length})</h3>
        ${canEdit ? '<span class="payment-note">وضع المراجعة: عدّل الكميات والأسعار ثم اعتمد الطلب</span>' : ''}
      </div>
      ${itemsHtml}
      <div class="order-totals">
        <div><span>إجمالي الطلب الأصلي</span><strong>${esc(formatMoney(order.total_amount, currency))}</strong></div>
        <div>
          <span>${canEdit ? 'إجمالي البنود المعتمدة (بعد التعديل)' : 'المبلغ المعتمد'}</span>
          <strong id="order-draft-total">${esc(formatMoney(canEdit ? 0 : shownApproved, currency))}</strong>
        </div>
        ${canEdit ? '<div class="order-draft-lines" id="order-draft-lines"></div>' : ''}
      </div>
    </section>

    ${paymentsSectionHtml(d)}
    ${contractSectionHtml(d)}
    ${saleSectionHtml(d)}
    ${buildActionsHtml(d)}`;
}

function editableItemsHtml(d) {
  const { items, draft, productsById } = d;
  return `
    <div class="table-wrap">
      <table class="admin-table order-items-table editable">
        <thead>
          <tr>
            <th scope="col">المنتج</th>
            <th scope="col">المطلوب</th>
            <th scope="col">الكمية المعتمدة</th>
            <th scope="col">سعر الوحدة</th>
            <th scope="col">الإجمالي</th>
            <th scope="col">إجراء سريع</th>
          </tr>
        </thead>
        <tbody>
          ${items.map((it) => {
            const prod = productsById.get(it.product_id);
            const avail = prod ? Number(prod.stock_quantity || 0) - Number(prod.reserved_quantity || 0) : null;
            const dr = draft[it.id];
            return `
              <tr data-item-id="${esc(it.id)}">
                <td data-label="المنتج">
                  <div class="product-cell-text">
                    <strong>${esc(it.product_name_snapshot)}</strong>
                    <span class="product-sku" dir="ltr">${esc(it.sku_snapshot)}</span>
                    <span class="item-avail${prod && !prod.is_active ? ' item-avail-bad' : ''}">
                      ${prod
                        ? `المتاح حالياً: ${avail}${prod.is_active ? '' : ' — المنتج معطّل حالياً'}`
                        : 'المنتج غير موجود في القائمة'}
                    </span>
                    <span class="item-stock-warn" data-stock-warn hidden></span>
                  </div>
                </td>
                <td data-label="المطلوب" class="cell-center"><strong>${Number(it.quantity_requested)}</strong></td>
                <td data-label="الكمية المعتمدة">
                  <input class="qty-input" type="number" min="0" max="${Number(it.quantity_requested)}" step="1" inputmode="numeric"
                         data-field="qty" value="${esc(dr.qty)}" aria-label="الكمية المعتمدة لـ ${esc(it.product_name_snapshot)}">
                </td>
                <td data-label="سعر الوحدة">
                  <input class="price-input" type="number" min="0" step="0.01" inputmode="decimal" dir="ltr"
                         data-field="price" value="${esc(dr.price)}" aria-label="سعر الوحدة لـ ${esc(it.product_name_snapshot)}">
                </td>
                <td data-label="الإجمالي" class="cell-price"><strong data-line-total="${esc(it.id)}">0.00</strong></td>
                <td data-label="إجراء سريع">
                  <div class="row-actions row-actions-col">
                    <button class="btn btn-ghost btn-xs" type="button" data-item-action="accept">قبول الكل</button>
                    <button class="btn btn-ghost btn-xs btn-danger-ghost" type="button" data-item-action="reject">رفض البند</button>
                  </div>
                </td>
              </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>`;
}

function readOnlyItemsHtml(d) {
  const { items } = d;
  return `
    <div class="table-wrap">
      <table class="admin-table order-items-table">
        <thead>
          <tr>
            <th scope="col">المنتج</th>
            <th scope="col">المطلوب</th>
            <th scope="col">المعتمد</th>
            <th scope="col">المحجوز</th>
            <th scope="col">سعر الوحدة</th>
            <th scope="col">الإجمالي</th>
            <th scope="col">حالة البند</th>
          </tr>
        </thead>
        <tbody>
          ${items.map((it) => `
            <tr data-item-id="${esc(it.id)}">
              <td data-label="المنتج">
                <div class="product-cell-text">
                  <strong>${esc(it.product_name_snapshot)}</strong>
                  <span class="product-sku" dir="ltr">${esc(it.sku_snapshot)}</span>
                </div>
              </td>
              <td data-label="المطلوب" class="cell-center">${Number(it.quantity_requested)}</td>
              <td data-label="المعتمد" class="cell-center"><strong>${Number(it.quantity_approved)}</strong></td>
              <td data-label="المحجوز" class="cell-center">${Number(it.quantity_reserved)}</td>
              <td data-label="سعر الوحدة" class="cell-price">${esc(formatMoney(it.unit_price_snapshot, ctxRef.getCurrency()))}</td>
              <td data-label="الإجمالي" class="cell-price"><strong>${esc(formatMoney(it.line_total, ctxRef.getCurrency()))}</strong></td>
              <td data-label="حالة البند">${statusBadge(ITEM_STATUS, it.item_status)}</td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

function renderDetail() {
  const d = state.detail;
  if (!d) return;
  modalBody().innerHTML = detailHtml(d);
  recalcDraft();
}

function recalcDraft() {
  const d = state.detail;
  const body = modalBody();
  if (!d || !body) return;
  // في وضع العرض للقراءة فقط لا توجد حقول إدخال؛ نُبقي الإجمالي المعتمد المعروض من الخادم كما هو
  if (!body.querySelector('.order-items-table.editable')) return;
  const currency = ctxRef.getCurrency();
  let total = 0;
  let approvedLines = 0;

  for (const it of d.items) {
    const row = body.querySelector(`tr[data-item-id="${CSS.escape(it.id)}"]`);
    if (!row) continue;
    const qtyInput = row.querySelector('[data-field="qty"]');
    const priceInput = row.querySelector('[data-field="price"]');
    if (!qtyInput || !priceInput) continue;
    const qtyRaw = qtyInput.value.trim();
    const priceRaw = priceInput.value.trim();
    const qty = /^\d+$/.test(qtyRaw) ? Number(qtyRaw) : 0;
    const price = /^\d+(\.\d{1,2})?$/.test(priceRaw) ? Number(priceRaw) : 0;
    const line = qty * price;
    total += line;
    if (qty > 0) approvedLines += 1;

    const lineEl = row.querySelector('[data-line-total]');
    if (lineEl) lineEl.textContent = formatMoney(line, currency);

    const warnEl = row.querySelector('[data-stock-warn]');
    const prod = d.productsById.get(it.product_id);
    if (warnEl) {
      if (prod && qty > 0) {
        const avail = Number(prod.stock_quantity || 0) - Number(prod.reserved_quantity || 0);
        const over = qty > avail;
        warnEl.hidden = !over;
        warnEl.textContent = over ? `الكمية المعتمدة (${qty}) أكبر من المتاح حالياً (${avail})` : '';
      } else {
        warnEl.hidden = true;
      }
    }
  }

  const totalEl = body.querySelector('#order-draft-total');
  if (totalEl) totalEl.textContent = formatMoney(total, currency);
  const countEl = body.querySelector('#order-draft-lines');
  if (countEl) countEl.textContent = `${approvedLines} من ${d.items.length} بند معتمد`;
}

/* ============================ الإجراءات ============================ */

async function runOrderAction(btn, busyText, fn, successMessage) {
  const d = state.detail;
  if (!d || d.busy) return;
  d.busy = true;
  showOrderAlert('');
  const allActionBtns = [...modalBody().querySelectorAll('[data-order-action], [data-order-submit]')];
  allActionBtns.forEach((b) => { b.disabled = true; });
  setBtnBusy(btn, true, busyText);
  try {
    const data = await fn();
    toast(typeof successMessage === 'function' ? successMessage(data) : successMessage, 'ok');
    d.busy = false;
    await refreshDetail();
    await loadCountsIfChanged();
  } catch (err) {
    d.busy = false;
    allActionBtns.forEach((b) => { b.disabled = false; });
    setBtnBusy(btn, false);
    showOrderAlert(errorMessage(err, 'تعذّر تنفيذ العملية.'));
  }
}

async function handleStartReview(btn) {
  const d = state.detail;
  if (!d || d.busy) return;
  await runOrderAction(btn, 'جارٍ بدء المراجعة…', async () => {
    const { data, error } = await supabase.rpc('start_order_review', { p_order_id: d.order.id });
    if (error) throw error;
    return data;
  }, 'تم بدء مراجعة الطلب');
}

async function handleApprove(btn) {
  const d = state.detail;
  if (!d || d.busy) return;
  const body = modalBody();
  const payload = [];
  let approvedCount = 0;
  let total = 0;
  let badMsg = '';

  for (const it of d.items) {
    const row = body.querySelector(`tr[data-item-id="${CSS.escape(it.id)}"]`);
    if (!row) continue;
    const qtyRaw = row.querySelector('[data-field="qty"]').value.trim();
    const priceRaw = row.querySelector('[data-field="price"]').value.trim();
    if (!/^\d+$/.test(qtyRaw)) { badMsg = `الكمية المعتمدة للمنتج «${it.product_name_snapshot}» غير صالحة (رقم صحيح غير سالب).`; break; }
    const qty = Number(qtyRaw);
    if (qty > Number(it.quantity_requested)) { badMsg = `الكمية المعتمدة للمنتج «${it.product_name_snapshot}» أكبر من المطلوبة (${it.quantity_requested}).`; break; }
    if (!/^\d+(\.\d{1,2})?$/.test(priceRaw)) { badMsg = `سعر الوحدة للمنتج «${it.product_name_snapshot}» غير صالح (أرقام بحد أقصى منزلتين عشريتين).`; break; }
    const price = Number(priceRaw);
    if (price > 999999999999.99) { badMsg = `سعر الوحدة للمنتج «${it.product_name_snapshot}» كبير جداً.`; break; }
    if (qty > 0) { approvedCount += 1; total += qty * price; }
    payload.push({ item_id: it.id, quantity_approved: qty, unit_price: priceRaw });
  }
  if (badMsg) { showOrderAlert(badMsg); return; }
  if (approvedCount === 0 || total <= 0) {
    showOrderAlert('يجب اعتماد بند واحد على الأقل بكمية وسعر أكبر من صفر (اجعل كمية البند المرفوض = 0).');
    return;
  }
  const hoursRaw = body.querySelector('#order-hold-hours')?.value.trim() ?? '';
  const hours = Number(hoursRaw);
  if (!/^\d+$/.test(hoursRaw) || hours < 1 || hours > 720) {
    showOrderAlert('مدة الحجز يجب أن تكون رقماً صحيحاً بين 1 و720 ساعة.');
    body.querySelector('#order-hold-hours')?.focus();
    return;
  }

  const res = await confirmDialog({
    title: 'اعتماد الطلب وحجز الكميات',
    message: `سيتم اعتماد ${approvedCount} بند بإجمالي ${formatMoney(total, ctxRef.getCurrency())} وحجز الكميات من المخزون لمدة ${hours} ساعة. يمكن لاحقاً إلغاء الطلب وتحرير الحجز قبل تأكيد البيع.`,
    confirmText: 'اعتماد وحجز',
  });
  if (!res.ok) return;

  await runOrderAction(btn, 'جارٍ الاعتماد…', async () => {
    const { data, error } = await supabase.rpc('approve_order', {
      p_order_id: d.order.id,
      p_items: payload,
      p_hold_hours: hours,
    });
    if (error) throw error;
    return data;
  }, (data) => `تم اعتماد الطلب وحجز الكميات. صلاحية الحجز حتى ${formatDateTime(data?.reservation_expires_at)}`);
}

async function handleReject(btn) {
  const d = state.detail;
  if (!d || d.busy) return;
  const res = await confirmDialog({
    title: 'رفض الطلب بالكامل',
    message: `سيتم رفض الطلب ${d.order.order_number} ولن يُحجز أي مخزون. لا يمكن التراجع عن الرفض.`,
    confirmText: 'رفض الطلب',
    danger: true,
    withReason: true,
    reasonLabel: 'سبب الرفض *',
    reasonRequired: true,
    reasonPlaceholder: 'مثال: المنتجات غير متوفرة حالياً',
    reasonHint: 'يظهر السبب في سجل التدقيق (من 2 إلى 500 حرف).',
  });
  if (!res.ok) return;
  await runOrderAction(btn, 'جارٍ الرفض…', async () => {
    const { data, error } = await supabase.rpc('reject_order', {
      p_order_id: d.order.id,
      p_reason: res.reason || null,
    });
    if (error) throw error;
    state.lastNotice = { orderId: d.order.id, reason: res.reason || '' };
    return data;
  }, 'تم رفض الطلب');
}

async function handleCancel(btn) {
  const d = state.detail;
  if (!d || d.busy) return;
  const res = await confirmDialog({
    title: 'إلغاء الطلب وتحرير الحجز',
    message: `سيتم إلغاء الطلب ${d.order.order_number} وتحرير أي كميات محجوزة لصالحه وإعادتها للمتاح للبيع. لا يمكن التراجع عن الإلغاء.`,
    confirmText: 'إلغاء الطلب',
    danger: true,
    withReason: true,
    reasonLabel: 'سبب الإلغاء *',
    reasonRequired: true,
    reasonPlaceholder: 'مثال: انتهاء مهلة الدفع / طلب العميل الإلغاء',
    reasonHint: 'يظهر السبب في سجل التدقيق (من 2 إلى 500 حرف).',
  });
  if (!res.ok) return;
  await runOrderAction(btn, 'جارٍ الإلغاء…', async () => {
    const { data, error } = await supabase.rpc('cancel_order', {
      p_order_id: d.order.id,
      p_reason: res.reason || null,
    });
    if (error) throw error;
    state.lastNotice = { orderId: d.order.id, reason: res.reason || '' };
    return data;
  }, (data) => `تم إلغاء الطلب وتحرير ${Number(data?.released_quantity || 0)} وحدة محجوزة`);
}

async function handleMarkSubmitted(btn) {
  const d = state.detail;
  if (!d || d.busy) return;
  const res = await confirmDialog({
    title: 'تسجيل وصول إثبات الدفع',
    message: `سيتم نقل الطلب ${d.order.order_number} إلى حالة «إثبات دفع مُرسل» بانتظار مراجعة استلام المبلغ. هذا الإجراء لا يؤكد الدفع ولا يسجّل أي دفعة.`,
    confirmText: 'تسجيل الإثبات',
  });
  if (!res.ok) return;
  await runOrderAction(btn, 'جارٍ التسجيل…', async () => {
    const { data, error } = await supabase.rpc('mark_payment_submitted', { p_order_id: d.order.id });
    if (error) throw error;
    return data;
  }, (data) => (data?.changed === false ? 'إثبات الدفع مسجّل مسبقاً' : 'تم تسجيل وصول إثبات الدفع'));
}

async function handleConfirmPayment(form) {
  const d = state.detail;
  if (!d || d.busy) return;
  const currency = ctxRef.getCurrency();
  const approved = Number(d.order.approved_amount || 0);
  const methodId = form.querySelector('#pay-method')?.value || '';
  const dateRaw = form.querySelector('#pay-date')?.value || '';
  const notes = (form.querySelector('#pay-notes')?.value || '').trim();

  if (!methodId) {
    showOrderAlert('اختر طريقة الدفع التي استلمت بها المبلغ (أضف طريقة دفع نشطة من الإعدادات إن لم توجد).');
    return;
  }
  const method = (d.methods || []).find((m) => m.id === methodId && m.is_active);
  if (!method) {
    showOrderAlert('طريقة الدفع المختارة غير متاحة حالياً؛ اختر طريقة نشطة.');
    return;
  }
  if (!dateRaw) {
    showOrderAlert('تاريخ ووقت استلام الدفعة مطلوب.');
    form.querySelector('#pay-date')?.focus();
    return;
  }
  const payDate = new Date(dateRaw);
  if (Number.isNaN(payDate.getTime())) {
    showOrderAlert('تاريخ استلام الدفعة غير صالح.');
    return;
  }
  if (payDate.getTime() > Date.now() + 60000) {
    showOrderAlert('لا يمكن تسجيل دفعة بتاريخ مستقبلي.');
    form.querySelector('#pay-date')?.focus();
    return;
  }
  if (notes.length > 1000) {
    showOrderAlert('الملاحظات طويلة جداً (الحد 1000 حرف).');
    return;
  }

  const res = await confirmDialog({
    title: 'تأكيد استلام الدفع',
    message: `سيتم تسجيل دفعة بمبلغ ${formatMoney(approved, currency)} للطلب ${d.order.order_number} عبر «${method.name}» بتاريخ ${formatDateTime(payDate)}، وتصبح حالة الطلب «تم تأكيد الدفع».`,
    confirmText: 'تأكيد الدفع',
  });
  if (!res.ok) return;

  const btn = form.querySelector('[data-order-submit="confirm-payment"]');
  await runOrderAction(btn, 'جارٍ تأكيد الدفع…', async () => {
    const { data, error } = await supabase.rpc('confirm_payment', {
      p_order_id: d.order.id,
      p_amount: approved,
      p_payment_method_id: methodId,
      p_payment_date: payDate.toISOString(),
      p_notes: notes || null,
      p_idempotency_key: d.idem.payment,
    });
    if (error) throw error;
    return data;
  }, (data) => `تم تأكيد استلام الدفع — إيصال ${data?.receipt_number || ''}`);
}

async function handleConfirmSale(btn) {
  const d = state.detail;
  if (!d || d.busy) return;
  const currency = ctxRef.getCurrency();
  const res = await confirmDialog({
    title: 'تأكيد البيع المباشر',
    message: `سيتم تأكيد بيع الطلب ${d.order.order_number} بمبلغ ${formatMoney(d.order.approved_amount, currency)}، وخصم الكميات المحجوزة من المخزون نهائياً وإنشاء سجل بيع. لا يمكن التراجع عن تأكيد البيع.`,
    confirmText: 'تأكيد البيع',
  });
  if (!res.ok) return;
  await runOrderAction(btn, 'جارٍ تأكيد البيع…', async () => {
    const { data, error } = await supabase.rpc('confirm_sale_cash', { p_order_id: d.order.id });
    if (error) throw error;
    return data;
  }, (data) => `تم تأكيد البيع — رقم البيع ${data?.sale_number || ''}`);
}

async function handleInstallmentSale(form) {
  const d = state.detail;
  if (!d || d.busy) return;
  const currency = ctxRef.getCurrency();
  const total = Number(d.order.approved_amount || 0);
  const downRaw = (form.querySelector('#inst-down')?.value || '').trim();
  const downInput = downRaw === '' ? '0' : downRaw;
  if (!/^\d+(\.\d{1,2})?$/.test(downInput)) {
    showOrderAlert('المقدم غير صالح (رقم غير سالب بحد أقصى منزلتين عشريتين).');
    form.querySelector('#inst-down')?.focus();
    return;
  }
  const down = Math.round(Number(downInput) * 100) / 100;
  if (down > total + 0.0001) {
    showOrderAlert(`المقدم (${formatMoney(down, currency)}) أكبر من إجمالي الطلب المعتمد (${formatMoney(total, currency)}).`);
    form.querySelector('#inst-down')?.focus();
    return;
  }
  const methodId = form.querySelector('#inst-method')?.value || '';
  if (down > 0) {
    const method = (d.methods || []).find((m) => m.id === methodId && m.is_active);
    if (!method) {
      showOrderAlert('اختر طريقة دفع المقدم (مطلوبة عند وجود مقدم أكبر من صفر).');
      form.querySelector('#inst-method')?.focus();
      return;
    }
  }
  const startRaw = form.querySelector('#inst-start')?.value || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startRaw) || Number.isNaN(new Date(`${startRaw}T00:00:00`).getTime())) {
    showOrderAlert('تاريخ بداية العقد مطلوب.');
    form.querySelector('#inst-start')?.focus();
    return;
  }
  const dueRaw = form.querySelector('#inst-due')?.value || '';
  if (dueRaw) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueRaw) || Number.isNaN(new Date(`${dueRaw}T00:00:00`).getTime())) {
      showOrderAlert('تاريخ الاستحقاق غير صالح.');
      form.querySelector('#inst-due')?.focus();
      return;
    }
    if (dueRaw < startRaw) {
      showOrderAlert('تاريخ الاستحقاق لا يمكن أن يسبق تاريخ بداية العقد.');
      form.querySelector('#inst-due')?.focus();
      return;
    }
  }
  const notes = (form.querySelector('#inst-notes')?.value || '').trim();
  if (notes.length > 1000) {
    showOrderAlert('ملاحظات العقد طويلة جداً (الحد 1000 حرف).');
    return;
  }
  const financed = Math.round((total - down) * 100) / 100;
  const res = await confirmDialog({
    title: 'تأكيد البيع بالتقسيط',
    message: `سيتم تأكيد بيع الطلب ${d.order.order_number} بالتقسيط: الإجمالي ${formatMoney(total, currency)}، المقدم ${formatMoney(down, currency)}، المتبقي على العميل ${formatMoney(financed, currency)}${dueRaw ? `، تاريخ الاستحقاق ${formatDate(dueRaw)}` : ''}. سيتم خصم المخزون نهائياً وإنشاء عقد تقسيط.`,
    confirmText: 'تأكيد البيع بالتقسيط',
  });
  if (!res.ok) return;

  const btn = form.querySelector('[data-order-submit="sale-installment"]');
  await runOrderAction(btn, 'جارٍ تأكيد البيع بالتقسيط…', async () => {
    const { data, error } = await supabase.rpc('confirm_sale_installment', {
      p_order_id: d.order.id,
      p_down_payment: down,
      p_payment_method_id: down > 0 ? methodId : null,
      p_start_date: startRaw,
      p_due_date: dueRaw || null,
      p_notes: notes || null,
      p_idempotency_key: d.idem.installment,
    });
    if (error) throw error;
    return data;
  }, (data) => `تم تأكيد البيع بالتقسيط — عقد ${data?.contract_number || ''}، المتبقي ${formatMoney(data?.remaining ?? 0, currency)}`);
}

async function handleReversePayment(btn, paymentId) {
  const d = state.detail;
  if (!d || d.busy) return;
  const pay = (d.payments || []).find((p) => p.id === paymentId);
  if (!pay) return;
  const currency = ctxRef.getCurrency();
  const isOrderPay = pay.entry_type === 'order_payment';
  const res = await confirmDialog({
    title: 'عكس الدفعة',
    message: `سيتم تسجيل قيد عكسي بمبلغ ${formatMoney(-Math.abs(Number(pay.amount)), currency)} للدفعة ${pay.receipt_number} (${PAYMENT_ENTRY_TYPES[pay.entry_type] || pay.entry_type}). ${isOrderPay ? 'ستعود حالة الطلب إلى «بانتظار الدفع» و«غير مدفوع» مع تمديد صلاحية الحجز.' : 'سيُعاد حساب حالة العقد والمتبقي على العميل.'} لا يمكن حذف أو تعديل الدفعة الأصلية.`,
    confirmText: 'عكس الدفعة',
    danger: true,
    withReason: true,
    reasonRequired: true,
    reasonLabel: 'سبب العكس *',
    reasonPlaceholder: 'مثال: سُجّلت الدفعة بالخطأ / المبلغ غير صحيح',
    reasonHint: 'يظهر السبب في سجل التدقيق وقيد العكس (من 2 إلى 500 حرف).',
  });
  if (!res.ok) return;
  if (!d.idem.reversal[pay.id]) d.idem.reversal[pay.id] = uuid();
  await runOrderAction(btn, 'جارٍ عكس الدفعة…', async () => {
    const { data, error } = await supabase.rpc('reverse_payment', {
      p_payment_id: pay.id,
      p_reason: res.reason,
      p_idempotency_key: d.idem.reversal[pay.id],
    });
    if (error) throw error;
    return data;
  }, (data) => `تم عكس الدفعة — إيصال العكس ${data?.receipt_number || ''}`);
}

/* ============================ ربط الأحداث ============================ */

function bindDetailEvents() {
  if (detailBound) return;
  detailBound = true;
  const modal = modalEl();
  const body = modalBody();
  if (!modal || !body) return;

  document.getElementById('order-modal-close').addEventListener('click', () => closeModal(modal));
  modal.querySelector('[data-close-order-modal]').addEventListener('click', () => closeModal(modal));
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || isConfirmOpen()) return;
    if (isModalOpen(modal)) closeModal(modal);
  });

  body.addEventListener('input', (e) => {
    const field = e.target.closest('[data-field]');
    if (field && state.detail) {
      const row = e.target.closest('tr[data-item-id]');
      if (!row) return;
      const draft = state.detail.draft[row.dataset.itemId];
      if (!draft) return;
      draft[field.dataset.field] = e.target.value;
      recalcDraft();
    }
    if (e.target.id === 'inst-start' && state.detail) {
      const due = body.querySelector('#inst-due');
      if (due) due.min = e.target.value || toLocalDateInput();
    }
  });

  body.addEventListener('submit', (e) => {
    const form = e.target.closest('[data-order-form]');
    if (!form) return;
    e.preventDefault();
    const d = state.detail;
    if (!d || d.busy) return;
    if (form.dataset.orderForm === 'confirm-payment') { handleConfirmPayment(form); return; }
    if (form.dataset.orderForm === 'sale-installment') { handleInstallmentSale(form); return; }
  });

  body.addEventListener('click', async (e) => {
    const itemBtn = e.target.closest('[data-item-action]');
    if (itemBtn) {
      const d = state.detail;
      if (!d || d.busy) return;
      const row = itemBtn.closest('tr[data-item-id]');
      const it = d.items.find((x) => x.id === row?.dataset.itemId);
      const draft = d.draft[row?.dataset.itemId];
      if (!it || !draft) return;
      if (itemBtn.dataset.itemAction === 'accept') draft.qty = String(it.quantity_requested);
      if (itemBtn.dataset.itemAction === 'reject') draft.qty = '0';
      row.querySelector('[data-field="qty"]').value = draft.qty;
      recalcDraft();
      return;
    }
    const actionBtn = e.target.closest('[data-order-action]');
    if (!actionBtn) return;
    const action = actionBtn.dataset.orderAction;
    if (action === 'retry-detail' && state.detailOrderId) { loadOrderDetail(state.detailOrderId); return; }
    if (action === 'start-review') { handleStartReview(actionBtn); return; }
    if (action === 'approve') { handleApprove(actionBtn); return; }
    if (action === 'reject') { handleReject(actionBtn); return; }
    if (action === 'cancel') { handleCancel(actionBtn); return; }
    if (action === 'mark-submitted') { handleMarkSubmitted(actionBtn); return; }
    if (action === 'confirm-sale') { handleConfirmSale(actionBtn); return; }
    if (action === 'reverse-payment') { handleReversePayment(actionBtn, actionBtn.dataset.paymentId); return; }
    if (action === 'open-contract') {
      const d = state.detail;
      if (!d?.contract) return;
      const contractId = d.contract.id;
      closeModal(modal);
      ctxRef?.openContract?.(contractId);
      return;
    }
    if (action === 'go-fulfillment') {
      closeModal(modal);
      ctxRef?.goTab?.('fulfillment');
    }
  });
}

/* ============================ التركيب ============================ */

export function mountOrders(el, ctx) {
  ctxRef = ctx;
  if (el._ordersApi) {
    el._ordersApi.refresh();
    return;
  }

  el.innerHTML = `
    <div class="card card-flush orders-card">
      <div class="card-head card-head-table orders-head">
        <div>
          <h2>الطلبات</h2>
          <p class="card-sub" id="orders-count"></p>
        </div>
        <div class="filter-field filter-search orders-search">
          <label class="sr-only" for="orders-search">بحث في الطلبات</label>
          <input id="orders-search" type="search" placeholder="ابحث برقم الطلب أو اسم العميل أو رقم واتساب…" autocomplete="off">
        </div>
      </div>
      <div id="orders-chips" class="chips orders-chips" role="group" aria-label="تصفية الطلبات حسب الحالة"></div>
      <div id="orders-list"></div>
      <div id="orders-pager" class="pager"></div>
    </div>`;

  els = {
    count: el.querySelector('#orders-count'),
    search: el.querySelector('#orders-search'),
    chips: el.querySelector('#orders-chips'),
    list: el.querySelector('#orders-list'),
    pager: el.querySelector('#orders-pager'),
  };

  searchDebounced = debounce(() => {
    state.page = 0;
    refreshAll();
  }, 350);

  els.search.addEventListener('input', () => {
    state.search = els.search.value;
    searchDebounced();
  });
  els.search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      state.search = els.search.value;
      state.page = 0;
      refreshAll();
    }
  });
  els.chips.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-chip]');
    if (!chip) return;
    state.status = chip.dataset.chip;
    state.page = 0;
    renderChips();
    loadOrders();
  });
  els.list.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-orders-action]');
    if (!btn) return;
    const action = btn.dataset.ordersAction;
    if (action === 'retry') { refreshAll(); return; }
    if (action === 'open') { openOrder(btn.dataset.id); return; }
  });
  els.pager.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-orders-action]');
    if (!btn || btn.disabled) return;
    if (btn.dataset.ordersAction === 'prev-page' && state.page > 0) { state.page -= 1; loadOrders(); }
    if (btn.dataset.ordersAction === 'next-page') { state.page += 1; loadOrders(); }
  });

  bindDetailEvents();

  el._ordersApi = { refresh: refreshAll, openOrder };
  refreshAll();
}

/** فتح طلب محدد من خارج تبويب الطلبات (مثلاً من لوحة القيادة) */
export function openOrderFromOutside(el, ctx, orderId) {
  mountOrders(el, ctx);
  if (el._ordersApi) el._ordersApi.openOrder(orderId);
}
