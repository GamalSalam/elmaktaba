// =====================================================================
// js/fulfillment.js — التجهيز والتسليم وطباعة قائمة التجهيز
// ---------------------------------------------------------------------
// * حالات التجهيز بعد تأكيد البيع: sale_confirmed → preparing → ready → delivered
//   عبر RPC: update_fulfillment_status(p_order_id, p_new_status).
// * إشعار الجاهزية عبر واتساب: رابط wa.me يُفتح عند الضغط فقط.
// * طباعة قائمة التجهيز تعتمد على منطقة طباعة مخصصة (#print-area) مع CSS الطباعة.
// =====================================================================

import { supabase, errorMessage } from './supabase.js';
import {
  esc, formatMoney, formatDateTime, formatDate, toast, debounce,
} from './utils.js';
import {
  ORDER_STATUS, PAYMENT_STATUS, SALE_TYPES, ITEM_STATUS, statusBadge,
  openModal, closeModal, isModalOpen, isConfirmOpen, setBtnBusy, stateBox, confirmDialog,
} from './admin-ui.js';
import { waLink, buildOrderReadyMessage } from './whatsapp.js';

const PAGE_SIZE = 20;
const SOLD_STATUSES = ['sale_confirmed', 'preparing', 'ready', 'delivered'];

const STATUS_CHIPS = [
  { key: 'all', label: 'الكل' },
  { key: 'sale_confirmed', label: 'بانتظار بدء التجهيز', statuses: ['sale_confirmed'] },
  { key: 'preparing', label: 'قيد التجهيز', statuses: ['preparing'] },
  { key: 'ready', label: 'جاهز للاستلام', statuses: ['ready'] },
  { key: 'delivered', label: 'تم التسليم', statuses: ['delivered'] },
];

const NEXT_STEP = {
  sale_confirmed: {
    to: 'preparing',
    label: 'بدء التجهيز',
    busy: 'جارٍ بدء التجهيز…',
    done: 'بدأ تجهيز الطلب',
    confirmText: 'بدء تجهيز الطلب',
    hint: 'سيتم نقل الطلب إلى حالة «قيد التجهيز» لبدء تجهيز الأصناف.',
  },
  preparing: {
    to: 'ready',
    label: 'تجهيز الطلب — جاهز للاستلام',
    busy: 'جارٍ تحديث الحالة…',
    done: 'الطلب جاهز للاستلام',
    confirmText: 'جاهز للاستلام',
    hint: 'سيصبح الطلب جاهزاً للاستلام، ويمكنك بعدها إرسال إشعار واتساب للعميل.',
  },
  ready: {
    to: 'delivered',
    label: 'تسجيل التسليم للعميل',
    busy: 'جارٍ تسجيل التسليم…',
    done: 'تم تسجيل تسليم الطلب',
    confirmText: 'تسجيل التسليم',
    hint: 'سيتم تسجيل تسليم الطلب للعميل وإغلاق دورة التجهيز.',
  },
};

const state = {
  orders: [],
  customersById: new Map(),
  salesByOrder: new Map(),
  total: 0,
  page: 0,
  status: 'all',
  search: '',
  loading: false,
  counts: {},
  detail: null,
  detailToken: 0,
};

let els = {};
let ctxRef = null;
let globalBound = false;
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

