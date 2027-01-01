// =====================================================================
// js/orders.js — الطلبات: القائمة، التفاصيل، المراجعة، الاعتماد/الرفض/الإلغاء
// ---------------------------------------------------------------------
// * كل تغيير على الطلب يتم عبر RPC فقط:
//   start_order_review / approve_order / reject_order / cancel_order.
// * متابعة العميل عبر واتساب: رابط wa.me يُفتح عند الضغط فقط.
// =====================================================================

import { supabase, errorMessage } from './supabase.js';
import {
  esc, formatMoney, formatDateTime, toast, debounce,
} from './utils.js';
import { waLink, buildCustomerOrderMessage } from './whatsapp.js';
import {
  ORDER_STATUS, PAYMENT_STATUS, ITEM_STATUS, statusBadge, orderNeedsAttention,
  openModal, closeModal, isModalOpen, isConfirmOpen, setBtnBusy, stateBox, confirmDialog,
} from './admin-ui.js';

const PAGE_SIZE = 20;

const STATUS_CHIPS = [
  { key: 'all', label: 'الكل' },
  { key: 'attention', label: 'قيد المتابعة', statuses: ['new', 'reviewing', 'awaiting_payment'] },
  { key: 'new', label: 'جديدة', statuses: ['new'] },
  { key: 'reviewing', label: 'قيد المراجعة', statuses: ['reviewing'] },
  { key: 'awaiting_payment', label: 'بانتظار الدفع', statuses: ['awaiting_payment'] },
  { key: 'payment', label: 'إثبات/تأكيد دفع', statuses: ['payment_submitted', 'payment_confirmed'] },
  { key: 'done', label: 'مكتملة', statuses: ['sale_confirmed', 'preparing', 'ready', 'delivered'] },
  { key: 'closed', label: 'مرفوضة/ملغاة', statuses: ['rejected', 'cancelled'] },
];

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
  document.getElementById('order-modal-title').textContent = 'تفاصيل الطلب';
  modalBody().innerHTML = stateBox({ title: 'جارٍ تحميل تفاصيل الطلب…', spinner: true });
  openModal(modalEl());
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
    const [itemsRes, custRes, methodsRes] = await Promise.all([
      supabase.from('order_items').select('*').eq('order_id', orderId).order('product_name_snapshot', { ascending: true }),
      supabase.from('customers').select('id,name,whatsapp_number,address').eq('id', order.customer_id).maybeSingle(),
      supabase.from('payment_methods').select('id,name,logo_path,instructions').eq('is_active', true).order('sort_order'),
    ]);
    if (token !== state.detailToken) return;
    if (itemsRes.error) throw itemsRes.error;
    if (custRes.error) throw custRes.error;
    if (methodsRes.error) throw methodsRes.error;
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
      methods: methodsRes.data || [],
      draft,
      busy: false,
    };
    document.getElementById('order-modal-title').textContent = `تفاصيل الطلب ${order.order_number}`;
    renderDetail();
  } catch (err) {
    if (token !== state.detailToken) return;
    modalBody().innerHTML = stateBox({
      title: 'تعذّر تحميل تفاصيل الطلب',
      text: errorMessage(err),
      error: true,
      actionHtml: `<button class="btn btn-primary" type="button" data-order-action="retry-detail">إعادة المحاولة</button>`,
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

function detailHtml(d) {
  const { order, items, customer, productsById } = d;
  const currency = ctxRef.getCurrency();
  const status = order.order_status;
  const hasReserved = items.some((i) => Number(i.quantity_reserved || 0) > 0);
  const canEdit = ['new', 'reviewing', 'awaiting_payment'].includes(status) && !hasReserved;
  const canStartReview = status === 'new';
  const canReject = ['new', 'reviewing'].includes(status);
  const canCancel = ['awaiting_payment', 'payment_submitted', 'payment_confirmed'].includes(status);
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

  const showPaymentCard = (status === 'payment_submitted')
    || (status === 'awaiting_payment' && !hasReserved && !expired);
  const showSaleConfirm = status === 'payment_confirmed' && !hasReserved && !expired;
  let actionsHtml = '';
  if (showPaymentCard) {
    actionsHtml = paymentCardHtml(d);
  } else if (showSaleConfirm) {
    actionsHtml = saleConfirmHtml(d);
  } else if (canEdit) {
    const holdDefault = Number(ctxRef.getSettings()?.reservation_hold_hours ?? 24);
    actionsHtml = `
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
  } else if (canCancel) {
    actionsHtml = `
      <div class="order-actions-card">
        <p class="action-hint">
          ${hasReserved
            ? `الطلب معتمد والكميات محجوزة${order.reservation_expires_at ? ` حتى ${esc(formatDateTime(order.reservation_expires_at))}` : ''}${expired ? ' (انتهت صلاحية الحجز — اضغط «تحديث» لتحريره)' : ''}.`
            : 'الطلب معتمد ولا يوجد حجز حالي على المخزون.'}
          يمكن إلغاء الطلب وتحرير الحجز قبل تأكيد البيع. لإدارة الدفع والتجهيز استخدم المرحلة 4.
        </p>
        <div class="order-action-row">
          <button class="btn btn-ghost btn-danger-ghost" type="button" data-order-action="cancel">إلغاء الطلب وتحرير الحجز</button>
        </div>
      </div>`;
  } else if (status === 'rejected' || status === 'cancelled') {
    actionsHtml = `
      <div class="order-actions-card">
        <p class="action-hint">هذا الطلب ${status === 'rejected' ? 'مرفوض' : 'ملغي'} ولا توجد إجراءات متاحة عليه.</p>
      </div>`;
  } else {
    actionsHtml = `
      <div class="order-actions-card">
        <p class="action-hint">تم تجاوز مرحلة المراجعة والاعتماد لهذا الطلب. إدارة الدفع والبيع والتجهيز متاحة في المرحلة 4.</p>
      </div>`;
  }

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

    ${actionsHtml}`;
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

/* ============================ بطاقة تأكيد الدفع وإثبات البيع (المرحلة 4) ============================ */

function paymentCardHtml(d) {
  const { order, methods = [] } = d;
  const currency = ctxRef.getCurrency();
  const status = order.order_status;
  const expired = order.reservation_expires_at
    ? new Date(order.reservation_expires_at).getTime() < Date.now()
    : false;
  const pmName = order.payment_method_name || '';
  const methodOpts = methods
    .map((m) => `<option value="${esc(String(m.id))}" ${m.name === pmName ? 'selected' : ''}>${esc(m.name)}</option>`)
    .join('');
  const selectedMethod = methods.find((m) => m.name === pmName) || null;
  const selectedInstructions = selectedMethod?.instructions || '';
  const placeholder = selectedInstructions
    ? esc(selectedInstructions)
    : 'يُستحسَن تضمين رقم التحويل أو لقطة الشاشة في الملاحظات لتسهيل المتابعة.';
  const notesInit = status === 'payment_submitted' ? esc(pmName) + ' — تم إ receipt من العميل' : '';
  const confirmDisabled = expired ? 'disabled' : '';
  const confirmTitle = expired ? 'انتهت صلاحية الحجز — لا يمكن تأكيد الدفع' : 'تأكيد استلام الدفع';

  return `
    <div class="payment-card">
      <div class="payment-card-head">
        <h3>${status === 'payment_submitted' ? 'إثبات الدفع • تأكيد استلام المبلغ' : 'تأكيد استلام الدفع'}</h3>
        <p class="payment-card-sub">
          ${status === 'payment_submitted'
            ? 'العميل أرسل إثبات الدفع. بعد التأكيد ينتقل الطلب إلى "تم تأكيد الدفع" ثم يمكنك إثبات البيع.'
            : 'أكد استلام الدفعة الكاملة للمبلغ المعتمد، ثم ينقل الطلب إلى "تم تأكيد الدفع'.'}
        </p>
      </div>

      <div class="payment-status-line">
        <div class="payment-badge-wrap">
          <span class="badge-status st-wait">${esc(PAYMENT_STATUS[order.payment_status] || order.payment_status)}</span>
          <span class="badge-status st-info">${esc(ORDER_STATUS[status]?.label || status)}</span>
        </div>
        ${expired ? '<span class="payment-expired-badge">انتهت صلاحية الحجز</span>' : ''}
      </div>

      <div class="payment-amounts">
        <div class="payment-amount-item">
          <span class="payment-amount-label">المبلغ المعتمد</span>
          <strong class="payment-amount-value">${esc(formatMoney(order.approved_amount, currency))}</strong>
        </div>
        <div class="payment-amount-item">
          <span class="payment-amount-label">رقم الإيصال المتوقع</span>
          <span class="payment-amount-value payment-receipt-muted">يُ حدّد عند التأكيد</span>
        </div>
      </div>

      <div class="payment-form">
        <div class="field payment-method-field">
          <label for="pm-confirm-method">طريقة الدفع <span class="field-req">*</span></label>
          <select id="pm-confirm-method" class="payment-method-select" ${confirmDisabled}>
            <option value="">— اختر طريقة الدفع —</option>
            ${methodOpts}
          </select>
        </div>
        <div class="field">
          <label for="pm-confirm-notes">ملاحظات / إثبات الدفع</label>
          <textarea id="pm-confirm-notes" class="payment-notes-input" rows="3" maxlength="1000"
            placeholder="${placeholder}" ${confirmDisabled}>${notesInit}</textarea>
          <small class="field-hint">يظهر في سجل التدقيق ولا يُظهر للعميل. اختياري لكن مفيد للمحاسبة.</small>
        </div>
        ${expired
          ? `<div class="payment-expired-notice">انتهت صلاحية الحجز. لضمان استمرار الكميات المحجوزة، أعد اعتماد الطلب من لوحة المراجعة أولاً.</div>`
          : ''}
      </div>

      <div class="payment-actions">
        <button class="btn btn-primary btn-pm-confirm" type="button" data-order-action="confirm-payment" ${confirmDisabled}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 2a8 8 0 1 1-4.1 14.9l-.4-.2-2.7.7.7-2.6-.2-.4A8 8 0 0 1 12 4z"/></svg>
          ${expired ? 'غير متاح (انتهت الصلاحية)' : 'تأكيد استلام الدفع'}
        </button>
        <button class="btn btn-ghost btn-sm" type="button" data-order-action="retry-detail">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17.65 6.35A8 8 0 1 0 20 12h-2a6 6 0 1 1-1.76-4.24L13 11h7V4l-2.35 2.35z" fill="currentColor"/></svg>
          تحديث
        </button>
      </div>
    </div>`;
}

function saleConfirmHtml(d) {
  const { order } = d;
  const currency = ctxRef.getCurrency();
  return `
    <div class="sale-confirm-card">
      <div class="sale-confirm-head">
        <h3>تم تأكيد الدفع • إثبات البيع</h3>
        <p class="payment-card-sub">
          الدفع مؤكد والمخزون لا يزال محجوزاً. اضغط "تأكيد البيع" لخصم المخزون من المخزون وتحويله إلى "مباع" وتسجيل الإيصال.
        </p>
      </div>

      <div class="sale-confirm-summary">
        <div class="sale-confirm-row">
          <span class="sale-confirm-label">رقم الطلب</span>
          <span class="sale-confirm-value" dir="ltr">${esc(order.order_number)}</span>
        </div>
        <div class="sale-confirm-row">
          <span class="sale-confirm-label">المبلغ المؤكد</span>
          <strong class="sale-confirm-value sale-confirm-value-price">${esc(formatMoney(order.approved_amount, currency))}</strong>
        </div>
        <div class="sale-confirm-row">
          <span class="sale-confirm-label">حالة المخزون</span>
          <span class="sale-confirm-badge">محجوز (لم يُخصم بعد)</span>
        </div>
        <div class="sale-confirm-row">
          <span class="sale-confirm-label">الإيصال المتوقع</span>
          <span class="sale-confirm-value sale-confirm-value-muted">يُ 성격과 عند التأكيد (SALE-0000xx)</span>
        </div>
      </div>

      <div class="sale-confirm-actions">
        <button class="btn btn-success btn-sale-confirm" type="button" data-order-action="confirm-sale">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><polyline points="22 4 12 14.01 9 11.01" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
          تأكيد البيع وإصدار الإيصال
        </button>
        <button class="btn btn-ghost btn-sm" type="button" data-order-action="retry-detail">
          تحديث
        </button>
      </div>
    </div>`;
}

/* ============================ الإجراءات ============================ */

async function runOrderAction(btn, busyText, fn, successMessage) {
  const d = state.detail;
  if (!d || d.busy) return;
  d.busy = true;
  showOrderAlert('');
  const allActionBtns = [...modalBody().querySelectorAll('[data-order-action]')];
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
    return data;
  }, (data) => `تم إلغاء الطلب وتحرير ${Number(data?.released_quantity || 0)} وحدة محجوزة`);
}

async function handleConfirmPayment(btn) {
  const d = state.detail;
  if (!d || d.busy) return;
  const body = modalBody();
  const methodSelect = body.querySelector('#pm-confirm-method');
  const notesInput = body.querySelector('#pm-confirm-notes');
  if (!methodSelect.value) {
    showOrderAlert('يرجى اختيار طريقة الدفع أولاً.');
    methodSelect.focus();
    return;
  }
  if (!d.order.approved_amount || d.order.approved_amount <= 0) {
    showOrderAlert('لا يمكن تأكيد الدفع: يجب اعتماد الطلب وأEnumeration الكميات أولاً.');
    return;
  }
  const res = await confirmDialog({
    title: 'تأكيد استلام الدفع',
    message: `تؤكد استلام دفعة بقيمة ${formatMoney(d.order.approved_amount, ctxRef.getCurrency())} مقابل الطلب ${d.order.order_number}. ينتقل الطلب إلى حالة "تم تأكيد الدفع" ويظهر إيصال بدءاً من PAY-0000xx.`,
    confirmText: 'تأكيد استلام الدفع',
    danger: false,
    withReason: true,
    reasonLabel: 'ملاحظات (اختياري)',
    reasonPlaceholder: 'مثال: تم استلام تحويل رقم XYZ / لقطة الشاشة مرفقة',
    reasonHint: 'يظهر في سجل التدقيق (من حرفين إلى 1000 حرف).',
    reasonRequired: false,
  });
  if (!res.ok) return;
  const notes = res.reason?.trim() || '';
  if (notes.length > 1000) {
    showOrderAlert('الملاحظات طويلة جداً (الحد 1000 حرف).');
    return;
  }
  await runOrderAction(btn, 'جارٍ تأكيد الدفع…', async () => {
    const { data, error } = await supabase.rpc('confirm_payment', {
      p_order_id: d.order.id,
      p_amount: d.order.approved_amount,
      p_payment_method_id: methodSelect.value,
      p_payment_date: new Date(),
      p_notes: notes || null,
      p_idempotency_key: crypto.randomUUID(),
    });
    if (error) throw error;
    return data;
  }, (data) => {
    const r = data?.receipt_number || '—';
    return `تم تأكيد الدفع. إيصال: ${esc(r)}. الطلب في حالة "تم تأكيد الدفع" — يمكنك الآن تأكيد البيع.`;
  });
}

async function handleConfirmSale(btn) {
  const d = state.detail;
  if (!d || d.busy) return;
  const res = await confirmDialog({
    title: 'تأكيد البيع وإصدار الإيصال',
    message: `تؤكد بيع الطلب ${d.order.order_number} رسمياً: سيخصم النظام الكميات المحجوزة من المخزون (تنتقل إلى "مباع")، ويسجّل بيعاً برقم SALE-0000xx، وينقل الطلب إلى "تم تأكيد البيع". لا يمكن التراجع عن هذا الإجراء.`,
    confirmText: 'تأكيد البيع',
    danger: true,
    withReason: false,
  });
  if (!res.ok) return;
  await runOrderAction(btn, 'جارٍ تأكيد البيع…', async () => {
    const { data, error } = await supabase.rpc('confirm_sale_cash', {
      p_order_id: d.order.id,
    });
    if (error) throw error;
    return data;
  }, (data) => {
    const sn = data?.sale_number || '—';
    return `تم تأكيد البيع. رقم البيع: ${esc(sn)}. الكميات محصوبة ولا تعود للمخزون. الطلب في حالة "تم تأكيد البيع".`;
  });
}

/* ============================ ربط الأحداث ============================ */

function bindDetailEvents() {
  if (detailBound) return;
  detailBound = true;
  const modal = modalEl();
  const body = modalBody();

  document.getElementById('order-modal-close').addEventListener('click', () => closeModal(modal));
  modal.querySelector('[data-close-order-modal]').addEventListener('click', () => closeModal(modal));
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || isConfirmOpen()) return;
    if (isModalOpen(modal)) closeModal(modal);
  });

  body.addEventListener('input', (e) => {
    const field = e.target.closest('[data-field]');
    if (!field || !state.detail) return;
    const row = e.target.closest('tr[data-item-id]');
    if (!row) return;
    const draft = state.detail.draft[row.dataset.itemId];
    if (!draft) return;
    draft[field.dataset.field] = e.target.value;
    recalcDraft();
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
    if (action === 'confirm-payment') { handleConfirmPayment(actionBtn); return; }
    if (action === 'confirm-sale') { handleConfirmSale(actionBtn); return; }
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
