// =====================================================================
// js/settings.js — الإعدادات وطرق الدفع والتصنيفات (لوحة التحكم)
// ---------------------------------------------------------------------
// * settings / payment_methods / categories: كتابة مباشرة عبر RLS للمدير
//   (مع Triggers تدقيق تلقائية في قاعدة البيانات).
// =====================================================================

import { supabase, errorMessage } from './supabase.js';
import { esc, toast } from './utils.js';
import { normalizeWhatsApp } from './whatsapp.js';
import { confirmDialog, setBtnBusy, stateBox } from './admin-ui.js';

const CURRENCIES = [
  ['EGP', 'جنيه مصري (EGP)'],
  ['SAR', 'ريال سعودي (SAR)'],
  ['AED', 'درهم إماراتي (AED)'],
  ['KWD', 'دينار كويتي (KWD)'],
  ['QAR', 'ريال قطري (QAR)'],
  ['BHD', 'دينار بحريني (BHD)'],
  ['OMR', 'ريال عماني (OMR)'],
  ['JOD', 'دينار أردني (JOD)'],
  ['USD', 'دولار أمريكي (USD)'],
  ['EUR', 'يورو (EUR)'],
];

function friendlyError(err, fallback) {
  const msg = String(err?.message || '');
  if (err?.code === '23505' || /duplicate key|unique/i.test(msg)) return 'يوجد عنصر بنفس الاسم بالفعل.';
  if (/row-level security|permission denied/i.test(msg)) return 'ليس لديك صلاحية لهذا الإجراء.';
  return errorMessage(err, fallback);
}

/* ============================ الإعدادات ============================ */

export function mountSettings(el, ctx) {
  if (!ctx.getSettings()) {
    el.innerHTML = stateBox({ title: 'جارٍ تحميل الإعدادات…', spinner: true });
    ctx.loadSettings().then((s) => {
      if (!s) {
        el.innerHTML = stateBox({ title: 'تعذّر تحميل الإعدادات', text: 'أعد تحميل الصفحة أو اضغط «تحديث».', error: true });
        return;
      }
      renderSettings(el, ctx);
    });
    return;
  }
  renderSettings(el, ctx);
}

