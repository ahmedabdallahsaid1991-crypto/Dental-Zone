# قواعد Firestore لتاب «حجوزات العيادة اليومية» والطلبات الجديدة (اتنشرت في ٢٧ ديسمبر ٢٠٢٦)

> **✅ اتنشرت في الكونسول يوم ٢٧ ديسمبر ٢٠٢٦.** النص المنشور كامل في `docs/firestore-rules.md`، ونسخة جاهزة للصق في `docs/firestore-rules-full-2026-12-27.txt`. الملف ده بيفضل كسجل للسبب والخطوات.
>
> القواعد دي بتغطي ٤ مجموعات كانت من غير قواعد:
> - `queue` (يوميات العيادة / الطابور)
> - `packages` (الباكدجات — تابها متشال من الواجهة بس الكود لسه بيقراها ويكتبها)
> - `instructions` (تعليمات الفريق)
> - `approvalReqs` (طلبات الاعتماد)

## إزاي تنشرها

1. Firebase Console ← المشروع `dental-zone-941e4` ← Firestore Database ← Rules.
2. حط البلوكات الأربعة اللي تحت **جوه** `match /databases/{database}/documents { ... }` جنب باقي مجموعات العيادة (مثلاً بعد `match /clinics/{c}/audit/{id}`).
3. اضغط **Publish**.
4. بعد النشر، انقل النص كامل لـ `docs/firestore-rules.md` (الكونسول هو المرجع).

## البلوكات المطلوبة

```javascript
    // ===== يوميات العيادة / الطابور =====
    match /clinics/{c}/queue/{id} {
      allow read, create, update: if isFin(c);
      allow delete: if isMgrOk(c);
    }

    // ===== الباكدجات =====
    match /clinics/{c}/packages/{id} {
      allow read, create, update: if isFin(c);
      allow delete: if isMgrOk(c);
    }

    // ===== تعليمات الفريق =====
    match /clinics/{c}/instructions/{id} {
      allow read: if isFin(c);
      allow create, update, delete: if isMgr(c);
    }

    // ===== طلبات الاعتماد =====
    match /clinics/{c}/approvalReqs/{id} {
      allow read: if isFin(c);
      allow create: if isFin(c);
      allow update, delete: if isMgr(c);
    }
```

## سبب كل قاعدة

| المجموعة | مين يقرا | مين يكتب | ليه |
|---|---|---|---|
| `queue` | مدير معتمد + دكتور + ريسبشن (`isFin`) | نفسهم | الطابور بيستخدمه المدير والدكاتير والريسبشن، والحذف للمدير المعتمد بس |
| `packages` | نفس `queue` | نفسهم (الحذف للمدير المعتمد) | الباكدجات لسه بتتقرا مع بيانات العيادة |
| `instructions` | `isFin` | المدير (`isMgr`) | الفورم للمدير بس، والفريق يقرا التعليمات |
| `approvalReqs` | `isFin` | الإنشاء: `isFin` · الموافقة/الرفض/الحذف: `isMgr` | الموظف يرفع طلب اعتماد، والمدير يقرر |

## ملاحظات

- `isFin(c)` = `isMgrOk(c) || isStaffRole(c)`، و`isMgrOk(c)` = مدير معتمد (مش pending)، و`isStaffRole(c)` = دكتور أو ريسبشن معتمدين. الدوال دي موجودة أصلًا في القواعد المنشورة.
- بعد ما تنشر، العيادات الجديدة والقديمة هتقدر تحفظ الطابور والتعليمات وطلبات الاعتماد.
