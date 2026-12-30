// =====================================================================
// js/config.js — إعدادات الاتصال العامة (آمنة للنشر في المتصفح)
// ---------------------------------------------------------------------
// هذان المفتاحان عامّان بطبيعتهما؛ الأمان كله في RLS والدوال على الخادم.
// ⚠️ ممنوع تماماً وضع أي مفتاح سري هنا:
//    - لا `sb_secret_...`
//    - ولا `service_role` (JWT بدور service_role)
//    المتصفح لا يحتاج أياً منهما إطلاقاً.
// =====================================================================

export const SUPABASE_URL = 'https://cnavwmlmdokcfwtjhaxr.supabase.co';

// Publishable key (المفتاح العام القابل للنشر) من:
// Supabase Dashboard → Project Settings → API Keys → Publishable key
export const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_p-MNDCPjZ7OJUf5_GwaU7A_Jvp1deEt';

// إصدار مكتبة Supabase JS الرسمية (تُحمَّل من CDN موثوق عند تشغيل الصفحة)
export const SUPABASE_JS_CDN = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.121.0/+esm';