function renderSettings(el, ctx) {
  let saving = false;

  function fillForm(s) {
    const f = el.querySelector('#settings-form');
    f.store_name.value = s?.store_name || '';
    f.store_whatsapp.value = s?.store_whatsapp || '';
    f.store_address.value = s?.store_address || '';
    f.currency.value = s?.currency || 'EGP';
    f.reservation_hold_hours.value = s?.reservation_hold_hours ?? 24;
    f.low_stock_threshold.value = s?.low_stock_threshold ?? 5;
  }

  function render() {
    const s = ctx.getSettings();
    el.innerHTML = `
      <div class="card">
        <div class="card-head">
          <div>
            <h2>إعدادات المتجر</h2>
            <p class="card-sub">تظهر هذه البيانات في واجهة المتجر وفي رسائل الطلبات.</p>
          </div>
        </div>
        <form id="settings-form" class="form-grid" novalidate>
          <div class="field">
            <label for="set-store-name">اسم المكتب / المتجر <span class="req">*</span></label>
            <input id="set-store-name" name="store_name" type="text" maxlength="150" required>
            <small class="field-hint">يظهر في الهيدر والفوتر ورسائل واتساب (حتى 150 حرفاً).</small>
          </div>
          <div class="field">
            <label for="set-wa">رقم واتساب المكتب</label>
            <input id="set-wa" name="store_whatsapp" type="tel" dir="ltr" inputmode="tel" maxlength="20" placeholder="01000000000 أو 201000000000">
            <small class="field-hint">يُستخدم في أزرار «مراسلة المكتب» و«إرسال تفاصيل الطلب». يقبل الصيغة المحلية 01xxxxxxxxx أو الدولية. اتركه فارغاً لإخفاء أزرار واتساب في المتجر.</small>
          </div>
          <div class="field">
            <label for="set-currency">العملة <span class="req">*</span></label>
            <select id="set-currency" name="currency">
              ${CURRENCIES.map(([code, label]) => `<option value="${code}">${esc(label)}</option>`).join('')}
            </select>
            <small class="field-hint">تُستخدم في عرض جميع الأسعار والإجماليات.</small>
          </div>
          <div class="field">
            <label for="set-hold">مدة حجز المخزون بعد الاعتماد (بالساعات) <span class="req">*</span></label>
            <input id="set-hold" name="reservation_hold_hours" type="number" min="1" max="720" step="1" required>
            <small class="field-hint">من 1 إلى 720 ساعة (الافتراضي 24). بعد انتهائها يُحرَّر الحجز تلقائياً عند تحديث اللوحة.</small>
          </div>
          <div class="field">
            <label for="set-low">حد «كمية محدودة» في المتجر <span class="req">*</span></label>
            <input id="set-low" name="low_stock_threshold" type="number" min="0" step="1" required>
            <small class="field-hint">إذا كان المتاح أقل من أو يساوي هذا الرقم يظهر المنتج بحالة «كمية محدودة».</small>
          </div>
          <div class="field field-full">
            <label for="set-address">عنوان المكتب (اختياري)</label>
            <textarea id="set-address" name="store_address" rows="2" maxlength="300"></textarea>
            <small class="field-hint">يظهر في صفحة المتجر (حتى 300 حرف).</small>
          </div>
          <div id="settings-alert" class="inline-alert field-full" role="alert" hidden></div>
          <div class="form-actions field-full">
            <button id="settings-save" class="btn btn-primary" type="submit">حفظ الإعدادات</button>
          </div>
        </form>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2>طرق الدفع</h2>
            <p class="card-sub">تظهر للعميل في نموذج الطلب مع تعليمات الدفع الخاصة بكل طريقة.</p>
          </div>
        </div>
        <form id="pm-add-form" class="inline-form" novalidate>
          <div class="field">
            <label for="pm-new-name">اسم الطريقة <span class="req">*</span></label>
            <input id="pm-new-name" name="name" type="text" maxlength="80" placeholder="مثال: الدفع عند الاستلام" required>
          </div>
          <div class="field">
            <label for="pm-new-sort">الترتيب</label>
            <input id="pm-new-sort" name="sort_order" type="number" step="1" value="0">
          </div>
          <div class="field field-grow">
            <label for="pm-new-instructions">تعليمات الدفع (اختياري)</label>
            <input id="pm-new-instructions" name="instructions" type="text" maxlength="1000" placeholder="تعليمات تظهر للعميل عند اختيار الطريقة">
          </div>
          <button id="pm-add-btn" class="btn btn-primary" type="submit">إضافة طريقة</button>
        </form>
        <div id="pm-list" class="admin-list"></div>
      </div>`;

    fillForm(s);

    const form = el.querySelector('#settings-form');
    const alertBox = el.querySelector('#settings-alert');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (saving) return;
      alertBox.hidden = true;

      const storeName = form.store_name.value.trim();
      const waRaw = form.store_whatsapp.value.trim();
      const currency = form.currency.value.toUpperCase();
      const hours = Number(form.reservation_hold_hours.value);
      const low = Number(form.low_stock_threshold.value);
      const address = form.store_address.value.trim();

      const fail = (msg, field) => {
        alertBox.textContent = msg;
        alertBox.hidden = false;
        if (field) form[field].focus();
      };
      if (storeName.length < 1 || storeName.length > 150) return fail('اسم المكتب مطلوب (من 1 إلى 150 حرفاً).', 'store_name');
      let wa = '';
      if (waRaw) {
        wa = normalizeWhatsApp(waRaw) || '';
        if (!wa) return fail('رقم واتساب المكتب غير صالح. استخدم صيغة مثل 01000000000 أو 201000000000.', 'store_whatsapp');
      }
      if (!Number.isInteger(hours) || hours < 1 || hours > 720) return fail('مدة الحجز يجب أن تكون رقماً صحيحاً بين 1 و720 ساعة.', 'reservation_hold_hours');
      if (!Number.isInteger(low) || low < 0) return fail('حد «كمية محدودة» يجب أن يكون رقماً صحيحاً غير سالب.', 'low_stock_threshold');
      if (address.length > 300) return fail('العنوان طويل جداً (الحد 300 حرف).', 'store_address');

      const btn = el.querySelector('#settings-save');
      saving = true;
      setBtnBusy(btn, true, 'جارٍ الحفظ…');
      try {
        const { data, error } = await supabase
          .from('settings')
          .update({
            store_name: storeName,
            store_whatsapp: wa,
            store_address: address || null,
            currency,
            reservation_hold_hours: hours,
            low_stock_threshold: low,
          })
          .eq('id', 1)
          .select('*')
          .single();
        if (error) throw error;
        await ctx.loadSettings(data);
        fillForm(ctx.getSettings());
        toast('تم حفظ الإعدادات بنجاح', 'ok');
      } catch (err) {
        alertBox.textContent = `تعذّر حفظ الإعدادات: ${friendlyError(err)}`;
        alertBox.hidden = false;
      } finally {
        saving = false;
        setBtnBusy(btn, false);
      }
    });

    // طرق الدفع
    const pmList = el.querySelector('#pm-list');
    const pmForm = el.querySelector('#pm-add-form');
    const pmAddBtn = el.querySelector('#pm-add-btn');
    let methods = [];
    let editingId = null;

    async function loadMethods() {
      pmList.innerHTML = stateBox({ title: 'جارٍ تحميل طرق الدفع…', spinner: true });
      const { data, error } = await supabase
        .from('payment_methods')
        .select('id,name,instructions,sort_order,is_active')
        .order('sort_order', { ascending: true })
        .order('name', { ascending: true });
      if (error) {
        pmList.innerHTML = stateBox({ title: 'تعذّر تحميل طرق الدفع', text: errorMessage(error), error: true });
        return;
      }
      methods = data || [];
      renderMethods();
    }

    function renderMethods() {
      if (!methods.length) {
        pmList.innerHTML = stateBox({ title: 'لا توجد طرق دفع بعد', text: 'أضف طريقة دفع واحدة على الأقل حتى يتمكن العملاء من إرسال الطلبات.' });
        return;
      }
      pmList.innerHTML = methods.map((m) => {
        if (editingId === m.id) {
          return `
            <div class="admin-list-row editing" data-id="${esc(m.id)}">
              <div class="inline-form inline-form-wrap">
                <div class="field">
                  <label>الاسم <span class="req">*</span></label>
                  <input type="text" data-edit="name" maxlength="80" value="${esc(m.name)}">
                </div>
                <div class="field">
                  <label>الترتيب</label>
                  <input type="number" data-edit="sort_order" step="1" value="${esc(m.sort_order)}">
                </div>
                <div class="field field-grow">
                  <label>تعليمات الدفع</label>
                  <input type="text" data-edit="instructions" maxlength="1000" value="${esc(m.instructions || '')}">
                </div>
              </div>
              <div class="row-actions">
                <button class="btn btn-primary btn-sm" type="button" data-action="pm-save">حفظ</button>
                <button class="btn btn-ghost btn-sm" type="button" data-action="pm-cancel">إلغاء</button>
              </div>
            </div>`;
        }
        return `
          <div class="admin-list-row${m.is_active ? '' : ' is-inactive'}" data-id="${esc(m.id)}">
            <div class="admin-list-main">
              <div class="admin-list-title">
                ${esc(m.name)}
                ${m.is_active
                  ? '<span class="badge-status st-ok">نشط</span>'
                  : '<span class="badge-status st-muted">معطّل</span>'}
              </div>
              <div class="admin-list-sub">${m.instructions ? esc(m.instructions) : 'بدون تعليمات'}</div>
            </div>
            <div class="row-actions">
              <span class="order-tag">ترتيب: ${esc(m.sort_order)}</span>
              <button class="btn btn-ghost btn-sm" type="button" data-action="pm-edit">تعديل</button>
              <button class="btn btn-ghost btn-sm" type="button" data-action="pm-toggle">${m.is_active ? 'تعطيل' : 'تفعيل'}</button>
              <button class="btn btn-ghost btn-sm btn-danger-ghost" type="button" data-action="pm-delete">حذف</button>
            </div>
          </div>`;
      }).join('');
    }

    pmForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = pmForm.name.value.trim();
      const sort = Number(pmForm.sort_order.value || 0);
      const instructions = pmForm.instructions.value.trim();
      if (name.length < 1 || name.length > 80) {
        toast('اسم طريقة الدفع مطلوب (حتى 80 حرفاً).', 'error');
        pmForm.name.focus();
        return;
      }
      if (!Number.isInteger(sort)) {
        toast('ترتيب طريقة الدفع يجب أن يكون رقماً صحيحاً.', 'error');
        return;
      }
      setBtnBusy(pmAddBtn, true, 'جارٍ الإضافة…');
      try {
        const { error } = await supabase.from('payment_methods').insert({ name, sort_order: sort, instructions: instructions || null });
        if (error) throw error;
        pmForm.reset();
        pmForm.sort_order.value = '0';
        toast('تمت إضافة طريقة الدفع', 'ok');
        await loadMethods();
      } catch (err) {
        toast(`تعذّر إضافة طريقة الدفع: ${friendlyError(err)}`, 'error');
      } finally {
        setBtnBusy(pmAddBtn, false);
      }
    });

    pmList.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      const row = e.target.closest('[data-id]');
      if (!btn || !row) return;
      const id = row.dataset.id;
      const method = methods.find((m) => m.id === id);
      if (!method) return;
      const action = btn.dataset.action;

      if (action === 'pm-edit') {
        editingId = id;
        renderMethods();
        pmList.querySelector('.admin-list-row.editing [data-edit="name"]')?.focus();
        return;
      }
      if (action === 'pm-cancel') {
        editingId = null;
        renderMethods();
        return;
      }
      if (action === 'pm-save') {
        const name = row.querySelector('[data-edit="name"]').value.trim();
        const sort = Number(row.querySelector('[data-edit="sort_order"]').value || 0);
        const instructions = row.querySelector('[data-edit="instructions"]').value.trim();
        if (name.length < 1 || name.length > 80) return toast('اسم طريقة الدفع مطلوب (حتى 80 حرفاً).', 'error');
        if (!Number.isInteger(sort)) return toast('الترتيب يجب أن يكون رقماً صحيحاً.', 'error');
        setBtnBusy(btn, true, 'جارٍ الحفظ…');
        try {
          const { error } = await supabase.from('payment_methods')
            .update({ name, sort_order: sort, instructions: instructions || null }).eq('id', id);
          if (error) throw error;
          editingId = null;
          toast('تم تحديث طريقة الدفع', 'ok');
          await loadMethods();
        } catch (err) {
          setBtnBusy(btn, false);
          toast(`تعذّر التحديث: ${friendlyError(err)}`, 'error');
        }
        return;
      }
      if (action === 'pm-toggle') {
        setBtnBusy(btn, true);
        try {
          const { error } = await supabase.from('payment_methods').update({ is_active: !method.is_active }).eq('id', id);
          if (error) throw error;
          toast(method.is_active ? 'تم تعطيل طريقة الدفع' : 'تم تفعيل طريقة الدفع', 'ok');
          await loadMethods();
        } catch (err) {
          setBtnBusy(btn, false);
          toast(`تعذّر التحديث: ${friendlyError(err)}`, 'error');
        }
        return;
      }
      if (action === 'pm-delete') {
        const res = await confirmDialog({
          title: 'حذف طريقة الدفع',
          message: `سيتم حذف «${method.name}» نهائياً. الطلبات السابقة تحتفظ باسم الطريقة كما هو.`,
          confirmText: 'حذف',
          danger: true,
        });
        if (!res.ok) return;
        try {
          const { error } = await supabase.from('payment_methods').delete().eq('id', id);
          if (error) throw error;
          toast('تم حذف طريقة الدفع', 'ok');
          await loadMethods();
        } catch (err) {
          toast(`تعذّر الحذف: ${friendlyError(err)}`, 'error');
        }
      }
    });

  loadMethods();
  }

  render();
}

