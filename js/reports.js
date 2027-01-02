// =====================================================================
// js/reports.js — التقارير: مبيعات، مقبوضات، مخزون، عملاء، تصدير CSV
// ---------------------------------------------------------------------
// * لا توجد دوال تقارير في قاعدة البيانات؛ تُحسب التقارير في المتصفح من
//   الجداول التي يسمح RLS للمدير بقراءتها (sales / payments / contracts …).
// * الفلترة بالتاريخ (من/إلى) تُطبَّق على: المبيعات (sold_at)، المقبوضات
//   (payment_date)، الطلبات (created_at)، وحركات المخزون (created_at).
// * تصدير CSV: BOM UTF-8 + تهريب الخلايا (csvSafeCell) لمنع CSV Injection.
// =====================================================================

import { supabase, errorMessage } from './supabase.js';
import {
  esc, formatMoney, formatDateTime, formatDate, toast, toLocalDateInput, csvSafeCell,
} from './utils.js';
import {
  downloadTextFile, stateBox, setBtnBusy,
  ORDER_STATUS, TX_TYPES, PAYMENT_ENTRY_TYPES, SALE_TYPES,
  contractDisplayStatus, contractBadge,
} from './admin-ui.js';

const state = {
  from: '',
  to: '',
  loading: false,
  error: null,
  data: null,
  csv: {},
  token: 0,
};

let els = {};
let ctxRef = null;
let boundOnce = false;

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function todayStr() {
  return toLocalDateInput();
}

function monthStartStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

function daysAgoStr(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return toLocalDateInput(d);
}

function isValidDateStr(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(new Date(`${s}T00:00:00`).getTime());
}

/** تاريخ محلي YYYY-MM-DD من قيمة زمنية */
function localDateKey(value) {
  if (!value) return '';
  return toLocalDateInput(new Date(value));
}

/* ============================ جلب البيانات ============================ */

async function fetchIn(table, select, column, ids, orderCol) {
  const unique = [...new Set((ids || []).filter(Boolean))];
  if (!unique.length) return [];
  const out = [];
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    let q = supabase.from(table).select(select).in(column, chunk);
    if (orderCol) q = q.order(orderCol, { ascending: true });
    const { data, error } = await q;
    if (error) throw error;
    out.push(...(data || []));
  }
  return out;
}