async function buildQuery(select, { count = false, head = false, chipKey = null, range = null } = {}) {
  const safe = sanitizeSearch(state.search);
  // البحث يُطبَّق على قائمة الطلبات فقط، وليس على استعلامات العدّ (head)
  const applySearch = Boolean(safe) && !head;
  const customerIds = applySearch ? await searchCustomerIds(safe) : [];
  const options = count ? { count: 'exact', head } : undefined;
  const chip = getChip(chipKey || state.status);
  let q = supabase.from('orders').select(select, options).in('order_status', chip.statuses || SOLD_STATUSES);
  if (applySearch) {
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
      const q = await buildQuery('id', { count: true, head: true, chipKey: chip.key });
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
    const q = await buildQuery(
      'id,order_number,customer_id,order_status,payment_status,total_amount,approved_amount,created_at,updated_at,sale_confirmed_at,notes',
      { count: true, range: { from, to } },
    );
    result = await q;
  } catch (err) {
    state.loading = false;
    els.list.innerHTML = stateBox({
      title: 'تعذّر تحميل طلبات التجهيز',
      text: errorMessage(err, 'حدث خطأ أثناء جلب الطلبات.'),
      error: true,
      actionHtml: '<button class="btn btn-primary" type="button" data-ful-action="retry">إعادة المحاولة</button>',
    });
    return;
  }
  state.loading = false;
  if (result.error) {
    els.list.innerHTML = stateBox({
      title: 'تعذّر تحميل طلبات التجهيز',
      text: errorMessage(result.error),
      error: true,
      actionHtml: '<button class="btn btn-primary" type="button" data-ful-action="retry">إعادة المحاولة</button>',
    });
    return;
  }
  const rows = result.data || [];
  const total = result.count ?? rows.length;
  state.total = total;

  if (!rows.length && state.page > 0 && total > 0) {
    state.page = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);
    await loadOrders();
    return;
  }

  const ids = [...new Set(rows.map((o) => o.customer_id).filter(Boolean))];
  const map = new Map();
  if (ids.length) {
    const { data: custs, error: cErr } = await supabase
      .from('customers').select('id,name,whatsapp_number,address').in('id', ids);
    if (cErr) {
      els.list.innerHTML = stateBox({ title: 'تعذّر تحميل بيانات العملاء', text: errorMessage(cErr), error: true });
      return;
    }
    for (const c of custs || []) map.set(c.id, c);
  }

  const orderIds = rows.map((o) => o.id);
  const saleMap = new Map();
  if (orderIds.length) {
    const { data: sales, error: sErr } = await supabase
      .from('sales').select('id,sale_number,order_id,sale_type,total_amount,sold_at').in('order_id', orderIds);
    if (sErr) {
      els.list.innerHTML = stateBox({ title: 'تعذّر تحميل سجلات البيع', text: errorMessage(sErr), error: true });
      return;
    }
    for (const s of sales || []) saleMap.set(s.order_id, s);
  }

  state.orders = rows;
  state.customersById = map;
  state.salesByOrder = saleMap;
  renderList();
  renderPager();
}

