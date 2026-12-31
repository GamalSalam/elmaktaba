// =====================================================================
// js/products.js — إدارة المنتجات (إضافة/تعديل/تعطيل/صور/CSV)
// ---------------------------------------------------------------------
// * كل الكتابة على جدول products تتم عبر RPC:
//   create_product / update_product / import_products.
// * الصور تُرفع إلى Storage (bucket: product-images) بمسار
//   products/<product_id>/<uuid>.<ext> ولا تُخزَّن Base64 في القاعدة.
// =====================================================================

import { supabase, errorMessage } from './supabase.js';
import {
  esc, formatMoney, toast, uuid, csvSafeCell,
} from './utils.js';
import {
  PLACEHOLDER_IMG, productImageUrl, confirmDialog, openModal, closeModal,
  isModalOpen, isConfirmOpen, setBtnBusy, stateBox, downloadTextFile,
} from './admin-ui.js';

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const IMAGE_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

const state = {
  products: [],
  categories: [],
  search: '',
  category: 'all',
  status: 'all',
  loading: false,
};

let els = {};
let ctxRef = null;
let modalBound = false;
let modalState = null; // { mode, productId, existingImage, imgFile, removeImage, previewUrl }

function friendlyError(err, fallback) {
  return errorMessage(err, fallback);
}

function categoryName(id) {
  return state.categories.find((c) => c.id === id)?.name || 'بدون تصنيف';
}

function availableOf(p) {
  return Number(p.stock_quantity || 0) - Number(p.reserved_quantity || 0);
}

/* ============================ التحميل والعرض ============================ */

async function loadProducts() {
  state.loading = true;
  renderTable();
  const [prodRes, catRes] = await Promise.all([
    supabase.from('products')
      .select('id,sku,name,description,category_id,image_path,sale_price,stock_quantity,reserved_quantity,sold_quantity,is_active,is_featured,created_at,updated_at')
      .order('name', { ascending: true }),
    supabase.from('categories').select('id,name,sort_order,is_active').order('sort_order', { ascending: true }).order('name', { ascending: true }),
  ]);
  state.loading = false;

  if (prodRes.error) {
    els.table.innerHTML = stateBox({
      title: 'تعذّر تحميل المنتجات',
      text: friendlyError(prodRes.error),
      error: true,
      actionHtml: '<button class="btn btn-primary" type="button" data-action="retry">إعادة المحاولة</button>',
    });
    return;
  }
  if (catRes.error) {
    toast(`تعذّر تحميل التصنيفات: ${friendlyError(catRes.error)}`, 'error');
  }
  state.products = prodRes.data || [];
  state.categories = catRes.data || [];
  renderCategoryOptions();
  renderTable();
}