async function fetchReportData(from, to) {
  const start = new Date(`${from}T00:00:00`);
  const end = new Date(`${to}T00:00:00`);
  end.setDate(end.getDate() + 1);
  const startIso = start.toISOString();
  const endIso = end.toISOString();
  const startMs = start.getTime();
  const endMs = end.getTime();
  const inRange = (value) => {
    const t = new Date(value).getTime();
    return Number.isFinite(t) && t >= startMs && t < endMs;
  };

  const [salesRes, paysRes, contractsRes, ordersRes, prodsRes, txRes] = await Promise.all([
    supabase.from('sales').select('*').gte('sold_at', startIso).lt('sold_at', endIso).order('sold_at', { ascending: true }),
    supabase.from('payments').select('*').order('payment_date', { ascending: true }),
    supabase.from('installment_contracts').select('*').order('created_at', { ascending: false }),
    supabase.from('orders')
      .select('id,order_number,order_status,payment_status,total_amount,approved_amount,created_at')
      .gte('created_at', startIso).lt('created_at', endIso)
      .order('created_at', { ascending: false }),
    supabase.from('products').select('id,name,sku,stock_quantity,reserved_quantity,is_active'),
    supabase.from('inventory_transactions').select('*').gte('created_at', startIso).lt('created_at', endIso).order('created_at', { ascending: false }),
  ]);
  const firstErr = [salesRes, paysRes, contractsRes, ordersRes, prodsRes, txRes].find((r) => r.error)?.error;
  if (firstErr) throw firstErr;

  const sales = salesRes.data || [];
  const payments = paysRes.data || [];
  const contracts = contractsRes.data || [];
  const rangeOrders = ordersRes.data || [];
  const products = prodsRes.data || [];
  const transactions = txRes.data || [];

  const saleOrderIds = sales.map((s) => s.order_id);
  const rangePayments = payments
    .filter((p) => inRange(p.payment_date))
    .sort((a, b) => new Date(b.payment_date).getTime() - new Date(a.payment_date).getTime());
  // أرقام الطلبات: الطلبات داخل الفترة + الطلبات المرتبطة بالمبيعات
  // والدفعات والعقود والحركات (حتى لو أُنشئ الطلب قبل بداية الفترة)
  const extraOrderIds = [
    ...saleOrderIds,
    ...rangePayments.map((p) => p.order_id),
    ...contracts.map((c) => c.order_id),
    ...transactions.map((t) => t.order_id),
  ].filter((id) => id && !rangeOrders.some((o) => o.id === id));
  const customerIds = contracts.map((c) => c.customer_id).filter(Boolean);

  const [extraOrders, orderItems, customers] = await Promise.all([
    fetchIn('orders', 'id,order_number,order_status,payment_status,total_amount,approved_amount,created_at', 'id', extraOrderIds),
    fetchIn('order_items', '*', 'order_id', saleOrderIds),
    fetchIn('customers', 'id,name,whatsapp_number', 'id', customerIds),
  ]);

  const orderMap = new Map();
  for (const o of [...rangeOrders, ...extraOrders]) orderMap.set(o.id, o);
  const customerMap = new Map(customers.map((c) => [c.id, c]));
  const productMap = new Map(products.map((p) => [p.id, p]));

  // دفعات العقود كلها (لحساب المتبقي الحالي بدقة بغض النظر عن الفترة)
  const contractPayments = new Map();
  for (const p of payments) {
    if (!p.contract_id) continue;
    if (!contractPayments.has(p.contract_id)) contractPayments.set(p.contract_id, []);
    contractPayments.get(p.contract_id).push(p);
  }
  const contractPaid = (id) => round2((contractPayments.get(id) || []).reduce((s, p) => s + Number(p.amount || 0), 0));
  const contractNumberMap = new Map(contracts.map((c) => [c.id, c.contract_number]));

  /* ---------- المبيعات ---------- */
  const totalSales = round2(sales.reduce((s, x) => s + Number(x.total_amount || 0), 0));
  const directSales = round2(sales.filter((s) => s.sale_type === 'direct').reduce((s, x) => s + Number(x.total_amount || 0), 0));
  const installmentSales = round2(sales.filter((s) => s.sale_type === 'installment').reduce((s, x) => s + Number(x.total_amount || 0), 0));

  const dailyMap = new Map();
  const monthlyMap = new Map();
  for (const s of sales) {
    const key = localDateKey(s.sold_at);
    const mk = key.slice(0, 7);
    const amount = Number(s.total_amount || 0);
    const isInst = s.sale_type === 'installment';
    if (!dailyMap.has(key)) dailyMap.set(key, { key, count: 0, direct: 0, installment: 0, total: 0 });
    if (!monthlyMap.has(mk)) monthlyMap.set(mk, { key: mk, count: 0, direct: 0, installment: 0, total: 0 });
    for (const g of [dailyMap.get(key), monthlyMap.get(mk)]) {
      g.count += 1;
      g.total = round2(g.total + amount);
      if (isInst) g.installment = round2(g.installment + amount);
      else g.direct = round2(g.direct + amount);
    }
  }
  const daily = [...dailyMap.values()].sort((a, b) => b.key.localeCompare(a.key));
  const monthly = [...monthlyMap.values()].sort((a, b) => b.key.localeCompare(a.key));

  /* ---------- المقبوضات ---------- */
  const totalReceipts = round2(rangePayments.reduce((s, p) => s + Number(p.amount || 0), 0));
  const methodMap = new Map();
  for (const p of rangePayments) {
    const name = p.payment_method_name || '—';
    if (!methodMap.has(name)) methodMap.set(name, { name, count: 0, gross: 0, reversals: 0, net: 0 });
    const g = methodMap.get(name);
    const amt = Number(p.amount || 0);
    g.count += 1;
    g.net = round2(g.net + amt);
    if (amt < 0) g.reversals = round2(g.reversals + amt);
    else g.gross = round2(g.gross + amt);
  }
  const byMethod = [...methodMap.values()].sort((a, b) => b.net - a.net);

  /* ---------- العقود والمتبقي ---------- */
  const activeContracts = contracts.filter((c) => c.contract_status === 'active');
  const outstanding = round2(activeContracts.reduce((s, c) => s + Math.max(0, Number(c.total_amount || 0) - contractPaid(c.id)), 0));
  let overdueCount = 0;
  const customerBalances = [];
  for (const c of contracts) {
    const paid = contractPaid(c.id);
    const remaining = round2(Number(c.total_amount || 0) - paid);
    const disp = contractDisplayStatus(c, remaining);
    if (disp === 'overdue') overdueCount += 1;
    if (c.contract_status === 'active' && remaining > 0) {
      customerBalances.push({
        contract: c,
        orderNumber: orderMap.get(c.order_id)?.order_number || '—',
        customer: customerMap.get(c.customer_id) || null,
        paid,
        remaining,
        displayStatus: disp,
      });
    }
  }
  customerBalances.sort((a, b) => b.remaining - a.remaining);

  /* ---------- الطلبات ---------- */
  const orderSummaryMap = new Map();
  for (const o of rangeOrders) {
    if (!orderSummaryMap.has(o.order_status)) orderSummaryMap.set(o.order_status, { status: o.order_status, count: 0, total: 0 });
    const g = orderSummaryMap.get(o.order_status);
    g.count += 1;
    g.total = round2(g.total + Number(o.approved_amount ?? o.total_amount ?? 0));
  }
  const orderSummary = [...orderSummaryMap.values()].sort((a, b) => b.count - a.count);
  const countStatus = (st) => rangeOrders.filter((o) => o.order_status === st).length;
  const deliveredCount = countStatus('delivered');
  const cancelledCount = countStatus('cancelled');
  const rejectedCount = countStatus('rejected');

  /* ---------- الأكثر مبيعاً ---------- */
  const topMap = new Map();
  for (const it of orderItems) {
    const key = it.product_id || it.sku_snapshot || it.product_name_snapshot;
    if (!topMap.has(key)) {
      topMap.set(key, { name: it.product_name_snapshot, sku: it.sku_snapshot || '', qty: 0, revenue: 0, orders: new Set() });
    }
    const g = topMap.get(key);
    g.qty += Number(it.quantity_approved || 0);
    g.revenue = round2(g.revenue + Number(it.line_total || 0));
    g.orders.add(it.order_id);
  }
  const topProducts = [...topMap.values()]
    .map((g) => ({ name: g.name, sku: g.sku, qty: g.qty, revenue: g.revenue, ordersCount: g.orders.size }))
    .sort((a, b) => b.qty - a.qty || b.revenue - a.revenue);

  /* ---------- المخزون ---------- */
  const threshold = Number(ctxRef.getSettings()?.low_stock_threshold ?? 5);
  const lowStock = products
    .filter((p) => p.is_active)
    .map((p) => {
      const available = Number(p.stock_quantity || 0) - Number(p.reserved_quantity || 0);
      return { name: p.name, sku: p.sku, stock: Number(p.stock_quantity || 0), reserved: Number(p.reserved_quantity || 0), available };
    })
    .filter((p) => p.available <= threshold)
    .sort((a, b) => a.available - b.available || String(a.name).localeCompare(String(b.name), 'ar'));

  const stockMoves = transactions.map((t) => ({
    id: t.id,
    date: t.created_at,
    productName: productMap.get(t.product_id)?.name || '—',
    sku: productMap.get(t.product_id)?.sku || '',
    type: t.transaction_type,
    quantity: Number(t.quantity || 0),
    stockAfter: t.stock_after,
    reservedAfter: t.reserved_after,
    orderNumber: t.order_id ? (orderMap.get(t.order_id)?.order_number || '—') : '',
    notes: t.notes || '',
  }));

  const paymentsDetail = rangePayments.map((p) => ({
    id: p.id,
    receipt: p.receipt_number,
    date: p.payment_date,
    type: p.entry_type,
    method: p.payment_method_name || '—',
    orderNumber: orderMap.get(p.order_id)?.order_number || '—',
    contractNumber: p.contract_id ? (contractNumberMap.get(p.contract_id) || '—') : '',
    amount: Number(p.amount || 0),
    notes: p.notes || '',
  }));

  return {
    from, to, threshold,
    kpi: {
      totalSales, salesCount: sales.length, directSales, installmentSales,
      totalReceipts, receiptsCount: rangePayments.length,
      outstanding, activeContractsCount: activeContracts.length, overdueCount,
      ordersCount: rangeOrders.length, deliveredCount, cancelledCount, rejectedCount,
    },
    daily, monthly, byMethod, topProducts, lowStock, orderSummary, stockMoves, customerBalances, paymentsDetail,
  };
}

