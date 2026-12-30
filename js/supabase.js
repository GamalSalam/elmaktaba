// =====================================================================
// js/supabase.js — إنشاء عميل Supabase الوحيد + دوال مساعدة
// يُستخدم في كل صفحات المشروع (المتجر، دخول المدير، لوحة التحكم).
// =====================================================================

import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.121.0/+esm';
import {
  SUPABASE_URL,
  SUPABASE_PUBLISHABLE_KEY,
} from './config.js';

/**
 * يتحقق أن المفتاح ليس مفتاحاً سرياً (حماية من الخطأ الشائع).
 * المفتاح السري: sb_secret_... أو JWT بدور service_role.
 */
export function keyLooksSecret(key) {
  if (!key) return false;
  if (key.startsWith('sb_secret_')) return true;
  try {
    const part = key.split('.')[1];
    if (!part) return false;
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(json).role === 'service_role';
  } catch {
    return false;
  }
}

/** هل الإعدادات صالحة للاتصال؟ (بدون كشف أي جزء من المفتاح) */
export function isConfigured() {
  const urlOk = /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(SUPABASE_URL || '');
  const key = SUPABASE_PUBLISHABLE_KEY || '';
  const keyOk = (key.startsWith('sb_publishable_') || key.startsWith('eyJ')) && !keyLooksSecret(key);
  return urlOk && keyOk;
}

/**
 * العميل الوحيد للمشروع. إن كانت الإعدادات ناقصة يكون null
 * (تتعامل الصفحات مع ذلك برسالة واضحة بدل انهيار الصفحة).
 */
export const supabase = isConfigured()
  ? createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
      auth: {
        persistSession: true,       // حفظ جلسة المدير في المتصفح
        autoRefreshToken: true,     // تجديد الجلسة تلقائياً
        detectSessionInUrl: false,  // لا نستخدم روابط تأكيد/سحرية في MVP
        storageKey: 'elmaktaba-auth',
      },
    })
  : null;

/** رسالة خطأ عربية موحدة من استجابة Supabase / PostgREST */
export function errorMessage(error, fallback = 'حدث خطأ غير متوقع') {
  if (!error) return fallback;
  const msg = error.message || String(error);
  if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) {
    return 'تعذّر الاتصال بالخادم. تحقّق من اتصال الإنترنت ثم أعد المحاولة.';
  }
  return msg || fallback;
}