function renderCategoryOptions() {
  const current = state.category;
  els.categoryFilter.innerHTML = `<option value="all">كل التصنيفات</option>${
    state.categories.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}${c.is_active ? '' : ' (معطّل)'}</option>`).join('')
  }`;
  // إن حُذف التصنيف المحدد سابقاً نعود إلى «الكل»
  if (current !== 'all' && !state.categories.some((c) => c.id === current)) state.category = 'all';
  els.categoryFilter.value = state.category;
}

function filteredProducts() {
  const q = state.search.trim().toLowerCase();
  const threshold = Number(ctxRef?.getSettings()?.low_stock_threshold ?? 5);
  return state.products.filter((p) => {
    if (state.category !== 'all' && p.category_id !== state.category) return false;
    const avail = availableOf(p);
    if (state.status === 'active' && !p.is_active) return false;
    if (state.status === 'inactive' && p.is_active) return false;
    if (state.status === 'featured' && !p.is_featured) return false;
    if (state.status === 'low' && !(p.is_active && avail > 0 && avail <= threshold)) return false;
    if (state.status === 'out' && !(p.is_active && avail <= 0)) return false;
    if (q) {
      const hay = `${p.name || ''} ${p.sku || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function statusCell(p) {
  const parts = [];
  parts.push(p.is_active
    ? '<span class="badge-status st-ok">نشط</span>'
    : '<span class="badge-status st-muted">معطّل</span>');
  if (p.is_featured) parts.push('<span class="badge-status st-warm">مميز</span>');
  return parts.join(' ');
}

function stockCell(p) {
  const threshold = Number(ctxRef?.getSettings()?.low_stock_threshold ?? 5);
  const stock = Number(p.stock_quantity || 0);
  const reserved = Number(p.reserved_quantity || 0);
  const avail = stock - reserved;
  let cls = 'stock-ok';
  let note = 'متاح';
  if (avail <= 0) { cls = 'stock-out'; note = 'غير متاح'; }
  else if (avail <= threshold) { cls = 'stock-low'; note = 'كمية محدودة'; }
  return `
    <div class="stock-cell">
      <span class="stock-pill ${cls}">متاح: <strong>${avail}</strong> <small>${note}</small></span>
      <span class="stock-breakdown">إجمالي ${stock} • محجوز ${reserved} • مباع ${Number(p.sold_quantity || 0)}</span>
    </div>`;
}

function renderTable() {
  if (!els.table) return;
  if (state.loading) {
    els.table.innerHTML = stateBox({ title: 'جارٍ تحميل المنتجات…', spinner: true });
    els.count.textContent = '';
    return;
  }
  const rows = filteredProducts();
  els.count.textContent = state.products.length
    ? `المعروض: ${rows.length} من ${state.products.length} منتج`
    : '';

  if (!state.products.length) {
    els.table.innerHTML = stateBox({
      title: 'لا توجد منتجات بعد',
      text: 'أضف أول منتج يدوياً، أو استورد قائمة منتجات من ملف CSV.',
      actionHtml: '<button class="btn btn-primary" type="button" data-action="add">+ إضافة منتج</button>',
    });
    return;
  }
  if (!rows.length) {
    els.table.innerHTML = stateBox({
      title: 'لا توجد نتائج مطابقة',
      text: 'جرّب تعديل البحث أو التصنيف أو الحالة.',
      actionHtml: '<button class="btn btn-ghost" type="button" data-action="reset-filters">إزالة البحث والتصفية</button>',
    });
    return;
  }

  els.table.innerHTML = `
    <div class="table-wrap">
      <table class="admin-table products-table responsive-cards">
        <thead>
          <tr>
            <th scope="col">المنتج</th>
            <th scope="col">التصنيف</th>
            <th scope="col">السعر</th>
            <th scope="col">المخزون</th>
            <th scope="col">الحالة</th>
            <th scope="col">إجراءات</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map((p) => {
            const img = productImageUrl(p.image_path);
            return `
            <tr data-id="${esc(p.id)}" class="${p.is_active ? '' : 'row-inactive'}">
              <td data-label="المنتج">
                <div class="product-cell">
                  <img class="product-thumb" src="${esc(img)}" alt="" loading="lazy" data-fallback="${PLACEHOLDER_IMG}">
                  <div class="product-cell-text">
                    <strong>${esc(p.name)}</strong>
                    <span class="product-sku" dir="ltr">${esc(p.sku)}</span>
                  </div>
                </div>
              </td>
              <td data-label="التصنيف">${esc(categoryName(p.category_id))}</td>
              <td data-label="السعر" class="cell-price">${esc(formatMoney(p.sale_price, ctxRef.getCurrency()))}</td>
              <td data-label="المخزون">${stockCell(p)}</td>
              <td data-label="الحالة"><div class="badges-inline">${statusCell(p)}</div></td>
              <td data-label="إجراءات">
                <div class="row-actions">
                  <button class="btn btn-ghost btn-sm" type="button" data-action="edit">تعديل</button>
                  <button class="btn btn-ghost btn-sm" type="button" data-action="toggle">${p.is_active ? 'تعطيل' : 'تفعيل'}</button>
                </div>
              </td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>`;
}

/* ============================ نافذة المنتج ============================ */

function setModalAlert(msg) {
  const a = document.getElementById('pf-alert');
  if (!a) return;
  a.textContent = msg || '';
  a.hidden = !msg;
}

function revokePreview() {
  if (modalState?.previewUrl) {
    URL.revokeObjectURL(modalState.previewUrl);
    modalState.previewUrl = null;
  }
}

function effectiveImageSrc() {
  if (!modalState) return PLACEHOLDER_IMG;
  if (modalState.imgFile) return modalState.previewUrl || PLACEHOLDER_IMG;
  if (modalState.existingImage && !modalState.removeImage) return productImageUrl(modalState.existingImage);
  return PLACEHOLDER_IMG;
}

function refreshImageUi() {
  const preview = document.getElementById('pf-preview');
  const removeBtn = document.getElementById('pf-image-remove');
  const pickLabel = document.querySelector('label[for="pf-image"]');
  if (!preview) return;
  const src = effectiveImageSrc();
  preview.src = src;
  preview.dataset.fallback = PLACEHOLDER_IMG;
  const hasImage = Boolean(modalState.imgFile || (modalState.existingImage && !modalState.removeImage));
  if (removeBtn) removeBtn.hidden = !hasImage;
  if (pickLabel) pickLabel.textContent = hasImage ? 'تغيير الصورة…' : 'اختيار صورة…';
}

function openProductModal(mode, product, presetCategoryId) {
  modalState = {
    mode,
    productId: product?.id || null,
    existingImage: product?.image_path || null,
    imgFile: null,
    removeImage: false,
    previewUrl: null,
    stockQuantity: product?.stock_quantity ?? 0,
  };
  const isEdit = mode === 'edit';
  const title = document.getElementById('product-modal-title');
  title.textContent = isEdit ? `تعديل المنتج: ${product.name}` : 'إضافة منتج جديد';

  const catOptions = state.categories.map((c) => {
    const sel = (isEdit ? product.category_id : presetCategoryId) === c.id ? ' selected' : '';
    return `<option value="${esc(c.id)}"${sel}>${esc(c.name)}${c.is_active ? '' : ' (معطّل)'}</option>`;
  }).join('');

  const stockField = isEdit
    ? `
      <div class="field">
        <span class="field-label">المخزون الحالي</span>
        <div class="readonly-box">المتاح: <strong>${availableOf(product)}</strong> <small>(إجمالي ${product.stock_quantity} − محجوز ${product.reserved_quantity})</small></div>
        <small class="field-hint">لتعديل الكميات استخدم زر «تسوية المخزون» من تبويب المخزون.</small>
      </div>`
    : `
      <div class="field">
        <label for="pf-stock">رصيد المخزون الافتتاحي <span class="req">*</span></label>
        <input id="pf-stock" name="stock_quantity" type="number" min="0" step="1" dir="ltr" value="0" required>
        <small class="field-hint">يُسجَّل كحركة «رصيد افتتاحي» في سجل المخزون.</small>
      </div>`;

  document.getElementById('product-modal-body').innerHTML = `
    <form id="product-form" class="form-grid" novalidate>
      <div class="field">
        <label for="pf-sku">كود المنتج (SKU) <span class="req">*</span></label>
        <input id="pf-sku" name="sku" type="text" dir="ltr" maxlength="64" value="${esc(product?.sku || '')}" required>
      </div>
      <div class="field">
        <label for="pf-name">اسم المنتج <span class="req">*</span></label>
        <input id="pf-name" name="name" type="text" maxlength="200" value="${esc(product?.name || '')}" required>
      </div>
      <div class="field">
        <label for="pf-category">التصنيف</label>
        <select id="pf-category" name="category_id">
          <option value="">بدون تصنيف</option>
          ${catOptions}
        </select>
      </div>
      <div class="field">
        <label for="pf-price">سعر البيع (${esc(ctxRef.getCurrency())}) <span class="req">*</span></label>
        <input id="pf-price" name="sale_price" type="number" min="0" step="0.01" inputmode="decimal" dir="ltr" value="${product ? esc(Number(product.sale_price).toFixed(2)) : ''}" required>
      </div>
      ${stockField}
      <div class="field">
        <span class="field-label">الحالة والتمييز</span>
        <label class="check-line"><input type="checkbox" name="is_active" ${(!isEdit || product.is_active) ? 'checked' : ''}> نشط ويظهر في المتجر</label>
        <label class="check-line"><input type="checkbox" name="is_featured" ${(isEdit && product.is_featured) ? 'checked' : ''}> منتج مميز (يظهر في قسم «منتجات مميزة»)</label>
      </div>
      <div class="field field-full">
        <label for="pf-desc">الوصف (اختياري)</label>
        <textarea id="pf-desc" name="description" rows="3" maxlength="2000">${esc(product?.description || '')}</textarea>
      </div>
      <div class="field field-full">
        <span class="field-label">صورة المنتج (اختيارية)</span>
        <div class="image-picker">
          <div class="image-preview"><img id="pf-preview" src="${PLACEHOLDER_IMG}" alt="معاينة صورة المنتج" data-fallback="${PLACEHOLDER_IMG}"></div>
          <div class="image-picker-side">
            <input id="pf-image" type="file" accept="image/jpeg,image/png,image/webp" class="sr-only">
            <div class="row-actions">
              <label class="btn btn-ghost btn-sm" for="pf-image">اختيار صورة…</label>
              <button id="pf-image-remove" class="btn btn-ghost btn-sm btn-danger-ghost" type="button" hidden>إزالة الصورة</button>
            </div>
            <small class="field-hint">JPEG أو PNG أو WebP — بحد أقصى 2 ميجابايت. تُرفع إلى Supabase Storage ولا تُحفظ داخل قاعدة البيانات.</small>
          </div>
        </div>
      </div>
      <div id="pf-alert" class="inline-alert field-full" role="alert" hidden></div>
      <div class="modal-foot field-full">
        <button type="button" class="btn btn-ghost" data-product-cancel>إلغاء</button>
        <button type="submit" id="pf-submit" class="btn btn-primary">${isEdit ? 'حفظ التعديلات' : 'إضافة المنتج'}</button>
      </div>
    </form>`;

  refreshImageUi();

  const form = document.getElementById('product-form');
  form.addEventListener('submit', submitProductForm);
  form.querySelector('[data-product-cancel]').addEventListener('click', () => closeProductModal());
  form.querySelector('#pf-image').addEventListener('change', onImageSelected);
  form.querySelector('#pf-image-remove').addEventListener('click', () => {
    modalState.imgFile = null;
    modalState.removeImage = true;
    revokePreview();
    const input = document.getElementById('pf-image');
    if (input) input.value = '';
    refreshImageUi();
  });

  openModal(document.getElementById('product-modal'), form.querySelector('#pf-sku'));
}

function closeProductModal() {
  const modal = document.getElementById('product-modal');
  closeModal(modal);
  revokePreview();
  modalState = null;
}

function onImageSelected(e) {
  const file = e.target.files?.[0] || null;
  if (!file) return;
  setModalAlert('');
  if (!IMAGE_TYPES[file.type]) {
    setModalAlert('صيغة الصورة غير مدعومة. اختر صورة JPEG أو PNG أو WebP.');
    e.target.value = '';
    return;
  }
  if (file.size > MAX_IMAGE_BYTES) {
    setModalAlert('حجم الصورة أكبر من 2 ميجابايت. اختر صورة أصغر.');
    e.target.value = '';
    return;
  }
  revokePreview();
  modalState.imgFile = file;
  modalState.removeImage = false;
  modalState.previewUrl = URL.createObjectURL(file);
  refreshImageUi();
}

async function uploadProductImage(productId, file) {
  const ext = IMAGE_TYPES[file.type] || 'jpg';
  const path = `products/${productId}/${uuid()}.${ext}`;
  const { error } = await supabase.storage.from('product-images').upload(path, file, {
    cacheControl: '3600',
    upsert: false,
    contentType: file.type,
  });
  if (error) throw error;
  return path;
}

async function removeStorageImage(path) {
  if (!path || /^https?:\/\//i.test(path)) return;
  try {
    await supabase.storage.from('product-images').remove([path]);
  } catch {
    /* أفضل جهد: لا نفشل العملية بسبب تنظيف صورة قديمة */
  }
}

async function submitProductForm(e) {
  e.preventDefault();
  if (!modalState) return;
  setModalAlert('');
  const form = e.currentTarget;
  const submitBtn = form.querySelector('#pf-submit');
  const isEdit = modalState.mode === 'edit';

  const sku = form.sku.value.trim();
  const name = form.name.value.trim();
  const description = form.description.value.trim();
  const categoryId = form.category_id.value || null;
  const priceRaw = form.sale_price.value.trim();
  const isActive = form.is_active.checked;
  const isFeatured = form.is_featured.checked;
  let stock = null;

  const fail = (msg, field) => {
    setModalAlert(msg);
    if (field) form[field]?.focus();
  };
  if (sku.length < 1 || sku.length > 64) return fail('كود المنتج (SKU) مطلوب (حتى 64 حرفاً).', 'sku');
  if (name.length < 1 || name.length > 200) return fail('اسم المنتج مطلوب (حتى 200 حرف).', 'name');
  if (description.length > 2000) return fail('الوصف طويل جداً (الحد 2000 حرف).', 'description');
  if (!/^\d+(\.\d{1,2})?$/.test(priceRaw)) return fail('أدخل سعر بيع صحيحاً (أرقام موجبة، بحد أقصى منزلتين عشريتين).', 'sale_price');
  const price = Number(priceRaw);
  if (!Number.isFinite(price) || price < 0 || price > 999999999999.99) return fail('سعر البيع غير صالح.', 'sale_price');
  if (!isEdit) {
    const stockRaw = form.stock_quantity.value.trim();
    if (!/^\d+$/.test(stockRaw)) return fail('رصيد المخزون الافتتاحي يجب أن يكون رقماً صحيحاً غير سالب.', 'stock_quantity');
    stock = Number(stockRaw);
    if (stock > 100000000) return fail('كمية المخزون كبيرة جداً.', 'stock_quantity');
  }

  setBtnBusy(submitBtn, true, 'جارٍ الحفظ…');
  let createdId = null;
  try {
    if (!isEdit) {
      const { data, error } = await supabase.rpc('create_product', {
        p_sku: sku,
        p_name: name,
        p_description: description || null,
        p_category_id: categoryId,
        p_sale_price: price,
        p_stock_quantity: stock,
        p_is_active: isActive,
        p_is_featured: isFeatured,
        p_image_path: null,
      });
      if (error) throw error;
      createdId = data?.id || null;
      let imageWarning = '';

      if (modalState.imgFile && createdId) {
        let newPath;
        try {
          newPath = await uploadProductImage(createdId, modalState.imgFile);
          const { error: updErr } = await supabase.rpc('update_product', {
            p_product_id: createdId,
            p_sku: data.sku,
            p_name: data.name,
            p_description: data.description,
            p_category_id: data.category_id,
            p_sale_price: data.sale_price,
            p_is_active: data.is_active,
            p_is_featured: data.is_featured,
            p_image_path: newPath,
          });
          if (updErr) throw updErr;
        } catch (imgErr) {
          await removeStorageImage(newPath);
          imageWarning = `تم إنشاء المنتج، لكن تعذّر رفع الصورة: ${friendlyError(imgErr)}. يمكنك إضافتها من التعديل.`;
        }
      }
      closeProductModal();
      await loadProducts();
      if (imageWarning) toast(imageWarning, 'error');
      else toast('تمت إضافة المنتج بنجاح', 'ok');
      return;
    }

    // تعديل منتج موجود
    const productId = modalState.productId;
    let newPath = null;
    let finalImagePath = modalState.removeImage ? null : (modalState.existingImage || null);
    try {
      if (modalState.imgFile) {
        newPath = await uploadProductImage(productId, modalState.imgFile);
        finalImagePath = newPath;
      }
      const { error } = await supabase.rpc('update_product', {
        p_product_id: productId,
        p_sku: sku,
        p_name: name,
        p_description: description || null,
        p_category_id: categoryId,
        p_sale_price: price,
        p_is_active: isActive,
        p_is_featured: isFeatured,
        p_image_path: finalImagePath,
      });
      if (error) {
        if (newPath) await removeStorageImage(newPath);
        throw error;
      }
    } catch (err) {
      if (newPath) await removeStorageImage(newPath);
      throw err;
    }
    if (modalState.existingImage && modalState.existingImage !== finalImagePath) {
      await removeStorageImage(modalState.existingImage);
    }
    toast('تم حفظ تعديلات المنتج', 'ok');
    closeProductModal();
    await loadProducts();
  } catch (err) {
    setBtnBusy(submitBtn, false);
    // إن أُنشئ المنتج بالفعل ثم فشل تحديث الصورة (حالة نادرة) نعيد تحميل القائمة
    if (createdId) await loadProducts();
    setModalAlert(`تعذّر الحفظ: ${friendlyError(err)}`);
  }
}

/* ============================ التبديل السريع ============================ */

async function toggleProductActive(product, btn) {
  setBtnBusy(btn, true);
  try {
    const { error } = await supabase.rpc('update_product', {
      p_product_id: product.id,
      p_sku: product.sku,
      p_name: product.name,
      p_description: product.description,
      p_category_id: product.category_id,
      p_sale_price: product.sale_price,
      p_is_active: !product.is_active,
      p_is_featured: product.is_featured,
      p_image_path: product.image_path,
    });
    if (error) throw error;
    toast(product.is_active ? 'تم تعطيل المنتج (لن يظهر في المتجر)' : 'تم تفعيل المنتج', 'ok');
    await loadProducts();
  } catch (err) {
    setBtnBusy(btn, false);
    toast(`تعذّر تحديث حالة المنتج: ${friendlyError(err)}`, 'error');
  }
}

/* ============================ CSV ============================ */

const CSV_HEADERS = ['sku', 'name', 'description', 'category', 'sale_price', 'stock_quantity', 'is_active', 'is_featured'];

const HEADER_ALIASES = {
  sku: ['sku', 'الكود', 'كود', 'كود المنتج', 'رمز المنتج'],
  name: ['name', 'الاسم', 'اسم المنتج', 'المنتج'],
  description: ['description', 'الوصف', 'وصف المنتج'],
  category: ['category', 'التصنيف', 'القسم', 'التصنيف '],
  sale_price: ['sale_price', 'السعر', 'سعر البيع', 'سعر البيع'],
  stock_quantity: ['stock_quantity', 'المخزون', 'الكمية', 'كمية المخزون', 'الرصيد'],
  is_active: ['is_active', 'نشط', 'مفعل', 'الحالة'],
  is_featured: ['is_featured', 'مميز', 'منتج مميز'],
};

function parseCsv(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 1; } else { inQuotes = false; }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else {
      field += ch;
    }
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

function parseBool(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (['true', '1', 'yes', 'نعم', 'نشط', 'مفعل', 'مفعلة', 'فعال'].includes(v)) return true;
  if (['false', '0', 'no', 'لا', 'معطل', 'معطّل', 'غير نشط', 'غير مفعل'].includes(v)) return false;
  return null;
}

/** يحوّل صفوف CSV إلى الصيغة المتوقعة في import_products */
function buildImportRows(rows) {
  if (!rows.length) throw new Error('الملف فارغ.');
  const headerRow = rows[0].map((h) => String(h).trim().toLowerCase());
  const colIndex = {};
  for (const key of CSV_HEADERS) {
    const aliases = HEADER_ALIASES[key];
    const idx = headerRow.findIndex((h) => aliases.includes(h));
    if (idx !== -1) colIndex[key] = idx;
  }
  if (colIndex.sku === undefined || colIndex.name === undefined || colIndex.sale_price === undefined) {
    throw new Error('صيغة الملف غير صحيحة: يجب أن يحتوي الصف الأول على أعمدة sku و name و sale_price على الأقل (أو ما يقابلها بالعربية: الكود، الاسم، السعر).');
  }
  const dataRows = rows.slice(1);
  if (!dataRows.length) throw new Error('الملف لا يحتوي على صفوف بيانات بعد صف العناوين.');
  if (dataRows.length > 5000) throw new Error('عدد الصفوف أكبر من 5000؛ قسّم الملف إلى دفعات.');

  const out = [];
  for (let i = 0; i < dataRows.length; i += 1) {
    const r = dataRows[i];
    const lineNo = i + 2;
    const get = (key) => {
      const idx = colIndex[key];
      return idx === undefined ? '' : String(r[idx] ?? '').trim();
    };
    const sku = get('sku');
    const name = get('name');
    const price = get('sale_price');
    if (!sku) throw new Error(`الصف ${lineNo}: كود المنتج (SKU) مطلوب.`);
    if (!name) throw new Error(`الصف ${lineNo}: اسم المنتج مطلوب.`);
    if (!/^\d+(\.\d{1,2})?$/.test(price)) throw new Error(`الصف ${lineNo}: سعر البيع غير صالح (مثال صحيح: 12.50).`);
    const row = { sku, name, sale_price: price };
    if (colIndex.description !== undefined) row.description = get('description');
    if (colIndex.category !== undefined) row.category = get('category');
    if (colIndex.stock_quantity !== undefined) {
      const st = get('stock_quantity');
      if (st !== '') {
        if (!/^\d+$/.test(st)) throw new Error(`الصف ${lineNo}: كمية المخزون يجب أن تكون رقماً صحيحاً غير سالب.`);
        row.stock_quantity = st;
      }
    }
    if (colIndex.is_active !== undefined) {
      const raw = get('is_active');
      if (raw !== '') {
        const b = parseBool(raw);
        if (b === null) throw new Error(`الصف ${lineNo}: قيمة is_active يجب أن تكون true/false (أو نعم/لا).`);
        row.is_active = b;
      }
    }
    if (colIndex.is_featured !== undefined) {
      const raw = get('is_featured');
      if (raw !== '') {
        const b = parseBool(raw);
        if (b === null) throw new Error(`الصف ${lineNo}: قيمة is_featured يجب أن تكون true/false (أو نعم/لا).`);
        row.is_featured = b;
      }
    }
    out.push(row);
  }
  return out;
}

function exportCsv() {
  if (!state.products.length) {
    toast('لا توجد منتجات لتصديرها.', 'error');
    return;
  }
  const lines = [CSV_HEADERS.map(csvSafeCell).join(',')];
  for (const p of state.products) {
    lines.push([
      p.sku,
      p.name,
      p.description || '',
      categoryName(p.category_id) === 'بدون تصنيف' ? '' : categoryName(p.category_id),
      Number(p.sale_price).toFixed(2),
      String(p.stock_quantity ?? 0),
      p.is_active ? 'true' : 'false',
      p.is_featured ? 'true' : 'false',
    ].map(csvSafeCell).join(','));
  }
  const d = new Date();
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  downloadTextFile(`products-${stamp}.csv`, `\uFEFF${lines.join('\r\n')}\r\n`);
  toast(`تم تصدير ${state.products.length} منتج إلى CSV`, 'ok');
}

function downloadTemplate() {
  const line = CSV_HEADERS.map(csvSafeCell).join(',');
  downloadTextFile('products-template.csv', `\uFEFF${line}\r\n`);
}

function showPageAlert(msg) {
  if (!els.alert) return;
  els.alert.textContent = msg || '';
  els.alert.hidden = !msg;
}

async function handleImportFile(file) {
  if (!file) return;
  showPageAlert('');
  try {
    if (file.size > 5 * 1024 * 1024) throw new Error('حجم ملف CSV أكبر من 5 ميجابايت.');
    const text = await file.text();
    const rows = buildImportRows(parseCsv(text));
    const res = await confirmDialog({
      title: 'استيراد المنتجات من CSV',
      message: `تم قراءة ${rows.length} صفاً من الملف «${file.name}». سيتم إنشاء المنتجات الجديدة وتحديث الموجودة حسب كود SKU (وإن وُجد عمود المخزون فسيُطبَّق كتسوية). أي خطأ في صف واحد يُلغي الاستيراد بالكامل.`,
      confirmText: 'بدء الاستيراد',
    });
    if (!res.ok) return;
    setBtnBusy(els.importBtn, true, 'جارٍ الاستيراد…');
    try {
      const { data, error } = await supabase.rpc('import_products', { p_rows: rows });
      if (error) throw error;
      toast(`تم الاستيراد بنجاح: ${data.created} منتج جديد، ${data.updated} منتج محدَّث.`, 'ok');
      await loadProducts();
    } catch (err) {
      showPageAlert(`فشل الاستيراد (لم يُطبَّق أي تغيير): ${friendlyError(err)}`);
      toast('فشل استيراد CSV — راجع التفاصيل أعلى القائمة.', 'error');
    } finally {
      setBtnBusy(els.importBtn, false);
    }
  } catch (err) {
    showPageAlert(`تعذّر قراءة ملف CSV: ${friendlyError(err)}`);
  }
}

/* ============================ التركيب ============================ */

export function mountProducts(el, ctx) {
  ctxRef = ctx;
  if (el._productsApi) {
    el._productsApi.refresh();
    return;
  }

  el.innerHTML = `
    <div class="page-toolbar">
      <div class="toolbar-actions">
        <button class="btn btn-primary" type="button" id="products-add">+ إضافة منتج</button>
        <button class="btn btn-ghost" type="button" id="products-import-btn">استيراد CSV</button>
        <button class="btn btn-ghost" type="button" id="products-export-btn">تصدير CSV</button>
        <button class="btn btn-ghost" type="button" id="products-template-btn">قالب CSV</button>
        <input id="products-file" type="file" accept=".csv,text/csv" class="sr-only" tabindex="-1" aria-hidden="true">
      </div>
      <div class="toolbar-filters">
        <div class="filter-field filter-search">
          <label class="sr-only" for="products-search">بحث بالاسم أو الكود</label>
          <input id="products-search" type="search" placeholder="ابحث بالاسم أو كود المنتج…" autocomplete="off">
        </div>
        <div class="filter-field">
          <label class="sr-only" for="products-cat-filter">التصنيف</label>
          <select id="products-cat-filter"><option value="all">كل التصنيفات</option></select>
        </div>
        <div class="filter-field">
          <label class="sr-only" for="products-status-filter">الحالة</label>
          <select id="products-status-filter">
            <option value="all">كل الحالات</option>
            <option value="active">نشط</option>
            <option value="inactive">معطّل</option>
            <option value="featured">مميز</option>
            <option value="low">كمية محدودة</option>
            <option value="out">غير متاح</option>
          </select>
        </div>
      </div>
    </div>
    <div id="products-alert" class="inline-alert" role="alert" hidden></div>
    <div class="card card-flush">
      <div class="card-head card-head-table">
        <div>
          <h2>المنتجات</h2>
          <p class="card-sub" id="products-count"></p>
        </div>
      </div>
      <div id="products-table"></div>
    </div>`;

  els = {
    table: el.querySelector('#products-table'),
    count: el.querySelector('#products-count'),
    alert: el.querySelector('#products-alert'),
    categoryFilter: el.querySelector('#products-cat-filter'),
    statusFilter: el.querySelector('#products-status-filter'),
    search: el.querySelector('#products-search'),
    addBtn: el.querySelector('#products-add'),
    importBtn: el.querySelector('#products-import-btn'),
    exportBtn: el.querySelector('#products-export-btn'),
    templateBtn: el.querySelector('#products-template-btn'),
    file: el.querySelector('#products-file'),
  };

  els.search.addEventListener('input', () => {
    state.search = els.search.value;
    renderTable();
  });
  els.categoryFilter.addEventListener('change', () => {
    state.category = els.categoryFilter.value;
    renderTable();
  });
  els.statusFilter.addEventListener('change', () => {
    state.status = els.statusFilter.value;
    renderTable();
  });
  els.addBtn.addEventListener('click', () => openProductModal('new', null, state.category !== 'all' ? state.category : null));
  els.exportBtn.addEventListener('click', exportCsv);
  els.templateBtn.addEventListener('click', downloadTemplate);
  els.importBtn.addEventListener('click', () => els.file.click());
  els.file.addEventListener('change', async () => {
    const file = els.file.files?.[0] || null;
    els.file.value = '';
    if (file) await handleImportFile(file);
  });

  els.table.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === 'retry') { loadProducts(); return; }
    if (action === 'add') { openProductModal('new', null, null); return; }
    if (action === 'reset-filters') {
      state.search = ''; state.category = 'all'; state.status = 'all';
      els.search.value = ''; els.categoryFilter.value = 'all'; els.statusFilter.value = 'all';
      renderTable();
      return;
    }
    const row = btn.closest('tr[data-id]');
    if (!row) return;
    const product = state.products.find((p) => p.id === row.dataset.id);
    if (!product) return;
    if (action === 'edit') openProductModal('edit', product);
    else if (action === 'toggle') toggleProductActive(product, btn);
  });

  // ربط أحداث النافذة مرة واحدة
  if (!modalBound) {
    modalBound = true;
    const modal = document.getElementById('product-modal');
    document.getElementById('product-modal-close').addEventListener('click', () => closeProductModal());
    modal.querySelector('[data-close-product-modal]').addEventListener('click', () => closeProductModal());
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || isConfirmOpen()) return;
      if (isModalOpen(modal)) closeProductModal();
    });
  }

  el._productsApi = { refresh: loadProducts };
  loadProducts();
}