function renderList() {
  if (!els.list) return;
  els.count.textContent = state.loading ? '' : `${state.total} طلب`;
  if (state.loading) {
    els.list.innerHTML = stateBox({ title: 'جارٍ تحميل طلبات التجهيز…', spinner: true });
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
        : (state.status === 'all'
          ? 'ستظهر هنا الطلبات بعد تأكيد بيعها من تبويب الطلبات.'
          : `لا توجد طلبات ضمن «${chip.label}».`),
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
            <th scope="col">البيع</th>
            <th scope="col">إجراء</th>
          </tr>
        </thead>
        <tbody>
          ${state.orders.map((o) => {
            const c = state.customersById.get(o.customer_id);
            const sale = state.salesByOrder.get(o.id);
            return `
            <tr data-order-id="${esc(o.id)}">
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
                <strong>${esc(formatMoney(o.approved_amount ?? o.total_amount, ctxRef.getCurrency()))}</strong>
              </td>
              <td data-label="البيع">
                ${sale
                  ? `<div class="order-cell"><strong dir="ltr">${esc(sale.sale_number)}</strong><span class="order-date">${esc(SALE_TYPES[sale.sale_type] || sale.sale_type || '')}</span></div>`
                  : '—'}
              </td>
              <td data-label="إجراء">
                <button class="btn btn-primary btn-sm" type="button" data-ful-action="open" data-id="${esc(o.id)}">عرض وتجهيز</button>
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
      <button class="btn btn-ghost btn-sm" type="button" data-ful-action="prev-page" ${state.page === 0 ? 'disabled' : ''}>السابق</button>
      <button class="btn btn-ghost btn-sm" type="button" data-ful-action="next-page" ${to >= state.total ? 'disabled' : ''}>التالي</button>
    </div>`;
}

async function refreshAll() {
  await Promise.all([loadCounts(), loadOrders()]);
}

/* ============================ نافذة التجهيز ============================ */

function modalEl() { return document.getElementById('fulfillment-modal'); }
function modalBody() { return document.getElementById('fulfillment-modal-body'); }

function showFulAlert(msg) {
  const a = modalBody()?.querySelector('#ful-alert');
  if (!a) { if (msg) toast(msg, 'error'); return; }
  a.textContent = msg || '';
  a.hidden = !msg;
  if (msg) a.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

async function openOrder(orderId) {
  state.detail = null;
  const modal = modalEl();
  if (!modal) return;
  document.getElementById('fulfillment-modal-title').textContent = 'تفاصيل التجهيز';
  modalBody().innerHTML = stateBox({ title: 'جارٍ تحميل تفاصيل الطلب…', spinner: true });
  openModal(modal);
  await loadDetail(orderId);
}

async function loadDetail(orderId) {
  const token = ++state.detailToken;
  try {
    const { data: order, error: oErr } = await supabase.from('orders').select('*').eq('id', orderId).maybeSingle();
    if (token !== state.detailToken) return;
    if (oErr) throw oErr;
    if (!order) {
      modalBody().innerHTML = stateBox({ title: 'الطلب غير موجود', text: 'ربما تم حذفه أو أن الرابط غير صحيح.', error: true });
      return;
    }
    const [itemsRes, custRes, saleRes, contractRes] = await Promise.all([
      supabase.from('order_items').select('*').eq('order_id', orderId).order('product_name_snapshot', { ascending: true }),
      supabase.from('customers').select('id,name,whatsapp_number,address').eq('id', order.customer_id).maybeSingle(),
      supabase.from('sales').select('*').eq('order_id', orderId).maybeSingle(),
      supabase.from('installment_contracts').select('*').eq('order_id', orderId).maybeSingle(),
    ]);
    if (token !== state.detailToken) return;
    if (itemsRes.error) throw itemsRes.error;
    if (custRes.error) throw custRes.error;
    if (saleRes.error) throw saleRes.error;
    if (contractRes.error) throw contractRes.error;
    state.detail = {
      order,
      items: itemsRes.data || [],
      customer: custRes.data || null,
      sale: saleRes.data || null,
      contract: contractRes.data || null,
      busy: false,
    };
    document.getElementById('fulfillment-modal-title').textContent = `تجهيز الطلب ${order.order_number}`;
    renderDetail();
  } catch (err) {
    if (token !== state.detailToken) return;
    modalBody().innerHTML = stateBox({
      title: 'تعذّر تحميل تفاصيل الطلب',
      text: errorMessage(err),
      error: true,
      actionHtml: '<button class="btn btn-primary" type="button" data-ful-action="retry-detail">إعادة المحاولة</button>',
    });
  }
}

function readyMessageHref(d) {
  return waLink(
    d.customer?.whatsapp_number,
    buildOrderReadyMessage({
      storeName: ctxRef.getSettings()?.store_name,
      orderNumber: d.order.order_number,
      customerName: d.customer?.name,
      storeAddress: ctxRef.getSettings()?.store_address || '',
    }),
  );
}

function detailHtml(d) {
  const { order, items, customer, sale, contract } = d;
  const currency = ctxRef.getCurrency();
  const status = order.order_status;
  const step = NEXT_STEP[status] || null;
  const approvedItems = items.filter((it) => Number(it.quantity_approved) > 0);
  const readyHref = status === 'ready' ? readyMessageHref(d) : null;
  const total = approvedItems.reduce((sum, it) => sum + Number(it.line_total || 0), 0);

  return `
    <div id="ful-alert" class="inline-alert" role="alert" hidden></div>

    <div class="order-detail-head">
      <div class="order-detail-title">
        <span class="order-number-lg" dir="ltr">${esc(order.order_number)}</span>
        <div class="badges-inline">
          ${statusBadge(ORDER_STATUS, status)}
          <span class="badge-status st-muted">الدفع: ${esc(PAYMENT_STATUS[order.payment_status] || order.payment_status || '—')}</span>
        </div>
      </div>
      <div class="order-detail-actions">
        <button class="btn btn-ghost btn-sm" type="button" data-ful-action="print">طباعة قائمة التجهيز</button>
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
        <h3>بيانات البيع</h3>
        <dl class="detail-list detail-list-2col">
          <div><dt>رقم البيع</dt><dd dir="ltr">${sale ? esc(sale.sale_number) : '—'}</dd></div>
          <div><dt>نوع البيع</dt><dd>${sale ? esc(SALE_TYPES[sale.sale_type] || sale.sale_type || '—') : '—'}</dd></div>
          <div><dt>تاريخ البيع</dt><dd>${sale?.sold_at ? esc(formatDateTime(sale.sold_at)) : '—'}</dd></div>
          <div><dt>المبلغ</dt><dd>${esc(formatMoney(sale?.total_amount ?? order.approved_amount ?? total, currency))}</dd></div>
          ${contract ? `<div><dt>عقد التقسيط</dt><dd dir="ltr">${esc(contract.contract_number)}</dd></div>
          <div><dt>تاريخ الاستحقاق</dt><dd>${contract.due_date ? esc(formatDate(contract.due_date)) : '—'}</dd></div>` : ''}
          <div><dt>ملاحظات العميل</dt><dd>${order.notes ? esc(order.notes) : '—'}</dd></div>
        </dl>
      </section>
    </div>

    <section class="detail-card">
      <div class="detail-card-head">
        <h3>أصناف الطلب (${approvedItems.length})</h3>
      </div>
      ${approvedItems.length ? `
      <div class="table-wrap">
        <table class="admin-table order-items-table responsive-cards">
          <thead>
            <tr>
              <th scope="col">المنتج</th>
              <th scope="col">الكمية</th>
              <th scope="col">سعر الوحدة</th>
              <th scope="col">الإجمالي</th>
              <th scope="col">حالة البند</th>
            </tr>
          </thead>
          <tbody>
            ${approvedItems.map((it) => `
              <tr>
                <td data-label="المنتج">
                  <div class="product-cell-text">
                    <strong>${esc(it.product_name_snapshot)}</strong>
                    <span class="product-sku" dir="ltr">${esc(it.sku_snapshot)}</span>
                  </div>
                </td>
                <td data-label="الكمية" class="cell-center"><strong>${Number(it.quantity_approved)}</strong></td>
                <td data-label="سعر الوحدة" class="cell-price">${esc(formatMoney(it.unit_price_snapshot, currency))}</td>
                <td data-label="الإجمالي" class="cell-price"><strong>${esc(formatMoney(it.line_total, currency))}</strong></td>
                <td data-label="حالة البند">${statusBadge(ITEM_STATUS, it.item_status)}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>` : '<p class="action-hint">لا توجد أصناف معتمدة في هذا الطلب.</p>'}
      <div class="order-totals">
        <div><span>الإجمالي</span><strong>${esc(formatMoney(total, currency))}</strong></div>
      </div>
    </section>

    <div class="order-actions-card">
      ${step ? `
        <h4 class="action-form-title">الخطوة التالية: ${esc(step.label)}</h4>
        <p class="action-hint">${esc(step.hint)}</p>
        <div class="order-action-row">
          <button class="btn btn-primary" type="button" data-ful-action="next" data-to="${esc(step.to)}">${esc(step.label)}</button>
        </div>` : `
        <h4 class="action-form-title">تم تسليم الطلب</h4>
        <p class="action-hint">اكتملت دورة التجهيز لهذا الطلب. يمكنك دائماً طباعة قائمة التجهيز للرجوع إليها.</p>`}
      ${status === 'ready' ? `
        <div class="order-action-row order-action-row-top">
          ${readyHref
            ? `<a class="btn btn-wa btn-sm" href="${esc(readyHref)}" target="_blank" rel="noopener noreferrer">إرسال إشعار الجاهزية عبر واتساب</a>`
            : '<span class="wa-unavailable">رقم واتساب العميل غير صالح لإرسال إشعار الجاهزية</span>'}
          <span class="action-hint-inline">يفتح واتساب برسالة جاهزة؛ لا يُرسل أي شيء تلقائياً.</span>
        </div>` : ''}
    </div>`;
}

function renderDetail() {
  const d = state.detail;
  if (!d) return;
  modalBody().innerHTML = detailHtml(d);
}

async function handleNextStep(btn) {
  const d = state.detail;
  if (!d || d.busy) return;
  const step = Object.values(NEXT_STEP).find((s) => s.to === btn.dataset.to);
  if (!step) return;
  const res = await confirmDialog({
    title: step.label,
    message: `الطلب ${d.order.order_number}: ${step.hint}`,
    confirmText: step.confirmText,
  });
  if (!res.ok) return;
  d.busy = true;
  showFulAlert('');
  const btns = [...modalBody().querySelectorAll('[data-ful-action]')];
  btns.forEach((b) => { b.disabled = true; });
  setBtnBusy(btn, true, step.busy);
  try {
    const { data, error } = await supabase.rpc('update_fulfillment_status', {
      p_order_id: d.order.id,
      p_new_status: step.to,
    });
    if (error) throw error;
    toast(data?.changed === false ? 'الحالة محدّثة مسبقاً' : step.done, 'ok');
    d.busy = false;
    await refreshAll();
    await loadDetail(d.order.id);
  } catch (err) {
    d.busy = false;
    btns.forEach((b) => { b.disabled = false; });
    setBtnBusy(btn, false);
    showFulAlert(errorMessage(err, 'تعذّر تحديث حالة التجهيز.'));
  }
}

/* ============================ الطباعة ============================ */

function slipHtml(d) {
  const { order, items, customer, sale, contract } = d;
  const currency = ctxRef.getCurrency();
  const settings = ctxRef.getSettings() || {};
  const approvedItems = items.filter((it) => Number(it.quantity_approved) > 0);
  const total = approvedItems.reduce((sum, it) => sum + Number(it.line_total || 0), 0);
  const storeName = settings.store_name || 'المكتبة';
  return `
    <div class="slip" dir="rtl">
      <header class="slip-head">
        <div class="slip-store">
          <h1>${esc(storeName)}</h1>
          <p>قائمة تجهيز طلب</p>
          ${settings.store_address ? `<p class="slip-small">${esc(settings.store_address)}</p>` : ''}
          ${settings.store_whatsapp ? `<p class="slip-small" dir="ltr">${esc(settings.store_whatsapp)}</p>` : ''}
        </div>
        <div class="slip-meta">
          <div><span>رقم الطلب</span><strong dir="ltr">${esc(order.order_number)}</strong></div>
          <div><span>تاريخ الطباعة</span><strong>${esc(formatDateTime(new Date()))}</strong></div>
          <div><span>الحالة</span><strong>${esc(ORDER_STATUS[order.order_status]?.label || order.order_status)}</strong></div>
          ${sale ? `<div><span>رقم البيع</span><strong dir="ltr">${esc(sale.sale_number)}</strong></div>` : ''}
        </div>
      </header>

      <section class="slip-info">
        <div>
          <h2>بيانات العميل</h2>
          <p><strong>الاسم:</strong> ${esc(customer?.name || '—')}</p>
          ${customer?.whatsapp_number ? `<p><strong>واتساب:</strong> <span dir="ltr">${esc(customer.whatsapp_number)}</span></p>` : ''}
          ${customer?.address ? `<p><strong>العنوان:</strong> ${esc(customer.address)}</p>` : ''}
        </div>
        <div>
          <h2>بيانات البيع</h2>
          <p><strong>نوع البيع:</strong> ${sale ? esc(SALE_TYPES[sale.sale_type] || sale.sale_type || '—') : '—'}</p>
          ${contract ? `<p><strong>عقد التقسيط:</strong> <span dir="ltr">${esc(contract.contract_number)}</span></p>` : ''}
          ${contract?.due_date ? `<p><strong>استحقاق العقد:</strong> ${esc(formatDate(contract.due_date))}</p>` : ''}
          ${order.notes ? `<p><strong>ملاحظات العميل:</strong> ${esc(order.notes)}</p>` : ''}
        </div>
      </section>

      <table class="slip-table">
        <thead>
          <tr>
            <th>#</th>
            <th>المنتج</th>
            <th>الكود</th>
            <th>الكمية</th>
            <th>سعر الوحدة</th>
            <th>الإجمالي</th>
          </tr>
        </thead>
        <tbody>
          ${approvedItems.map((it, i) => `
            <tr>
              <td>${i + 1}</td>
              <td>${esc(it.product_name_snapshot)}</td>
              <td dir="ltr">${esc(it.sku_snapshot)}</td>
              <td><strong>${Number(it.quantity_approved)}</strong></td>
              <td>${esc(formatMoney(it.unit_price_snapshot, currency))}</td>
              <td><strong>${esc(formatMoney(it.line_total, currency))}</strong></td>
            </tr>`).join('')}
        </tbody>
      </table>

      <div class="slip-total">
        <span>الإجمالي (${approvedItems.length} صنف)</span>
        <strong>${esc(formatMoney(total, currency))}</strong>
      </div>

      <footer class="slip-foot">
        <div><span>تجهيز بواسطة</span><i></i></div>
        <div><span>توقيع المستلم</span><i></i></div>
      </footer>
    </div>`;
}

function printCurrentDetail() {
  const d = state.detail;
  if (!d) return;
  const area = document.getElementById('print-area');
  if (!area) return;
  area.innerHTML = slipHtml(d);
  document.body.classList.add('printing');
  try { window.print(); } catch { /* تجاهل أخطاء الطباعة */ }
}

function bindGlobalOnce() {
  if (globalBound) return;
  globalBound = true;
  const modal = modalEl();
  if (!modal) return;
  document.getElementById('fulfillment-modal-close')?.addEventListener('click', () => closeModal(modal));
  modal.querySelector('[data-close-fulfillment-modal]')?.addEventListener('click', () => closeModal(modal));
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || isConfirmOpen()) return;
    if (isModalOpen(modal)) closeModal(modal);
  });
  modalBody()?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ful-action]');
    if (!btn || btn.disabled) return;
    const action = btn.dataset.fulAction;
    if (action === 'retry-detail' && state.detail) { loadDetail(state.detail.order.id); return; }
    if (action === 'next') { handleNextStep(btn); return; }
    if (action === 'print') { printCurrentDetail(); }
  });
  window.addEventListener('afterprint', () => {
    document.body.classList.remove('printing');
    const area = document.getElementById('print-area');
    if (area) area.innerHTML = '';
  });
}

/* ============================ التركيب ============================ */

export function mountFulfillment(el, ctx) {
  ctxRef = ctx;
  if (el._fulfillmentApi) {
    el._fulfillmentApi.refresh();
    return;
  }

  el.innerHTML = `
    <div class="card card-flush orders-card">
      <div class="card-head card-head-table orders-head">
        <div>
          <h2>التجهيز والتسليم</h2>
          <p class="card-sub" id="ful-count"></p>
        </div>
        <div class="filter-field filter-search orders-search">
          <label class="sr-only" for="ful-search">بحث في طلبات التجهيز</label>
          <input id="ful-search" type="search" placeholder="ابحث برقم الطلب أو اسم العميل أو رقم واتساب…" autocomplete="off">
        </div>
      </div>
      <div id="ful-chips" class="chips orders-chips" role="group" aria-label="تصفية طلبات التجهيز حسب الحالة"></div>
      <div id="ful-list"></div>
      <div id="ful-pager" class="pager"></div>
    </div>`;

  els = {
    count: el.querySelector('#ful-count'),
    search: el.querySelector('#ful-search'),
    chips: el.querySelector('#ful-chips'),
    list: el.querySelector('#ful-list'),
    pager: el.querySelector('#ful-pager'),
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
    const btn = e.target.closest('[data-ful-action]');
    if (!btn) return;
    if (btn.dataset.fulAction === 'retry') { refreshAll(); return; }
    if (btn.dataset.fulAction === 'open') { openOrder(btn.dataset.id); return; }
  });
  els.pager.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ful-action]');
    if (!btn || btn.disabled) return;
    if (btn.dataset.fulAction === 'prev-page' && state.page > 0) { state.page -= 1; loadOrders(); }
    if (btn.dataset.fulAction === 'next-page') { state.page += 1; loadOrders(); }
  });

  bindGlobalOnce();

  el._fulfillmentApi = { refresh: refreshAll, openOrder };
  refreshAll();
}