/* ============================ بناء CSV ============================ */

function csvDoc(headers, rows) {
  const lines = [headers.map(csvSafeCell).join(',')];
  for (const r of rows) lines.push(r.map(csvSafeCell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function buildCsvMap(d) {
  const currency = ctxRef.getCurrency();
  const money = (n) => Number(n || 0).toFixed(2);
  return {
    daily: {
      name: `report-daily-sales-${d.from}_${d.to}.csv`,
      content: () => csvDoc(
        ['date', 'sales_count', 'direct_sales', 'installment_sales', 'total_sales', 'currency'],
        d.daily.map((r) => [r.key, r.count, money(r.direct), money(r.installment), money(r.total), currency]),
      ),
    },
    monthly: {
      name: `report-monthly-sales-${d.from}_${d.to}.csv`,
      content: () => csvDoc(
        ['month', 'sales_count', 'direct_sales', 'installment_sales', 'total_sales', 'currency'],
        d.monthly.map((r) => [r.key, r.count, money(r.direct), money(r.installment), money(r.total), currency]),
      ),
    },
    top: {
      name: `report-top-products-${d.from}_${d.to}.csv`,
      content: () => csvDoc(
        ['sku', 'product_name', 'quantity_sold', 'sales_orders', 'revenue', 'currency'],
        d.topProducts.map((r) => [r.sku, r.name, r.qty, r.ordersCount, money(r.revenue), currency]),
      ),
    },
    methods: {
      name: `report-receipts-by-method-${d.from}_${d.to}.csv`,
      content: () => csvDoc(
        ['payment_method', 'transactions_count', 'collected', 'reversals', 'net', 'currency'],
        d.byMethod.map((r) => [r.name, r.count, money(r.gross), money(r.reversals), money(r.net), currency]),
      ),
    },
    lowstock: {
      name: `report-low-stock-${todayStr()}.csv`,
      content: () => csvDoc(
        ['sku', 'product_name', 'stock_quantity', 'reserved_quantity', 'available_quantity', 'threshold', 'status'],
        d.lowStock.map((r) => [r.sku, r.name, r.stock, r.reserved, r.available, d.threshold, r.available <= 0 ? 'out_of_stock' : 'low_stock']),
      ),
    },
    orders: {
      name: `report-orders-summary-${d.from}_${d.to}.csv`,
      content: () => csvDoc(
        ['order_status', 'orders_count', 'total_amount', 'currency'],
        d.orderSummary.map((r) => [r.status, r.count, money(r.total), currency]),
      ),
    },
    stockmoves: {
      name: `report-stock-movements-${d.from}_${d.to}.csv`,
      content: () => csvDoc(
        ['created_at', 'sku', 'product_name', 'transaction_type', 'quantity', 'stock_after', 'reserved_after', 'order_number', 'notes'],
        d.stockMoves.map((r) => [r.date, r.sku, r.productName, r.type, r.quantity, r.stockAfter, r.reservedAfter, r.orderNumber, r.notes]),
      ),
    },
    balances: {
      name: `report-customer-balances-${todayStr()}.csv`,
      content: () => csvDoc(
        ['contract_number', 'order_number', 'customer_name', 'whatsapp_number', 'total_amount', 'paid_amount', 'remaining_amount', 'due_date', 'status', 'currency'],
        d.customerBalances.map((r) => [
          r.contract.contract_number, r.orderNumber, r.customer?.name || '', r.customer?.whatsapp_number || '',
          money(r.contract.total_amount), money(r.paid), money(r.remaining), r.contract.due_date || '', r.displayStatus, currency,
        ]),
      ),
    },
    payments: {
      name: `report-payments-${d.from}_${d.to}.csv`,
      content: () => csvDoc(
        ['receipt_number', 'payment_date', 'entry_type', 'payment_method', 'order_number', 'contract_number', 'amount', 'notes', 'currency'],
        d.paymentsDetail.map((r) => [r.receipt, r.date, r.type, r.method, r.orderNumber, r.contractNumber, money(r.amount), r.notes, currency]),
      ),
    },
  };
}

/* ============================ العرض ============================ */

function emptyRow(cols, text) {
  return `<tr><td colspan="${cols}" class="report-empty">${esc(text)}</td></tr>`;
}

function sectionCard(key, title, sub, bodyHtml, { csv = true, count = '' } = {}) {
  return `
    <section class="card card-flush report-card" data-report-section="${esc(key)}">
      <div class="card-head card-head-table report-card-head">
        <div>
          <h2>${esc(title)} ${count ? `<span class="report-count">${esc(count)}</span>` : ''}</h2>
          ${sub ? `<p class="card-sub">${esc(sub)}</p>` : ''}
        </div>
        ${csv ? `<button class="btn btn-ghost btn-sm" type="button" data-report-csv="${esc(key)}">تصدير CSV</button>` : ''}
      </div>
      ${bodyHtml}
    </section>`;
}

function reportHtml(d) {
  const currency = ctxRef.getCurrency();
  const { kpi } = d;
  const rangeLabel = `${formatDate(`${d.from}T00:00:00`)} — ${formatDate(`${d.to}T00:00:00`)}`;

  const kpiCards = `
    <div class="stats-grid report-stats">
      <div class="stat-card stat-ok">
        <span class="stat-label">إجمالي المبيعات</span>
        <strong class="stat-value stat-value-sm">${esc(formatMoney(kpi.totalSales, currency))}</strong>
        <span class="stat-foot">${kpi.salesCount} عملية بيع خلال الفترة</span>
      </div>
      <div class="stat-card stat-info">
        <span class="stat-label">المقبوضات (صافي)</span>
        <strong class="stat-value stat-value-sm">${esc(formatMoney(kpi.totalReceipts, currency))}</strong>
        <span class="stat-foot">${kpi.receiptsCount} حركة قبض خلال الفترة</span>
      </div>
      <div class="stat-card stat-hold">
        <span class="stat-label">مبيعات مباشرة / تقسيط</span>
        <strong class="stat-value stat-value-sm">${esc(formatMoney(kpi.directSales, currency))}</strong>
        <span class="stat-foot">التقسيط: ${esc(formatMoney(kpi.installmentSales, currency))}</span>
      </div>
      <div class="stat-card ${kpi.overdueCount ? 'stat-fail' : 'stat-warn'}">
        <span class="stat-label">المتبقي على العقود النشطة</span>
        <strong class="stat-value stat-value-sm">${esc(formatMoney(kpi.outstanding, currency))}</strong>
        <span class="stat-foot">${kpi.activeContractsCount} عقد نشط${kpi.overdueCount ? ` • ${kpi.overdueCount} عقد متأخر` : ''}</span>
      </div>
      <div class="stat-card">
        <span class="stat-label">الطلبات في الفترة</span>
        <strong class="stat-value">${kpi.ordersCount}</strong>
        <span class="stat-foot">تم التسليم: ${kpi.deliveredCount} • ملغاة: ${kpi.cancelledCount} • مرفوضة: ${kpi.rejectedCount}</span>
      </div>
    </div>`;

  const dailyBody = `
    <div class="table-wrap">
      <table class="admin-table report-table responsive-cards">
        <thead><tr><th>اليوم</th><th>عدد المبيعات</th><th>مبيعات مباشرة</th><th>مبيعات تقسيط</th><th>إجمالي المبيعات</th></tr></thead>
        <tbody>
          ${d.daily.length ? d.daily.map((r) => `
            <tr>
              <td data-label="اليوم" class="cell-nowrap"><strong dir="ltr">${esc(r.key)}</strong></td>
              <td data-label="عدد المبيعات">${r.count}</td>
              <td data-label="مبيعات مباشرة" class="cell-price">${esc(formatMoney(r.direct, currency))}</td>
              <td data-label="مبيعات تقسيط" class="cell-price">${esc(formatMoney(r.installment, currency))}</td>
              <td data-label="إجمالي المبيعات" class="cell-price"><strong>${esc(formatMoney(r.total, currency))}</strong></td>
            </tr>`).join('') : emptyRow(5, 'لا توجد مبيعات مسجلة خلال الفترة المحددة.')}
        </tbody>
      </table>
    </div>`;

  const monthlyBody = `
    <div class="table-wrap">
      <table class="admin-table report-table responsive-cards">
        <thead><tr><th>الشهر</th><th>عدد المبيعات</th><th>مبيعات مباشرة</th><th>مبيعات تقسيط</th><th>إجمالي المبيعات</th></tr></thead>
        <tbody>
          ${d.monthly.length ? d.monthly.map((r) => `
            <tr>
              <td data-label="الشهر" class="cell-nowrap"><strong dir="ltr">${esc(r.key)}</strong></td>
              <td data-label="عدد المبيعات">${r.count}</td>
              <td data-label="مبيعات مباشرة" class="cell-price">${esc(formatMoney(r.direct, currency))}</td>
              <td data-label="مبيعات تقسيط" class="cell-price">${esc(formatMoney(r.installment, currency))}</td>
              <td data-label="إجمالي المبيعات" class="cell-price"><strong>${esc(formatMoney(r.total, currency))}</strong></td>
            </tr>`).join('') : emptyRow(5, 'لا توجد مبيعات مسجلة خلال الفترة المحددة.')}
        </tbody>
      </table>
    </div>`;

  const topBody = `
    <div class="table-wrap">
      <table class="admin-table report-table responsive-cards">
        <thead><tr><th>#</th><th>المنتج</th><th>الكمية المباعة</th><th>عدد الطلبات</th><th>إيراد المبيعات</th></tr></thead>
        <tbody>
          ${d.topProducts.length ? d.topProducts.map((r, i) => `
            <tr>
              <td data-label="#">${i + 1}</td>
              <td data-label="المنتج">
                <div class="product-cell-text">
                  <strong>${esc(r.name)}</strong>
                  <span class="product-sku" dir="ltr">${esc(r.sku)}</span>
                </div>
              </td>
              <td data-label="الكمية المباعة"><strong>${r.qty}</strong></td>
              <td data-label="عدد الطلبات">${r.ordersCount}</td>
              <td data-label="إيراد المبيعات" class="cell-price"><strong>${esc(formatMoney(r.revenue, currency))}</strong></td>
            </tr>`).join('') : emptyRow(5, 'لا توجد مبيعات خلال الفترة المحددة.')}
        </tbody>
      </table>
    </div>`;

  const methodsBody = `
    <div class="table-wrap">
      <table class="admin-table report-table responsive-cards">
        <thead><tr><th>طريقة الدفع</th><th>عدد الحركات</th><th>المقبوض</th><th>القيود العكسية</th><th>الصافي</th></tr></thead>
        <tbody>
          ${d.byMethod.length ? d.byMethod.map((r) => `
            <tr>
              <td data-label="طريقة الدفع"><strong>${esc(r.name)}</strong></td>
              <td data-label="عدد الحركات">${r.count}</td>
              <td data-label="المقبوض" class="cell-price">${esc(formatMoney(r.gross, currency))}</td>
              <td data-label="القيود العكسية" class="cell-price">${r.reversals ? `<span class="tx-out">${esc(formatMoney(r.reversals, currency))}</span>` : '—'}</td>
              <td data-label="الصافي" class="cell-price"><strong>${esc(formatMoney(r.net, currency))}</strong></td>
            </tr>`).join('') : emptyRow(5, 'لا توجد مقبوضات خلال الفترة المحددة.')}
        </tbody>
      </table>
    </div>`;

  const ordersBody = `
    <div class="table-wrap">
      <table class="admin-table report-table responsive-cards">
        <thead><tr><th>حالة الطلب</th><th>عدد الطلبات</th><th>إجمالي القيمة</th></tr></thead>
        <tbody>
          ${d.orderSummary.length ? d.orderSummary.map((r) => `
            <tr>
              <td data-label="حالة الطلب"><strong>${esc(ORDER_STATUS[r.status]?.label || r.status)}</strong></td>
              <td data-label="عدد الطلبات">${r.count}</td>
              <td data-label="إجمالي القيمة" class="cell-price">${esc(formatMoney(r.total, currency))}</td>
            </tr>`).join('') : emptyRow(3, 'لا توجد طلبات جديدة خلال الفترة المحددة.')}
        </tbody>
      </table>
    </div>`;

  const balancesBody = `
    <div class="table-wrap">
      <table class="admin-table report-table responsive-cards">
        <thead><tr><th>العميل</th><th>العقد</th><th>الطلب</th><th>إجمالي العقد</th><th>المدفوع</th><th>المتبقي</th><th>الاستحقاق</th><th>الحالة</th></tr></thead>
        <tbody>
          ${d.customerBalances.length ? d.customerBalances.map((r) => `
            <tr>
              <td data-label="العميل">
                <div class="order-cell">
                  <strong>${esc(r.customer?.name || '—')}</strong>
                  <span class="order-wa" dir="ltr">${esc(r.customer?.whatsapp_number || '')}</span>
                </div>
              </td>
              <td data-label="العقد"><strong dir="ltr">${esc(r.contract.contract_number)}</strong></td>
              <td data-label="الطلب"><span dir="ltr">${esc(r.orderNumber)}</span></td>
              <td data-label="إجمالي العقد" class="cell-price">${esc(formatMoney(r.contract.total_amount, currency))}</td>
              <td data-label="المدفوع" class="cell-price">${esc(formatMoney(r.paid, currency))}</td>
              <td data-label="المتبقي" class="cell-price"><strong>${esc(formatMoney(r.remaining, currency))}</strong></td>
              <td data-label="الاستحقاق" class="cell-nowrap">${r.contract.due_date ? esc(formatDate(r.contract.due_date)) : '—'}</td>
              <td data-label="الحالة">${contractBadge(r.contract, r.remaining)}</td>
            </tr>`).join('') : emptyRow(8, 'لا توجد أرصدة متبقية على عقود نشطة.')}
        </tbody>
      </table>
    </div>`;

  const paymentsBody = `
    <div class="table-wrap">
      <table class="admin-table report-table responsive-cards">
        <thead><tr><th>الإيصال</th><th>التاريخ</th><th>النوع</th><th>طريقة الدفع</th><th>الطلب / العقد</th><th>المبلغ</th><th>ملاحظات</th></tr></thead>
        <tbody>
          ${d.paymentsDetail.length ? d.paymentsDetail.map((r) => {
            const neg = r.amount < 0;
            return `
            <tr>
              <td data-label="الإيصال"><strong dir="ltr">${esc(r.receipt)}</strong></td>
              <td data-label="التاريخ" class="cell-nowrap">${esc(formatDateTime(r.date))}</td>
              <td data-label="النوع">${esc(PAYMENT_ENTRY_TYPES[r.type] || r.type)}</td>
              <td data-label="طريقة الدفع">${esc(r.method)}</td>
              <td data-label="الطلب / العقد">
                <div class="order-cell">
                  <strong dir="ltr">${esc(r.orderNumber)}</strong>
                  ${r.contractNumber ? `<span class="order-date" dir="ltr">${esc(r.contractNumber)}</span>` : ''}
                </div>
              </td>
              <td data-label="المبلغ" class="cell-price"><strong class="${neg ? 'tx-out' : ''}">${esc(formatMoney(r.amount, currency))}</strong></td>
              <td data-label="ملاحظات" class="cell-notes">${r.notes ? esc(r.notes) : '—'}</td>
            </tr>`;
          }).join('') : emptyRow(7, 'لا توجد مقبوضات خلال الفترة المحددة.')}
        </tbody>
      </table>
    </div>`;

  const stockBody = `
    <div class="table-wrap">
      <table class="admin-table report-table responsive-cards">
        <thead><tr><th>التاريخ</th><th>المنتج</th><th>نوع الحركة</th><th>الكمية</th><th>الرصيد بعدها</th><th>المحجوز بعدها</th><th>الطلب</th><th>ملاحظات</th></tr></thead>
        <tbody>
          ${d.stockMoves.length ? d.stockMoves.slice(0, 200).map((r) => {
            const meta = TX_TYPES[r.type] || { label: r.type, cls: 'st-muted' };
            return `
            <tr>
              <td data-label="التاريخ" class="cell-nowrap">${esc(formatDateTime(r.date))}</td>
              <td data-label="المنتج">
                <div class="product-cell-text">
                  <strong>${esc(r.productName)}</strong>
                  <span class="product-sku" dir="ltr">${esc(r.sku)}</span>
                </div>
              </td>
              <td data-label="نوع الحركة"><span class="badge-status ${esc(meta.cls)}">${esc(meta.label)}</span></td>
              <td data-label="الكمية"><strong>${r.quantity}</strong></td>
              <td data-label="الرصيد بعدها">${r.stockAfter}</td>
              <td data-label="المحجوز بعدها">${r.reservedAfter}</td>
              <td data-label="الطلب">${r.orderNumber ? `<span dir="ltr">${esc(r.orderNumber)}</span>` : '—'}</td>
              <td data-label="ملاحظات" class="cell-notes">${r.notes ? esc(r.notes) : '—'}</td>
            </tr>`;
          }).join('') : emptyRow(8, 'لا توجد حركات مخزون خلال الفترة المحددة.')}
        </tbody>
      </table>
    </div>
    ${d.stockMoves.length > 200 ? `<p class="table-foot-note">يُعرض أحدث 200 حركة فقط (الإجمالي ${d.stockMoves.length} حركة) — تصدير CSV يتضمن كل الحركات.</p>` : ''}`;

  const lowBody = `
    <div class="table-wrap">
      <table class="admin-table report-table responsive-cards">
        <thead><tr><th>المنتج</th><th>الرصيد</th><th>المحجوز</th><th>المتاح</th><th>الحالة</th></tr></thead>
        <tbody>
          ${d.lowStock.length ? d.lowStock.map((r) => `
            <tr>
              <td data-label="المنتج">
                <div class="product-cell-text">
                  <strong>${esc(r.name)}</strong>
                  <span class="product-sku" dir="ltr">${esc(r.sku)}</span>
                </div>
              </td>
              <td data-label="الرصيد">${r.stock}</td>
              <td data-label="المحجوز">${r.reserved}</td>
              <td data-label="المتاح"><span class="stock-pill ${r.available <= 0 ? 'stock-out' : 'stock-low'}"><strong>${r.available}</strong></span></td>
              <td data-label="الحالة">${r.available <= 0 ? '<span class="badge-status st-fail">غير متاح</span>' : '<span class="badge-status st-warn">كمية محدودة</span>'}</td>
            </tr>`).join('') : emptyRow(5, `لا توجد أصناف نشطة متاحها ≤ ${d.threshold}.`)}
        </tbody>
      </table>
    </div>`;

  return `
    <div class="report-range-note">الفترة: <strong>${esc(rangeLabel)}</strong> — المبالغ بعملة ${esc(currency)}. تقارير المخزون وأرصدة العملاء تعكس الوضع الحالي وقت العرض.</div>
    ${kpiCards}
    <div class="report-grid">
      ${sectionCard('daily', 'المبيعات اليومية', 'إجمالي المبيعات لكل يوم داخل الفترة', dailyBody, { count: `${d.daily.length}` })}
      ${sectionCard('monthly', 'المبيعات الشهرية', 'إجمالي المبيعات لكل شهر داخل الفترة', monthlyBody, { count: `${d.monthly.length}` })}
    </div>
    ${sectionCard('top', 'الأكثر مبيعاً', 'المنتجات حسب الكمية المباعة في عمليات البيع خلال الفترة', topBody, { count: `${d.topProducts.length}` })}
    ${sectionCard('methods', 'المقبوضات حسب طريقة الدفع', 'صافي المقبوضات (المقبوض − القيود العكسية) خلال الفترة', methodsBody, { count: `${d.byMethod.length}` })}
    <div class="report-grid">
      ${sectionCard('orders', 'ملخص الطلبات', 'الطلبات المُنشأة خلال الفترة حسب الحالة', ordersBody, { count: `${d.orderSummary.length}` })}
      ${sectionCard('lowstock', 'المخزون المنخفض', `أصناف نشطة متاحها ≤ ${d.threshold} (الوضع الحالي)`, lowBody, { count: `${d.lowStock.length}` })}
    </div>
    ${sectionCard('balances', 'أرصدة العملاء (عقود التقسيط)', 'العقود النشطة التي لديها رصيد متبقٍ (الوضع الحالي)', balancesBody, { count: `${d.customerBalances.length}` })}
    ${sectionCard('payments', 'سجل المقبوضات', 'كل الدفعات والقيود العكسية خلال الفترة', paymentsBody, { count: `${d.paymentsDetail.length}` })}
    ${sectionCard('stockmoves', 'حركات المخزون', 'حركات الحجز والتحرير والبيع والتسويات خلال الفترة', stockBody, { count: `${d.stockMoves.length}` })}
  `;
}

function render() {
  if (!els.body) return;
  if (state.loading) {
    els.body.innerHTML = stateBox({ title: 'جارٍ إعداد التقرير…', spinner: true });
    return;
  }
  if (state.error) {
    els.body.innerHTML = stateBox({
      title: 'تعذّر إعداد التقرير',
      text: errorMessage(state.error),
      error: true,
      actionHtml: '<button class="btn btn-primary" type="button" data-report-action="apply">إعادة المحاولة</button>',
    });
    return;
  }
  if (!state.data) {
    els.body.innerHTML = stateBox({ title: 'اختر الفترة الزمنية ثم اضغط «عرض التقرير»', text: 'يمكنك استخدام الأزرار السريعة: اليوم، هذا الشهر، آخر 30 يوماً.' });
    return;
  }
  els.body.innerHTML = reportHtml(state.data);
}

/* ============================ التحميل ============================ */

async function loadReport({ silent = false } = {}) {
  const from = els.from?.value || '';
  const to = els.to?.value || '';
  if (!isValidDateStr(from) || !isValidDateStr(to)) {
    toast('يرجى تحديد تاريخ بداية وتاريخ نهاية صحيحين.', 'error');
    return;
  }
  if (from > to) {
    toast('تاريخ البداية يجب أن يكون قبل تاريخ النهاية أو مساوياً له.', 'error');
    els.from?.focus();
    return;
  }
  state.from = from;
  state.to = to;
  const token = ++state.token;
  state.loading = true;
  state.error = null;
  render();
  try {
    const data = await fetchReportData(from, to);
    if (token !== state.token) return;
    state.data = data;
    state.csv = buildCsvMap(data);
  } catch (err) {
    if (token !== state.token) return;
    state.error = err;
    state.data = null;
  } finally {
    if (token === state.token) {
      state.loading = false;
      render();
      if (!state.error && !silent) toast('تم تحديث التقرير', 'ok');
    }
  }
}

function applyQuickRange(kind) {
  if (kind === 'today') {
    els.from.value = todayStr();
    els.to.value = todayStr();
  } else if (kind === 'month') {
    els.from.value = monthStartStr();
    els.to.value = todayStr();
  } else if (kind === '30') {
    els.from.value = daysAgoStr(29);
    els.to.value = todayStr();
  }
  loadReport({ silent: true });
}

function exportCsv(key) {
  const entry = state.csv?.[key];
  if (!entry) { toast('لا توجد بيانات للتصدير.', 'error'); return; }
  downloadTextFile(entry.name, entry.content());
  toast('تم تصدير الملف بصيغة CSV', 'ok');
}

/* ============================ التركيب ============================ */

export function mountReports(el, ctx) {
  ctxRef = ctx;
  if (el._reportsApi) {
    el._reportsApi.refresh();
    return;
  }

  if (!state.from) {
    state.from = monthStartStr();
    state.to = todayStr();
  }

  el.innerHTML = `
    <div class="card report-toolbar-card">
      <div class="page-toolbar page-toolbar-slim report-toolbar">
        <div class="toolbar-filters report-range">
          <div class="filter-field">
            <label for="report-from">من تاريخ</label>
            <input id="report-from" type="date" value="${esc(state.from)}" max="${esc(todayStr())}">
          </div>
          <div class="filter-field">
            <label for="report-to">إلى تاريخ</label>
            <input id="report-to" type="date" value="${esc(state.to)}" max="${esc(todayStr())}">
          </div>
          <button class="btn btn-primary" type="button" data-report-action="apply">عرض التقرير</button>
        </div>
        <div class="toolbar-actions report-quick">
          <span class="action-hint-inline">فترات سريعة:</span>
          <button class="btn btn-ghost btn-sm" type="button" data-report-range="today">اليوم</button>
          <button class="btn btn-ghost btn-sm" type="button" data-report-range="month">هذا الشهر</button>
          <button class="btn btn-ghost btn-sm" type="button" data-report-range="30">آخر 30 يوماً</button>
        </div>
      </div>
    </div>
    <div id="report-body" class="report-body"></div>`;

  els = {
    from: el.querySelector('#report-from'),
    to: el.querySelector('#report-to'),
    body: el.querySelector('#report-body'),
  };

  if (!boundOnce) {
    boundOnce = true;
    const root = el;
    root.addEventListener('click', (e) => {
      const quick = e.target.closest('[data-report-range]');
      if (quick) { applyQuickRange(quick.dataset.reportRange); return; }
      const applyBtn = e.target.closest('[data-report-action="apply"]');
      if (applyBtn) {
        setBtnBusy(applyBtn, true, 'جارٍ إعداد التقرير…');
        loadReport().finally(() => setBtnBusy(applyBtn, false));
        return;
      }
      const csvBtn = e.target.closest('[data-report-csv]');
      if (csvBtn) { exportCsv(csvBtn.dataset.reportCsv); }
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.matches('#report-from, #report-to')) {
        e.preventDefault();
        loadReport();
      }
    });
  }

  el._reportsApi = { refresh: () => loadReport({ silent: true }) };
  loadReport({ silent: true });
}