/* ============================ التصنيفات ============================ */

export function mountCategories(el, ctx) {
  let categories = [];
  let editingId = null;

  function render() {
    el.innerHTML = `
      <div class="card">
        <div class="card-head">
          <div>
            <h2>إضافة تصنيف</h2>
            <p class="card-sub">التصنيفات النشطة تظهر كأزرار تصفية في المتجر. التصنيفات المعطّلة لا تظهر للعملاء.</p>
          </div>
        </div>
        <form id="cat-add-form" class="inline-form" novalidate>
          <div class="field field-grow">
            <label for="cat-new-name">اسم التصنيف <span class="req">*</span></label>
            <input id="cat-new-name" name="name" type="text" maxlength="100" placeholder="مثال: أدوات كتابية" required>
          </div>
          <div class="field">
            <label for="cat-new-sort">الترتيب</label>
            <input id="cat-new-sort" name="sort_order" type="number" step="1" value="0">
          </div>
          <button id="cat-add-btn" class="btn btn-primary" type="submit">إضافة تصنيف</button>
        </form>
      </div>
      <div class="card">
        <div class="card-head">
          <div>
            <h2>التصنيفات الحالية</h2>
            <p class="card-sub" id="cat-count"></p>
          </div>
        </div>
        <div id="cat-list" class="admin-list"></div>
      </div>`;

    const form = el.querySelector('#cat-add-form');
    const addBtn = el.querySelector('#cat-add-btn');
    const list = el.querySelector('#cat-list');

    async function load() {
      list.innerHTML = stateBox({ title: 'جارٍ تحميل التصنيفات…', spinner: true });
      const { data, error } = await supabase
        .from('categories')
        .select('id,name,sort_order,is_active')
        .order('sort_order', { ascending: true })
        .order('name', { ascending: true });
      if (error) {
        list.innerHTML = stateBox({ title: 'تعذّر تحميل التصنيفات', text: errorMessage(error), error: true });
        return;
      }
      categories = data || [];
      renderList();
    }

    function renderList() {
      el.querySelector('#cat-count').textContent = categories.length
        ? `${categories.length} تصنيف — نشط: ${categories.filter((c) => c.is_active).length}`
        : '';
      if (!categories.length) {
        list.innerHTML = stateBox({ title: 'لا توجد تصنيفات بعد', text: 'أضف أول تصنيف من النموذج أعلاه، أو أنشئ تصنيفاً تلقائياً عند استيراد المنتجات من CSV.' });
        return;
      }
      list.innerHTML = categories.map((c) => {
        if (editingId === c.id) {
          return `
            <div class="admin-list-row editing" data-id="${esc(c.id)}">
              <div class="inline-form inline-form-wrap">
                <div class="field field-grow">
                  <label>الاسم <span class="req">*</span></label>
                  <input type="text" data-edit="name" maxlength="100" value="${esc(c.name)}">
                </div>
                <div class="field">
                  <label>الترتيب</label>
                  <input type="number" data-edit="sort_order" step="1" value="${esc(c.sort_order)}">
                </div>
              </div>
              <div class="row-actions">
                <button class="btn btn-primary btn-sm" type="button" data-action="cat-save">حفظ</button>
                <button class="btn btn-ghost btn-sm" type="button" data-action="cat-cancel">إلغاء</button>
              </div>
            </div>`;
        }
        return `
          <div class="admin-list-row${c.is_active ? '' : ' is-inactive'}" data-id="${esc(c.id)}">
            <div class="admin-list-main">
              <div class="admin-list-title">
                ${esc(c.name)}
                ${c.is_active ? '<span class="badge-status st-ok">نشط</span>' : '<span class="badge-status st-muted">معطّل</span>'}
              </div>
            </div>
            <div class="row-actions">
              <span class="order-tag">ترتيب: ${esc(c.sort_order)}</span>
              <button class="btn btn-ghost btn-sm" type="button" data-action="cat-edit">تعديل</button>
              <button class="btn btn-ghost btn-sm" type="button" data-action="cat-toggle">${c.is_active ? 'تعطيل' : 'تفعيل'}</button>
              <button class="btn btn-ghost btn-sm btn-danger-ghost" type="button" data-action="cat-delete">حذف</button>
            </div>
          </div>`;
      }).join('');
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = form.name.value.trim();
      const sort = Number(form.sort_order.value || 0);
      if (name.length < 1 || name.length > 100) {
        toast('اسم التصنيف مطلوب (من 1 إلى 100 حرف).', 'error');
        form.name.focus();
        return;
      }
      if (!Number.isInteger(sort)) return toast('الترتيب يجب أن يكون رقماً صحيحاً.', 'error');
      setBtnBusy(addBtn, true, 'جارٍ الإضافة…');
      try {
        const { error } = await supabase.from('categories').insert({ name, sort_order: sort });
        if (error) throw error;
        form.reset();
        form.sort_order.value = '0';
        toast('تمت إضافة التصنيف', 'ok');
        await load();
      } catch (err) {
        toast(`تعذّر إضافة التصنيف: ${friendlyError(err)}`, 'error');
      } finally {
        setBtnBusy(addBtn, false);
      }
    });

    list.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      const row = e.target.closest('[data-id]');
      if (!btn || !row) return;
      const id = row.dataset.id;
      const cat = categories.find((c) => c.id === id);
      if (!cat) return;
      const action = btn.dataset.action;

      if (action === 'cat-edit') {
        editingId = id;
        renderList();
        list.querySelector('.admin-list-row.editing [data-edit="name"]')?.focus();
        return;
      }
      if (action === 'cat-cancel') {
        editingId = null;
        renderList();
        return;
      }
      if (action === 'cat-save') {
        const name = row.querySelector('[data-edit="name"]').value.trim();
        const sort = Number(row.querySelector('[data-edit="sort_order"]').value || 0);
        if (name.length < 1 || name.length > 100) return toast('اسم التصنيف مطلوب (من 1 إلى 100 حرف).', 'error');
        if (!Number.isInteger(sort)) return toast('الترتيب يجب أن يكون رقماً صحيحاً.', 'error');
        setBtnBusy(btn, true, 'جارٍ الحفظ…');
        try {
          const { error } = await supabase.from('categories').update({ name, sort_order: sort }).eq('id', id);
          if (error) throw error;
          editingId = null;
          toast('تم تحديث التصنيف', 'ok');
          await load();
        } catch (err) {
          setBtnBusy(btn, false);
          toast(`تعذّر التحديث: ${friendlyError(err)}`, 'error');
        }
        return;
      }
      if (action === 'cat-toggle') {
        setBtnBusy(btn, true);
        try {
          const { error } = await supabase.from('categories').update({ is_active: !cat.is_active }).eq('id', id);
          if (error) throw error;
          toast(cat.is_active ? 'تم تعطيل التصنيف' : 'تم تفعيل التصنيف', 'ok');
          await load();
        } catch (err) {
          setBtnBusy(btn, false);
          toast(`تعذّر التحديث: ${friendlyError(err)}`, 'error');
        }
        return;
      }
      if (action === 'cat-delete') {
        const res = await confirmDialog({
          title: 'حذف التصنيف',
          message: `سيتم حذف تصنيف «${cat.name}». المنتجات المرتبطة به لن تُحذف، لكنها ستصبح بدون تصنيف.`,
          confirmText: 'حذف',
          danger: true,
        });
        if (!res.ok) return;
        try {
          const { error } = await supabase.from('categories').delete().eq('id', id);
          if (error) throw error;
          toast('تم حذف التصنيف', 'ok');
          await load();
        } catch (err) {
          toast(`تعذّر الحذف: ${friendlyError(err)}`, 'error');
        }
      }
    });

    load();
  }

  render();
}
